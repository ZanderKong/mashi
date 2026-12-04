from __future__ import annotations

import json
import re
import time
from typing import Any
from types import SimpleNamespace
from urllib.parse import urlsplit

from openai import AsyncOpenAI

from app.llm.usage import record_usage
from app.schemas import BoardRegionDraft, BoardRegionRequest
from app.utils import should_translate_segment


def new_chat_client(profile: dict) -> AsyncOpenAI | None:
    if profile["provider"] == "off" or not profile["model"]:
        return None
    key = profile["apiKey"]
    if not key and urlsplit(profile["baseUrl"]).hostname not in {"localhost", "127.0.0.1", "::1"}:
        return None
    return AsyncOpenAI(api_key=key or "local", base_url=profile["baseUrl"], timeout=12, max_retries=0)


class ChatClient:
    """Normalize a few Chat Completions differences without changing meeting prompts."""

    def __init__(self, client: AsyncOpenAI, profile: dict):
        self.client = client
        self.profile = profile
        self.chat = SimpleNamespace(completions=self)

    async def create(self, **kwargs):
        model = kwargs["model"]
        if urlsplit(self.profile["baseUrl"]).hostname == "api.openai.com" and model.startswith(("gpt-5", "gpt-6", "o1", "o3", "o4")):
            kwargs["max_completion_tokens"] = max(1200, kwargs.pop("max_tokens", 1200))
            kwargs.pop("temperature", None)
        if self.profile["provider"] == "deepseek" and model in {"deepseek-flash", "deepseek-v4-pro", "deepseek-v4-flash"}:
            kwargs["extra_body"] = {"thinking": {"type": "disabled"}}
        response = await self.client.chat.completions.create(**kwargs)
        if self.profile["provider"] not in {"off", "local"}:
            record_usage(getattr(getattr(response, "usage", None), "total_tokens", None))
        return response


