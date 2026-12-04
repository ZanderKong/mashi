from __future__ import annotations

import asyncio
import json
import math
import re
import time
import traceback
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, Literal

import httpx
import numpy as np
from fastapi import WebSocket

from app.recordings import MeetingRecording, meeting_directory
from app.llm.usage import current_meeting
from app.session.review import reread_audio
from app.asr.base import ASREngine, StreamingTranscriptEvent
from app.asr.cloud import CloudMeetingASR, CloudSpeech
from app.model_settings import ModelSettings
from app.config import settings
from app.llm.provider import LightweightLLMProvider
from app.schemas import TranscriptCorrection
from app.session.board_merge import merge_outline_snapshot
from app.session.echo_dedup import CrossTrackEchoFilter

GEOMETRY_AVATARS = [
    "geo_circle_brick",
    "geo_square_sage",
    "geo_triangle_slate",
    "geo_diamond_amber",
    "geo_hexagon_plum",
    "geo_circle_teal",
    "geo_square_olive",
    "geo_triangle_terracotta",
]


class MeetingSessionManager:
    """
    单机会议会话调度器：
    - 接收来自 Swift 原生壳的实时双轨 PCM 音频，或 WAV 实时回放器的真实音频块
    - 调度本地 MLX ASR/Diarization 引擎（放线程池，不阻塞 WebSocket 心跳）
    - 维护说话人几何形象映射，异步调度轻量 DeepSeek 翻译与辅助提示
    - 向前端 WebSocket 客户端广播标准化实时事件
    """

    def __init__(self, asr_engine: ASREngine, llm: LightweightLLMProvider, models: ModelSettings | None = None) -> None:
        self.asr = asr_engine
        self.llm = llm
        self.models = models
        self._cloud_asr: dict[str, CloudMeetingASR] = {}
        self._hybrid_audio: dict[str, dict[str, list[tuple[int, int, np.ndarray]]]] = {}
        self._hybrid_tasks: dict[str, asyncio.Task] = {}
        self._hybrid_profile: dict[str, dict[str, Any]] = {}
        self.starting_models = False
        self.reviewing_audio = False
        self._clients: dict[str, set[WebSocket]] = {}
        self._speaker_map: dict[str, dict[tuple[str, int], dict[str, Any]]] = {}
        self._importance_windows: dict[str, list[tuple[int, int]]] = {}
        self._transcript_corrections: dict[str, list[TranscriptCorrection]] = {}
        self._finals_history: dict[str, list[dict[str, Any]]] = {}
        self._replay_tasks: dict[str, asyncio.Task] = {}
        self._replay_stop_events: dict[str, asyncio.Event] = {}
        self._replay_finalize_flags: dict[str, bool] = {}
        self._epochs: dict[str, int] = {}
        self._active_producers: dict[str, str] = {}
        self._active_stream_ids: dict[str, str] = {}
        self._meeting_titles: dict[str, str] = {}
        self._latest_board: dict[str, dict[str, Any]] = {}
        self._outline_watermark: dict[str, int] = {}
        self._outline_requested: dict[str, int] = {}
        self._outline_last_triggered_at: dict[str, float] = {}
        self._outline_timer_tasks: dict[str, asyncio.Task] = {}
        self._echo_filter = CrossTrackEchoFilter()
        self._finalized_epochs: dict[str, int] = {}
        self._session_status: dict[str, str] = {}
        self._max_audio_ms: dict[str, int] = {}
        self._recordings: dict[str, MeetingRecording] = {}
        self._meeting_ids: dict[str, str] = {}
        self._time_offsets: dict[str, int] = {}
        self._hotwords: dict[str, list[str]] = {}
        self._session_configs: dict[str, dict[str, Any]] = {}
        self._bg_tasks: dict[str, set[asyncio.Task]] = {}
        # MLX Metal 推理固定在单一工作线程执行，确保上下文安全与零并发竞争
        self._mlx_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="tape-mlx")

    def set_session_config(
        self,
        meeting_id: str,
        target_language: str = "zh",
        offline_mode: bool = False,
        enable_cloud_llm: bool = True,
        outline_every_segments: int = 4,
    ) -> dict[str, Any]:
        cfg = {
            "targetLanguage": "en" if target_language == "en" else "zh",
            "offlineMode": bool(offline_mode),
            "outlineEverySegments": outline_every_segments,
            "enableCloudLLM": bool(enable_cloud_llm) and not bool(offline_mode),
        }
        self._session_configs[meeting_id] = cfg
        return cfg

    def get_session_config(self, meeting_id: str) -> dict[str, Any]:
        return self._session_configs.get(
            meeting_id,
            {"targetLanguage": "zh", "offlineMode": False, "enableCloudLLM": True, "outlineEverySegments": 4},
        )

    def set_hotwords(self, meeting_id: str, hotwords: list[str]) -> list[str]:
        cleaned: list[str] = []
        seen: set[str] = set()
        for w in hotwords:
            s = str(w or "").strip()
            if s and s.lower() not in seen:
                seen.add(s.lower())
                cleaned.append(s)
                if len(cleaned) >= 60:
                    break
        self._hotwords[meeting_id] = cleaned
        if hasattr(self.asr, "set_hotwords"):
            self.asr.set_hotwords(cleaned)
        return cleaned

    def get_hotwords(self, meeting_id: str) -> list[str]:
        return list(self._hotwords.get(meeting_id, []))

    def _cancel_bg_tasks(self, meeting_id: str) -> None:
        timer = self._outline_timer_tasks.pop(meeting_id, None)
        if timer and not timer.done():
            timer.cancel()
        tasks = self._bg_tasks.pop(meeting_id, set())
        for t in tasks:
            if not t.done():
                t.cancel()

    def _spawn_bg_task(self, meeting_id: str, coro) -> asyncio.Task:
        token = current_meeting.set(self._meeting_ids.get(meeting_id))
        try:
            task = asyncio.create_task(coro)
        finally:
            current_meeting.reset(token)
        bucket = self._bg_tasks.setdefault(meeting_id, set())
        bucket.add(task)
        task.add_done_callback(lambda t: bucket.discard(t))
        return task

    async def _run_mlx(self, fn, *args, **kwargs):
        loop = asyncio.get_running_loop()
        return await loop.run_in_executor(self._mlx_executor, lambda: fn(*args, **kwargs))

    async def connect_client(self, meeting_id: str, ws: WebSocket) -> None:
        await ws.accept()
        self._clients.setdefault(meeting_id, set()).add(ws)
        epoch = self._epochs.get(meeting_id, 0)
        await ws.send_json(
            {
                "type": "system.ready",
                "payload": {
                    "meetingId": meeting_id,
                    "epoch": epoch,
                    "asrLoaded": self.asr.is_loaded(),
                    "asrEngine": self.models.profile("asr")["model"] if self.models else "Qwen3-ASR + Nemotron",
                    "llm": self.llm.status(),
                    "sampleWavExists": settings.SAMPLE_WAV_PATH.exists(),
                },
            }
        )
        # 晚加入或重连的窗口立即获得本场完整快照，不再停留在空画面或演示剧本
        if epoch > 0:
            speakers = list(self._speaker_map.get(meeting_id, {}).values())
            finals = list(self._finals_history.get(meeting_id, []))
            board = self._latest_board.get(meeting_id)
            max_end_ms = self._max_audio_ms.get(meeting_id, 0)
            for item in finals:
                max_end_ms = max(max_end_ms, int(item.get("endMs", 0) or 0))
            is_finalized = self._finalized_epochs.get(meeting_id) == epoch
            session_status = self._session_status.get(
                meeting_id, "ended" if is_finalized else "recording"
            )
            persistent_id = self._meeting_ids.get(meeting_id)
            saved = None
            if persistent_id:
                try:
                    saved = json.loads((meeting_directory(persistent_id) / "session.tape.json").read_text())
                except (OSError, ValueError):
                    pass
            await ws.send_json(
                {
                    "type": "session.snapshot",
                    "payload": {
                        "epoch": epoch,
                        "meetingId": persistent_id,
                        "saved": saved,
                        "meetingTitle": self._meeting_titles.get(meeting_id, "实时会议记录"),
                        "sessionStatus": "ended" if session_status == "ending" else session_status,
                        "finalized": is_finalized,
                        "elapsedSeconds": int(round(max_end_ms / 1000.0)),
                        "speakers": speakers,
                        "segments": finals,
                        "board": board,
                        "topics": board.get("topics") if isinstance(board, dict) else [],
                        "cards": board.get("cards") if isinstance(board, dict) else [],
                    },
                }
            )

    def disconnect_client(self, meeting_id: str, ws: WebSocket) -> None:
        conns = self._clients.get(meeting_id)
        if conns:
            conns.discard(ws)

    async def broadcast(self, meeting_id: str, message: dict[str, Any]) -> None:
        conns = list(self._clients.get(meeting_id, set()))
        dead: list[WebSocket] = []
        for ws in conns:
            try:
                await ws.send_json(message)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.disconnect_client(meeting_id, ws)

    def _ensure_speaker(
        self, meeting_id: str, track: Literal["app", "mic"], speaker_idx: int
    ) -> tuple[dict[str, Any], bool]:
        smap = self._speaker_map.setdefault(meeting_id, {})
        key = (track, speaker_idx)
        if key in smap:
            return smap[key], False

        ordinal = len(smap)
        recording = self._recordings.get(meeting_id)
        code = chr(ord("A") + (ordinal % 26))
        avatar = GEOMETRY_AVATARS[ordinal % len(GEOMETRY_AVATARS)]
        track_hint = "远端音轨" if track == "app" else "现场麦克风"
        spk = {
            "id": f"{recording.id if recording else 'live'}_{track}_spk_{speaker_idx}",
            "code": code,
            "displayName": f"发言人 {code}",
            "avatarId": avatar,
            "roleHint": f"{track_hint} · 可点击改名",
            "isConfirmed": False,
        }
        smap[key] = spk
        return spk, True

    async def _handle_asr_events(
        self,
        meeting_id: str,
        events: list[StreamingTranscriptEvent],
        target_language: str = "zh",
        enable_cloud_llm: bool = True,
        epoch: int | None = None,
    ) -> None:
        active_epoch = self._epochs.get(meeting_id, 0)
        if epoch is not None and epoch != active_epoch:
            return
        cur_epoch = active_epoch

        offset = self._time_offsets.get(meeting_id, 0)
        recording = self._recordings.get(meeting_id)
        for ev in events:
            if self._epochs.get(meeting_id, 0) != cur_epoch:
                return
            seg_start = ev.start_ms + offset
            seg_end = ev.end_ms + offset
            seg_id = f"{recording.id}_{ev.segment_id}" if recording else ev.segment_id

            # 仅在 app + mic 双轨同时活跃时启用外放回声去重，单轨录音完全旁路
            if ev.track == "app":
                retro_echo_ids = self._echo_filter.record_app_utterance(
                    meeting_id, ev.text, seg_start, seg_end, is_final=(ev.event_type == "final")
                )
                if retro_echo_ids:
                    hist_ref = self._finals_history.get(meeting_id)
                    if hist_ref:
                        drop_set = set(retro_echo_ids)
                        self._finals_history[meeting_id] = [item for item in hist_ref if item.get("id") not in drop_set]
            elif ev.track == "mic":
                if self._echo_filter.is_mic_echo(
                    meeting_id, ev.text, seg_start, seg_end, is_final=(ev.event_type == "final")
                ):
                    continue

            if ev.speaker_index is None:
                speaker_id = "spk_pending"
                speaker_status = "pending"
            else:
                spk, created = self._ensure_speaker(meeting_id, ev.track, ev.speaker_index)
                speaker_id = spk["id"]
                speaker_status = "stable"
                if created:
                    await self.broadcast(
                        meeting_id,
                        {"type": "speaker.upsert", "payload": {**spk, "epoch": cur_epoch}},
                    )

            seg_payload = {
                "id": seg_id,
                "epoch": cur_epoch,
                "track": ev.track,
                "startMs": seg_start,
                "endMs": seg_end,
                "speakerId": speaker_id,
                "speakerStatus": speaker_status,
                "status": "partial" if ev.event_type == "partial" else "final",
                "text": ev.text,
                "overlaps": ev.overlaps,
                "terms": [],
                "intentTags": ["question"] if ("?" in ev.text or "？" in ev.text) else [],
                "annotations": [],
                "asrLatencyMs": ev.asr_latency_ms,
            }
            await self.broadcast(meeting_id, {"type": "transcript.upsert", "payload": seg_payload})

            # 仅对定稿句异步翻译，并按「句数 OR 时间(20s)」双重触发白板增量更新（新增+检查+调整）
            if ev.event_type == "final":
                if ev.track == "mic":
                    self._echo_filter.record_mic_final(meeting_id, seg_id, ev.text, seg_start, seg_end)
                hist = self._finals_history.setdefault(meeting_id, [])
                hist.append(
                    {
                        **seg_payload,
                        "speakerName": self._speaker_map.get(meeting_id, {})
                        .get((ev.track, ev.speaker_index or -1), {})
                        .get("displayName", speaker_id),
                    }
                )
                if enable_cloud_llm or self.llm.status()["localConfigured"]:
                    self._spawn_bg_task(
                        meeting_id,
                        self._translate_and_patch(
                            meeting_id, cur_epoch, seg_payload["id"], seg_payload["text"], target_language
                        ),
                    )
                    self._maybe_trigger_outline(meeting_id, cur_epoch)

    def _maybe_trigger_outline(self, meeting_id: str, cur_epoch: int) -> None:
        """白板双重触发：新增定稿 >= cadence（默认 4 句） OR 距上次触发 >= 20 秒且有新内容。"""
        hist = self._finals_history.get(meeting_id, [])
        if len(hist) < 2:
            return
        cadence = int(self.get_session_config(meeting_id).get("outlineEverySegments") or 4)
        last_req = self._outline_requested.get(meeting_id, 0)
        pending = len(hist) - last_req
        if pending <= 0:
            return
        now = time.monotonic()
        last_ts = self._outline_last_triggered_at.get(meeting_id, 0.0)
        elapsed = now - last_ts if last_ts > 0 else 999.0

        if pending >= cadence or elapsed >= 20.0:
            timer = self._outline_timer_tasks.pop(meeting_id, None)
            if timer and not timer.done():
                timer.cancel()
            self._outline_requested[meeting_id] = len(hist)
            self._outline_last_triggered_at[meeting_id] = now
            full_history = list(hist)
            final_seq = len(hist)
            self._spawn_bg_task(
                meeting_id,
                self._refresh_outline(
                    meeting_id,
                    cur_epoch,
                    full_history,
                    source_final_count=final_seq,
                ),
            )
            return

        # 未满句数但已有新内容：挂载 20s 时间兜底定时器，防止长段落聚合导致白板停滞
        existing_timer = self._outline_timer_tasks.get(meeting_id)
        if not existing_timer or existing_timer.done():
            wait_sec = max(2.0, 20.0 - elapsed) if last_ts > 0 else 20.0

            async def _delayed_flush() -> None:
                try:
                    await asyncio.sleep(wait_sec)
                    if self._epochs.get(meeting_id, 0) != cur_epoch:
                        return
                    if self._session_status.get(meeting_id) in {"ending", "ended"}:
                        return
                    cur_hist = self._finals_history.get(meeting_id, [])
                    if len(cur_hist) > self._outline_requested.get(meeting_id, 0) and len(cur_hist) >= 2:
                        self._outline_requested[meeting_id] = len(cur_hist)
                        self._outline_last_triggered_at[meeting_id] = time.monotonic()
                        await self._refresh_outline(
                            meeting_id,
                            cur_epoch,
                            list(cur_hist),
                            source_final_count=len(cur_hist),
                        )
                except asyncio.CancelledError:
                    pass

            self._outline_timer_tasks[meeting_id] = self._spawn_bg_task(meeting_id, _delayed_flush())

    def add_importance(self, meeting_id: str, epoch: int, start_ms: int, end_ms: int) -> bool:
        if not epoch or self._epochs.get(meeting_id) != epoch or not 0 < end_ms - start_ms <= 16000:
            return False
        windows = self._importance_windows.setdefault(meeting_id, [])
        windows.append((start_ms, end_ms))
        del windows[:-32]
        return True

    def _correct_board(self, meeting_id: str, board: dict[str, Any]) -> dict[str, Any]:
        edits = self._transcript_corrections.get(meeting_id, [])
        if not edits:
            return board
        cards = []
        for card in board.get("cards", []):
            current = dict(card)
            for edit in edits:
                if edit.segmentId not in current.get("sourceSegmentIds", []):
                    continue
                def corrected(value: str) -> str:
                    return edit.replacement.join(
                        part.replace(edit.original, edit.replacement) for part in value.split(edit.replacement)
                    )
                for field in ("title", "body", "assignee", "dueDate"):
                    if isinstance(current.get(field), str):
                        current[field] = corrected(current[field])
                if current.get("details"):
                    current["details"] = [
                        corrected(detail) for detail in current["details"]
                    ]
            cards.append(current)
        return {**board, "cards": cards}

    async def apply_transcript_corrections(
        self, meeting_id: str, epoch: int, edits: list[TranscriptCorrection]
    ) -> list[str]:
        if not epoch or self._epochs.get(meeting_id) != epoch:
            return []
        history = self._finals_history.get(meeting_id, [])
        accepted = []
        for edit in edits:
            for index in range(len(history) - 1, -1, -1):
                item = history[index]
                if item.get("id") != edit.segmentId:
                    continue
                if item["text"] != edit.before or edit.original == edit.replacement:
                    break
                positions = (match.start() for match in re.finditer(re.escape(edit.original), edit.before))
                if not any(
                    edit.before[:offset] + edit.replacement + edit.before[offset + len(edit.original):] == edit.after
                    for offset in positions
                ):
                    break
                revised = {
                    **item, "text": edit.after, "rawText": item.get("rawText", edit.before),
                    "textRevision": item.get("textRevision", 0) + 1,
                }
                revised.pop("translation", None)
                history[index] = revised
                cfg = self.get_session_config(meeting_id)
                if cfg["enableCloudLLM"] and not cfg["offlineMode"]:
                    self._spawn_bg_task(meeting_id, self._translate_and_patch(
                        meeting_id, epoch, edit.segmentId, edit.after, cfg["targetLanguage"],
                    ))
                self._transcript_corrections.setdefault(meeting_id, []).append(edit)
                accepted.append(edit.segmentId)
                break
        if accepted and meeting_id in self._latest_board:
            self._latest_board[meeting_id] = self._correct_board(meeting_id, self._latest_board[meeting_id])
        return accepted

    async def _refresh_outline(
        self,
        meeting_id: str,
        epoch: int,
        recent_history: list[dict[str, Any]],
        source_final_count: int | None = None,
    ) -> None:
        if self._epochs.get(meeting_id, 0) != epoch:
            return
        cfg = self.get_session_config(meeting_id)
        is_offline = bool(cfg["offlineMode"] or not cfg["enableCloudLLM"])
        seq = source_final_count if source_final_count is not None else len(recent_history)
        prev_board = self._latest_board.get(meeting_id) or {}
        windows = self._importance_windows.get(meeting_id, [])
        persistent_id = self._meeting_ids.get(meeting_id)
        saved_segments: dict[str, dict[str, Any]] = {}
        saved_docs: list[dict[str, Any]] = []
        locked_ids: set[str] = set()
        deleted_ids: set[str] = set()
        if persistent_id:
            try:
                path = meeting_directory(persistent_id) / "session.tape.json"
                saved = json.loads(await asyncio.to_thread(path.read_text))
                saved_segments = {
                    item["id"]: item
                    for item in saved.get("segments", [])
                    if isinstance(item, dict)
                    and isinstance(item.get("id"), str)
                    and (item.get("textRevision") or item.get("speakerStatus") == "manual")
                }
                saved_docs = [
                    d for d in (saved.get("docs") or [])
                    if isinstance(d, dict) and d.get("status", "ready") == "ready"
                ]
                board_changes = saved.get("boardChanges") or {}
                if isinstance(board_changes, dict):
                    deleted_ids = {str(x) for x in (board_changes.get("deletedIds") or []) if x}
                    edited_texts = board_changes.get("editedTexts") or {}
                    if isinstance(edited_texts, dict):
                        locked_ids.update(str(k) for k in edited_texts.keys() if k)
                    for custom in board_changes.get("customNodes") or []:
                        if isinstance(custom, dict) and custom.get("id"):
                            locked_ids.add(str(custom["id"]))
            except (OSError, ValueError):
                pass
        full_history = [{**item, **saved_segments.get(item["id"], {})} for item in recent_history]
        preferred = [
            {**item, "userImportant": True}
            if any(item.get("endMs", 0) >= begin and item.get("startMs", 0) <= end for begin, end in windows)
            else item
            for item in full_history
        ]
        result = await self.llm.summarize_outline(
            preferred,
            offline_mode=is_offline,
            existing_topics=list(prev_board.get("topics", [])),
            existing_cards=list(prev_board.get("cards", [])),
            docs=saved_docs,
            locked_ids=locked_ids,
            deleted_ids=deleted_ids,
        )
        if self._epochs.get(meeting_id, 0) != epoch or not result or self._session_status.get(meeting_id) in {"ending", "ended"}:
            return
        # 同场单调版本门禁：若更高序号的大纲已发布，直接丢弃迟到的旧版本
        watermark = self._outline_watermark.get(meeting_id, 0)
        if seq <= watermark:
            return
        self._outline_watermark[meeting_id] = seq
        cumulative = merge_outline_snapshot(
            self._latest_board.get(meeting_id, {}),
            result,
            locked_ids=locked_ids,
            deleted_ids=deleted_ids,
        )
        board_payload = {**self._correct_board(meeting_id, cumulative), "version": seq}
        self._latest_board[meeting_id] = board_payload
        await self.broadcast(
            meeting_id, {"type": "board.sync", "payload": {**board_payload, "epoch": epoch}}
        )

    async def _translate_and_patch(
        self, meeting_id: str, epoch: int, segment_id: str, text: str, target_language: str
    ) -> None:
        if self._epochs.get(meeting_id, 0) != epoch:
            return
        cfg = self.get_session_config(meeting_id)
        is_offline = bool(cfg["offlineMode"] or not cfg["enableCloudLLM"])
        glossary_hint = "、".join(self._hotwords.get(meeting_id, [])[:30])
        translation = await self.llm.translate_if_needed(
            text,
            target_language=target_language or cfg["targetLanguage"],
            glossary_hint=glossary_hint,
            offline_mode=is_offline,
        )
        if self._epochs.get(meeting_id, 0) != epoch or not translation:
            return
        # 同步写回本场定稿缓存，确保晚加入窗口快照也包含译文
        revision = 0
        for item in reversed(self._finals_history.get(meeting_id, [])):
            if item.get("id") == segment_id:
                if item.get("text") != text:
                    return
                item["translation"] = translation
                revision = item.get("textRevision", 0)
                break
        # 只发译文补丁，绝不覆盖前端可能已人工拆分的半句原文
        await self.broadcast(
            meeting_id,
            {
                "type": "transcript.patch",
                "payload": {"id": segment_id, "epoch": epoch, "translation": translation, "textRevision": revision},
            },
        )

    async def review_audio(self, meeting_id: str) -> list[dict[str, Any]]:
        if self.models_locked():
            raise ValueError("停止正在进行的录音后才能复核音频")
        self.reviewing_audio = True
        task = asyncio.create_task(self._run_mlx(reread_audio, self.asr, meeting_id))
        try:
            return await asyncio.shield(task)
        except asyncio.CancelledError:
            await task
            raise
        finally:
            self.reviewing_audio = False

    def models_locked(self) -> bool:
        return self.starting_models or self.reviewing_audio or any(status in {"recording", "paused", "ending"} for status in self._session_status.values())

    def _stop_hybrid_verifier(self, meeting_id: str) -> None:
        task = self._hybrid_tasks.pop(meeting_id, None)
        if task and not task.done():
            task.cancel()
        self._hybrid_audio.pop(meeting_id, None)
        self._hybrid_profile.pop(meeting_id, None)

    def _start_hybrid_verifier(self, meeting_id: str, epoch: int) -> None:
        profile = self._hybrid_profile.get(meeting_id)
        if not profile or not self.models:
            return
        interval = self.models.hybrid_check_seconds()
        prev = self._hybrid_tasks.pop(meeting_id, None)
        if prev and not prev.done():
            prev.cancel()
        self._hybrid_tasks[meeting_id] = self._spawn_bg_task(
            meeting_id, self._hybrid_verify_loop(meeting_id, epoch, interval, profile)
        )

    @staticmethod
    def _normalize_compare_text(text: str) -> str:
        return re.sub(r"[\s，。！？、；：,.!?;:'\"“”‘’（）()\-]+", "", text).lower()

    def _slice_hybrid_audio(self, meeting_id: str, track: str, start_ms: int, end_ms: int) -> np.ndarray | None:
        bucket = (self._hybrid_audio.get(meeting_id) or {}).get(track)
        if not bucket:
            return None
        pad_start = max(0, start_ms - 250)
        pad_end = end_ms + 250
        pieces = []
        for s, e, pcm in bucket:
            if e <= pad_start or s >= pad_end:
                continue
            # Trim boundary chunks accurately
            c_start = max(0, int(round((pad_start - s) * 16))) if pad_start > s else 0
            c_end = min(len(pcm), int(round((pad_end - s) * 16))) if pad_end < e else len(pcm)
            if c_end > c_start:
                pieces.append(pcm[c_start:c_end])
        if not pieces:
            return None
        audio = np.concatenate(pieces)
        if len(audio) < 4000:  # < 250ms
            return None
        return audio

    async def _run_hybrid_verify_pass(self, meeting_id: str, epoch: int, cloud_profile: dict[str, Any]) -> None:
        if self._epochs.get(meeting_id) != epoch:
            return
        cfg = self.get_session_config(meeting_id)
        if cfg["offlineMode"]:
            return
        hist = self._finals_history.get(meeting_id, [])
        candidates = [
            item
            for item in hist
            if not item.get("cloudVerified")
            and item.get("textRevision", 0) == 0
            and len(str(item.get("text") or "").strip()) >= 2
            and item.get("track") in {"app", "mic"}
        ][:8]
        if not candidates:
            return
        hotwords = self.get_hotwords(meeting_id)
        async with httpx.AsyncClient(timeout=12, follow_redirects=False) as client:
            speech = CloudSpeech(cloud_profile, client)
            for item in candidates:
                if self._epochs.get(meeting_id) != epoch:
                    return
                if item.get("textRevision", 0) != 0:
                    item["cloudVerified"] = True
                    continue
                audio = self._slice_hybrid_audio(
                    meeting_id, item["track"], int(item.get("startMs", 0)), int(item.get("endMs", 0))
                )
                if audio is None:
                    item["cloudVerified"] = True
                    continue
                try:
                    refined = (await speech.transcribe(audio, hotwords)).strip()
                except Exception:
                    # Leave unverified so next cycle can retry if network blipped
                    break
                item["cloudVerified"] = True
                if not refined or item.get("textRevision", 0) != 0 or self._epochs.get(meeting_id) != epoch:
                    continue
                if self._normalize_compare_text(refined) == self._normalize_compare_text(str(item.get("text") or "")):
                    continue
                item["rawText"] = item.get("rawText", item["text"])
                item["text"] = refined
                item["cloudRefined"] = True
                await self.broadcast(
                    meeting_id,
                    {
                        "type": "transcript.patch",
                        "payload": {
                            "id": item["id"],
                            "epoch": epoch,
                            "text": refined,
                            "cloudRefined": True,
                            "textRevision": item.get("textRevision", 0),
                        },
                    },
                )
                if cfg["enableCloudLLM"] or self.llm.status()["localConfigured"]:
                    self._spawn_bg_task(
                        meeting_id,
                        self._translate_and_patch(meeting_id, epoch, item["id"], refined, cfg["targetLanguage"]),
                    )

    async def _hybrid_verify_loop(
        self, meeting_id: str, epoch: int, interval: int, cloud_profile: dict[str, Any]
    ) -> None:
        try:
            while self._epochs.get(meeting_id) == epoch:
                await asyncio.sleep(max(15, interval))
                if self._epochs.get(meeting_id) != epoch:
                    return
                if self._session_status.get(meeting_id) not in {"recording", "paused"}:
                    return
                await self._run_hybrid_verify_pass(meeting_id, epoch, cloud_profile)
        except asyncio.CancelledError:
            return

    async def _prepare_asr(self, meeting_id: str, epoch: int) -> None:
        previous = self._cloud_asr.pop(meeting_id, None)
        if previous:
            await previous.abort()
        self._stop_hybrid_verifier(meeting_id)
        self.starting_models = True
        try:
            strategy = self.models.asr_strategy() if self.models else "local"
            offline = self.get_session_config(meeting_id)["offlineMode"]

            def build_cloud(profile: dict) -> CloudMeetingASR:
                async def emit(event):
                    cfg = self.get_session_config(meeting_id)
                    await self._handle_asr_events(meeting_id, [event], cfg["targetLanguage"], cfg["enableCloudLLM"], epoch)

                async def failure(message):
                    if self._epochs.get(meeting_id) == epoch:
                        await self.broadcast(meeting_id, {"type": "asr.error", "payload": {"message": message, "epoch": epoch}})

                return CloudMeetingASR(profile, emit, failure, lambda: self.get_hotwords(meeting_id))

            if strategy == "local" or (strategy == "hybrid" and offline):
                if not self.asr.is_loaded():
                    await self._run_mlx(self.asr.load)
                await self._run_mlx(self.asr.reset_session)
                return

            if strategy == "cloud":
                profile = self.models.cloud_asr_profile() if self.models else {"provider": "local"}
                if not self.models or not self.models.data["enableCloudAsr"] or offline:
                    raise ValueError("当前未允许云端转录，请检查模型设置中的语音转录授权。")
                if not profile.get("apiKey"):
                    raise ValueError("当前云端转录模型需要 API Key。")
                self._cloud_asr[meeting_id] = build_cloud(profile)
                return

            # strategy == "hybrid": local real-time + periodic cloud verification
            cloud_profile = self.models.cloud_asr_profile() if self.models else None
            try:
                if not self.asr.is_loaded():
                    await self._run_mlx(self.asr.load)
                await self._run_mlx(self.asr.reset_session)
            except Exception:
                # If local model weights are missing/unavailable, fall back cleanly to cloud if configured
                if self.models and self.models.data["enableCloudAsr"] and cloud_profile and cloud_profile.get("apiKey"):
                    self._cloud_asr[meeting_id] = build_cloud(cloud_profile)
                    return
                raise
            if self.models and self.models.data["enableCloudAsr"] and cloud_profile and cloud_profile.get("apiKey"):
                self._hybrid_audio[meeting_id] = {"app": [], "mic": []}
                self._hybrid_profile[meeting_id] = cloud_profile
        finally:
            self.starting_models = False

    async def suspend_cloud_asr(self, meeting_id: str) -> None:
        if cloud := self._cloud_asr.get(meeting_id):
            await cloud.cancel_pending()
        self._stop_hybrid_verifier(meeting_id)

    async def _finish_asr(self, meeting_id: str, close: bool) -> bool:
        cloud = self._cloud_asr.get(meeting_id)
        if not cloud:
            return False
        if self.get_session_config(meeting_id)["offlineMode"]:
            if close:
                await cloud.abort()
        else:
            await cloud.drain(close=close)
        if close:
            self._cloud_asr.pop(meeting_id, None)
        return True

    async def begin_live_audio_session(
        self, meeting_id: str, title: str | None = None, producer_id: str | None = None,
        resume: dict[str, Any] | None = None, stream_id: str | None = None,
    ) -> int:
        """原生 macOS 开始真实双轨/单麦收音时调用：切换会议代次、取消旧异步任务、清掉演示剧本"""
        if self.reviewing_audio or self.starting_models or self._session_status.get(meeting_id) == "ending":
            raise ValueError("音频引擎正在复核或初始化，请稍后开始录制")
        await self.stop_wav_replay(meeting_id, finalize=False)
        self._cancel_bg_tasks(meeting_id)
        epoch = self._epochs.get(meeting_id, 0) + 1
        await self._prepare_asr(meeting_id, epoch)
        self._epochs[meeting_id] = epoch
        if producer_id:
            self._active_producers[meeting_id] = producer_id
        else:
            self._active_producers[meeting_id] = f"live_{epoch}"
        if stream_id:
            self._active_stream_ids[meeting_id] = stream_id
        else:
            self._active_stream_ids.pop(meeting_id, None)
        history = list(resume.get("segments", [])) if resume else []
        history = [segment for segment in history if isinstance(segment, dict) and segment.get("status") != "partial"]
        offset = max([int((resume or {}).get("elapsedSeconds") or 0) * 1000] +
                     [int(segment.get("endMs") or 0) for segment in history])
        persistent_id = str(resume["meetingId"]) if resume else uuid.uuid4().hex
        recording = MeetingRecording(persistent_id, offset)
        self._recordings[meeting_id] = recording
        self._meeting_ids[meeting_id] = persistent_id
        self._time_offsets[meeting_id] = offset
        self._speaker_map[meeting_id] = {}
        self._finals_history[meeting_id] = history
        self._importance_windows.pop(meeting_id, None)
        self._transcript_corrections.pop(meeting_id, None)
        self._latest_board.pop(meeting_id, None)
        self._outline_watermark[meeting_id] = len(history)
        self._outline_requested[meeting_id] = len(history)
        self._outline_last_triggered_at.pop(meeting_id, None)
        self._echo_filter.reset(meeting_id)
        self._session_status[meeting_id] = "recording"
        self._max_audio_ms[meeting_id] = offset
        now_label = time.strftime("%H:%M")
        meeting_title = title or (resume or {}).get("meetingTitle") or f"实时会议记录 · {now_label}"
        self._meeting_titles[meeting_id] = meeting_title
        await self.broadcast(
            meeting_id,
            {
                "type": "session.reset",
                "payload": {
                    "epoch": epoch,
                    "meetingTitle": meeting_title,
                    "source": "native_audio",
                    "meetingId": persistent_id,
                    "resumed": bool(resume),
                },
            },
        )
        self._start_hybrid_verifier(meeting_id, epoch)
        return epoch

    async def pause_live_audio_session(
        self,
        meeting_id: str,
        producer_id: str | None = None,
        target_language: str | None = None,
        enable_cloud_llm: bool | None = None,
    ) -> None:
        if producer_id and self._active_producers.get(meeting_id) != producer_id:
            return
        self._session_status[meeting_id] = "paused"
        cfg = self.get_session_config(meeting_id)
        eff_lang = target_language or cfg["targetLanguage"]
        eff_cloud = (
            cfg["enableCloudLLM"] and not cfg["offlineMode"]
            if enable_cloud_llm is None
            else bool(enable_cloud_llm and not cfg["offlineMode"])
        )
        epoch = self._epochs.get(meeting_id, 0)
        if await self._finish_asr(meeting_id, close=False):
            return
        if hasattr(self.asr, "seal_pause"):
            for track in ("app", "mic"):
                sealed = await self._run_mlx(self.asr.seal_pause, track)
                if sealed:
                    await self._handle_asr_events(
                        meeting_id,
                        sealed,
                        target_language=eff_lang,
                        enable_cloud_llm=eff_cloud,
                        epoch=epoch,
                    )

    def reattach_live_audio_producer(self, meeting_id: str, stream_id: str, producer_id: str) -> bool:
        if (
            stream_id
            and self._active_stream_ids.get(meeting_id) == stream_id
            and self._session_status.get(meeting_id) in {"recording", "paused"}
        ):
            self._active_producers[meeting_id] = producer_id
            return True
        return False

    def resume_live_audio_session(self, meeting_id: str, producer_id: str) -> None:
        if self._active_producers.get(meeting_id) == producer_id and self._session_status.get(meeting_id) == "paused":
            self._session_status[meeting_id] = "recording"

    async def flush_live_audio_session(
        self,
        meeting_id: str,
        target_language: str | None = None,
        enable_cloud_llm: bool | None = None,
        producer_id: str | None = None,
    ) -> None:
        """原生收音停止时冲刷双轨尾部音频，等待最后一轮大纲收口后再广播定稿完成事件"""
        if producer_id and self._active_producers.get(meeting_id) != producer_id:
            return
        cfg = self.get_session_config(meeting_id)
        eff_lang = target_language or cfg["targetLanguage"]
        eff_cloud = (
            cfg["enableCloudLLM"] and not cfg["offlineMode"]
            if enable_cloud_llm is None
            else bool(enable_cloud_llm and not cfg["offlineMode"])
        )
        epoch = self._epochs.get(meeting_id, 0)
        if self._finalized_epochs.get(meeting_id) == epoch:
            return
        recorded = meeting_id in self._recordings
        if recorded:
            self._session_status[meeting_id] = "ending"
        cloud = await self._finish_asr(meeting_id, close=True)
        for track in (() if cloud else ("app", "mic")):
            tail_events = await self._run_mlx(self.asr.flush, track)
            if tail_events:
                await self._handle_asr_events(
                    meeting_id,
                    tail_events,
                    target_language=eff_lang,
                    enable_cloud_llm=eff_cloud,
                    epoch=epoch,
                )
        if hybrid_profile := self._hybrid_profile.get(meeting_id):
            try:
                await asyncio.wait_for(self._run_hybrid_verify_pass(meeting_id, epoch, hybrid_profile), timeout=6.0)
            except Exception:
                pass
            self._stop_hybrid_verifier(meeting_id)
        if self._epochs.get(meeting_id, 0) == epoch and self._finalized_epochs.get(meeting_id) != epoch:
            # 散会前同步等待最后一轮大纲收口（设 12 秒上限），确保 finalized 之后导出不会漏掉末句决定
            hist = self._finals_history.get(meeting_id, [])
            if not recorded and eff_cloud and len(hist) >= 2 and len(hist) > self._outline_watermark.get(meeting_id, 0):
                try:
                    await asyncio.wait_for(
                        self._refresh_outline(
                            meeting_id,
                            epoch,
                            list(hist),
                            source_final_count=len(hist),
                        ),
                        timeout=12.0,
                    )
                except Exception:
                    pass
            self._finalized_epochs[meeting_id] = epoch
            self._session_status[meeting_id] = "ended"
            await self.broadcast(
                meeting_id,
                {
                    "type": "session.finalized",
                    "payload": {
                        "epoch": epoch,
                        "finalCount": len(hist),
                    },
                },
            )

    async def ingest_pcm_chunk(
        self,
        meeting_id: str,
        track: Literal["app", "mic"],
        pcm_16k: np.ndarray,
        timestamp_ms: int,
        target_language: str | None = None,
        enable_cloud_llm: bool | None = None,
        producer_id: str | None = None,
    ) -> list[StreamingTranscriptEvent]:
        if producer_id and self._active_producers.get(meeting_id) != producer_id:
            return []
        cfg = self.get_session_config(meeting_id)
        eff_lang = target_language or cfg["targetLanguage"]
        eff_cloud = (
            cfg["enableCloudLLM"] and not cfg["offlineMode"]
            if enable_cloud_llm is None
            else bool(enable_cloud_llm and not cfg["offlineMode"])
        )
        epoch = self._epochs.get(meeting_id, 0)
        offset = self._time_offsets.get(meeting_id, 0)
        if recording := self._recordings.get(meeting_id):
            try:
                await asyncio.to_thread(recording.append, track, timestamp_ms, pcm_16k)
            except OSError:
                await self.broadcast(meeting_id, {"type": "recording.error", "payload": {
                    "epoch": epoch, "message": "录音写入失败，请检查存储目录与磁盘空间。"
                }})
        chunk_start_ms = int(offset + timestamp_ms)
        chunk_end_ms = int(chunk_start_ms + round(len(pcm_16k) * 1000.0 / 16000.0))
        self._max_audio_ms[meeting_id] = max(self._max_audio_ms.get(meeting_id, 0), chunk_end_ms)
        if hybrid_tracks := self._hybrid_audio.get(meeting_id):
            buf = hybrid_tracks.setdefault(track, [])
            buf.append((chunk_start_ms, chunk_end_ms, pcm_16k.copy()))
            cutoff = chunk_end_ms - 240_000
            while buf and buf[0][1] < cutoff:
                buf.pop(0)
        rms = float(np.sqrt(np.mean(pcm_16k * pcm_16k))) if len(pcm_16k) else 0.0
        if rms > 0.005:
            self._echo_filter.register_track_activity(meeting_id, track)
        await self.broadcast(
            meeting_id,
            {
                "type": "audio.level",
                "payload": {
                    "epoch": epoch,
                    "track": track,
                    "rms": round(min(1.0, rms * 4.5), 3),
                    "timestampMs": timestamp_ms,
                },
            },
        )
        if cloud := self._cloud_asr.get(meeting_id):
            if not cfg["offlineMode"]:
                token = current_meeting.set(self._meeting_ids.get(meeting_id))
                try:
                    cloud.feed(track, pcm_16k, timestamp_ms)
                finally:
                    current_meeting.reset(token)
            return []
        events = await self._run_mlx(self.asr.feed_audio, track, pcm_16k, timestamp_ms)
        if events:
            await self._handle_asr_events(
                meeting_id,
                events,
                target_language=eff_lang,
                enable_cloud_llm=eff_cloud,
                epoch=epoch,
            )
        return events

    async def start_wav_replay(
        self,
        meeting_id: str,
        wav_path: Path | None = None,
        speed: float = 1.0,
        max_seconds: float | None = None,
        track: Literal["app", "mic"] = "app",
        target_language: str = "zh",
        enable_cloud_llm: bool = True,
    ) -> dict[str, Any]:
        target_path = wav_path or settings.SAMPLE_WAV_PATH
        if self.reviewing_audio or self.starting_models or self._session_status.get(meeting_id) == "ending":
            raise ValueError("音频引擎正在复核或初始化，请稍后回放")
        if not target_path.exists():
            raise FileNotFoundError(f"找不到音频文件：{target_path}")

        await self.stop_wav_replay(meeting_id, finalize=False)
        self._cancel_bg_tasks(meeting_id)

        epoch = self._epochs.get(meeting_id, 0) + 1
        await self._prepare_asr(meeting_id, epoch)
        self._epochs[meeting_id] = epoch
        producer_id = f"replay_{epoch}"
        self._active_producers[meeting_id] = producer_id
        self._speaker_map[meeting_id] = {}
        self._recordings.pop(meeting_id, None)
        self._meeting_ids.pop(meeting_id, None)
        self._time_offsets.pop(meeting_id, None)
        self._finals_history[meeting_id] = []
        self._importance_windows.pop(meeting_id, None)
        self._transcript_corrections.pop(meeting_id, None)
        self._latest_board.pop(meeting_id, None)
        self._outline_watermark[meeting_id] = 0
        self._outline_requested[meeting_id] = 0
        self._session_status[meeting_id] = "recording"
        self._max_audio_ms[meeting_id] = 0
        meeting_title = f"实时音频转写 · {target_path.name}"
        self._meeting_titles[meeting_id] = meeting_title

        await self.broadcast(
            meeting_id,
            {
                "type": "session.reset",
                "payload": {
                    "epoch": epoch,
                    "meetingTitle": meeting_title,
                    "source": str(target_path),
                },
            },
        )

        stop_event = asyncio.Event()
        self._replay_stop_events[meeting_id] = stop_event
        self._replay_finalize_flags[meeting_id] = True
        self._start_hybrid_verifier(meeting_id, epoch)

        task = asyncio.create_task(
            self._run_wav_replay(
                meeting_id=meeting_id,
                wav_path=target_path,
                speed=max(0.25, min(8.0, speed)),
                max_seconds=max_seconds,
                track=track,
                target_language=target_language,
                enable_cloud_llm=enable_cloud_llm,
                epoch=epoch,
                producer_id=producer_id,
                stop_event=stop_event,
            )
        )
        self._replay_tasks[meeting_id] = task
        return {"started": True, "epoch": epoch, "wavPath": str(target_path), "speed": speed}

    async def stop_wav_replay(self, meeting_id: str, finalize: bool = True) -> None:
        task = self._replay_tasks.pop(meeting_id, None)
        stop_event = self._replay_stop_events.pop(meeting_id, None)
        if not task or task.done():
            return
        if finalize and stop_event is not None:
            # 散会保全模式：停止继续喂新帧，让 _run_wav_replay 走完与自然结束一致的尾部冲刷与 finalized 广播
            self._replay_finalize_flags[meeting_id] = True
            stop_event.set()
            try:
                await task
            except asyncio.CancelledError:
                pass
        else:
            # 丢弃回放模式（如切回演示剧本或开启新会话）
            self._replay_finalize_flags[meeting_id] = False
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass

    async def _run_wav_replay(
        self,
        meeting_id: str,
        wav_path: Path,
        speed: float,
        max_seconds: float | None,
        track: Literal["app", "mic"],
        target_language: str,
        enable_cloud_llm: bool,
        epoch: int,
        producer_id: str,
        stop_event: asyncio.Event,
    ) -> None:
        from mlx_audio.audio_io import read as read_audio
        from scipy.signal import resample_poly

        try:
            audio, rate = await asyncio.to_thread(read_audio, str(wav_path), dtype="float32", nchannels=1)
            if rate != 16000:
                divisor = math.gcd(16000, rate)
                audio = await asyncio.to_thread(
                    lambda: resample_poly(audio, 16000 // divisor, rate // divisor).astype(np.float32)
                )
            if max_seconds is not None and max_seconds > 0:
                audio = audio[: int(round(max_seconds * 16000))]

            total_sec = len(audio) / 16000.0
            chunk_sec = 0.5  # 每 500ms 喂一次，兼顾低延迟和低开销
            chunk_samples = int(16000 * chunk_sec)
            wall_start = time.perf_counter()
            final_count = 0
            stopped_early = False

            await self.broadcast(
                meeting_id,
                {
                    "type": "replay.status",
                    "payload": {
                        "epoch": epoch,
                        "state": "running",
                        "totalSeconds": round(total_sec, 1),
                        "speed": speed,
                        "message": f"正在以 {speed}x 实时流式回放 {wav_path.name}（共 {total_sec:.1f}s）",
                    },
                },
            )

            for offset in range(0, len(audio), chunk_samples):
                if self._epochs.get(meeting_id) != epoch:
                    return
                if stop_event.is_set():
                    stopped_early = True
                    break
                chunk = audio[offset : offset + chunk_samples]
                # 严格传递当前帧首样本对应的会议时间戳（ms）
                ts_ms = int(round((offset / 16000.0) * 1000))
                audio_pos_sec = min(total_sec, (offset + len(chunk)) / 16000.0)

                # 模拟真实时间推进（等待期间一旦收到散会停止信号立刻跳出并保全已送达音频）
                target_wall = audio_pos_sec / speed
                elapsed_wall = time.perf_counter() - wall_start
                wait_sec = target_wall - elapsed_wall
                if wait_sec > 0:
                    try:
                        await asyncio.wait_for(stop_event.wait(), timeout=wait_sec)
                        stopped_early = True
                        break
                    except asyncio.TimeoutError:
                        pass

                if stop_event.is_set():
                    stopped_early = True
                    break

                events = await self.ingest_pcm_chunk(
                    meeting_id=meeting_id,
                    track=track,
                    pcm_16k=chunk,
                    timestamp_ms=ts_ms,
                    target_language=target_language,
                    enable_cloud_llm=enable_cloud_llm,
                    producer_id=producer_id,
                )
                final_count += sum(1 for e in events if e.event_type == "final")

            if self._epochs.get(meeting_id) != epoch:
                return

            # 自然结束与手动散会共用同一套尾部冲刷与 finalized 幂等广播，绝不丢失已听到的最后一句
            if self._finalized_epochs.get(meeting_id) != epoch:
                cloud = await self._finish_asr(meeting_id, close=True)
                tail_events = [] if cloud else await self._run_mlx(self.asr.flush, track)
                if tail_events:
                    await self._handle_asr_events(
                        meeting_id,
                        tail_events,
                        target_language=target_language,
                        enable_cloud_llm=enable_cloud_llm,
                        epoch=epoch,
                    )
                    final_count += sum(1 for e in tail_events if e.event_type == "final")

                if self._epochs.get(meeting_id) != epoch:
                    return

                # 散会/回放结束前若仍有未汇总进白板的尾句（非 4 的倍数），补触发一次最终大纲收口
                hist = self._finals_history.get(meeting_id, [])
                if enable_cloud_llm and len(hist) >= 2 and len(hist) > self._outline_watermark.get(meeting_id, 0):
                    self._spawn_bg_task(
                        meeting_id,
                        self._refresh_outline(
                            meeting_id,
                            epoch,
                            list(hist),
                            source_final_count=len(hist),
                        ),
                    )

                self._finalized_epochs[meeting_id] = epoch
                self._session_status[meeting_id] = "ended"
                await self.broadcast(
                    meeting_id,
                    {
                        "type": "session.finalized",
                        "payload": {
                            "epoch": epoch,
                            "finalCount": len(hist),
                        },
                    },
                )

            await self.broadcast(
                meeting_id,
                {
                    "type": "replay.status",
                    "payload": {
                        "epoch": epoch,
                        "state": "stopped" if stopped_early else "completed",
                        "totalSeconds": round(total_sec, 1),
                        "wallSeconds": round(time.perf_counter() - wall_start, 2),
                        "finalSegments": final_count,
                        "speakersDetected": len(self._speaker_map.get(meeting_id, {})),
                        "message": (
                            f"已停止回放并完成尾句定稿：共 {final_count} 句"
                            if stopped_early
                            else f"真实流式回放完成：{final_count} 句，识别 {len(self._speaker_map.get(meeting_id, {}))} 位说话人"
                        ),
                    },
                },
            )
        except asyncio.CancelledError:
            await self.broadcast(
                meeting_id,
                {"type": "replay.status", "payload": {"epoch": epoch, "state": "stopped", "message": "已停止回放"}},
            )
            raise
        except Exception as exc:
            traceback.print_exc()
            await self.broadcast(
                meeting_id,
                {
                    "type": "replay.status",
                    "payload": {"epoch": epoch, "state": "error", "message": f"流式回放异常：{exc}"},
                },
            )
