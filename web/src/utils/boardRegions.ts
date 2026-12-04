import {
  BOARD_REGION_LABELS, BoardRegion, BoardRegionContext, BoardRegionDraft, BoardRegionItem, BoardRegionPreset,
} from '../types/boardRegion';
import { BoardCard, ReferenceDoc, Speaker, Topic, TranscriptSegment } from '../types/meeting';
import { projectBoardCards } from './meetingProjection';

export const MAX_REGION_FOCUS_LENGTH = 120;
export const MAX_REGION_GROUPS = 4;
export const MAX_REGION_ITEMS = 10;

type BoardEvidence = Pick<BoardRegionContext, 'segments' | 'cards' | 'docs'>;

type MeetingEvidence = {
  segments: TranscriptSegment[];
  cards: BoardCard[];
  topics: Topic[];
  speakers: Record<string, Speaker>;
  docs: ReferenceDoc[];
};

const MAX_CONTEXT_CHARS = 4800;
const MAX_CONTEXT_SEGMENTS = 14;
const GENERIC_FOCUS_WORDS = /(?:请帮我|帮我|关注|整理|总结|归纳|梳理|制作|建立|生成|关于|相关|讨论|的内容|脑图|白板|议题|一下|\b(?:please|summarize|organize|track|about)\b)/gi;

function focusTerms(focus: string) {
  const compact = (value: string) => value.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
  const clean = focus.replace(GENERIC_FOCUS_WORDS, ' ').trim() || focus;
  const phrases = clean.match(/[\p{Script=Han}]+|[a-z0-9]+/giu) ?? [];
  const parts = Array.from(new Set(phrases.flatMap((phrase) =>
    /^\p{Script=Han}{3,}$/u.test(phrase)
      ? [phrase, ...Array.from({ length: phrase.length - 1 }, (_, index) => phrase.slice(index, index + 2))]
      : phrase.length >= 2 ? [phrase] : []
  )));
  const exact = compact(clean);
  const score = (text: string) => {
    const haystack = compact(text);
    const full = exact.length >= 2 && haystack.includes(exact) ? 8 : 0;
    return full + parts.reduce((score, word) => score + Number(haystack.includes(word.toLowerCase())), 0);
  };
  return Object.assign(score, { parts });
}

function usefulExcerpt(text: string, score: (text: string) => number) {
  const clean = text.trim();
  if (clean.length <= 240) return clean;
  let best = clean.slice(0, 240);
  let bestScore = score(best);
  for (let i = 160; i < clean.length; i += 160) {
    const candidate = clean.slice(i, i + 240);
    const candidateScore = score(candidate);
    if (candidateScore > bestScore) {
      best = candidate;
      bestScore = candidateScore;
    }
  }
  return best;
}

function evidenceSize(value: BoardEvidence): number {
  return JSON.stringify(value).length;
}

function documentExcerpt(text: string, score: ReturnType<typeof focusTerms>) {
  if (text.length <= 240) return text;
  const lower = text.toLowerCase();
  let best = text.slice(0, 240);
  let bestScore = score(best);
  for (const term of score.parts.slice(0, 12)) {
    const hit = lower.indexOf(term.toLowerCase());
    if (hit === -1) continue;
    const start = Math.max(0, hit - 80);
    const candidate = text.slice(start, start + 240);
    const value = score(candidate);
    if (value > bestScore) {
      best = candidate;
      bestScore = value;
    }
  }
  return best;
}

