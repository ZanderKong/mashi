import os
from pathlib import Path
from dotenv import load_dotenv

# 优先加载项目根目录 .env，其次加载 backend/.env
PROJECT_ROOT = Path(__file__).resolve().parents[2]
load_dotenv(PROJECT_ROOT / ".env", override=False)
load_dotenv(PROJECT_ROOT / "backend" / ".env", override=False)


class Settings:
    HOST: str = os.getenv("TAPE_BACKEND_HOST", "127.0.0.1")
    PORT: int = int(os.getenv("TAPE_BACKEND_PORT", "18920"))

    # 本地模型权重目录（在 .env 中设置 TAPE_MODEL_DIR，默认使用项目下的 ./models）
    MODEL_DIR: Path = Path(
        os.getenv("TAPE_MODEL_DIR", str(PROJECT_ROOT / "models"))
    )
    QWEN_ASR_DIR: Path = MODEL_DIR / "Qwen3-ASR-0.6B-MLX-8bit"
    NEMOTRON_DIAR_DIR: Path = MODEL_DIR / "Nemotron-3-Diarization-MLX"

    # 可选：示例音频路径（供前端一键真音频实时回放联调）
    SAMPLE_WAV_PATH: Path = Path(
        os.getenv(
            "TAPE_SAMPLE_WAV",
            str(PROJECT_ROOT / "samples" / "sample.wav"),
        )
    )

    # 轻量 LLMProvider 配置（OpenAI Compatible，默认 DeepSeek）
    LLM_PROVIDER: str = os.getenv("TAPE_LLM_PROVIDER", "deepseek")
    DEEPSEEK_API_KEY: str = os.getenv("DEEPSEEK_API_KEY", "")
    DEEPSEEK_BASE_URL: str = os.getenv("DEEPSEEK_BASE_URL", "https://api.deepseek.com/v1")
    DEEPSEEK_MODEL: str = os.getenv("DEEPSEEK_MODEL", "deepseek-flash")

    LOCAL_LLM_BASE_URL: str = os.getenv("TAPE_LOCAL_LLM_BASE_URL", "http://127.0.0.1:11434/v1")
    LOCAL_LLM_MODEL: str = os.getenv("TAPE_LOCAL_LLM_MODEL", "")

    # 隐私默认
    SAVE_RAW_AUDIO: bool = os.getenv("TAPE_SAVE_RAW_AUDIO", "false").lower() == "true"
    DATA_DIR: Path = Path(os.getenv("TAPE_DATA_DIR", str(PROJECT_ROOT / "data")))


settings = Settings()
