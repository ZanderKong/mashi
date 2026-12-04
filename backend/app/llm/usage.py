from contextvars import ContextVar
import json
import os
import uuid

from app.recordings import meeting_directory

current_meeting: ContextVar[str | None] = ContextVar("usage_meeting", default=None)


def read_usage(meeting_id: str) -> dict[str, int]:
    path = meeting_directory(meeting_id) / "usage.json"
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return {"reportedTokens": 0, "reportedCalls": 0, "unreportedCalls": 0}


def record_usage(value: int | None) -> None:
    meeting_id = current_meeting.get()
    if not meeting_id:
        return
    folder = meeting_directory(meeting_id)
    try:
        folder.mkdir(mode=0o700, parents=True, exist_ok=True)
        counters = read_usage(meeting_id)
    except OSError:
        return
    if isinstance(value, int) and value >= 0:
        counters["reportedTokens"] += value
        counters["reportedCalls"] += 1
    else:
        counters["unreportedCalls"] += 1
    temp = folder / f".{uuid.uuid4().hex}.usage.tmp"
    try:
        temp.write_text(json.dumps(counters))
        os.replace(temp, folder / "usage.json")
    except OSError:
        pass
    finally:
        temp.unlink(missing_ok=True)
