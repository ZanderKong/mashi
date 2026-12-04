import React, { useMemo, useState } from 'react';
import {
  ArrowUpLeft,
  Bookmark,
  Check,
  CheckSquare,
  HelpCircle,
  Highlighter,
  Pin,
  Plus,
  ThumbsUp,
  Trash2,
} from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { useMeetingStore } from '../store/useMeetingStore';
import { BoardCard, BoardCardKind, BoardFontScale } from '../types/meeting';
import { formatMs } from '../utils/format';
import { projectBoardCards } from '../utils/meetingProjection';

const cleanTitle = (title: string) =>
  title.replace(/^(?:[★●○☐?⇄✦]\s*)?[^·]{1,8}·\s*/, '').trim() || title;

export const FONT_SCALE_TOKENS: Record<
  BoardFontScale,
  {
    topic: number;
    card: number;
    detail: number;
    transcript: number;
    translation: number;
    label: string;
  }
> = {
  compact: { topic: 14, card: 13, detail: 12, transcript: 14, translation: 12.5, label: '紧凑' },
  standard: { topic: 15.5, card: 14.5, detail: 13, transcript: 15, translation: 13.5, label: '标准' },
  comfortable: { topic: 16.5, card: 15.5, detail: 14, transcript: 16.5, translation: 14.5, label: '舒适' },
  large: { topic: 18, card: 17, detail: 15, transcript: 18, translation: 15.5, label: '大字' },
};

type FilterTab = 'all' | 'decision' | 'todo' | 'question' | 'highlight';

interface KeyItemsDocumentViewProps {
  compact?: boolean;
  onLocateFromDoc?: (segmentId: string, relatedIds?: string[]) => void;
}

/**
 * 重点摘要文稿视图（独立于脑图主线）：
 * - 实时聚合所有「已确认」「待办」「待确认/疑问」「重点高亮」及「会中回顾/草稿」
 * - 出版物式纸面文稿排版，支持勾选销项、一键转为已确认、点击定位左侧原话、顺手新增
 */
