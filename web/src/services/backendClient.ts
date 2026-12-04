import { useMeetingStore } from '../store/useMeetingStore';
import { BoardRegionContext, BoardRegionDraft } from '../types/boardRegion';
import type { TranscriptCommentAction } from '../types/meeting';
import { nativeBridge } from './nativeBridge';

const BACKEND_HTTP = 'http://127.0.0.1:18920';
const BACKEND_WS = 'ws://127.0.0.1:18920/ws/session/default';

let ws: WebSocket | null = null;
let reconnectTimer: number | null = null;
let intentionalClose = false;

export function connectBackendSession(role: 'main' | 'prompt' = 'main'): () => void {
  intentionalClose = false;

  const open = () => {
    if (intentionalClose) return;
    try {
      const socket = new WebSocket(BACKEND_WS);
      ws = socket;

      socket.onopen = () => {
        const st = useMeetingStore.getState();
        st.setBackendStatus(true, '本地 Qwen3-ASR + Nemotron-3 已就绪');
        // 仅主窗口作为唯一现场写入方同步热词与场次配置，避免独立提词浮窗重复写入
        if (role === 'main' && !st.viewingArchive) {
          const hw = st.glossary.flatMap((g) => [g.term, ...(g.aliases ?? [])]);
          syncHotwordsToBackend(hw).catch(() => {});
          syncSessionConfigToBackend({
            targetLanguage: st.privacy.targetLanguage,
            outlineEverySegments: st.privacy.outlineEverySegments,
            offlineMode: st.privacy.offlineMode,
            enableCloudLLM: st.privacy.cloudProcessingEnabled,
          }).catch(() => {});
        }
      };

      socket.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          const store = useMeetingStore.getState();

          switch (msg.type) {
            case 'system.ready': {
              const p = msg.payload || {};
              const llmLabel = p.llm?.cloudConfigured || p.llm?.localConfigured ? p.llm.model || '已配置语言模型' : '语言模型未配置';
              store.setBackendStatus(true, `本地引擎在线 · ${llmLabel}`);
              break;
            }
            case 'session.reset': {
              store.applyLiveReset(
                msg.payload?.meetingTitle || '实时本地会议转写',
                msg.payload?.epoch, msg.payload?.meetingId, msg.payload?.resumed,
              );
              break;
            }
            case 'session.start_failed': {
              if (role === 'main') {
                nativeBridge.stopCapture();
                const message = msg.payload?.message || '转录引擎启动失败，请检查设置后重试';
                store.setToastMessage(message);
                window.dispatchEvent(new CustomEvent('tape:capture-failed', { detail: message }));
              }
              break;
            }
            case 'recording.error':
            case 'asr.error': {
              if (role === 'main' && msg.payload?.message && msg.payload.epoch === store.meetingEpoch) {
                store.setToastMessage(msg.payload.message);
                useMeetingStore.setState({ engineIssue: msg.payload.message });
              }
              break;
            }
            case 'session.snapshot': {
              if (msg.payload) {
                store.applyLiveSnapshot(msg.payload);
              }
              break;
            }
            case 'session.finalized': {
              store.markSessionFinalized(msg.payload?.epoch);
              break;
            }
            case 'speaker.upsert': {
              if (msg.payload) store.upsertLiveSpeaker(msg.payload, msg.payload?.epoch);
              break;
            }
            case 'transcript.upsert': {
              if (msg.payload) store.upsertLiveSegment(msg.payload, msg.payload?.epoch);
              break;
            }
            case 'transcript.patch': {
              if (msg.payload?.id && typeof msg.payload.text === 'string') {
                store.patchSegmentRefinedText(
                  msg.payload.id,
                  msg.payload.text,
                  msg.payload.epoch,
                  msg.payload.textRevision
                );
              }
              if (msg.payload?.id && typeof msg.payload.translation === 'string') {
                store.patchSegmentTranslation(
                  msg.payload.id,
                  msg.payload.translation,
                  msg.payload.epoch,
                  msg.payload.textRevision
                );
              }
              break;
            }
            case 'board.sync': {
              if (msg.payload?.topics && msg.payload?.cards) {
                store.applyLiveBoard(msg.payload.topics, msg.payload.cards, msg.payload?.epoch);
              }
              break;
            }
            case 'audio.level': {
              if (msg.payload) {
                store.updateAudioLevel(msg.payload.track, msg.payload.rms);
              }
              break;
            }
            case 'audio.device_status': {
              if (msg.payload?.track && msg.payload?.status) {
                store.setAudioDeviceStatus(
                  msg.payload.track,
                  msg.payload.status,
                  msg.payload.message
                );
              }
              break;
            }
            case 'replay.status': {
              const p = msg.payload || {};
              store.setReplayStatus(
                p.state === 'running' || p.state === 'loading_models',
                p.message || ''
              );
              break;
            }
            default:
              break;
          }
        } catch {
          // 忽略非 JSON 心跳
        }
      };

      socket.onclose = () => {
        if (ws === socket) ws = null;
        useMeetingStore.getState().setBackendStatus(false, '本地服务未启动（演示模式）');
        if (!intentionalClose) {
          reconnectTimer = window.setTimeout(open, 4000);
        }
      };

      socket.onerror = () => {
        socket.close();
      };
    } catch {
      reconnectTimer = window.setTimeout(open, 4000);
    }
  };

  open();

  return () => {
    intentionalClose = true;
    if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
    ws?.close();
    ws = null;
  };
}

