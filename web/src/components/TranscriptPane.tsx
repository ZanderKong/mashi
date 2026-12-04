import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  Check,
  CheckCircle2,
  CheckSquare,
  CircleHelp,
  ListChecks,
  Maximize2,
  MessageSquare,
  Minimize2,
  Send,
  Sparkles,
  Square,
  Trash2,
  UserCheck,
  UserPlus,
  Users,
  Wand2,
  X,
} from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { useMeetingStore } from '../store/useMeetingStore';
import { askSelectionViaBackend } from '../services/backendClient';
import { SpeakerAvatar } from './SpeakerAvatar';
import { formatMs, shouldTranslateSegment } from '../utils/format';
import { QAReply, TermEntry, TranscriptComment, TranscriptSegment } from '../types/meeting';
import { transcriptSizes } from '../utils/fontScales';

interface ActiveSelection {
  segmentId: string;
  sourceLang: 'original' | 'translation';
  quote: string;
  startOffset: number;
  endOffset: number;
  top: number;
  left: number;
}

type HighlightPopover =
  | { kind: 'term'; term: TermEntry; top: number; left: number }
  | {
      kind: 'qa';
      segmentId: string;
      sourceLang: 'original' | 'translation';
      quote: string;
      startOffset: number;
      endOffset: number;
      top: number;
      left: number;
    }
  | {
      kind: 'comment';
      segmentId: string;
      commentIds: string[];
      quote: string;
      unanchored?: boolean;
      top: number;
      left: number;
    }
  | {
      kind: 'correction';
      segmentId: string;
      commentId: string;
      top: number;
      left: number;
    }
  | {
      kind: 'sticker';
      segmentId: string;
      top: number;
      left: number;
    };

interface TranscriptPaneProps {
  onMinimize?: () => void;
  onExpand?: () => void;
  compact?: boolean;
}

const STICKER_OPTIONS = [
  { kind: 'highlight' as const, label: '已确认', icon: CheckCircle2, color: 'var(--accent-sage)' },
  { kind: 'todo' as const, label: '待办', icon: ListChecks, color: 'var(--accent-slate)' },
  { kind: 'question' as const, label: '存疑', icon: CircleHelp, color: 'var(--accent-amber)' },
];

type SpanTier =
  | { priority: 5; type: 'correction-ready'; comment: TranscriptComment; displayText: string }
  | { priority: 4; type: 'correction-pending'; comment: TranscriptComment }
  | { priority: 3; type: 'sticker'; stickerKind: 'highlight' | 'todo' | 'question' }
  | { priority: 2; type: 'comment'; commentIds: string[]; quote: string }
  | { priority: 1; type: 'qa'; quote: string; startOffset: number; endOffset: number }
  | { priority: 0; type: 'term'; term: TermEntry };

function locateSpan(content: string, quote: string, startOffset?: number, endOffset?: number): [number, number] | null {
  if (!quote) return null;
  if (
    startOffset !== undefined &&
    endOffset !== undefined &&
    startOffset >= 0 &&
    endOffset <= content.length &&
    content.slice(startOffset, endOffset) === quote
  ) {
    return [startOffset, endOffset];
  }
  const idx = content.indexOf(quote);
  if (idx >= 0) return [idx, idx + quote.length];
  return null;
}

