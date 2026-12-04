# Tape Meeting Copilot — 架构设计与 MVP 开发计划

## 1. 产品定位与设计基线

- **平台**：macOS 14.2+（Apple Silicon，16 GB 统一内存友好）。
- **核心场景**：线上单人/多人会议（腾讯会议、飞书、Zoom、Teams、微信语音等）、混合会议（远端 + 本地麦克风）及纯面对面会议（纯麦克风）。
- **视觉语言**：暖白底（`#FAF8F5`）、炭黑正文（`#1F1E1C`）、低饱和砖红强调（`#B64D3E`）；标题中文衬线，字幕与控件清晰无衬线；留白与细线组织信息；原创线描发言人小形象 + 柔和发言起伏动效（支持减少动态效果）。
- **隐私默认**：
  - 音频转写与说话人分离 **100% 本地执行**；
  - 原始音频**默认不落盘**（可选开启保存）；
  - 发言辅助浮窗**默认对录屏与共享屏幕不可见**（`NSWindow.sharingType = .none`，可手动关闭）；
  - 个人高亮与私人标记默认仅在个人白板可见，散会导出共享纪要时显式勾选。

---

## 2. 总体架构（方案 A：极薄 Swift 原生壳 + React 前端 + Python 本地服务）

```mermaid
flowchart LR
    subgraph Native["native-macos (极薄 Swift 壳)"]
        Audio["Core Audio Process Tap + Mic\n(双轨 16kHz PCM)"]
        Hotkey["全局热键\n(⌥Space)"]
        MainWin["主窗口 WKWebView\n(#/meeting)"]
        Panel["置顶防录屏浮窗 NSPanel\n(#/prompt, sharingType=.none)"]
    end

    subgraph Backend["backend (Python FastAPI + asyncio)"]
        Stream["Streaming Pipeline\nNemotron-3 Streaming + Qwen3-ASR 0.6B"]
        Dedup["跨轨时间窗去重 + 人工纠偏优先"]
        LLM["轻量 LLMProvider\n(OpenAI Compatible: DeepSeek / 本地模型)"]
        Docs["词典 & 少量资料解析\n(MD/TXT/PDF/DOCX/粘贴)"]
        Store["会话状态 / 撤销栈 / Markdown 导出"]
    end

    subgraph Web["web (React + TypeScript + Vite)"]
        Transcript["左栏 55%: 杂志风双语逐字稿\n划词浮动工具条 & 发言人动效"]
        Board["右栏 45%: Excalidraw 议题白板\n统一卡片样式 + 选中卡片浮出操作条"]
        PromptView["浮窗视图: 开口句 / 关键词 / 依据跳转"]
    end

    Audio -- "localhost WS 二进制 PCM" --> Stream
    Stream --> Dedup --> Store
    Dedup --> LLM
    Docs --> LLM
    Store -- "localhost WS 实时事件" --> MainWin
    LLM -- "SSE / WS 流式提示" --> Panel
    Hotkey --> Panel
    MainWin --- Transcript
    MainWin --- Board
    Panel --- PromptView
```

### 为什么这套架构最稳？
1. **音频直通后端不绕前端**：Swift 采集的双轨 16kHz PCM 直接走 localhost WebSocket 发给 Python，不经过 WebView/JS 线程，彻底避免 UI 卡顿。
2. **原生 macOS 体验拉满且极轻量**：不引入 Electron 的 Chromium（省 300–400 MB 内存），不引入 Rust 桥接层；`NSPanel` 可在全屏会议上方不抢焦点弹出，且音频权限归属单一 App。
3. **本地流式 ASR + 说话人分离天然闭环**：经核实，本地已有权重 `Nemotron-3-Diarization-MLX` 原生支持 `init_streaming_state()` + `model.feed(chunk, state)` 流式 10ms 级 8 说话人追踪（自带 AOSC/FIFO 跨分钟 ID 保持），配合 `Qwen3-ASR-0.6B-MLX-8bit`（RTF 0.113，峰值 ~1.75 GiB），在 16 GB 机器上余量充裕。
4. **Excalidraw MIT 合规且深度可控**：使用 `@excalidraw/excalidraw`（MIT），按统一设计 Token 增量渲染结构化议题卡片（通过 `customData.cardId` 精准 Diff，保留用户手动拖拽与手绘），选中卡片时在外层 React 浮出紧贴卡片的自定义操作条（回跳原话、改状态、转待办）。
5. **轻量自研 `LLMProvider`**：直接基于官方 `openai` SDK 封装约 150 行统一适配器，默认对接 DeepSeek（利用 Context Caching 保住 P95 ≤ 2 秒首句响应），同时兼容本地 Ollama / MLX-LM Server 及未来 CLI Harness 扩展。

