#!/usr/bin/env python3
"""
DeepSeek 真云端全链路实测脚本：
1. 中英双语音频实时流 + DeepSeek 按需中文翻译 + DeepSeek 实时增量大纲提炼 (board.sync)
2. 发言提示三大 PRD 核心场景：有依据 / 缺日期缺负责人（不编造）/ 历史冲突对比
3. 划词提问：术语解释 & 历史依据追问
"""
from __future__ import annotations

import asyncio
import json
import time
import urllib.request
from pathlib import Path

import websockets

BASE_HTTP = "http://127.0.0.1:18920"
BASE_WS = "ws://127.0.0.1:18920"
FIXTURES = Path(__file__).resolve().parent / "fixtures"


def http_json(method: str, path: str, body: dict | None = None) -> dict:
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(
        f"{BASE_HTTP}{path}",
        data=data,
        headers={"Content-Type": "application/json"},
        method=method,
    )
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read().decode())


async def test_bilingual_with_deepseek() -> dict:
    print("=== [测试 1] 中英双语实时音频 + 真 DeepSeek 按需翻译 + 真 DeepSeek 自动脑图 ===")
    meeting_id = "test_deepseek_live"
    finals: dict[str, dict] = {}
    board_syncs: list[dict] = []

    async with websockets.connect(f"{BASE_WS}/ws/session/{meeting_id}") as ws:
        ready = json.loads(await ws.recv())
        print("  WS READY:", ready["payload"]["llm"])
        await asyncio.to_thread(
            http_json,
            "POST",
            f"/api/sessions/{meeting_id}/replay-wav",
            {
                "wavPath": str(FIXTURES / "bilingual_meeting.wav"),
                "speed": 2.5,
                "track": "app",
                "targetLanguage": "zh",
                "enableCloudLLM": True,
            },
        )
        completed_at = None
        while True:
            timeout = 4.5 if completed_at else 40.0
            try:
                raw = await asyncio.wait_for(ws.recv(), timeout=timeout)
            except asyncio.TimeoutError:
                break
            msg = json.loads(raw)
            t, p = msg["type"], msg["payload"]
            if t == "transcript.upsert" and p["status"] == "final":
                finals[p["id"]] = p
                if p.get("translation"):
                    print(f"  [译文补齐] {p['text']}\n         -> {p['translation']}")
            elif t == "board.sync":
                board_syncs.append(p)
                print(
                    f"  [脑图同步 #{len(board_syncs)}] topics={len(p.get('topics', []))}, "
                    f"cards={len(p.get('cards', []))}"
                )
            elif t == "replay.status" and p["state"] == "completed":
                completed_at = time.perf_counter()

    translated_count = sum(1 for v in finals.values() if v.get("translation"))
    print(f"  汇总: 定稿={len(finals)}句, 触发真译文={translated_count}句, 收到真脑图同步={len(board_syncs)}次")
    if board_syncs:
        last_b = board_syncs[-1]
        print("  最新脑图结构预览:")
        for tp in last_b.get("topics", []):
            print(f"    主题: {tp.get('title')} ({tp.get('summary')})")
        for cd in last_b.get("cards", []):
            dets = cd.get("details") or []
            print(f"      - [{cd.get('kind')}] {cd.get('title')} (refs={cd.get('sourceSegmentIds')}) {dets}")
    return {"finalCount": len(finals), "translatedCount": translated_count, "boardSyncs": len(board_syncs)}


