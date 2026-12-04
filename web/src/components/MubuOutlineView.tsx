import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowBendDownRight,
  ArrowUpLeft,
  CaretDown,
  CaretRight,
  Plus,
} from '@phosphor-icons/react';
import { useShallow } from 'zustand/react/shallow';
import { useMeetingStore } from '../store/useMeetingStore';
import { BoardCard } from '../types/meeting';
import { formatMs } from '../utils/format';
import { OUTLINE_DOC_FONT_SCALE } from '../utils/fontScales';
import { cardKindToStickerCategory, NodeSticker } from './NodeSticker';

export type BoardKindFilter = 'all' | 'decision' | 'todo' | 'question' | 'highlight';

const cleanTitle = (title: string) =>
  title.replace(/^(?:[★●○☐?⇄✦]\s*)?[^·]{1,8}·\s*/, '').trim() || title;

function cardMatches(card: BoardCard, filter: BoardKindFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'decision') return card.kind === 'decision';
  if (filter === 'todo') return card.kind === 'todo';
  if (filter === 'question') {
    return card.kind === 'question' || card.kind === 'disagreement' || card.kind === 'ai_followup';
  }
  if (filter === 'highlight') return card.kind === 'highlight';
  return true;
}

interface MubuOutlineViewProps {
  kindFilter: BoardKindFilter;
  onLocateFromDoc?: (segmentId: string, relatedIds?: string[]) => void;
}

/**
 * 《幕布》风格全文大纲文稿视图：
 * - 将整张脑图的全部主题、节点与子节点以干净的层级列表文档呈现
 * - 支持独立「白板文稿」字号、折叠展开、单击编辑、Enter 同级 / Tab 子级 / Backspace 删除
 * - 支持展示白板中已建立的节点关联关系（点击直接跳转高亮目标节点；文稿模式不新画连线）
 */
