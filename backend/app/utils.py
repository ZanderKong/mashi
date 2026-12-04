import re
from difflib import SequenceMatcher

CJK_RE = re.compile(r"[\u4e00-\u9fff]")
EN_WORD_RE = re.compile(r"[A-Za-z]{2,}")
PUNCT_RE = re.compile(r"[\s，。！？、；：“”‘’（）()\[\]【】,.!?;:\-\"']+")


def should_translate_segment(text: str, target_language: str = "zh") -> bool:
    """
    与前端完全一致的确定性语种占比检测（零延迟、零模型消耗）：
    仅在非目标语言占多数时才触发翻译，避免中文夹杂少量英文缩写出现重复两段中文。
    """
    cjk_units = len(CJK_RE.findall(text))
    en_units = len(EN_WORD_RE.findall(text))
    total = cjk_units + en_units
    if total == 0:
        return False

    en_ratio = en_units / total
    if target_language == "zh":
        return en_ratio >= 0.45 or (en_units >= 6 and en_ratio >= 0.32)
    return (1.0 - en_ratio) >= 0.45


def normalize_for_dedup(text: str) -> str:
    return PUNCT_RE.sub("", text).lower()


def is_duplicate_utterance(
    text_a: str,
    start_a_ms: int,
    end_a_ms: int,
    text_b: str,
    start_b_ms: int,
    end_b_ms: int,
    time_tolerance_ms: int = 1600,
) -> bool:
    """
    跨轨/重叠去重：
    1) 外放回录（app 轨与 mic 轨录到同一句）
    2) 重叠说话切片把同一句重复识别给两位说话人
    """
    if end_a_ms + time_tolerance_ms < start_b_ms or end_b_ms + time_tolerance_ms < start_a_ms:
        return False

    na = normalize_for_dedup(text_a)
    nb = normalize_for_dedup(text_b)
    if not na or not nb:
        return False
    if na == nb:
        return True
    if len(na) >= 4 and len(nb) >= 4 and (na in nb or nb in na):
        return True
    ratio = SequenceMatcher(None, na, nb).ratio()
    return ratio >= 0.78
