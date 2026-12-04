import type { BoardCard, BoardCustomLink, Topic, TranscriptSegment } from '../types/meeting';
import type { BoardRegion } from '../types/boardRegion';
import { detailNodeKey, linkEndpoints } from './boardLinks';

export const stickers: Record<string, string> = { confirmed: '已确认', todo: '待办', uncertain: '存疑' };
export type Sticker = string;

function cleanProjectedTitle(title: string): string {
  return title.replace(/^(?:[★●○☐?⇄✦]\s*)?[^·]{1,8}·\s*/, '').trim() || title;
}

export interface MeetingNode {
  id: string;
  parentId: string | null;
  parentLabel?: string;
  order: number;
  text: string;
  sourceSegmentIds: string[];
  visibility: 'private' | 'shared';
  sticker?: Sticker | null;
  kind?: BoardCard['kind'];
  guidance?: string;
  speakerId?: string;
  timestampMs?: number;
  isComment?: boolean;
}

export interface MeetingEdge {
  id: string;
  from: string;
  to: string;
  label: string;
}

export interface BoardChanges {
  nodes: Record<string, MeetingNode | null>;
  edges?: MeetingEdge[];
}

export interface BoardEvidence {
  topics: Topic[];
  cards: BoardCard[];
  boardRegions: BoardRegion[];
  customLinks: BoardCustomLink[];
  segments: TranscriptSegment[];
  boardChanges: BoardChanges;
  boardReviewText?: Record<string, string>;
}

export function meetingBoard(state: BoardEvidence) {
  const nodes: MeetingNode[] = [];
  const aliases = new Map<string, string>();
  const roots = new Map<string, string>();
  const add = (
    id: string,
    parentId: string | null,
    text: string,
    sources: string[] = [],
    visibility: MeetingNode['visibility'] = 'shared',
    kind?: MeetingNode['kind'],
    extra?: Partial<Pick<MeetingNode, 'speakerId' | 'timestampMs' | 'isComment'>>,
  ) => {
    nodes.push({ id, parentId, order: nodes.length, text, sourceSegmentIds: sources, visibility, kind, ...extra });
  };
  for (const topic of state.topics) {
    const id = `topic:${topic.topicId}`;
    roots.set(topic.topicId, id);
    add(id, null, topic.title, [], 'shared', undefined, { timestampMs: topic.timeRanges?.[0]?.startMs });
  }
  const activeCards = state.cards.filter((entry) => entry.status !== 'superseded');
  const activeCardIds = new Set(activeCards.map((c) => c.cardId));
  for (const card of activeCards) {
    const root = roots.get(card.topicId) ?? 'topic:other';
    if (!nodes.some((node) => node.id === root)) add(root, null, '会议内容');
    const id = `card:${card.cardId}`;
    const validParentCard =
      card.parentCardId && card.parentCardId !== card.cardId && activeCardIds.has(card.parentCardId)
        ? `card:${card.parentCardId}`
        : null;
    add(id, validParentCard ?? root, cleanProjectedTitle(card.title), card.sourceSegmentIds, card.visibility, card.kind, {
      speakerId: card.speakerId,
      timestampMs: card.timestampMs,
    });
    card.details?.forEach((detail, index) => {
      const detailId = card.detailIds?.[index] ?? `${id}:detail:${index}`;
      aliases.set(detailNodeKey(card.cardId, card.details!, index), detailId);
      add(detailId, id, detail, card.sourceSegmentIds, card.visibility, undefined, {
        speakerId: card.speakerId,
        timestampMs: card.timestampMs,
      });
    });
  }
  for (const region of state.boardRegions) {
    const id = `region:${region.id}`;
    add(id, null, region.title, [], 'shared', undefined, { timestampMs: region.createdAtMs });
    region.groups.forEach((group, index) => {
      const groupId = `${id}:group:${index}`;
      add(groupId, id, group.title || region.title);
      group.items.forEach((item) => add(`${id}:item:${item.id}`, groupId,
        [item.title, item.detail].filter(Boolean).join('\n'), item.sourceSegmentIds));
    });
  }
  const byId = new Map(nodes.map((node) => [node.id,
    state.boardReviewText?.[node.id] ? { ...node, text: state.boardReviewText[node.id] } : node]));
  for (const [id, node] of Object.entries(state.boardChanges.nodes)) {
    if (node) byId.set(id, node);
    else byId.delete(id);
  }
  const sourceMap = new Map(state.segments.map((segment) => [segment.id, segment]));
  const splitSources = new Map<string, TranscriptSegment[]>();
  for (const segment of state.segments) {
    if (!segment.sourceSegmentId) continue;
    const parts = splitSources.get(segment.sourceSegmentId) ?? [];
    parts.push(segment);
    splitSources.set(segment.sourceSegmentId, parts);
  }
  for (const node of [...byId.values()]) {
    const parent = node.parentId && byId.get(node.parentId);
    if (node.parentId && !parent) byId.set(node.id, { ...node, parentId: null });
    if (node.id.includes(':comment:') || node.id.includes(':detail:') || node.isComment) continue;
    for (const sourceId of node.sourceSegmentIds) {
      for (const source of [sourceMap.get(sourceId), ...(splitSources.get(sourceId) ?? [])]) {
        for (const comment of source?.comments ?? []) {
          const id = `${node.id}:comment:${comment.id}`;
          if (comment.kind === 'correction' || id in state.boardChanges.nodes || byId.has(id)) continue;
          byId.set(id, {
            id,
            parentId: node.id,
            text: comment.text,
            order: Number.MAX_SAFE_INTEGER,
            visibility: 'private',
            sourceSegmentIds: [source!.id],
            isComment: true,
          });
        }
      }
    }
  }
  const legacyEdges = state.customLinks.map((line) => {
    const [from, to] = linkEndpoints(line);
    return { id: line.id, from: aliases.get(from) ?? from, to: aliases.get(to) ?? to, label: line.label ?? '' };
  });
  return {
    nodes: [...byId.values()],
    edges: (state.boardChanges.edges ?? legacyEdges).filter((edge) => byId.has(edge.from) && byId.has(edge.to)),
  };
}

