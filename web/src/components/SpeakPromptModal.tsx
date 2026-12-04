import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, Clock, Eye, EyeOff, RotateCw, Sparkles, X } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { useMeetingStore } from '../store/useMeetingStore';
import { fetchSpeakPromptViaBackend } from '../services/backendClient';
import { nativeBridge } from '../services/nativeBridge';
import { broadcastLocateToMain, broadcastOpenDocToMain, requestMirrorSnapshot } from '../services/windowSync';
import type { SpeakRelevantMark } from '../types/meeting';
import { formatDuration } from '../utils/format';
import { NativeDialog } from './NativeDialog';
import './speakPrompt.css';

function collectMarks(
  segments: ReturnType<typeof useMeetingStore.getState>['segments'],
  cards: ReturnType<typeof useMeetingStore.getState>['cards'],
  pins: ReturnType<typeof useMeetingStore.getState>['pinnedMoments']
): SpeakRelevantMark[] {
  const labels = { highlight: '已确认', question: '存疑', review: '回顾', todo: '待办' } as const;
  const marks: SpeakRelevantMark[] = segments.flatMap((segment) =>
    segment.annotations
      .filter((annotation) => !annotation.resolved)
      .map((annotation) => ({
        id: annotation.id,
        kind: annotation.kind,
        label: labels[annotation.kind],
        text: annotation.quote,
        segmentId: segment.id,
        timestampMs: segment.startMs,
      }))
  );
  const annotations = new Set(marks.map((mark) => mark.id));
  for (const card of cards) {
    if (card.status !== 'active' || (!card.userLocked && !card.annotationId) || (card.annotationId && annotations.has(card.annotationId))) {
      continue;
    }
    if (card.kind !== 'highlight' && card.kind !== 'question' && card.kind !== 'todo') continue;
    marks.push({
      id: card.cardId,
      kind: card.kind,
      label: labels[card.kind],
      text: card.title,
      segmentId: card.sourceSegmentIds[0],
      timestampMs: card.timestampMs,
      cardId: card.cardId,
    });
  }
  for (const pin of pins) {
    marks.push({
      id: pin.id,
      kind: 'pin',
      label: '重点时刻',
      text: pin.quote,
      segmentId: pin.primarySegmentId ?? pin.segmentIds[0],
      timestampMs: pin.pinTimeMs,
    });
  }
  return marks.sort((a, b) => (b.timestampMs ?? 0) - (a.timestampMs ?? 0));
}

const SECTION_ITEMS = [
  { id: 'answer', title: '建议回答' },
  { id: 'keywords', title: '关键词' },
  { id: 'comments', title: '个人评论' },
  { id: 'docs', title: '参考资料' },
  { id: 'highlights', title: '相关高亮' },
] as const;

type SectionId = (typeof SECTION_ITEMS)[number]['id'];

