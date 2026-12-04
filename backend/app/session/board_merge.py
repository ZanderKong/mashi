"""Reconcile incremental Board Ops (or bounded snapshot fallback) with the cumulative board.

Respects user ownership locks:
- `locked_ids`: nodes whose title/body were manually edited by the user (AI may NOT overwrite text or remove them,
  but MAY attach new child cards underneath them).
- `deleted_ids`: tombstoned node IDs deleted by the user (AI may NOT resurrect them).
"""
from __future__ import annotations

from typing import Any


def _label(value: dict, field: str) -> str:
    return "".join(char for char in str(value.get(field, "")).casefold() if char.isalnum())


def _merge_time_ranges(existing_ranges: list[dict[str, int]], new_ranges: list[dict[str, int]]) -> list[dict[str, int]]:
    pairs = sorted({(int(span.get("startMs", 0)), int(span.get("endMs", 0))) for span in [*existing_ranges, *new_ranges]})
    merged: list[dict[str, int]] = []
    for begin, end in pairs:
        if merged and begin <= merged[-1]["endMs"]:
            merged[-1]["endMs"] = max(end, merged[-1]["endMs"])
        else:
            merged.append({"startMs": begin, "endMs": end})
    return merged


def _would_create_cycle(cards: dict[str, dict[str, Any]], card_id: str, proposed_parent: str | None) -> bool:
    cur = proposed_parent
    seen: set[str] = {card_id}
    while cur:
        if cur in seen:
            return True
        seen.add(cur)
        parent_card = cards.get(cur)
        cur = parent_card.get("parentCardId") if parent_card else None
    return False