def test_speak_prompts() -> list[dict]:
    print("\n=== [测试 2] 真 DeepSeek 发言提示（有依据 / 缺日期缺人 / 历史冲突） ===")
    docs = [
        {
            "title": "上周项目周会纪要 · 11月20日.md",
            "excerpt": "已确认：本周五（11月28日）14:00 仅执行 10% 灰度发布，全量上线日期视周末 SLO 监控在下周一复盘会敲定；双轨鉴权原定保留 14 天；飞书 SSO 曾建议随本版本切换。",
        },
        {
            "title": "v2.4 上线计划与回滚预案.pdf",
            "excerpt": "灰度范围：华东二区 10% 非核心流量，5xx > 0.2% 自动回滚。缺口：测试环境冻结精确时刻与回滚值班签字人尚未填写。",
        },
    ]

    cases = [
        (
            "有依据（回答模式）",
            {
                "intent": "answer",
                "recentSegments": [
                    {"startMs": 18000, "speakerName": "Alex", "text": "周五是直接全量上线，还是先做 10% 灰度？"}
                ],
                "reviewQuotes": [],
                "docs": docs,
                "offlineMode": False,
            },
        ),
        (
            "缺日期缺负责人（不编造）",
            {
                "intent": "answer",
                "recentSegments": [
                    {"startMs": 148000, "speakerName": "发言人 C", "text": "测试环境具体几点冻结、谁负责灰度回滚签字？"}
                ],
                "reviewQuotes": [],
                "docs": docs,
                "offlineMode": False,
            },
        ),
        (
            "历史冲突 + 会中回顾（发言模式）",
            {
                "intent": "speak",
                "recentSegments": [
                    {
                        "startMs": 168000,
                        "speakerName": "林琳",
                        "text": "双轨鉴权我倾向只保留 7 天，14 天维护成本太高；飞书 SSO 我建议拆到下个迭代。",
                    }
                ],
                "reviewQuotes": ["确认老版本客户端双轨鉴权最小兼容周期"],
                "docs": docs,
                "offlineMode": False,
            },
        ),
    ]

    out = []
    for label, payload in cases:
        res = http_json("POST", "/api/llm/speak-prompt", payload)
        print(f"  [{label}] latency={res.get('latencyMs')}ms, degraded={res.get('degraded')}")
        print(f"    开口句: {res.get('openingLine')}")
        print(f"    关键词: {res.get('keywords')}")
        print(f"    缺口项: {res.get('missingGaps')}")
        out.append({"case": label, **res})
    return out


def test_ask_selection() -> list[dict]:
    print("\n=== [测试 3] 真 DeepSeek 划词提问 ===")
    cases = [
        (
            "术语解释",
            {
                "segmentId": "seg_02",
                "quote": "SLO 曲线",
                "question": "解释该词语与本场语境含义",
                "contextText": "我建议周五先上 10% 灰度，重点观察华东二区的 SLO 曲线，错误率超过 0.2% 自动回滚。",
                "offlineMode": False,
            },
        ),
        (
            "自定义追问",
            {
                "segmentId": "seg_05",
                "quote": "双轨鉴权我倾向只保留 7 天",
                "question": "这和上次周会纪要有什么冲突，我应该怎么确认？",
                "contextText": "上周纪要原定保留 14 天双轨鉴权窗口；林琳本场提出缩减为 7 天。",
                "offlineMode": False,
            },
        ),
    ]
    out = []
    for label, payload in cases:
        res = http_json("POST", "/api/llm/ask-selection", payload)
        print(f"  [{label}] latency={res.get('latencyMs')}ms, degraded={res.get('degraded')}")
        print(f"    回答: {res.get('answer')}")
        out.append({"case": label, **res})
    return out


async def main() -> None:
    print("HEALTH:", json.dumps(http_json("GET", "/api/health"), ensure_ascii=False))
    http_json("POST", "/api/models/warmup", {})
    r1 = await test_bilingual_with_deepseek()
    r2 = test_speak_prompts()
    r3 = test_ask_selection()
    out_path = Path(__file__).resolve().parent / "last_deepseek_report.json"
    out_path.write_text(
        json.dumps({"bilingual": r1, "speakPrompts": r2, "askSelection": r3}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    print(f"\nDeepSeek 实测报告已写入: {out_path}")


if __name__ == "__main__":
    asyncio.run(main())
