from __future__ import annotations

from io import BytesIO
from pathlib import Path

MAX_UPLOAD_BYTES = 15 * 1024 * 1024  # 15 MB 上限，避免超大文件拖住本地服务
MAX_EXTRACTED_CHARS = 120_000


def extract_text_from_upload(filename: str, raw_bytes: bytes) -> str:
    """支持少量会前资料解析：.md / .txt / .pdf / .docx（带体积与损坏兜底）"""
    if len(raw_bytes) > MAX_UPLOAD_BYTES:
        raise ValueError(f"文件体积超过上限（最大 {MAX_UPLOAD_BYTES // (1024 * 1024)} MB）")

    ext = Path(filename).suffix.lower()
    if ext in {".txt", ".md", ".markdown", ".csv", ".json"}:
        return raw_bytes.decode("utf-8", errors="replace").strip()[:MAX_EXTRACTED_CHARS]

    if ext == ".pdf":
        from pypdf import PdfReader

        try:
            reader = PdfReader(BytesIO(raw_bytes))
            pages = [(p.extract_text() or "").strip() for p in reader.pages[:200]]
            text = "\n\n".join(p for p in pages if p)
            if not text:
                raise ValueError("PDF 未提取到可读文本（可能为纯扫描图片）")
            return text[:MAX_EXTRACTED_CHARS]
        except ValueError:
            raise
        except Exception as exc:
            raise ValueError(f"PDF 文件损坏或无法解析：{type(exc).__name__}") from exc

    if ext == ".docx":
        from docx import Document

        try:
            doc = Document(BytesIO(raw_bytes))
            paras = [p.text.strip() for p in doc.paragraphs if p.text and p.text.strip()]
            text = "\n".join(paras)
            if not text:
                raise ValueError("DOCX 未提取到可读文本")
            return text[:MAX_EXTRACTED_CHARS]
        except ValueError:
            raise
        except Exception as exc:
            raise ValueError(f"DOCX 文件损坏或无法解析：{type(exc).__name__}") from exc

    raise ValueError(f"暂不支持的文件格式：{ext}（当前支持 MD / TXT / PDF / DOCX）")
