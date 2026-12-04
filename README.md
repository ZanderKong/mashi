<p align="center">
  <img src="web/public/mashi-icon.svg" alt="Mashi Logo" width="84" height="84" />
</p>

<h1 align="center">Mashi</h1>

<p align="center">
  <strong>会议辅助 · 自动转录与白板绘制</strong><br/>
  面向 macOS 的实时双轨语音转录、增量思维白板与隐私优先会议助手
</p>

<p align="center">
  <a href="./README.en.md">English</a> ·
  <a href="./docs/ARCHITECTURE.md">架构文档</a> ·
  <a href="./shared/protocol.md">实时协议</a> ·
  <a href="./CONTRIBUTING.md">参与贡献</a> ·
  <a href="./LICENSE">MIT License</a>
</p>

---

## 为什么做 Mashi

传统会议记录工具往往只吐出一大段线性逐字稿，开会过程中既来不及回看，会后也很难一眼看清讨论脉络。

**Mashi** 将 **左栏实时双语转录文稿** 与 **右栏结构化实时思维白板** 结合在同一工作台：

- **听会不漏点**：支持 macOS 原生「系统音频 + 麦克风」双轨同步采集与外放回声去重，三种转录引擎模式自由切换（仅本地 MLX / 本地 + 云端 / 仅云端）。
- **边开会边画白板**：基于 `@xyflow/react`（React Flow）构建的极简竖向多树白板；AI 按「句数或时间」双重触发机制读取完整会议上下文，以**局部增量操作（增 / 改 / 移 / 并 / 删）**持续更新议题树，同时完整保留你手动编辑过的节点。
- **随时介入与联动**：支持白板卡片双击无框原位编辑、拖拽调序/改父级/拆出独立节点、右侧圆点拖出虚线关联箭头、自定义贴纸筛选与悬停微缩小地图；点击任意白板节点立即滚动并高亮左侧对应原话。
- **快速提词与文档问答**：悬停底部「更多工具」展开会议控制，点击「快速提词」（默认 `⌥Space`）呼出防录屏提词浮窗；划词提问自动结合已导入的参考文档（Markdown / PDF / DOCX）给出带来源引用的回答。
- **隐私默认本地**：原始音频默认不落盘；API Key 与会议数据均保存在用户本机，仓库内零硬编码密钥；支持共享屏幕时自动隐藏应用窗口。

---

## 核心功能一览

| 模块 | 能力说明 |
| :--- | :--- |
| **双轨收音与回声去重** | macOS 14.2+ Core Audio Process Tap 采集单应用/全部系统音频 + 麦克风独立轨道；双轨同时开启时自动抑制扬声器串入麦克风的重复文本 |
| **三种语音转录模式** | **本地 + 云端**（Apple Silicon MLX 实时流式转录 + 云端说话人/语种增强）、**仅本地**（离线 `Qwen3-ASR 0.6B MLX + Nemotron Diarization`）、**仅云端**（兼容 OpenAI / DashScope 等实时语音服务） |
| **实时思维白板（React Flow）** | 确定性竖向多树排版（不同议题横向并排、同议题纵向缩进、零重叠）、AI 增量 Board Ops 与用户编辑锁、双击无框编辑、拖拽并入/插序/独立节点、虚线指向连线、悬停微缩小地图 |
| **自定义贴纸与视觉排版** | 支持自由增删改贴纸（图标、配色、名称）、控制图标/名称多选显示、右键四列纯图标快捷打标、底部按贴纸一键筛选、议题树间距 / 节点圆角 / 线框粗细 / 发言人显隐等完整外观定制 |
| **划词问答与批量纠错** | 在转录文稿划词即时解释、追问（结合参考文档引用 `《文档名》`）、批注评论与局部纠错；纠错批处理与白板整体检查均采用「时间或数量（OR）」双触发机制 |
| **归档与多格式导出** | 本地自动保存会议快照，支持 ZIP/JSON 无损归档还原，以及导出 Markdown 纪要与高清白板 PNG 图片 |

---

## 系统架构

```text
┌─────────────────────────────────────────────────────────────────────────┐
│                    native-macos (Swift / macOS 14.2+)                   │
│  WKWebView 主窗 · Core Audio Process Tap 双轨采集 · 全局热键 · 防录屏浮窗  │
└───────────────────────────────────┬─────────────────────────────────────┘
                                    │ WebSocket (16kHz PCM) / Native Bridge
                                    ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                    backend (Python 3.11+ / FastAPI)                     │
│  双轨回声去重 · 本地 MLX ASR / 云端 ASR · 增量 Board Ops · 文档解析与问答  │
└───────────────────────────────────┬─────────────────────────────────────┘
                                    │ HTTP + WebSocket (127.0.0.1:18920)
                                    ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                 web (React 18 + TypeScript + Vite + @xyflow/react)      │
│    极简启动台 · 实时双语转录栏 · React Flow 竖向多树白板 · 快速提词与导出    │
└─────────────────────────────────────────────────────────────────────────┘
```