export function SpeakPromptModal({ standalone = false, boardInset = 0 }: { standalone?: boolean; boardInset?: number }) {
  const { promptOpen, promptIntent, segments, cards, pins, backendConnected, epoch, setPromptOpen } =
    useMeetingStore(
      useShallow((s) => {
        const visible = standalone || s.promptOpen;
        return {
          promptOpen: s.promptOpen,
          promptIntent: s.promptIntent,
          backendConnected: s.backendConnected,
          epoch: s.meetingEpoch,
          setPromptOpen: s.setPromptOpen,
          segments: visible ? s.segments : undefined,
          cards: visible ? s.cards : undefined,
          pins: visible ? s.pinnedMoments : undefined,
        };
      })
    );

  const { docs, promptSize } = useMeetingStore(
    useShallow((state) => ({ docs: state.docs, promptSize: state.privacy.promptTextSize }))
  );

  const [hiddenSections, setHidden] = useState<Set<SectionId>>(() => new Set());
  const [elapsed, setElapsed] = useState(0);
  const openedAt = useRef(0);
  const isOpen = standalone || promptOpen;

  useEffect(() => {
    if (!isOpen) return;
    const reset = () => {
      openedAt.current = performance.now();
      setElapsed(0);
    };
    reset();
    const timer = window.setInterval(
      () => setElapsed(Math.floor((performance.now() - openedAt.current) / 1000)),
      500
    );
    if (standalone) window.addEventListener('tape:prompt-opened', reset);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('tape:prompt-opened', reset);
    };
  }, [isOpen, standalone]);

  const comments = useMemo(
    () =>
      (segments ?? [])
        .flatMap((segment) =>
          (segment.comments ?? [])
            .filter((comment) => comment.kind !== 'correction')
            .map((comment) => ({ ...comment, segmentId: segment.id }))
        )
        .slice(-6)
        .reverse(),
    [segments]
  );

  const marks = useMemo(
    () => (segments && cards && pins ? collectMarks(segments, cards, pins) : []),
    [segments, cards, pins]
  );

  const [prompt, setPrompt] = useState<ReturnType<typeof useMeetingStore.getState>['speakPrompts'][number]>();
  const [loading, setLoading] = useState(false);
  const requestId = useRef(0);
  const generateRef = useRef<() => void>(() => {});

  async function generate() {
    const id = ++requestId.current;
    const state = useMeetingStore.getState();
    const recentSegments = state.segments
      .filter((segment) => segment.text.trim())
      .slice(-12)
      .map((segment) => ({
        id: segment.id,
        startMs: segment.startMs,
        speakerId: segment.speakerId,
        text: segment.text.slice(0, 500),
        speakerName: state.speakers[segment.speakerId]?.displayName ?? segment.speakerId,
      }));
    setPrompt(undefined);
    if (!state.backendConnected || !recentSegments.length) {
      setLoading(false);
      return;
    }
    setLoading(true);
    const frozenMarks = collectMarks(state.segments, state.cards, state.pinnedMoments).slice(0, 12).reverse();
    const frozenDocs = state.docs.slice(0, 6).map(({ id, title, excerpt }) => ({ id, title, excerpt }));
    const response = await fetchSpeakPromptViaBackend({
      intent: state.promptIntent,
      recentSegments,
      docs: frozenDocs,
      reviewQuotes: frozenMarks.filter(({ kind }) => kind === 'review').map(({ text }) => text),
      keyMarks: frozenMarks.map(({ id, kind, text, segmentId, cardId }) => ({
        id,
        kind,
        text: text.slice(0, 160),
        segmentId,
        cardId,
      })),
      offlineMode: state.privacy.offlineMode || !state.privacy.cloudProcessingEnabled,
    });
    if (id !== requestId.current || useMeetingStore.getState().meetingEpoch !== state.meetingEpoch) return;
    setLoading(false);
    const question = recentSegments.slice(-4).find((segment) => segment.id === response?.questionSegmentId);
    if (!response || response.degraded || !response.openingLine) return;
    const store = useMeetingStore.getState();
    store.setLiveSpeakPromptResult({
      ...response,
      triggerQuestion: question?.text || recentSegments.at(-1)?.text,
      frozenSegments: recentSegments,
      frozenDocs,
      frozenMarks,
    });
    setPrompt(useMeetingStore.getState().speakPrompts[0]);
  }
  generateRef.current = () => {
    void generate();
  };

  useEffect(() => {
    if ((standalone || promptOpen) && backendConnected) generateRef.current();
    return () => {
      requestId.current++;
    };
  }, [standalone, promptOpen, promptIntent, backendConnected, epoch]);

  useEffect(() => {
    if (!standalone) return;
    let fallbackTimer: number | undefined;
    let awaitingHydrate = false;

    const triggerOnce = () => {
      if (!awaitingHydrate) return;
      awaitingHydrate = false;
      window.clearTimeout(fallbackTimer);
      generateRef.current();
    };

    const onOpen = () => {
      awaitingHydrate = true;
      requestMirrorSnapshot();
      window.clearTimeout(fallbackTimer);
      // Event-driven: hydrate triggers immediately; fallback ensures generation even if main window is hidden/single-window
      fallbackTimer = window.setTimeout(triggerOnce, 320);
    };

    const onHydrated = () => {
      if (awaitingHydrate) triggerOnce();
    };

    window.addEventListener('tape:prompt-opened', onOpen);
    window.addEventListener('tape:mirror-hydrated', onHydrated);
    return () => {
      window.clearTimeout(fallbackTimer);
      window.removeEventListener('tape:prompt-opened', onOpen);
      window.removeEventListener('tape:mirror-hydrated', onHydrated);
    };
  }, [standalone]);

  useEffect(() => {
    if (!standalone) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        nativeBridge.togglePromptPanel();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [standalone]);

  if (!standalone && !promptOpen) return null;

  const isVisible = (id: SectionId) => !hiddenSections.has(id);
  const toggleSection = (id: SectionId) =>
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  function close() {
    if (standalone) nativeBridge.togglePromptPanel();
    else setPromptOpen(false);
  }

  function locate(segmentId?: string, docId?: string) {
    const state = useMeetingStore.getState();
    if (docId) {
      if (standalone) broadcastOpenDocToMain(docId);
      else state.openDocPreview(docId);
    } else if (segmentId) {
      if (standalone) broadcastLocateToMain(segmentId);
      else state.locateSegment(segmentId);
    }
    close();
  }

  const sheet = (
    <section
      className="tape-prompter"
      data-standalone={standalone || undefined}
      aria-label="提词浮窗"
      style={{ fontSize: promptSize ?? 14.5 }}
    >
      <header>
        <div className="tape-prompter-title-row">
          <Sparkles size={15} color="var(--accent-brick)" />
          <h1>提词</h1>
          <span className="tape-prompter-timer" aria-label="发言计时">
            <Clock size={12} />
            {formatDuration(elapsed)}
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <button
            type="button"
            className="tape-icon-button"
            aria-label="刷新提词"
            title="刷新提词"
            disabled={loading || !backendConnected}
            onClick={() => generateRef.current()}
          >
            <RotateCw size={14} />
          </button>
          <button
            autoFocus={!standalone}
            type="button"
            className="tape-icon-button"
            aria-label="关闭提词"
            title="关闭提词 (Esc)"
            onClick={close}
          >
            <X size={16} />
          </button>
        </div>
      </header>

      {/* 可独立关闭/开启各模块的清爽胶囊条 */}
      <div className="tape-prompter-section-bar" role="group" aria-label="显示模块开关">
        {SECTION_ITEMS.map(({ id, title }) => {
          const shown = isVisible(id);
          return (
            <button
              key={id}
              type="button"
              className="tape-prompter-pill"
              data-visible={shown}
              onClick={() => toggleSection(id)}
            >
              {shown ? <Eye size={11} /> : <EyeOff size={11} />}
              <span>{title}</span>
            </button>
          );
        })}
      </div>

      <div className="tape-prompter-body">
        {loading && <p className="tape-prompter-status" role="status">正在结合上下文与资料生成提词…</p>}

        {/* 关键词 */}
        {isVisible('keywords') && prompt && prompt.keywords.length > 0 && (
          <section className="tape-prompter-block">
            <div className="tape-prompter-block-head">
              <h2>关键词</h2>
              <button type="button" className="tape-icon-button" title="隐藏关键词" onClick={() => toggleSection('keywords')}>
                <X size={12} />
              </button>
            </div>
            <ul className="tape-prompter-cues">
              {prompt.keywords.map((word, index) => (
                <li key={index}>{word}</li>
              ))}
            </ul>
          </section>
        )}

        {/* 建议回答 */}
        {isVisible('answer') && prompt && (
          <section className="tape-prompter-block">
            <div className="tape-prompter-block-head">
              <h2>建议回答</h2>
              <button type="button" className="tape-icon-button" title="隐藏建议回答" onClick={() => toggleSection('answer')}>
                <X size={12} />
              </button>
            </div>
            {prompt.triggerQuestion && <p className="tape-prompter-question">针对：{prompt.triggerQuestion}</p>}
            <p className="tape-prompter-opening">{prompt.openingLine}</p>
            {prompt.detailedPoints.length > 0 && (
              <ul style={{ margin: '2px 0 0', paddingLeft: 18, color: 'var(--ink-secondary)', fontSize: '0.92em', lineHeight: 1.6 }}>
                {prompt.detailedPoints.map((point, index) => (
                  <li key={index}>{point}</li>
                ))}
              </ul>
            )}
            {prompt.citations.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 4 }}>
                {prompt.citations.map((citation) => (
                  <button
                    type="button"
                    key={citation.id}
                    className="tape-chip-btn"
                    style={{ background: 'var(--bg-subtle)' }}
                    onClick={() => locate(citation.segmentId, citation.docId)}
                  >
                    {citation.label}
                    <ArrowUpRight size={12} />
                  </button>
                ))}
              </div>
            )}
          </section>
        )}

        {/* 个人评论 */}
        {isVisible('comments') && comments.length > 0 && (
          <section className="tape-prompter-block">
            <div className="tape-prompter-block-head">
              <h2>个人评论</h2>
              <button type="button" className="tape-icon-button" title="隐藏个人评论" onClick={() => toggleSection('comments')}>
                <X size={12} />
              </button>
            </div>
            <ul className="tape-prompter-list">
              {comments.map((comment) => (
                <li key={comment.id}>
                  <button type="button" onClick={() => locate(comment.segmentId)}>
                    <span>{comment.text}</span>
                    <ArrowUpRight size={13} color="var(--ink-muted)" />
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* 参考资料 */}
        {isVisible('docs') && docs.length > 0 && (
          <section className="tape-prompter-block">
            <div className="tape-prompter-block-head">
              <h2>参考资料</h2>
              <button type="button" className="tape-icon-button" title="隐藏参考资料" onClick={() => toggleSection('docs')}>
                <X size={12} />
              </button>
            </div>
            <ul className="tape-prompter-list">
              {docs.map((doc) => (
                <li key={doc.id}>
                  <button type="button" onClick={() => locate(undefined, doc.id)}>
                    <span>{doc.title}</span>
                    <ArrowUpRight size={13} color="var(--ink-muted)" />
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* 相关高亮 */}
        {isVisible('highlights') && marks.length > 0 && (
          <section className="tape-prompter-block">
            <div className="tape-prompter-block-head">
              <h2>相关高亮</h2>
              <button type="button" className="tape-icon-button" title="隐藏相关高亮" onClick={() => toggleSection('highlights')}>
                <X size={12} />
              </button>
            </div>
            <ul className="tape-prompter-list">
              {marks.slice(0, 6).map((mark) => (
                <li key={mark.id}>
                  <button
                    type="button"
                    data-kind={mark.kind}
                    disabled={!mark.segmentId}
                    onClick={() => locate(mark.segmentId)}
                  >
                    <small>{mark.label}</small>
                    <span>{mark.text}</span>
                    <ArrowUpRight size={13} color="var(--ink-muted)" />
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}

        {!loading && !prompt && comments.length === 0 && docs.length === 0 && marks.length === 0 && (
          <p className="tape-prompter-status">暂无提词内容，会议发言进行中会自动结合上下文生成建议。</p>
        )}
      </div>
    </section>
  );

  return standalone ? (
    sheet
  ) : (
    <NativeDialog
      aria-label="提词"
      className="tape-prompt-dialog"
      onDismiss={close}
      style={{
        insetInlineStart: `${boardInset}%`,
        inlineSize: `min(740px, calc(${100 - boardInset}vw - 32px))`,
      }}
    >
      {sheet}
    </NativeDialog>
  );
}
