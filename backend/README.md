# backend

Python 3.11+ 本地推理与会议引擎服务（FastAPI + WebSocket）。

## 模块划分
- `asr/`：流式双轨音频管线，首版封装 `Nemotron-3-Diarization-MLX`（原生 `feed` 流式说话人分离）+ `Qwen3-ASR-0.6B-MLX-8bit`，预留可插拔 `ASREngine` 接口与 WAV 实时回放模拟器。
- `llm/`：基于官方 `openai` SDK 的轻量自研 `LLMProvider`（默认 DeepSeek，兼容本地 Ollama / MLX-LM Server 及降级模式）。
- `docs/`：会前词典与少量参考资料（MD/TXT/PDF/DOCX/粘贴文本）解析与轻量检索。
- `session/`：会议状态机、人工纠偏优先层、撤销栈、隐私控制与 Markdown 纪要导出。
