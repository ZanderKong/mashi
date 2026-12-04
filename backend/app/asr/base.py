from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass
from typing import Literal, Optional
import numpy as np


@dataclass
class StreamingTranscriptEvent:
    event_type: Literal["partial", "final"]
    track: Literal["app", "mic"]
    segment_id: str
    start_ms: int
    end_ms: int
    speaker_index: Optional[int]  # None 表示尚未稳定，前端显示中性占位
    text: str
    overlaps: bool = False
    asr_latency_ms: float = 0.0


class ASREngine(ABC):
    """
    统一本地流式 ASR + 说话人分离抽象接口。
    首版默认实现为 Qwen3-ASR 0.6B + Nemotron-3 Streaming，后续可无痛插拔其他模型组合。
    """

    @abstractmethod
    def load(self) -> None:
        ...

    @abstractmethod
    def is_loaded(self) -> bool:
        ...

    @abstractmethod
    def reset_session(self) -> None:
        ...

    @abstractmethod
    def feed_audio(
        self,
        track: Literal["app", "mic"],
        pcm_16k: np.ndarray,
        timestamp_ms: int,
    ) -> list[StreamingTranscriptEvent]:
        ...

    @abstractmethod
    def flush(self, track: Literal["app", "mic"]) -> list[StreamingTranscriptEvent]:
        ...