export async function startRealWavReplay(speed = 1.0): Promise<void> {
  const { privacy } = useMeetingStore.getState();
  const res = await fetch(`${BACKEND_HTTP}/api/sessions/default/replay-wav`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      speed,
      track: 'app',
      targetLanguage: privacy.targetLanguage,
      enableCloudLLM: !privacy.offlineMode && privacy.cloudProcessingEnabled,
    }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || `HTTP ${res.status}`);
  }
}

export async function stopRealWavReplay(finalize = true): Promise<void> {
  await fetch(
    `${BACKEND_HTTP}/api/sessions/default/replay-stop?finalize=${finalize ? 'true' : 'false'}`,
    { method: 'POST' }
  );
}

function meetingModelHeaders(): Record<string, string> {
  const id = useMeetingStore.getState().meetingId;
  return { 'Content-Type': 'application/json', ...(id ? { 'X-Tape-Meeting': id } : {}) };
}

function setModelIssue(epoch: number, message?: string) {
  if (useMeetingStore.getState().meetingEpoch === epoch) useMeetingStore.setState({ modelIssue: message });
}

export async function askSelectionViaBackend(params: {
  segmentId: string;
  quote: string;
  question: string;
  contextText: string;
  docs?: { id: string; title: string; excerpt: string; fullText?: string }[];
  offlineMode: boolean;
}): Promise<{ answer: string; degraded?: boolean; latencyMs?: number } | null> {
  const epoch = useMeetingStore.getState().meetingEpoch;
  try {
    const res = await fetch(`${BACKEND_HTTP}/api/llm/ask-selection`, {
      method: 'POST',
      headers: meetingModelHeaders(),
      body: JSON.stringify(params),
    });
    if (!res.ok) {
      setModelIssue(epoch, '语言模型异常 · 转录仍可使用');
      return null;
    }
    const result = await res.json();
    setModelIssue(epoch, result.degraded && !params.offlineMode ? '语言模型暂不可用 · 转录仍可使用' : undefined);
    return result;
  } catch {
    setModelIssue(epoch, '模型连接异常 · 可继续使用转录');
    return null;
  }
}

export async function uploadReferenceDocViaBackend(
  file: File, signal?: AbortSignal
): Promise<{ title: string; excerpt: string; fullText: string }> {
  const form = new FormData();
  form.append('file', file);
  const res = await fetch(`${BACKEND_HTTP}/api/docs/parse`, {
    method: 'POST',
    body: form,
    signal,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || `解析失败 (HTTP ${res.status})`);
  }
  return await res.json();
}

type BoardRegionResponse =
  | { status: 'ready'; draft: BoardRegionDraft }
  | { status: 'insufficient' | 'invalid' | 'unavailable' };

export async function proposeBoardRegion(
  context: BoardRegionContext, offlineMode: boolean, signal: AbortSignal
): Promise<BoardRegionResponse> {
  const res = await fetch(`${BACKEND_HTTP}/api/llm/board-region`, {
    method: 'POST',
    headers: meetingModelHeaders(),
    body: JSON.stringify({ ...context, offlineMode }),
    signal,
  });
  if (!res.ok) return { status: 'unavailable' };
  return res.json();
}