export function selectBoardRegionContext(focus: string, meeting: MeetingEvidence, freshIds?: ReadonlySet<string>): BoardRegionContext {
  const score = focusTerms(focus);
  const finalized = meeting.segments.filter((segment) => segment.status !== 'partial' && segment.text.trim());
  const segmentIndex = new Map(finalized.map((segment, index) => [segment.id, index]));
  const topicTitles = new Map(meeting.topics.map((topic) => [topic.topicId, topic.title]));
  const selectedCards = meeting.cards
    .filter((card) => card.status !== 'superseded')
    .map((card) => {
      const topic = topicTitles.get(card.topicId) ?? '';
      const text = [card.title, card.body, card.assignee, card.dueDate, ...(card.details ?? [])].filter(Boolean).join(' · ');
      return { card, topic, text, score: score(topic + ' ' + text) };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || b.card.timestampMs - a.card.timestampMs)
    .slice(0, 5);

  const byRelevance = finalized
    .map((segment, index) => ({ index, score: score(segment.text), fresh: !freshIds || freshIds.has(segment.id) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => Number(b.fresh) - Number(a.fresh) || b.score - a.score || b.index - a.index);

  const documents = meeting.docs.filter((doc) => doc.status === 'ready').map((doc) => {
    const excerpt = documentExcerpt(doc.fullText || doc.excerpt, score);
    return { title: doc.title.slice(0, 100), excerpt, score: score(doc.title + ' ' + excerpt) };
  }).filter((doc) => doc.score > 0).sort((a, b) => b.score - a.score).slice(0, 2);

  const result: BoardEvidence = {
    segments: [],
    cards: selectedCards.map(({ card, topic, text }) => ({
      id: card.cardId,
      topic: topic.slice(0, 60),
      text: text.slice(0, 160),
      sourceSegmentIds: card.sourceSegmentIds.filter((id) => segmentIndex.has(id)).slice(0, 3),
    })),
    docs: documents.map(({ title, excerpt }) => ({ title, excerpt })),
  };
  const included = new Set<number>();
  const add = (index: number) => {
    if (included.has(index) || result.segments.length >= MAX_CONTEXT_SEGMENTS) return;
    const segment = finalized[index];
    if (!segment) return;
    result.segments.push({
      id: segment.id,
      startMs: segment.startMs,
      speaker: (meeting.speakers[segment.speakerId]?.displayName ?? '').slice(0, 80),
      text: usefulExcerpt(segment.text, score),
    });
    if (evidenceSize(result) > MAX_CONTEXT_CHARS) {
      result.segments.pop();
      return;
    }
    included.add(index);
  };

  // A small number of fresh passages lets the model recognize synonyms in a follow-up.
  if (freshIds) {
    finalized.map((segment, index) => ({ segment, index }))
      .filter(({ segment }) => freshIds.has(segment.id)).slice(-6).forEach(({ index }) => add(index));
  }
  // 先保住直接命中及其应答，再补已知来源和会中早些时候的相关发言。
  const direct = byRelevance.slice(0, 4);
  direct.forEach(({ index }) => add(index));
  direct.slice(0, 2).forEach(({ index }) => {
    add(index + 1);
    add(index - 1);
  });
  const earlier = byRelevance.find(({ fresh }) => !fresh);
  if (earlier) add(earlier.index);
  for (const card of result.cards) {
    const index = segmentIndex.get(card.sourceSegmentIds[0]);
    if (index !== undefined) add(index);
  }
  if (finalized.length > 0) {
    add(finalized.length - 2);
    add(finalized.length - 1);
  }
  result.segments.sort((a, b) => a.startMs - b.startMs);
  const validIds = new Set(result.segments.map((segment) => segment.id));
  for (const card of result.cards) {
    card.sourceSegmentIds = card.sourceSegmentIds.filter((id) => validIds.has(id));
  }
  return { focus, ...result, freshSegmentIds: freshIds
    ? result.segments.filter(({ id }) => freshIds.has(id)).map(({ id }) => id)
    : undefined };
}

function cardItem(card: BoardCard, sources: string[], label?: string): BoardRegionItem {
  const original = card.title.trim();
  const title = original.replace(/^(?:已决定|已确认|待办|候选待办|待确认|待确认疑问|AI 建议追问)\s*·\s*/, '') || original;
  return { id: card.cardId, title, cardId: card.cardId, sourceSegmentIds: sources, label };
}

function dateOrder(date: string): { group: string; order: number } | null {
  const text = date.trim();
  const full = text.match(/^(\d{4})[-年](\d{1,2})[-月](\d{1,2})日?$/);
  const calendar = full ?? text.match(/^(\d{1,2})月(\d{1,2})日$/);
  if (calendar) {
    const year = full ? Number(calendar[1]) : 2000;
    const month = Number(calendar[full ? 2 : 1]);
    const day = Number(calendar[full ? 3 : 2]);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCMonth() + 1 !== month || date.getUTCDate() !== day) return null;
    return { group: full ? '明确日期' : '月日', order: date.getTime() };
  }
  const week = text.match(/^(本|下下|下|这)?(?:周|星期)([一二三四五六日天])$/);
  if (week) {
    const offset = week[1] === '下下' ? 14 : week[1] === '下' ? 7 : 0;
    return { group: '按周安排', order: offset + '一二三四五六日天'.indexOf(week[2].replace('天', '日')) };
  }
  return null;
}

function fieldFromCard(card: BoardCard, field: 'assignee' | 'dueDate', sourceText: string): string {
  const structured = card[field]?.trim();
  if (structured) return structured;
  const format = field === 'assignee' ? /^(?:负责人|责任人|经办人|推进人)[：:]\s*(.+)$/ : /^(?:截止日期|截止时间|期限|交付日期)[：:]\s*(.+)$/;
  const legacy = card.details?.map((line) => line.trim().match(format)?.[1]).find(Boolean)?.trim();
  return legacy && sourceText.toLowerCase().includes(legacy.toLowerCase()) ? legacy : '';
}

export function reconcileMeetingItems(regions: BoardRegion[], cards: BoardCard[]): BoardRegion[] {
  if (!regions.some((region) => region.kind === 'items')) return regions;
  const byId = new Map(cards.map((card) => [card.cardId, card]));
  return regions.map((region) => {
    if (region.kind !== 'items') return region;
    const groups = new Map(['待完成', '待确认', '已确认', '已完成', '讨论中', '历史快照'].map(
      (title) => [title, [] as BoardRegionItem[]]
    ));
    for (const item of region.groups.flatMap((group) => group.items)) {
      const card = item.cardId ? byId.get(item.cardId) : undefined;
      if (!card || card.status === 'superseded') {
        groups.get('历史快照')?.push(item);
        continue;
      }
      const group = card.status === 'resolved' && card.kind === 'todo' ? '已完成'
        : card.kind === 'todo' ? '待完成'
        : card.kind === 'decision' ? '已确认'
        : ['question', 'disagreement', 'ai_followup'].includes(card.kind) ? '待确认'
        : '讨论中';
      groups.get(group)?.push(cardItem(card, card.sourceSegmentIds.length ? card.sourceSegmentIds : item.sourceSegmentIds));
    }
    return {
      ...region,
      groups: Array.from(groups, ([title, items]) => ({ title, items })).filter((group) => group.items.length),
    };
  });
}

export function buildPresetRegion(kind: BoardRegionPreset, meeting: Pick<MeetingEvidence, 'cards' | 'segments'>, complete = false): BoardRegionDraft | null {
  const eligible = new Map(meeting.segments.filter((seg) => seg.status !== 'partial').map((seg) => [seg.id, seg]));
  const sources = (card: BoardCard) => Array.from(new Set(card.sourceSegmentIds.filter((id) => eligible.has(id)))).slice(0, 6);
  const field = (card: BoardCard, key: 'assignee' | 'dueDate') =>
    fieldFromCard(card, key, sources(card).map((id) => eligible.get(id)?.text).join('\n'));
  const available = meeting.cards.filter((card) =>
    card.title.trim() && card.status !== 'superseded' && sources(card).length > 0
  );
  const grouped = projectBoardCards(available, { includePrivate: true });
  let groups: BoardRegionDraft['groups'];
  if (kind === 'items') {
    const todos = grouped.todos.filter((card) => card.status !== 'resolved');
    const questions = grouped.openItems.filter((card) => card.status !== 'resolved');
    groups = [
      { title: '待完成', items: (complete ? todos : todos.slice(-4)).map((card) => cardItem(card, sources(card))) },
      { title: '待确认', items: (complete ? questions : questions.slice(-3)).map((card) => cardItem(card, sources(card))) },
      { title: '已确认', items: (complete ? grouped.decisions : grouped.decisions.slice(-3)).map((card) => cardItem(card, sources(card))) },
    ];
    if (complete) groups.push({ title: '已完成', items: grouped.todos.filter((card) => card.status === 'resolved')
      .map((card) => cardItem(card, sources(card))) });
  } else if (kind === 'responsibilities') {
    const byOwner = new Map<string, BoardRegionItem[]>();
    for (const card of grouped.todos) {
      const owner = field(card, 'assignee');
      if (!owner || /^(待.+|未.+|未知|不详|大家|所有人)$/.test(owner)) continue;
      const items = byOwner.get(owner) ?? [];
      items.push(cardItem(card, sources(card)));
      byOwner.set(owner, items);
    }
    groups = Array.from(byOwner, ([title, items]) => ({ title, items }));
  } else {
    const byDate = new Map<string, { order: number; item: BoardRegionItem }[]>();
    for (const card of [...grouped.todos, ...grouped.decisions]) {
      const date = field(card, 'dueDate');
      const sortable = dateOrder(date);
      if (!sortable) continue;
      const items = byDate.get(sortable.group) ?? [];
      items.push({ order: sortable.order, item: cardItem(card, sources(card), date) });
      byDate.set(sortable.group, items);
    }
    groups = Array.from(byDate, ([title, items]) => ({
      title,
      items: items.sort((a, b) => a.order - b.order).map(({ item }) => item),
    }));
  }
  const nonempty = groups.filter((group) => group.items.length);
  if (complete) return nonempty.length ? { title: BOARD_REGION_LABELS[kind], groups: nonempty } : null;
  const limited = nonempty.slice(0, MAX_REGION_GROUPS);
  let remaining = MAX_REGION_ITEMS;
  const clipped = limited.map((group) => {
    const items = group.items.slice(0, remaining);
    remaining -= items.length;
    return { ...group, items };
  }).filter((group) => group.items.length);
  return clipped.length ? { title: BOARD_REGION_LABELS[kind], groups: clipped } : null;
}

export function buildLocalFocusRegion(context: BoardRegionContext): BoardRegionDraft | null {
  const score = focusTerms(context.focus);
  const cards = context.cards.filter((card) => card.sourceSegmentIds.length > 0 && score(card.topic + ' ' + card.text) > 1);
  const used = new Set(cards.flatMap((card) => card.sourceSegmentIds));
  const passages = context.segments.filter((segment) => !used.has(segment.id) && score(segment.text) > 1).slice(-5);
  if (!cards.length && passages.length === 0) return null;
  const groups: BoardRegionDraft['groups'] = [];
  if (cards.length) {
    groups.push({ title: '相关事项', items: cards.map((card) => ({
      id: card.id, cardId: card.id, title: card.text, sourceSegmentIds: card.sourceSegmentIds,
    })) });
  }
  if (passages.length) {
    groups.push({ title: '相关原话', items: passages.map((segment) => ({
      id: segment.id, title: segment.text, sourceSegmentIds: [segment.id],
    })) });
  }
  return { title: context.focus, groups };
}

export function restoreBoardRegions(value: unknown): BoardRegion[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  return value.flatMap((region) => {
    if (!region || typeof region.id !== 'string' || seen.has(region.id) || typeof region.title !== 'string' ||
      !Object.prototype.hasOwnProperty.call(BOARD_REGION_LABELS, region.kind) ||
      typeof region.createdAtMs !== 'number' || !Array.isArray(region.groups)) return [];
    const groups = region.groups.flatMap((group: unknown) => {
      if (!group || typeof group !== 'object' || !('title' in group) || typeof group.title !== 'string' ||
        !('items' in group) || !Array.isArray(group.items)) return [];
      const items: BoardRegionItem[] = group.items.flatMap((item) => {
        if (!item || typeof item.id !== 'string' || typeof item.title !== 'string' || !Array.isArray(item.sourceSegmentIds)) return [];
        const sourceSegmentIds = Array.from(new Set<string>(item.sourceSegmentIds.filter((id: unknown): id is string => typeof id === 'string')));
        if (!sourceSegmentIds.length) return [];
        return [{
          id: item.id,
          title: item.title,
          detail: typeof item.detail === 'string' ? item.detail : undefined,
          label: typeof item.label === 'string' ? item.label : undefined,
          cardId: typeof item.cardId === 'string' ? item.cardId : undefined,
          sourceSegmentIds,
        }];
      });
      return items.length ? [{ title: group.title, items }] : [];
    });
    if (!groups.length) return [];
    seen.add(region.id);
    return [{
      id: region.id,
      title: region.title,
      kind: region.kind,
      createdAtMs: region.createdAtMs,
      focus: typeof region.focus === 'string' ? region.focus : undefined,
      groups,
    }];
  });
}

const plainKey = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');

export function sameRegionSuggestion(
  a: { kind: string; focus?: string },
  b: { kind: string; focus?: string },
): boolean {
  return a.kind === b.kind && (a.kind !== 'focus' || plainKey(a.focus ?? '') === plainKey(b.focus ?? ''));
}

export function mergeRegionGroups(
  previous: BoardRegionDraft['groups'],
  draft: BoardRegionDraft['groups'],
  freshSources?: ReadonlySet<string>,
): BoardRegionDraft['groups'] {
  const groups = previous.map((group) => ({ ...group, items: [...group.items] }));
  for (const inputGroup of draft) {
    let target = groups.find((group) => plainKey(group.title) === plainKey(inputGroup.title));
    for (const item of inputGroup.items) {
      if (freshSources && !item.sourceSegmentIds.some((source) => freshSources.has(source))) continue;
      const duplicate = groups.flatMap((group) => group.items).find((existing) =>
        (item.cardId && existing.cardId === item.cardId) ||
        (plainKey(item.title) === plainKey(existing.title) &&
          ((item.label ?? '') === (existing.label ?? '') ||
            item.sourceSegmentIds.some((id) => existing.sourceSegmentIds.includes(id))))
      );
      if (duplicate) {
        const group = groups.find((group) => group.items.includes(duplicate))!;
        const index = group.items.indexOf(duplicate);
        group.items[index] = {
          ...duplicate, ...item, id: duplicate.id,
          cardId: item.cardId ?? duplicate.cardId,
          sourceSegmentIds: [...new Set([...duplicate.sourceSegmentIds, ...item.sourceSegmentIds])],
        };
      } else {
        if (!target) {
          target = { title: inputGroup.title, items: [] };
          groups.push(target);
        }
        target.items.push({ ...item, id: `${item.id}:${item.sourceSegmentIds[0]}` });
      }
    }
  }
  return groups;
}