---

## 3. 核心模块设计细节

### 3.1 本地实时转写与说话人流式管线 (`backend/asr/`)
- **双轨输入**：
  - `app` 轨（系统/指定应用音频）：送入 `Nemotron-3 Streaming` 实例，输出活跃语音段与 `spk_0..7` 说话人编号。
  - `mic` 轨（本地麦克风）：同样送入独立 `Nemotron-3 Streaming` 实例；耳机单人模式下可选标记“麦克风默认归属我”，现场多人面对面模式则由模型自动分人。
- **两阶段输出（快出字 + 稳归属）**：
  - **快路径**：活跃语音段每约 0.8–1.0 秒对当前未结束片段调用 `Qwen3-ASR 0.6B`，立刻推 `status: "partial"` 原文给左栏。
  - **稳路径**：说话人静音停顿（~500ms）或段落切分后，输出 `status: "final"` 并锁定说话人归属，触发异步跨轨去重（时间窗 ±1.5s + 文本相似度过滤外放回录）与异步 LLM 译文/术语提取。
- **人工纠偏优先**：用户改名、合并或拆分归属后写入手动覆盖层，后续同说话人新段落自动继承，绝不被模型反覆覆盖，全部操作进撤销栈。

### 3.2 轻量 AI 调度层 (`backend/llm/`)
按任务区分优先级与本地/云端策略：
1. **高优低延迟队列（热键发言提示）**：独立并发通道，优先命中 DeepSeek Context Caching（缓存本场资料 + 历史纪要 + 近期议题摘要），流式优先吐出 `opening_line`（目标 P95 ≤ 2 秒），再补 `keywords`、`citations`、`detailed_points`。
2. **中优队列（划词提问 / 句末译文与术语）**：每句 `final` 后异步补齐译文、词典感知术语释义与提问/提议意图标记；可选开启“语音文本二次上下文精修”。
3. **低优批处理队列（议题白板增量更新）**：每累积 20–30 秒或议题转换时触发增量 JSON Patch，维护“提议 → 决定 → 变更依据”状态机。
4. **弱网 / 纯本地降级**：云端超时或关闭时，静默降级为纯本地字幕 + 人工批注 + 已有白板回跳（或切换至本地 Ollama/MLX-LM 端点）。

### 3.3 Excalidraw 杂志风白板约定 (`web/src/board/`)
- **色彩与字体 Token**：
  - 画布底色：`#FAF8F5`（暖白）
  - 议题 Frame 边框：`#D6CFC7`（细灰线）+ 暖灰标题条
  - 普通观点卡：底 `#FFFFFF` / 框 `#DDD6CE` / 字 `#1F1E1C`
  - 我的重点（高亮）：左强调边/框 `#B64D3E`（低饱和砖红）+ 浅暖底 `#FDF4F2`
  - 已确认决定：深墨绿强调 `#2E6B56` + 徽章文案 `[已决定]`
  - 提议 / 分歧 / AI 建议追问：分别用虚线框、暖琥珀标、浅灰斜体标签区分，避免视觉杂乱。
