/**
 * 同源多窗口增量状态镜像（Main Window <-> 独立浮窗 #/prompt）：
 * - 基于浏览器原生 BroadcastChannel，零后端开销
 * - 首次连接、主动请求或切换会议（epoch 变化）时发送完整快照；
 * - 会议进行中仅发送发生变化的字段补丁（如只切 promptIntent 时仅发几十字节，不重复序列化全量字幕与资料正文）
 * - 独立浮窗点击依据条目或回顾项时，反向广播 locateSegment / openDocPreview 给主窗口并唤醒主窗口
 */

import { useMeetingStore } from '../store/useMeetingStore';
import {
  BoardCard,
  PinnedMoment,
  PrivacySettings,
  ReferenceDoc,
  Speaker,
  TermEntry,
  TranscriptSegment,
} from '../types/meeting';

const CHANNEL_NAME = 'tape-meeting-sync-v1';

export interface SyncSnapshotPayload {
  meetingTitle: string;
  meetingId?: string;
  meetingEpoch: number;
  isLiveSession: boolean;
  speakers: Record<string, Speaker>;
  segments: TranscriptSegment[];
  /** 长会议下按尾部增量传送变化片段，避免整份字幕数组重复序列化 */
  segmentDelta?: TranscriptSegment[];
  cards: BoardCard[];
  glossary: TermEntry[];
  pinnedMoments: PinnedMoment[];
  docs: ReferenceDoc[];
  privacy: PrivacySettings;
  promptIntent: 'auto' | 'answer' | 'speak';
}

type SyncMessage =
  | { type: 'request_snapshot' }
  | { type: 'state_snapshot'; payload: SyncSnapshotPayload }
  | { type: 'state_patch'; payload: Partial<SyncSnapshotPayload> }
  | { type: 'locate_segment'; segmentId: string; relatedIds?: string[] }
  | { type: 'open_doc_preview'; docId: string };

let sharedChannel: BroadcastChannel | null = null;

function buildSnapshot(): SyncSnapshotPayload {
  const s = useMeetingStore.getState();
  return {
    meetingTitle: s.meetingTitle,
    meetingId: s.meetingId,
    meetingEpoch: s.meetingEpoch,
    isLiveSession: s.isLiveSession,
    speakers: s.speakers,
    segments: s.segments,
    cards: s.cards,
    glossary: s.glossary,
    pinnedMoments: s.pinnedMoments,
    docs: s.docs,
    privacy: s.privacy,
    promptIntent: s.promptIntent,
  };
}

