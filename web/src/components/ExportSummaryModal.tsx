import React, { useEffect, useMemo, useState } from 'react';
import {
  Archive,
  Check,
  Coins,
  Copy,
  Download,
  Eye,
  EyeOff,
  FileText,
  Image as ImageIcon,
  Volume2,
  X,
} from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { useMeetingStore } from '../store/useMeetingStore';
import { listMeetingRecordings, listMeetingUsage, meetingSnapshot } from '../services/meetingSnapshots';
import { saveArchiveViaBackend } from '../services/backendClient';
import { formatMs } from '../utils/format';
import { meetingBoard } from '../utils/meetingBoard';
import { projectBoardCards } from '../utils/meetingProjection';
import { renderMeetingBoard } from '../utils/exportMeetingBoard';
import { NativeDialog } from './NativeDialog';

type ExportTab = 'markdown' | 'board' | 'audio';

export const ExportSummaryModal: React.FC = () => {
  const {
    exportModalOpen,
    setExportModalOpen,
    meetingTitle,
    meetingId,
    topics,
    cards,
    segments,
    speakers,
    privacy,
    isLiveSession,
    sessionFinalized,
    sessionStatus,
    backendConnected,
  } = useMeetingStore(
    useShallow((s) => ({
      exportModalOpen: s.exportModalOpen,
      setExportModalOpen: s.setExportModalOpen,
      meetingTitle: s.meetingTitle,
      meetingId: s.meetingId,
      topics: s.topics,
      cards: s.cards,
      segments: s.segments,
      speakers: s.speakers,
      privacy: s.privacy,
      isLiveSession: s.isLiveSession,
      sessionFinalized: s.sessionFinalized,
      sessionStatus: s.sessionStatus,
      backendConnected: s.backendConnected,
    }))
  );

  const boardState = useMeetingStore(
    useShallow((state) => ({
      boardChanges: state.boardChanges,
      boardReviewText: state.boardReviewText,
      boardRegions: state.boardRegions,
      customLinks: state.customLinks,
      qaReplies: state.qaReplies,
    }))
  );

  const board = useMemo(
    () => meetingBoard({ topics, cards, segments, ...boardState }),
    [topics, cards, segments, boardState]
  );

  const [activeTab, setActiveTab] = useState<ExportTab>('markdown');
  const [recordings, setRecordings] = useState<Awaited<ReturnType<typeof listMeetingRecordings>>>([]);
  const [usage, setUsage] = useState<Awaited<ReturnType<typeof listMeetingUsage>>>();
  const [includePrivateHighlights, setIncludePrivateHighlights] = useState(false);
  const [includePersonalReview, setIncludePersonalReview] = useState(false);
  const [previewUrl, setPreviewUrl] = useState('');
  const [copied, setCopied] = useState(false);
  const [savingArchive, setSavingArchive] = useState(false);
  const [savedArchiveMsg, setSavedArchiveMsg] = useState<string | null>(null);

  useEffect(() => {
    setRecordings([]);
    setUsage(undefined);
    let current = true;
    if (meetingId && exportModalOpen && backendConnected) {
      void listMeetingRecordings(meetingId)
        .then((items) => {
          if (current) setRecordings(items);
        })
        .catch(() => {});
      void listMeetingUsage(meetingId)
        .then((res) => {
          if (current) setUsage(res);
        })
        .catch(() => {});
    }
    return () => {
      current = false;
    };
  }, [meetingId, exportModalOpen, sessionFinalized, backendConnected]);

  useEffect(() => {
    setIncludePrivateHighlights(false);
    setIncludePersonalReview(false);
    setActiveTab('markdown');
    setSavedArchiveMsg(null);
  }, [meetingId, exportModalOpen]);

  useEffect(() => {
    setPreviewUrl('');
    if (!exportModalOpen) return;
    let stale = false;
    let url = '';
    const repliesRoot = 'export-private-qa';
    const replies =
      includePrivateHighlights && boardState.qaReplies.length
        ? [
            {
              id: repliesRoot,
              text: '个人问答',
              order: Number.MAX_SAFE_INTEGER,
              parentId: null,
              visibility: 'private' as const,
              sourceSegmentIds: [],
            },
            ...boardState.qaReplies
              .slice()
              .reverse()
              .map((reply, index) => ({
                id: `export-private-reply:${reply.id}`,
                text: `${reply.question}\n${reply.answer}`,
                order: index,
                parentId: repliesRoot,
                visibility: 'private' as const,
                sourceSegmentIds: [reply.segmentId],
              })),
          ]
        : [];
    void renderMeetingBoard(
      [...board.nodes, ...replies],
      board.edges,
      segments,
      includePrivateHighlights,
      privacy.boardTextSize
    )
      .then((blob) => {
        if (stale) return;
        url = URL.createObjectURL(blob);
        setPreviewUrl(url);
      })
      .catch(() => {});
    return () => {
      stale = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [exportModalOpen, board, boardState.qaReplies, segments, includePrivateHighlights, privacy.boardTextSize]);

  const markdown = useMemo(() => {
    const lines: string[] = [];
    lines.push(`# ${meetingTitle}`);
    lines.push(`> 导出时间：${new Date().toLocaleString('zh-CN')}`);
    lines.push('');

    const appendDetails = (details?: string[]) => {
      if (!details || details.length === 0) return;
      details.forEach((det) => lines.push(`  - ${det}`));
    };

    const renderCardGroup = (topicCards: typeof cards) => {
      const { decisions, todos, openItems, proposals, highlights } = projectBoardCards(topicCards, {
        includePrivate: includePrivateHighlights,
      });

      if (decisions.length > 0) {
        lines.push('### 已确认决定');
        decisions.forEach((d) => {
          const spk = d.speakerId ? speakers[d.speakerId]?.displayName : '';
          lines.push(`- **${d.title}**（${formatMs(d.timestampMs)}${spk ? ` · ${spk}` : ''}）：${d.body}`);
          appendDetails(d.details);
        });
        lines.push('');
      }

      if (todos.length > 0) {
        lines.push('### 行动项');
        todos.forEach((t) => {
          const spk = t.speakerId ? speakers[t.speakerId]?.displayName : '待指定负责人';
          const box = t.status === 'resolved' ? '[x]' : '[ ]';
          lines.push(`- ${box} ${t.title} — ${t.body}（${spk} · ${formatMs(t.timestampMs)}）`);
          appendDetails(t.details);
        });
        lines.push('');
      }

      if (openItems.length > 0) {
        lines.push('### 存疑与待确认');
        openItems.forEach((o) => {
          lines.push(`- ${o.title}（${formatMs(o.timestampMs)}）：${o.body}`);
          appendDetails(o.details);
        });
        lines.push('');
      }

      if (proposals.length > 0) {
        lines.push('### 讨论要点');
        proposals.forEach((p) => {
          const spk = p.speakerId ? speakers[p.speakerId]?.displayName : '';
          lines.push(`- ${p.title}（${formatMs(p.timestampMs)}${spk ? ` · ${spk}` : ''}）：${p.body}`);
          appendDetails(p.details);
        });
        lines.push('');
      }

      if (highlights.length > 0 && includePrivateHighlights) {
        lines.push('### 个人重点摘录');
        highlights.forEach((h) => {
          lines.push(`- ★ ${h.body}（${formatMs(h.timestampMs)}）`);
          appendDetails(h.details);
        });
        lines.push('');
      }
    };

    const topicIdSet = new Set(topics.map((t) => t.topicId));
    topics.forEach((topic, idx) => {
      const timeStr = topic.timeRanges.map((r) => formatMs(r.startMs)).join(' / ');
      lines.push(`## 议题 ${idx + 1}：${topic.title}（${timeStr}）`);
      lines.push('');
      renderCardGroup(cards.filter((c) => c.topicId === topic.topicId));
    });

    const orphanCards = cards.filter((c) => !topicIdSet.has(c.topicId));
    if (orphanCards.length > 0) {
      lines.push('## 其他要点', '');
      renderCardGroup(orphanCards);
    }

    if (!topics.length && !cards.length) {
      lines.push('## 转录摘录', '');
      for (const segment of segments.filter((entry) => entry.status !== 'partial')) {
        lines.push(`- ${formatMs(segment.startMs)} · ${speakers[segment.speakerId]?.displayName ?? '发言人'} · ${segment.text}`);
      }
      lines.push('');
    }

    if (includePrivateHighlights && boardState.qaReplies.length) {
      lines.push('## 个人划词问答', '');
      for (const reply of boardState.qaReplies) {
        lines.push(`- **${reply.question}**：${reply.answer}`);
      }
      lines.push('');
    }

    if (includePersonalReview) {
      const reviewItems = segments.flatMap((s) =>
        s.annotations.filter((a) => a.kind === 'review').map((a) => ({ seg: s, ann: a }))
      );
      if (reviewItems.length > 0) {
        lines.push('## 个人待回顾清单');
        reviewItems.forEach(({ seg, ann }) => lines.push(`- [ ] “${ann.quote}”（${formatMs(seg.startMs)}）`));
        lines.push('');
      }
    }

    return lines.join('\n');
  }, [
    meetingTitle,
    topics,
    cards,
    segments,
    speakers,
    boardState.qaReplies,
    includePrivateHighlights,
    includePersonalReview,
  ]);

  if (!exportModalOpen) return null;

  const handleCopy = async () => {
    await navigator.clipboard.writeText(markdown);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };

  const handleDownloadMd = () => {
    const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${meetingTitle.replace(/\s+/g, '_')}.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleDownloadPng = () => {
    if (!previewUrl) return;
    const a = document.createElement('a');
    a.href = previewUrl;
    a.download = `${meetingTitle.replace(/\s+/g, '_')}-白板.png`;
    a.click();
  };

  const handleSaveArchive = async () => {
    const st = useMeetingStore.getState();
    const sessionData = meetingSnapshot(st);
    setSavingArchive(true);
    setSavedArchiveMsg(null);
    try {
      if (st.backendConnected) {
        const boardPng = previewUrl
          ? await fetch(previewUrl)
              .then((response) => response.blob())
              .then(
                (blob) =>
                  new Promise<string>((resolve, reject) => {
                    const reader = new FileReader();
                    reader.onload = () => resolve(String(reader.result).split(',')[1]);
                    reader.onerror = () => reject(reader.error);
                    reader.readAsDataURL(blob);
                  })
              )
          : undefined;
        const res = await saveArchiveViaBackend({
          archiveDir: st.privacy.archiveDir,
          format: st.privacy.archiveFormat ?? 'zip',
          meetingTitle: st.meetingTitle,
          markdown,
          sessionData,
          boardPng,
        });
        setSavedArchiveMsg(`已保存完整归档：${res.savedPath}`);
        st.setToastMessage(`已保存完整会议归档（含纪要与白板图片）`);
      } else {
        const blob = new Blob([JSON.stringify(sessionData, null, 2)], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${meetingTitle.replace(/\s+/g, '_')}.tape.json`;
        a.click();
        URL.revokeObjectURL(url);
        setSavedArchiveMsg('已下载可还原的会议归档文件 (.tape.json)');
      }
    } catch (err: unknown) {
      setSavedArchiveMsg(err instanceof Error ? err.message : '归档保存失败');
    } finally {
      setSavingArchive(false);
    }
  };

  const waitingFinalize = isLiveSession && !sessionFinalized;

  return (
    <NativeDialog aria-label="会议纪要与导出" className="tape-export-dialog" onDismiss={() => setExportModalOpen(false)}>
      {/* 1. 干净固定的顶部标题栏 */}
      <header
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          padding: '14px 20px',
          borderBottom: '1px solid var(--border-hairline)',
          background: 'var(--bg-card)',
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <h3 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>会议纪要与导出</h3>
          {isLiveSession && sessionStatus === 'ended' && (
            <span className="tape-file-badge" data-persistent={sessionFinalized}>
              {sessionFinalized ? '尾句已定稿' : '尾句同步中…'}
            </span>
          )}
          {usage && (
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                fontSize: 12,
                color: 'var(--ink-muted)',
              }}
            >
              <Coins size={12} color="var(--accent-amber)" />
              云端 Token：{usage.reportedCalls ? usage.reportedTokens.toLocaleString() : '0'}
            </span>
          )}
        </div>
        <button
          type="button"
          autoFocus
          className="tape-icon-button"
          aria-label="关闭导出弹窗"
          onClick={() => setExportModalOpen(false)}
        >
          <X size={16} />
        </button>
      </header>

      {/* 2. 分段标签 + 可见性控制条 */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          flexWrap: 'wrap',
          padding: '10px 20px',
          background: 'var(--bg-paper)',
          borderBottom: '1px solid var(--border-hairline)',
          flexShrink: 0,
        }}
      >
        <div className="tape-settings-choice" role="tablist">
          <button
            type="button"
            role="tab"
            aria-pressed={activeTab === 'markdown'}
            onClick={() => setActiveTab('markdown')}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
          >
            <FileText size={13} />
            会议纪要
          </button>
          <button
            type="button"
            role="tab"
            aria-pressed={activeTab === 'board'}
            onClick={() => setActiveTab('board')}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
          >
            <ImageIcon size={13} />
            完整白板图片
          </button>
          {recordings.length > 0 && (
            <button
              type="button"
              role="tab"
              aria-pressed={activeTab === 'audio'}
              onClick={() => setActiveTab('audio')}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
            >
              <Volume2 size={13} />
              会议录音 ({recordings.length})
            </button>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap', fontSize: 12.5 }}>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer', color: 'var(--ink-secondary)' }}>
            <input
              type="checkbox"
              checked={includePrivateHighlights}
              onChange={(e) => setIncludePrivateHighlights(e.target.checked)}
            />
            {includePrivateHighlights ? <Eye size={13} color="var(--accent-brick)" /> : <EyeOff size={13} color="var(--ink-faint)" />}
            <span>包含个人评论与问答</span>
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer', color: 'var(--ink-secondary)' }}>
            <input
              type="checkbox"
              checked={includePersonalReview}
              onChange={(e) => setIncludePersonalReview(e.target.checked)}
            />
            <span>附带回顾清单</span>
          </label>
        </div>
      </div>

      {/* 3. 主内容区 */}
      <div style={{ flex: 1, minHeight: 0, overflow: 'auto', background: 'var(--bg-paper)' }}>
        {activeTab === 'markdown' && (
          <pre
            style={{
              margin: 0,
              padding: '18px 22px',
              fontFamily: 'var(--font-mono)',
              fontSize: 12.5,
              lineHeight: 1.7,
              whiteSpace: 'pre-wrap',
              color: 'var(--ink-primary)',
            }}
          >
            {markdown}
          </pre>
        )}

        {activeTab === 'board' && (
          <div style={{ padding: 20, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12 }}>
            {previewUrl ? (
              <img
                src={previewUrl}
                alt="完整白板预览"
                style={{
                  maxWidth: '100%',
                  borderRadius: 'var(--radius-md)',
                  border: '1px solid var(--border-hairline)',
                  boxShadow: 'var(--shadow-paper)',
                }}
              />
            ) : (
              <p className="tape-state-line">正在渲染完整白板图片…</p>
            )}
          </div>
        )}

        {activeTab === 'audio' && (
          <div style={{ padding: 20, display: 'grid', gap: 10 }}>
            {recordings.map(([url, timestamp, track]) => (
              <div
                key={url}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                  padding: '10px 14px',
                  borderRadius: 'var(--radius-md)',
                  background: 'var(--bg-card)',
                  border: '1px solid var(--border-hairline)',
                }}
              >
                <span style={{ fontSize: 12.5, fontWeight: 500 }}>
                  {formatMs(timestamp)} · {track}
                </span>
                <audio controls preload="none" src={url} style={{ height: 34 }} />
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 4. 底部操作栏 */}
      <footer
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: 10,
          flexWrap: 'wrap',
          padding: '12px 20px',
          borderTop: '1px solid var(--border-hairline)',
          background: 'var(--bg-card)',
          flexShrink: 0,
        }}
      >
        <div style={{ fontSize: 12, color: savedArchiveMsg?.includes('失败') ? 'var(--text-danger)' : 'var(--accent-sage)' }}>
          {savedArchiveMsg || '支持一键导出纪要、完整白板 PNG 或保存可续录会议归档'}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <button type="button" className="tape-control-button" disabled={waitingFinalize} onClick={handleCopy}>
            {copied ? <Check size={13} color="var(--accent-sage)" /> : <Copy size={13} />}
            {copied ? '已复制' : '复制纪要'}
          </button>
          <button type="button" className="tape-control-button" disabled={!previewUrl} onClick={handleDownloadPng}>
            <ImageIcon size={13} />
            下载白板 PNG
          </button>
          <button
            type="button"
            className="tape-control-button"
            disabled={savingArchive || waitingFinalize}
            onClick={handleSaveArchive}
          >
            <Archive size={13} />
            {savingArchive ? '归档中…' : '保存归档'}
          </button>
          <button
            type="button"
            className="tape-control-button tape-settings-primary"
            disabled={waitingFinalize}
            onClick={handleDownloadMd}
          >
            <Download size={13} />
            导出 .md
          </button>
        </div>
      </footer>
    </NativeDialog>
  );
};