def apply_board_ops(
    previous: dict[str, Any],
    ops: list[dict[str, Any]],
    *,
    locked_ids: set[str] | None = None,
    deleted_ids: set[str] | None = None,
) -> dict[str, Any]:
    """Apply validated incremental Board Ops (add/update/move/merge/remove) to cumulative board state."""
    locked = locked_ids or set()
    deleted = deleted_ids or set()
    topics: dict[str, dict[str, Any]] = {t["topicId"]: dict(t) for t in previous.get("topics", []) if t.get("topicId")}
    cards: dict[str, dict[str, Any]] = {c["cardId"]: dict(c) for c in previous.get("cards", []) if c.get("cardId")}

    topic_aliases: dict[str, str] = {}

    for raw in ops:
        if not isinstance(raw, dict):
            continue
        op = str(raw.get("op") or "").strip()

        if op == "add_topic":
            tid = str(raw.get("topicId") or "").strip()
            title = str(raw.get("title") or "").strip()
            if not tid or not title or tid in deleted:
                continue
            label = _label(raw, "title")
            dup = next((t for t in topics.values() if _label(t, "title") == label), None)
            if dup:
                topic_aliases[tid] = dup["topicId"]
                dup["timeRanges"] = _merge_time_ranges(dup.get("timeRanges", []), raw.get("timeRanges") or [])
                if raw.get("summary") and dup["topicId"] not in locked:
                    dup["summary"] = str(raw["summary"]).strip()
                continue
            if tid in topics:
                # Avoid silent overwrite of an unrelated topic reusing an existing ID
                tid = f"{tid}_{len(topics) + 1}"
            topic_aliases[str(raw.get("topicId") or tid)] = tid
            topics[tid] = {
                "topicId": tid,
                "title": title,
                "summary": str(raw.get("summary") or title).strip(),
                "timeRanges": _merge_time_ranges([], raw.get("timeRanges") or []),
            }

        elif op == "rename_topic":
            tid = topic_aliases.get(str(raw.get("topicId") or ""), str(raw.get("topicId") or ""))
            if tid in topics and tid not in locked:
                if raw.get("title"):
                    topics[tid]["title"] = str(raw["title"]).strip()
                if raw.get("summary"):
                    topics[tid]["summary"] = str(raw["summary"]).strip()
                if raw.get("timeRanges"):
                    topics[tid]["timeRanges"] = _merge_time_ranges(topics[tid].get("timeRanges", []), raw["timeRanges"])

        elif op == "add_card":
            cid = str(raw.get("cardId") or "").strip()
            title = str(raw.get("title") or "").strip()
            sources = [s for s in (raw.get("sourceSegmentIds") or []) if isinstance(s, str) and s]
            if not cid or not title or not sources or cid in deleted:
                continue
            tid = topic_aliases.get(str(raw.get("topicId") or ""), str(raw.get("topicId") or ""))
            if tid not in topics:
                if topics:
                    tid = next(iter(topics))
                else:
                    tid = "t_1"
                    topics[tid] = {"topicId": tid, "title": "讨论主题", "summary": title, "timeRanges": []}
            # Deduplicate identical title under the same topic
            label = _label(raw, "title")
            same = next((c for c in cards.values() if c["topicId"] == tid and _label(c, "title") == label), None)
            if same:
                same["sourceSegmentIds"] = list(dict.fromkeys([*same.get("sourceSegmentIds", []), *sources]))
                if same["cardId"] not in locked and raw.get("details"):
                    existing_details = list(same.get("details") or [])
                    for d in raw["details"]:
                        if isinstance(d, str) and d.strip() and d.strip() not in existing_details:
                            existing_details.append(d.strip())
                    same["details"] = existing_details[:8]
                continue
            if cid in cards:
                cid = f"{cid}_{sources[0][:8]}"
                if cid in deleted:
                    continue
            parent_id = raw.get("parentCardId")
            if parent_id and (parent_id not in cards or parent_id == cid or parent_id in deleted):
                parent_id = None
            cards[cid] = {
                "cardId": cid,
                "topicId": tid,
                "parentCardId": parent_id,
                "kind": raw.get("kind") or "opinion",
                "title": title,
                "body": str(raw.get("body") or title).strip(),
                "speakerId": raw.get("speakerId"),
                "sourceSegmentIds": sources,
                "timestampMs": int(raw.get("timestampMs") or 0),
                "visibility": "shared",
                "status": "active",
                "version": 1,
                "details": [str(d).strip() for d in (raw.get("details") or []) if str(d).strip()][:8],
                "assignee": raw.get("assignee"),
                "dueDate": raw.get("dueDate"),
            }

        elif op == "update_card":
            cid = str(raw.get("cardId") or "").strip()
            existing = cards.get(cid)
            if not existing or cid in deleted:
                continue
            # Never overwrite text of a user-edited node, only enrich non-destructive metadata/sources
            if cid not in locked:
                if raw.get("title"):
                    existing["title"] = str(raw["title"]).strip()
                if raw.get("body"):
                    existing["body"] = str(raw["body"]).strip()
                if raw.get("details") is not None:
                    existing["details"] = [str(d).strip() for d in raw["details"] if str(d).strip()][:8]
                if raw.get("kind"):
                    # Don't downgrade an already confirmed decision to proposal/question
                    if not (existing.get("kind") == "decision" and raw["kind"] in ("proposal", "question", "opinion")):
                        existing["kind"] = raw["kind"]
                if raw.get("assignee"):
                    existing["assignee"] = raw["assignee"]
                if raw.get("dueDate"):
                    existing["dueDate"] = raw["dueDate"]
            if raw.get("sourceSegmentIds"):
                existing["sourceSegmentIds"] = list(
                    dict.fromkeys([*existing.get("sourceSegmentIds", []), *raw["sourceSegmentIds"]])
                )
            existing["version"] = int(existing.get("version") or 1) + 1

        elif op == "move_card":
            cid = str(raw.get("cardId") or "").strip()
            existing = cards.get(cid)
            if not existing or cid in locked or cid in deleted:
                continue
            new_tid = topic_aliases.get(str(raw.get("topicId") or existing["topicId"]), str(raw.get("topicId") or existing["topicId"]))
            new_parent = raw.get("parentCardId")
            if new_tid in topics:
                existing["topicId"] = new_tid
            if new_parent is None:
                existing["parentCardId"] = None
            elif isinstance(new_parent, str) and new_parent in cards and not _would_create_cycle(cards, cid, new_parent):
                existing["parentCardId"] = new_parent
                existing["topicId"] = cards[new_parent]["topicId"]

        elif op == "merge_cards":
            keep_id = str(raw.get("keepCardId") or "").strip()
            drop_id = str(raw.get("dropCardId") or "").strip()
            if not keep_id or not drop_id or keep_id == drop_id:
                continue
            keep = cards.get(keep_id)
            drop = cards.get(drop_id)
            if not keep or not drop or drop_id in locked:
                continue
            keep["sourceSegmentIds"] = list(
                dict.fromkeys([*keep.get("sourceSegmentIds", []), *drop.get("sourceSegmentIds", [])])
            )
            if keep_id not in locked:
                if raw.get("title"):
                    keep["title"] = str(raw["title"]).strip()
                if raw.get("body"):
                    keep["body"] = str(raw["body"]).strip()
            merged_details = list(keep.get("details") or [])
            for d in drop.get("details") or []:
                if d not in merged_details:
                    merged_details.append(d)
            keep["details"] = merged_details[:8]
            # Reparent children of dropped card to kept card
            for child in cards.values():
                if child.get("parentCardId") == drop_id:
                    child["parentCardId"] = keep_id
                    child["topicId"] = keep["topicId"]
            cards.pop(drop_id, None)

        elif op == "remove_card":
            cid = str(raw.get("cardId") or "").strip()
            if not cid or cid in locked or cid not in cards:
                continue
            dropped = cards.pop(cid)
            # Re-attach orphaned children safely to the dropped card's parent
            for child in cards.values():
                if child.get("parentCardId") == cid:
                    child["parentCardId"] = dropped.get("parentCardId")

    return {"topics": list(topics.values()), "cards": list(cards.values())}


