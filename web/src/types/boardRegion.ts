export const BOARD_REGION_LABELS = {
  focus: '聚焦议题',
  items: '会议事项',
  timeline: '时间线',
  responsibilities: '职责分工',
} as const;

export type BoardRegionKind = keyof typeof BOARD_REGION_LABELS;
export type BoardRegionPreset = Exclude<BoardRegionKind, 'focus'>;

export interface BoardRegionItem {
  id: string;
  title: string;
  detail?: string;
  label?: string;
  cardId?: string;
  sourceSegmentIds: string[];
}

export interface BoardRegionDraft {
  title: string;
  groups: { title: string; items: BoardRegionItem[] }[];
}

export interface BoardRegion extends BoardRegionDraft {
  id: string;
  kind: BoardRegionKind;
  createdAtMs: number;
  focus?: string;
}

export interface BoardRegionSuggestion {
  kind: BoardRegionKind;
  focus: string;
}

export interface BoardRegionRequest extends BoardRegionSuggestion {
  id: string;
  checkedThroughMs?: number;
  checkedSegmentIds?: ReadonlySet<string>;
}

export interface BoardRegionContext {
  focus: string;
  segments: { id: string; startMs: number; speaker: string; text: string }[];
  cards: { id: string; topic: string; text: string; sourceSegmentIds: string[] }[];
  docs: { title: string; excerpt: string }[];
  freshSegmentIds?: string[];
}
