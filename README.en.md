<p align="center">
  <img src="web/public/mashi-icon.svg" alt="Mashi" width="76" height="76" />
</p>

<h1 align="center">Mashi</h1>

<p align="center">
  A macOS meeting assistant for real-time transcription, live mind-map whiteboarding, and on-demand speaking prompts.
</p>

<p align="center">
  <a href="./README.md">中文文档</a> · <a href="./docs/CONTROL_API.md">Control API</a> · <a href="./LICENSE">MIT License</a>
</p>

---

## What Mashi Does

- **Real-Time Transcription & Translation**: Dual-track macOS system audio + microphone capture with speaker diarization, live bilingual transcripts, and instant review.
- **Live Mind-Map Whiteboard**: Automatically structures discussions into multi-tree mind maps in real time so you stay focused on the conversation instead of taking notes.
- **On-Demand Speaking Prompts**: Surfaces the most relevant talking points and reference-document excerpts whenever you need to speak.
- **Local & Cloud Models**: Supports both local and cloud models for fast live output alongside high accuracy.

---

## How to Use Mashi

### 1. Download & Install (macOS 14.2+, Apple Silicon)

**Option A: Standalone `.dmg` Installer (Recommended — No Python / Node Needed)**

1. Download `Mashi-0.1.0-arm64.dmg` from [GitHub Releases](https://github.com/ZanderKong/mashi/releases);
2. Drag `Mashi.app` into `/Applications` and launch it directly (runtime is bundled with zero model weights or API keys — configure your own cloud key or local model path in **Settings → Models & Strategy**).

> On first launch, if macOS Gatekeeper warns about an unnotarized developer, right-click `Mashi.app` → **Open**, or run `xattr -cr /Applications/Mashi.app`.

**Option B: Run or Package from Source**

```bash
git clone https://github.com/ZanderKong/mashi.git
cd mashi
cp .env.example .env

cd backend && python3 -m venv .venv && .venv/bin/pip install -e . && cd ..
cd web && pnpm install && pnpm build && cd ..

# Launch dev stack
./start-dev.sh

# Or build standalone Mashi.app & .dmg under native-macos/dist/
bash scripts/package-macos.sh release --dmg
```

### 2. Start Page Setup

1. **Audio Sources & Permissions (Left)**: Enable **System Audio** (capture all apps or a specific meeting app) and/or **Microphone**, grant macOS permissions, and check the live pickup meters. When both tracks are active, loudspeaker-to-mic echo deduplication runs automatically.
2. **Meeting Preferences (Right)**: Choose your transcription mode and translation language, optionally attach Markdown / PDF / DOCX reference materials, or reopen recent meetings / `.zip` archives.
3. Click **Start Meeting** to enter the workspace.

### 3. Supported Models

Configure and test connections inside **Settings → Models & Strategy**:

- **Speech Recognition (ASR)**
  - **Local**: `Qwen3-ASR 0.6B (MLX)` + `Nemotron` speaker diarization (offline)
  - **Cloud**: `Volcengine Doubao 2.0`, `Alibaba Qwen ASR`, `Google Gemini ASR`
  - **Strategies**: `Local Only`, `Local + Cloud Check` (fast local captions + periodic cloud refinement), or `Cloud Only`.
- **Large Language Models (LLM)**
  - **Cloud**: `DeepSeek`, `Tencent Hunyuan`, or any `OpenAI-compatible` endpoint
  - **Local**: Any local OpenAI-compatible server (`Ollama`, `MLX-LM Server`, etc.)

### 4. Using Transcript, Whiteboard & Prompter

- **Left Pane (Transcript)**: Live bilingual captions, speaker rename/merge, and text-selection actions for reference-grounded Q&A, comments, and batched AI corrections.
- **Right Pane (Whiteboard)**:
  - AI incrementally organizes topics into side-by-side vertical trees while locking manually edited nodes.
  - **Double-click** any card for borderless inline editing; **drag** onto a card center to nest, onto top/bottom edges to reorder, onto empty space to detach as an independent node, or between root topics horizontally to reorder trees; drag from the right handle to draw dashed directional links.
  - **Right-click** for 4-column sticker icons, child/sibling creation, comments, or detaching; hover the bottom-left zoom pill to reveal the minimap; click any node to jump to its source transcript lines.
  - Customize tree spacing, speaker labels, and custom stickers under **Settings → Appearance → Whiteboard**.
- **Bottom Bar (Tools & Quick Prompter)**: Hover **Tools (`更多工具`)** to expand meeting controls while the button morphs into **Quick Prompter (`快速提词`)**; click or press `⌥Space` to open the screen-share-hidden prompter panel.

---

## License & Acknowledgments

Released under the [MIT License](./LICENSE).

Thanks to the following open-source projects:

- [React Flow (`@xyflow/react`)](https://reactflow.dev/)
- [Lucide](https://lucide.dev/) & [Phosphor Icons](https://phosphoricons.com/)
