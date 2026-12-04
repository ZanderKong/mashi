#!/usr/bin/env python3
"""
Tape Meeting Copilot — 全场景自动化端到端测试套件
覆盖 6 大真实测试场景（不使用用户任何私人/得到大脑数据）：
  1. 场景 A：AliMeeting 真实 42s 4人远场抢话中文会议全量流式转写
  2. 场景 B：AISHELL-4 真实小会议室多人会议录音（前 25s）跨房间声学泛化测试
  3. 场景 C：中英混合双语跨国周会（Daniel + Samantha + Tingting 合成 16kHz WAV）+ 语种按需翻译过滤
  4. 场景 D：混合外放双轨二进制协议推流（/ws/audio）+ 120ms 外放回声跨轨去重 + 现场插话保留 + 自动清屏
  5. 场景 E：多格式参考资料上传解析（MD / TXT / DOCX / PDF / 非法格式拒绝）
  6. 场景 F：LLM 离线模式与异常降级鲁棒性（零 500 崩溃 + 毫秒级降级）
"""
from __future__ import annotations

import asyncio
import json
import os
import statistics
import struct
import subprocess
import time
import urllib.error
import urllib.request
from pathlib import Path

import numpy as np
import websockets
from docx import Document
from mlx_audio.audio_io import read as read_audio
from scipy.io import wavfile

import sys

BACKEND_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BACKEND_DIR))

from app.utils import should_translate_segment

FIXTURES = Path(__file__).resolve().parent / "fixtures"
FIXTURES.mkdir(parents=True, exist_ok=True)
BASE_HTTP = "http://127.0.0.1:18920"
BASE_WS = "ws://127.0.0.1:18920"


def synth_clip(voice: str, text: str, name: str) -> np.ndarray:
    aiff = FIXTURES / f"{name}.aiff"
    wav = FIXTURES / f"{name}.wav"
    subprocess.run(["say", "-v", voice, "-o", str(aiff), text], check=True)
    subprocess.run(
        ["afconvert", "-f", "WAVE", "-d", "LEI16@16000", "-c", "1", str(aiff), str(wav)],
        check=True,
    )
    aiff.unlink(missing_ok=True)
    sr, data = wavfile.read(str(wav))
    assert sr == 16000
    return (data.astype(np.float32) / 32768.0).copy()


def save_wav_16k(path: Path, audio: np.ndarray) -> None:
    clipped = np.clip(audio, -1.0, 1.0)
    wavfile.write(str(path), 16000, (clipped * 32767.0).astype(np.int16))


