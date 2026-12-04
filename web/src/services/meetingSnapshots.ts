import type { MeetingReviewItem } from '../types/meeting';
import { meetingBoard } from '../utils/meetingBoard';
import { useMeetingStore } from '../store/useMeetingStore';

const base = 'http://127.0.0.1:18920/api/meetings';

export function meetingSnapshot(state = useMeetingStore.getState()): Record<string, unknown> {
  return {
    archiveVersion: 1,
    meetingId: state.meetingId,
    meetingTitle: state.meetingTitle,
    elapsedSeconds: state.elapsedSeconds,
    sessionStatus: state.sessionStatus,
    speakers: state.speakers,
    segments: state.segments.filter((segment) => segment.status !== 'partial'),
    topics: state.topics,
    cards: state.cards,
    customLinks: state.customLinks,
    boardRegions: state.boardRegions,
    boardChanges: state.boardChanges,
    boardReviewText: state.boardReviewText,
    pinnedMoments: state.pinnedMoments,
    qaReplies: state.qaReplies,
    reviewItems: state.reviewItems,
    reviewMessage: state.reviewMessage,
    glossary: state.glossary,
    docs: state.docs,
  };
}

export async function saveMeetingSnapshot(id: string, snapshot: Record<string, unknown>) {
  const response = await fetch(`${base}/${encodeURIComponent(id)}/snapshot`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(snapshot),
  });
  if (!response.ok) throw new Error('会议快照保存失败');
}

export async function listMeetingSnapshots(): Promise<{ meetingId: string; meetingTitle: string; sessionStatus: string }[]> {
  const response = await fetch(`${base}/snapshots`);
  if (!response.ok) return [];
  return (await response.json()).items;
}

export async function openMeetingSnapshot(id: string) {
  const response = await fetch(`${base}/${encodeURIComponent(id)}/snapshot`);
  if (!response.ok) throw new Error('会议快照读取失败');
  useMeetingStore.getState().restoreFromArchive(await response.json());
}

export async function listMeetingRecordings(id: string): Promise<[url: string, timestamp: number, track: string][]> {
  const parent = `${base}/${encodeURIComponent(id)}/recordings`;
  const response = await fetch(parent);
  if (!response.ok) return [];
  return Object.entries(await response.json() as Record<string, number>)
    .sort(([, left], [, right]) => left - right)
    .map(([file, timestamp]) => [`${parent}/${file}`, timestamp, file.includes('-mic.wav') ? '麦克风' : '系统音频']);
}

export async function listMeetingUsage(id: string): Promise<{ reportedTokens: number; reportedCalls: number; unreportedCalls: number }> {
  const response = await fetch(`${base}/${encodeURIComponent(id)}/usage`);
  if (!response.ok) throw new Error('无法读取会议用量');
  return response.json();
}

export async function runMeetingReview() {
  const state = useMeetingStore.getState();
  if (state.reviewRunning || !state.backendConnected || state.sessionStatus !== 'ended') return;
  const sameMeeting = () => {
    const current = useMeetingStore.getState();
    return current.meetingEpoch === state.meetingEpoch && current.meetingId === state.meetingId
      && current.viewingArchive === state.viewingArchive;
  };
  const board = meetingBoard(state);
  useMeetingStore.setState({ reviewRunning: true, reviewMessage: undefined });
  try {
    const response = await fetch(`${base}/review`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        meetingId: state.meetingId, offlineMode: state.privacy.offlineMode || !state.privacy.cloudProcessingEnabled,
        segments: state.segments.filter((segment) => segment.status !== 'partial'),
        nodes: board.nodes.filter((node) => node.visibility === 'shared'),
      }),
    });
    if (!response.ok) throw new Error('复核请求失败，请重试。');
    const { items, audioReviewed, audioError, failedBatches } = await response.json() as {
      items: MeetingReviewItem[]; audioReviewed: boolean; audioError?: string; failedBatches: number;
    };
    if (!sameMeeting()) return;
    const previous = useMeetingStore.getState().reviewItems;
    const seen = new Set(previous.map((item) => JSON.stringify([item.kind, item.target, item.before, item.after])));
    useMeetingStore.setState({
      reviewItems: [...previous, ...items.filter((item) => !seen.has(JSON.stringify([item.kind, item.target, item.before, item.after])))],
      reviewMessage: [audioError || (audioReviewed ? '已复核录音' : '已按文稿复核'),
        failedBatches ? `${failedBatches} 批失败，可重试` : `${items.length} 条复核建议`].join(' · '),
    });
  } catch (error) {
    if (sameMeeting()) useMeetingStore.setState({ reviewMessage: error instanceof Error ? error.message : '会议复核失败' });
  } finally {
    if (sameMeeting()) useMeetingStore.setState({ reviewRunning: false });
  }
}


export async function reviewLiveBoard() {
  const state = useMeetingStore.getState();
  const board = meetingBoard(state);
  const candidates = board.nodes.filter((node) => node.visibility === 'shared' && !(node.id in state.boardChanges.nodes)
    && node.id !== state.editingBoardId && node.sourceSegmentIds.length);
  if (!candidates.length) return;
  const response = await fetch(`${base}/review`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      meetingId: state.meetingId, boardOnly: true,
      offlineMode: state.privacy.offlineMode || !state.privacy.cloudProcessingEnabled,
      segments: state.segments.filter((segment) => segment.status !== 'partial'),
      nodes: candidates,
    }),
    signal: AbortSignal.timeout(90_000),
  });
  if (!response.ok) return;
  const { items } = await response.json() as { items: MeetingReviewItem[] };
  const current = useMeetingStore.getState();
  if (state.meetingEpoch !== current.meetingEpoch || current.sessionStatus !== 'recording' || current.viewingArchive) return;
  const byId = new Map(meetingBoard(current).nodes.map((node) => [node.id, node]));
  const reviewed = new Map<string, string>();
  for (const item of items) {
    const node = byId.get(item.target);
    if (node?.text === item.before && node.id !== current.editingBoardId && !(node.id in current.boardChanges.nodes)) {
      reviewed.set(node.id, item.after);
    }
  }
  if (!reviewed.size) return;
  useMeetingStore.setState({
    boardReviewText: { ...current.boardReviewText, ...Object.fromEntries(reviewed) },
  });
}
