import { useEffect, useState } from 'react';
import {
  ArrowRight,
  Check,
  CheckCircle2,
  Coins,
  Loader2,
  MapPin,
  RefreshCw,
  Sparkles,
  X,
} from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { useMeetingStore } from '../store/useMeetingStore';
import { listMeetingUsage, runMeetingReview } from '../services/meetingSnapshots';
import { meetingBoard } from '../utils/meetingBoard';
import { formatDuration } from '../utils/format';
import { NativeDialog } from './NativeDialog';

export function MeetingReview() {
  const {
    open,
    setOpen,
    status,
    finalized,
    viewingArchive,
    connected,
    meetingId,
    meetingTitle,
    elapsedSeconds,
    items,
    running,
    message,
    segments,
    speakers,
    cards,
    topics,
    customLinks,
    boardRegions,
    boardChanges,
    boardReviewText,
  } = useMeetingStore(
    useShallow((state) => ({
      open: state.reviewModalOpen,
      setOpen: state.setReviewModalOpen,
      status: state.sessionStatus,
      finalized: state.sessionFinalized,
      viewingArchive: state.viewingArchive,
      connected: state.backendConnected,
      meetingId: state.meetingId,
      meetingTitle: state.meetingTitle,
      elapsedSeconds: state.elapsedSeconds,
      items: state.reviewItems,
      running: state.reviewRunning,
      message: state.reviewMessage,
      segments: state.segments,
      speakers: state.speakers,
      cards: state.cards,
      topics: state.topics,
      customLinks: state.customLinks,
      boardRegions: state.boardRegions,
      boardChanges: state.boardChanges,
      boardReviewText: state.boardReviewText,
    }))
  );

  const [usage, setUsage] = useState<Awaited<ReturnType<typeof listMeetingUsage>>>();

  useEffect(() => {
    if (!open || !meetingId || !connected) return;
    let current = true;
    void listMeetingUsage(meetingId)
      .then((result) => {
        if (current) setUsage(result);
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [open, meetingId, connected, running]);

  if (!open || status !== 'ended' || (!finalized && !viewingArchive)) return null;

  const pendingCorrections = segments.flatMap((segment) =>
    (segment.comments ?? [])
      .filter((comment) => comment.kind === 'correction' && comment.status !== 'applied')
      .map((comment) => ({ segment, comment }))
  );
  const pending = items.filter((item) => item.status === 'pending');
  const totalPending = pending.length + pendingCorrections.length;

  const boardNodeCount = meetingBoard({
    topics,
    cards,
    customLinks,
    boardRegions,
    boardChanges,
    boardReviewText,
    segments,
  }).nodes.length;

  const speakerCount = new Set(segments.map((s) => s.speakerId).filter((id) => id && id !== 'spk_pending')).size;

  const currentStep: 1 | 2 | 3 = running ? 1 : totalPending > 0 ? 2 : 3;

  function acceptAll() {
    const store = useMeetingStore.getState();
    for (const item of pending) {
      store.resolveReviewItem(item.id, true);
    }
    for (const { comment } of pendingCorrections) {
      if (comment.status === 'review' && comment.proposal?.replacement) {
        store.resolveCorrection(comment.id, true);
      }
    }
  }

  function skipAll() {
    const store = useMeetingStore.getState();
    for (const item of pending) {
      store.resolveReviewItem(item.id, false);
    }
  }

  function locateAndClose(kind: 'node' | 'segment', target: string) {
    setOpen(false);
    const store = useMeetingStore.getState();
    if (kind === 'node') store.locateBoardNode(target);
    else store.locateSegment(target);
  }

  function proceedToExport() {
    setOpen(false);
    useMeetingStore.getState().setExportModalOpen(true);
  }

  return (
    <NativeDialog
      aria-label="会后复核与归档"
      className="tape-review-dialog"
      onDismiss={() => setOpen(false)}
    >
      <header className="tape-review-dialog-header">
        <div className="tape-review-dialog-title">
          <div className="tape-review-title-row">
            <Sparkles size={15} color="var(--accent-brick)" />
            <h2>会后复核</h2>
            <span className="tape-review-meeting-meta">
              {meetingTitle} · {formatDuration(elapsedSeconds)} · {segments.length} 句
            </span>
          </div>
          <ol className="tape-review-steps" aria-label="会后处理流程">
            <li data-state={currentStep > 1 ? 'done' : 'active'}>
              <span className="tape-review-step-num">1</span>
              <span>整体复核</span>
            </li>
            <li className="tape-review-step-sep" aria-hidden="true" />
            <li data-state={currentStep > 2 ? 'done' : currentStep === 2 ? 'active' : 'idle'}>
              <span className="tape-review-step-num">2</span>
              <span>确认修订{totalPending > 0 ? ` (${totalPending})` : ''}</span>
            </li>
            <li className="tape-review-step-sep" aria-hidden="true" />
            <li data-state={currentStep === 3 ? 'active' : 'idle'}>
              <span className="tape-review-step-num">3</span>
              <span>导出与归档</span>
            </li>
          </ol>
        </div>
        <button
          type="button"
          className="tape-icon-button"
          aria-label="关闭会后复核"
          onClick={() => setOpen(false)}
        >
          <X size={16} />
        </button>
      </header>

      <div className="tape-review-dialog-body">
        {running ? (
          <div className="tape-review-loading">
            <Loader2 size={22} className="tape-spin" color="var(--accent-brick)" />
            <div className="tape-review-loading-title">AI 正在整体复核录音、文稿与白板…</div>
            <p className="tape-review-loading-sub">
              核对易错词、发言人归属与未处理纠错，完成后将在此汇总。你也可以先返回工作区查看。
            </p>
          </div>
        ) : (
          <>
            <div className="tape-review-toolbar">
              <div className="tape-review-status-text" role="status">
                {totalPending > 0
                  ? `发现 ${totalPending} 项可确认修订`
                  : message || '复核已完成，文稿与白板已整理就绪'}
              </div>
              <div className="tape-review-toolbar-actions">
                {usage && (
                  <span className="tape-review-token-chip" title="本场云端模型 Token 消耗">
                    <Coins size={12} color="var(--accent-amber)" />
                    {usage.reportedCalls ? `${usage.reportedTokens.toLocaleString()} tokens` : '0 tokens'}
                  </span>
                )}
                {pending.length > 0 && (
                  <>
                    <button type="button" className="tape-quiet-button" onClick={skipAll}>
                      全部略过
                    </button>
                    <button type="button" className="tape-control-button" onClick={acceptAll}>
                      <Check size={12} />
                      全部接受
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="tape-quiet-button"
                  disabled={!connected}
                  onClick={() => void runMeetingReview()}
                  title="重新运行整体复核"
                >
                  <RefreshCw size={12} />
                  重检
                </button>
              </div>
            </div>

            {totalPending === 0 ? (
              <div className="tape-review-empty">
                <CheckCircle2 size={26} color="var(--accent-sage)" strokeWidth={1.75} />
                <div className="tape-review-empty-title">所有内容均已核对完成</div>
                <p className="tape-review-empty-sub">
                  共整理 {segments.length} 条转录、{speakerCount || 1} 位发言人、{boardNodeCount} 个白板节点。
                  可直接导出结构化纪要与完整白板图片，或返回工作区继续微调。
                </p>
              </div>
            ) : (
              <div className="tape-review-list">
                {pending.map((item) => (
                  <article key={item.id} className="tape-review-card">
                    <div className="tape-review-card-head">
                      <span className="tape-file-badge" data-persistent="true">
                        {item.kind === 'transcript' ? '文稿纠错' : item.kind === 'node' ? '白板节点' : '发言人校正'}
                      </span>
                      <button
                        type="button"
                        className="tape-quiet-button"
                        style={{ minBlockSize: 24, padding: '2px 7px', fontSize: 11.5 }}
                        onClick={() => locateAndClose(item.kind === 'node' ? 'node' : 'segment', item.target)}
                      >
                        <MapPin size={11} />
                        定位查看
                      </button>
                    </div>
                    <div className="tape-review-diff">
                      <del>{item.kind === 'speaker' ? speakers[item.before]?.displayName ?? item.before : item.before}</del>
                      <ins>{item.kind === 'speaker' ? speakers[item.after]?.displayName ?? item.after : item.after}</ins>
                    </div>
                    <div className="tape-review-actions">
                      <button
                        type="button"
                        className="tape-control-button"
                        onClick={() => useMeetingStore.getState().resolveReviewItem(item.id, true)}
                      >
                        <Check size={12} />
                        接受
                      </button>
                      <button
                        type="button"
                        className="tape-quiet-button"
                        onClick={() => useMeetingStore.getState().resolveReviewItem(item.id, false)}
                      >
                        略过
                      </button>
                    </div>
                  </article>
                ))}

                {pendingCorrections.map(({ segment, comment }) => (
                  <article key={comment.id} className="tape-review-card">
                    <div className="tape-review-card-head">
                      <span className="tape-file-badge">人工纠错</span>
                      <button
                        type="button"
                        className="tape-quiet-button"
                        style={{ minBlockSize: 24, padding: '2px 7px', fontSize: 11.5 }}
                        onClick={() => locateAndClose('segment', segment.id)}
                      >
                        <MapPin size={11} />
                        定位查看
                      </button>
                    </div>
                    <div className="tape-review-diff">
                      <del>{comment.quote}</del>
                      {comment.proposal?.replacement ? (
                        <ins>{comment.proposal.replacement}</ins>
                      ) : (
                        <span style={{ color: 'var(--ink-secondary)' }}>{comment.text}</span>
                      )}
                    </div>
                    {comment.status === 'review' && (
                      <div className="tape-review-actions">
                        <button
                          type="button"
                          className="tape-control-button"
                          disabled={!comment.proposal?.replacement}
                          onClick={() => useMeetingStore.getState().resolveCorrection(comment.id, true)}
                        >
                          <Check size={12} />
                          接受纠错
                        </button>
                        <button
                          type="button"
                          className="tape-quiet-button"
                          onClick={() => useMeetingStore.getState().resolveCorrection(comment.id, false)}
                        >
                          继续纠错
                        </button>
                      </div>
                    )}
                  </article>
                ))}
              </div>
            )}
          </>
        )}
      </div>

      <footer className="tape-review-dialog-footer">
        <button type="button" className="tape-quiet-button" onClick={() => setOpen(false)}>
          {running ? '后台运行，先回工作区' : '返回工作区微调'}
        </button>
        <button
          type="button"
          className="tape-control-button tape-settings-primary"
          onClick={proceedToExport}
        >
          <span>导出纪要与完整白板</span>
          <ArrowRight size={13} />
        </button>
      </footer>
    </NativeDialog>
  );
}