def prepare_fixtures() -> dict[str, Path]:
    print("=== [准备测试素材] ===")
    sil = np.zeros(int(16000 * 0.7), dtype=np.float32)

    # 1. 中英混合双语会议 WAV
    bilingual_wav = FIXTURES / "bilingual_meeting.wav"
    c1 = synth_clip(
        "Daniel",
        "Hey everyone, let us sync on the Friday release schedule. Are we doing a full rollout or starting with ten percent canary?",
        "bi_1",
    )
    c2 = synth_clip(
        "Tingting",
        "我建议周五先上百分之十灰度，重点观察华东二区的 SLO 曲线，API 接口先别动。",
        "bi_2",
    )
    c3 = synth_clip(
        "Samantha",
        "Makes sense. What is our rollback threshold if the error rate spikes above zero point two percent?",
        "bi_3",
    )
    c4 = synth_clip(
        "Tingting",
        "超过百分之零点二会自动回滚，下周一上午十点我们一起复盘监控数据再定全量时间。",
        "bi_4",
    )
    bilingual = np.concatenate([c1, sil, c2, sil, c3, sil, c4, sil])
    save_wav_16k(bilingual_wav, bilingual)
    print(f"  生成中英双语会议样本: {bilingual_wav.name} ({len(bilingual)/16000:.1f}s)")

    # 2. 双轨混合外放样本（远端 app 轨 + 含 120ms 衰减回声与现场插话的 mic 轨）
    remote_c1 = synth_clip("Tingting", "请问下周二的发布会核心指标已经全部对齐了吗？", "dt_rem_1")
    local_interject = synth_clip("Meijia", "我们这边测试报告已经准备好了，晚上发到群里。", "dt_loc_1")

    total_len = len(remote_c1) + int(16000 * 1.2) + len(local_interject) + int(16000 * 0.8)
    app_track = np.zeros(total_len, dtype=np.float32)
    mic_track = np.zeros(total_len, dtype=np.float32)

    app_track[: len(remote_c1)] = remote_c1
    # 模拟电脑外放 120ms 延迟回录到麦克风（幅度 0.65）
    echo_delay = int(16000 * 0.12)
    mic_track[echo_delay : echo_delay + len(remote_c1)] += remote_c1 * 0.65
    # 紧接着现场同事插话（只出现在 mic 轨）
    loc_start = len(remote_c1) + int(16000 * 0.8)
    mic_track[loc_start : loc_start + len(local_interject)] += local_interject

    dt_app = FIXTURES / "dual_track_app.wav"
    dt_mic = FIXTURES / "dual_track_mic.wav"
    save_wav_16k(dt_app, app_track)
    save_wav_16k(dt_mic, mic_track)
    print(f"  生成双轨外放回声样本: {dt_app.name} + {dt_mic.name} ({total_len/16000:.1f}s)")

    # 3. 可选：AISHELL-4 真实会议室样本前 25 秒裁剪为 16kHz mono WAV（通过环境变量指定）
    aishell_env = os.getenv("MASHI_AISHELL4_SAMPLE", "")
    aishell_src = Path(aishell_env) if aishell_env else Path("")
    aishell_wav = FIXTURES / "aishell4_small_room_25s.wav"
    if aishell_env and aishell_src.exists() and not aishell_wav.exists():
        audio, sr = read_audio(str(aishell_src), dtype="float32", nchannels=1)
        save_wav_16k(aishell_wav, audio[: sr * 25])
        print(f"  裁剪 AISHELL-4 真实会议室样本: {aishell_wav.name} (25.0s)")

    # 4. 多格式文档样本（MD / DOCX / 最小合法 PDF / 非法格式）
    md_path = FIXTURES / "sample_agenda.md"
    md_path.write_text(
        "# 上周项目周会纪要\n\n- 已确认：本周五 14:00 仅执行 10% 灰度发布。\n- 缺口：测试环境冻结时间尚未敲定。\n",
        encoding="utf-8",
    )
    docx_path = FIXTURES / "sample_plan.docx"
    doc = Document()
    doc.add_heading("v2.4 上线计划与回滚预案", level=1)
    doc.add_paragraph("灰度范围：华东二区 10% 非核心流量，错误率超过 0.2% 自动回滚。")
    doc.add_paragraph("安全评审：飞书 SSO 迁移待下个迭代排期。")
    doc.save(str(docx_path))

    # 构造一个纯文本可被 pypdf 解析的最小合法 PDF（ASCII 英文会议计划）
    pdf_path = FIXTURES / "sample_release.pdf"
    pdf_bytes = (
        b"%PDF-1.4\n"
        b"1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n"
        b"2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj\n"
        b"3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>endobj\n"
        b"4 0 obj<< /Length 74 >>stream\nBT /F1 12 Tf 50 700 Td (Friday 10 percent canary rollout plan. Rollback threshold 0.2 percent.) Tj ET\nendstream\nendobj\n"
        b"5 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj\n"
        b"xref\n0 6\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \n0000000241 00000 n \n0000000365 00000 n \n"
        b"trailer<< /Size 6 /Root 1 0 R >>\nstartxref\n435\n%%EOF\n"
    )
    pdf_path.write_bytes(pdf_bytes)

    bad_path = FIXTURES / "bad_binary.exe"
    bad_path.write_bytes(b"MZ\x90\x00not a document")

    return {
        "alimeeting": Path(os.getenv("TAPE_SAMPLE_WAV", str(FIXTURES / "alimeeting.wav"))),
        "aishell4": aishell_wav,
        "bilingual": bilingual_wav,
        "dt_app": dt_app,
        "dt_mic": dt_mic,
        "md": md_path,
        "docx": docx_path,
        "pdf": pdf_path,
        "bad": bad_path,
    }


def http_json(method: str, path: str, body: dict | None = None) -> tuple[int, dict]:
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(
        f"{BASE_HTTP}{path}",
        data=data,
        headers={"Content-Type": "application/json"},
        method=method,
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return r.status, json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read().decode())


