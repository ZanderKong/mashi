"""Cross-track loudspeaker-to-microphone echo deduplication.

Strictly scoped: ONLY active when BOTH system internal audio (`app`) and
microphone (`mic`) tracks are active in the same meeting session. Single-track
recordings (mic-only conference room or app-only playback/online meeting) are
completely bypassed with zero effect.
"""
from __future__ import annotations

import re
import time
from collections import deque
from dataclasses import dataclass
from difflib import SequenceMatcher


_NOISE_RE = re.compile(r"[\s\W_]+", re.UNICODE)
_FILLER_RE = re.compile(r"[呃嗯啊哦呢吧嘛呀唉诶的了着过]+")


def normalize_echo_text(text: str) -> str:
    cleaned = _NOISE_RE.sub("", (text or "").casefold())
    stripped = _FILLER_RE.sub("", cleaned)
    return stripped if len(stripped) >= 2 else cleaned


def _char_bigrams(text: str) -> set[str]:
    if len(text) < 2:
        return {text} if text else set()
    return {text[i : i + 2] for i in range(len(text) - 1)}


def _containment_ratio(needle: str, haystack: str) -> float:
    if not needle or not haystack:
        return 0.0
    if needle in haystack:
        return 1.0
    matcher = SequenceMatcher(None, needle, haystack, autojunk=False)
    matched = sum(block.size for block in matcher.get_matching_blocks())
    return matched / len(needle)


@dataclass
class _TrackUtterance:
    wall_ts: float
    start_ms: int
    end_ms: int
    norm: str
    is_final: bool
    segment_id: str = ""


