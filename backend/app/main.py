from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import json
import logging
import os
import signal
import struct
import uuid
from pathlib import Path
from typing import Literal

import httpx
import numpy as np
from fastapi import FastAPI, File, HTTPException, Request, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.exceptions import RequestValidationError
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from app.recordings import AUDIO_FILE, MEETING_ID, list_snapshots, meeting_directory, recording_starts, write_snapshot
from app.archive import (
    DEFAULT_ARCHIVE_DIR,
    list_meeting_archives,
    load_meeting_archive_bytes,
    load_meeting_archive_path,
    save_meeting_archive,
)
from app.asr.cloud import CloudSpeech
from app.asr.qwen_nemotron import QwenNemotronStreamingEngine
from app.config import settings
from app.control_hub import control_capabilities, control_hub, require_local_control_auth
from app.docs.parser import MAX_UPLOAD_BYTES, extract_text_from_upload
from app.llm.provider import ChatClient, LightweightLLMProvider, new_chat_client
from app.model_settings import ModelEdit, ModelSettings
from app.llm.usage import current_meeting, read_usage
from app.session.review import propose_review
from app.llm.transcript_comments import review_transcript_comments
from app.schemas import (
    ArchiveOpenRequest,
    ArchiveSaveRequest,
    AskSelectionRequest,
    BoardRegionRequest,
    HotwordsRequest,
    ImportanceRequest,
    ReplayWavRequest,
    SessionConfigRequest,
    SpeakPromptRequest,
    TranscriptCommentReviewRequest,
    TranscriptCorrectionsRequest,
)
from app.session.manager import MeetingSessionManager

logger = logging.getLogger(__name__)

async def _watch_parent_process(parent_pid: int) -> None:
    while True:
        await asyncio.sleep(0.5)
        try:
            os.kill(parent_pid, 0)
        except ProcessLookupError:
            os.kill(os.getpid(), signal.SIGTERM)
            return
        except PermissionError:
            continue


@asynccontextmanager
async def _lifespan(_app: FastAPI):
    watcher: asyncio.Task | None = None
    raw_ppid = os.getenv("TAPE_PARENT_PID", "").strip()
    if raw_ppid.isdigit():
        watcher = asyncio.create_task(_watch_parent_process(int(raw_ppid)))
    await llm_provider.configure(models.profile("llm"), models.profile("llm", "local"), models.task_profiles())
    try:
        yield
    finally:
        await llm_provider.configure(models.profile("llm", "off"), models.profile("llm", "local"))
        if watcher is not None:
            watcher.cancel()


