import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Background,
  BackgroundVariant,
  ConnectionMode,
  MarkerType,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  ViewportPortal,
  useReactFlow,
  type Connection,
  type OnNodeDrag,
  type OnNodesChange,
  type Viewport,
} from '@xyflow/react';
import {
  ArrowUpLeft,
  CornerDownRight,
  LocateFixed,
  Maximize2,
  MessageSquare,
  Minus,
  Plus,
  Trash2,
  Wand2,
  X,
} from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { useBoardRegions } from '../hooks/useBoardRegions';
import { useMeetingStore } from '../store/useMeetingStore';
import { MAX_REGION_FOCUS_LENGTH } from '../utils/boardRegions';
import { getStickerIcon, resolveBoardStickers } from '../utils/boardStickers';
import { layoutVerticalTrees } from '../utils/boardTreeLayout';
import { boardSizes } from '../utils/fontScales';
import {
  boardChildren,
  descendants,
  meetingBoard,
  MeetingNode,
  nodeSticker,
  Sticker,
} from '../utils/meetingBoard';
import {
  TAPE_EDGE_TYPES,
  TAPE_NODE_TYPES,
  type TapeFlowEdge,
  type TapeFlowNode,
} from './BoardFlowElements';
import './boardFlow.css';

type ContextMenuState = { nodeId: string; x: number; y: number };
type QuickActionModal = { mode: 'comment' | 'correction'; nodeId: string; x: number; y: number; draft: string };
type DragIntent =
  | { kind: 'child'; targetId: string; label: string }
  | {
      kind: 'before' | 'after';
      targetId: string;
      parentId: string | null;
      lineX: number;
      lineY: number;
      lineW: number;
      lineH?: number;
      vertical?: boolean;
      label: string;
    }
  | { kind: 'detach'; label: string };

function pointerClientXY(event: MouseEvent | TouchEvent): { x: number; y: number } | null {
  if ('clientX' in event) return { x: event.clientX, y: event.clientY };
  const t = event.touches?.[0] ?? event.changedTouches?.[0];
  return t ? { x: t.clientX, y: t.clientY } : null;
}

function shortNodeTitle(text: string): string {
  const clean = text.trim().replace(/\s+/g, ' ');
  return clean.length > 12 ? `${clean.slice(0, 12)}…` : clean;
}

interface OutlineMindmapPaneProps {
  transcriptMinimized?: boolean;
  onRequestExpandTranscript?: () => void;
  meetingControls?: React.ReactNode;
}

export const OutlineMindmapPane: React.FC<OutlineMindmapPaneProps> = (props) => (
  <ReactFlowProvider>
    <OutlineMindmapCanvas {...props} />
  </ReactFlowProvider>
);

