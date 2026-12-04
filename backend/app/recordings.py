"""Local meeting recordings and recoverable snapshots."""
from __future__ import annotations

import json
import os
import re
import struct
import uuid
from pathlib import Path
from typing import Any

import numpy as np

from app.config import settings

SAMPLE_RATE = 16000
MEETING_ID = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}")
AUDIO_FILE = re.compile(r"[0-9a-f]{32}-(?:app|mic)\.wav")


def meeting_directory(meeting_id: str) -> Path:
    if not MEETING_ID.fullmatch(meeting_id):
        raise ValueError("会议 ID 无效")
    return settings.DATA_DIR / "meetings" / meeting_id


def write_snapshot(meeting_id: str, data: dict[str, Any]) -> None:
    folder = meeting_directory(meeting_id)
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    target = folder / "session.tape.json"
    temp = folder / f".{uuid.uuid4().hex}.tmp"
    try:
        with os.fdopen(os.open(temp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w") as handle:
            json.dump({**data, "meetingId": meeting_id}, handle, ensure_ascii=False)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp, target)
    finally:
        temp.unlink(missing_ok=True)


def list_snapshots() -> list[dict[str, Any]]:
    base = settings.DATA_DIR / "meetings"
    matches = list(base.glob("*/session.tape.json"))
    result = []
    for path in sorted(matches, key=lambda entry: entry.stat().st_mtime, reverse=True):
        try:
            data = json.loads(path.read_text())
        except (OSError, ValueError):
            continue
        if isinstance(data, dict):
            result.append({key: data.get(key) for key in ("meetingId", "meetingTitle", "elapsedSeconds", "sessionStatus")})
    return result


def recording_paths(meeting_id: str) -> list[Path]:
    return sorted(path for path in meeting_directory(meeting_id).glob("*.wav")
                  if AUDIO_FILE.fullmatch(path.name) and path.is_file() and not path.is_symlink())


def recording_starts(meeting_id: str) -> dict[str, int]:
    starts: dict[str, int] = {}
    for audio in recording_paths(meeting_id):
        try:
            starts[audio.name] = int(audio.with_suffix(".start").read_text())
        except (OSError, ValueError):
            starts[audio.name] = 0
    return starts


class MeetingRecording:
    def __init__(self, meeting_id: str, offset_ms: int = 0) -> None:
        self.id = uuid.uuid4().hex
        self.folder = meeting_directory(meeting_id)
        self.folder.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.offset_ms = offset_ms
        self.starts: dict[str, int] = {}

    def append(self, track: str, timestamp_ms: int, pcm: np.ndarray) -> None:
        if track not in ("app", "mic") or not len(pcm):
            return
        path = self.folder / f"{self.id}-{track}.wav"
        if track not in self.starts:
            self.starts[track] = timestamp_ms
            path.with_suffix(".start").write_text(str(timestamp_ms + self.offset_ms))
        current_bytes = max(0, path.stat().st_size - 44) if path.exists() else 0
        target_sample = max(0, round((timestamp_ms - self.starts[track]) * SAMPLE_RATE / 1000))
        current_sample = current_bytes // 2
        overlap = max(0, current_sample - target_sample)
        if overlap >= len(pcm):
            return
        samples = (np.clip(np.nan_to_num(pcm[overlap:]), -1, 1) * 32767).astype("<i2").tobytes()
        start_byte = max(current_bytes, target_sample * 2)
        size = start_byte + len(samples)
        if size >= 0xFFFFFFFF - 36:
            raise OSError("单轨录音超出 WAV 容量")
        header = struct.pack("<4sI4s4sIHHIIHH4sI", b"RIFF", size + 36, b"WAVE",
                             b"fmt ", 16, 1, 1, SAMPLE_RATE, SAMPLE_RATE * 2, 2, 16, b"data", size)
        descriptor = os.open(path, os.O_CREAT | os.O_RDWR, 0o600)
        with os.fdopen(descriptor, "r+b") as target:
            target.seek(44 + start_byte)
            target.write(samples)
            target.seek(0)
            target.write(header)