export const MubuOutlineView: React.FC<MubuOutlineViewProps> = ({
  kindFilter,
  onLocateFromDoc,
}) => {
  const {
    meetingTitle,
    topics,
    cards,
    customLinks,
    speakers,
    privacy,
    locateSegment,
    addTopic,
    renameTopic,
    addBoardCardWithId,
    addCustomSubNode,
    updateBoardNodeTitle,
    deleteBoardCard,
    toggleCardResolved,
    updateCardDetail,
  } = useMeetingStore(
    useShallow((s) => ({
      meetingTitle: s.meetingTitle,
      topics: s.topics,
      cards: s.cards,
      customLinks: s.customLinks,
      speakers: s.speakers,
      privacy: s.privacy,
      locateSegment: s.locateSegment,
      addTopic: s.addTopic,
      renameTopic: s.renameTopic,
      addBoardCardWithId: s.addBoardCardWithId,
      addCustomSubNode: s.addCustomSubNode,
      updateBoardNodeTitle: s.updateBoardNodeTitle,
      deleteBoardCard: s.deleteBoardCard,
      toggleCardResolved: s.toggleCardResolved,
      updateCardDetail: s.updateCardDetail,
    }))
  );

  const fs = OUTLINE_DOC_FONT_SCALE[privacy.outlineDocFontScale ?? 'standard'];

  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [flashedCardId, setFlashedCardId] = useState<string | null>(null);
  const [addingDetailFor, setAddingDetailFor] = useState<string | null>(null);
  const [newDetailText, setNewDetailText] = useState('');
  const [addingTopic, setAddingTopic] = useState(false);
  const [newTopicText, setNewTopicText] = useState('');

  const cardById = useMemo(() => new Map(cards.map((c) => [c.cardId, c])), [cards]);

  // 汇总每个节点在白板中画出的关联关系（双向可读，点击可跳到对方节点）
  const linksByCard = useMemo(() => {
    const map = new Map<
      string,
      { linkId: string; peerId: string; direction: 'out' | 'in'; label?: string }[]
    >();
    for (const lnk of customLinks) {
      if (!cardById.has(lnk.fromCardId) || !cardById.has(lnk.toCardId)) continue;
      const outArr = map.get(lnk.fromCardId) ?? [];
      outArr.push({ linkId: lnk.id, peerId: lnk.toCardId, direction: 'out', label: lnk.label });
      map.set(lnk.fromCardId, outArr);

      const inArr = map.get(lnk.toCardId) ?? [];
      inArr.push({ linkId: lnk.id, peerId: lnk.fromCardId, direction: 'in', label: lnk.label });
      map.set(lnk.toCardId, inArr);
    }
    return map;
  }, [customLinks, cardById]);

  const jumpToCard = (cardId: string) => {
    const targetCard = cardById.get(cardId);
    if (targetCard) {
      setCollapsed((p) => ({
        ...p,
        [`topic:${targetCard.topicId}`]: false,
        [`card:${cardId}`]: false,
      }));
    }
    setSelectedKey(`card:${cardId}`);
    setFlashedCardId(cardId);
    requestAnimationFrame(() => {
      const el = document.querySelector(`[data-mubu-card-id="${cardId}"]`);
      if (el) {
        el.scrollIntoView({ behavior: privacy.reduceMotion ? 'auto' : 'smooth', block: 'center' });
      }
    });
    window.setTimeout(() => setFlashedCardId((cur) => (cur === cardId ? null : cur)), 1400);
  };

  // 键盘操作：仅当无弹窗遮挡且非输入框时生效（选中态 Backspace 删除、Enter 建同级、Tab 建子项）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const st = useMeetingStore.getState();
      if (st.setupDrawerOpen || st.exportModalOpen || st.promptOpen || st.selectedDocPreview) {
        return;
      }
      const targetEl = e.target as HTMLElement | null;
      const tag = targetEl?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || targetEl?.closest('[role="dialog"]')) return;
      if (!selectedKey) return;

      if (selectedKey.startsWith('card:')) {
        const cardId = selectedKey.slice(5);
        const card = cardById.get(cardId);
        if (!card) return;
        if (e.key === 'Backspace' || e.key === 'Delete') {
          e.preventDefault();
          deleteBoardCard(cardId);
          setSelectedKey(null);
        } else if (e.key === 'Enter') {
          e.preventDefault();
          const newId = addBoardCardWithId(card.topicId, '新要点', { insertAfterCardId: cardId });
          setSelectedKey(`card:${newId}`);
          setEditingKey(`card:${newId}`);
          setDraft('');
        } else if (e.key === 'Tab') {
          e.preventDefault();
          setAddingDetailFor(cardId);
          setNewDetailText('');
        }
      } else if (selectedKey.startsWith('detail:')) {
        const parts = selectedKey.split(':');
        const cardId = parts[1];
        const dIdx = Number(parts[2]);
        if (e.key === 'Backspace' || e.key === 'Delete') {
          e.preventDefault();
          updateCardDetail(cardId, dIdx, '');
          setSelectedKey(`card:${cardId}`);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedKey, cardById, deleteBoardCard, addBoardCardWithId, updateCardDetail]);

  const handleJumpTranscript = (segId: string, related?: string[]) => {
    if (onLocateFromDoc) {
      onLocateFromDoc(segId, related);
    } else {
      locateSegment(segId, related);
    }
  };

  const renderKindBadge = (card: BoardCard) => {
    const cat = cardKindToStickerCategory(card.kind);
    if (!cat) return null;
    const isResolved = card.status === 'resolved';
    if (cat === 'todo') {
      return (
        <button
          onClick={(e) => {
            e.stopPropagation();
            toggleCardResolved(card.cardId);
          }}
          title={isResolved ? '取消完成' : '标记完成'}
          style={{ display: 'inline-flex', padding: 0, cursor: 'pointer', lineHeight: 0 }}
        >
          <NodeSticker category="todo" size={18} resolved={isResolved} />
        </button>
      );
    }
    return <NodeSticker category={cat} size={18} />;
  };

  return (
    <div
      data-board-scroll="true"
      onClick={() => {
        setSelectedKey(null);
        setEditingKey(null);
      }}
      style={{
        height: '100%',
        width: '100%',
        overflowY: 'auto',
        backgroundColor: 'var(--bg-paper)',
        padding: '66px 36px 116px',
      }}
    >
      <div style={{ maxWidth: 740, margin: '0 auto' }}>
        {/* 文档标题 */}
        <h2
          style={{
            margin: '0 0 22px',
            fontFamily: 'var(--font-serif)',
            fontSize: fs.topic + 5,
            fontWeight: 600,
            color: 'var(--ink-primary)',
            letterSpacing: '-0.01em',
          }}
        >
          {meetingTitle}
        </h2>

        {/* 幕布式三级大纲列表 */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
          {topics.map((topic, tIdx) => {
            const topicKey = `topic:${topic.topicId}`;
            const isTopicCollapsed = Boolean(collapsed[topicKey]);
            const topicCards = cards.filter((c) => c.topicId === topic.topicId);
            const isEditingTopic = editingKey === topicKey;

            return (
              <div key={topic.topicId} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {/* 一级：议题行 */}
                <div
                  className="tape-board-hover-host"
                  style={{ display: 'flex', alignItems: 'center', gap: 6 }}
                  onClick={(e) => e.stopPropagation()}
                >
                  <button
                    aria-label={isTopicCollapsed ? `展开议题：${topic.title}` : `折叠议题：${topic.title}`}
                    title={isTopicCollapsed ? '展开议题' : '折叠议题'}
                    onClick={() =>
                      setCollapsed((p) => ({ ...p, [topicKey]: !p[topicKey] }))
                    }
                    style={{
                      width: 20,
                      height: 20,
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      color: 'var(--ink-muted)',
                      borderRadius: 5,
                      flexShrink: 0,
                    }}
                  >
                    {isTopicCollapsed ? <CaretRight size={13} /> : <CaretDown size={13} />}
                  </button>

                  <span
                    style={{
                      width: 7,
                      height: 7,
                      borderRadius: '50%',
                      backgroundColor: 'var(--ink-primary)',
                      flexShrink: 0,
                    }}
                  />

                  {isEditingTopic ? (
                    <input
                      className="tape-inline-input"
                      value={draft}
                      autoFocus
                      onChange={(e) => setDraft(e.target.value)}
                      onBlur={() => {
                        if (draft.trim()) renameTopic(topic.topicId, draft);
                        setEditingKey(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          if (draft.trim()) renameTopic(topic.topicId, draft);
                          setEditingKey(null);
                        } else if (e.key === 'Escape') {
                          setEditingKey(null);
                        }
                      }}
                      style={{
                        flex: 1,
                        fontFamily: 'var(--font-serif)',
                        fontSize: fs.topic,
                        fontWeight: 600,
                        padding: '3px 8px',
                        borderRadius: 7,
                        border: '1.5px solid var(--accent-brick)',
                        backgroundColor: '#FFFFFF',
                        color: 'var(--ink-primary)',
                      }}
                    />
                  ) : (
                    <div
                      onClick={() => {
                        setSelectedKey(topicKey);
                      }}
                      onDoubleClick={() => {
                        setEditingKey(topicKey);
                        setDraft(topic.title);
                      }}
                      style={{
                        flex: 1,
                        display: 'flex',
                        alignItems: 'baseline',
                        gap: 8,
                        padding: '3px 6px',
                        borderRadius: 7,
                        backgroundColor:
                          selectedKey === topicKey ? 'rgba(31, 30, 28, 0.05)' : 'transparent',
                        cursor: 'text',
                      }}
                    >
                      <span
                        className="tabular-nums"
                        style={{
                          fontFamily: 'var(--font-mono)',
                          fontSize: Math.max(11, fs.detail - 1),
                          color: 'var(--accent-brick)',
                          fontWeight: 600,
                        }}
                      >
                        {String(tIdx + 1).padStart(2, '0')}
                      </span>
                      <span
                        style={{
                          fontFamily: 'var(--font-serif)',
                          fontSize: fs.topic,
                          fontWeight: 600,
                          color: 'var(--ink-primary)',
                        }}
                      >
                        {topic.title}
                      </span>
                    </div>
                  )}

                  <button
                    className="tape-board-edge-btn"
                    title="在该议题下新增节点"
                    onClick={() => {
                      setCollapsed((p) => ({ ...p, [topicKey]: false }));
                      const newId = addBoardCardWithId(topic.topicId, '新要点');
                      setSelectedKey(`card:${newId}`);
                      setEditingKey(`card:${newId}`);
                      setDraft('');
                    }}
                    style={{
                      width: 22,
                      height: 22,
                      borderRadius: 6,
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      color: 'var(--ink-muted)',
                    }}
                  >
                    <Plus size={13} />
                  </button>
                </div>

                {/* 二级：节点列表（左侧细竖导轨线，典型《幕布》体验） */}
                {!isTopicCollapsed && (
                  <div
                    style={{
                      marginLeft: 10,
                      paddingLeft: 18,
                      borderLeft: '1px solid var(--border-hairline)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 5,
                    }}
                  >
                    {topicCards.map((card) => {
                      const cKey = `card:${card.cardId}`;
                      const isSel = selectedKey === cKey;
                      const isEd = editingKey === cKey;
                      const isFlashed = flashedCardId === card.cardId;
                      const isFilterActive = kindFilter !== 'all';
                      const matched = cardMatches(card, kindFilter);
                      const dimmed = isFilterActive && !matched;
                      const emphasized = isFilterActive && matched;
                      const hasDetails = Boolean(card.details && card.details.length > 0);
                      const isCardCollapsed = Boolean(collapsed[cKey]);
                      const isResolved = card.status === 'resolved';
                      const isSuperseded = card.status === 'superseded';
                      const cardLinks = linksByCard.get(card.cardId) ?? [];
                      const spk = card.speakerId
                        ? speakers[card.speakerId]?.displayName.split('（')[0]
                        : '';

                      return (
                        <div
                          key={card.cardId}
                          data-mubu-card-id={card.cardId}
                          onClick={(e) => e.stopPropagation()}
                          style={{
                            opacity: dimmed ? 0.28 : isSuperseded ? 0.6 : 1,
                            filter: dimmed ? 'grayscale(0.92)' : 'none',
                            transition: 'opacity 180ms ease, filter 180ms ease',
                          }}
                        >
                          <div
                            className="tape-board-hover-host"
                            style={{
                              display: 'flex',
                              alignItems: 'flex-start',
                              gap: 7,
                              padding: '5px 8px',
                              borderRadius: 8,
                              backgroundColor: isFlashed
                                ? 'var(--accent-brick-soft)'
                                : isSel
                                  ? 'rgba(31, 30, 28, 0.045)'
                                  : 'transparent',
                              border: isFlashed
                                ? '1px solid var(--accent-brick-border)'
                                : '1px solid transparent',
                              transition: 'background-color 160ms ease, border-color 160ms ease',
                            }}
                          >
                            {/* 折叠三角或极简幕布圆点 */}
                            {hasDetails ? (
                              <button
                                onClick={() =>
                                  setCollapsed((p) => ({ ...p, [cKey]: !p[cKey] }))
                                }
                                style={{
                                  marginTop: 4,
                                  width: 16,
                                  height: 16,
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                  color: 'var(--ink-muted)',
                                  flexShrink: 0,
                                }}
                              >
                                {isCardCollapsed ? <CaretRight size={12} /> : <CaretDown size={12} />}
                              </button>
                            ) : (
                              <span
                                style={{
                                  marginTop: Math.round(fs.card * 0.52),
                                  width: 16,
                                  display: 'inline-flex',
                                  justifyContent: 'center',
                                  flexShrink: 0,
                                }}
                              >
                                <span
                                  style={{
                                    width: 5.5,
                                    height: 5.5,
                                    borderRadius: '50%',
                                    backgroundColor:
                                      card.kind === 'decision'
                                        ? '#2E6B56'
                                        : card.kind === 'todo'
                                          ? '#435A70'
                                          : card.kind === 'highlight'
                                            ? '#B64D3E'
                                            : card.kind === 'question' || card.kind === 'disagreement'
                                              ? '#A66B21'
                                              : 'var(--ink-faint)',
                                  }}
                                />
                              </span>
                            )}

                            {/* 语义双色微标（仅带标签节点展示） */}
                            {renderKindBadge(card) && (
                              <span style={{ marginTop: 3, display: 'inline-flex', flexShrink: 0 }}>
                                {renderKindBadge(card)}
                              </span>
                            )}

                            {/* 节点正文与元信息 */}
                            <div style={{ flex: 1, minWidth: 0 }}>
                              {isEd ? (
                                <input
                                  className="tape-inline-input"
                                  value={draft}
                                  autoFocus
                                  placeholder="输入要点，回车确认…"
                                  onChange={(e) => setDraft(e.target.value)}
                                  onBlur={() => {
                                    if (draft.trim()) updateBoardNodeTitle(card.cardId, draft);
                                    setEditingKey(null);
                                  }}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') {
                                      e.preventDefault();
                                      if (draft.trim()) updateBoardNodeTitle(card.cardId, draft);
                                      setEditingKey(null);
                                      setSelectedKey(cKey);
                                    } else if (e.key === 'Escape') {
                                      setEditingKey(null);
                                    }
                                  }}
                                  style={{
                                    width: '100%',
                                    fontSize: fs.card,
                                    padding: '3px 8px',
                                    borderRadius: 6,
                                    border: '1.5px solid var(--accent-brick)',
                                    backgroundColor: '#FFFFFF',
                                    color: 'var(--ink-primary)',
                                  }}
                                />
                              ) : (
                                <div
                                  onClick={() => {
                                    if (isSel) {
                                      setEditingKey(cKey);
                                      setDraft(cleanTitle(card.title));
                                    } else {
                                      setSelectedKey(cKey);
                                    }
                                  }}
                                  onDoubleClick={() => {
                                    setEditingKey(cKey);
                                    setDraft(cleanTitle(card.title));
                                  }}
                                  style={{
                                    fontSize: fs.card,
                                    lineHeight: 1.56,
                                    fontWeight: emphasized
                                      ? 600
                                      : card.kind === 'decision' || card.kind === 'highlight'
                                        ? 500
                                        : 400,
                                    color:
                                      isResolved || isSuperseded
                                        ? 'var(--ink-muted)'
                                        : 'var(--ink-primary)',
                                    textDecoration:
                                      isResolved || isSuperseded ? 'line-through' : 'none',
                                    cursor: 'text',
                                    wordBreak: 'break-word',
                                  }}
                                >
                                  {cleanTitle(card.title)}
                                </div>
                              )}

                              {/* 原话溯源 + 白板中建立的关联关系标签（只读展示，点击跳转目标节点） */}
                              {(card.sourceSegmentIds.length > 0 || cardLinks.length > 0 || spk) && (
                                <div
                                  style={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: 8,
                                    flexWrap: 'wrap',
                                    marginTop: 3,
                                  }}
                                >
                                  {spk && (
                                    <span style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
                                      {spk}
                                    </span>
                                  )}
                                  {card.sourceSegmentIds.length > 0 && (
                                    <button
                                      onClick={() =>
                                        handleJumpTranscript(
                                          card.sourceSegmentIds[0],
                                          card.sourceSegmentIds
                                        )
                                      }
                                      title="定位对应的会议原话"
                                      className="tabular-nums"
                                      style={{
                                        display: 'inline-flex',
                                        alignItems: 'center',
                                        gap: 3,
                                        fontSize: 11,
                                        fontFamily: 'var(--font-mono)',
                                        color: 'var(--ink-muted)',
                                        padding: '1px 6px',
                                        borderRadius: 99,
                                        backgroundColor: 'var(--bg-subtle)',
                                      }}
                                    >
                                      <ArrowUpLeft size={10.5} color="#B64D3E" />
                                      {formatMs(card.timestampMs)}
                                    </button>
                                  )}
                                  {cardLinks.map((lnk) => {
                                    const peer = cardById.get(lnk.peerId);
                                    if (!peer) return null;
                                    return (
                                      <button
                                        key={`${lnk.linkId}_${lnk.direction}`}
                                        onClick={() => jumpToCard(peer.cardId)}
                                        title="在白板中建立的关联关系 · 点击跳转到目标节点"
                                        style={{
                                          display: 'inline-flex',
                                          alignItems: 'center',
                                          gap: 4,
                                          fontSize: 11,
                                          color: 'var(--accent-brick)',
                                          backgroundColor: 'var(--accent-brick-soft)',
                                          border: '1px solid var(--accent-brick-border)',
                                          padding: '1px 7px',
                                          borderRadius: 99,
                                          cursor: 'pointer',
                                        }}
                                      >
                                        <ArrowBendDownRight size={11} />
                                        <span>
                                          {lnk.label
                                            ? `${lnk.label} · `
                                            : lnk.direction === 'out'
                                              ? '关联：'
                                              : '被关联：'}
                                          {cleanTitle(peer.title).slice(0, 16)}
                                        </span>
                                      </button>
                                    );
                                  })}
                                </div>
                              )}
                            </div>

                            {/* 悬停快速添加子项 */}
                            <button
                              className="tape-board-edge-btn"
                              title="添加子项 (Tab)"
                              onClick={() => {
                                setCollapsed((p) => ({ ...p, [cKey]: false }));
                                setAddingDetailFor(card.cardId);
                                setNewDetailText('');
                              }}
                              style={{
                                width: 20,
                                height: 20,
                                borderRadius: 6,
                                display: 'inline-flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                color: 'var(--ink-muted)',
                                marginTop: 2,
                                flexShrink: 0,
                              }}
                            >
                              <Plus size={12} />
                            </button>
                          </div>

                          {/* 三级：子节点缩进列表 */}
                          {!isCardCollapsed &&
                            (hasDetails || addingDetailFor === card.cardId) && (
                              <div
                                style={{
                                  marginLeft: 16,
                                  paddingLeft: 16,
                                  borderLeft: '1px dashed var(--border-hairline)',
                                  display: 'flex',
                                  flexDirection: 'column',
                                  gap: 3,
                                  marginTop: 2,
                                  marginBottom: 4,
                                }}
                              >
                                {card.details?.map((det, dIdx) => {
                                  const dKey = `detail:${card.cardId}:${dIdx}`;
                                  const isSelD = selectedKey === dKey;
                                  const isEdD = editingKey === dKey;
                                  return (
                                    <div
                                      key={dIdx}
                                      style={{
                                        display: 'flex',
                                        alignItems: 'flex-start',
                                        gap: 8,
                                        padding: '3px 7px',
                                        borderRadius: 6,
                                        backgroundColor: isSelD
                                          ? 'rgba(31, 30, 28, 0.045)'
                                          : 'transparent',
                                      }}
                                    >
                                      <span
                                        style={{
                                          marginTop: Math.round(fs.detail * 0.58),
                                          width: 4,
                                          height: 4,
                                          borderRadius: '50%',
                                          backgroundColor: 'var(--ink-faint)',
                                          flexShrink: 0,
                                        }}
                                      />
                                      {isEdD ? (
                                        <input
                                          className="tape-inline-input"
                                          value={draft}
                                          autoFocus
                                          onChange={(e) => setDraft(e.target.value)}
                                          onBlur={() => {
                                            updateCardDetail(card.cardId, dIdx, draft);
                                            setEditingKey(null);
                                          }}
                                          onKeyDown={(e) => {
                                            if (e.key === 'Enter') {
                                              e.preventDefault();
                                              updateCardDetail(card.cardId, dIdx, draft);
                                              setEditingKey(null);
                                              setSelectedKey(dKey);
                                            } else if (e.key === 'Escape') {
                                              setEditingKey(null);
                                            }
                                          }}
                                          style={{
                                            flex: 1,
                                            fontSize: fs.detail,
                                            padding: '2px 7px',
                                            borderRadius: 5,
                                            border: '1.5px solid var(--accent-brick)',
                                            backgroundColor: '#FFFFFF',
                                            color: 'var(--ink-primary)',
                                          }}
                                        />
                                      ) : (
                                        <span
                                          onClick={() => {
                                            if (isSelD) {
                                              setEditingKey(dKey);
                                              setDraft(det);
                                            } else {
                                              setSelectedKey(dKey);
                                            }
                                          }}
                                          onDoubleClick={() => {
                                            setEditingKey(dKey);
                                            setDraft(det);
                                          }}
                                          style={{
                                            flex: 1,
                                            fontSize: fs.detail,
                                            lineHeight: 1.55,
                                            color: 'var(--ink-secondary)',
                                            cursor: 'text',
                                            wordBreak: 'break-word',
                                          }}
                                        >
                                          {det}
                                        </span>
                                      )}
                                    </div>
                                  );
                                })}

                                {addingDetailFor === card.cardId && (
                                  <input
                                    className="tape-inline-input"
                                    value={newDetailText}
                                    autoFocus
                                    placeholder="输入子项细节，回车保存…"
                                    onChange={(e) => setNewDetailText(e.target.value)}
                                    onBlur={() => {
                                      if (newDetailText.trim()) {
                                        addCustomSubNode(card.topicId, newDetailText, card.cardId);
                                      }
                                      setAddingDetailFor(null);
                                    }}
                                    onKeyDown={(e) => {
                                      if (e.key === 'Enter') {
                                        e.preventDefault();
                                        if (newDetailText.trim()) {
                                          addCustomSubNode(card.topicId, newDetailText, card.cardId);
                                        }
                                        setAddingDetailFor(null);
                                      } else if (e.key === 'Escape') {
                                        setAddingDetailFor(null);
                                      }
                                    }}
                                    style={{
                                      fontSize: fs.detail,
                                      padding: '3px 8px',
                                      borderRadius: 6,
                                      border: '1.5px solid var(--accent-brick)',
                                      backgroundColor: '#FFFFFF',
                                      color: 'var(--ink-primary)',
                                      maxWidth: 360,
                                    }}
                                  />
                                )}
                              </div>
                            )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}

          {/* 底部轻盈新建议题入口 */}
          <div style={{ paddingLeft: 26, paddingTop: 4 }} onClick={(e) => e.stopPropagation()}>
            {addingTopic ? (
              <input
                className="tape-inline-input"
                value={newTopicText}
                autoFocus
                placeholder="输入新议题名称，回车创建…"
                onChange={(e) => setNewTopicText(e.target.value)}
                onBlur={() => {
                  if (newTopicText.trim()) addTopic(newTopicText);
                  setAddingTopic(false);
                  setNewTopicText('');
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    if (newTopicText.trim()) addTopic(newTopicText);
                    setAddingTopic(false);
                    setNewTopicText('');
                  } else if (e.key === 'Escape') {
                    setAddingTopic(false);
                    setNewTopicText('');
                  }
                }}
                style={{
                  fontSize: fs.topic,
                  padding: '4px 10px',
                  borderRadius: 7,
                  border: '1.5px solid var(--accent-brick)',
                  backgroundColor: '#FFFFFF',
                  minWidth: 240,
                }}
              />
            ) : (
              <button
                onClick={() => setAddingTopic(true)}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  fontSize: fs.detail,
                  color: 'var(--ink-muted)',
                  padding: '4px 8px',
                  borderRadius: 7,
                  cursor: 'pointer',
                }}
              >
                <Plus size={13} />
                <span>新建议题</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