- **防覆盖增量算法**：维护 `cardPositions: Map<cardId, {x, y, userMoved}>`。若用户拖过某卡，自动标记 `userMoved = true`，后续 AI 更新文本只调整内容与高度，绝不重置位置；顶部提供“一键整理当前议题布局”按钮供手动对齐。

---

## 4. 分阶段 MVP 开发计划

### Milestone 1：项目骨架 + 双轨采集 + 本地实时转写闭环（核心底座）
- **Backend**：搭建 FastAPI + WebSocket 服务，实现 `Nemotron-3 Streaming + Qwen3-ASR 0.6B` 实时流式管线，内置“WAV 实时回放模拟器”用于零硬件依赖自动化回归测试，并验证真实延迟与内存。
- **Native macOS**：用 SwiftPM 搭建极薄 macOS App 壳（`WKWebView` 主窗 + 菜单栏状态 + 麦克风与 `Core Audio Process Tap` 应用列表枚举/双轨采集试音）。
- **Web**：初始化 Vite + React + TypeScript + Zustand，实现暖白杂志风基础布局、会前试音页（设备名、实时音量条、试转文字）与实时字幕流展示（含 8 套原创线描小形象与说话动效）。
- **里程碑验收**：播放一段视频/会议音频并同时对着麦克风插话，看到双轨实时出带说话人形象的字幕，外放跨轨去重生效，中途拔掉/断开一路有明确提示。

### Milestone 2：轻量 DeepSeek 封装 + 双语逐字稿全交互 + 词典与资料
- **Backend**：实现轻量 `LLMProvider`（DeepSeek + 本地兼容端点 + 降级）、词典管理、少量文件导入（MD/TXT/PDF/DOCX/粘贴）、稳定句异步补译文/术语/意图、可选二次精修。
- **Web**：实现左栏划词浮动工具条（快速提问、自定义提问、高亮、待回顾/待做/疑问、改归属含半句拆分预览与整人合并）、全局撤销栈、滚动暂停跟随与“回到实时”。
- **里程碑验收**：在双语字幕中划半句提问、高亮并改归发言人 B 后撤销，操作期间字幕不抢滚动；断网验证纯本地字幕与人工标记可用。

### Milestone 3：Excalidraw 结构化议题白板 + 双向回跳
- **Web + Backend**：集成 `@excalidraw/excalidraw`（MIT），落地杂志风卡片渲染器、顶部议题时间轴、增量白板更新（含“提议 → 决定”变更追踪）及“我的重点”优先呈现；实现选中卡片外层 React 浮动操作条（回跳左栏原话、转待办、改状态）。
- **里程碑验收**：模拟“提议周五上线 → 确认改为周五评估”，白板保留变更链与时间戳；手动拖动卡片并手绘批注后，AI 再次更新卡片不覆盖用户操作。

### Milestone 4：全局热键 + 防录屏置顶发言辅助浮窗
- **Native macOS**：注册系统全局热键，实现 `.nonactivatingPanel` + `sharingType = .none` 独立浮窗（全屏会议上方弹出不抢焦点，共享屏幕不可见）。
- **Backend + Web**：实现 `#/prompt` 浮窗视图与低延迟流式发言提示引擎（基于 DeepSeek Context Caching），覆盖“有依据 / 缺日期缺负责人 / 历史冲突”三类逻辑；点击跳转入口联动定位主窗口原话或导入资料。
- **里程碑验收**：在会议软件前台按热键，2 秒内看到可直接开口的答法、关键词和 ≤3 个跳转入口；录屏/共享屏幕测试确认浮窗隐藏。

### Milestone 5：散会校对、隐私控制、Markdown 导出与长会压测
- **Full Stack**：结束即停收音，生成可编辑纪要（按议题组织结论、行动项、负责人、期限、待确认与原文引用），提供私人标记公开勾选预览、Markdown 复制/导出、本地保存或立即销毁选择。
- **验收**：逐项通过 PRD 末页 6 大验收场景，并用 20–30 分钟会议音频压测内存、延迟与跨分钟说话人稳定性。