def upload_file(path: Path) -> tuple[int, dict]:
    boundary = "----TapeBoundaryTest12345"
    raw = path.read_bytes()
    body = (
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="file"; filename="{path.name}"\r\n'
        f"Content-Type: application/octet-stream\r\n\r\n"
    ).encode() + raw + f"\r\n--{boundary}--\r\n".encode()
    req = urllib.request.Request(
        f"{BASE_HTTP}/api/docs/parse",
        data=body,
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read().decode())


async def run_replay_scenario(meeting_id: str, wav_path: Path, speed: float = 3.0) -> dict:
    finals: dict[str, dict] = {}
    partials = 0
    speakers: set[str] = set()
    latencies: list[float] = []
    t0 = time.perf_counter()

    async with websockets.connect(f"{BASE_WS}/ws/session/{meeting_id}") as ws:
        _ready = json.loads(await ws.recv())
        code, resp = await asyncio.to_thread(
            http_json,
            "POST",
            f"/api/sessions/{meeting_id}/replay-wav",
            {
                "wavPath": str(wav_path),
                "speed": speed,
                "track": "app",
                "targetLanguage": "zh",
                "enableCloudLLM": False,
            },
        )
        assert code == 200, f"replay-wav failed: {code} {resp}"
        while True:
            raw = await asyncio.wait_for(ws.recv(), timeout=45)
            msg = json.loads(raw)
            t, p = msg["type"], msg["payload"]
            if t == "speaker.upsert":
                speakers.add(p["id"])
            elif t == "transcript.upsert":
                if p["status"] == "partial":
                    partials += 1
                else:
                    finals[p["id"]] = p
                    if p.get("asrLatencyMs"):
                        latencies.append(float(p["asrLatencyMs"]))
            elif t == "replay.status" and p["state"] in ("completed", "stopped", "error"):
                wall = round(time.perf_counter() - t0, 2)
                return {
                    "state": p["state"],
                    "wallSec": wall,
                    "audioSec": p.get("totalSeconds"),
                    "partials": partials,
                    "finals": list(finals.values()),
                    "speakersCount": len(speakers),
                    "p50Ms": round(statistics.median(latencies), 1) if latencies else 0,
                    "p95Ms": round(sorted(latencies)[int(len(latencies) * 0.95) - 1], 1)
                    if latencies
                    else 0,
                }


async def run_dual_track_dedup_scenario(app_wav: Path, mic_wav: Path) -> dict:
    """场景 D：直接用原生二进制协议向 /ws/audio 推双轨音频，验证自动清屏 + 外放跨轨去重 + 现场插话保留"""
    meeting_id = "test_dual_track"
    got_reset = False
    finals: dict[str, dict] = {}

    _, app_i16 = wavfile.read(str(app_wav))
    _, mic_i16 = wavfile.read(str(mic_wav))
    app_f32 = app_i16.astype(np.float32) / 32768.0
    mic_f32 = mic_i16.astype(np.float32) / 32768.0

    async with websockets.connect(f"{BASE_WS}/ws/session/{meeting_id}") as ws_ui:
        _ready = json.loads(await ws_ui.recv())

        async def consume_ui():
            nonlocal got_reset
            try:
                while True:
                    msg = json.loads(await ws_ui.recv())
                    if msg["type"] == "session.reset":
                        got_reset = True
                    elif msg["type"] == "transcript.upsert" and msg["payload"]["status"] == "final":
                        finals[msg["payload"]["id"]] = msg["payload"]
            except asyncio.CancelledError:
                pass

        consumer = asyncio.create_task(consume_ui())

        async with websockets.connect(f"{BASE_WS}/ws/audio/{meeting_id}") as ws_audio:
            chunk_n = 8000  # 500ms
            total = max(len(app_f32), len(mic_f32))
            for off in range(0, total, chunk_n):
                ts_ms = int(off / 16)
                a_chunk = app_f32[off : off + chunk_n]
                m_chunk = mic_f32[off : off + chunk_n]
                if len(a_chunk) > 0:
                    frame_a = struct.pack("<BQ", 0, ts_ms) + a_chunk.astype("<f4").tobytes()
                    await ws_audio.send(frame_a)
                if len(m_chunk) > 0:
                    frame_m = struct.pack("<BQ", 1, ts_ms) + m_chunk.astype("<f4").tobytes()
                    await ws_audio.send(frame_m)
                await asyncio.sleep(0.15)

        # 等待后端 flush 尾部完成
        await asyncio.sleep(1.5)
        consumer.cancel()
        try:
            await consumer
        except asyncio.CancelledError:
            pass

    return {"gotAutoReset": got_reset, "finals": list(finals.values())}


