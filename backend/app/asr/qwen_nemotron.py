from __future__ import annotations

import os
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

import numpy as np

from app.asr.base import ASREngine, StreamingTranscriptEvent
from app.config import settings
from app.utils import is_duplicate_utterance

SAMPLE_RATE = 16000
MAX_RING_SECONDS = 90  # 每条音轨仅在内存保留最近 90 秒 PCM（隐私不落盘 + 长会内存恒定）
STITCH_GAP_SEC = 0.42  # 同说话人跨 2.4s 流式窗间隔 <= 0.42s 自动拼接成完整句子，避免断字
MAX_TURN_SEC = 14.0


@dataclass
class _RecentFinal:
    start_ms: int
    end_ms: int
    text: str
    track: str


@dataclass
class _OpenTurn:
    segment_id: str
    speaker: int
    start: float
    end: float
    overlaps: bool = False
    last_text: str = ""
    last_latency_ms: float = 0.0


@dataclass
class _TrackState:
    diar_state: Any = None
    chunks: list[np.ndarray] = field(default_factory=list)
    total_samples: int = 0
    base_sample_offset: int = 0
    committed_end_sec: float = 0.0
    last_partial_wall: float = 0.0
    active_partial_id: str | None = None
    active_partial_text: str = ""
    active_partial_start_ms: int = 0
    active_partial_end_ms: int = 0
    open_turn: _OpenTurn | None = None
    seq: int = 0
    # (sample_idx, meeting_ms) 分段时钟锚点：支持音轨晚启动、暂停与真实缺口映射
    clock_anchors: list[tuple[int, int]] = field(default_factory=list)
    gap_count: int = 0

    def record_clock(self, start_sample: int, timestamp_ms: int) -> bool:
        """记录首样本对应的会议时钟，若检测到明显时间缺口（如暂停/断流 >= 1.2s）返回 True。"""
        ts = max(0, int(timestamp_ms))
        if not self.clock_anchors:
            self.clock_anchors.append((start_sample, ts))
            return False
        expected_ms = self.sample_to_meeting_ms(start_sample)
        drift_ms = ts - expected_ms
        if abs(drift_ms) >= 1200:
            self.clock_anchors.append((start_sample, ts))
            if len(self.clock_anchors) > 128:
                self.clock_anchors = self.clock_anchors[-64:]
            self.gap_count += 1
            return True
        return False

    def sample_to_meeting_ms(self, sample_idx: int) -> int:
        if not self.clock_anchors:
            return max(0, int(round(sample_idx * 1000.0 / SAMPLE_RATE)))
        anchor_sample, anchor_ms = self.clock_anchors[0]
        for a_sample, a_ms in self.clock_anchors:
            if a_sample <= sample_idx:
                anchor_sample, anchor_ms = a_sample, a_ms
            else:
                break
        return max(0, int(round(anchor_ms + (sample_idx - anchor_sample) * 1000.0 / SAMPLE_RATE)))

    def sec_to_meeting_ms(self, sec: float) -> int:
        return self.sample_to_meeting_ms(int(round(sec * SAMPLE_RATE)))

    def append(self, pcm: np.ndarray) -> None:
        if len(pcm) == 0:
            return
        self.chunks.append(pcm.astype(np.float32, copy=False))
        self.total_samples += len(pcm)
        max_samples = MAX_RING_SECONDS * SAMPLE_RATE
        while self.total_samples - self.base_sample_offset > max_samples and len(self.chunks) > 1:
            dropped = self.chunks.pop(0)
            self.base_sample_offset += len(dropped)

    def slice_seconds(self, start_sec: float, end_sec: float) -> np.ndarray:
        if not self.chunks:
            return np.empty(0, dtype=np.float32)
        s_abs = max(self.base_sample_offset, int(round(start_sec * SAMPLE_RATE)))
        e_abs = min(self.total_samples, int(round(end_sec * SAMPLE_RATE)))
        if e_abs <= s_abs:
            return np.empty(0, dtype=np.float32)

        parts: list[np.ndarray] = []
        cursor = self.base_sample_offset
        for chunk in self.chunks:
            c_len = len(chunk)
            c_end = cursor + c_len
            if c_end > s_abs and cursor < e_abs:
                lo = max(0, s_abs - cursor)
                hi = min(c_len, e_abs - cursor)
                if hi > lo:
                    parts.append(chunk[lo:hi])
            cursor = c_end
            if cursor >= e_abs:
                break

        if not parts:
            return np.empty(0, dtype=np.float32)
        if len(parts) == 1:
            # 返回独立紧凑副本，避免保留整块大数组引用
            return np.array(parts[0], dtype=np.float32, copy=True)
        return np.concatenate(parts)

    def release_pcm_buffers(self) -> None:
        self.chunks.clear()
        self.base_sample_offset = self.total_samples