export const TranscriptPane: React.FC<TranscriptPaneProps> = ({
  onMinimize,
  onExpand,
  compact = false,
}) => {
  const {
    segments,
    speakers,
    glossary,
    pinnedMoments,
    qaReplies,
    activeSpeakerIds,
    highlightedSegmentId,
    relatedSegmentIds,
    locateRequestNonce,
    autoScrollPaused,
    privacy,
    setAutoScrollPaused,
    setTranscriptSticker,
    editTranscript,
    addTranscriptComment,
    deleteTranscriptComment,
    resolveCorrection,
    recordQAReply,
    askSelectionQuestion,
    renameSpeaker,
    mergeSpeaker,
    reassignSegmentSpeaker,
    reassignSpeakerBatch,
    createSpeakerAndReassign,
    clearRelatedSegments,
  } = useMeetingStore(
    useShallow((s) => ({
      segments: s.segments,
      speakers: s.speakers,
      glossary: s.glossary,
      pinnedMoments: s.pinnedMoments,
      qaReplies: s.qaReplies,
      activeSpeakerIds: s.activeSpeakerIds,
      highlightedSegmentId: s.highlightedSegmentId,
      relatedSegmentIds: s.relatedSegmentIds,
      locateRequestNonce: s.locateRequestNonce,
      autoScrollPaused: s.autoScrollPaused,
      privacy: s.privacy,
      setAutoScrollPaused: s.setAutoScrollPaused,
      setTranscriptSticker: s.setTranscriptSticker,
      editTranscript: s.editTranscript,
      addTranscriptComment: s.addTranscriptComment,
      deleteTranscriptComment: s.deleteTranscriptComment,
      resolveCorrection: s.resolveCorrection,
      recordQAReply: s.recordQAReply,
      askSelectionQuestion: s.askSelectionQuestion,
      renameSpeaker: s.renameSpeaker,
      mergeSpeaker: s.mergeSpeaker,
      reassignSegmentSpeaker: s.reassignSegmentSpeaker,
      reassignSpeakerBatch: s.reassignSpeakerBatch,
      createSpeakerAndReassign: s.createSpeakerAndReassign,
      clearRelatedSegments: s.clearRelatedSegments,
    }))
  );

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const paneRef = useRef<HTMLElement | null>(null);
  const segRefs = useRef<Record<string, HTMLElement | null>>({});
  const scrollHideTimerRef = useRef<number | null>(null);
  const pointerDownPos = useRef<{ x: number; y: number } | null>(null);
  const justSelectedAtRef = useRef<number>(0);

  const [isScrolling, setIsScrolling] = useState(false);
  const [selection, setSelection] = useState<ActiveSelection | null>(null);
  const [promptInput, setPromptInput] = useState('');
  const [popover, setPopover] = useState<HighlightPopover | null>(null);
  const [followupText, setFollowupText] = useState('');
  const [askingLoading, setAskingLoading] = useState(false);
  const [editingSeg, setEditingSeg] = useState<{ id: string; lang: 'original' | 'translation'; draft: string } | null>(null);
  const [editingSpeakerSegId, setEditingSpeakerSegId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [mergeTargetId, setMergeTargetId] = useState('');

  // Batch speaker reassignment mode
  const [batchMode, setBatchMode] = useState(false);
  const [batchSelectedIds, setBatchSelectedIds] = useState<Set<string>>(() => new Set());
  const [batchTargetSpeakerId, setBatchTargetSpeakerId] = useState('');

  const fs = transcriptSizes(privacy.transcriptTextSize);

  const pinnedSegIds = useMemo(
    () => new Set(pinnedMoments.flatMap((p) => p.segmentIds)),
    [pinnedMoments]
  );

  const availableSpeakers = useMemo(
    () => Object.values(speakers).filter((s) => !s.mergedInto && s.id !== 'spk_pending'),
    [speakers]
  );

  const qaBySegment = useMemo(() => {
    const map = new Map<string, QAReply[]>();
    for (const item of qaReplies) {
      const list = map.get(item.segmentId) ?? [];
      list.push(item);
      map.set(item.segmentId, list);
    }
    return map;
  }, [qaReplies]);

  useEffect(() => {
    if (!highlightedSegmentId) return;
    const node = segRefs.current[highlightedSegmentId];
    if (node) {
      node.scrollIntoView({ behavior: privacy.reduceMotion ? 'auto' : 'smooth', block: 'center' });
    }
  }, [highlightedSegmentId, locateRequestNonce, privacy.reduceMotion]);

  // Auto-scroll only when not paused
  const lastSeg = segments[segments.length - 1];
  useEffect(() => {
    if (autoScrollPaused) return;
    const el = scrollRef.current;
    if (el) {
      el.scrollTo({ top: el.scrollHeight, behavior: privacy.reduceMotion ? 'auto' : 'smooth' });
    }
  }, [segments.length, lastSeg?.text, lastSeg?.translation, autoScrollPaused, privacy.reduceMotion]);

  useEffect(() => {
    return () => {
      if (scrollHideTimerRef.current !== null) window.clearTimeout(scrollHideTimerRef.current);
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        const nativeSelection = window.getSelection();
        if (nativeSelection?.rangeCount && paneRef.current && nativeSelection.getRangeAt(0).intersectsNode(paneRef.current)) {
          nativeSelection.removeAllRanges();
        }
        setSelection(null);
        setPopover(null);
        setEditingSpeakerSegId(null);
        setEditingSeg(null);
        setFollowupText('');
        if (batchMode) {
          setBatchMode(false);
          setBatchSelectedIds(new Set());
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [batchMode]);

  const computePopoverPos = (targetRect: DOMRect, width = 448, estimatedHeight = 96) => {
    const scrollEl = scrollRef.current;
    if (!scrollEl) return { top: 20, left: 16 };
    const containerRect = scrollEl.getBoundingClientRect();
    const spaceBelow = containerRect.bottom - targetRect.bottom;
    const flipAbove = spaceBelow < estimatedHeight + 18;
    const top = flipAbove
      ? Math.max(scrollEl.scrollTop + 10, targetRect.top - containerRect.top + scrollEl.scrollTop - estimatedHeight - 10)
      : targetRect.bottom - containerRect.top + scrollEl.scrollTop + 8;
    const left = Math.min(
      Math.max(10, targetRect.left - containerRect.left),
      Math.max(10, containerRect.width - width - 10)
    );
    return { top, left };
  };

  const handleMouseUpOnSegment = (
    e: React.MouseEvent,
    seg: TranscriptSegment,
    sourceLang: 'original' | 'translation'
  ) => {
    if (batchMode) return;
    const sel = window.getSelection();
    const rawText = sel && !sel.isCollapsed ? sel.toString() : '';
    const trimmed = rawText.trim();

    if (sel && !sel.isCollapsed && trimmed.length >= 1 && sel.rangeCount) {
      const range = sel.getRangeAt(0);
      const ownerSegId = (node: Node): string | null => {
        const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
        return el?.closest('[data-segment-id]')?.getAttribute('data-segment-id') ?? null;
      };
      const startSegId = ownerSegId(range.startContainer);
      const endSegId = ownerSegId(range.endContainer);
      // 严禁跨段选择多个发言人的文字；允许拖选终点轻微滑出到同段落行尾空白
      if (startSegId !== seg.id || (endSegId !== null && endSegId !== seg.id)) {
        sel.removeAllRanges();
        return;
      }
      const rect = range.getBoundingClientRect();
      const full = sourceLang === 'original' ? seg.text : seg.translation ?? '';
      const leadingTrim = rawText.length - rawText.trimStart().length;
      let startOffset = -1;
      try {
        const preRange = document.createRange();
        preRange.selectNodeContents(e.currentTarget);
        if (e.currentTarget.contains(range.startContainer)) {
          preRange.setEnd(range.startContainer, range.startOffset);
          const candidate = preRange.toString().length + leadingTrim;
          if (full.slice(candidate, candidate + trimmed.length) === trimmed) {
            startOffset = candidate;
          }
        }
      } catch {
        // fallback below
      }
      if (startOffset < 0) {
        const exact = full.indexOf(trimmed);
        if (exact < 0) return;
        startOffset = exact;
      }
      const endOffset = startOffset + trimmed.length;
      const pos = computePopoverPos(rect, 448, 92);
      justSelectedAtRef.current = performance.now();
      pointerDownPos.current = null;
      setAutoScrollPaused(true);
      setPopover(null);
      setEditingSeg(null);
      setPromptInput('');
      setSelection({
        segmentId: seg.id,
        sourceLang,
        quote: trimmed,
        startOffset,
        endOffset,
        top: pos.top,
        left: pos.left,
      });
      e.stopPropagation();
      return;
    }

    // 区分轻点与拖选：无选区且移动距离 < 4px 且点击非高亮/术语 -> 单击编辑对话文稿
    const down = pointerDownPos.current;
    pointerDownPos.current = null;
    if (!down) return;
    if (Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4) return;
    const target = e.target as HTMLElement;
    if (target.closest('[data-hl-interactive="true"]')) return;
    if (seg.status === 'partial') return;

    e.stopPropagation();
    setSelection(null);
    setPopover(null);
    setAutoScrollPaused(true);
    setEditingSeg({
      id: seg.id,
      lang: sourceLang,
      draft: sourceLang === 'original' ? seg.text : seg.translation ?? '',
    });
  };

  const runAskQuestion = async (params: {
    segmentId: string;
    sourceLang: 'original' | 'translation';
    quote: string;
    startOffset: number;
    endOffset: number;
    questionText: string;
    pos: { top: number; left: number };
  }) => {
    const question = params.questionText.trim() || '解释选中内容';
    setAskingLoading(true);
    setPopover({
      kind: 'qa',
      segmentId: params.segmentId,
      sourceLang: params.sourceLang,
      quote: params.quote,
      startOffset: params.startOffset,
      endOffset: params.endOffset,
      top: params.pos.top,
      left: params.pos.left,
    });

    const state = useMeetingStore.getState();
    const offline = state.privacy.offlineMode || !state.privacy.cloudProcessingEnabled;
    const anchor = {
      sourceLang: params.sourceLang,
      startOffset: params.startOffset,
      endOffset: params.endOffset,
    };

    try {
      if (state.backendConnected) {
        const contextText = state.segments
          .slice(-16)
          .map((s) => `${state.speakers[s.speakerId]?.displayName ?? s.speakerId}: ${s.text}`)
          .join('\n');
        const readyDocs = state.docs
          .filter((d) => d.status === 'ready')
          .slice(0, 6)
          .map((d) => ({
            id: d.id,
            title: d.title,
            excerpt: d.excerpt,
            fullText: d.fullText.slice(0, 6000),
          }));
        const liveResp = await askSelectionViaBackend({
          segmentId: params.segmentId,
          quote: params.quote,
          question,
          contextText,
          docs: readyDocs,
          offlineMode: offline,
        });
        if (liveResp?.answer) {
          recordQAReply({
            segmentId: params.segmentId,
            quote: params.quote,
            question,
            answer: liveResp.answer,
            anchor,
          });
          return;
        }
      }
      askSelectionQuestion(params.segmentId, params.quote, question);
      const latest = useMeetingStore.getState().qaReplies[0];
      if (latest && !latest.anchor) {
        useMeetingStore.setState((cur) => ({
          qaReplies: cur.qaReplies.map((r) => (r.id === latest.id ? { ...r, anchor } : r)),
        }));
      }
    } finally {
      setAskingLoading(false);
    }
  };

  const handleAskFromSelection = () => {
    if (!selection) return;
    const current = selection;
    const text = promptInput.trim() || '解释选中内容';
    setSelection(null);
    setPromptInput('');
    window.getSelection()?.removeAllRanges();
    void runAskQuestion({
      segmentId: current.segmentId,
      sourceLang: current.sourceLang,
      quote: current.quote,
      startOffset: current.startOffset,
      endOffset: current.endOffset,
      questionText: text,
      pos: { top: current.top, left: current.left },
    });
  };

  const handleCommentOrCorrection = (kind: 'comment' | 'correction') => {
    if (!selection || !promptInput.trim()) return;
    if (addTranscriptComment(selection, promptInput.trim(), kind)) {
      setSelection(null);
      setPromptInput('');
      window.getSelection()?.removeAllRanges();
    }
  };

  const selectedSegment = selection ? segments.find((s) => s.id === selection.segmentId) ?? null : null;
  const selectedSegmentSticker = selectedSegment?.annotations.find((a) =>
    ['highlight', 'todo', 'question'].includes(a.kind)
  );
  const isHalfSentenceSelection = Boolean(
    selection &&
      selectedSegment &&
      selection.sourceLang === 'original' &&
      selection.quote.length < selectedSegment.text.length - 2
  );

  const handleStickerClick = (kind: 'highlight' | 'todo' | 'question') => {
    if (!selection) return;
    const already = selectedSegmentSticker?.kind === kind;
    setTranscriptSticker(selection, already ? undefined : kind);
    setSelection(null);
    window.getSelection()?.removeAllRanges();
  };

  const handlePickSpeaker = (targetSpeakerId: string) => {
    if (!selection || !targetSpeakerId) return;
    reassignSegmentSpeaker({
      segmentId: selection.segmentId,
      targetSpeakerId,
      splitQuote: isHalfSentenceSelection ? selection.quote : undefined,
      startOffset: isHalfSentenceSelection ? selection.startOffset : undefined,
      endOffset: isHalfSentenceSelection ? selection.endOffset : undefined,
    });
    setSelection(null);
    window.getSelection()?.removeAllRanges();
  };

  const handleCreateSpeaker = () => {
    if (!selection) return;
    createSpeakerAndReassign({
      segmentId: selection.segmentId,
      splitQuote: isHalfSentenceSelection ? selection.quote : undefined,
      startOffset: isHalfSentenceSelection ? selection.startOffset : undefined,
      endOffset: isHalfSentenceSelection ? selection.endOffset : undefined,
    });
    setSelection(null);
    window.getSelection()?.removeAllRanges();
  };

  const toggleBatchItem = (segmentId: string) => {
    setBatchSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(segmentId)) next.delete(segmentId);
      else next.add(segmentId);
      return next;
    });
  };

  // Character-level non-overlapping highlight renderer:
  // Priority: correction (pending orange-red / ready light-green) > sticker > comment (50% gray) > QA (20% gray) > term
  const renderMarkedText = (
    seg: TranscriptSegment,
    content: string,
    lang: 'original' | 'translation'
  ): { nodes: React.ReactNode; unanchoredComments: TranscriptComment[] } => {
    const len = content.length;
    if (len === 0) return { nodes: content, unanchoredComments: [] };

    const layers: (SpanTier | null)[] = new Array(len).fill(null);
    const applySpan = (start: number, end: number, tier: SpanTier) => {
      for (let i = Math.max(0, start); i < Math.min(len, end); i++) {
        const cur = layers[i];
        if (!cur || tier.priority > cur.priority) {
          layers[i] = tier;
        }
      }
    };

    // 0. Terms (lowest priority)
    const combinedTerms: TermEntry[] = [];
    const seenTerms = new Set<string>();
    for (const t of [...(seg.terms || []), ...glossary]) {
      const k = t.term.toLowerCase();
      if (!seenTerms.has(k) && t.term.trim()) {
        seenTerms.add(k);
        combinedTerms.push(t);
      }
    }
    for (const t of combinedTerms) {
      const needles = [t.term.trim(), ...(t.aliases ?? []).map((a) => a.trim()).filter(Boolean)];
      for (const needle of needles) {
        const idx = content.indexOf(needle);
        if (idx >= 0) applySpan(idx, idx + needle.length, { priority: 0, type: 'term', term: t });
      }
    }

    // 1. QA highlights (20% light gray)
    const segQAs = qaBySegment.get(seg.id) ?? [];
    for (const qa of segQAs) {
      if (qa.anchor && qa.anchor.sourceLang !== lang) continue;
      if (!qa.anchor && lang !== 'original') continue;
      const span = locateSpan(content, qa.quote, qa.anchor?.startOffset, qa.anchor?.endOffset);
      if (span) {
        applySpan(span[0], span[1], {
          priority: 1,
          type: 'qa',
          quote: qa.quote,
          startOffset: span[0],
          endOffset: span[1],
        });
      }
    }

    // 2. Comments (50% dark gray) + collect unanchored comments whose original quote disappeared after AI edits
    const unanchoredComments: TranscriptComment[] = [];
    const anchoredCommentMap = new Map<string, { start: number; end: number; ids: string[]; quote: string }>();
    for (const c of seg.comments ?? []) {
      if (c.kind === 'correction') continue;
      if (c.sourceLang !== lang) continue;
      const span = locateSpan(content, c.quote, c.startOffset, c.endOffset);
      if (!span) {
        unanchoredComments.push(c);
        continue;
      }
      const key = `${span[0]}:${span[1]}`;
      const existing = anchoredCommentMap.get(key);
      if (existing) existing.ids.push(c.id);
      else anchoredCommentMap.set(key, { start: span[0], end: span[1], ids: [c.id], quote: c.quote });
    }
    for (const item of anchoredCommentMap.values()) {
      applySpan(item.start, item.end, {
        priority: 2,
        type: 'comment',
        commentIds: item.ids,
        quote: item.quote,
      });
    }

    // 3. Sticker highlight
    for (const ann of seg.annotations) {
      if (ann.sourceLang !== lang) continue;
      if (ann.kind !== 'highlight' && ann.kind !== 'todo' && ann.kind !== 'question') continue;
      const span = locateSpan(content, ann.quote, ann.startOffset, ann.endOffset);
      if (span) {
        applySpan(span[0], span[1], { priority: 3, type: 'sticker', stickerKind: ann.kind });
      }
    }

    // 4 & 5. Corrections (highest priority: orange-red pending, light-green ready with new text preview)
    for (const c of seg.comments ?? []) {
      if (c.kind !== 'correction' || c.sourceLang !== lang || c.status === 'applied') continue;
      const span = locateSpan(content, c.quote, c.startOffset, c.endOffset);
      if (!span) continue;
      if (c.status === 'review' && c.proposal?.replacement) {
        const before = c.proposal.original || c.quote;
        const innerOffset = c.quote.indexOf(before);
        const displayText =
          innerOffset >= 0
            ? c.quote.slice(0, innerOffset) + c.proposal.replacement + c.quote.slice(innerOffset + before.length)
            : c.proposal.replacement;
        applySpan(span[0], span[1], {
          priority: 5,
          type: 'correction-ready',
          comment: c,
          displayText,
        });
      } else {
        applySpan(span[0], span[1], {
          priority: 4,
          type: 'correction-pending',
          comment: c,
        });
      }
    }

    // Coalesce contiguous identical tiers
    const runs: { start: number; end: number; tier: SpanTier | null }[] = [];
    let i = 0;
    while (i < len) {
      const cur = layers[i];
      let j = i + 1;
      while (j < len && layers[j] === cur) j++;
      runs.push({ start: i, end: j, tier: cur });
      i = j;
    }

    if (runs.length === 1 && runs[0].tier === null) {
      return { nodes: content, unanchoredComments };
    }

    const nodes = runs.map((run, idx) => {
      const slice = content.slice(run.start, run.end);
      const tier = run.tier;
      if (!tier) return <span key={`plain_${idx}`}>{slice}</span>;

      if (tier.type === 'correction-ready') {
        return (
          <mark
            key={`corr_r_${idx}`}
            data-hl-interactive="true"
            className="tape-hl tape-hl-correction-ready"
            title="AI 已生成纠错建议，点击接受或继续纠错"
            onClick={(ev) => {
              ev.stopPropagation();
              const pos = computePopoverPos(ev.currentTarget.getBoundingClientRect());
              setSelection(null);
              setFollowupText('');
              setPopover({ kind: 'correction', segmentId: seg.id, commentId: tier.comment.id, ...pos });
            }}
          >
            {tier.displayText}
          </mark>
        );
      }

      if (tier.type === 'correction-pending') {
        return (
          <mark
            key={`corr_p_${idx}`}
            data-hl-interactive="true"
            className="tape-hl tape-hl-correction-pending"
            title={`待处理纠错：${tier.comment.text}`}
            onClick={(ev) => {
              ev.stopPropagation();
              const pos = computePopoverPos(ev.currentTarget.getBoundingClientRect());
              setSelection(null);
              setFollowupText('');
              setPopover({ kind: 'correction', segmentId: seg.id, commentId: tier.comment.id, ...pos });
            }}
          >
            {slice}
          </mark>
        );
      }

      if (tier.type === 'sticker') {
        const cls =
          tier.stickerKind === 'highlight'
            ? 'tape-hl-sticker-confirmed'
            : tier.stickerKind === 'todo'
              ? 'tape-hl-sticker-todo'
              : 'tape-hl-sticker-uncertain';
        return (
          <mark
            key={`stk_${idx}`}
            data-hl-interactive="true"
            className={`tape-hl ${cls}`}
            title="点击管理贴纸标记"
            onClick={(ev) => {
              ev.stopPropagation();
              const pos = computePopoverPos(ev.currentTarget.getBoundingClientRect(), 260);
              setSelection(null);
              setPopover({ kind: 'sticker', segmentId: seg.id, ...pos });
            }}
          >
            {slice}
          </mark>
        );
      }

      if (tier.type === 'comment') {
        return (
          <mark
            key={`cmt_${idx}`}
            data-hl-interactive="true"
            className="tape-hl tape-hl-comment"
            title="点击查看历史评论"
            onClick={(ev) => {
              ev.stopPropagation();
              const pos = computePopoverPos(ev.currentTarget.getBoundingClientRect());
              setSelection(null);
              setFollowupText('');
              setPopover({
                kind: 'comment',
                segmentId: seg.id,
                commentIds: tier.commentIds,
                quote: tier.quote,
                ...pos,
              });
            }}
          >
            {slice}
          </mark>
        );
      }

      if (tier.type === 'qa') {
        return (
          <mark
            key={`qa_${idx}`}
            data-hl-interactive="true"
            className="tape-hl tape-hl-qa"
            title="点击查看历史问答并继续提问"
            onClick={(ev) => {
              ev.stopPropagation();
              const pos = computePopoverPos(ev.currentTarget.getBoundingClientRect());
              setSelection(null);
              setFollowupText('');
              setPopover({
                kind: 'qa',
                segmentId: seg.id,
                sourceLang: lang,
                quote: tier.quote,
                startOffset: tier.startOffset,
                endOffset: tier.endOffset,
                ...pos,
              });
            }}
          >
            {slice}
          </mark>
        );
      }

      return (
        <span
          key={`term_${idx}`}
          data-hl-interactive="true"
          onClick={(ev) => {
            ev.stopPropagation();
            const pos = computePopoverPos(ev.currentTarget.getBoundingClientRect(), 290);
            setSelection(null);
            setPopover({ kind: 'term', term: tier.term, ...pos });
          }}
          title="点击查看术语解释"
          style={{
            borderBottom: '1.5px dotted var(--accent-brick)',
            cursor: 'pointer',
            paddingBottom: 1,
          }}
        >
          {slice}
        </span>
      );
    });

    return { nodes, unanchoredComments };
  };

  const renderPopover = () => {
    if (!popover) return null;

    if (popover.kind === 'term') {
      return (
        <div
          className="tape-popover-card fade-in"
          onClick={(e) => e.stopPropagation()}
          style={{ top: popover.top, left: popover.left, width: 290 }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span style={{ fontWeight: 600, fontSize: 13.5, color: 'var(--accent-brick)' }}>
                {popover.term.term}
              </span>
              <span className="tape-file-badge">{popover.term.source === 'glossary' ? '热词' : '语境'}</span>
            </div>
            <button type="button" className="tape-icon-button" onClick={() => setPopover(null)}>
              <X size={13} />
            </button>
          </div>
          <div style={{ fontSize: 12.5, lineHeight: 1.55, color: 'var(--ink-secondary)' }}>
            {popover.term.explanation}
          </div>
        </div>
      );
    }

    if (popover.kind === 'qa') {
      const history = (qaBySegment.get(popover.segmentId) ?? [])
        .filter((item) => item.quote === popover.quote)
        .slice()
        .reverse();
      return (
        <div
          className="tape-popover-card fade-in"
          onClick={(e) => e.stopPropagation()}
          style={{ top: popover.top, left: popover.left }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12.5, fontWeight: 600 }}>
              <Sparkles size={13} color="var(--accent-brick)" />
              划词问答
            </span>
            <button type="button" className="tape-icon-button" onClick={() => setPopover(null)}>
              <X size={13} />
            </button>
          </div>
          <div
            style={{
              fontSize: 11.5,
              color: 'var(--ink-muted)',
              borderLeft: '2px solid var(--border-strong)',
              paddingLeft: 8,
              marginBottom: 10,
            }}
          >
            “{popover.quote}”
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, maxHeight: 240, overflowY: 'auto', marginBottom: 10 }}>
            {history.map((qa) => (
              <div key={qa.id} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--ink-primary)' }}>
                  Q: {qa.question}
                  <span style={{ fontWeight: 400, color: 'var(--ink-faint)', marginLeft: 6, fontSize: 11 }}>
                    {qa.createdAt}
                  </span>
                </div>
                <div style={{ fontSize: 12.5, lineHeight: 1.6, color: 'var(--ink-secondary)', whiteSpace: 'pre-wrap' }}>
                  {qa.answer}
                </div>
              </div>
            ))}
            {askingLoading && (
              <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>正在结合上下文与资料思考回答…</div>
            )}
          </div>
          <form
            className="tape-field-composer"
            onSubmit={(e) => {
              e.preventDefault();
              if (!followupText.trim() || askingLoading) return;
              const q = followupText.trim();
              setFollowupText('');
              void runAskQuestion({
                segmentId: popover.segmentId,
                sourceLang: popover.sourceLang,
                quote: popover.quote,
                startOffset: popover.startOffset,
                endOffset: popover.endOffset,
                questionText: q,
                pos: { top: popover.top, left: popover.left },
              });
            }}
          >
            <input
              value={followupText}
              placeholder="继续追问…"
              onChange={(e) => setFollowupText(e.target.value)}
            />
            <button type="submit" className="tape-field-action" disabled={!followupText.trim() || askingLoading}>
              <Send size={12} />
            </button>
          </form>
        </div>
      );
    }

    if (popover.kind === 'comment') {
      const seg = segments.find((s) => s.id === popover.segmentId);
      const list = (seg?.comments ?? []).filter((c) => popover.commentIds.includes(c.id));
      return (
        <div
          className="tape-popover-card fade-in"
          onClick={(e) => e.stopPropagation()}
          style={{ top: popover.top, left: popover.left }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12.5, fontWeight: 600 }}>
              <MessageSquare size={13} color="var(--ink-secondary)" />
              {popover.unanchored ? '无指定对象评论' : '历史评论'}
            </span>
            <button type="button" className="tape-icon-button" onClick={() => setPopover(null)}>
              <X size={13} />
            </button>
          </div>
          <div
            style={{
              fontSize: 11.5,
              color: 'var(--ink-muted)',
              borderLeft: '2px solid var(--border-strong)',
              paddingLeft: 8,
              marginBottom: 10,
            }}
          >
            当时原文：“{popover.quote}”
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 200, overflowY: 'auto' }}>
            {list.map((c) => (
              <div
                key={c.id}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'flex-start',
                  gap: 8,
                  padding: '7px 9px',
                  borderRadius: 7,
                  background: 'var(--bg-subtle)',
                  fontSize: 12.5,
                  lineHeight: 1.5,
                }}
              >
                <span style={{ flex: 1, overflowWrap: 'anywhere' }}>{c.text}</span>
                <button
                  type="button"
                  className="tape-icon-button"
                  title="删除评论"
                  onClick={() => {
                    deleteTranscriptComment(popover.segmentId, c.id);
                    if (list.length <= 1) setPopover(null);
                  }}
                >
                  <Trash2 size={12} />
                </button>
              </div>
            ))}
          </div>
        </div>
      );
    }

    if (popover.kind === 'correction') {
      const seg = segments.find((s) => s.id === popover.segmentId);
      const item = seg?.comments?.find((c) => c.id === popover.commentId);
      if (!item) return null;
      const isReady = item.status === 'review' && Boolean(item.proposal?.replacement);
      return (
        <div
          className="tape-popover-card fade-in"
          onClick={(e) => e.stopPropagation()}
          style={{ top: popover.top, left: popover.left }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                fontSize: 12.5,
                fontWeight: 600,
                color: isReady ? 'var(--accent-sage)' : 'var(--accent-amber)',
              }}
            >
              <Wand2 size={13} />
              {isReady ? 'AI 纠错已完成' : '纠错待处理'}
            </span>
            <button type="button" className="tape-icon-button" onClick={() => setPopover(null)}>
              <X size={13} />
            </button>
          </div>
          <div style={{ display: 'grid', gap: 6, fontSize: 12.5, marginBottom: 10 }}>
            <div style={{ color: 'var(--ink-muted)' }}>
              原文：<span style={{ textDecoration: 'line-through' }}>{item.proposal?.original || item.quote}</span>
            </div>
            <div style={{ color: 'var(--ink-secondary)' }}>纠错要求：{item.text}</div>
            {isReady && (
              <div style={{ color: 'var(--ink-primary)' }}>
                新内容：
                <span className="tape-hl tape-hl-correction-ready" style={{ fontWeight: 500 }}>
                  {item.proposal?.replacement}
                </span>
              </div>
            )}
          </div>
          {isReady ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  type="button"
                  className="tape-control-button"
                  style={{ flex: 1, background: 'var(--accent-sage)', color: '#fff', borderColor: 'transparent' }}
                  onClick={() => {
                    resolveCorrection(item.id, true);
                    setPopover(null);
                  }}
                >
                  <Check size={13} />
                  接受纠错
                </button>
                <button
                  type="button"
                  className="tape-control-button"
                  style={{ flex: 1 }}
                  onClick={() => {
                    resolveCorrection(item.id, false, followupText.trim() || undefined);
                    setFollowupText('');
                    setPopover(null);
                  }}
                >
                  继续纠错
                </button>
              </div>
              <input
                className="tape-field"
                value={followupText}
                placeholder="补充继续纠错说明（可选）"
                onChange={(e) => setFollowupText(e.target.value)}
              />
            </div>
          ) : (
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>将在本批 AI 纠错队列中处理</span>
              <button
                type="button"
                className="tape-quiet-button"
                style={{ color: 'var(--text-danger)' }}
                onClick={() => {
                  deleteTranscriptComment(popover.segmentId, item.id);
                  setPopover(null);
                }}
              >
                撤销此纠错
              </button>
            </div>
          )}
        </div>
      );
    }

    if (popover.kind === 'sticker') {
      const seg = segments.find((s) => s.id === popover.segmentId);
      const currentSticker = seg?.annotations.find((a) => ['highlight', 'todo', 'question'].includes(a.kind));
      if (!seg || !currentSticker) return null;
      return (
        <div
          className="tape-popover-card fade-in"
          onClick={(e) => e.stopPropagation()}
          style={{ top: popover.top, left: popover.left, width: 256 }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
            <span style={{ fontSize: 12.5, fontWeight: 600 }}>切换或移除贴纸</span>
            <button type="button" className="tape-icon-button" onClick={() => setPopover(null)}>
              <X size={13} />
            </button>
          </div>
          <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
            {STICKER_OPTIONS.map(({ kind, label, icon: Icon, color }) => {
              const active = currentSticker.kind === kind;
              return (
                <button
                  key={kind}
                  type="button"
                  className="tape-chip-btn"
                  data-active={active}
                  onClick={() => {
                    setTranscriptSticker(
                      {
                        segmentId: seg.id,
                        sourceLang: currentSticker.sourceLang,
                        quote: currentSticker.quote,
                        startOffset: currentSticker.startOffset,
                        endOffset: currentSticker.endOffset,
                      },
                      active ? undefined : kind
                    );
                    setPopover(null);
                  }}
                >
                  <Icon size={13} color={color} />
                  {label}
                </button>
              );
            })}
            <button
              type="button"
              className="tape-chip-btn"
              style={{ color: 'var(--text-danger)' }}
              onClick={() => {
                setTranscriptSticker(
                  {
                    segmentId: seg.id,
                    sourceLang: currentSticker.sourceLang,
                    quote: currentSticker.quote,
                    startOffset: currentSticker.startOffset,
                    endOffset: currentSticker.endOffset,
                  },
                  undefined
                );
                setPopover(null);
              }}
            >
              移除
            </button>
          </div>
        </div>
      );
    }

    return null;
  };

  return (
    <section
      ref={paneRef}
      className="tape-transcript-pane"
      aria-label="实时转录文稿"
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        backgroundColor: compact ? 'transparent' : 'var(--bg-card)',
        position: 'relative',
        minWidth: 0,
      }}
      onPointerDownCapture={(event) => {
        if (event.button !== 0 || !(event.target instanceof Element)) return;
        if (event.target.closest('[data-transcript-text], .tape-selection-tools, .tape-popover-card, .tape-speaker-editor, input, textarea, select, button')) {
          return;
        }
        const nativeSelection = window.getSelection();
        if (nativeSelection?.rangeCount && nativeSelection.getRangeAt(0).intersectsNode(event.currentTarget)) {
          nativeSelection.removeAllRanges();
        }
        setSelection(null);
        setPopover(null);
      }}
      onClick={() => {
        if (performance.now() - justSelectedAtRef.current < 120) return;
        setPopover(null);
        if (window.getSelection()?.isCollapsed !== false) {
          setSelection(null);
        }
      }}
    >
      {/* 左下角：单一缩放字幕框纯图标按钮（无文字） */}
      {(onMinimize || onExpand) && (
        <button
          type="button"
          data-no-window-drag="true"
          className="tape-tip-host"
          onClick={(e) => {
            e.stopPropagation();
            if (onMinimize) onMinimize();
            else onExpand?.();
          }}
          aria-label={onMinimize ? '收起转录文稿' : '展开转录文稿'}
          style={{
            position: 'absolute',
            bottom: compact ? 10 : 18,
            left: compact ? 10 : 18,
            zIndex: 28,
            width: 32,
            height: 32,
            borderRadius: 8,
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            color: 'var(--ink-muted)',
            backgroundColor: 'var(--bg-glass)',
            border: '1px solid var(--border-hairline)',
            boxShadow: 'var(--shadow-paper)',
            backdropFilter: 'blur(12px)',
            WebkitBackdropFilter: 'blur(12px)',
          }}
        >
          {onMinimize ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
          <span className="tape-tip-bubble">{onMinimize ? '收起为悬浮字幕' : '展开完整文稿'}</span>
        </button>
      )}

      {/* 批量修改发言人悬浮条 */}
      {batchMode && (
        <div
          className="fade-in"
          onClick={(e) => e.stopPropagation()}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: compact ? '7px 10px' : '8px 16px',
            marginTop: compact ? 0 : 38,
            borderBottom: '1px solid var(--border-hairline)',
            background: 'var(--bg-subtle)',
            fontSize: 12.5,
            flexWrap: 'wrap',
            flexShrink: 0,
          }}
        >
          <Users size={14} color="var(--accent-brick)" />
          <span style={{ fontWeight: 550 }}>已选 {batchSelectedIds.size} 段</span>
          <select
            className="tape-select"
            aria-label="批量修改目标发言人"
            value={batchTargetSpeakerId}
            onChange={(e) => setBatchTargetSpeakerId(e.target.value)}
            style={{ minBlockSize: 28, paddingBlock: 3, fontSize: 12 }}
          >
            <option value="">选择目标发言人…</option>
            {availableSpeakers.map((sp) => (
              <option key={sp.id} value={sp.id}>
                {sp.displayName}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="tape-control-button"
            disabled={batchSelectedIds.size === 0 || !batchTargetSpeakerId}
            onClick={() => {
              reassignSpeakerBatch(Array.from(batchSelectedIds), batchTargetSpeakerId);
              setBatchMode(false);
              setBatchSelectedIds(new Set());
              setBatchTargetSpeakerId('');
            }}
          >
            应用修改
          </button>
          <button
            type="button"
            className="tape-quiet-button"
            style={{ marginLeft: 'auto' }}
            onClick={() => {
              setBatchMode(false);
              setBatchSelectedIds(new Set());
            }}
          >
            退出批量
          </button>
        </div>
      )}

      {/* 主体滚动区 */}
      <div
        ref={scrollRef}
        className={isScrolling ? 'tape-stealth-scroll is-scrolling' : 'tape-stealth-scroll'}
        onScroll={() => {
          setIsScrolling(true);
          if (scrollHideTimerRef.current !== null) window.clearTimeout(scrollHideTimerRef.current);
          scrollHideTimerRef.current = window.setTimeout(() => setIsScrolling(false), 800);

          const el = scrollRef.current;
          if (!el) return;
          const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 42;
          if (!nearBottom && !autoScrollPaused) {
            setAutoScrollPaused(true);
          } else if (nearBottom && autoScrollPaused) {
            setAutoScrollPaused(false);
          }
        }}
        style={{
          flex: 1,
          overflowY: 'auto',
          padding: compact ? '12px 14px 48px' : '46px 26px 84px',
          position: 'relative',
        }}
      >
        {/* 高亮详情弹窗（问答/评论/纠错/贴纸/术语） */}
        {renderPopover()}

        {/* 划词工具条：输入框与纠错/评论/提问同行 + 第二行贴纸与改发言人 */}
        {selection && selectedSegment && (
          <div
            className="tape-selection-tools fade-in"
            aria-label="选中文字的操作"
            onClick={(event) => event.stopPropagation()}
            style={{ top: selection.top, left: selection.left }}
          >
            <form
              className="tape-selection-input-row"
              onSubmit={(event) => {
                event.preventDefault();
                handleAskFromSelection();
              }}
            >
              <input
                autoFocus
                aria-label="解释选中内容或输入纠错和评论"
                placeholder="解释选中内容或输入纠错和评论"
                value={promptInput}
                maxLength={300}
                onChange={(event) => setPromptInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) {
                    if (event.key === 'Enter') event.preventDefault();
                  }
                }}
              />
              <button
                type="button"
                className="tape-selection-inline-btn"
                disabled={!promptInput.trim()}
                onClick={() => handleCommentOrCorrection('correction')}
                title="输入纠错内容后提交给 AI 纠错"
              >
                <Wand2 size={12} color="var(--accent-amber)" />
                纠错
              </button>
              <button
                type="button"
                className="tape-selection-inline-btn"
                disabled={!promptInput.trim()}
                onClick={() => handleCommentOrCorrection('comment')}
                title="将输入内容记录为个人评论"
              >
                <MessageSquare size={12} />
                评论
              </button>
              <button type="submit" className="tape-selection-ask-btn" title="直接点击将解释选中内容">
                提问
              </button>
            </form>

            <div className="tape-selection-actions">
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                {STICKER_OPTIONS.map(({ kind, label, icon: Icon, color }) => {
                  const active = selectedSegmentSticker?.kind === kind;
                  return (
                    <button
                      key={kind}
                      type="button"
                      className="tape-chip-btn"
                      data-active={active}
                      onClick={() => handleStickerClick(kind)}
                      title={active ? `再次点击移除「${label}」` : `贴纸标记：${label}`}
                    >
                      <Icon size={12} color={color} />
                      {label}
                    </button>
                  );
                })}
              </div>

              <select
                className="tape-selection-speaker-select"
                aria-label={isHalfSentenceSelection ? '拆分并修改发言人' : '切换该段发言人'}
                value=""
                onChange={(event) =>
                  event.target.value === 'new'
                    ? handleCreateSpeaker()
                    : handlePickSpeaker(event.target.value)
                }
              >
                <option value="">{isHalfSentenceSelection ? '拆分给发言人…' : '改发言人…'}</option>
                {availableSpeakers
                  .filter((speaker) => speaker.id !== selectedSegment.speakerId)
                  .map((speaker) => (
                    <option key={speaker.id} value={speaker.id}>
                      {speaker.displayName}
                    </option>
                  ))}
                <option value="new">+ 新建发言人</option>
              </select>
            </div>
          </div>
        )}

        {/* 关联原话高亮提示条 */}
        {relatedSegmentIds.length > 1 && (
          <div
            className="fade-in"
            style={{
              marginBottom: 14,
              padding: '7px 12px',
              borderRadius: 'var(--radius-sm)',
              backgroundColor: 'var(--accent-brick-soft)',
              border: '1px solid var(--accent-brick-border)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              fontSize: 12,
              color: 'var(--accent-brick)',
            }}
          >
            <span>已定位白板节点关联的 {relatedSegmentIds.length} 段原话</span>
            <button type="button" onClick={clearRelatedSegments} style={{ color: 'var(--accent-brick)', fontSize: 11.5, fontWeight: 500 }}>
              清除
            </button>
          </div>
        )}

        {segments.length === 0 ? (
          <div
            style={{
              padding: compact ? '16px 4px' : '48px 8px',
              color: 'var(--ink-muted)',
              fontSize: 13,
              lineHeight: 1.7,
            }}
          >
            正在等待会议语音转录…
          </div>
        ) : (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: compact ? Math.max(10, (privacy.transcriptParagraphGap ?? 22) - 8) : (privacy.transcriptParagraphGap ?? 22),
            }}
          >
            {segments.map((seg, index) => {
              const spk = speakers[seg.speakerId] ?? speakers.spk_pending;
              const prevSeg = index > 0 ? segments[index - 1] : null;
              const isSameSpeakerAsPrev = prevSeg && prevSeg.speakerId === seg.speakerId && !batchMode;
              const isSpeakingNow = index === segments.length - 1 && activeSpeakerIds.includes(seg.speakerId);
              const isLocated = highlightedSegmentId === seg.id;
              const isRelated = relatedSegmentIds.includes(seg.id);
              const isPinned = pinnedSegIds.has(seg.id);
              const isBatchChecked = batchSelectedIds.has(seg.id);

              const showTranslation = Boolean(
                seg.translation && shouldTranslateSegment(seg.text, privacy.targetLanguage)
              );
              const translationFirst = showTranslation && privacy.displayOrder === 'translation_first';
              const showBoth = privacy.showBothLanguages !== false;

              const origRender = renderMarkedText(seg, seg.text, 'original');
              const transRender = showTranslation && seg.translation
                ? renderMarkedText(seg, seg.translation, 'translation')
                : { nodes: null, unanchoredComments: [] };
              const unanchoredComments = [...origRender.unanchoredComments, ...transRender.unanchoredComments];

              const stickerAnn = seg.annotations.find((a) =>
                a.kind === 'highlight' || a.kind === 'todo' || a.kind === 'question'
              );
              const stickerInfo = stickerAnn ? STICKER_OPTIONS.find((o) => o.kind === stickerAnn.kind) : null;

              const isEditingOrig = editingSeg?.id === seg.id && editingSeg.lang === 'original';
              const isEditingTrans = editingSeg?.id === seg.id && editingSeg.lang === 'translation';

              const renderParagraph = (lang: 'original' | 'translation', primary: boolean) => {
                const isEditing = lang === 'original' ? isEditingOrig : isEditingTrans;
                const rendered = lang === 'original' ? origRender.nodes : transRender.nodes;
                if (isEditing && editingSeg) {
                  return (
                    <textarea
                      autoFocus
                      className="tape-seamless-editor"
                      value={editingSeg.draft}
                      rows={1}
                      ref={(el) => {
                        if (!el) return;
                        el.style.height = 'auto';
                        el.style.height = `${el.scrollHeight}px`;
                      }}
                      onFocus={(e) => {
                        const el = e.currentTarget;
                        el.style.height = 'auto';
                        el.style.height = `${el.scrollHeight}px`;
                      }}
                      onClick={(e) => e.stopPropagation()}
                      onMouseUp={(e) => {
                        const el = e.currentTarget;
                        const sIdx = el.selectionStart ?? 0;
                        const eIdx = el.selectionEnd ?? 0;
                        if (eIdx > sIdx) {
                          const raw = el.value.slice(sIdx, eIdx);
                          const trimmed = raw.trim();
                          if (trimmed.length >= 1) {
                            const leading = raw.length - raw.trimStart().length;
                            const startOffset = sIdx + leading;
                            const endOffset = startOffset + trimmed.length;
                            const rect = el.getBoundingClientRect();
                            editTranscript(seg.id, el.value, lang);
                            setEditingSeg(null);
                            justSelectedAtRef.current = performance.now();
                            setPopover(null);
                            setPromptInput('');
                            const pos = computePopoverPos(rect, 448, 92);
                            setSelection({
                              segmentId: seg.id,
                              sourceLang: lang,
                              quote: trimmed,
                              startOffset,
                              endOffset,
                              top: pos.top,
                              left: pos.left,
                            });
                            e.stopPropagation();
                          }
                        }
                      }}
                      onChange={(e) => {
                        const el = e.currentTarget;
                        setEditingSeg({ ...editingSeg, draft: el.value });
                        el.style.height = 'auto';
                        el.style.height = `${el.scrollHeight}px`;
                      }}
                      onBlur={() => {
                        editTranscript(seg.id, editingSeg.draft, lang);
                        setEditingSeg(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault();
                          editTranscript(seg.id, editingSeg.draft, lang);
                          setEditingSeg(null);
                        } else if (e.key === 'Escape') {
                          e.stopPropagation();
                          setEditingSeg(null);
                        }
                      }}
                      style={{
                        margin: primary && showTranslation && showBoth ? '0 0 4px' : 0,
                        fontSize: primary ? fs.text : fs.translation,
                        lineHeight: primary ? (privacy.transcriptLineHeight ?? 1.72) : 1.58,
                        color: primary ? 'var(--ink-primary)' : 'var(--ink-muted)',
                      }}
                    />
                  );
                }
                const markerClass =
                  isLocated || isBatchChecked
                    ? 'tape-hl tape-hl-locate'
                    : isPinned || isRelated
                      ? 'tape-hl tape-hl-related'
                      : undefined;
                return (
                  <p
                    data-transcript-text="true"
                    data-lang={lang}
                    onPointerDown={(e) => {
                      pointerDownPos.current = { x: e.clientX, y: e.clientY };
                    }}
                    onMouseUp={(e) => handleMouseUpOnSegment(e, seg, lang)}
                    style={{
                      margin: primary && showTranslation && showBoth ? '0 0 4px' : 0,
                      fontSize: primary ? fs.text : fs.translation,
                      lineHeight: primary ? (privacy.transcriptLineHeight ?? 1.72) : 1.58,
                      color: primary
                        ? seg.status === 'partial'
                          ? 'var(--ink-secondary)'
                          : 'var(--ink-primary)'
                        : 'var(--ink-muted)',
                      cursor: seg.status === 'partial' ? 'default' : 'text',
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-word',
                    }}
                  >
                    {markerClass ? <span className={markerClass}>{rendered}</span> : rendered}
                  </p>
                );
              };

              return (
                <article
                  key={seg.id}
                  data-segment-id={seg.id}
                  ref={(el) => {
                    segRefs.current[seg.id] = el;
                  }}
                  className="fade-in"
                  style={{
                    padding: '2px 6px',
                  }}
                >
                  {!isSameSpeakerAsPrev && (
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        marginBottom: 4,
                        lineHeight: 1.2,
                      }}
                    >
                      {batchMode && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleBatchItem(seg.id);
                          }}
                          style={{ color: isBatchChecked ? 'var(--accent-brick)' : 'var(--ink-muted)', padding: 0 }}
                        >
                          {isBatchChecked ? <CheckSquare size={15} /> : <Square size={15} />}
                        </button>
                      )}
                      <span style={{ display: 'inline-flex', alignItems: 'center', width: 20, justifyContent: 'center' }}>
                        <SpeakerAvatar
                          avatarId={spk.avatarId}
                          size={19}
                          active={isSpeakingNow}
                          uncertain={seg.speakerStatus === 'pending' || seg.speakerStatus === 'uncertain'}
                          label={spk.displayName}
                        />
                      </span>

                      <button
                        type="button"
                        className="tape-speaker-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          setEditingSpeakerSegId(editingSpeakerSegId === seg.id ? null : seg.id);
                          setRenameDraft(spk.displayName);
                          setMergeTargetId('');
                          setAutoScrollPaused(true);
                        }}
                        title="点击改名、合并或批量修改发言人"
                        style={{
                          fontSize: 'calc(13px * var(--ui-scale, 1))',
                          fontWeight: 600,
                          color: 'var(--ink-primary)',
                          padding: 0,
                        }}
                      >
                        {spk.displayName}
                      </button>

                      <span
                        className="tabular-nums"
                        style={{
                          fontFamily: 'var(--font-mono)',
                          fontSize: 'calc(11px * var(--ui-scale, 1))',
                          color: 'var(--ink-faint)',
                        }}
                      >
                        {formatMs(seg.startMs)}
                      </span>

                      {seg.status === 'partial' && (
                        <span style={{ fontSize: 11, color: 'var(--accent-brick)' }}>识别中…</span>
                      )}

                      {stickerInfo && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            const pos = computePopoverPos(e.currentTarget.getBoundingClientRect(), 256);
                            setPopover({ kind: 'sticker', segmentId: seg.id, ...pos });
                          }}
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 3,
                            padding: '1px 6px',
                            borderRadius: 99,
                            fontSize: 10.5,
                            fontWeight: 550,
                            background: 'var(--bg-subtle)',
                            color: stickerInfo.color,
                            border: '1px solid var(--border-hairline)',
                          }}
                        >
                          <stickerInfo.icon size={11} />
                          {stickerInfo.label}
                        </button>
                      )}
                    </div>
                  )}

                  <div style={{ paddingLeft: 28 }}>
                    {/* 发言人编辑卡片：改名 / 合并 / 批量 */}
                    {editingSpeakerSegId === seg.id && (
                      <div className="tape-speaker-editor fade-in" onClick={(e) => e.stopPropagation()}>
                        <form
                          style={{ display: 'flex', gap: 6, alignItems: 'center' }}
                          onSubmit={(e) => {
                            e.preventDefault();
                            renameSpeaker(seg.speakerId, renameDraft);
                            setEditingSpeakerSegId(null);
                          }}
                        >
                          <input
                            autoFocus
                            className="tape-field"
                            aria-label="发言人名称"
                            value={renameDraft}
                            onChange={(e) => setRenameDraft(e.target.value)}
                            style={{ flex: 1, minBlockSize: 30, padding: '4px 8px', fontSize: 12.5 }}
                          />
                          <button type="submit" className="tape-control-button" disabled={!renameDraft.trim()}>
                            <UserCheck size={13} />
                            保存
                          </button>
                          <button type="button" className="tape-icon-button" onClick={() => setEditingSpeakerSegId(null)}>
                            <X size={13} />
                          </button>
                        </form>

                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          {availableSpeakers.some((sp) => sp.id !== seg.speakerId) && (
                            <>
                              <select
                                className="tape-select"
                                aria-label="合并至另一发言人"
                                value={mergeTargetId}
                                onChange={(e) => setMergeTargetId(e.target.value)}
                                style={{ flex: 1, minBlockSize: 28, paddingBlock: 3, fontSize: 12 }}
                              >
                                <option value="">合并至另一发言人…</option>
                                {availableSpeakers
                                  .filter((other) => other.id !== seg.speakerId)
                                  .map((other) => (
                                    <option key={other.id} value={other.id}>
                                      {other.displayName}
                                    </option>
                                  ))}
                              </select>
                              <button
                                type="button"
                                className="tape-control-button"
                                disabled={!mergeTargetId}
                                onClick={() => {
                                  if (mergeTargetId) {
                                    mergeSpeaker(seg.speakerId, mergeTargetId);
                                    setEditingSpeakerSegId(null);
                                  }
                                }}
                              >
                                <UserPlus size={12} />
                                合并
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            className="tape-quiet-button"
                            onClick={() => {
                              setEditingSpeakerSegId(null);
                              setBatchMode(true);
                              setBatchSelectedIds(new Set([seg.id]));
                            }}
                          >
                            <Users size={12} />
                            批量修改发言人
                          </button>
                        </div>
                      </div>
                    )}

                    {/* 双语/单语正文 */}
                    {translationFirst ? (
                      <>
                        {renderParagraph('translation', true)}
                        {showBoth && renderParagraph('original', false)}
                      </>
                    ) : (
                      <>
                        {renderParagraph('original', true)}
                        {showTranslation && showBoth && renderParagraph('translation', false)}
                      </>
                    )}

                    {/* 无指定对象的保留评论（原文被 AI 改写后依然保留，点击查看评论与当时原文） */}
                    {unanchoredComments.length > 0 && (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
                        {unanchoredComments.map((comment) => (
                          <button
                            key={comment.id}
                            type="button"
                            className="tape-chip-btn"
                            style={{
                              background: 'var(--bg-subtle)',
                              borderColor: 'var(--border-hairline)',
                              fontSize: 11.5,
                            }}
                            onClick={(ev) => {
                              ev.stopPropagation();
                              const pos = computePopoverPos(ev.currentTarget.getBoundingClientRect());
                              setPopover({
                                kind: 'comment',
                                segmentId: seg.id,
                                commentIds: [comment.id],
                                quote: comment.quote,
                                unanchored: true,
                                ...pos,
                              });
                            }}
                          >
                            <MessageSquare size={11} />
                            <span>{comment.text.slice(0, 20)}{comment.text.length > 20 ? '…' : ''}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>

      {/* 右下角：仅在向上滚动查看历史记录时出现的滚动到底部按钮 */}
      {autoScrollPaused && (
        <button
          type="button"
          onClick={() => {
            setAutoScrollPaused(false);
            const el = scrollRef.current;
            if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
          }}
          className="fade-in tape-tip-host"
          aria-label="滚动到最新转录"
          style={{
            position: 'absolute',
            right: compact ? 10 : 18,
            bottom: compact ? 10 : 18,
            zIndex: 28,
            width: 34,
            height: 34,
            borderRadius: '50%',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            backgroundColor: 'var(--ink-primary)',
            color: 'var(--ink-on-inverse)',
            boxShadow: 'var(--shadow-float)',
          }}
        >
          <ArrowDown size={15} />
          <span className="tape-tip-bubble">回到最新</span>
        </button>
      )}
    </section>
  );
};
