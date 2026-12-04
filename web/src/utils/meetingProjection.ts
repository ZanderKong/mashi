import { BoardCard } from '../types/meeting';

export interface ProjectedCardGroups {
  decisions: BoardCard[];
  todos: BoardCard[];
  openItems: BoardCard[];
  proposals: BoardCard[];
  highlights: BoardCard[];
}

/**
 * 统一的会议条目投影规则：
 * - 供右侧「重点文稿」与「散会共享纪要导出」共享，确保界面所见与最终导出 100% 一致
 * - 自动排除已被新决议替代（status === 'superseded'）的历史过时卡片
 * - 将 ai_followup 与 question / disagreement 统一归入「待确认与分歧」
 */
export function projectBoardCards(
  cards: BoardCard[],
  options: { includePrivate: boolean }
): ProjectedCardGroups {
  const visible = cards.filter((c) => {
    if (c.status === 'superseded') return false;
    if (c.visibility === 'private' && !options.includePrivate) return false;
    return true;
  });

  return {
    decisions: visible.filter((c) => c.kind === 'decision'),
    todos: visible.filter((c) => c.kind === 'todo'),
    openItems: visible.filter(
      (c) => c.kind === 'question' || c.kind === 'disagreement' || c.kind === 'ai_followup'
    ),
    proposals: visible.filter((c) => c.kind === 'proposal' || c.kind === 'opinion'),
    highlights: visible.filter((c) => c.kind === 'highlight'),
  };
}