class QwenNemotronStreamingEngine(ASREngine):
    """
    首版主推本地流式引擎：
    - 说话人分离 + 语音分段：Nemotron-3-Diarization-MLX（chunk_len=30 / right_context=8，~2.4s 增量出段，自带 AOSC/FIFO 跨分钟 ID 保持）
    - 跨窗话轮拼接（Utterance Stitching）：同一说话人跨过 2.4s 流式窗边界时自动续接整句并原地重识别，彻底消除断字与碎段
    - 跨轨/重叠去重：过滤外放回录与抢话重复输出
    """

    def __init__(
        self,
        qwen_dir: Path | None = None,
        nemotron_dir: Path | None = None,
        diar_threshold: float = 0.5,
    ) -> None:
        self.qwen_dir = qwen_dir or settings.QWEN_ASR_DIR
        self.nemotron_dir = nemotron_dir or settings.NEMOTRON_DIAR_DIR
        self.diar_threshold = diar_threshold

        self._lock = threading.Lock()
        self._asr_model: Any = None
        self._diar_model: Any = None
        self._mx: Any = None
        self._loaded = False
        self._load_seconds = 0.0

        self._tracks: dict[str, _TrackState] = {}
        self._recent_finals: list[_RecentFinal] = []
        self._hotwords: list[str] = []

    def is_loaded(self) -> bool:
        return self._loaded

    def set_hotwords(self, hotwords: list[str]) -> list[str]:
        """动态更新 Qwen3-ASR 识别热词（会前/会中零重载即时生效）"""
        cleaned: list[str] = []
        seen: set[str] = set()
        for w in hotwords:
            s = str(w or "").strip()
            if s and s.lower() not in seen:
                seen.add(s.lower())
                cleaned.append(s)
                if len(cleaned) >= 60:
                    break
        with self._lock:
            self._hotwords = cleaned
        return cleaned

    def get_hotwords(self) -> list[str]:
        with self._lock:
            return list(self._hotwords)

    def load(self) -> None:
        with self._lock:
            if self._loaded:
                return
            os.environ["HF_HUB_OFFLINE"] = "1"
            os.environ["TRANSFORMERS_OFFLINE"] = "1"

            t0 = time.perf_counter()
            import mlx.core as mx
            from mlx_audio.stt import load as load_asr
            from mlx_audio.vad import load as load_diar

            self._mx = mx
            self._diar_model = load_diar(str(self.nemotron_dir), strict=True)
            self._diar_model.config.modules_config.chunk_len = 30
            self._diar_model.config.modules_config.chunk_right_context = 8

            self._asr_model = load_asr(str(self.qwen_dir), strict=True)
            self._load_seconds = round(time.perf_counter() - t0, 3)
            self._loaded = True
            self._reset_tracks_unlocked()

    def _reset_tracks_unlocked(self) -> None:
        self._tracks = {
            "app": _TrackState(
                diar_state=self._diar_model.init_streaming_state() if self._diar_model else None
            ),
            "mic": _TrackState(
                diar_state=self._diar_model.init_streaming_state() if self._diar_model else None
            ),
        }
        self._recent_finals.clear()

    def reset_session(self) -> None:
        with self._lock:
            self._reset_tracks_unlocked()

    def _recognize_clip(self, clip: np.ndarray, max_tokens: int = 240) -> tuple[str, float]:
        if len(clip) < int(0.18 * SAMPLE_RATE):
            return "", 0.0
        t0 = time.perf_counter()
        hw = self._hotwords if self._hotwords else None
        try:
            if hw:
                result = self._asr_model.generate(
                    self._mx.array(clip), max_tokens=max_tokens, hotwords=hw
                )
            else:
                result = self._asr_model.generate(self._mx.array(clip), max_tokens=max_tokens)
        except TypeError:
            result = self._asr_model.generate(self._mx.array(clip), max_tokens=max_tokens)
        text = (getattr(result, "text", "") or "").strip()
        return text, (time.perf_counter() - t0) * 1000.0

    def _is_dup_with_recent(self, text: str, start_ms: int, end_ms: int) -> bool:
        for rf in self._recent_finals[-18:]:
            if is_duplicate_utterance(text, start_ms, end_ms, rf.text, rf.start_ms, rf.end_ms):
                return True
        return False

    def _seal_open_turn(
        self, track: Literal["app", "mic"], tstate: _TrackState
    ) -> StreamingTranscriptEvent | None:
        ot = tstate.open_turn
        if not ot:
            return None
        tstate.open_turn = None
        text = ot.last_text.strip()
        start_ms = tstate.sec_to_meeting_ms(ot.start)
        end_ms = tstate.sec_to_meeting_ms(ot.end)
        if not text or self._is_dup_with_recent(text, start_ms, end_ms):
            return None

        self._recent_finals.append(
            _RecentFinal(start_ms=start_ms, end_ms=end_ms, text=text, track=track)
        )
        if len(self._recent_finals) > 48:
            self._recent_finals = self._recent_finals[-32:]

        return StreamingTranscriptEvent(
            event_type="final",
            track=track,
            segment_id=ot.segment_id,
            start_ms=start_ms,
            end_ms=end_ms,
            speaker_index=ot.speaker,
            text=text,
            overlaps=ot.overlaps,
            asr_latency_ms=round(ot.last_latency_ms, 1),
        )

    def _emit_diar_segments(
        self,
        track: Literal["app", "mic"],
        tstate: _TrackState,
        diar_segments: list[Any],
        force_seal_all: bool = False,
    ) -> list[StreamingTranscriptEvent]:
        events: list[StreamingTranscriptEvent] = []
        audio_end = tstate.total_samples / SAMPLE_RATE

        turns = sorted(diar_segments, key=lambda s: (s.start, s.end)) if diar_segments else []

        for turn in turns:
            start = max(0.0, float(turn.start))
            end = min(float(turn.end), audio_end)
            if end - start < 0.20:
                continue

            spk = int(turn.speaker)
            overlaps = any(
                int(other.speaker) != spk and other.start < end and other.end > start
                for other in turns
            )

            ot = tstate.open_turn
            can_stitch = (
                ot is not None
                and ot.speaker == spk
                and (start - ot.end) <= STITCH_GAP_SEC
                and (end - ot.start) <= MAX_TURN_SEC
            )

            if can_stitch and ot is not None:
                # 同一说话人跨流式窗口边界：向后延伸并整句重识，消除断字！
                ot.end = max(ot.end, end)
                ot.overlaps = ot.overlaps or overlaps
            else:
                # 换人或停顿超过阈值：先把上一条封口为 final
                sealed = self._seal_open_turn(track, tstate)
                if sealed:
                    events.append(sealed)

                if tstate.active_partial_id:
                    seg_id = tstate.active_partial_id
                    tstate.active_partial_id = None
                    tstate.active_partial_text = ""
                else:
                    tstate.seq += 1
                    seg_id = f"live_{track}_{tstate.seq:04d}"

                ot = _OpenTurn(
                    segment_id=seg_id,
                    speaker=spk,
                    start=start,
                    end=end,
                    overlaps=overlaps,
                )
                tstate.open_turn = ot

            # 识别当前活跃（或拼接后的完整）话轮
            clip = tstate.slice_seconds(ot.start, ot.end)
            text, latency_ms = self._recognize_clip(clip, max_tokens=240)
            ot.last_text = text
            ot.last_latency_ms = latency_ms
            tstate.committed_end_sec = max(tstate.committed_end_sec, ot.end)

            # 判断该话轮是否已说完：
            # Nemotron-3 流式输出带 ~0.64s~1.4s lookahead 延迟，因此不能直接用 audio_end - ot.end <= 0.42 提前封口！
            # 只有达到最大句长、强制 flush、或本批后面还有更晚的新片段，才立刻封口；否则保留 open_turn 等待跨窗续接。
            if force_seal_all or (ot.end - ot.start) >= MAX_TURN_SEC:
                sealed = self._seal_open_turn(track, tstate)
                if sealed:
                    events.append(sealed)
            elif text:
                # 仍在连续讲话中：带已稳定说话人标签推 partial，原地无缝长成完整句
                start_ms = tstate.sec_to_meeting_ms(ot.start)
                end_ms = tstate.sec_to_meeting_ms(ot.end)
                if not self._is_dup_with_recent(text, start_ms, end_ms):
                    events.append(
                        StreamingTranscriptEvent(
                            event_type="partial",
                            track=track,
                            segment_id=ot.segment_id,
                            start_ms=start_ms,
                            end_ms=end_ms,
                            speaker_index=ot.speaker,
                            text=text,
                            overlaps=ot.overlaps,
                            asr_latency_ms=round(latency_ms, 1),
                        )
                    )

        # 真实静默感知封口：
        # Nemotron-3 流式分人每 ~2.4s 吐出一次新段；当本批暂无新 diar 段时，检查尾部实际 PCM 能量：
        # - 若尾部最近 1.2s 确实静默（RMS < 0.008）且距上段末尾 >= 1.4s，立刻自然封口；
        # - 若尾部仍在持续发声（RMS >= 0.008），则等待下一块 diar 段无缝拼接（仅设 5.2s 安全上限防止无限悬挂）。
        if not turns and tstate.open_turn:
            gap_since_turn_end = audio_end - tstate.open_turn.end
            should_seal_idle = False
            if force_seal_all or gap_since_turn_end > 5.2:
                should_seal_idle = True
            elif gap_since_turn_end >= 1.4:
                tail_start = max(tstate.open_turn.end, audio_end - 1.2)
                tail_pcm = tstate.slice_seconds(tail_start, audio_end)
                tail_rms = float(np.sqrt(np.mean(tail_pcm * tail_pcm))) if len(tail_pcm) > 0 else 0.0
                if tail_rms < 0.008:
                    should_seal_idle = True
            if should_seal_idle:
                sealed = self._seal_open_turn(track, tstate)
                if sealed:
                    events.append(sealed)

        if force_seal_all and tstate.open_turn:
            sealed = self._seal_open_turn(track, tstate)
            if sealed:
                events.append(sealed)

        return events

    def feed_audio(
        self,
        track: Literal["app", "mic"],
        pcm_16k: np.ndarray,
        timestamp_ms: int,
    ) -> list[StreamingTranscriptEvent]:
        if not self._loaded:
            self.load()

        with self._lock:
            tstate = self._tracks[track]
            pre_events: list[StreamingTranscriptEvent] = []
            # 1. 时钟锚定与缺口检测（如暂停后恢复或系统音轨晚启动）
            had_gap = tstate.record_clock(tstate.total_samples, timestamp_ms)
            if had_gap and tstate.open_turn:
                sealed = self._seal_open_turn(track, tstate)
                if sealed:
                    pre_events.append(sealed)

            tstate.append(pcm_16k)

            # 2. Accurate Path：流式喂入 Nemotron-3 Diarization
            res, new_diar_state = self._diar_model.feed(
                pcm_16k,
                tstate.diar_state,
                sample_rate=SAMPLE_RATE,
                threshold=self.diar_threshold,
                min_duration=0.18,
                merge_gap=0.22,
            )
            tstate.diar_state = new_diar_state

            events = pre_events + self._emit_diar_segments(
                track, tstate, list(res.segments or []), force_seal_all=False
            )

            # 3. Fast Path：无 diar 新输出且当前无 open_turn 时，用最近语音出低延迟 partial
            now = time.perf_counter()
            audio_end_sec = tstate.total_samples / SAMPLE_RATE
            uncommitted_sec = audio_end_sec - tstate.committed_end_sec

            if (
                not events
                and tstate.open_turn is None
                and uncommitted_sec >= 0.85
                and (now - tstate.last_partial_wall) >= 1.1
            ):
                win_start = max(tstate.committed_end_sec, audio_end_sec - 5.0)
                clip = tstate.slice_seconds(win_start, audio_end_sec)
                rms = float(np.sqrt(np.mean(clip * clip))) if len(clip) else 0.0
                if rms >= 0.012:
                    text, latency_ms = self._recognize_clip(clip, max_tokens=96)
                    tstate.last_partial_wall = now
                    start_ms = tstate.sec_to_meeting_ms(win_start)
                    end_ms = tstate.sec_to_meeting_ms(audio_end_sec)
                    if text and not self._is_dup_with_recent(text, start_ms, end_ms):
                        if not tstate.active_partial_id:
                            tstate.seq += 1
                            tstate.active_partial_id = f"live_{track}_{tstate.seq:04d}"
                        tstate.active_partial_text = text
                        tstate.active_partial_start_ms = start_ms
                        tstate.active_partial_end_ms = end_ms
                        events.append(
                            StreamingTranscriptEvent(
                                event_type="partial",
                                track=track,
                                segment_id=tstate.active_partial_id,
                                start_ms=start_ms,
                                end_ms=end_ms,
                                speaker_index=None,
                                text=text,
                                overlaps=False,
                                asr_latency_ms=round(latency_ms, 1),
                            )
                        )

            return events

    def seal_pause(self, track: Literal["app", "mic"]) -> list[StreamingTranscriptEvent]:
        """暂停收音时立即封口当前活跃话轮，防止暂停前后被跨窗拼接。"""
        if not self._loaded:
            return []
        with self._lock:
            tstate = self._tracks.get(track)
            if not tstate:
                return []
            sealed = self._seal_open_turn(track, tstate)
            return [sealed] if sealed else []

    def flush(self, track: Literal["app", "mic"]) -> list[StreamingTranscriptEvent]:
        if not self._loaded:
            return []
        with self._lock:
            tstate = self._tracks[track]
            res, new_diar_state = self._diar_model.feed(
                [],
                tstate.diar_state,
                sample_rate=SAMPLE_RATE,
                final=True,
                threshold=self.diar_threshold,
                min_duration=0.18,
                merge_gap=0.22,
            )
            tstate.diar_state = new_diar_state
            events = self._emit_diar_segments(
                track, tstate, list(res.segments or []), force_seal_all=True
            )
            # 若 Fast Path 在散会前发出过 partial，而 Nemotron 尾部未返回对应段，兜底将其定稿避免永久残留「识别中…」
            if tstate.active_partial_id:
                pid = tstate.active_partial_id
                ptext = tstate.active_partial_text.strip()
                pstart = tstate.active_partial_start_ms
                pend = tstate.active_partial_end_ms
                tstate.active_partial_id = None
                tstate.active_partial_text = ""
                if ptext and not self._is_dup_with_recent(ptext, pstart, pend):
                    self._recent_finals.append(
                        _RecentFinal(start_ms=pstart, end_ms=pend, text=ptext, track=track)
                    )
                    events.append(
                        StreamingTranscriptEvent(
                            event_type="final",
                            track=track,
                            segment_id=pid,
                            start_ms=pstart,
                            end_ms=pend,
                            speaker_index=None,
                            text=ptext,
                            overlaps=False,
                            asr_latency_ms=0.0,
                        )
                    )
            # 散会 flush 完成后释放会议专属 PCM 缓存，保留已加载模型权重
            tstate.release_pcm_buffers()
            return events
