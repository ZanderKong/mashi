import {
  AlertTriangle,
  Bookmark,
  CheckCircle2,
  CircleHelp,
  Flag,
  Flame,
  Lightbulb,
  ListChecks,
  Pin,
  Sparkles,
  Star,
  Tag,
  type LucideIcon,
} from 'lucide-react';
import type { BoardStickerDef, BoardStickerIconKey } from '../types/meeting';

export const STICKER_ICON_MAP: Record<BoardStickerIconKey, { label: string; icon: LucideIcon }> = {
  check: { label: '确认', icon: CheckCircle2 },
  help: { label: '疑问', icon: CircleHelp },
  list: { label: '待办', icon: ListChecks },
  star: { label: '星标', icon: Star },
  flag: { label: '标记', icon: Flag },
  alert: { label: '风险', icon: AlertTriangle },
  bookmark: { label: '书签', icon: Bookmark },
  flame: { label: '重点', icon: Flame },
  lightbulb: { label: '灵感', icon: Lightbulb },
  pin: { label: '置顶', icon: Pin },
  sparkles: { label: '亮点', icon: Sparkles },
  tag: { label: '标签', icon: Tag },
};

export const STICKER_ICON_KEYS: BoardStickerIconKey[] = [
  'check',
  'help',
  'list',
  'star',
  'flag',
  'alert',
  'bookmark',
  'flame',
  'lightbulb',
  'pin',
  'sparkles',
  'tag',
];

export const STICKER_COLOR_SWATCHES: string[] = [
  '#059669',
  '#d97706',
  '#2563eb',
  '#e11d48',
  '#7c3aed',
  '#0d9488',
  '#ea580c',
  '#475569',
];

export const DEFAULT_BOARD_STICKERS: BoardStickerDef[] = [
  { id: 'confirmed', label: '已确认', icon: 'check', color: '#059669' },
  { id: 'uncertain', label: '存疑', icon: 'help', color: '#d97706' },
  { id: 'todo', label: '待办', icon: 'list', color: '#2563eb' },
];

export function resolveBoardStickers(custom?: BoardStickerDef[]): BoardStickerDef[] {
  if (!Array.isArray(custom) || custom.length === 0) return DEFAULT_BOARD_STICKERS;
  const cleaned = custom.filter(
    (s): s is BoardStickerDef =>
      Boolean(s && typeof s.id === 'string' && s.id.trim() && typeof s.label === 'string')
  );
  return cleaned.length > 0 ? cleaned : DEFAULT_BOARD_STICKERS;
}

export function getStickerIcon(key: BoardStickerIconKey): LucideIcon {
  return STICKER_ICON_MAP[key]?.icon ?? Tag;
}
