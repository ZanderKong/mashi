import type { BoardCard, TranscriptComment, TranscriptCommentAction, TranscriptSegment } from '../types/meeting';

export function retainTranscriptEdits(previous: TranscriptSegment, incoming: TranscriptSegment) {
  const keepLocal = (previous.textRevision ?? 0) >= (incoming.textRevision ?? 0);
  return {
    text: keepLocal && previous.textRevision ? previous.text : incoming.text,
    textRevision: keepLocal ? previous.textRevision : incoming.textRevision,
    rawText: previous.rawText ?? incoming.rawText,
    comments: previous.comments ?? incoming.comments,
    translation: keepLocal && (previous.textRevision ?? 0) > (incoming.textRevision ?? 0)
      ? previous.translation
      : incoming.translation ?? (keepLocal ? previous.translation : undefined),
  };
}

export function applyCommentToSegment(segment: TranscriptSegment, comment: TranscriptComment, action: TranscriptCommentAction) {
  const original = action.original?.trim() ?? '';
  const replacement = action.replacement?.trim() ?? '';
  const offset = comment.quote.indexOf(original);
  const start = comment.startOffset + offset;
  const end = start + original.length;
  const replace = comment.sourceLang === 'original' && original.length > 0 && replacement.length > 0 &&
    original !== replacement && comment.text.includes(replacement) && offset >= 0 &&
    comment.quote.indexOf(original, offset + 1) === -1 &&
    segment.text.slice(comment.startOffset, comment.endOffset) === comment.quote;
  const hotword = action.hotword?.trim() ?? '';
  const acceptedHotword = hotword.length >= 2 && hotword.length <= 40 && comment.text.includes(hotword) ? hotword : '';
  const comments = segment.comments?.map((item) => item.id === comment.id
    ? { ...item, status: replace || acceptedHotword ? 'applied' as const : 'review' as const }
    : item);
  if (!replace) return { segment: { ...segment, comments }, hotword: acceptedHotword };

  const text = segment.text.slice(0, start) + replacement + segment.text.slice(end);
  const delta = replacement.length - original.length;
  function shiftRange<T extends { startOffset: number; endOffset: number; quote: string; sourceLang: string }>(item: T): T {
    if (item.sourceLang !== 'original' || item.endOffset <= start) return item;
    if (item.startOffset >= end) {
      return { ...item, startOffset: item.startOffset + delta, endOffset: item.endOffset + delta };
    }
    const nextStart = Math.min(item.startOffset, start);
    const nextEnd = item.endOffset > end ? item.endOffset + delta : start + replacement.length;
    return { ...item, startOffset: nextStart, endOffset: nextEnd, quote: text.slice(nextStart, nextEnd) };
  }
  return {
    segment: {
      ...segment, text, translation: undefined, rawText: segment.rawText ?? segment.text, textRevision: (segment.textRevision ?? 0) + 1,
      annotations: segment.annotations.map(shiftRange),
      comments: comments?.map((item) => item.id === comment.id || (item.startOffset < end && item.endOffset > start)
        ? item : shiftRange(item)),
    },
    hotword: acceptedHotword,
    edit: { segmentId: segment.id, before: segment.text, after: text, original, replacement },
  };
}

export function updateCardFromCorrection(card: BoardCard, original: string, replacement: string): BoardCard {
  const title = card.title.replaceAll(original, replacement);
  const body = card.body.replaceAll(original, replacement);
  const details = card.details?.map((detail) => detail.replaceAll(original, replacement));
  const assignee = card.assignee?.replaceAll(original, replacement);
  const dueDate = card.dueDate?.replaceAll(original, replacement);
  const detailsChanged = details?.some((detail, index) => detail !== card.details?.[index]) ?? false;
  if (title === card.title && body === card.body && !detailsChanged && assignee === card.assignee && dueDate === card.dueDate) return card;
  return { ...card, title, body, details, assignee, dueDate, version: card.version + 1, userLocked: true, detailsLocked: card.detailsLocked || detailsChanged };
}