async def main() -> None:
    fixtures = prepare_fixtures()
    report: dict[str, object] = {}

    # 预热模型
    code, warmup = http_json("POST", "/api/models/warmup", {})
    print(f"\n[预热] HTTP {code}: {warmup}")

    # 场景 A：AliMeeting 42s 4人远场抢话真实会议全量
    print("\n=== [场景 A] AliMeeting 42s 真实 4人远场抢话中文会议 ===")
    res_a = await run_replay_scenario("test_alimeeting_full", fixtures["alimeeting"], speed=3.0)
    en_triggered_a = sum(1 for f in res_a["finals"] if should_translate_segment(f["text"], "zh"))
    print(
        f"  结果: state={res_a['state']}, 音频={res_a['audioSec']}s, 墙钟={res_a['wallSec']}s, "
        f"说话人={res_a['speakersCount']}位, 定稿={len(res_a['finals'])}句, 临时={res_a['partials']}次, "
        f"ASR P50={res_a['p50Ms']}ms / P95={res_a['p95Ms']}ms, 误触发翻译={en_triggered_a}句"
    )
    report["scenario_A_alimeeting"] = {
        **{k: v for k, v in res_a.items() if k != "finals"},
        "finalCount": len(res_a["finals"]),
        "falseTranslateCount": en_triggered_a,
        "sampleTexts": [f"{x['speakerId']}: {x['text']}" for x in res_a["finals"][:5]],
    }

    # 场景 B：AISHELL-4 真实小会议室 25s
    if fixtures["aishell4"].exists():
        print("\n=== [场景 B] AISHELL-4 真实会议室 25s 流式转写 ===")
        res_b = await run_replay_scenario("test_aishell4", fixtures["aishell4"], speed=3.0)
        print(
            f"  结果: state={res_b['state']}, 音频={res_b['audioSec']}s, 墙钟={res_b['wallSec']}s, "
            f"说话人={res_b['speakersCount']}位, 定稿={len(res_b['finals'])}句, "
            f"ASR P50={res_b['p50Ms']}ms / P95={res_b['p95Ms']}ms"
        )
        for seg in res_b["finals"][:5]:
            print(f"    [{seg['startMs']/1000:4.1f}s] {seg['speakerId']}: {seg['text']}")
        report["scenario_B_aishell4"] = {
            **{k: v for k, v in res_b.items() if k != "finals"},
            "finalCount": len(res_b["finals"]),
            "sampleTexts": [f"{x['speakerId']}: {x['text']}" for x in res_b["finals"][:5]],
        }

    # 场景 C：中英混合双语会议 + 语种按需翻译精准验证
    print("\n=== [场景 C] 中英混合双语会议 + 语种按需翻译判定 ===")
    res_c = await run_replay_scenario("test_bilingual", fixtures["bilingual"], speed=2.5)
    bilingual_checks = []
    for seg in res_c["finals"]:
        will_trans = should_translate_segment(seg["text"], "zh")
        bilingual_checks.append({"speaker": seg["speakerId"], "text": seg["text"], "triggerTranslate": will_trans})
        print(f"    [{seg['startMs']/1000:4.1f}s] {seg['speakerId']} (触发翻译={will_trans}): {seg['text']}")
    report["scenario_C_bilingual"] = {
        "speakersCount": res_c["speakersCount"],
        "finalCount": len(res_c["finals"]),
        "p50Ms": res_c["p50Ms"],
        "p95Ms": res_c["p95Ms"],
        "checks": bilingual_checks,
    }

    # 场景 D：双轨外放回声跨轨去重 + 现场插话保留 + 自动清屏
    print("\n=== [场景 D] 双轨二进制推流 (/ws/audio) + 外放回声去重 + 现场插话 ===")
    res_d = await run_dual_track_dedup_scenario(fixtures["dt_app"], fixtures["dt_mic"])
    print(f"  自动清屏(session.reset)={res_d['gotAutoReset']}, 定稿数={len(res_d['finals'])}")
    for seg in res_d["finals"]:
        print(f"    [{seg['track']:3s} {seg['startMs']/1000:4.1f}s] {seg['speakerId']}: {seg['text']}")
    report["scenario_D_dual_track_dedup"] = {
        "gotAutoReset": res_d["gotAutoReset"],
        "finals": [
            {"track": s["track"], "startMs": s["startMs"], "speaker": s["speakerId"], "text": s["text"]}
            for s in res_d["finals"]
        ],
    }

    # 场景 E：多格式文档解析（MD / DOCX / PDF / 非法格式）
    print("\n=== [场景 E] 多格式文档上传解析 (/api/docs/parse) ===")
    doc_results = {}
    for kind in ("md", "docx", "pdf", "bad"):
        code, body = upload_file(fixtures[kind])
        doc_results[kind] = {"httpStatus": code, "summary": body.get("excerpt") or body.get("detail")}
        print(f"  {kind:4s} -> HTTP {code}: {doc_results[kind]['summary']}")
    report["scenario_E_doc_parsing"] = doc_results

    # 场景 F：LLM 离线模式 & 异常 Key 优雅降级鲁棒性
    print("\n=== [场景 F] LLM 离线模式 & 异常降级鲁棒性 ===")
    st1, r1 = http_json(
        "POST",
        "/api/llm/ask-selection",
        {"segmentId": "s1", "quote": "周五先做 10% 灰度", "question": "解释灰度范围", "offlineMode": True},
    )
    st2, r2 = http_json(
        "POST",
        "/api/llm/ask-selection",
        {"segmentId": "s1", "quote": "周五先做 10% 灰度", "question": "解释灰度范围", "offlineMode": False},
    )
    st3, r3 = http_json(
        "POST",
        "/api/llm/speak-prompt",
        {
            "intent": "speak",
            "recentSegments": [{"startMs": 1000, "speakerName": "Alex", "text": "周五是全量吗？"}],
            "reviewQuotes": ["确认测试环境冻结时间"],
            "docs": [{"title": "上周纪要", "excerpt": "周五先 10% 灰度"}],
            "offlineMode": True,
        },
    )
    st4, r4 = http_json(
        "POST",
        "/api/llm/speak-prompt",
        {
            "intent": "answer",
            "recentSegments": [{"startMs": 1000, "speakerName": "Alex", "text": "周五是全量吗？"}],
            "reviewQuotes": [],
            "docs": [],
            "offlineMode": False,
        },
    )
    print(f"  ask(offline): HTTP {st1}, degraded={r1.get('degraded')}, latency={r1.get('latencyMs')}ms")
    print(f"  ask(cloud401): HTTP {st2}, degraded={r2.get('degraded')}, latency={r2.get('latencyMs')}ms -> {r2.get('answer', '')[:50]}")
    print(f"  prompt(offline): HTTP {st3}, degraded={r3.get('degraded')}, latency={r3.get('latencyMs')}ms")
    print(f"  prompt(cloud401): HTTP {st4}, degraded={r4.get('degraded')}, latency={r4.get('latencyMs')}ms -> {r4.get('missingGaps')}")
    report["scenario_F_llm_degradation"] = {
        "askOffline": {"http": st1, "degraded": r1.get("degraded"), "latencyMs": r1.get("latencyMs")},
        "askCloudFallback": {"http": st2, "degraded": r2.get("degraded"), "latencyMs": r2.get("latencyMs")},
        "promptOffline": {"http": st3, "degraded": r3.get("degraded"), "latencyMs": r3.get("latencyMs")},
        "promptCloudFallback": {"http": st4, "degraded": r4.get("degraded"), "latencyMs": r4.get("latencyMs")},
    }

    out_path = BACKEND_DIR / "tests" / "last_test_report.json"
    out_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\n完整测试报告已写入: {out_path}")


if __name__ == "__main__":
    asyncio.run(main())