export async function fetchSpeakPromptViaBackend(params: {
  intent: 'auto' | 'answer' | 'speak';
  recentSegments: {
    id: string;
    startMs: number;
    speakerId: string;
    speakerName: string;
    text: string;
  }[];
  reviewQuotes: string[];
  pinnedMoments?: {
    id: string;
    pinTimeMs: number;
    quote: string;
    segmentIds: string[];
  }[];
  keyMarks?: {
    id: string;
    kind: string;
    text: string;
    segmentId?: string;
    cardId?: string;
  }[];
  docs: { id: string; title: string; excerpt: string }[];
  offlineMode: boolean;
}): Promise<{
  detectedMode?: 'reply' | 'proactive';
  questionSegmentId?: string | null;
  openingLine: string;
  keywords: string[];
  missingGaps: string[];
  detailedPoints: string[];
  citationSegmentIds?: string[];
  citationDocIds?: string[];
  relevantMarkIds?: string[];
  latencyMs?: number;
  degraded?: boolean;
} | null> {
  const epoch = useMeetingStore.getState().meetingEpoch;
  try {
    const res = await fetch(`${BACKEND_HTTP}/api/llm/speak-prompt`, {
      method: 'POST',
      headers: meetingModelHeaders(),
      body: JSON.stringify(params),
    });
    if (!res.ok) {
      setModelIssue(epoch, '语言模型异常 · 转录仍可使用');
      return null;
    }
    const result = await res.json();
    setModelIssue(epoch, result.degraded && !params.offlineMode ? '语言模型暂不可用 · 转录仍可使用' : undefined);
    return result;
  } catch {
    setModelIssue(epoch, '模型连接异常 · 可继续使用转录');
    return null;
  }
}

export async function reviewTranscriptComments(
  comments: { id: string; sourceLang: string; text: string; quote: string; context: string }[],
  offlineMode: boolean,
  signal: AbortSignal,
): Promise<TranscriptCommentAction[] | null> {
  try {
    const response = await fetch(`${BACKEND_HTTP}/api/llm/transcript-comments`, {
      method: 'POST', headers: meetingModelHeaders(),
      body: JSON.stringify({ comments, offlineMode }), signal,
    });
    if (!response.ok) return null;
    const { actions } = await response.json();
    return Array.isArray(actions) ? actions : null;
  } catch {
    return null;
  }
}

export async function syncTranscriptCorrections(
  epoch: number, edits: { segmentId: string; before: string; after: string; original: string; replacement: string }[],
) {
  try {
    await fetch(`${BACKEND_HTTP}/api/sessions/default/transcript-corrections`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ epoch, edits }),
    });
  } catch {
    // The local transcript keeps its revision and remains exportable.
  }
}

export async function syncTranscriptImportance(epoch: number, startMs: number, endMs: number) {
  try {
    await fetch(`${BACKEND_HTTP}/api/sessions/default/importance`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ epoch, startMs, endMs }),
    });
  } catch {
    // Local marking does not require a network acknowledgement.
  }
}

export async function syncHotwordsToBackend(hotwords: string[]): Promise<string[] | null> {
  try {
    const res = await fetch(`${BACKEND_HTTP}/api/sessions/default/hotwords`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hotwords }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data.hotwords ?? [];
  } catch {
    return null;
  }
}

export async function syncSessionConfigToBackend(params: {
  targetLanguage: 'zh' | 'en';
  outlineEverySegments: 4 | 8 | 12;
  offlineMode: boolean;
  enableCloudLLM: boolean;
}): Promise<boolean> {
  try {
    const res = await fetch(`${BACKEND_HTTP}/api/sessions/default/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function saveArchiveViaBackend(params: {
  archiveDir?: string;
  format: 'zip' | 'folder';
  meetingTitle: string;
  markdown: string;
  sessionData: Record<string, unknown>;
  boardPng?: string;
}): Promise<{
  savedPath: string;
  archiveId?: string;
  format: 'zip' | 'folder';
  sizeBytes: number;
  audioSaved?: boolean;
  writtenFiles?: string[];
}> {
  const res = await fetch(`${BACKEND_HTTP}/api/archive/save`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || `归档失败 (HTTP ${res.status})`);
  }
  return await res.json();
}

export interface ArchiveListItem {
  path: string;
  name: string;
  format: 'zip' | 'folder';
  sizeBytes: number;
  meetingTitle?: string;
  savedAt?: string;
  elapsedSeconds?: number;
  segmentCount?: number;
  cardCount?: number;
}

export async function listArchivesViaBackend(
  archiveDir?: string
): Promise<{ defaultDir: string; items: ArchiveListItem[] } | null> {
  try {
    const q = archiveDir ? `?dir=${encodeURIComponent(archiveDir)}` : '';
    const res = await fetch(`${BACKEND_HTTP}/api/archive/list${q}`);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export async function openArchivePathViaBackend(
  path: string
): Promise<{ sessionData: Record<string, unknown>; manifest?: Record<string, unknown> }> {
  const res = await fetch(`${BACKEND_HTTP}/api/archive/open`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || `读取归档失败 (HTTP ${res.status})`);
  }
  return await res.json();
}

export async function importArchiveFileViaBackend(
  file: File
): Promise<{ sessionData: Record<string, unknown>; manifest?: Record<string, unknown> }> {
  const form = new FormData();
  form.append('file', file);
  const res = await fetch(`${BACKEND_HTTP}/api/archive/import`, {
    method: 'POST',
    body: form,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || `导入归档失败 (HTTP ${res.status})`);
  }
  return await res.json();
}
