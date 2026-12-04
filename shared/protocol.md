# Tape Meeting Copilot — 跨端通信与数据契约

本文件定义三个进程/层之间的统一协议：
- **Native Shell (`native-macos`, Swift)** ↔ **Backend (`backend`, Python)**: 本地 WebSocket（音频二进制流 + 控制事件）
- **Web UI (`web`, React)** ↔ **Backend (`backend`, Python)**: 本地 REST + WebSocket（实时字幕、白板、发言提示、AI 问答）
- **Native Shell (`native-macos`)** ↔ **Web UI (`web`)**: WKWebView JS Bridge（窗口控制、全局热键触发、防录屏开关、打开系统权限设置）

---

## 1. 音频采集推流协议（Native → Backend）

连接：`ws://127.0.0.1:18920/ws/audio/{meeting_id}`

- **JSON 控制帧**：
  - `audio.start`：至少一个所选音源启用后发送。后端准备好转录引擎时广播 `session.reset`，启动失败时广播 `session.start_failed`。
  - `audio.pause`：将已接收的语音封口，保留同一会议。
  - `audio.resume`：恢复同一会议的音频帧。
  - `audio.end`：处理两路尾部缓冲，完成后广播 `session.finalized`。
  - `audio.config`: `{ "type": "audio.config", "sample_rate": 16000, "channels": 1, "format": "float32_le", "tracks": ["app", "mic"] }`
  - `audio.device_status`: `{ "type": "audio.device_status", "track": "app" | "mic", "device_name": "...", "status": "ok" | "disconnected" | "permission_denied", "rms": 0.12 }`
- **二进制音频帧**（小端序头 + Float32 PCM 载荷）：
  - Byte `0`: `track_id` (`0` = `app` 远端应用音轨, `1` = `mic` 本地麦克风音轨)
  - Bytes `1..8`: `uint64` 单调时间戳（毫秒，相对于会议开始）
  - Bytes `9..N`: `16 kHz mono float32` PCM 样本（建议每帧 100ms = 1600 samples = 6400 bytes）

---

## 2. 核心领域数据结构

### 2.1 发言人 (`Speaker`)
```json
{
  "id": "spk_0",
  "display_name": "发言人 A",
  "avatar_id": "line_bot_01",
  "is_confirmed": false,
  "is_me": false,
  "merged_into": null
}
```

### 2.2 逐字稿段落 (`TranscriptSegment`)
```json
{
  "id": "seg_0001",
  "track": "app",
  "start_ms": 12400,
  "end_ms": 15800,
  "speaker_id": "spk_0",
  "speaker_status": "pending | stable | uncertain | manual",
  "status": "partial | final | refined",
  "text": "上次说的周五是全量上线吗？",
  "translation": "Is the Friday release we mentioned last time a full rollout?",
  "overlaps": false,
  "terms": [
    { "term": "全量上线", "start": 7, "end": 11, "explanation": "面向 100% 用户的正式发布" }
  ],
  "intent_tags": ["question"],
  "annotations": [
    {
      "id": "ann_01",
      "kind": "highlight | review | todo | question",
      "source_lang": "original | translation",
      "quote": "周五是全量上线吗",
      "start_offset": 4,
      "end_offset": 12,
      "visibility": "private | shared",
      "assignee": null,
      "due_date": null,
      "resolved": false
    }
  ]
}
```

### 2.3 结构化议题与白板卡片 (`Topic` & `BoardCard`)
```json
{
  "topic_id": "topic_01",
  "title": "周五上线节奏与灰度范围",
  "time_ranges": [{ "start_ms": 12400, "end_ms": 84000 }],
  "cards": [
    {
      "card_id": "card_01",
      "topic_id": "topic_01",
      "kind": "highlight | question | opinion | proposal | decision | todo | disagreement | ai_followup",
      "title": "先做 10% 灰度",
      "body": "周五先按 10% 灰度放量，全量日期下周再确认。",
      "speaker_id": "spk_1",
      "source_segment_ids": ["seg_0001", "seg_0004"],
      "timestamp_ms": 15800,
      "visibility": "private | shared",
      "status": "active | superseded | resolved",
      "version": 2
    }
  ]
}
```
> Excalidraw 同步规则：每张卡片在 Excalidraw 元素上写入 `customData: { cardId, topicId, kind, sourceSegmentIds, timestampMs, managedBy: "tape" }`。增量更新时仅按 `cardId` 更新文字、样式与高度，**绝不覆盖用户手动拖拽后的 `(x, y)` 坐标或用户自绘元素**。

### 2.4 发言提示 (`SpeakPromptPayload`)
```json
{
  "prompt_id": "prm_01",
  "mode": "reply | proactive",
  "trigger_question": "周五是全量，还是先灰度？",
  "candidate_questions": ["周五是全量，还是先灰度？", "测试环境什么时候冻结？"],
  "opening_line": "上次确认的是周五先做 10% 灰度，全量日期还需要确认。",
  "keywords": ["10% 灰度", "全量待定", "上次周会已确认"],
  "citations": [
    {
      "label": "上次周会 · 已确认原话",
      "source_type": "history | current_meeting | reference_doc",
      "target_id": "doc_01#chunk_3",
      "timestamp_ms": null,
      "snippet": "结论：11月28日先进行 10% 灰度发布..."
    }
  ],
  "missing_gaps": ["未明确全量上线日期", "未明确灰度回滚负责人"],
  "conflicts": [],
  "detailed_points": ["建议先同步当前灰度监控指标...", "顺带确认下周一复盘时间..."]
}
```

---

## 3. 实时事件推送（Backend → Web）

连接：`ws://127.0.0.1:18920/ws/session/{meeting_id}`

- `session.state`: 会议状态变更（`idle | testing | recording | paused | ended`）
- `audio.level`: 各路音源实时音量与状态（试音 & 会中指示灯）
- `transcript.upsert`: 新增或更新一条逐字稿（原文流式变化、译文补全、说话人归属稳定、二次精修）
- `speaker.upsert`: 新增、改名、合并发言人
- `board.patch`: 增量新增/修改议题或白板卡片（触发 Excalidraw Diff 同步）
- `prompt.chunk` / `prompt.done`: 发言提示浮窗的流式首句与完整依据
- `system.degraded`: 网络变慢、云端不可用或单路音源断开时的温和告警