const OutlineMindmapCanvas: React.FC<OutlineMindmapPaneProps> = ({ meetingControls }) => {
  const {
    topics,
    cards,
    boardRegions,
    customLinks,
    segments,
    speakers,
    boardChanges,
    boardReviewText,
    boardLocation,
    privacy,
    viewingArchive,
    commitBoardChange,
    setEditingBoardId,
    locateSegment,
    addTranscriptComment,
  } = useMeetingStore(
    useShallow((s) => ({
      topics: s.topics,
      cards: s.cards,
      boardRegions: s.boardRegions,
      customLinks: s.customLinks,
      segments: s.segments,
      speakers: s.speakers,
      boardChanges: s.boardChanges,
      boardReviewText: s.boardReviewText,
      boardLocation: s.boardLocation,
      privacy: s.privacy,
      viewingArchive: s.viewingArchive,
      commitBoardChange: s.commitBoardChange,
      setEditingBoardId: s.setEditingBoardId,
      locateSegment: s.locateSegment,
      addTranscriptComment: s.addTranscriptComment,
    }))
  );

  const rf = useReactFlow<TapeFlowNode, TapeFlowEdge>();
  const regionController = useBoardRegions();

  const board = useMemo(
    () =>
      meetingBoard({
        topics,
        cards,
        boardRegions,
        customLinks,
        segments,
        boardChanges,
        boardReviewText,
      }),
    [topics, cards, boardRegions, customLinks, segments, boardChanges, boardReviewText]
  );

  const nodeById = useMemo(() => new Map(board.nodes.map((n) => [n.id, n])), [board.nodes]);
  const childrenMap = useMemo(() => boardChildren(board.nodes), [board.nodes]);
  const rootNodes = useMemo(() => childrenMap.get(null) ?? [], [childrenMap]);

  const stickerByNodeId = useMemo(() => {
    const map = new Map<string, Sticker | undefined>();
    for (const node of board.nodes) map.set(node.id, nodeSticker(node, segments));
    return map;
  }, [board.nodes, segments]);

  const sizes = boardSizes(privacy.boardTextSize ?? 14);
  const nodeFontSize = sizes.card;
  const metaFontSize = Math.max(11, Math.round(sizes.detail * 0.88));
  const nodeRadius = privacy.boardRadius ?? 10;
  const nodeStroke = privacy.boardStroke ?? 1;
  const boardTreeGap = privacy.boardTreeGap ?? 112;
  const showSpeaker = privacy.boardShowSpeaker !== false;
  const stickerDisplay = privacy.boardStickerDisplay ?? 'both';
  const configuredStickers = useMemo(() => resolveBoardStickers(privacy.boardStickers), [privacy.boardStickers]);
  const stickerDefMap = useMemo(
    () => new Map(configuredStickers.map((item) => [item.id, item])),
    [configuredStickers]
  );

  // Measured DOM dimensions from React Flow's `dimensions` NodeChanges for zero-overlap layout
  const measuredSizesRef = useRef(new Map<string, { width: number; height: number }>());
  const [measureVersion, setMeasureVersion] = useState(0);

  // Dragging transient state (overrides layout pos only while a node is actively being dragged)
  const [dragOverride, setDragOverride] = useState<{ id: string; x: number; y: number } | null>(null);
  const [dragIntent, setDragIntent] = useState<DragIntent | null>(null);
  const dragIntentRef = useRef<DragIntent | null>(null);
  const dropTargetId = dragIntent?.kind === 'child' ? dragIntent.targetId : null;

  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [editingNodeId, setEditingNodeId] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState('');
  const [editingEdgeId, setEditingEdgeId] = useState<string | null>(null);
  const [edgeLabelDraft, setEdgeLabelDraft] = useState('');

  const [stickerFilter, setStickerFilter] = useState<Sticker | 'all'>('all');
  const [jumpMenuOpen, setJumpMenuOpen] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [guideDraft, setGuideDraft] = useState('');
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [quickModal, setQuickModal] = useState<QuickActionModal | null>(null);
  const [zoomPct, setZoomPct] = useState(92);
  const [miniMapOpen, setMiniMapOpen] = useState(false);
  const miniMapTimerRef = useRef<number | null>(null);

  const openMiniMap = useCallback(() => {
    if (miniMapTimerRef.current !== null) {
      window.clearTimeout(miniMapTimerRef.current);
      miniMapTimerRef.current = null;
    }
    setMiniMapOpen(true);
  }, []);

  const scheduleCloseMiniMap = useCallback(() => {
    if (miniMapTimerRef.current !== null) window.clearTimeout(miniMapTimerRef.current);
    miniMapTimerRef.current = window.setTimeout(() => {
      setMiniMapOpen(false);
      miniMapTimerRef.current = null;
    }, 160);
  }, []);

  useEffect(() => {
    return () => {
      if (miniMapTimerRef.current !== null) window.clearTimeout(miniMapTimerRef.current);
    };
  }, []);

  useEffect(() => {
    setEditingBoardId(editingNodeId ?? undefined);
    return () => setEditingBoardId(undefined);
  }, [editingNodeId, setEditingBoardId]);

  // Dismiss menus on outside pointer click
  useEffect(() => {
    if (!contextMenu && !jumpMenuOpen) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (!target?.closest('[data-rf-menu="true"]')) {
        setContextMenu(null);
        setJumpMenuOpen(false);
        setGuideOpen(false);
      }
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [contextMenu, jumpMenuOpen]);

  const layout = useMemo(() => {
    void measureVersion;
    return layoutVerticalTrees(
      board.nodes,
      collapsedIds,
      nodeFontSize,
      measuredSizesRef.current,
      boardTreeGap,
      showSpeaker
    );
  }, [board.nodes, collapsedIds, nodeFontSize, measureVersion, boardTreeGap, showSpeaker]);

  const toggleCollapse = useCallback((id: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const startEditNode = useCallback((id: string, text: string) => {
    setEditingNodeId(id);
    setEditingDraft(text);
    setSelectedNodeId(id);
    setContextMenu(null);
  }, []);

  const commitEditNode = useCallback(
    (id: string) => {
      const existing = nodeById.get(id);
      const trimmed = editingDraft.trim();
      setEditingNodeId(null);
      if (!existing || !trimmed || trimmed === existing.text) return;
      commitBoardChange('编辑白板节点', {
        ...boardChanges,
        nodes: { ...boardChanges.nodes, [id]: { ...existing, text: trimmed } },
      });
    },
    [nodeById, editingDraft, boardChanges, commitBoardChange]
  );

  const cancelEditNode = useCallback(() => {
    setEditingNodeId(null);
  }, []);

  const openNodeContextMenu = useCallback((e: React.MouseEvent, nodeId: string) => {
    setSelectedNodeId(nodeId);
    setSelectedEdgeId(null);
    setQuickModal(null);
    const x = Math.min(window.innerWidth - 204, Math.max(12, e.clientX));
    const y = Math.min(window.innerHeight - 310, Math.max(12, e.clientY));
    setContextMenu({ nodeId, x, y });
  }, []);

  // Create new node (child / sibling / root)
  const createNode = useCallback(
    (parentId: string | null, initialText = '新节点') => {
      const siblings = childrenMap.get(parentId) ?? [];
      const maxOrder = siblings.reduce((m, n) => Math.max(m, n.order), 0);
      const id = `user:${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const nextNode: MeetingNode = {
        id,
        parentId,
        order: maxOrder + 1,
        text: initialText,
        sourceSegmentIds: [],
        visibility: 'shared',
      };
      if (parentId && collapsedIds.has(parentId)) {
        setCollapsedIds((prev) => {
          const next = new Set(prev);
          next.delete(parentId);
          return next;
        });
      }
      commitBoardChange('新增白板节点', { ...boardChanges, nodes: { ...boardChanges.nodes, [id]: nextNode } });
      setSelectedNodeId(id);
      setEditingNodeId(id);
      setEditingDraft(initialText);
    },
    [childrenMap, collapsedIds, boardChanges, commitBoardChange]
  );

  const deleteNodeSubtree = useCallback(
    (id: string) => {
      const toRemove = descendants(board.nodes, id);
      const nextNodes: Record<string, MeetingNode | null> = { ...boardChanges.nodes };
      for (const remId of toRemove) nextNodes[remId] = null;
      const nextEdges = board.edges.filter((edge) => !toRemove.has(edge.from) && !toRemove.has(edge.to));
      commitBoardChange('删除白板节点', { nodes: nextNodes, edges: nextEdges });
      if (selectedNodeId && toRemove.has(selectedNodeId)) setSelectedNodeId(null);
      setContextMenu(null);
    },
    [board.nodes, board.edges, boardChanges.nodes, commitBoardChange, selectedNodeId]
  );

  const setNodeSticker = useCallback(
    (id: string, sticker: Sticker | null) => {
      const node = nodeById.get(id);
      if (!node) return;
      const nextVal = stickerByNodeId.get(id) === sticker ? null : sticker;
      commitBoardChange('更新节点贴纸', {
        ...boardChanges,
        nodes: { ...boardChanges.nodes, [id]: { ...node, sticker: nextVal } },
      });
    },
    [nodeById, stickerByNodeId, boardChanges, commitBoardChange]
  );

  const reparentNode = useCallback(
    (sourceId: string, nextParentId: string | null) => {
      const source = nodeById.get(sourceId);
      if (!source || source.parentId === nextParentId) return;
      if (nextParentId) {
        const sub = descendants(board.nodes, sourceId);
        if (sub.has(nextParentId)) return;
      }
      const siblings = (childrenMap.get(nextParentId) ?? []).filter((n) => n.id !== sourceId);
      const maxOrder = siblings.reduce((m, n) => Math.max(m, n.order), 0);
      if (nextParentId && collapsedIds.has(nextParentId)) {
        setCollapsedIds((prev) => {
          const next = new Set(prev);
          next.delete(nextParentId);
          return next;
        });
      }
      commitBoardChange('调整节点层级', {
        ...boardChanges,
        nodes: {
          ...boardChanges.nodes,
          [sourceId]: { ...source, parentId: nextParentId, order: maxOrder + 1 },
        },
      });
    },
    [nodeById, board.nodes, childrenMap, collapsedIds, boardChanges, commitBoardChange]
  );

  const reorderSibling = useCallback(
    (nodeId: string, delta: -1 | 1) => {
      const node = nodeById.get(nodeId);
      if (!node) return;
      const siblings = [...(childrenMap.get(node.parentId) ?? [])];
      const idx = siblings.findIndex((s) => s.id === nodeId);
      const swapIdx = idx + delta;
      if (idx < 0 || swapIdx < 0 || swapIdx >= siblings.length) return;
      const [moved] = siblings.splice(idx, 1);
      siblings.splice(swapIdx, 0, moved);
      const nextNodes: Record<string, MeetingNode | null> = { ...boardChanges.nodes };
      siblings.forEach((item, index) => {
        nextNodes[item.id] = { ...item, order: index };
      });
      commitBoardChange('调整节点顺序', { ...boardChanges, nodes: nextNodes });
    },
    [nodeById, childrenMap, boardChanges, commitBoardChange]
  );

  const moveNodeRelative = useCallback(
    (sourceId: string, targetId: string, position: 'before' | 'after') => {
      const source = nodeById.get(sourceId);
      const target = nodeById.get(targetId);
      if (!source || !target || sourceId === targetId) return;
      const sub = descendants(board.nodes, sourceId);
      if (sub.has(targetId)) return;
      const nextParentId = target.parentId;
      if (nextParentId && sub.has(nextParentId)) return;
      const siblings = (childrenMap.get(nextParentId) ?? []).filter((n) => n.id !== sourceId);
      const targetIdx = siblings.findIndex((n) => n.id === targetId);
      if (targetIdx < 0) return;
      const insertAt = position === 'before' ? targetIdx : targetIdx + 1;
      siblings.splice(insertAt, 0, { ...source, parentId: nextParentId });
      const nextNodes: Record<string, MeetingNode | null> = { ...boardChanges.nodes };
      siblings.forEach((item, index) => {
        nextNodes[item.id] = { ...item, order: index };
      });
      if (nextParentId && collapsedIds.has(nextParentId)) {
        setCollapsedIds((prev) => {
          const next = new Set(prev);
          next.delete(nextParentId);
          return next;
        });
      }
      commitBoardChange('调整节点位置', { ...boardChanges, nodes: nextNodes });
    },
    [nodeById, board.nodes, childrenMap, collapsedIds, boardChanges, commitBoardChange]
  );

  // Native React Flow custom association edge connect (right-center -> right-center)
  const handleConnect = useCallback(
    (conn: Connection) => {
      if (!conn.source || !conn.target || conn.source === conn.target) return;
      const exists = board.edges.some(
        (e) => (e.from === conn.source && e.to === conn.target) || (e.from === conn.target && e.to === conn.source)
      );
      if (exists) return;
      const newEdge = {
        id: `edge:${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        from: conn.source,
        to: conn.target,
        label: '',
      };
      commitBoardChange('新增白板连线', { nodes: boardChanges.nodes, edges: [...board.edges, newEdge] });
      setSelectedEdgeId(`custom:${newEdge.id}`);
    },
    [board.edges, boardChanges.nodes, commitBoardChange]
  );

  const deleteCustomEdge = useCallback(
    (flowEdgeId: string) => {
      if (!flowEdgeId.startsWith('custom:')) return;
      const rawId = flowEdgeId.slice('custom:'.length);
      commitBoardChange('删除白板连线', {
        nodes: boardChanges.nodes,
        edges: board.edges.filter((e) => e.id !== rawId),
      });
      setSelectedEdgeId(null);
    },
    [board.edges, boardChanges.nodes, commitBoardChange]
  );

  const startEditEdgeLabel = useCallback((flowEdgeId: string, current: string) => {
    setEditingEdgeId(flowEdgeId);
    setEdgeLabelDraft(current);
  }, []);

  const commitEditEdgeLabel = useCallback(
    (flowEdgeId: string) => {
      setEditingEdgeId(null);
      if (!flowEdgeId.startsWith('custom:')) return;
      const rawId = flowEdgeId.slice('custom:'.length);
      const trimmed = edgeLabelDraft.trim();
      commitBoardChange('编辑连线标签', {
        nodes: boardChanges.nodes,
        edges: board.edges.map((e) => (e.id === rawId ? { ...e, label: trimmed } : e)),
      });
    },
    [edgeLabelDraft, board.edges, boardChanges.nodes, commitBoardChange]
  );

  const cancelEditEdgeLabel = useCallback(() => setEditingEdgeId(null), []);

  // Build React Flow nodes
  const flowNodes = useMemo<TapeFlowNode[]>(() => {
    const result: TapeFlowNode[] = [];
    for (const node of board.nodes) {
      if (!layout.visibleIds.has(node.id)) continue;
      const box = layout.boxes.get(node.id);
      if (!box) continue;
      const kids = childrenMap.get(node.id) ?? [];
      const sticker = stickerByNodeId.get(node.id);
      const dimmed = stickerFilter !== 'all' && sticker !== stickerFilter;
      const pos = dragOverride && dragOverride.id === node.id ? { x: dragOverride.x, y: dragOverride.y } : { x: box.x, y: box.y };

      result.push({
        id: node.id,
        type: 'tapeNode',
        position: pos,
        selected: selectedNodeId === node.id,
        data: {
          text: node.text,
          depth: box.depth,
          isRoot: box.depth === 0,
          isComment: Boolean(node.isComment),
          isGuidedRegion: node.id.startsWith('region:'),
          speakerName: node.speakerId ? speakers[node.speakerId]?.displayName : undefined,
          showSpeaker,
          stickerDef: sticker ? stickerDefMap.get(sticker) : undefined,
          stickerDisplay,
          hasChildren: kids.length > 0,
          childCount: kids.length,
          collapsed: collapsedIds.has(node.id),
          dimmed,
          isSelected: selectedNodeId === node.id,
          isDropTarget: dropTargetId === node.id,
          isEditing: editingNodeId === node.id,
          editingDraft,
          fontSize: nodeFontSize,
          metaSize: metaFontSize,
          radius: nodeRadius,
          strokeWidth: nodeStroke,
          onToggleCollapse: toggleCollapse,
          onStartEdit: startEditNode,
          onChangeDraft: setEditingDraft,
          onCommitEdit: commitEditNode,
          onCancelEdit: cancelEditNode,
          onContextMenu: openNodeContextMenu,
        },
      });
    }
    return result;
  }, [
    board.nodes,
    layout,
    childrenMap,
    stickerByNodeId,
    stickerDefMap,
    stickerDisplay,
    showSpeaker,
    stickerFilter,
    dragOverride,
    selectedNodeId,
    speakers,
    collapsedIds,
    dropTargetId,
    editingNodeId,
    editingDraft,
    nodeFontSize,
    metaFontSize,
    nodeRadius,
    nodeStroke,
    toggleCollapse,
    startEditNode,
    commitEditNode,
    cancelEditNode,
    openNodeContextMenu,
  ]);

  // Build React Flow edges (90° vertical tree edges + right-center custom association edges)
  const flowEdges = useMemo<TapeFlowEdge[]>(() => {
    const result: TapeFlowEdge[] = [];
    for (const node of board.nodes) {
      if (!node.parentId || !layout.visibleIds.has(node.id) || !layout.visibleIds.has(node.parentId)) continue;
      const dimmed =
        stickerFilter !== 'all' &&
        stickerByNodeId.get(node.id) !== stickerFilter &&
        stickerByNodeId.get(node.parentId) !== stickerFilter;
      const highlighted = selectedNodeId === node.id || selectedNodeId === node.parentId;
      result.push({
        id: `tree:${node.parentId}->${node.id}`,
        type: 'treeOrthogonal',
        source: node.parentId,
        sourceHandle: 'tree-out',
        target: node.id,
        targetHandle: 'tree-in',
        selectable: false,
        focusable: false,
        data: { dimmed, highlighted },
      });
    }

    board.edges.forEach((edge, idx) => {
      if (!layout.visibleIds.has(edge.from) || !layout.visibleIds.has(edge.to)) return;
      const flowId = `custom:${edge.id}`;
      const fromBox = layout.boxes.get(edge.from);
      const toBox = layout.boxes.get(edge.to);
      const fromTree = fromBox ? layout.treeOrigins.get(fromBox.rootId) : undefined;
      const toTree = toBox ? layout.treeOrigins.get(toBox.rootId) : undefined;
      const gutterX = Math.max(
        fromTree ? fromTree.x + fromTree.width : 0,
        toTree ? toTree.x + toTree.width : 0
      );
      const dimmed =
        stickerFilter !== 'all' &&
        stickerByNodeId.get(edge.from) !== stickerFilter &&
        stickerByNodeId.get(edge.to) !== stickerFilter;
      const highlighted = selectedNodeId === edge.from || selectedNodeId === edge.to || selectedEdgeId === flowId;
      result.push({
        id: flowId,
        type: 'assocOrthogonal',
        source: edge.from,
        sourceHandle: 'assoc',
        target: edge.to,
        targetHandle: 'assoc',
        selected: selectedEdgeId === flowId,
        markerEnd: {
          type: MarkerType.ArrowClosed,
          width: 11,
          height: 11,
          color: highlighted ? 'var(--accent-brick)' : 'var(--ink-faint)',
        },
        data: {
          label: edge.label,
          gutterX,
          gutterOffset: (idx % 4) * 14,
          dimmed,
          highlighted,
          isEditingLabel: editingEdgeId === flowId,
          editingDraft: edgeLabelDraft,
          onStartEditLabel: startEditEdgeLabel,
          onChangeLabelDraft: setEdgeLabelDraft,
          onCommitLabel: commitEditEdgeLabel,
          onCancelLabel: cancelEditEdgeLabel,
        },
      });
    });

    return result;
  }, [
    board.nodes,
    board.edges,
    layout.visibleIds,
    layout.boxes,
    layout.treeOrigins,
    stickerFilter,
    stickerByNodeId,
    selectedNodeId,
    selectedEdgeId,
    editingEdgeId,
    edgeLabelDraft,
    startEditEdgeLabel,
    commitEditEdgeLabel,
    cancelEditEdgeLabel,
  ]);

  // Capture React Flow DOM dimension measurements + active drag position
  const handleNodesChange: OnNodesChange<TapeFlowNode> = useCallback((changes) => {
    let dimsChanged = false;
    for (const change of changes) {
      if (change.type === 'dimensions' && change.dimensions) {
        const prev = measuredSizesRef.current.get(change.id);
        const w = Math.ceil(change.dimensions.width);
        const h = Math.ceil(change.dimensions.height);
        if (w > 20 && h > 20 && (!prev || Math.abs(prev.width - w) > 2 || Math.abs(prev.height - h) > 2)) {
          measuredSizesRef.current.set(change.id, { width: w, height: h });
          dimsChanged = true;
        }
      } else if (change.type === 'position' && change.dragging && change.position) {
        setDragOverride({ id: change.id, x: change.position.x, y: change.position.y });
      }
    }
    if (dimsChanged) setMeasureVersion((v) => v + 1);
  }, []);

  // Pointer-based deterministic drag intent (zero accidental neighbor swallowing + drag-out to detach)
  const handleNodeDrag: OnNodeDrag<TapeFlowNode> = useCallback(
    (event, dragged) => {
      const origBox = layout.boxes.get(dragged.id);
      const draggedNode = nodeById.get(dragged.id);
      if (!origBox || !draggedNode) {
        dragIntentRef.current = null;
        setDragIntent(null);
        return;
      }

      // 18px deadzone prevents accidental reparenting on click jitter or tiny nudges
      const distMoved = Math.hypot(dragged.position.x - origBox.x, dragged.position.y - origBox.y);
      if (distMoved < 18) {
        dragIntentRef.current = null;
        setDragIntent(null);
        return;
      }

      const clientPt = pointerClientXY(event);
      const pt = clientPt
        ? rf.screenToFlowPosition(clientPt)
        : { x: dragged.position.x + origBox.width / 2, y: dragged.position.y + origBox.height / 2 };

      const sub = descendants(board.nodes, dragged.id);
      let nextIntent: DragIntent | null = null;
      let nearAnyNode = false;
      const draggingRoot = draggedNode.parentId === null;

      // 4a: When dragging a top-level topic tree, check horizontal left/right slots between topic trees first
      if (draggingRoot) {
        const halfGap = Math.max(14, Math.round(boardTreeGap / 2));
        for (const root of rootNodes) {
          if (root.id === dragged.id || sub.has(root.id)) continue;
          const box = layout.boxes.get(root.id);
          if (!box) continue;
          if (pt.y < box.y - 26 || pt.y > box.y + box.height + 48) continue;

          if (pt.x >= box.x - boardTreeGap && pt.x < box.x + box.width * 0.24) {
            nextIntent = {
              kind: 'before',
              targetId: root.id,
              parentId: null,
              lineX: box.x - halfGap,
              lineY: box.y,
              lineW: 3,
              lineH: box.height,
              vertical: true,
              label: `松手移至「${shortNodeTitle(root.text)}」左侧`,
            };
            break;
          }
          if (pt.x > box.x + box.width * 0.76 && pt.x <= box.x + box.width + boardTreeGap) {
            const origin = layout.treeOrigins.get(root.id);
            const rightEdge = origin ? origin.x + origin.width : box.x + box.width;
            nextIntent = {
              kind: 'after',
              targetId: root.id,
              parentId: null,
              lineX: rightEdge + halfGap,
              lineY: box.y,
              lineW: 3,
              lineH: box.height,
              vertical: true,
              label: `松手移至「${shortNodeTitle(root.text)}」右侧`,
            };
            break;
          }
        }
      }

      if (!nextIntent) {
        for (const [candidateId, box] of layout.boxes) {
          if (candidateId === dragged.id || sub.has(candidateId)) continue;

          if (
            pt.x >= box.x - 36 &&
            pt.x <= box.x + box.width + 36 &&
            pt.y >= box.y - 36 &&
            pt.y <= box.y + box.height + 36
          ) {
            nearAnyNode = true;
          }

          // Pointer must actually enter the target card column & vertical band (not 1px card-box brush)
          if (pt.x >= box.x - 6 && pt.x <= box.x + box.width + 6 && pt.y >= box.y - 7 && pt.y <= box.y + box.height + 7) {
            const targetNode = nodeById.get(candidateId);
            if (!targetNode) continue;
            const relY = (pt.y - box.y) / Math.max(1, box.height);
            if (targetNode.parentId !== null && relY < 0.24) {
              nextIntent = {
                kind: 'before',
                targetId: candidateId,
                parentId: targetNode.parentId,
                lineX: box.x,
                lineY: box.y - 8,
                lineW: box.width,
                label: `松手移至「${shortNodeTitle(targetNode.text)}」上方`,
              };
            } else if (targetNode.parentId !== null && relY > 0.76) {
              nextIntent = {
                kind: 'after',
                targetId: candidateId,
                parentId: targetNode.parentId,
                lineX: box.x,
                lineY: box.y + box.height + 7,
                lineW: box.width,
                label: `松手移至「${shortNodeTitle(targetNode.text)}」下方`,
              };
            } else if (candidateId !== draggedNode.parentId) {
              nextIntent = {
                kind: 'child',
                targetId: candidateId,
                label: `松手并入「${shortNodeTitle(targetNode.text)}」子节点`,
              };
            }
            break;
          }
        }
      }

      // Dragged clearly into empty canvas space -> pull out as standalone node!
      if (!nextIntent && !nearAnyNode && draggedNode.parentId !== null && distMoved > 84) {
        nextIntent = {
          kind: 'detach',
          label: '松手作为独立节点',
        };
      }

      dragIntentRef.current = nextIntent;
      setDragIntent(nextIntent);
    },
    [board.nodes, layout.boxes, layout.treeOrigins, nodeById, rootNodes, boardTreeGap, rf]
  );

  const handleNodeDragStop: OnNodeDrag<TapeFlowNode> = useCallback(
    (_event, dragged) => {
      const intent = dragIntentRef.current;
      dragIntentRef.current = null;
      setDragOverride(null);
      setDragIntent(null);
      if (!intent) return;
      if (intent.kind === 'child') {
        reparentNode(dragged.id, intent.targetId);
      } else if (intent.kind === 'before' || intent.kind === 'after') {
        moveNodeRelative(dragged.id, intent.targetId, intent.kind);
      } else if (intent.kind === 'detach') {
        reparentNode(dragged.id, null);
      }
    },
    [reparentNode, moveNodeRelative]
  );

  // Smooth jump: put target topic root cleanly in the top-left of the board viewport
  const focusTopicTopLeft = useCallback(
    (rootId: string) => {
      const origin = layout.treeOrigins.get(rootId);
      if (!origin) return;
      const curZoom = rf.getZoom() || 0.92;
      void rf.setViewport({ x: -origin.x * curZoom + 48, y: -origin.y * curZoom + 48, zoom: curZoom }, { duration: 280 });
      setSelectedNodeId(rootId);
      setJumpMenuOpen(false);
    },
    [layout.treeOrigins, rf]
  );

  // Bidirectional focus when transcript or search locates a board node
  useEffect(() => {
    if (!boardLocation) return;
    const targetNode =
      nodeById.get(boardLocation.id) ??
      board.nodes.find((n) => n.id === `card:${boardLocation.id}` || n.id === `topic:${boardLocation.id}`);
    if (!targetNode) return;
    // Expand collapsed ancestors so the target node is visible
    const ancestors: string[] = [];
    let cur = targetNode.parentId;
    while (cur) {
      ancestors.push(cur);
      cur = nodeById.get(cur)?.parentId ?? null;
    }
    if (ancestors.some((id) => collapsedIds.has(id))) {
      setCollapsedIds((prev) => {
        const next = new Set(prev);
        ancestors.forEach((id) => next.delete(id));
        return next;
      });
    }
    setSelectedNodeId(targetNode.id);
    const box = layout.boxes.get(targetNode.id);
    if (box) {
      void rf.setCenter(box.x + box.width / 2, box.y + box.height / 2, { zoom: Math.max(0.85, rf.getZoom()), duration: 260 });
    }
  }, [boardLocation]);

  // Keyboard navigation & tree restructuring shortcuts (replaces fragile drag-reorder!)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (editingNodeId || editingEdgeId || quickModal) return;
      const target = e.target as Element | null;
      if (target?.closest('input, textarea, select, [contenteditable]')) return;

      if (e.key === 'Escape') {
        setSelectedNodeId(null);
        setSelectedEdgeId(null);
        setContextMenu(null);
        setJumpMenuOpen(false);
        return;
      }

      if ((e.key === 'Backspace' || e.key === 'Delete') && selectedEdgeId) {
        e.preventDefault();
        deleteCustomEdge(selectedEdgeId);
        return;
      }

      if (!selectedNodeId) return;
      const selected = nodeById.get(selectedNodeId);
      if (!selected) return;

      if (e.key === 'Backspace' || e.key === 'Delete') {
        e.preventDefault();
        deleteNodeSubtree(selectedNodeId);
      } else if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
        e.preventDefault();
        createNode(selected.parentId);
      } else if (e.key === 'Tab' && !e.shiftKey) {
        e.preventDefault();
        // Tab: indent under previous sibling if present, otherwise add a new child node
        const siblings = childrenMap.get(selected.parentId) ?? [];
        const idx = siblings.findIndex((s) => s.id === selectedNodeId);
        if (idx > 0) reparentNode(selectedNodeId, siblings[idx - 1].id);
        else createNode(selectedNodeId);
      } else if (e.key === 'Tab' && e.shiftKey) {
        e.preventDefault();
        if (selected.parentId) {
          const grandParent = nodeById.get(selected.parentId)?.parentId ?? null;
          reparentNode(selectedNodeId, grandParent);
        }
      } else if ((e.metaKey || e.ctrlKey) && e.key === 'ArrowUp') {
        e.preventDefault();
        reorderSibling(selectedNodeId, -1);
      } else if ((e.metaKey || e.ctrlKey) && e.key === 'ArrowDown') {
        e.preventDefault();
        reorderSibling(selectedNodeId, 1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    editingNodeId,
    editingEdgeId,
    quickModal,
    selectedNodeId,
    selectedEdgeId,
    nodeById,
    childrenMap,
    deleteCustomEdge,
    deleteNodeSubtree,
    createNode,
    reparentNode,
    reorderSibling,
  ]);

  const handleQuickModalSubmit = () => {
    if (!quickModal) return;
    const text = quickModal.draft.trim();
    const node = nodeById.get(quickModal.nodeId);
    setQuickModal(null);
    if (!text || !node) return;
    const segId = node.sourceSegmentIds[0];
    const seg = segId ? segments.find((s) => s.id === segId) : undefined;
    if (seg && seg.text.trim()) {
      addTranscriptComment(
        {
          segmentId: seg.id,
          sourceLang: 'original',
          quote: seg.text,
          startOffset: 0,
          endOffset: seg.text.length,
        },
        text,
        quickModal.mode
      );
    } else if (quickModal.mode === 'comment') {
      // Standalone manual board node comment -> attach as dashed comment child
      const id = `${node.id}:comment:${Date.now()}`;
      const kids = childrenMap.get(node.id) ?? [];
      commitBoardChange('添加节点评论', {
        ...boardChanges,
        nodes: {
          ...boardChanges.nodes,
          [id]: {
            id,
            parentId: node.id,
            order: kids.length + 1,
            text,
            sourceSegmentIds: [],
            visibility: 'private',
            isComment: true,
          },
        },
      });
    }
  };

  const handleGuideSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const focus = guideDraft.trim();
    if (!focus) return;
    regionController.submit({ kind: 'focus', focus });
    setGuideDraft('');
    setGuideOpen(false);
    setJumpMenuOpen(false);
  };

  const ctxNode = contextMenu ? nodeById.get(contextMenu.nodeId) : undefined;

  return (
    <section className="tape-rf-root" aria-label="实时思维白板">
      <ReactFlow
        nodes={flowNodes}
        edges={flowEdges}
        nodeTypes={TAPE_NODE_TYPES}
        edgeTypes={TAPE_EDGE_TYPES}
        connectionMode={ConnectionMode.Loose}
        onlyRenderVisibleElements={flowNodes.length > 120}
        panOnScroll
        zoomOnPinch
        panOnDrag
        minZoom={0.35}
        maxZoom={1.6}
        defaultViewport={{ x: 0, y: 0, zoom: 0.92 }}
        onNodesChange={handleNodesChange}
        onNodeDrag={handleNodeDrag}
        onNodeDragStop={handleNodeDragStop}
        onConnect={handleConnect}
        onNodeClick={(_e, node) => {
          setSelectedNodeId(node.id);
          setSelectedEdgeId(null);
          setContextMenu(null);
          const raw = nodeById.get(node.id);
          let segIds = raw?.sourceSegmentIds ?? [];
          if (segIds.length === 0) {
            const subIds = descendants(board.nodes, node.id);
            const collected: string[] = [];
            const seen = new Set<string>();
            for (const n of board.nodes) {
              if (!subIds.has(n.id)) continue;
              for (const sid of n.sourceSegmentIds) {
                if (!seen.has(sid)) {
                  seen.add(sid);
                  collected.push(sid);
                }
              }
            }
            segIds = collected;
          }
          if (segIds.length > 0) locateSegment(segIds[0], segIds);
        }}
        onEdgeClick={(_e, edge) => {
          if (edge.id.startsWith('custom:')) {
            setSelectedEdgeId(edge.id);
            setSelectedNodeId(null);
            setContextMenu(null);
          }
        }}
        onPaneClick={() => {
          setSelectedNodeId(null);
          setSelectedEdgeId(null);
          setContextMenu(null);
          setJumpMenuOpen(false);
          setGuideOpen(false);
        }}
        onMove={(_e, viewport: Viewport) => {
          setZoomPct(Math.round(viewport.zoom * 100));
        }}
        proOptions={{ hideAttribution: true }}
      >
        <Background variant={BackgroundVariant.Dots} gap={22} size={1.25} color="var(--board-dot)" />
        {(dragIntent?.kind === 'before' || dragIntent?.kind === 'after') && (
          <ViewportPortal>
            <div
              className="tape-rf-insert-line"
              data-vertical={dragIntent.vertical ? 'true' : undefined}
              style={{
                transform: `translate(${dragIntent.lineX}px, ${dragIntent.lineY}px)`,
                width: dragIntent.vertical ? 3 : dragIntent.lineW,
                height: dragIntent.vertical ? (dragIntent.lineH ?? 42) : 3,
              }}
            />
          </ViewportPortal>
        )}
        {miniMapOpen && board.nodes.length > 0 && (
          <div
            className="tape-rf-minimap-wrap fade-in"
            data-rf-menu="true"
            onMouseEnter={openMiniMap}
            onMouseLeave={scheduleCloseMiniMap}
          >
            <MiniMap
              pannable
              zoomable
              nodeColor={(n) => (n.data?.isRoot ? 'var(--ink-secondary)' : 'var(--border-strong)')}
              maskColor="rgba(37, 99, 235, 0.08)"
              nodeBorderRadius={4}
            />
          </div>
        )}
      </ReactFlow>

      {dragOverride && (
        <div className="tape-rf-drag-hint" data-active={Boolean(dragIntent)} role="status" aria-live="polite">
          {dragIntent ? dragIntent.label : '拖到卡片中部并入 · 拖到边缘排序 · 拖到空白作为独立节点'}
        </div>
      )}

      {board.nodes.length === 0 && (
        <div className="tape-rf-empty">
          <span>会议开始后，AI 会自动梳理讨论主题并实时绘制多层级白板</span>
        </div>
      )}

      {/* Bottom HUD Bar (Zoom + Hover MiniMap, Colored Stickers, Quick Jump, Prompter Controls) */}
      <div className="tape-rf-hud" data-rf-menu="true">
        {/* Zoom controls (hover reveals compact MiniMap above) */}
        <div
          className="tape-rf-hud-pill"
          aria-label="画布缩放"
          onMouseEnter={openMiniMap}
          onMouseLeave={scheduleCloseMiniMap}
        >
          <button
            type="button"
            className="tape-rf-hud-btn"
            aria-label="缩小"
            title="缩小"
            onClick={() => void rf.zoomOut({ duration: 160 })}
          >
            <Minus size={13} />
          </button>
          <span className="tape-rf-hud-zoom">{zoomPct}%</span>
          <button
            type="button"
            className="tape-rf-hud-btn"
            aria-label="放大"
            title="放大"
            onClick={() => void rf.zoomIn({ duration: 160 })}
          >
            <Plus size={13} />
          </button>
          <button
            type="button"
            className="tape-rf-hud-btn"
            aria-label="适应画布"
            title="适应画布"
            onClick={() => void rf.fitView({ padding: 0.16, maxZoom: 1.05, duration: 240 })}
          >
            <Maximize2 size={13} />
          </button>
        </div>

        {/* Inline colored sticker filter icons */}
        <div className="tape-rf-hud-pill" role="group" aria-label="贴纸筛选">
          {configuredStickers.map((item) => {
            const Icon = getStickerIcon(item.icon);
            const active = stickerFilter === item.id;
            return (
              <button
                key={item.id}
                type="button"
                className="tape-rf-hud-btn"
                data-active={active ? 'true' : undefined}
                aria-pressed={active}
                title={`仅看「${item.label}」节点`}
                aria-label={`筛选${item.label}`}
                style={{ color: item.color }}
                onClick={() => setStickerFilter((cur) => (cur === item.id ? 'all' : item.id))}
              >
                <Icon size={14} strokeWidth={2.1} />
              </button>
            );
          })}
        </div>

        {/* Quick Jump topic selector + AI Guided Topic creator */}
        <div style={{ position: 'relative' }}>
          <div className="tape-rf-hud-pill">
            <button
              type="button"
              className="tape-rf-hud-btn"
              aria-expanded={jumpMenuOpen}
              onClick={() => setJumpMenuOpen((v) => !v)}
            >
              <span>快速跳转</span>
              <span style={{ color: 'var(--ink-muted)', fontVariantNumeric: 'tabular-nums' }}>{rootNodes.length}</span>
            </button>
          </div>

          {jumpMenuOpen && (
            <div className="tape-rf-popover fade-in" role="dialog" aria-label="讨论主题快速跳转">
              <div className="tape-rf-popover-title">讨论主题</div>
              {rootNodes.length === 0 ? (
                <div style={{ padding: '6px 8px', fontSize: 12.5, color: 'var(--ink-muted)' }}>暂无讨论主题</div>
              ) : (
                rootNodes.map((root) => {
                  const subCount = Math.max(0, descendants(board.nodes, root.id).size - 1);
                  return (
                    <button
                      key={root.id}
                      type="button"
                      className="tape-rf-popover-item"
                      onClick={() => focusTopicTopLeft(root.id)}
                    >
                      <span>{root.text}</span>
                      <span className="tape-rf-popover-count">{subCount}</span>
                    </button>
                  );
                })
              )}
              <div className="tape-rf-popover-sep" />
              {!guideOpen ? (
                <button
                  type="button"
                  className="tape-rf-popover-item"
                  style={{ justifyContent: 'center', fontWeight: 550 }}
                  onClick={() => setGuideOpen(true)}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                    <Plus size={13} />
                    新增
                  </span>
                </button>
              ) : (
                <form onSubmit={handleGuideSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: 4 }}>
                  <input
                    autoFocus
                    className="tape-field"
                    maxLength={MAX_REGION_FOCUS_LENGTH}
                    value={guideDraft}
                    placeholder="输入希望 AI 持续整理的主题…"
                    style={{ fontSize: 12.5, minBlockSize: 30, padding: '4px 8px' }}
                    onChange={(e) => setGuideDraft(e.target.value)}
                  />
                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                    <button type="button" className="tape-quiet-button" onClick={() => setGuideOpen(false)}>
                      取消
                    </button>
                    <button
                      type="submit"
                      className="tape-control-button"
                      disabled={!guideDraft.trim() || viewingArchive}
                    >
                      创建主题
                    </button>
                  </div>
                </form>
              )}
            </div>
          )}
        </div>

        {/* Prompter & Meeting Control Menu slot */}
        {meetingControls}
      </div>

      {/* Node Right-Click Context Menu */}
      {contextMenu && ctxNode && (
        <div
          className="tape-rf-menu fade-in"
          data-rf-menu="true"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          role="menu"
        >
          <div className="tape-rf-menu-stickers">
            {configuredStickers.map((item) => {
              const Icon = getStickerIcon(item.icon);
              const active = stickerByNodeId.get(ctxNode.id) === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  className="tape-rf-menu-sticker-btn"
                  data-active={active ? 'true' : undefined}
                  title={item.label}
                  aria-label={item.label}
                  style={{ color: item.color }}
                  onClick={() => {
                    setNodeSticker(ctxNode.id, item.id);
                    setContextMenu(null);
                  }}
                >
                  <Icon size={15} strokeWidth={2.2} />
                </button>
              );
            })}
          </div>
          <div className="tape-rf-popover-sep" />
          <button
            type="button"
            className="tape-rf-menu-item"
            onClick={() => {
              createNode(ctxNode.id);
              setContextMenu(null);
            }}
          >
            <CornerDownRight size={14} />
            新增子节点
          </button>
          <button
            type="button"
            className="tape-rf-menu-item"
            onClick={() => {
              createNode(ctxNode.parentId);
              setContextMenu(null);
            }}
          >
            <Plus size={14} />
            新增同级节点
          </button>
          {ctxNode.parentId && (
            <button
              type="button"
              className="tape-rf-menu-item"
              onClick={() => {
                reparentNode(ctxNode.id, null);
                setContextMenu(null);
              }}
            >
              <ArrowUpLeft size={14} />
              作为独立节点
            </button>
          )}
          <div className="tape-rf-popover-sep" />
          <button
            type="button"
            className="tape-rf-menu-item"
            onClick={() => {
              setQuickModal({ mode: 'comment', nodeId: ctxNode.id, x: contextMenu.x, y: contextMenu.y, draft: '' });
              setContextMenu(null);
            }}
          >
            <MessageSquare size={14} />
            添加评论
          </button>
          {ctxNode.sourceSegmentIds[0] && (
            <>
              <button
                type="button"
                className="tape-rf-menu-item"
                onClick={() => {
                  setQuickModal({
                    mode: 'correction',
                    nodeId: ctxNode.id,
                    x: contextMenu.x,
                    y: contextMenu.y,
                    draft: '',
                  });
                  setContextMenu(null);
                }}
              >
                <Wand2 size={14} />
                提交纠错
              </button>
              <button
                type="button"
                className="tape-rf-menu-item"
                onClick={() => {
                  locateSegment(ctxNode.sourceSegmentIds[0]);
                  setContextMenu(null);
                }}
              >
                <LocateFixed size={14} />
                定位对应原话
              </button>
            </>
          )}
          <div className="tape-rf-popover-sep" />
          <button
            type="button"
            className="tape-rf-menu-item"
            data-danger="true"
            onClick={() => deleteNodeSubtree(ctxNode.id)}
          >
            <Trash2 size={14} />
            删除节点
          </button>
        </div>
      )}

      {/* Quick Comment / Correction Modal */}
      {quickModal && (
        <div
          className="tape-rf-quick-modal fade-in"
          data-rf-menu="true"
          style={{
            left: Math.min(window.innerWidth - 300, Math.max(12, quickModal.x)),
            top: Math.min(window.innerHeight - 190, Math.max(12, quickModal.y)),
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 13, fontWeight: 600 }}>
            <span>{quickModal.mode === 'comment' ? '添加节点评论' : '提交原话纠错'}</span>
            <button type="button" className="tape-icon-button" onClick={() => setQuickModal(null)}>
              <X size={14} />
            </button>
          </div>
          <textarea
            autoFocus
            value={quickModal.draft}
            placeholder={quickModal.mode === 'comment' ? '输入备忘评论…' : '输入纠错说明交给 AI 处理…'}
            onChange={(e) => setQuickModal({ ...quickModal, draft: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                handleQuickModalSubmit();
              } else if (e.key === 'Escape') {
                setQuickModal(null);
              }
            }}
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
            <button type="button" className="tape-quiet-button" onClick={() => setQuickModal(null)}>
              取消
            </button>
            <button
              type="button"
              className="tape-control-button"
              disabled={!quickModal.draft.trim()}
              onClick={handleQuickModalSubmit}
            >
              确定
            </button>
          </div>
        </div>
      )}
    </section>
  );
};
