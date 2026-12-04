from __future__ import annotations

import base64
import io
import json
import os
import re
import shutil
import time
import uuid
import zipfile
from pathlib import Path
from typing import Any, Literal

from app.recordings import AUDIO_FILE, MEETING_ID, meeting_directory, recording_paths, recording_starts

DEFAULT_ARCHIVE_DIR = Path.home() / "Documents" / "TapeMeetings"
ARCHIVE_VERSION = 1
MAX_SUPPORTED_ARCHIVE_VERSION = 1


def _format_ms(ms: int) -> str:
    total = max(0, int(ms) // 1000)
    return f"{total // 60:02d}:{total % 60:02d}"


def _build_plain_transcript(segments: list[Any], speakers: dict[str, Any]) -> str:
    lines: list[str] = []
    for seg in segments:
        if not isinstance(seg, dict):
            continue
        spk_id = str(seg.get("speakerId") or "")
        spk = speakers.get(spk_id) if isinstance(speakers, dict) else None
        spk_name = (
            str(spk.get("displayName"))
            if isinstance(spk, dict) and spk.get("displayName")
            else (spk_id or "发言人")
        )
        ts = _format_ms(int(seg.get("startMs") or 0))
        text = str(seg.get("text") or "").strip()
        if not text:
            continue
        lines.append(f"[{ts}] {spk_name}: {text}")
        trans = str(seg.get("translation") or "").strip()
        if trans:
            lines.append(f"        译: {trans}")
    return "\n".join(lines) + ("\n" if lines else "")


def _validate_archive_payload(data: Any, manifest: Any = None) -> dict[str, Any]:
    if not isinstance(data, dict):
        raise ValueError("归档内容必须是 JSON 对象")
    raw_ver = (
        manifest.get("archiveVersion")
        if isinstance(manifest, dict) and "archiveVersion" in manifest
        else data.get("archiveVersion")
    )
    if raw_ver is not None:
        if not isinstance(raw_ver, int) or raw_ver < 1 or raw_ver > MAX_SUPPORTED_ARCHIVE_VERSION:
            raise ValueError(f"不支持的 Tape 归档版本：{raw_ver}")
    if "segments" not in data or not isinstance(data.get("segments"), list):
        raise ValueError("JSON 文件不是有效的 Tape 会议归档（缺少有效的 segments 列表）")
    return data


def _resolve_dir(raw_dir: str | None) -> Path:
    if not raw_dir or not raw_dir.strip():
        target = DEFAULT_ARCHIVE_DIR
    else:
        target = Path(raw_dir.strip()).expanduser()
    target.mkdir(parents=True, exist_ok=True)
    return target


def _safe_slug(title: str) -> str:
    cleaned = re.sub(r'[\\/:*?"<>|\r\n\t]+', "_", (title or "未命名会议").strip())
    cleaned = re.sub(r"\s+", "_", cleaned).strip("_.")
    return (cleaned or "未命名会议")[:48]


def save_meeting_archive(
    archive_dir: str | None,
    fmt: Literal["zip", "folder"],
    meeting_title: str,
    markdown: str,
    session_data: dict[str, Any],
    board_preview: str | None = None,
) -> dict[str, Any]:
    """将完整会议状态、可读 Markdown 纪要、纯文本逐字稿与参考资料原子写入标准 .zip 或独立文件夹。"""
    base_dir = _resolve_dir(archive_dir)
    stamp = time.strftime("%Y-%m-%d_%H-%M-%S")
    archive_id = uuid.uuid4().hex[:8]
    stem = f"{stamp}_{archive_id}_{_safe_slug(meeting_title)}"

    segments = session_data.get("segments") or []
    cards = session_data.get("cards") or []
    speakers = session_data.get("speakers") or {}
    docs = session_data.get("docs") or []

    transcript_txt = _build_plain_transcript(segments, speakers)
    transcript_bytes = transcript_txt.encode("utf-8")

    written_files = ["manifest.json", "session.tape.json", "summary.md", "transcript.txt"]
    board_png = base64.b64decode(board_preview, validate=True) if board_preview else None
    if board_png:
        if not board_png.startswith(b"\x89PNG\r\n\x1a\n"):
            raise ValueError("白板图片格式无效")
        written_files.append("board.png")
    attachment_entries: list[tuple[str, bytes]] = []
    for idx, doc in enumerate(docs):
        if isinstance(doc, dict) and doc.get("fullText"):
            rel = f"attachments/{idx + 1:02d}_{_safe_slug(str(doc.get('title') or 'doc'))}.txt"
            attachment_entries.append((rel, str(doc["fullText"]).encode("utf-8")))
            written_files.append(rel)

    meeting_id = session_data.get("meetingId")
    has_id = isinstance(meeting_id, str) and MEETING_ID.fullmatch(meeting_id)
    audio = recording_paths(meeting_id) if has_id else []
    audio_starts = recording_starts(meeting_id) if has_id else {}
    audio_saved = bool(audio)
    written_files.extend(f"audio/{path.name}" for path in audio)
    enriched_session = {**session_data, "archiveVersion": ARCHIVE_VERSION, "archiveId": archive_id}

    manifest = {
        "archiveVersion": ARCHIVE_VERSION,
        "archiveId": archive_id,
        "app": "Tape Meeting Copilot",
        "meetingTitle": meeting_title,
        "savedAt": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "elapsedSeconds": int(session_data.get("elapsedSeconds") or 0),
        "segmentCount": len(segments),
        "cardCount": len(cards),
        "speakerCount": len([s for s in speakers.values() if isinstance(s, dict) and not s.get("mergedInto")]),
        "format": fmt,
        "audioSaved": audio_saved,
        "audioStartMs": audio_starts,
        "writtenFiles": written_files,
    }

    manifest_bytes = json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8")
    session_bytes = json.dumps(enriched_session, ensure_ascii=False, indent=2).encode("utf-8")
    md_bytes = (markdown or "").encode("utf-8")

    if fmt == "folder":
        tmp_dir = base_dir / f".{stem}.tmp"
        out_dir = base_dir / stem
        try:
            tmp_dir.mkdir(parents=True, exist_ok=False)
            (tmp_dir / "manifest.json").write_bytes(manifest_bytes)
            (tmp_dir / "session.tape.json").write_bytes(session_bytes)
            (tmp_dir / "summary.md").write_bytes(md_bytes)
            (tmp_dir / "transcript.txt").write_bytes(transcript_bytes)
            if board_png:
                (tmp_dir / "board.png").write_bytes(board_png)
            if attachment_entries:
                att_dir = tmp_dir / "attachments"
                att_dir.mkdir(exist_ok=True)
                for rel, raw in attachment_entries:
                    (tmp_dir / rel).write_bytes(raw)
            if audio:
                (tmp_dir / "audio").mkdir()
                for path in audio:
                    shutil.copyfile(path, tmp_dir / "audio" / path.name)
            os.replace(tmp_dir, out_dir)
        except Exception:
            shutil.rmtree(tmp_dir, ignore_errors=True)
            raise
        total_size = sum(p.stat().st_size for p in out_dir.rglob("*") if p.is_file())
        return {
            "savedPath": str(out_dir),
            "archiveId": archive_id,
            "format": "folder",
            "sizeBytes": total_size,
            "audioSaved": audio_saved,
            "writtenFiles": written_files,
            "manifest": manifest,
        }

    tmp_zip = base_dir / f".{stem}.tmp.zip"
    out_zip = base_dir / f"{stem}.zip"
    try:
        with zipfile.ZipFile(tmp_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("manifest.json", manifest_bytes)
            zf.writestr("session.tape.json", session_bytes)
            zf.writestr("summary.md", md_bytes)
            zf.writestr("transcript.txt", transcript_bytes)
            if board_png:
                zf.writestr("board.png", board_png)
            for rel, raw in attachment_entries:
                zf.writestr(rel, raw)
            for path in audio:
                zf.write(path, f"audio/{path.name}")
        with zipfile.ZipFile(tmp_zip, "r") as check_zf:
            if check_zf.testzip() is not None:
                raise IOError("归档压缩包完整性校验失败")
        os.replace(tmp_zip, out_zip)
    except Exception:
        if tmp_zip.exists():
            tmp_zip.unlink(missing_ok=True)
        raise

    return {
        "savedPath": str(out_zip),
        "archiveId": archive_id,
        "format": "zip",
        "sizeBytes": out_zip.stat().st_size,
        "audioSaved": audio_saved,
        "writtenFiles": written_files,
        "manifest": manifest,
    }


def _restore_audio(session: dict, manifest: dict, entries: list[str], open_audio) -> None:
    if not entries:
        return
    meeting_id = session.get("meetingId")
    if not isinstance(meeting_id, str) or not MEETING_ID.fullmatch(meeting_id):
        meeting_id = uuid.uuid4().hex
    session["meetingId"] = meeting_id
    directory = meeting_directory(meeting_id)
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    starts = manifest.get("audioStartMs")
    for name in entries:
        basename = Path(name).name
        if not AUDIO_FILE.fullmatch(basename):
            continue
        target = directory / basename
        if target.exists():
            continue
        temp = directory / f".{uuid.uuid4().hex}.tmp"
        try:
            with open_audio(name) as source, os.fdopen(os.open(temp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "wb") as output:
                shutil.copyfileobj(source, output)
            start = starts.get(basename, 0) if isinstance(starts, dict) else 0
            target.with_suffix(".start").write_text(str(start if isinstance(start, int) and start >= 0 else 0))
            os.replace(temp, target)
        finally:
            temp.unlink(missing_ok=True)


def load_meeting_archive_bytes(filename: str, raw_bytes: Any) -> dict[str, Any]:
    lower = (filename or "").lower()
    if lower.endswith(".json"):
        data = _validate_archive_payload(json.loads(raw_bytes.decode("utf-8")))
        return {"sessionData": data, "manifest": {"meetingTitle": data.get("meetingTitle", filename)}}

    try:
        with zipfile.ZipFile(io.BytesIO(raw_bytes) if isinstance(raw_bytes, bytes) else raw_bytes, "r") as zf:
            names = zf.namelist()
            session_entry = next((n for n in names if n.endswith("session.tape.json")), None)
            if not session_entry:
                raise ValueError("压缩包中未找到 session.tape.json，无法还原界面")
            manifest_entry = next((n for n in names if n.endswith("manifest.json")), None)
            manifest = (
                json.loads(zf.read(manifest_entry).decode("utf-8"))
                if manifest_entry
                else {}
            )
            session_data = _validate_archive_payload(
                json.loads(zf.read(session_entry).decode("utf-8")), manifest
            )
            if not manifest:
                manifest = {"meetingTitle": session_data.get("meetingTitle", filename)}
            audio_entries = [name for name in names if name.startswith("audio/") and AUDIO_FILE.fullmatch(name[6:])]
            _restore_audio(session_data, manifest, audio_entries, zf.open)
            return {"sessionData": session_data, "manifest": manifest}
    except zipfile.BadZipFile as exc:
        raise ValueError("文件不是有效的 .zip 归档包") from exc


def load_meeting_archive_path(path_str: str) -> dict[str, Any]:
    target = Path(path_str).expanduser()
    if not target.exists():
        raise FileNotFoundError(f"找不到归档路径：{target}")
    if target.is_dir():
        session_file = target / "session.tape.json"
        if not session_file.exists():
            raise ValueError("文件夹中未找到 session.tape.json")
        session_data = json.loads(session_file.read_text(encoding="utf-8"))
        manifest_file = target / "manifest.json"
        manifest = (
            json.loads(manifest_file.read_text(encoding="utf-8"))
            if manifest_file.exists()
            else {"meetingTitle": session_data.get("meetingTitle", target.name)}
        )
        session_data = _validate_archive_payload(session_data, manifest)
        audio_dir = target / "audio"
        entries = [path.name for path in audio_dir.glob("*.wav") if AUDIO_FILE.fullmatch(path.name)
                   and path.is_file() and not path.is_symlink()]
        _restore_audio(session_data, manifest, entries, lambda name: (audio_dir / name).open("rb"))
        return {"sessionData": session_data, "manifest": manifest, "path": str(target)}
    if target.suffix.lower() == ".json":
        res = load_meeting_archive_bytes(target.name, target.read_bytes())
    else:
        res = load_meeting_archive_bytes(target.name, target)
    res["path"] = str(target)
    return res


def list_meeting_archives(archive_dir: str | None) -> list[dict[str, Any]]:
    base_dir = _resolve_dir(archive_dir)
    items: list[dict[str, Any]] = []
    for entry in sorted(base_dir.iterdir(), key=lambda p: p.stat().st_mtime, reverse=True):
        try:
            if entry.is_file() and entry.suffix.lower() == ".zip":
                with zipfile.ZipFile(entry, "r") as zf:
                    manifest_name = next((n for n in zf.namelist() if n.endswith("manifest.json")), None)
                    if not manifest_name:
                        continue
                    manifest = json.loads(zf.read(manifest_name).decode("utf-8"))
                    items.append({
                        "path": str(entry),
                        "name": entry.name,
                        "format": "zip",
                        "sizeBytes": entry.stat().st_size,
                        **manifest,
                    })
            elif entry.is_dir() and (entry / "session.tape.json").exists():
                mf = entry / "manifest.json"
                manifest = (
                    json.loads(mf.read_text(encoding="utf-8"))
                    if mf.exists()
                    else {"meetingTitle": entry.name}
                )
                size_bytes = sum(p.stat().st_size for p in entry.rglob("*") if p.is_file())
                items.append({
                    "path": str(entry),
                    "name": entry.name,
                    "format": "folder",
                    "sizeBytes": size_bytes,
                    **manifest,
                })
        except Exception:
            continue
        if len(items) >= 40:
            break
    return items
