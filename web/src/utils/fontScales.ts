import { BoardFontScale } from '../types/meeting';

export const FONT_SIZE_LIMITS = { ui: [11, 20], transcript: [12, 24], board: [11, 23] } as const;

export function boundedFontSize(value: unknown, target: keyof typeof FONT_SIZE_LIMITS, fallback: number) {
  const [min, max] = FONT_SIZE_LIMITS[target];
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : Math.round(fallback);
}

export function transcriptSizes(size: number) {
  return { text: size, translation: size * 0.9, meta: size * 0.8 };
}

export function boardSizes(size: number) {
  return { topic: size + 1, card: size, detail: size * 0.9 };
}

export const FONT_SCALE_OPTIONS: { value: BoardFontScale; label: string }[] = [
  { value: 'compact', label: '紧凑' },
  { value: 'standard', label: '标准' },
  { value: 'comfortable', label: '舒适' },
  { value: 'large', label: '大字' },
];

/** 1. 界面字体比例（按钮、弹窗、菜单） */
export const UI_FONT_SCALE: Record<BoardFontScale, { base: number; sm: number; xs: number; zoomRatio: number }> = {
  compact: { base: 12.5, sm: 11.5, xs: 10.5, zoomRatio: 0.94 },
  standard: { base: 13.5, sm: 12, xs: 11, zoomRatio: 1.0 },
  comfortable: { base: 14.5, sm: 13, xs: 12, zoomRatio: 1.06 },
  large: { base: 16, sm: 14, xs: 12.5, zoomRatio: 1.12 },
};

/** 2. 转录文稿字体（左栏逐字稿与底部字幕框） */
export const TRANSCRIPT_FONT_SCALE: Record<BoardFontScale, { text: number; translation: number; meta: number }> = {
  compact: { text: 13.5, translation: 12, meta: 11 },
  standard: { text: 15, translation: 13.5, meta: 12 },
  comfortable: { text: 16.5, translation: 14.5, meta: 12.5 },
  large: { text: 18.5, translation: 16, meta: 13.5 },
};

/** 3. 白板脑图字体（主题、卡片、子节点） */
export const BOARD_FONT_SCALE: Record<BoardFontScale, { topic: number; card: number; detail: number }> = {
  compact: { topic: 14, card: 13, detail: 12 },
  standard: { topic: 15.5, card: 14.5, detail: 13 },
  comfortable: { topic: 16.5, card: 15.5, detail: 14 },
  large: { topic: 18, card: 17, detail: 15 },
};

/** 4. 白板文稿字体（幕布式全文大纲视图） */
export const OUTLINE_DOC_FONT_SCALE: Record<BoardFontScale, { topic: number; card: number; detail: number }> = {
  compact: { topic: 15, card: 13.5, detail: 12.5 },
  standard: { topic: 16.5, card: 14.5, detail: 13.5 },
  comfortable: { topic: 18, card: 16, detail: 14.5 },
  large: { topic: 20, card: 17.5, detail: 15.5 },
};