export function descendants(nodes: MeetingNode[], id: string): Set<string> {
  const ids = new Set<string>([id]);
  const children = boardChildren(nodes);
  const pending = [id];
  for (let index = 0; index < pending.length; index++) {
    for (const node of children.get(pending[index]) ?? []) {
      if (ids.has(node.id)) continue;
      ids.add(node.id);
      pending.push(node.id);
    }
  }
  return ids;
}

export function boardChildren(nodes: MeetingNode[]) {
  const children = new Map<string | null, MeetingNode[]>();
  for (const node of nodes) {
    const list = children.get(node.parentId) ?? [];
    list.push(node);
    children.set(node.parentId, list);
  }
  for (const list of children.values()) list.sort((left, right) => left.order - right.order);
  return children;
}

export function nodeSticker(node: MeetingNode, segments: TranscriptSegment[]): Sticker | undefined {
  if (node.sticker !== undefined) return node.sticker ?? undefined;
  const kinds = new Set(segments.filter((segment) => node.sourceSegmentIds.includes(segment.id)
    || node.sourceSegmentIds.includes(segment.sourceSegmentId ?? '')).flatMap((segment) =>
    segment.annotations.map((annotation) => annotation.kind)));
  if (kinds.has('question')) return 'uncertain';
  if (kinds.has('todo')) return 'todo';
  if (kinds.has('highlight')) return 'confirmed';
  if (node.kind === 'decision') return 'confirmed';
  if (node.kind === 'todo') return 'todo';
  if (node.kind === 'question' || node.kind === 'disagreement' || node.kind === 'ai_followup') return 'uncertain';
}

export function visibleBoard(nodes: MeetingNode[], includePrivate: boolean) {
  if (includePrivate) return nodes;
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const shared = nodes.filter((node) => node.visibility === 'shared');
  return shared.map((node) => {
    let parentId = node.parentId;
    const seen = new Set([node.id]);
    while (parentId && byId.get(parentId)?.visibility !== 'shared') {
      if (seen.has(parentId)) return { ...node, parentId: null };
      seen.add(parentId);
      parentId = byId.get(parentId)?.parentId ?? null;
    }
    return { ...node, parentId };
  });
}

export function layoutMeetingBoard(nodes: MeetingNode[], collapsed: Set<string>, font: number) {
  const children = boardChildren(nodes);
  const positions = new Map<string, { x: number; y: number; width: number; height: number; lines: string[] }>();
  const width = 232;
  const step = 296;
  const lineHeight = font * 1.4;
  const visited = new Set<string>();
  let cursor = 28;
  let maxX = width + 56;
  function visit(node: MeetingNode, depth: number) {
    if (visited.has(node.id)) return;
    visited.add(node.id);
    const x = 28 + step * depth;
    const lineLength = Math.max(9, Math.floor((width - 34) / font));
    const lines = node.text.split('\n').flatMap((line) => {
      const characters = Array.from(line);
      const result = [];
      for (let index = 0; index < characters.length; index += lineLength) {
        result.push(characters.slice(index, index + lineLength).join(''));
      }
      return result.length ? result : [''];
    });
    const height = Math.ceil(Math.max(58, lines.length * lineHeight + 34));
    positions.set(node.id, { x, y: cursor, width, height, lines });
    maxX = Math.max(maxX, x + width + 70);
    const start = cursor;
    if (!collapsed.has(node.id)) {
      for (const child of children.get(node.id) ?? []) visit(child, depth + 1);
    }
    cursor = Math.max(cursor, start + height + 32);
  }
  for (const root of children.get(null) ?? []) {
    visit(root, 0);
    cursor += 34;
  }
  return { positions, width: maxX, height: Math.max(130, cursor), lineHeight };
}