export function initWindowSync(role: 'main' | 'prompt'): () => void {
  if (typeof BroadcastChannel === 'undefined') {
    return () => {};
  }

  const channel = new BroadcastChannel(CHANNEL_NAME);
  sharedChannel = channel;

  if (role === 'main') {
    let timer: number | null = null;
    let firstDirtyAt: number | null = null;
    let pendingPatch: Partial<SyncSnapshotPayload> = {};
    let forceFullSnapshot = false;

    const broadcastFull = () => {
      try {
        channel.postMessage({
          type: 'state_snapshot',
          payload: buildSnapshot(),
        } satisfies SyncMessage);
      } catch {
        // 忽略关闭期间的并发发送
      }
    };

    const flushPending = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      firstDirtyAt = null;
      if (forceFullSnapshot) {
        forceFullSnapshot = false;
        pendingPatch = {};
        broadcastFull();
        return;
      }
      const keys = Object.keys(pendingPatch);
      if (keys.length === 0) return;
      const patchToSend = pendingPatch;
      pendingPatch = {};
      try {
        channel.postMessage({
          type: 'state_patch',
          payload: patchToSend,
        } satisfies SyncMessage);
      } catch {
        // 忽略关闭期间的并发发送
      }
    };

    const scheduleFlush = () => {
      const now = Date.now();
      if (firstDirtyAt === null) firstDirtyAt = now;
      // 最迟 180ms 强制刷出，防止高频持续更新导致饥饿
      if (now - firstDirtyAt >= 180) {
        flushPending();
        return;
      }
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(flushPending, 40);
    };

    channel.onmessage = (event: MessageEvent<SyncMessage>) => {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === 'request_snapshot') {
        broadcastFull();
      } else if (msg.type === 'locate_segment') {
        useMeetingStore.getState().locateSegment(msg.segmentId, msg.relatedIds);
      } else if (msg.type === 'open_doc_preview') {
        useMeetingStore.getState().openDocPreview(msg.docId);
      }
    };

    // 按字段增量监听：仅发送真正发生引用变化的字段，绝不因轻量意图切换重复广播全量字幕与资料
    let prev = buildSnapshot();
    const unsub = useMeetingStore.subscribe((state) => {
      if (state.meetingEpoch !== prev.meetingEpoch) {
        prev = buildSnapshot();
        forceFullSnapshot = true;
        scheduleFlush();
        return;
      }

      let changed = false;
      if (state.meetingTitle !== prev.meetingTitle) {
        pendingPatch.meetingTitle = state.meetingTitle;
        changed = true;
      }
      if (state.isLiveSession !== prev.isLiveSession) {
        pendingPatch.isLiveSession = state.isLiveSession;
        changed = true;
      }
      if (state.speakers !== prev.speakers) {
        pendingPatch.speakers = state.speakers;
        changed = true;
      }
      if (state.segments !== prev.segments) {
        // 若仅尾部追加或局部更新少量片段，仅发送增量 segmentDelta，不重复序列化整份长会议逐字稿
        if (state.segments.length >= prev.segments.length && prev.segments.length > 0) {
          const changedSegs: TranscriptSegment[] = [];
          for (let i = 0; i < state.segments.length; i++) {
            if (state.segments[i] !== prev.segments[i]) {
              changedSegs.push(state.segments[i]);
            }
          }
          if (changedSegs.length > 0 && changedSegs.length <= 12) {
            const existingDelta = pendingPatch.segmentDelta ?? [];
            const byId = new Map(existingDelta.map((x) => [x.id, x]));
            changedSegs.forEach((x) => byId.set(x.id, x));
            pendingPatch.segmentDelta = Array.from(byId.values());
          } else {
            pendingPatch.segments = state.segments;
            delete pendingPatch.segmentDelta;
          }
        } else {
          pendingPatch.segments = state.segments;
          delete pendingPatch.segmentDelta;
        }
        changed = true;
      }
      if (state.cards !== prev.cards) {
        pendingPatch.cards = state.cards;
        changed = true;
      }
      if (state.glossary !== prev.glossary) {
        pendingPatch.glossary = state.glossary;
        changed = true;
      }
      if (state.pinnedMoments !== prev.pinnedMoments) {
        pendingPatch.pinnedMoments = state.pinnedMoments;
        changed = true;
      }
      if (state.docs !== prev.docs) {
        pendingPatch.docs = state.docs;
        changed = true;
      }
      if (state.privacy !== prev.privacy) {
        pendingPatch.privacy = state.privacy;
        changed = true;
      }
      if (state.promptIntent !== prev.promptIntent) {
        pendingPatch.promptIntent = state.promptIntent;
        changed = true;
      }

      if (changed) {
        prev = buildSnapshot();
        scheduleFlush();
      }
    });

    // 首次建立连接时广播一次完整快照
    broadcastFull();

    return () => {
      unsub();
      if (timer !== null) window.clearTimeout(timer);
      if (sharedChannel === channel) sharedChannel = null;
      channel.close();
    };
  }

  // role === 'prompt'
  channel.onmessage = (event: MessageEvent<SyncMessage>) => {
    const msg = event.data;
    if (!msg) return;
    if (msg.type === 'state_snapshot' || msg.type === 'state_patch') {
      useMeetingStore.getState().hydrateFromMirror(msg.payload);
      window.dispatchEvent(new CustomEvent('tape:mirror-hydrated', { detail: msg.type }));
    }
  };

  channel.postMessage({ type: 'request_snapshot' } satisfies SyncMessage);

  return () => {
    if (sharedChannel === channel) sharedChannel = null;
    channel.close();
  };
}

export function broadcastLocateToMain(segmentId: string, relatedIds?: string[]): void {
  sharedChannel?.postMessage({
    type: 'locate_segment',
    segmentId,
    relatedIds,
  } satisfies SyncMessage);
}

export function broadcastOpenDocToMain(docId: string): void {
  sharedChannel?.postMessage({
    type: 'open_doc_preview',
    docId,
  } satisfies SyncMessage);
}

export function requestMirrorSnapshot(): void {
  sharedChannel?.postMessage({ type: 'request_snapshot' } satisfies SyncMessage);
}