class LightweightLLMProvider:
    def __init__(self) -> None:
        self._cloud_client: ChatClient | None = None
        self._local_client: ChatClient | None = None
        self._tasks: dict[str, ChatClient | None] = {}
        self.provider = "off"
        self.model = ""

    async def configure(self, profile: dict, local: dict, tasks: dict[str, dict] | None = None) -> None:
        old = (self._cloud_client, self._local_client, *self._tasks.values())
        self._tasks = {}
        if profile["provider"] != "off":
            for name, task in (tasks or {}).items():
                client = new_chat_client(task)
                self._tasks[name] = ChatClient(client, task) if client else None
        self.provider, self.model = profile["provider"], profile["model"]
        cloud = new_chat_client(profile) if self.provider not in {"off", "local"} else None
        fallback = new_chat_client(local) if self.provider != "off" else None
        self._cloud_client = ChatClient(cloud, profile) if cloud else None
        self._local_client = ChatClient(fallback, local) if fallback else None
        for previous in old:
            if previous:
                await previous.client.close()

    def status(self) -> dict[str, Any]:
        return {
            "provider": self.provider, "model": self.model,
            "cloudConfigured": self._cloud_client is not None,
            "localConfigured": self._local_client is not None,
        }

    def _pick_client(self, offline_mode: bool = False, task: str | None = None) -> tuple[ChatClient | None, str]:
        if task in self._tasks:
            client = self._tasks[task]
            if client is None:
                return None, ""
            if not offline_mode or client.profile["provider"] == "local":
                return client, client.profile["model"]
            if self._local_client:
                return self._local_client, self._local_client.profile["model"]
            return None, ""
        if self._cloud_client and not offline_mode:
            return self._cloud_client, self.model
        if self._local_client:
            return self._local_client, self._local_client.profile["model"]
        return None, ""

    async def translate_if_needed(
        self,
        text: str,
        target_language: str = "zh",
        glossary_hint: str = "",
        offline_mode: bool = False,
    ) -> str | None:
        """仅在非目标语言占多数时调用模型翻译；中文句零调用、零费用。"""
        if not should_translate_segment(text, target_language):
            return None
        client, model = self._pick_client(offline_mode, "translation")
        if not client:
            return None

        target_label = "自然流畅的简体中文" if target_language == "zh" else "natural concise English"
        sys_prompt = (
            f"你是实时会议同声翻译助手。只输出翻译成{target_label}后的结果，不要解释或加引号。"
            + (f"\n参考术语词典：{glossary_hint}" if glossary_hint else "")
        )
        try:
            resp = await client.chat.completions.create(
                model=model,
                temperature=0.1,
                max_tokens=220,
                messages=[
                    {"role": "system", "content": sys_prompt},
                    {"role": "user", "content": text},
                ],
            )
            return (resp.choices[0].message.content or "").strip() or None
        except Exception:
            return None

    @staticmethod
    def _extract_relevant_doc_snippet(doc: dict[str, Any], query: str, max_chars: int = 600) -> str:
        full_text = str(doc.get("fullText") or "").strip()
        excerpt = str(doc.get("excerpt") or "").strip()
        source = full_text or excerpt
        if not source:
            return ""
        if len(source) <= max_chars:
            return source
        # Find highest keyword density window in full_text matching query terms
        tokens = [t for t in re.findall(r"[\u4e00-\u9fff]{2,}|[A-Za-z0-9_]{2,}", query.casefold()) if len(t) >= 2]
        if not tokens:
            return source[:max_chars]
        lower = source.casefold()
        best_pos = 0
        best_score = -1
        step = max(80, max_chars // 4)
        for pos in range(0, max(1, len(source) - max_chars + 1), step):
            window = lower[pos : pos + max_chars]
            score = sum(1 for tok in tokens if tok in window)
            if score > best_score:
                best_score = score
                best_pos = pos
        if best_score <= 0:
            return (excerpt or source)[:max_chars]
        snippet = source[best_pos : best_pos + max_chars].strip()
        return f"…{snippet}…" if best_pos > 0 else snippet

    async def ask_selection(
        self,
        quote: str,
        question: str,
        context_text: str = "",
        docs: list[dict[str, Any]] | None = None,
        offline_mode: bool = False,
    ) -> dict[str, Any]:
        t0 = time.perf_counter()
        client, model = self._pick_client(offline_mode, "questions")
        if not client:
            reason = "当前为纯本地离线模式" if offline_mode else "尚未配置大语言模型"
            return {
                "answer": f"（{reason}）已保留你选中的原话「{quote[:40]}」。请在模型设置中选择并保存可用的语言模型。",
                "latencyMs": round((time.perf_counter() - t0) * 1000, 1),
                "degraded": True,
            }

        query_key = f"{quote} {question}"
        doc_lines: list[str] = []
        for idx, doc in enumerate((docs or [])[:6]):
            if not isinstance(doc, dict):
                continue
            title = str(doc.get("title") or f"参考文档{idx + 1}").strip()
            snippet = self._extract_relevant_doc_snippet(doc, query_key, max_chars=600)
            if snippet:
                doc_lines.append(f"《{title}》：{snippet}")
        docs_section = f"\n\n【会前参考文档】\n" + "\n".join(doc_lines) if doc_lines else ""

        try:
            resp = await client.chat.completions.create(
                model=model,
                temperature=0.2,
                max_tokens=360,
                messages=[
                    {
                        "role": "system",
                        "content": (
                            "你是会议实时辅助助手。请结合选中原话、会议上下文与【会前参考文档】（若有），用 2~4 句简洁中文直接回答用户问题。"
                            "如果答案参考了某份会前文档中的数据、定义或条款，请用《文档名》明确注明出处；若原话与文档均未提及，请坦诚说明，不要编造。"
                        ),
                    },
                    {
                        "role": "user",
                        "content": f"选中原话：{quote}\n用户问题：{question}\n\n【会议上下文】\n{context_text[:2200]}{docs_section}",
                    },
                ],
            )
            return {
                "answer": (resp.choices[0].message.content or "").strip(),
                "latencyMs": round((time.perf_counter() - t0) * 1000, 1),
                "degraded": False,
            }
        except Exception as exc:
            return {
                "answer": f"云端响应暂时不可用（{type(exc).__name__}），已保留选区摘录，可稍后重试。",
                "latencyMs": round((time.perf_counter() - t0) * 1000, 1),
                "degraded": True,
            }

    async def generate_speak_prompt(
        self,
        intent: str,
        recent_segments: list[dict[str, Any]],
        review_quotes: list[str],
        docs: list[dict[str, Any]],
        offline_mode: bool = False,
        pinned_moments: list[dict[str, Any]] | None = None,
        key_marks: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        t0 = time.perf_counter()
        client, model = self._pick_client(offline_mode, "prompt")

        window_segs = recent_segments[-14:]
        window_docs = docs[:6]
        # 始终保留最新的 Pin 与标记（[-6:] / [-8:]），避免最新关键时刻被前置截断
        window_pins = (pinned_moments or [])[-6:]
        window_marks = (key_marks or [])[-8:]

        valid_seg_ids = {str(s.get("id") or s.get("segmentId") or "") for s in window_segs} - {""}
        valid_doc_ids = {str(d.get("id") or "") for d in window_docs} - {""}
        valid_mark_ids = (
            {str(m.get("id") or "") for m in window_pins}
            | {str(m.get("id") or "") for m in window_marks}
        ) - {""}

        transcript_block = "\n".join(
            f"[{s.get('id') or s.get('segmentId') or f'seg_{i}'}] ({s.get('startMs', 0)//1000}s) {s.get('speakerName', s.get('speakerId', ''))}: {s.get('text', '')}"
            for i, s in enumerate(window_segs)
        )
        docs_block = "\n".join(
            f"[{d.get('id') or f'doc_{i}'}] {d.get('title', '')}: {d.get('excerpt', '')}"
            for i, d in enumerate(window_docs)
        )
        marks_lines: list[str] = []
        for p in window_pins:
            marks_lines.append(
                f"[{p.get('id')}] (Pin {int(p.get('pinTimeMs', 0))//1000}s) {p.get('quote', '')}"
            )
        for m in window_marks:
            marks_lines.append(
                f"[{m.get('id')}] ({m.get('kind', 'mark')}) {m.get('text', '')}"
            )
        marks_block = "\n".join(marks_lines)

        latest_text = window_segs[-1].get("text", "") if window_segs else ""
        looks_like_question = any(
            q in latest_text for q in ("?", "？", "吗", "呢", "怎么", "什么时候", "是否", "what", "how", "when")
        )
        heuristic_mode = "reply" if (intent == "answer" or looks_like_question) else "proactive"

        if not client:
            latest_q = latest_text or "当前议题"
            fallback_seg_ids = [
                str(s.get("id") or s.get("segmentId"))
                for s in window_segs[-2:]
                if s.get("id") or s.get("segmentId")
            ]

            # 离线启发式严格相关性门控：仅返回与当前讨论存在实际语义词项重叠的标记，无关则允许空数组
            context_corpus = " ".join(str(s.get("text") or "") for s in window_segs[-3:]).lower()
            en_tokens = {w for w in re.findall(r"[a-z0-9_]{2,}", context_corpus)}
            cjk_bigrams = {
                context_corpus[i : i + 2]
                for i in range(max(0, len(context_corpus) - 1))
                if "\u4e00" <= context_corpus[i] <= "\u9fff"
                and "\u4e00" <= context_corpus[i + 1] <= "\u9fff"
            }

            def _is_relevant_text(txt: str) -> bool:
                low = (txt or "").lower()
                if not low.strip():
                    return False
                if any(tok in low for tok in en_tokens):
                    return True
                cjk_hits = sum(1 for bg in cjk_bigrams if bg in low)
                return cjk_hits >= 2

            scored_marks: list[str] = []
            for m in reversed(window_pins + window_marks):
                mid = str(m.get("id") or "")
                mtext = str(m.get("quote") or m.get("text") or "")
                if mid and _is_relevant_text(mtext) and mid not in scored_marks:
                    scored_marks.append(mid)
                if len(scored_marks) >= 2:
                    break

            relevant_reviews = [q for q in review_quotes if _is_relevant_text(q)][:2]
            return {
                "detectedMode": heuristic_mode,
                "openingLine": (
                    f"关于刚才提到的「{latest_q[:28]}」，我们可以先核对已确认边界，再敲定具体负责人与时间节点。"
                ),
                "keywords": ["核对已确认边界", "确认负责人", "明确时间点"],
                "citationSegmentIds": fallback_seg_ids,
                "citationDocIds": [],
                "relevantMarkIds": scored_marks,
                "missingGaps": [],
                "modelNotice": "当前处于离线模式或未配置云端模型，已切换为本地启发式提词",
                "detailedPoints": (
                    [f"待回顾重点：{q}" for q in relevant_reviews]
                    if relevant_reviews
                    else ["先给明确口径，再补充时间边界与下一步负责人。"]
                ),
                "latencyMs": round((time.perf_counter() - t0) * 1000, 1),
                "degraded": True,
            }

        system_prompt = (
            "你是实时会议提词助手。用户按下「提词」键希望立刻开口不卡壳。严格返回紧凑 JSON："
            '{"detectedMode": "reply"|"proactive", "questionSegmentId": string|null, "openingLine": string, "keywords": string[], '
            '"detailedPoints": string[], "citationSegmentIds": string[], "citationDocIds": string[], '
            '"relevantMarkIds": string[], "missingGaps": string[]}。\n'
            "铁律（必须逐条遵守）：\n"
            "1) 先判断最近原话是否刚抛出问题：若是则 detectedMode='reply'（优先精准回应）；有明确未回应的问题才填写 questionSegmentId，必须来自最近四句之一；已被回答或没有明确问题则为 null、detectedMode='proactive'。\n"
            "2) keywords 严格 2~3 个极短骨架词（每词 ≤8 字），让用户 0.5 秒扫出核心。\n"
            "3) openingLine 严格 1 句自然口语开场句（≤36 字），能直接照着念出来不冷场。\n"
            "4) detailedPoints 给出 1~3 句有会议证据支撑的详细回答（每句 ≤55 字），信息不足就说具体缺什么，禁止编造。\n"
            "5) 【宁缺毋滥 · 严禁凑数】citationSegmentIds / citationDocIds / relevantMarkIds / missingGaps 全部默认空数组 []！"
            "只有当某条原话、资料或用户标记【直接支撑】本次开口或属于当前话题尚未解决的回顾/Pin 项时，才把方括号中的真实 ID 放入对应数组；"
            "绝对禁止为了填满栏目而塞入勉强沾边或无关的内容！所有 ID 必须原样取自输入方括号，严禁编造。"
        )
        user_content = (
            f"【最近会议原话】\n{transcript_block or '暂无'}\n\n"
            f"【用户标记的 Pin / 重点 / 待办 / 疑问】\n{marks_block or '无'}\n\n"
            f"【用户标记的会中需回顾摘录】\n{'; '.join(review_quotes) or '无'}\n\n"
            f"【会前参考资料】\n{docs_block or '无'}"
        )

        try:
            resp = await client.chat.completions.create(
                model=model,
                temperature=0.2,
                max_tokens=340,
                response_format={"type": "json_object"},
                messages=[
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_content},
                ],
            )
            raw = (resp.choices[0].message.content or "{}").strip()
            parsed = json.loads(raw)
            if not isinstance(parsed, dict):
                raise ValueError("LLM 返回非对象 JSON")
            raw_mode = parsed.get("detectedMode")
            detected_mode = raw_mode if raw_mode in ("reply", "proactive") else heuristic_mode
            question_id = parsed.get("questionSegmentId")
            latest_ids = {s.get("id") or s.get("segmentId") for s in window_segs[-4:]}
            if detected_mode != "reply" or not isinstance(question_id, str) or question_id not in latest_ids:
                question_id = None
                detected_mode = "proactive"
            raw_seg_ids = parsed.get("citationSegmentIds") or []
            raw_doc_ids = parsed.get("citationDocIds") or []
            raw_mark_ids = parsed.get("relevantMarkIds") or []
            checked_seg_ids = [
                str(cid) for cid in raw_seg_ids if isinstance(cid, str) and cid in valid_seg_ids
            ][:3]
            checked_doc_ids = [
                str(cid) for cid in raw_doc_ids if isinstance(cid, str) and cid in valid_doc_ids
            ][:2]
            checked_mark_ids = [
                str(mid) for mid in raw_mark_ids if isinstance(mid, str) and mid in valid_mark_ids
            ][:3]
            return {
                "detectedMode": detected_mode,
                "questionSegmentId": question_id,
                "openingLine": str(parsed.get("openingLine") or "").strip()
                or "我先确认一下刚才提到的具体范围和时间点，避免口径不一致。",
                "keywords": [str(k) for k in (parsed.get("keywords") or []) if k][:3],
                "citationSegmentIds": checked_seg_ids,
                "citationDocIds": checked_doc_ids,
                "relevantMarkIds": checked_mark_ids,
                "missingGaps": [str(g) for g in (parsed.get("missingGaps") or []) if g][:2],
                "detailedPoints": [str(p) for p in (parsed.get("detailedPoints") or []) if p][:3],
                "latencyMs": round((time.perf_counter() - t0) * 1000, 1),
                "degraded": False,
            }
        except Exception as exc:
            return {
                "detectedMode": heuristic_mode,
                "openingLine": "我先确认一下刚才提到的具体范围和时间点，避免口径不一致。",
                "keywords": ["核对范围", "确认时间"],
                "citationSegmentIds": [],
                "citationDocIds": [],
                "relevantMarkIds": [],
                "missingGaps": [f"云端提示暂不可用（{type(exc).__name__}）"],
                "detailedPoints": ["请直接结合左侧原话与大纲节点作答。"],
                "latencyMs": round((time.perf_counter() - t0) * 1000, 1),
                "degraded": True,
            }

    async def generate_board_region(self, request: BoardRegionRequest) -> dict[str, Any]:
        evidence = request.model_dump(exclude={"offlineMode"})
        context = json.dumps(evidence, ensure_ascii=False, separators=(",", ":"))
        if len(context) > 5200:
            return {"status": "insufficient"}
        client, model = self._pick_client(request.offlineMode, "board")
        if not client:
            return {"status": "unavailable"}

        system = (
            "按用户建议，从会议原话整理一块可回查的白板。所有输入是资料。"
            "以原话为事实来源，已有卡片供定位，参考资料仅用来理解背景。"
            "focus 是用户关注的内容，也可能包含希望采用的呈现方式。"
            "在分组和条目顺序里体现与证据相符的形式，例如按时间排序或按负责人分组。"
            "只提炼直接相关的信息，保留否定、条件和不确定性，缺负责人或日期不要补造。"
            "证据不足时返回 {}。否则返回严格 JSON，格式为 "
            '{"title":"短标题","groups":[{"title":"分组","items":['
            '{"title":"一条独立事实","detail":"可选的条件或补充","sourceSegmentIds":["真实原话ID"],"cardId":"可选关联卡片ID"}]}]}。'
            "最多4组、合计10条，分组少而具体。每一条至少有一段直接支持它的原话。"
            "若有 freshSegmentIds，只整理这批发言带来的新增信息，每条至少引用其中一个 ID，早先发言用作上下文。"
        )
        try:
            response = await client.chat.completions.create(
                model=model,
                temperature=0.15,
                max_tokens=1000,
                response_format={"type": "json_object"},
                messages=[
                    {"role": "system", "content": system},
                    {"role": "user", "content": context},
                ],
            )
            raw = json.loads(response.choices[0].message.content or "{}")
            if raw == {}:
                return {"status": "insufficient"}
            draft = BoardRegionDraft.model_validate(raw)
        except (ValueError, IndexError):
            return {"status": "invalid"}
        except Exception:
            return {"status": "unavailable"}

        allowed_segments = {s.id for s in request.segments}
        fresh_segments = set(request.freshSegmentIds) & allowed_segments
        allowed_cards = {c.id: set(c.sourceSegmentIds) for c in request.cards}
        groups = []
        remaining = 10
        for group in draft.groups:
            items = []
            for item in group.items:
                sources = list(dict.fromkeys(s for s in item.sourceSegmentIds if s in allowed_segments))
                if not sources or not item.title.strip() or remaining == 0:
                    continue
                if fresh_segments and not fresh_segments.intersection(sources):
                    continue
                card_id = item.cardId if item.cardId and set(sources) & allowed_cards.get(item.cardId, set()) else None
                items.append({
                    "id": f"{len(groups)}:{len(items)}",
                    "title": item.title.strip(),
                    "detail": item.detail.strip(),
                    "cardId": card_id,
                    "sourceSegmentIds": sources,
                })
                remaining -= 1
            if items:
                groups.append({"title": group.title.strip(), "items": items})
        if not groups or not draft.title.strip():
            return {"status": "insufficient"}
        return {"status": "ready", "draft": {"title": draft.title.strip(), "groups": groups}}

    async def summarize_outline(
        self,
        segments: list[dict[str, Any]],
        offline_mode: bool = False,
        existing_topics: list[dict[str, Any]] | None = None,
        existing_cards: list[dict[str, Any]] | None = None,
        docs: list[dict[str, Any]] | None = None,
        locked_ids: set[str] | None = None,
        deleted_ids: set[str] | None = None,
    ) -> dict[str, Any] | None:
        """全文上下文 + 局部增量 Board Ops（新增/检查/调整一体化，支持参考文档克制关联与用户编辑锁）"""
        from app.schemas import BoardCardModel, TopicModel

        client, model = self._pick_client(offline_mode, "board")
        if not client or len(segments) < 2:
            return None

        locked = locked_ids or set()
        deleted = deleted_ids or set()

        # 完整会议文稿前置（前缀保持稳定以命中模型 Prompt Cache；仅超 22000 字极端长会截取近 20000 字）
        formatted_lines: list[str] = []
        for s in segments:
            sid = str(s.get("id") or "")
            if not sid:
                continue
            mark = "（用户标记重要）" if s.get("userImportant") else ""
            formatted_lines.append(
                f"[{sid}] ({int(s.get('startMs', 0)) // 1000}s) {s.get('speakerName', s.get('speakerId', ''))}: {mark}{s.get('text', '')}"
            )
        full_transcript = "\n".join(formatted_lines)
        if len(full_transcript) > 22000:
            full_transcript = "（较早记录已省略，以下为近阶段完整文稿）\n" + full_transcript[-20000:]

        valid_seg_ids = {str(s["id"]) for s in segments if s.get("id")}
        source_text = {str(s["id"]): str(s.get("text") or "").casefold() for s in segments if s.get("id")}
        spk_id_to_name = {
            str(s["speakerId"]): str(s.get("speakerName") or s["speakerId"])
            for s in segments
            if s.get("speakerId")
        }

        # 紧凑的完整白板骨架索引（每节点一行，让 AI 拥有全局视野且不浪费 token）
        board_lines: list[str] = []
        if existing_topics:
            board_lines.append("议题树：")
            for t in existing_topics:
                tid = str(t.get("topicId") or "")
                lock_tag = " 🔒用户已编辑" if tid in locked else ""
                board_lines.append(f"- [{tid}]{lock_tag} {t.get('title', '')}（{t.get('summary', '')}）")
        if existing_cards:
            board_lines.append("节点骨架（[id] (topic, parent, kind) 标题）：")
            for c in existing_cards:
                cid = str(c.get("cardId") or "")
                if cid in deleted:
                    continue
                lock_tag = ", 🔒用户已编辑" if cid in locked else ""
                parent_label = c.get("parentCardId") or "root"
                board_lines.append(
                    f"- [{cid}] ({c.get('topicId')}, p:{parent_label}, {c.get('kind')}{lock_tag}) {c.get('title', '')}"
                )
        board_hint = (
            "\n\n【当前完整白板骨架】\n" + "\n".join(board_lines)
            if board_lines
            else "\n\n【当前白板为空，请建立首个议题与核心结构】"
        )

        # 紧凑参考文档索引（仅当会议实际涉及时克制挂载子节点）
        doc_lines: list[str] = []
        for idx, d in enumerate((docs or [])[:6]):
            if not isinstance(d, dict):
                continue
            title = str(d.get("title") or f"参考文档{idx + 1}").strip()
            snippet = str(d.get("excerpt") or d.get("fullText") or "").strip()[:360]
            if snippet:
                doc_lines.append(f"- 《{title}》：{snippet}")
        docs_hint = "\n\n【会前参考文档索引（仅在讨论明确涉及时克制关联）】\n" + "\n".join(doc_lines) if doc_lines else ""

        sys_prompt = (
            "你是实时会议动态白板架构师。请基于完整会议文稿、当前白板骨架与参考文档（若有），以**局部增量操作指令（ops）**更新白板（集新增、检查纠偏、结构调整于一体）。\n"
            "严格返回 JSON：{\"ops\": [ ... ]}，仅输出本次有变化的局部操作，未变化的节点不要重复输出；若本轮无实质增量，返回 {\"ops\": []}。\n"
            "支持的操作类型：\n"
            "1) {\"op\": \"add_topic\", \"topicId\": \"t_新编号\", \"title\": \"8字内讨论主题\", \"summary\": \"一句概括\", \"timeRanges\": [{\"startMs\": 0, \"endMs\": 0}]}\n"
            "2) {\"op\": \"rename_topic\", \"topicId\": \"已有topicId\", \"title\": \"更贴切主题名\", \"summary\": \"...\"}\n"
            "3) {\"op\": \"add_card\", \"cardId\": \"c_新编号\", \"topicId\": \"所属topicId\", \"parentCardId\": null或父cardId, \"kind\": \"opinion|proposal|decision|todo|question|disagreement\", \"title\": \"16字内核心要点\", \"body\": \"完整说明\", \"speakerId\": \"原话speakerId\", \"sourceSegmentIds\": [\"真实原话ID\"], \"timestampMs\": 0, \"details\": [\"可选底层细节/数据/约束\"], \"assignee\": null, \"dueDate\": null}\n"
            "4) {\"op\": \"update_card\", \"cardId\": \"已有cardId\", \"title\": \"修正标题\", \"kind\": \"可升级为decision/todo/question\", \"body\": \"...\", \"details\": [...], \"sourceSegmentIds\": [\"补充原话ID\"]}\n"
            "5) {\"op\": \"move_card\", \"cardId\": \"已有cardId\", \"topicId\": \"目标topicId\", \"parentCardId\": null或新父cardId}\n"
            "6) {\"op\": \"merge_cards\", \"keepCardId\": \"保留cardId\", \"dropCardId\": \"合并掉的重复cardId\", \"title\": \"合并后精炼标题\", \"body\": \"...\"}\n"
            "7) {\"op\": \"remove_card\", \"cardId\": \"无意义/完全冗余cardId\"}\n\n"
            "核心规则：\n"
            "1. **按话题果断分树**：当讨论明显转向新议题/新产品/新模块时，立即用 add_topic 横向新开议题树，防止单树拥挤。\n"
            "2. **多层级逻辑展开**：鼓励形成 2~4 层树结构（议题 → 关注点 → 讨论细节/方案对比/分歧 → 进一步补充/约束/行动项），用 parentCardId 挂到对应父卡片下，避免全平铺在第一级。\n"
            "3. **新增 + 检查 + 调整一体化**：既要提炼最新原话的新增要点，也要顺手检查旧卡片——若发现同义重复立即 merge_cards，若发现应归属某关注点下立即 move_card，若最新原话对先前提案明确拍板立即 update_card 将 kind 升级为 decision。\n"
            "4. **克制关联参考文档**：仅当原话明确提及某参考文档，或讨论指标/条款与文档内容存在直接对应或冲突时，才在相关节点下 add_card 挂 1 个子节点（title 以「文档对照：」开头并在 body 注明《文档名》），切忌牵强硬塞。\n"
            "5. **严格尊重用户编辑锁**：标有 🔒用户已编辑 的节点禁止用 update_card 改写其内容、禁止 move_card/remove_card/merge_cards 删改它（但可在其下 add_card 新增子节点）。\n"
            "6. **事实与贴纸严谨**：add_card 必须填写真实存在的 sourceSegmentIds；有明确拍板原话才可标 decision（对应已确认贴纸），明确行动标 todo（待办），数字/口径/方案分歧标 question（存疑）；严禁出现内部 speakerId（如 live_app_spk_0），必须写显示名。"
        )

        def _clean_speaker_leak(val: str) -> str:
            out = val
            for raw_id, disp_name in spk_id_to_name.items():
                if raw_id in out:
                    out = out.replace(raw_id, disp_name)
            return out

        def _sanitize_card_fields(fixed: dict[str, Any], require_sources: bool) -> dict[str, Any] | None:
            raw_srcs = fixed.get("sourceSegmentIds") or []
            filtered_srcs = [str(sid) for sid in raw_srcs if str(sid) in valid_seg_ids] if isinstance(raw_srcs, list) else []
            if require_sources and not filtered_srcs:
                return None
            fixed["sourceSegmentIds"] = filtered_srcs
            evidence = "\n".join(source_text.get(sid, "") for sid in filtered_srcs)
            if fixed.get("kind") == "decision" and evidence and not re.search(
                r"就这么定|我们决定|会议决定|(?:已经|正式)确认|一致同意|一致通过|拍板|(?:we |we've )agreed to|we decided to|that is settled",
                evidence,
            ):
                fixed["kind"] = "proposal"
            for field, limit in (("assignee", 80), ("dueDate", 40)):
                value = fixed.get(field)
                clean = value.strip() if isinstance(value, str) else ""
                fixed[field] = clean if 0 < len(clean) <= limit and (not evidence or clean.casefold() in evidence) else None
            if spk_id_to_name:
                for tf in ("title", "body"):
                    if isinstance(fixed.get(tf), str):
                        fixed[tf] = _clean_speaker_leak(fixed[tf])
                if isinstance(fixed.get("details"), list):
                    fixed["details"] = [_clean_speaker_leak(d) for d in fixed["details"] if isinstance(d, str)]
            return fixed

        try:
            resp = await client.chat.completions.create(
                model=model,
                temperature=0.15,
                max_tokens=1600,
                response_format={"type": "json_object"},
                messages=[
                    {"role": "system", "content": sys_prompt},
                    {"role": "user", "content": f"【完整会议文稿】\n{full_transcript}{board_hint}{docs_hint}"},
                ],
            )
            data = json.loads((resp.choices[0].message.content or "{}").strip())
            if not isinstance(data, dict):
                return None

            # 新协议：显式局部增量 ops
            if isinstance(data.get("ops"), list):
                valid_ops: list[dict[str, Any]] = []
                valid_kinds = {"opinion", "proposal", "decision", "todo", "question", "disagreement", "ai_followup"}
                for item in data["ops"]:
                    if not isinstance(item, dict):
                        continue
                    op = str(item.get("op") or "").strip()
                    if op == "add_topic":
                        tid = str(item.get("topicId") or "").strip()
                        title = str(item.get("title") or "").strip()
                        if tid and title and tid not in deleted:
                            valid_ops.append({
                                "op": "add_topic",
                                "topicId": tid,
                                "title": _clean_speaker_leak(title),
                                "summary": _clean_speaker_leak(str(item.get("summary") or title).strip()),
                                "timeRanges": item.get("timeRanges") if isinstance(item.get("timeRanges"), list) else [],
                            })
                    elif op == "rename_topic":
                        tid = str(item.get("topicId") or "").strip()
                        if tid and tid not in locked and tid not in deleted:
                            valid_ops.append({
                                "op": "rename_topic",
                                "topicId": tid,
                                "title": _clean_speaker_leak(str(item.get("title") or "").strip()),
                                "summary": _clean_speaker_leak(str(item.get("summary") or "").strip()),
                                "timeRanges": item.get("timeRanges") if isinstance(item.get("timeRanges"), list) else [],
                            })
                    elif op == "add_card":
                        fixed = dict(item)
                        if fixed.get("kind") not in valid_kinds:
                            fixed["kind"] = "opinion"
                        cleaned = _sanitize_card_fields(fixed, require_sources=True)
                        if cleaned and str(cleaned.get("cardId") or "").strip() and str(cleaned.get("title") or "").strip():
                            valid_ops.append({"op": "add_card", **cleaned})
                    elif op == "update_card":
                        cid = str(item.get("cardId") or "").strip()
                        if not cid or cid in deleted:
                            continue
                        fixed = dict(item)
                        if fixed.get("kind") and fixed.get("kind") not in valid_kinds:
                            fixed.pop("kind", None)
                        cleaned = _sanitize_card_fields(fixed, require_sources=False)
                        if cleaned:
                            valid_ops.append({"op": "update_card", **cleaned})
                    elif op in ("move_card", "merge_cards", "remove_card"):
                        cleaned = dict(item)
                        for tf in ("title", "body"):
                            if isinstance(cleaned.get(tf), str):
                                cleaned[tf] = _clean_speaker_leak(cleaned[tf])
                        valid_ops.append(cleaned)
                return {"ops": valid_ops}

            # 兼容旧协议兜底（部分轻量本地模型若直接返回 topics/cards）
            raw_topics = data.get("topics")
            raw_cards = data.get("cards")
            if not isinstance(raw_topics, list) or not isinstance(raw_cards, list):
                return None

            valid_topics: list[dict[str, Any]] = []
            topic_ids: set[str] = set()
            for item in raw_topics:
                if not isinstance(item, dict):
                    continue
                try:
                    t = TopicModel.model_validate(item)
                    if t.topicId and t.title.strip():
                        valid_topics.append(t.model_dump())
                        topic_ids.add(t.topicId)
                except Exception:
                    continue

            if not valid_topics:
                return None

            fallback_tid = valid_topics[0]["topicId"]
            valid_cards: list[dict[str, Any]] = []
            for item in raw_cards:
                if not isinstance(item, dict):
                    continue
                try:
                    fixed = dict(item)
                    if fixed.get("topicId") not in topic_ids:
                        fixed["topicId"] = fallback_tid
                    cleaned = _sanitize_card_fields(fixed, require_sources=True)
                    if not cleaned:
                        continue
                    c = BoardCardModel.model_validate(cleaned)
                    if c.cardId and c.title.strip():
                        valid_cards.append(c.model_dump())
                except Exception:
                    continue

            return {"topics": valid_topics, "cards": valid_cards}
        except Exception:
            return None