def merge_outline_snapshot(
    previous: dict,
    update: dict,
    *,
    locked_ids: set[str] | None = None,
    deleted_ids: set[str] | None = None,
) -> dict[str, Any]:
    """Merge legacy snapshot output (or delegate to `apply_board_ops` when `ops` is present)."""
    if isinstance(update.get("ops"), list):
        return apply_board_ops(previous, update["ops"], locked_ids=locked_ids, deleted_ids=deleted_ids)

    locked = locked_ids or set()
    deleted = deleted_ids or set()
    topics = {topic["topicId"]: topic for topic in previous.get("topics", [])}
    cards = {card["cardId"]: card for card in previous.get("cards", [])}
    topic_aliases = {}
    for proposed in update.get("topics", []):
        topic_id = proposed["topicId"]
        if topic_id in deleted:
            continue
        existing = topics.get(topic_id)
        combined = [*(existing or {}).get("timeRanges", []), *proposed.get("timeRanges", [])]
        if existing and _label(existing, "title") != _label(proposed, "title"):
            incoming = [card for card in update.get("cards", []) if card["topicId"] == topic_id]
            shared = any(
                card["cardId"] in cards and cards[card["cardId"]]["topicId"] == topic_id
                and (
                    set(card["sourceSegmentIds"]).intersection(cards[card["cardId"]]["sourceSegmentIds"])
                    or _label(card, "title") == _label(cards[card["cardId"]], "title")
                )
                for card in incoming
            )
            if not shared:
                label = _label(proposed, "title")
                duplicate = next((topic for topic in topics.values() if _label(topic, "title") == label), None)
                topic_id = duplicate["topicId"] if duplicate else f'{topic_id}:{min((x["startMs"] for x in proposed.get("timeRanges", [])), default=0)}:{label}'
                combined = [*(duplicate or {}).get("timeRanges", []), *proposed.get("timeRanges", [])]
        topic_aliases[proposed["topicId"]] = topic_id
        merged = _merge_time_ranges(combined, [])
        if existing and topic_id in locked:
            topics[topic_id] = {**existing, "timeRanges": merged}
        else:
            topics[topic_id] = {**proposed, "topicId": topic_id, "timeRanges": merged}

    for proposed in update.get("cards", []):
        if not proposed.get("sourceSegmentIds"):
            continue
        topic_id = topic_aliases.get(proposed["topicId"], proposed["topicId"])
        card_id = proposed["cardId"]
        if card_id in deleted:
            continue
        existing = cards.get(card_id)
        label = _label(proposed, "title")
        if existing and not (
            label == _label(existing, "title")
            or set(existing["sourceSegmentIds"]).intersection(proposed["sourceSegmentIds"])
        ):
            source = proposed["sourceSegmentIds"][0]
            card_id = f"{card_id}:{source}"
            if card_id in deleted:
                continue
            existing = cards.get(card_id)
        if not existing:
            same_title = next(
                (card for card in reversed(cards.values()) if card["topicId"] == topic_id and _label(card, "title") == label),
                None,
            )
            if same_title:
                card_id, existing = same_title["cardId"], same_title
        sources = list(dict.fromkeys([*proposed["sourceSegmentIds"], *(existing or {}).get("sourceSegmentIds", [])]))
        if existing and card_id in locked:
            cards[card_id] = {**existing, "sourceSegmentIds": sources}
            continue
        card_evidence = {**proposed, "cardId": card_id, "topicId": topic_id, "sourceSegmentIds": sources}
        if existing and existing.get("kind") == "decision" and proposed.get("kind") in ("proposal", "question"):
            if label != _label(existing, "title"):
                card_id = f'{card_id}:{proposed["sourceSegmentIds"][0]}'
                card_evidence = {**proposed, "cardId": card_id, "topicId": topic_id}
            else:
                continue
        cards[card_id] = card_evidence
    return {"topics": list(topics.values()), "cards": list(cards.values())}