export const KeyItemsDocumentView: React.FC<KeyItemsDocumentViewProps> = ({
  compact = false,
  onLocateFromDoc,
}) => {
  const {
    cards,
    topics,
    segments,
    speakers,
    draftNotes,
    pinnedMoments,
    privacy,
    locateSegment,
    toggleCardResolved,
    toggleCardTag,
    deleteBoardCard,
    addBoardCardWithId,
    addDraftNote,
    deleteDraftNote,
    removePinnedMoment,
  } = useMeetingStore(
    useShallow((s) => ({
      cards: s.cards,
      topics: s.topics,
      segments: s.segments,
      speakers: s.speakers,
      draftNotes: s.draftNotes,
      pinnedMoments: s.pinnedMoments,
      privacy: s.privacy,
      locateSegment: s.locateSegment,
      toggleCardResolved: s.toggleCardResolved,
      toggleCardTag: s.toggleCardTag,
      deleteBoardCard: s.deleteBoardCard,
      addBoardCardWithId: s.addBoardCardWithId,
      addDraftNote: s.addDraftNote,
      deleteDraftNote: s.deleteDraftNote,
      removePinnedMoment: s.removePinnedMoment,
    }))
  );

  const [filter, setFilter] = useState<FilterTab>('all');
  const [addingKind, setAddingKind] = useState<BoardCardKind | 'draft' | null>(null);
  const [draftText, setDraftText] = useState('');

  const fs = FONT_SCALE_TOKENS[privacy.fontScale ?? 'standard'];

  const topicMap = useMemo(() => new Map(topics.map((t) => [t.topicId, t.title])), [topics]);

  const groups = useMemo(() => {
    const projected = projectBoardCards(cards, { includePrivate: true });
    return {
      decision: projected.decisions,
      todo: projected.todos,
      question: projected.openItems,
      highlight: projected.highlights,
    };
  }, [cards]);

  const reviewItems = useMemo(
    () =>
      segments.flatMap((seg) =>
        seg.annotations
          .filter((a) => a.kind === 'review')
          .map((a) => ({ id: a.id, segmentId: seg.id, startMs: seg.startMs, quote: a.quote }))
      ),
    [segments]
  );

  const handleJump = (segId: string, related?: string[]) => {
    if (onLocateFromDoc) {
      onLocateFromDoc(segId, related);
    } else {
      locateSegment(segId, related);
    }
  };

  const submitAdd = (kind: BoardCardKind | 'draft') => {
    const trimmed = draftText.trim();
    if (!trimmed) {
      setAddingKind(null);
      return;
    }
    if (kind === 'draft') {
      addDraftNote(trimmed);
    } else {
      addBoardCardWithId(topics[0]?.topicId ?? 'live_topic_1', trimmed, { kind });
    }
    setDraftText('');
    setAddingKind(null);
  };

  const renderSection = (params: {
    key: FilterTab;
    title: string;
    subtitle?: string;
    accentColor: string;
    softBg: string;
    icon: React.ReactNode;
    items: BoardCard[];
    addKind: BoardCardKind;
    emptyHint: string;
  }) => {
    if (filter !== 'all' && filter !== params.key) return null;
    return (
      <section style={{ marginBottom: compact ? 20 : 26 }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            paddingBottom: 7,
            marginBottom: 10,
            borderBottom: '1px solid var(--border-hairline)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
            <span style={{ color: params.accentColor, display: 'inline-flex' }}>{params.icon}</span>
            <h4
              style={{
                margin: 0,
                fontFamily: 'var(--font-serif)',
                fontSize: fs.topic,
                fontWeight: 600,
                color: 'var(--ink-primary)',
              }}
            >
              {params.title}
            </h4>
            <span
              className="tabular-nums"
              style={{
                fontFamily: 'var(--font-mono)',
                fontSize: 11.5,
                padding: '1px 7px',
                borderRadius: 99,
                backgroundColor: params.items.length > 0 ? params.softBg : 'var(--bg-subtle)',
                color: params.items.length > 0 ? params.accentColor : 'var(--ink-muted)',
                fontWeight: 600,
              }}
            >
              {params.items.length}
            </span>
            {params.subtitle && (
              <span style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>{params.subtitle}</span>
            )}
          </div>

          <button
            className="tape-board-micro-btn"
            onClick={() => {
              setAddingKind(params.addKind);
              setDraftText('');
            }}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 3,
              padding: '3px 8px',
              borderRadius: 6,
              fontSize: 12,
              color: 'var(--ink-muted)',
            }}
          >
            <Plus size={13} />
            <span>添加</span>
          </button>
        </div>

        {addingKind === params.addKind && (
          <div style={{ marginBottom: 10 }}>
            <input
              value={draftText}
              autoFocus
              placeholder={`新增一条${params.title}，回车保存…`}
              onChange={(e) => setDraftText(e.target.value)}
              onBlur={() => submitAdd(params.addKind)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') submitAdd(params.addKind);
                else if (e.key === 'Escape') setAddingKind(null);
              }}
              style={{
                width: '100%',
                fontSize: fs.card,
                padding: '7px 11px',
                borderRadius: 8,
                border: '1.5px solid var(--accent-brick)',
                backgroundColor: '#FFFFFF',
                color: 'var(--ink-primary)',
              }}
            />
          </div>
        )}

        {params.items.length === 0 ? (
          <div style={{ fontSize: 12.5, color: 'var(--ink-faint)', padding: '4px 2px' }}>
            {params.emptyHint}
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {params.items.map((card) => {
              const isResolved = card.status === 'resolved';
              const spk = card.speakerId
                ? speakers[card.speakerId]?.displayName.split('（')[0]
                : '';
              const topicTitle = topicMap.get(card.topicId)?.split(/[与和、]/)[0].trim();

              return (
                <div
                  key={card.cardId}
                  className="tape-board-hover-host tape-board-card"
                  style={{
                    padding: '9px 12px',
                    borderRadius: 9,
                    backgroundColor:
                      params.key === 'highlight' ? '#FDF7F5' : '#FFFFFF',
                    border:
                      params.key === 'highlight'
                        ? '1px solid var(--accent-brick-border)'
                        : '1px solid var(--border-hairline)',
                    boxShadow: 'var(--shadow-paper)',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: 9 }}>
                    {card.kind === 'todo' ? (
                      <button
                        onClick={() => toggleCardResolved(card.cardId)}
                        title={isResolved ? '取消完成' : '标记完成'}
                        style={{
                          marginTop: 3,
                          width: 17,
                          height: 17,
                          borderRadius: 4,
                          flexShrink: 0,
                          border: isResolved
                            ? '1px solid var(--accent-sage)'
                            : '1.5px solid var(--accent-slate)',
                          backgroundColor: isResolved ? 'var(--accent-sage)' : '#FFFFFF',
                          color: '#FFFFFF',
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          padding: 0,
                        }}
                      >
                        {isResolved && <Check size={11} strokeWidth={3} />}
                      </button>
                    ) : (
                      <span
                        style={{
                          marginTop: 7,
                          width: 6,
                          height: 6,
                          borderRadius: '50%',
                          backgroundColor: params.accentColor,
                          flexShrink: 0,
                        }}
                      />
                    )}

                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div
                        style={{
                          fontSize: fs.card,
                          lineHeight: 1.55,
                          color: isResolved ? 'var(--ink-muted)' : 'var(--ink-primary)',
                          textDecoration: isResolved ? 'line-through' : 'none',
                          fontWeight: card.kind === 'decision' ? 500 : 400,
                        }}
                      >
                        {cleanTitle(card.title)}
                      </div>

                      {card.details && card.details.length > 0 && (
                        <ul
                          style={{
                            margin: '5px 0 0',
                            paddingLeft: 16,
                            fontSize: fs.detail,
                            lineHeight: 1.5,
                            color: 'var(--ink-secondary)',
                          }}
                        >
                          {card.details.map((d, i) => (
                            <li key={i}>{d}</li>
                          ))}
                        </ul>
                      )}

                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 8,
                          marginTop: 6,
                          flexWrap: 'wrap',
                        }}
                      >
                        <div
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 8,
                            fontSize: 11.5,
                            color: 'var(--ink-muted)',
                          }}
                        >
                          {topicTitle && (
                            <span
                              style={{
                                padding: '1px 6px',
                                borderRadius: 4,
                                backgroundColor: 'var(--bg-subtle)',
                              }}
                            >
                              {topicTitle}
                            </span>
                          )}
                          {spk && <span>{spk}</span>}
                          {card.sourceSegmentIds.length > 0 && (
                            <button
                              className="tape-board-micro-btn tabular-nums"
                              onClick={() =>
                                handleJump(card.sourceSegmentIds[0], card.sourceSegmentIds)
                              }
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 3,
                                padding: '1px 6px',
                                borderRadius: 4,
                                fontFamily: 'var(--font-mono)',
                                fontSize: 11,
                                color: 'var(--accent-brick)',
                              }}
                            >
                              <ArrowUpLeft size={11} />
                              {formatMs(card.timestampMs)}
                            </button>
                          )}
                        </div>

                        {/* 悬停轻操作：把疑问一键转为已确认 / 删除 */}
                        <div className="tape-board-edge-btn" style={{ display: 'inline-flex', gap: 4 }}>
                          {params.key === 'question' && (
                            <button
                              className="tape-board-micro-btn"
                              title="转为已确认决定"
                              onClick={() => toggleCardTag(card.cardId, 'decision')}
                              style={{
                                padding: '3px 6px',
                                borderRadius: 5,
                                color: 'var(--accent-sage)',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 3,
                                fontSize: 11.5,
                              }}
                            >
                              <ThumbsUp size={12} />
                            </button>
                          )}
                          <button
                            className="tape-board-micro-btn-danger"
                            title="删除节点 (支持 ⌘Z 撤销)"
                            onClick={() => deleteBoardCard(card.cardId)}
                            style={{
                              padding: 4,
                              borderRadius: 5,
                              color: 'var(--ink-muted)',
                              display: 'inline-flex',
                            }}
                          >
                            <Trash2 size={12.5} />
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    );
  };

  return (
    <div
      style={{
        height: '100%',
        overflowY: 'auto',
        padding: compact ? '60px 20px 96px' : '64px 32px 104px',
        backgroundColor: 'var(--bg-paper)',
      }}
    >
      <div style={{ maxWidth: 680, margin: '0 auto' }}>
        {/* 顶部轻量筛选条 */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            flexWrap: 'wrap',
            marginBottom: 20,
          }}
        >
          {(
            [
              { id: 'all', label: '全部重点' },
              { id: 'decision', label: `已确认 ${groups.decision.length}` },
              { id: 'todo', label: `待办 ${groups.todo.length}` },
              { id: 'question', label: `待确认 ${groups.question.length}` },
              { id: 'highlight', label: `重点高亮 ${groups.highlight.length}` },
            ] as { id: FilterTab; label: string }[]
          ).map((t) => (
            <button
              key={t.id}
              onClick={() => setFilter(t.id)}
              className="tabular-nums"
              style={{
                padding: '4px 11px',
                borderRadius: 99,
                fontSize: 12.5,
                fontWeight: filter === t.id ? 600 : 400,
                backgroundColor: filter === t.id ? 'var(--ink-primary)' : 'var(--bg-subtle)',
                color: filter === t.id ? '#FAF8F5' : 'var(--ink-secondary)',
              }}
            >
              {t.label}
            </button>
          ))}
        </div>

        {renderSection({
          key: 'decision',
          title: '已确认决定',
          accentColor: 'var(--accent-sage)',
          softBg: 'var(--accent-sage-soft)',
          icon: <ThumbsUp size={15} />,
          items: groups.decision,
          addKind: 'decision',
          emptyHint: '在脑图节点右侧点 👍 即可沉淀到这里',
        })}

        {renderSection({
          key: 'todo',
          title: '待做事项',
          accentColor: 'var(--accent-slate)',
          softBg: 'var(--accent-slate-soft)',
          icon: <CheckSquare size={15} />,
          items: groups.todo,
          addKind: 'todo',
          emptyHint: '在脑图点 ☑ 或在左栏划词「加入待做事项」即可汇总于此',
        })}

        {renderSection({
          key: 'question',
          title: '待确认与疑问',
          accentColor: 'var(--accent-amber)',
          softBg: 'var(--accent-amber-soft)',
          icon: <HelpCircle size={15} />,
          items: groups.question,
          addKind: 'question',
          emptyHint: '当前没有悬而未决的疑问项',
        })}

        {renderSection({
          key: 'highlight',
          title: '我的重点高亮',
          subtitle: '默认私密，导出时可选公开',
          accentColor: 'var(--accent-brick)',
          softBg: 'var(--accent-brick-soft)',
          icon: <Highlighter size={15} />,
          items: groups.highlight,
          addKind: 'highlight',
          emptyHint: '点击节点高亮图标或左栏划词「重点标记」',
        })}

        {/* 草稿与会中回顾 */}
        {filter === 'all' && (
          <section style={{ marginTop: 8 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                paddingBottom: 7,
                marginBottom: 10,
                borderBottom: '1px dashed var(--border-strong)',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                <Bookmark size={14} color="#B64D3E" />
                <h4
                  style={{
                    margin: 0,
                    fontFamily: 'var(--font-serif)',
                    fontSize: fs.topic,
                    fontWeight: 600,
                    color: 'var(--ink-secondary)',
                  }}
                >
                  Pin、草稿与会中回顾
                </h4>
              </div>
              <button
                className="tape-board-micro-btn"
                onClick={() => {
                  setAddingKind('draft');
                  setDraftText('');
                }}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 3,
                  padding: '3px 8px',
                  borderRadius: 6,
                  fontSize: 12,
                  color: 'var(--ink-muted)',
                }}
              >
                <Plus size={13} />
                <span>草稿</span>
              </button>
            </div>

            {addingKind === 'draft' && (
              <div style={{ marginBottom: 10 }}>
                <input
                  value={draftText}
                  autoFocus
                  placeholder="记一条临时草稿或待问想法，回车保存…"
                  onChange={(e) => setDraftText(e.target.value)}
                  onBlur={() => submitAdd('draft')}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') submitAdd('draft');
                    else if (e.key === 'Escape') setAddingKind(null);
                  }}
                  style={{
                    width: '100%',
                    fontSize: fs.card,
                    padding: '7px 11px',
                    borderRadius: 8,
                    border: '1.5px solid var(--accent-brick)',
                    backgroundColor: '#FFFFFF',
                  }}
                />
              </div>
            )}

            <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
              {pinnedMoments.map((pin) => (
                <div
                  key={pin.id}
                  className="tape-board-hover-host"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    padding: '8px 11px',
                    borderRadius: 8,
                    backgroundColor: '#FDF4EE',
                    border: '1px solid var(--accent-brick-border)',
                    color: 'var(--accent-brick)',
                    fontSize: fs.detail,
                  }}
                >
                  <button
                    onClick={() => {
                      const targetSeg =
                        pin.segmentIds[pin.segmentIds.length - 1] ?? pin.segmentIds[0];
                      if (targetSeg) handleJump(targetSeg, pin.segmentIds);
                    }}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 7,
                      minWidth: 0,
                      flex: 1,
                      textAlign: 'left',
                      color: 'inherit',
                    }}
                  >
                    <Pin size={12.5} style={{ flexShrink: 0 }} />
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {pin.quote}
                    </span>
                  </button>
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                    <span
                      className="tabular-nums"
                      style={{ fontFamily: 'var(--font-mono)', fontSize: 11, opacity: 0.85 }}
                    >
                      {formatMs(pin.pinTimeMs)}
                    </span>
                    <button
                      className="tape-board-edge-btn"
                      onClick={() => removePinnedMoment(pin.id)}
                      title="移除 Pin"
                      style={{ color: 'var(--ink-muted)', padding: 2 }}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>
              ))}
              {reviewItems.map((rev) => (
                <button
                  key={rev.id}
                  className="tape-board-card"
                  onClick={() => handleJump(rev.segmentId, [rev.segmentId])}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                    textAlign: 'left',
                    padding: '8px 11px',
                    borderRadius: 8,
                    backgroundColor: 'var(--accent-brick-soft)',
                    border: '1px solid var(--accent-brick-border)',
                    color: 'var(--accent-brick)',
                    fontSize: fs.detail,
                  }}
                >
                  <span>“{rev.quote}”</span>
                  <span className="tabular-nums" style={{ fontFamily: 'var(--font-mono)', fontSize: 11 }}>
                    {formatMs(rev.startMs)}
                  </span>
                </button>
              ))}
              {draftNotes.map((note) => (
                <div
                  key={note.id}
                  className="tape-board-hover-host"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                    padding: '7px 11px',
                    borderRadius: 8,
                    backgroundColor: 'rgba(255,255,255,0.75)',
                    border: '1px solid var(--border-hairline)',
                    fontSize: fs.detail,
                    color: 'var(--ink-secondary)',
                  }}
                >
                  <span>{note.text}</span>
                  <button
                    className="tape-board-edge-btn tape-board-micro-btn-danger"
                    onClick={() => deleteDraftNote(note.id)}
                    title="删除草稿"
                    style={{ padding: 4, borderRadius: 5, color: 'var(--ink-muted)', display: 'inline-flex' }}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
};
