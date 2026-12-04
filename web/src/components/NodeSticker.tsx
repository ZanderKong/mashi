import { Check, CircleHelp, ListTodo, Star } from 'lucide-react';
import type { BoardCardKind } from '../types/meeting';

export type StickerCategory = 'decision' | 'todo' | 'question' | 'highlight';

const SEMANTIC_COLORS = {
  decision: ['已确认', 'sage'],
  todo: ['待办', 'slate'],
  question: ['待确认', 'amber'],
  highlight: ['重点', 'brick'],
} as const;

function stickerMeta([label, color]: (typeof SEMANTIC_COLORS)[StickerCategory]) {
  return {
    label,
    nodeBg: `var(--accent-${color}-soft)`,
    nodeBorder: 'var(--border-hairline)',
    strongColor: `var(--accent-${color})`,
    softBg: `var(--accent-${color}-soft)`,
  };
}

export const STICKER_META = {
  decision: stickerMeta(SEMANTIC_COLORS.decision),
  todo: stickerMeta(SEMANTIC_COLORS.todo),
  question: stickerMeta(SEMANTIC_COLORS.question),
  highlight: stickerMeta(SEMANTIC_COLORS.highlight),
};

export function cardKindToStickerCategory(kind: BoardCardKind): StickerCategory | null {
  if (kind === 'decision' || kind === 'todo' || kind === 'highlight') return kind;
  if (kind === 'question' || kind === 'disagreement' || kind === 'ai_followup') return 'question';
  return null;
}

const ICONS = { decision: Check, todo: ListTodo, question: CircleHelp, highlight: Star };

export function NodeSticker({ category, size = 18, resolved = false }: {
  category: StickerCategory;
  size?: number;
  resolved?: boolean;
}) {
  const kind = resolved ? 'decision' : category;
  const Icon = ICONS[kind];
  return <Icon size={Math.max(12, size - 3)} aria-hidden="true" color={STICKER_META[kind].strongColor} strokeWidth={1.7} />;
}