app = FastAPI(title="Tape Meeting Copilot Local Backend", version="0.1.0", lifespan=_lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://127.0.0.1:5173",
        "http://localhost:5173",
        "http://127.0.0.1:18920",
        "http://localhost:18920",
        "null",
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

@app.middleware("http")
async def track_meeting_model_usage(request: Request, call_next):
    if request.url.path.startswith("/api/meetings/") and request.method != "OPTIONS":
        try:
            require_local_model_request(request)
        except HTTPException as error:
            return JSONResponse({"detail": "仅在本机 Tape 工作区访问会议数据。"}, status_code=error.status_code)
    meeting_id = request.headers.get("x-tape-meeting")
    token = current_meeting.set(meeting_id if meeting_id and MEETING_ID.fullmatch(meeting_id) else None)
    try:
        return await call_next(request)
    finally:
        current_meeting.reset(token)


@app.exception_handler(RequestValidationError)
async def safe_validation_error(request: Request, exc: RequestValidationError):
    if request.url.path in {"/api/models/config", "/api/models/test"}:
        return JSONResponse({"detail": "模型设置格式无效，请检查填写内容。"}, status_code=422)
    return await request_validation_exception_handler(request, exc)


asr_engine = QwenNemotronStreamingEngine()
llm_provider = LightweightLLMProvider()
models = ModelSettings()
session_manager = MeetingSessionManager(asr_engine=asr_engine, llm=llm_provider, models=models)


def weights_present(path: Path) -> bool:
    return path.is_dir() and (path / "config.json").is_file() and any(
        file.is_file() for pattern in ("*.safetensors", "*.npz", "*.bin") for file in path.glob(pattern)
    )


@app.get("/api/health")
async def health():
    return {
        "ok": True,
        "asrLoaded": asr_engine.is_loaded(),
        "asrEngine": "Qwen3-ASR-0.6B-MLX-8bit + Nemotron-3-Streaming",
        "modelDir": str(settings.MODEL_DIR),
        "qwenModelExists": weights_present(settings.QWEN_ASR_DIR),
        "nemotronModelExists": weights_present(settings.NEMOTRON_DIAR_DIR),
        "sampleWavExists": settings.SAMPLE_WAV_PATH.exists(),
        "sampleWavPath": str(settings.SAMPLE_WAV_PATH),
        "llm": llm_provider.status(),
    }


@app.get("/api/models/config")
async def get_model_settings():
    return models.public()


def require_local_model_request(request: Request) -> None:
    origin = request.headers.get("origin")
    if origin and origin not in {
        "http://127.0.0.1:18920", "http://localhost:18920",
        "http://127.0.0.1:5173", "http://localhost:5173",
    }:
        raise HTTPException(403, "请在本机 Tape 应用中管理模型。")


@app.put("/api/models/config")
async def save_model_settings(edit: ModelEdit, request: Request):
    require_local_model_request(request)
    if session_manager.models_locked():
        raise HTTPException(409, "请在当前会议结束后更换模型。")
    try:
        profile = models.candidate(edit)
        if edit.kind == "asr" and edit.provider != "local" and (
            not profile["apiKey"] or not edit.enableCloudAsr
        ):
            raise ValueError("请填写 API Key，并允许发送语音片段。")
        if edit.kind == "llm" and edit.provider != "off":
            client = new_chat_client(profile)
            if not client:
                raise ValueError("此服务需要 API Key。")
            await client.close()
        result = models.save(edit, profile)
        if edit.kind == "llm":
            await llm_provider.configure(profile, models.profile("llm", "local"), models.task_profiles())
        return result
    except (ValueError, OSError) as exc:
        raise HTTPException(400, str(exc) if isinstance(exc, ValueError) else "无法保存本机模型设置。") from None


@app.put("/api/models/selection")
async def select_models(data: dict, request: Request):
    require_local_model_request(request)
    if session_manager.models_locked():
        raise HTTPException(409, "请在当前会议结束后更换模型。")
    try:
        result = models.select(data)
        await llm_provider.configure(models.profile("llm"), models.profile("llm", "local"), models.task_profiles())
        return result
    except (ValueError, OSError) as error:
        raise HTTPException(400, str(error)) from error


@app.post("/api/models/test")
async def test_model_settings(edit: ModelEdit, request: Request):
    require_local_model_request(request)
    try:
        profile = models.candidate(edit)
        t0 = asyncio.get_running_loop().time()
        if edit.kind == "asr" and edit.provider == "local":
            if session_manager.models_locked():
                raise ValueError("请在当前会议结束后再调试本地模型。")
            await session_manager._run_mlx(asr_engine.load)
            message = "本地转录和说话人模型均已成功加载。"
        elif edit.kind == "asr":
            if not edit.enableCloudAsr or not profile["apiKey"]:
                raise ValueError("请填写 API Key，并允许发送测试语音片段。")
            async with httpx.AsyncClient(timeout=12, follow_redirects=False) as client:
                # No microphone input or meeting data is used for a connectivity check.
                await CloudSpeech(profile, client).transcribe(np.zeros(16_000, dtype=np.float32), [])
            message = "服务已接受测试音频。"
        else:
            client = new_chat_client(profile)
            if not client:
                raise ValueError("请填写可用的地址、模型 ID 与 API Key。")
            async with client:
                result = await ChatClient(client, profile).create(
                    model=profile["model"], max_tokens=64, temperature=0,
                    messages=[{"role": "user", "content": 'Reply with the JSON object {"ok":true}.'}],
                    response_format={"type": "json_object"},
                )
                content = result.choices[0].message.content or ""
                if json.loads(content).get("ok") is not True:
                    raise ValueError("模型未能按要求返回 JSON，无法可靠生成白板。")
            message = "接口已通过 JSON 输出测试。"
        return {"message": message, "elapsedMs": round((asyncio.get_running_loop().time()-t0)*1000)}
    except Exception as exc:
        if isinstance(exc, ValueError) and not isinstance(exc, json.JSONDecodeError):
            detail = str(exc)
        elif status := getattr(exc, "status_code", getattr(getattr(exc, "response", None), "status_code", None)):
            detail = f"供应商返回 HTTP {status}，请检查 API Key、模型 ID 和额度。"
        else:
            detail = "调试失败，请检查模型安装、网络及服务地址。"
        raise HTTPException(400, detail) from None


@app.post("/api/models/warmup")
async def warmup_models():
    await session_manager._run_mlx(asr_engine.load)
    return {"loaded": True, "loadSeconds": asr_engine._load_seconds}


@app.post("/api/sessions/{meeting_id}/replay-wav")
async def replay_wav(meeting_id: str, req: ReplayWavRequest):
    try:
        path = Path(req.wavPath) if req.wavPath else None
        return await session_manager.start_wav_replay(
            meeting_id=meeting_id,
            wav_path=path,
            speed=req.speed,
            max_seconds=req.maxSeconds,
            track=req.track,
            target_language=req.targetLanguage,
            enable_cloud_llm=req.enableCloudLLM,
        )
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None


@app.post("/api/sessions/{meeting_id}/replay-stop")
async def stop_replay(meeting_id: str, finalize: bool = True):
    await session_manager.stop_wav_replay(meeting_id, finalize=finalize)
    return {"stopped": True, "finalized": finalize}


@app.get("/api/sessions/{meeting_id}/hotwords")
async def get_hotwords(meeting_id: str):
    return {"hotwords": session_manager.get_hotwords(meeting_id)}


@app.post("/api/sessions/{meeting_id}/hotwords")
async def update_hotwords(meeting_id: str, req: HotwordsRequest):
    saved = session_manager.set_hotwords(meeting_id, req.hotwords)
    return {"hotwords": saved, "count": len(saved)}


@app.post("/api/sessions/{meeting_id}/config")
async def update_session_config(meeting_id: str, req: SessionConfigRequest):
    cfg = session_manager.set_session_config(
        meeting_id,
        target_language=req.targetLanguage,
        offline_mode=req.offlineMode,
        outline_every_segments=req.outlineEverySegments,
        enable_cloud_llm=req.enableCloudLLM,
    )
    if cfg["offlineMode"]:
        await session_manager.suspend_cloud_asr(meeting_id)
    return {"ok": True, "config": cfg}


@app.get("/api/meetings/{meeting_id}/usage")
async def get_usage(meeting_id: str):
    if not MEETING_ID.fullmatch(meeting_id):
        raise HTTPException(status_code=404)
    return await asyncio.to_thread(read_usage, meeting_id)


@app.post("/api/meetings/review")
async def review_meeting(data: dict):
    meeting_id = data.get("meetingId")
    segments = data.get("segments", [])
    nodes = data.get("nodes", [])
    if (meeting_id is not None and (not isinstance(meeting_id, str) or not MEETING_ID.fullmatch(meeting_id))
            or not isinstance(segments, list) or not isinstance(nodes, list)
            or not all(isinstance(item, dict) and isinstance(item.get("id"), str) for item in [*segments, *nodes])):
        raise HTTPException(status_code=400, detail="无效的会后复核请求")
    evidence = []
    audio_error = None
    board_only = data.get("boardOnly") is True
    if meeting_id and not board_only and data.get("rereadAudio", True):
        try:
            evidence = await session_manager.review_audio(meeting_id)
        except Exception as error:
            audio_error = str(error) if isinstance(error, ValueError) else "本地音频复核失败"
    token = current_meeting.set(meeting_id)
    try:
        proposals, failures = await propose_review(llm_provider, segments, nodes, evidence, bool(data.get("offlineMode")), board_only)
    finally:
        current_meeting.reset(token)
    return {"items": proposals, "audioReviewed": bool(evidence), "audioError": audio_error, "failedBatches": failures}


@app.put("/api/meetings/{meeting_id}/snapshot")
async def save_snapshot(meeting_id: str, data: dict):
    if not MEETING_ID.fullmatch(meeting_id) or not isinstance(data.get("segments"), list):
        raise HTTPException(status_code=400, detail="无效的会议快照")
    await asyncio.to_thread(write_snapshot, meeting_id, data)
    return {"meetingId": meeting_id}


@app.get("/api/meetings/snapshots")
async def recent_snapshots():
    return {"items": await asyncio.to_thread(list_snapshots)}


@app.get("/api/meetings/{meeting_id}/snapshot")
async def open_snapshot(meeting_id: str):
    if not MEETING_ID.fullmatch(meeting_id):
        raise HTTPException(status_code=404)
    path = meeting_directory(meeting_id) / "session.tape.json"
    if not path.is_file():
        raise HTTPException(status_code=404, detail="未找到会议快照")
    return FileResponse(path, media_type="application/json")


@app.get("/api/meetings/{meeting_id}/recordings")
async def list_recordings(meeting_id: str):
    if not MEETING_ID.fullmatch(meeting_id):
        raise HTTPException(status_code=404)
    return await asyncio.to_thread(recording_starts, meeting_id)


@app.get("/api/meetings/{meeting_id}/recordings/{filename}")
async def listen_recording(meeting_id: str, filename: str):
    if not MEETING_ID.fullmatch(meeting_id) or not AUDIO_FILE.fullmatch(filename):
        raise HTTPException(status_code=404)
    path = meeting_directory(meeting_id) / filename
    if not path.is_file() or path.is_symlink():
        raise HTTPException(status_code=404)
    return FileResponse(path, media_type="audio/wav")


@app.post("/api/archive/save")
async def archive_save(req: ArchiveSaveRequest):
    try:
        return await asyncio.to_thread(
            save_meeting_archive,
            req.archiveDir,
            req.format,
            req.meetingTitle,
            req.markdown,
            req.sessionData,
            req.boardPng,
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"归档保存失败：{exc}") from exc


@app.get("/api/archive/list")
async def archive_list(dir: str | None = None):
    try:
        items = await asyncio.to_thread(list_meeting_archives, dir)
        return {"defaultDir": str(DEFAULT_ARCHIVE_DIR), "items": items}
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/archive/open")
async def archive_open(req: ArchiveOpenRequest):
    try:
        return await asyncio.to_thread(load_meeting_archive_path, req.path)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/archive/import")
async def archive_import(file: UploadFile = File(...)):
    filename = file.filename or "archive.zip"
    try:
        source = await file.read() if filename.lower().endswith(".json") else file.file
        return await asyncio.to_thread(load_meeting_archive_bytes, filename, source)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/llm/ask-selection")
async def ask_selection(req: AskSelectionRequest):
    return await llm_provider.ask_selection(
        quote=req.quote,
        question=req.question,
        context_text=req.contextText,
        docs=req.docs,
        offline_mode=req.offlineMode,
    )


@app.post("/api/llm/transcript-comments")
async def transcript_comments(req: TranscriptCommentReviewRequest):
    return {"actions": await review_transcript_comments(llm_provider, req.comments, req.offlineMode)}


@app.post("/api/sessions/{meeting_id}/transcript-corrections")
async def transcript_corrections(meeting_id: str, req: TranscriptCorrectionsRequest):
    accepted = await session_manager.apply_transcript_corrections(meeting_id, req.epoch, req.edits)
    return {"accepted": accepted}


@app.post("/api/sessions/{meeting_id}/importance")
async def transcript_importance(meeting_id: str, req: ImportanceRequest):
    return {"accepted": session_manager.add_importance(meeting_id, req.epoch, req.startMs, req.endMs)}


@app.post("/api/llm/speak-prompt")
async def speak_prompt(req: SpeakPromptRequest):
    return await llm_provider.generate_speak_prompt(
        intent=req.intent,
        recent_segments=req.recentSegments,
        review_quotes=req.reviewQuotes,
        pinned_moments=req.pinnedMoments,
        key_marks=req.keyMarks,
        docs=req.docs,
        offline_mode=req.offlineMode,
    )


@app.post("/api/llm/board-region")
async def propose_board_region(req: BoardRegionRequest):
    return await llm_provider.generate_board_region(req)


@app.post("/api/docs/parse")
async def parse_doc(file: UploadFile = File(...)):
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = await file.read(1024 * 1024)
        if not chunk:
            break
        total += len(chunk)
        if total > MAX_UPLOAD_BYTES:
            raise HTTPException(
                status_code=413,
                detail=f"文件超过 {MAX_UPLOAD_BYTES // (1024 * 1024)} MB 上限，请精简后再导入。",
            )
        chunks.append(chunk)
    raw = b"".join(chunks)
    try:
        text = await asyncio.to_thread(
            extract_text_from_upload,
            file.filename or "untitled.txt",
            raw,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {
        "title": file.filename or "未命名资料",
        "excerpt": text[:90] + ("…" if len(text) > 90 else ""),
        "fullText": text,
    }


@app.websocket("/ws/session/{meeting_id}")
async def ws_session(websocket: WebSocket, meeting_id: str):
    await session_manager.connect_client(meeting_id, websocket)
    try:
        while True:
            # 保持连接，响应前端心跳或简单控制指令
            data = await websocket.receive_json()
            if data.get("type") == "ping":
                await websocket.send_json({"type": "pong"})
    except WebSocketDisconnect:
        session_manager.disconnect_client(meeting_id, websocket)


@app.websocket("/ws/audio/{meeting_id}")
async def ws_audio_ingest(websocket: WebSocket, meeting_id: str):
    """
    供 macOS Swift 原生壳直推双轨 16 kHz mono float32 PCM 音频帧：
    二进制协议（对齐 shared/protocol.md）：
      Byte 0:     track_id (0 = app 远端轨, 1 = mic 麦克风轨)
      Bytes 1..8: uint64 little-endian 单调时间戳 (ms，帧首样本时间)
      Bytes 9..N: float32 little-endian 16kHz PCM 样本
    文本控制帧（JSON）：
      {"type": "audio.start"} -> 音源启用成功后开始新会议
      {"type": "audio.pause"} -> 立即封口当前在说轮次
      {"type": "audio.resume"} -> 恢复同一场会议
      {"type": "audio.end"}   -> 显式冲刷尾部缓冲并广播 session.finalized
      {"type": "audio.device_status", "payload": {...}} -> 向前端同步权限/音源状态
    """
    await websocket.accept()
    producer_id = f"ws_{uuid.uuid4().hex[:10]}"
    started = False
    flushed = False

    async def begin_capture(resume_id: str | None = None, stream_id: str | None = None) -> bool:
        try:
            resume = None
            if resume_id is not None:
                if not isinstance(resume_id, str) or not MEETING_ID.fullmatch(resume_id):
                    raise ValueError("续录会议 ID 无效")
                path = meeting_directory(resume_id) / "session.tape.json"
                if not path.is_file():
                    raise ValueError("续录会议快照不存在")
                resume = json.loads(await asyncio.to_thread(path.read_text))
            await session_manager.begin_live_audio_session(
                meeting_id, producer_id=producer_id, resume=resume, stream_id=stream_id
            )
            return True
        except Exception as error:
            logger.warning("Transcription engine startup failed: %s", type(error).__name__)
            message = str(error) if isinstance(error, ValueError) else "转录引擎启动失败，请打开模型设置检查。"
            await session_manager.broadcast(meeting_id, {"type": "session.start_failed", "payload": {"message": message}})
            await websocket.close(code=1011)
            return False

    try:
        while True:
            msg = await websocket.receive()
            if msg.get("type") == "websocket.disconnect":
                break
            text_frame = msg.get("text")
            if text_frame:
                try:
                    ctrl = json.loads(text_frame)
                except json.JSONDecodeError:
                    continue
                if not isinstance(ctrl, dict):
                    continue
                ctrl_type = ctrl.get("type")
                if ctrl_type == "audio.start" and not started:
                    started = await begin_capture(ctrl.get("resumeMeetingId"), ctrl.get("streamId"))
                    if not started:
                        return
                elif ctrl_type == "audio.reattach" and not started:
                    sid = ctrl.get("streamId")
                    if isinstance(sid, str) and session_manager.reattach_live_audio_producer(meeting_id, sid, producer_id):
                        started = True
                    else:
                        started = await begin_capture(ctrl.get("resumeMeetingId"), sid if isinstance(sid, str) else None)
                        if not started:
                            return
                elif ctrl_type == "audio.pause" and started:
                    await session_manager.pause_live_audio_session(
                        meeting_id,
                        producer_id=producer_id,
                    )
                elif ctrl_type == "audio.resume" and started:
                    session_manager.resume_live_audio_session(meeting_id, producer_id)
                elif ctrl_type == "audio.end":
                    if started:
                        await session_manager.flush_live_audio_session(meeting_id, producer_id=producer_id)
                    flushed = True
                    break
                elif ctrl_type == "audio.device_status":
                    await session_manager.broadcast(
                        meeting_id,
                        {
                            "type": "audio.device_status",
                            "payload": ctrl.get("payload", {}),
                        },
                    )
                continue

            raw = msg.get("bytes")
            if raw and len(raw) > 9:
                track_byte = raw[0]
                if track_byte not in (0, 1):
                    continue
                timestamp_ms = struct.unpack_from("<Q", raw, 1)[0]
                payload_len = len(raw) - 9
                aligned_len = payload_len - (payload_len % 4)
                if aligned_len <= 0:
                    continue
                if not started:
                    started = await begin_capture()
                    if not started:
                        return
                pcm = np.frombuffer(raw, dtype="<f4", count=aligned_len // 4, offset=9).copy()
                track: Literal["app", "mic"] = "app" if track_byte == 0 else "mic"
                await session_manager.ingest_pcm_chunk(
                    meeting_id=meeting_id,
                    track=track,
                    pcm_16k=pcm,
                    timestamp_ms=int(timestamp_ms),
                    producer_id=producer_id,
                )
    except WebSocketDisconnect:
        pass
    finally:
        if started and not flushed:
            # Give native AudioStreamer a brief reconnect grace window before finalizing on unexpected socket drop.
            await asyncio.sleep(4.5)
            await session_manager.flush_live_audio_session(
                meeting_id,
                producer_id=producer_id,
            )


# ==================== Localhost-Only Atomic Control API ====================


@app.websocket("/ws/control")
async def control_ws(ws: WebSocket):
    client_host = ws.client.host if ws.client else ""
    if client_host not in {"127.0.0.1", "::1", "localhost", "testclient"}:
        await ws.close(code=1008)
        return
    await control_hub.connect(ws)
    try:
        while True:
            msg = await ws.receive_json()
            if isinstance(msg, dict) and msg.get("type") == "control.response":
                control_hub.resolve(msg)
    except WebSocketDisconnect:
        pass
    finally:
        control_hub.disconnect(ws)


@app.get("/api/control/capabilities")
async def api_control_capabilities(request: Request):
    require_local_control_auth(request)
    return control_capabilities()


@app.get("/api/control/state")
async def api_control_state(request: Request):
    require_local_control_auth(request)
    return await control_hub.request("get_state")


@app.get("/api/control/transcript")
async def api_control_transcript(
    request: Request,
    limit: int | None = None,
    since_ms: int | None = None,
    search: str | None = None,
):
    require_local_control_auth(request)
    return await control_hub.request(
        "get_transcript",
        {"limit": limit, "since_ms": since_ms, "search": search},
    )


@app.get("/api/control/board")
async def api_control_board(request: Request):
    require_local_control_auth(request)
    return await control_hub.request("get_board")


@app.post("/api/control/board/node")
async def api_control_create_node(request: Request):
    require_local_control_auth(request)
    body = await request.json()
    return await control_hub.request("create_node", body if isinstance(body, dict) else {})


@app.patch("/api/control/board/node/{node_id:path}")
async def api_control_update_node(node_id: str, request: Request):
    require_local_control_auth(request)
    body = await request.json()
    payload = dict(body) if isinstance(body, dict) else {}
    payload["nodeId"] = node_id
    return await control_hub.request("update_node", payload)


@app.delete("/api/control/board/node/{node_id:path}")
async def api_control_delete_node(node_id: str, request: Request):
    require_local_control_auth(request)
    return await control_hub.request("delete_node", {"nodeId": node_id})


@app.post("/api/control/board/edge")
async def api_control_create_edge(request: Request):
    require_local_control_auth(request)
    body = await request.json()
    return await control_hub.request("create_edge", body if isinstance(body, dict) else {})


@app.delete("/api/control/board/edge/{edge_id:path}")
async def api_control_delete_edge(edge_id: str, request: Request):
    require_local_control_auth(request)
    return await control_hub.request("delete_edge", {"edgeId": edge_id})


@app.post("/api/control/board/focus")
async def api_control_focus(request: Request):
    require_local_control_auth(request)
    body = await request.json()
    return await control_hub.request("focus", body if isinstance(body, dict) else {})


@app.post("/api/control/session/action")
async def api_control_session_action(request: Request):
    require_local_control_auth(request)
    body = await request.json()
    return await control_hub.request("session_action", body if isinstance(body, dict) else {})


@app.post("/api/control/export")
async def api_control_export(request: Request):
    require_local_control_auth(request)
    body = await request.json()
    return await control_hub.request("export", body if isinstance(body, dict) else {})


# 挂载已构建好的前端静态产物（优先读取打包传入的 MASHI_WEB_DIST_DIR，支持独立 Mashi.app 双击即开）
_WEB_DIST_DIR = Path(
    os.getenv("MASHI_WEB_DIST_DIR") or str(Path(__file__).resolve().parents[2] / "web" / "dist")
)
_WEB_INDEX = _WEB_DIST_DIR / "index.html"
if _WEB_INDEX.is_file():
    @app.api_route("/", methods=["GET", "HEAD"], include_in_schema=False)
    @app.api_route("/index.html", methods=["GET", "HEAD"], include_in_schema=False)
    async def frontend_entry():
        # The entry point selects the current build's hashed JS and CSS files.
        return FileResponse(_WEB_INDEX, headers={"Cache-Control": "no-store"})

    app.mount("/", StaticFiles(directory=str(_WEB_DIST_DIR), html=True), name="web_dist")