### 目录结构

```text
.
├── native-macos/       # Swift 原生 macOS 壳（Core Audio 双轨采集、全局热键、防录屏浮窗）
│   ├── Sources/        # Swift 源码
│   └── Resources/      # Info.plist 模板
├── backend/            # Python 本地引擎（FastAPI、WebSocket、MLX/云端 ASR、LLM 增量白板与问答）
├── web/                # React + TypeScript + Vite 前端（转录文稿、React Flow 白板、设置与导出）
├── shared/             # 前后端实时事件与协议文档
├── docs/               # 架构设计与功能说明文档
├── scripts/            # macOS 打包脚本（package-macos.sh）
├── start-dev.sh        # 本地一键开发启动脚本
└── .env.example        # 环境变量配置模板（不含任何密钥）
```

---

## 环境要求

- **操作系统**：macOS 14.2+（推荐 Apple Silicon M 系列芯片，16 GB+ 统一内存；使用单应用内录需 macOS 14.2+）
- **运行依赖**：
  - Node.js 20+ 与 `pnpm`
  - Python 3.11+（本地离线模型模式需 Apple Silicon + `mlx` / `mlx-audio`）
  - Xcode Command Line Tools / Swift 5.10+（编译 macOS 原生桌面壳）

---

## 快速开始

### 1. 克隆仓库并准备环境变量

```bash
git clone https://github.com/ZanderKong/mashi.git
cd mashi
cp .env.example .env
```

打开 `.env`，按你的使用方式填写对应项（**请勿将 `.env` 提交到 Git**）：

- 使用云端 LLM（白板整理、划词问答、提词）：填写 `DEEPSEEK_API_KEY`（或直接在应用内 **设置 → 模型与策略** 中配置任意 OpenAI 兼容接口）。
- 使用本地离线语音模型：设置 `TAPE_MODEL_DIR` 指向包含 `Qwen3-ASR-0.6B-MLX-8bit` 与 `Nemotron-3-Diarization-MLX` 权重的本地目录。

### 2. 安装后端与前端依赖

```bash
# Python 后端
cd backend
python3 -m venv .venv
.venv/bin/pip install -e .
cd ..

# Web 前端
cd web
pnpm install
pnpm build
cd ..
```

### 3. 启动方式

**方式 A：一键启动完整开发环境（后端 + Vite 热更新 + Mashi.app）**

```bash
./start-dev.sh
```

**方式 B：仅启动后端与浏览器预览（无需编译 Swift，适合快速体验 UI / 导入音频或归档）**

```bash
cd backend && .venv/bin/uvicorn app.main:app --host 127.0.0.1 --port 18920
```

随后在浏览器打开 `http://127.0.0.1:18920` 即可使用。

---

## 打包 macOS 桌面应用（`Mashi.app`）

执行打包脚本会自动完成前端生产构建、Swift Release 编译、图标 `.icns` 生成以及签名校验：

```bash
bash scripts/package-macos.sh
```

打包产物位于：

```text
native-macos/dist/Mashi.app
```

> 如本机拥有 Apple Development 或 Developer ID 证书，可通过环境变量指定签名身份：
> `MASHI_CODESIGN_IDENTITY="Developer ID Application: Your Name (TEAMID)" bash scripts/package-macos.sh`

---

## 常用快捷键

| 快捷键 | 功能 |
| :--- | :--- |
| `⌥ Space` | 呼出 / 收起「快速提词」浮窗（可在设置中自定义） |
| `⇧ ⌘ Space` | 开始 / 暂停录制（可在设置中自定义） |
| `⌘ F` | 全局搜索白板节点与转录原话 |
| `Enter` | 选中白板节点时新增同级节点 |
| `Tab` / `⇧ Tab` | 白板节点缩进成为子节点 / 升级一层 |
| `⌘ ↑` / `⌘ ↓` | 调整白板同级节点顺序 |
| `Backspace` | 删除选中节点或自定义关联连线 |
| `⌘ Z` / `⇧ ⌘ Z` | 撤销 / 重做白板与文稿操作 |

---

## 隐私与安全说明

- **默认不存储原始音频**：`TAPE_SAVE_RAW_AUDIO=false`，实时音频流在内存中完成转写后即释放。
- **密钥与个人数据隔离**：`.env`、本地会议快照、归档包、测试录音与模型权重目录均已纳入 `.gitignore`，不会进入版本控制。
- **防录屏共享**：支持一键开启「共享屏幕时默认隐藏软件窗口」，保护提词与私人批注内容。

---

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。欢迎通过 Issue 与 Pull Request 一起完善 Mashi！