class CrossTrackEchoFilter:
    """Suppresses `mic` utterances that are acoustic echoes of recent `app` audio."""

    def __init__(self, window_seconds: float = 5.5) -> None:
        self._window_seconds = window_seconds
        self._seen_tracks: dict[str, set[str]] = {}
        self._app_history: dict[str, deque[_TrackUtterance]] = {}
        self._mic_history: dict[str, deque[_TrackUtterance]] = {}
        self._dropped_counts: dict[str, int] = {}

    def reset(self, meeting_id: str) -> None:
        self._seen_tracks.pop(meeting_id, None)
        self._app_history.pop(meeting_id, None)
        self._mic_history.pop(meeting_id, None)
        self._dropped_counts.pop(meeting_id, None)

    def register_track_activity(self, meeting_id: str, track: str) -> None:
        if track in ("app", "mic"):
            self._seen_tracks.setdefault(meeting_id, set()).add(track)

    def is_dual_track(self, meeting_id: str) -> bool:
        tracks = self._seen_tracks.get(meeting_id)
        return bool(tracks and "app" in tracks and "mic" in tracks)

    def dropped_count(self, meeting_id: str) -> int:
        return self._dropped_counts.get(meeting_id, 0)

    def _prune(self, store: dict[str, deque[_TrackUtterance]], meeting_id: str, now: float) -> deque[_TrackUtterance]:
        buf = store.setdefault(meeting_id, deque(maxlen=48))
        cutoff = now - self._window_seconds
        while buf and buf[0].wall_ts < cutoff:
            buf.popleft()
        return buf

    def record_app_utterance(
        self,
        meeting_id: str,
        text: str,
        start_ms: int,
        end_ms: int,
        is_final: bool,
        now: float | None = None,
    ) -> list[str]:
        """Record an `app` utterance and return any just-emitted `mic` final IDs that were retroactive echoes."""
        self.register_track_activity(meeting_id, "app")
        norm = normalize_echo_text(text)
        if not norm:
            return []
        ts = time.monotonic() if now is None else now
        buf = self._prune(self._app_history, meeting_id, ts)
        buf.append(_TrackUtterance(wall_ts=ts, start_ms=start_ms, end_ms=end_ms, norm=norm, is_final=is_final))

        if not is_final or not self.is_dual_track(meeting_id):
            return []
        # Check if a `mic` final beat `app` by < 3.5s with the same echoed text
        mic_buf = self._prune(self._mic_history, meeting_id, ts)
        echoed_ids: list[str] = []
        app_bg = _char_bigrams(norm)
        for item in list(mic_buf):
            if (ts - item.wall_ts) > 3.5 or not item.segment_id:
                continue
            if item.end_ms and end_ms and not (item.start_ms <= end_ms + 3200 and item.end_ms >= start_ms - 3200):
                continue
            if len(item.norm) <= 3:
                matched = item.norm in norm
            else:
                c_ratio = _containment_ratio(item.norm, norm)
                s_ratio = SequenceMatcher(None, item.norm, norm, autojunk=False).ratio()
                m_bg = _char_bigrams(item.norm)
                j_ratio = len(m_bg & app_bg) / len(m_bg | app_bg) if (m_bg and app_bg) else 0.0
                matched = c_ratio >= 0.65 or s_ratio >= 0.58 or j_ratio >= 0.46
            if matched:
                echoed_ids.append(item.segment_id)
                mic_buf.remove(item)
                self._dropped_counts[meeting_id] = self._dropped_counts.get(meeting_id, 0) + 1
        return echoed_ids

    def record_mic_final(
        self,
        meeting_id: str,
        segment_id: str,
        text: str,
        start_ms: int,
        end_ms: int,
        now: float | None = None,
    ) -> None:
        self.register_track_activity(meeting_id, "mic")
        norm = normalize_echo_text(text)
        if not norm:
            return
        ts = time.monotonic() if now is None else now
        buf = self._prune(self._mic_history, meeting_id, ts)
        buf.append(_TrackUtterance(wall_ts=ts, start_ms=start_ms, end_ms=end_ms, norm=norm, is_final=True, segment_id=segment_id))

    def is_mic_echo(
        self,
        meeting_id: str,
        text: str,
        start_ms: int,
        end_ms: int,
        is_final: bool = True,
        now: float | None = None,
    ) -> bool:
        self.register_track_activity(meeting_id, "mic")
        if not self.is_dual_track(meeting_id):
            return False

        norm = normalize_echo_text(text)
        if not norm:
            return False

        ts = time.monotonic() if now is None else now
        buf = self._prune(self._app_history, meeting_id, ts)
        if not buf:
            return False

        # Candidate `app` utterances close in audio timestamp or wall-clock arrival
        candidates = [
            item
            for item in buf
            if (ts - item.wall_ts) <= self._window_seconds
            and (
                item.end_ms == 0
                or end_ms == 0
                or (start_ms <= item.end_ms + 3800 and end_ms >= item.start_ms - 1800)
            )
        ]
        if not candidates:
            return False

        # Very short echoed tails/backchannels (1-3 chars, e.g. "人群", "四十五", "是")
        if len(norm) <= 3:
            for item in candidates:
                if (ts - item.wall_ts) <= 3.5 and norm in item.norm:
                    if is_final:
                        self._dropped_counts[meeting_id] = self._dropped_counts.get(meeting_id, 0) + 1
                    return True
            return False

        mic_bigrams = _char_bigrams(norm)
        best_containment = 0.0
        best_seq = 0.0
        best_jaccard = 0.0

        # Check individual recent app utterances
        for item in candidates:
            c_ratio = _containment_ratio(norm, item.norm)
            if c_ratio > best_containment:
                best_containment = c_ratio
            s_ratio = SequenceMatcher(None, norm, item.norm, autojunk=False).ratio()
            if s_ratio > best_seq:
                best_seq = s_ratio
            app_bg = _char_bigrams(item.norm)
            if mic_bigrams and app_bg:
                jaccard = len(mic_bigrams & app_bg) / len(mic_bigrams | app_bg)
                if jaccard > best_jaccard:
                    best_jaccard = jaccard

        # Also check concatenated recent app text (handles split/merged boundaries)
        rolling_app = "".join(item.norm for item in candidates[-6:])
        if rolling_app:
            best_containment = max(best_containment, _containment_ratio(norm, rolling_app))

        is_echo = (
            best_containment >= 0.65
            or best_seq >= 0.58
            or best_jaccard >= 0.46
        )
        if is_echo and is_final:
            self._dropped_counts[meeting_id] = self._dropped_counts.get(meeting_id, 0) + 1
        return is_echo
