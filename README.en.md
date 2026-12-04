<p align="center">
  <img src="web/public/mashi-icon.svg" alt="Mashi Logo" width="84" height="84" />
</p>

<h1 align="center">Mashi</h1>

<p align="center">
  <strong>Real-Time Meeting Assistant — Automatic Transcription &amp; Live Whiteboard</strong><br/>
  Privacy-first dual-track meeting transcription, incremental React Flow mind-mapping, and speaking copilot for macOS
</p>

<p align="center">
  <a href="./README.md">中文文档</a> ·
  <a href="./docs/ARCHITECTURE.md">Architecture</a> ·
  <a href="./shared/protocol.md">Protocol</a> ·
  <a href="./CONTRIBUTING.md">Contributing</a> ·
  <a href="./LICENSE">MIT License</a>
</p>

---

## Highlights

- **Dual-Track macOS Audio Capture & Echo Deduplication**: Captures system/app audio (via macOS 14.2+ Core Audio Process Tap) and local microphone independently, with cross-track loudspeaker-to-mic echo deduplication when both tracks are active.
- **3 Flexible Transcription Modes**: Switch seamlessly between **Local + Cloud**, **Local Only** (Apple Silicon MLX `Qwen3-ASR 0.6B + Nemotron Diarization`), and **Cloud Only** (OpenAI-compatible / DashScope streaming ASR).
- **Live Incremental Whiteboard (`@xyflow/react`)**: Deterministic vertical multi-tree layout with zero node overlap. AI consumes full transcript context on a dual trigger (segment count OR elapsed time) and applies incremental Board Ops (`add / update / move / merge / remove`) while respecting manual user edits.
- **Native Canvas Ergonomics**: Borderless double-click editing, pointer-accurate drag-to-reparent / reorder / detach-to-standalone, dashed A→B association arrows, customizable stickers (icon, color, name, icon/text visibility), hover-revealed `<MiniMap />`, and click-to-locate source transcript segments.
- **Quick Prompter & Reference-Grounded Q&A**: Hover `更多工具` (Tools) to expand meeting controls or click `快速提词` (`⌥Space`) for an anti-screen-share speaking prompter. Highlight any transcript text to ask questions grounded in uploaded reference documents (Markdown / PDF / DOCX).
- **Privacy by Default**: Raw audio is never saved to disk unless opted in; API keys and meeting archives stay strictly local; optional window hiding during screen sharing.

---

## Quick Start

### Prerequisites

- **macOS 14.2+** (Apple Silicon recommended for local MLX models)
- **Node.js 20+** & `pnpm`
- **Python 3.11+**
- **Swift 5.10+ / Xcode Command Line Tools** (for building the native macOS shell)

### 1. Clone & Configure

```bash
git clone https://github.com/ZanderKong/mashi.git
cd mashi
cp .env.example .env
```

Edit `.env` to add your API key (or configure any OpenAI-compatible provider inside **Settings → Models & Strategy**). Never commit `.env`.

### 2. Install Dependencies

```bash
# Python backend
cd backend
python3 -m venv .venv
.venv/bin/pip install -e .
cd ..

# Web frontend
cd web
pnpm install
pnpm build
cd ..
```

### 3. Run

```bash
# Full macOS dev stack (Python backend + Vite + Mashi.app)
./start-dev.sh
```

Or run the local backend and open `http://127.0.0.1:18920` directly in a browser:

```bash
cd backend && .venv/bin/uvicorn app.main:app --host 127.0.0.1 --port 18920
```

### 4. Package `Mashi.app`

```bash
bash scripts/package-macos.sh
# Output: native-macos/dist/Mashi.app
```

---

## License

Released under the [MIT License](./LICENSE).
