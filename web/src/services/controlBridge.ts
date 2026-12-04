import { useMeetingStore } from '../store/useMeetingStore';
import { resolveBoardStickers } from '../utils/boardStickers';
import { boardChildren, descendants, meetingBoard, MeetingNode, nodeSticker } from '../utils/meetingBoard';
import { formatMs } from '../utils/format';
import type { SetupTab } from '../types/meeting';

interface ControlRequestMessage {
  type: 'control.request';
  id: string;
  action: string;
  params?: Record<string, unknown>;
}

function buildCurrentBoard() {
  const s = useMeetingStore.getState();
  return meetingBoard({
    topics: s.topics,
    cards: s.cards,
    boardRegions: s.boardRegions,
    customLinks: s.customLinks,
    segments: s.segments,
    boardChanges: s.boardChanges,
    boardReviewText: s.boardReviewText,
  });
}

function renderMarkdownExport(): string {
  const s = useMeetingStore.getState();
  const board = buildCurrentBoard();
  const childrenMap = boardChildren(board.nodes);
  const stickers = new Map(resolveBoardStickers(s.privacy.boardStickers).map((st) => [st.id, st.label]));

  const lines: string[] = [`# ${s.meetingTitle || '会议记录'}`, ''];
  const roots = childrenMap.get(null) ?? [];
  if (roots.length > 0) {
    lines.push('## 白板脑图', '');
    const walk = (node: MeetingNode, depth: number) => {
      const st = nodeSticker(node, s.segments);
      const badge = st ? ` [${stickers.get(st) ?? st}]` : '';
      lines.push(`${'  '.repeat(depth)}- ${node.text.replace(/\n+/g, ' ')}${badge}`);
      for (const child of childrenMap.get(node.id) ?? []) walk(child, depth + 1);
    };
    for (const root of roots) walk(root, 0);
    lines.push('');
  }

  if (s.segments.length > 0) {
    lines.push('## 转录文稿', '');
    for (const seg of s.segments) {
      const speaker = s.speakers[seg.speakerId]?.displayName || seg.speakerId || '发言人';
      const ts = formatMs(seg.startMs);
      lines.push(`- **${speaker}** (${ts}): ${seg.text}`);
      if (seg.translation) lines.push(`  > ${seg.translation}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

function handleControlAction(action: string, params: Record<string, unknown> = {}): Record<string, unknown> {
  const s = useMeetingStore.getState();

  switch (action) {
    case 'get_state': {
      const board = buildCurrentBoard();
      return {
        meetingId: s.meetingId,
        meetingTitle: s.meetingTitle,
        sessionStatus: s.sessionStatus,
        elapsedSeconds: s.elapsedSeconds,
        viewingArchive: s.viewingArchive,
        backendConnected: s.backendConnected,
        promptOpen: s.promptOpen,
        setupDrawerOpen: s.setupDrawerOpen,
        segmentCount: s.segments.length,
        speakerCount: Object.keys(s.speakers).length,
        nodeCount: board.nodes.length,
        edgeCount: board.edges.length,
        docCount: s.docs.length,
      };
    }

    case 'get_transcript': {
      const limit = typeof params.limit === 'number' && params.limit > 0 ? Math.floor(params.limit) : undefined;
      const sinceMs = typeof params.since_ms === 'number' ? params.since_ms : undefined;
      const search = typeof params.search === 'string' ? params.search.trim().toLowerCase() : '';
      let segs = s.segments;
      if (sinceMs !== undefined) segs = segs.filter((seg) => seg.startMs >= sinceMs);
      if (search) {
        segs = segs.filter(
          (seg) =>
            seg.text.toLowerCase().includes(search) ||
            (seg.translation ?? '').toLowerCase().includes(search)
        );
      }
      if (limit !== undefined) segs = segs.slice(-limit);
      return {
        total: s.segments.length,
        speakers: Object.values(s.speakers).map((sp) => ({ id: sp.id, displayName: sp.displayName })),
        segments: segs.map((seg) => ({
          id: seg.id,
          speakerId: seg.speakerId,
          speakerName: s.speakers[seg.speakerId]?.displayName || seg.speakerId,
          startMs: seg.startMs,
          endMs: seg.endMs,
          text: seg.text,
          translation: seg.translation ?? null,
          status: seg.status,
          track: seg.track,
        })),
      };
    }

    case 'get_board': {
      const board = buildCurrentBoard();
      const stickerDefs = resolveBoardStickers(s.privacy.boardStickers);
      return {
        stickers: stickerDefs,
        nodes: board.nodes.map((n) => ({
          id: n.id,
          parentId: n.parentId,
          order: n.order,
          text: n.text,
          sticker: nodeSticker(n, s.segments) ?? null,
          speakerId: n.speakerId ?? null,
          speakerName: n.speakerId ? s.speakers[n.speakerId]?.displayName ?? null : null,
          sourceSegmentIds: n.sourceSegmentIds,
          isComment: Boolean(n.isComment),
        })),
        edges: board.edges,
      };
    }

    case 'create_node': {
      const text = String(params.text ?? '').trim();
      if (!text) throw new Error('Field "text" is required.');
      const parentId = typeof params.parentId === 'string' && params.parentId.trim() ? params.parentId.trim() : null;
      const sticker = typeof params.sticker === 'string' && params.sticker.trim() ? params.sticker.trim() : undefined;
      const board = buildCurrentBoard();
      if (parentId && !board.nodes.some((n) => n.id === parentId)) {
        throw new Error(`Parent node "${parentId}" not found.`);
      }
      const siblings = boardChildren(board.nodes).get(parentId) ?? [];
      const maxOrder = siblings.reduce((m, n) => Math.max(m, n.order), 0);
      const id = `api:${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const nextNode: MeetingNode = {
        id,
        parentId,
        order: maxOrder + 1,
        text,
        sourceSegmentIds: [],
        visibility: 'shared',
        ...(sticker ? { sticker } : {}),
      };
      s.commitBoardChange('API 新增白板节点', {
        ...s.boardChanges,
        nodes: { ...s.boardChanges.nodes, [id]: nextNode },
      });
      return { node: nextNode };
    }

    case 'update_node': {
      const nodeId = String(params.nodeId ?? '').trim();
      const board = buildCurrentBoard();
      const existing = board.nodes.find((n) => n.id === nodeId);
      if (!existing) throw new Error(`Node "${nodeId}" not found.`);

      let nextParentId = existing.parentId;
      if ('parentId' in params) {
        const rawParent = params.parentId;
        nextParentId = typeof rawParent === 'string' && rawParent.trim() ? rawParent.trim() : null;
        if (nextParentId) {
          if (descendants(board.nodes, nodeId).has(nextParentId)) {
            throw new Error('Cannot reparent a node into itself or its descendant.');
          }
          if (!board.nodes.some((n) => n.id === nextParentId)) {
            throw new Error(`Target parent "${nextParentId}" not found.`);
          }
        }
      }

      const updated: MeetingNode = {
        ...existing,
        parentId: nextParentId,
        text: typeof params.text === 'string' && params.text.trim() ? params.text.trim() : existing.text,
        order: typeof params.order === 'number' && Number.isFinite(params.order) ? params.order : existing.order,
        ...('sticker' in params
          ? { sticker: typeof params.sticker === 'string' && params.sticker.trim() ? params.sticker.trim() : null }
          : {}),
      };

      s.commitBoardChange('API 更新白板节点', {
        ...s.boardChanges,
        nodes: { ...s.boardChanges.nodes, [nodeId]: updated },
      });
      return { node: updated };
    }

    case 'delete_node': {
      const nodeId = String(params.nodeId ?? '').trim();
      const board = buildCurrentBoard();
      if (!board.nodes.some((n) => n.id === nodeId)) throw new Error(`Node "${nodeId}" not found.`);
      const toRemove = descendants(board.nodes, nodeId);
      const nextNodes: Record<string, MeetingNode | null> = { ...s.boardChanges.nodes };
      for (const remId of toRemove) nextNodes[remId] = null;
      const nextEdges = board.edges.filter((edge) => !toRemove.has(edge.from) && !toRemove.has(edge.to));
      s.commitBoardChange('API 删除白板节点', { nodes: nextNodes, edges: nextEdges });
      return { deletedIds: Array.from(toRemove) };
    }

    case 'create_edge': {
      const from = String(params.from ?? '').trim();
      const to = String(params.to ?? '').trim();
      const label = typeof params.label === 'string' ? params.label.trim() : '';
      if (!from || !to || from === to) throw new Error('Distinct "from" and "to" node IDs are required.');
      const board = buildCurrentBoard();
      if (!board.nodes.some((n) => n.id === from)) throw new Error(`Source node "${from}" not found.`);
      if (!board.nodes.some((n) => n.id === to)) throw new Error(`Target node "${to}" not found.`);
      const existing = board.edges.find((e) => e.from === from && e.to === to);
      if (existing) return { edge: existing, created: false };
      const newEdge = {
        id: `edge:${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        from,
        to,
        label,
      };
      s.commitBoardChange('API 新增白板连线', {
        nodes: s.boardChanges.nodes,
        edges: [...board.edges, newEdge],
      });
      return { edge: newEdge, created: true };
    }

    case 'delete_edge': {
      const raw = String(params.edgeId ?? '').trim();
      const edgeId = raw.startsWith('custom:') ? raw.slice('custom:'.length) : raw;
      const board = buildCurrentBoard();
      const nextEdges = board.edges.filter((e) => e.id !== edgeId);
      if (nextEdges.length === board.edges.length) throw new Error(`Edge "${edgeId}" not found.`);
      s.commitBoardChange('API 删除白板连线', { nodes: s.boardChanges.nodes, edges: nextEdges });
      return { deletedEdgeId: edgeId };
    }

    case 'focus': {
      const nodeId = typeof params.nodeId === 'string' ? params.nodeId.trim() : '';
      const segmentId = typeof params.segmentId === 'string' ? params.segmentId.trim() : '';
      if (nodeId) s.locateBoardNode(nodeId);
      if (segmentId) s.locateSegment(segmentId);
      if (!nodeId && !segmentId) throw new Error('Provide "nodeId" or "segmentId".');
      return { focusedNodeId: nodeId || null, focusedSegmentId: segmentId || null };
    }

    case 'session_action': {
      const sub = String(params.action ?? '').trim();
      const subParams = (params.params && typeof params.params === 'object' ? params.params : {}) as Record<
        string,
        unknown
      >;
      switch (sub) {
        case 'set_title': {
          const title = String(subParams.title ?? '').trim();
          if (!title) throw new Error('params.title is required.');
          s.setMeetingTitle(title);
          return { meetingTitle: title };
        }
        case 'open_prompt': {
          const intent = subParams.intent === 'answer' || subParams.intent === 'speak' ? subParams.intent : 'auto';
          s.setPromptOpen(true, intent);
          return { promptOpen: true };
        }
        case 'close_prompt':
          s.setPromptOpen(false);
          return { promptOpen: false };
        case 'open_settings': {
          const validTabs: SetupTab[] = ['permissions', 'appearance', 'assistance', 'models', 'data'];
          const tab = validTabs.includes(subParams.tab as SetupTab) ? (subParams.tab as SetupTab) : undefined;
          s.setSetupDrawerOpen(true, tab);
          return { setupDrawerOpen: true, tab: tab ?? null };
        }
        case 'close_settings':
          s.setSetupDrawerOpen(false);
          return { setupDrawerOpen: false };
        case 'add_hotword': {
          const term = String(subParams.term ?? '').trim();
          if (!term) throw new Error('params.term is required.');
          s.addGlossaryTerm(
            term,
            typeof subParams.explanation === 'string' ? subParams.explanation : undefined,
            typeof subParams.aliases === 'string' ? subParams.aliases : undefined
          );
          return { addedTerm: term };
        }
        case 'add_reference_doc': {
          const title = String(subParams.title ?? '').trim();
          const content = String(subParams.content ?? '').trim();
          if (!title || !content) throw new Error('params.title and params.content are required.');
          s.addReferenceDoc(title, content, 'reference_doc', Boolean(subParams.persistent));
          return { addedDocTitle: title };
        }
        case 'rename_speaker': {
          const speakerId = String(subParams.speakerId ?? '').trim();
          const newName = String(subParams.newName ?? '').trim();
          if (!speakerId || !newName) throw new Error('params.speakerId and params.newName are required.');
          s.renameSpeaker(speakerId, newName);
          return { speakerId, newName };
        }
        case 'locate_segment': {
          const segmentId = String(subParams.segmentId ?? '').trim();
          if (!segmentId) throw new Error('params.segmentId is required.');
          s.locateSegment(segmentId);
          return { highlightedSegmentId: segmentId };
        }
        case 'clear_highlight':
          s.clearRelatedSegments();
          return { cleared: true };
        case 'undo':
          s.undo();
          return { undone: true };
        case 'redo':
          s.redo();
          return { redone: true };
        default:
          throw new Error(`Unsupported session action "${sub}".`);
      }
    }

    case 'export': {
      const fmt = params.format === 'json' ? 'json' : 'markdown';
      if (fmt === 'markdown') {
        return { format: 'markdown', content: renderMarkdownExport() };
      }
      return {
        format: 'json',
        state: handleControlAction('get_state'),
        transcript: handleControlAction('get_transcript'),
        board: handleControlAction('get_board'),
      };
    }

    default:
      throw new Error(`Unknown control action "${action}".`);
  }
}

export function startControlBridge(): () => void {
  if (typeof window === 'undefined') return () => {};
  // Only the main workspace window registers as the control target (ignore #/prompt popout)
  if (window.location.hash.startsWith('#/prompt')) return () => {};

  let disposed = false;
  let ws: WebSocket | null = null;
  let retryTimer: number | null = null;
  let retryDelay = 1200;

  const connect = () => {
    if (disposed) return;
    try {
      const host = window.location.hostname || '127.0.0.1';
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const port = window.location.port === '5173' ? '18920' : window.location.port || '18920';
      ws = new WebSocket(`${proto}//${host}:${port}/ws/control`);
    } catch {
      scheduleRetry();
      return;
    }

    ws.onopen = () => {
      retryDelay = 1200;
    };

    ws.onmessage = (event) => {
      let msg: ControlRequestMessage;
      try {
        msg = JSON.parse(String(event.data)) as ControlRequestMessage;
      } catch {
        return;
      }
      if (msg.type !== 'control.request' || !msg.id) return;
      try {
        const data = handleControlAction(msg.action, msg.params);
        ws?.send(JSON.stringify({ type: 'control.response', id: msg.id, ok: true, data }));
      } catch (err) {
        ws?.send(
          JSON.stringify({
            type: 'control.response',
            id: msg.id,
            ok: false,
            status: 400,
            error: err instanceof Error ? err.message : String(err),
          })
        );
      }
    };

    ws.onclose = () => {
      ws = null;
      scheduleRetry();
    };

    ws.onerror = () => {
      ws?.close();
    };
  };

  const scheduleRetry = () => {
    if (disposed || retryTimer !== null) return;
    retryTimer = window.setTimeout(() => {
      retryTimer = null;
      retryDelay = Math.min(6000, Math.round(retryDelay * 1.4));
      connect();
    }, retryDelay);
  };

  connect();

  return () => {
    disposed = true;
    if (retryTimer !== null) window.clearTimeout(retryTimer);
    ws?.close();
    ws = null;
  };
}
