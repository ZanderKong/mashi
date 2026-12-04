import { meetingBoard, type BoardChanges } from '../utils/meetingBoard';
import { retainTranscriptEdits } from '../utils/transcriptComments';
import type { SetupTab, TranscriptComment, TranscriptCommentAction } from '../types/meeting';
import { create } from 'zustand';
import {
  Annotation,
  AnnotationKind,
  AudioSourceState,
  AudioSelection,
  AudioTrack,
  BoardCard,
  BoardCardKind,
  BoardCustomLink,
  BoardFontScale,
  MeetingReviewItem,
  PinnedMoment,
  PrivacySettings,
  QAReply,
  ReferenceDoc,
  SessionStatus,
  SpeakCitation,
  SpeakPromptCase,
  SpeakRelevantMark,
  Speaker,
  TermEntry,
  Topic,
  TranscriptSegment,
} from '../types/meeting';
import { formatMs } from '../utils/format';
import { detailNodeKey, linkCardId, linkEndpoints } from '../utils/boardLinks';
import { boundedFontSize, BOARD_FONT_SCALE, TRANSCRIPT_FONT_SCALE, UI_FONT_SCALE } from '../utils/fontScales';
import { BoardRegion, BoardRegionRequest } from '../types/boardRegion';
import { restoreBoardRegions } from '../utils/boardRegions';
import { GEOMETRY_ORDER } from '../components/SpeakerAvatar';
import { syncHotwordsToBackend, syncSessionConfigToBackend, syncTranscriptImportance } from '../services/backendClient';
import { MacPermissionsStatus, nativeBridge } from '../services/nativeBridge';

const PENDING_SPEAKER: Speaker = {
  id: 'spk_pending', code: '?', displayName: '待确认', avatarId: 'geo_neutral', isConfirmed: false,
};
const PREFS_STORAGE_KEY = 'tape_ui_prefs_v2';

function loadSavedPrefs(): Partial<PrivacySettings> {
  try {
    if (typeof window === 'undefined') return {};
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') return parsed;
    }
    const legacy = window.localStorage.getItem('tape_font_scale_v1');
    if (legacy === 'compact' || legacy === 'standard' || legacy === 'comfortable' || legacy === 'large') {
      return { fontScale: legacy, boardFontScale: legacy, transcriptFontScale: legacy };
    }
  } catch {
    // ignore storage errors
  }
  return {};
}

function readLibrary<T>(key: string): T[] {
  try {
    const value = JSON.parse(window.localStorage.getItem(key) ?? '[]');
    return Array.isArray(value) ? value : [];
  } catch { return []; }
}

function saveLibrary(key: string, value: unknown[]) {
  try { window.localStorage.setItem(key, JSON.stringify(value)); } catch { /* Keep the in-memory list. */ }
}

const HOTWORDS_KEY = 'tape_hotwords';
const MATERIALS_KEY = 'tape_reference_materials';

function savePrefs(privacy: PrivacySettings): void {
  try {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem(
      PREFS_STORAGE_KEY,
      JSON.stringify({
        appearance: privacy.appearance,
        cloudProcessingEnabled: privacy.cloudProcessingEnabled,
        offlineMode: privacy.offlineMode,
        accentColor: privacy.accentColor,
        backgroundColor: privacy.backgroundColor,
        outlineEverySegments: privacy.outlineEverySegments,
        commentReviewIntervalSeconds: privacy.commentReviewIntervalSeconds,
        correctionBatchSize: privacy.correctionBatchSize,
        boardReviewSeconds: privacy.boardReviewSeconds,
        boardReviewNodes: privacy.boardReviewNodes,
        uiTextSize: privacy.uiTextSize,
        settingsTextSize: privacy.settingsTextSize,
        transcriptTextSize: privacy.transcriptTextSize,
        boardTextSize: privacy.boardTextSize,
        fontScale: privacy.boardFontScale,
        uiFontScale: privacy.uiFontScale,
        transcriptFontScale: privacy.transcriptFontScale,
        boardFontScale: privacy.boardFontScale,
        outlineDocFontScale: privacy.outlineDocFontScale,
        archiveDir: privacy.archiveDir,
        archiveFormat: privacy.archiveFormat,
        autoSaveArchive: privacy.autoSaveArchive,
        autosaveSeconds: privacy.autosaveSeconds,
        defaultAudioSelection: privacy.defaultAudioSelection,
        defaultTracks: privacy.defaultTracks,
        shortcuts: privacy.shortcuts,
        hideFromScreenShare: privacy.hideFromScreenShare,
        displayOrder: privacy.displayOrder,
        targetLanguage: privacy.targetLanguage,
        showBothLanguages: privacy.showBothLanguages,
        transcriptLineHeight: privacy.transcriptLineHeight,
        transcriptParagraphGap: privacy.transcriptParagraphGap,
        promptTextSize: privacy.promptTextSize,
        boardRadius: privacy.boardRadius,
        boardStroke: privacy.boardStroke,
        boardTreeGap: privacy.boardTreeGap,
        boardShowSpeaker: privacy.boardShowSpeaker,
        boardStickers: privacy.boardStickers,
        boardStickerDisplay: privacy.boardStickerDisplay,
        boardMenuStickerCols: privacy.boardMenuStickerCols,
      })
    );
  } catch {
    // ignore
  }
}

interface UndoEntry {
  epoch: number;
  label: string;
  revert: (s: MeetingStore) => Partial<MeetingStore>;
}

interface LinkAnchor {
  boardClientX: number;
  boardClientY: number;
  segmentId: string;
  nodeKey?: string;
}

interface FrozenSegmentSnapshot {
  id: string;
  startMs: number;
  speakerId: string;
  speakerName: string;
  text: string;
}

interface FrozenDocSnapshot {
  id: string;
  title: string;
  excerpt: string;
}

export interface SuspendedLiveSession {
  qaReplies?: QAReply[];
  reviewItems: MeetingReviewItem[];
  reviewMessage?: string;
  meetingTitle: string;
  meetingId?: string;
  meetingEpoch: number;
  isLiveSession: boolean;
  sessionFinalized: boolean;
  sessionStatus: SessionStatus;
  elapsedSeconds: number;
  activeSpeakerIds: string[];
  speakers: Record<string, Speaker>;
  segments: TranscriptSegment[];
  topics: Topic[];
  cards: BoardCard[];
  boardRegions: BoardRegion[];
  boardChanges: BoardChanges;
  boardReviewText: Record<string, string>;
  boardRegionRequests: BoardRegionRequest[];
  customLinks: BoardCustomLink[];
  deletedCardIds: string[];
  pinnedMoments: PinnedMoment[];
  glossary: TermEntry[];
  docs: ReferenceDoc[];
  activeTopicId: string;
}

const MAX_SUPPORTED_ARCHIVE_VERSION = 1;

export function validateTapeArchive(
  raw: unknown
): { ok: true; data: Record<string, unknown> } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: '归档格式无效：不是合法的会议对象' };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.archiveVersion !== undefined) {
    if (
      typeof obj.archiveVersion !== 'number' ||
      !Number.isInteger(obj.archiveVersion) ||
      obj.archiveVersion < 1 ||
      obj.archiveVersion > MAX_SUPPORTED_ARCHIVE_VERSION
    ) {
      return {
        ok: false,
        error: `不支持的 Tape 归档版本（v${String(obj.archiveVersion)}），请升级应用后再导入`,
      };
    }
  }
  if (!Array.isArray(obj.segments)) {
    return { ok: false, error: '该 JSON 文件不是有效的 Tape 会议归档（缺少 segments 字段）' };
  }
  const hasCoreMeta =
    typeof obj.meetingTitle === 'string' ||
    Array.isArray(obj.topics) ||
    Array.isArray(obj.cards);
  if (!hasCoreMeta) {
    return { ok: false, error: '该 JSON 文件缺少会议核心结构（title/topics/cards），已拒绝导入' };
  }
  return { ok: true, data: obj };
}

interface MeetingStore {
  meetingTitle: string;
  meetingId?: string;
  meetingEpoch: number;
  isLiveSession: boolean;
  /** 是否正处于历史归档只读/预览态（与正在进行的活动会议隔离） */
  viewingArchive: boolean;
  /** 打开历史归档时暂存的活动会议快照，后台实时事件持续写入其中 */
  suspendedLiveState: SuspendedLiveSession | null;
  sessionFinalized: boolean;
  sessionStatus: SessionStatus;
  elapsedSeconds: number;
  activeSpeakerIds: string[];

  speakers: Record<string, Speaker>;
  segments: TranscriptSegment[];
  topics: Topic[];
  cards: BoardCard[];
  boardRegions: BoardRegion[];
  boardChanges: BoardChanges;
  boardReviewText: Record<string, string>;
  boardRegionRequests: BoardRegionRequest[];
  customLinks: BoardCustomLink[];
  deletedCardIds: string[];
  draftNotes: { id: string; text: string }[];
  pinnedMoments: PinnedMoment[];
  lastPinFlashAt: number;
  glossary: TermEntry[];
  docs: ReferenceDoc[];
  audioSources: AudioSourceState[];
  audioSelection: AudioSelection;
  setAudioSelection: (patch: AudioSelection, defaults?: boolean) => void;
  speakPrompts: SpeakPromptCase[];
  qaReplies: QAReply[];
  reviewItems: MeetingReviewItem[];
  reviewRunning: boolean;
  reviewMessage?: string;
  resolveReviewItem: (id: string, accept: boolean) => void;
  privacy: PrivacySettings;

  // UI 联动状态
  activeTopicId: string;
  highlightedSegmentId: string | null;
  relatedSegmentIds: string[];
  activeLinkAnchor: LinkAnchor | null;
  locateRequestNonce: number;
  selectedDocPreview: ReferenceDoc | null;
  promptOpen: boolean;
  promptIntent: 'auto' | 'answer' | 'speak';
  activePromptIdx: number;
  setupDrawerOpen: boolean;
  setupDrawerTab: SetupTab;
  exportModalOpen: boolean;
  reviewModalOpen: boolean;
  autoScrollPaused: boolean;
  toastMessage: string | null;

  // 本地 Python 后端连接状态与 macOS 权限状态
  backendConnected: boolean;
  backendStatusText: string;
  engineIssue?: string;
  modelIssue?: string;
  liveReplayRunning: boolean;
  macPermissions: MacPermissionsStatus;

  undoStack: UndoEntry[];
  redoStack: { entry: UndoEntry; apply: UndoEntry['revert'] }[];
  redoBase?: UndoEntry[];

  // Actions
  setBackendStatus: (connected: boolean, text: string) => void;
  setReplayStatus: (running: boolean, message?: string) => void;
  setMacPermissions: (perms: MacPermissionsStatus) => void;
  setToastMessage: (message: string | null) => void;
  setAudioDeviceStatus: (
    track: AudioTrack,
    status: AudioSourceState['status'],
    message?: string
  ) => void;
  applyLiveReset: (title: string, epoch?: number, meetingId?: string, resumed?: boolean) => void;
  applyLiveSnapshot: (snapshot: {
    meetingTitle?: string;
    meetingId?: string;
    saved?: Record<string, unknown>;
    epoch?: number;
    sessionStatus?: SessionStatus;
    finalized?: boolean;
    elapsedSeconds?: number;
    speakers?: Speaker[];
    segments?: TranscriptSegment[];
    board?: { topics?: Topic[]; cards?: BoardCard[] } | null;
    topics?: Topic[];
    cards?: BoardCard[];
  }) => void;
  hydrateFromMirror: (payload: {
    meetingId?: string;
    meetingTitle?: string;
    meetingEpoch?: number;
    isLiveSession?: boolean;
    speakers?: Record<string, Speaker>;
    segments?: TranscriptSegment[];
    segmentDelta?: TranscriptSegment[];
    cards?: BoardCard[];
    glossary?: TermEntry[];
    pinnedMoments?: PinnedMoment[];
    docs?: ReferenceDoc[];
    privacy?: PrivacySettings;
    promptIntent?: 'auto' | 'answer' | 'speak';
  }) => void;
  markSessionFinalized: (epoch?: number) => void;
  applyLiveBoard: (topics: Topic[], cards: BoardCard[], epoch?: number) => void;
  upsertLiveSpeaker: (speaker: Speaker, epoch?: number) => void;
  upsertLiveSegment: (segment: TranscriptSegment, epoch?: number) => void;
  patchSegmentTranslation: (segmentId: string, translation: string, epoch?: number, textRevision?: number) => void;
  patchSegmentRefinedText: (segmentId: string, text: string, epoch?: number, textRevision?: number) => void;
  clearEngineIssues: () => void;
  exitArchivePreview: () => void;
  updateAudioLevel: (track: AudioTrack, rms: number) => void;
  setMeetingTitle: (title: string) => void;
  commitBoardChange: (label: string, change: BoardChanges) => void;
  boardLocation?: { id: string; nonce: number };
  editingBoardId?: string;
  setEditingBoardId: (id?: string) => void;
  locateBoardNode: (id: string) => void;
  setSessionStatus: (status: SessionStatus) => void;
  tickElapsed: () => void;
  setActiveTopicId: (topicId: string) => void;
  locateSegment: (segmentId: string, relatedIds?: string[]) => void;
  setActiveLinkAnchor: (anchor: LinkAnchor | null) => void;
  clearRelatedSegments: () => void;
  addCustomSubNode: (topicId: string, text: string, parentCardId?: string) => void;
  addBoardCardWithId: (
    topicId: string,
    text: string,
    options?: { insertAfterCardId?: string; kind?: BoardCardKind }
  ) => string;
  updateBoardNodeTitle: (cardId: string, newTitle: string) => void;
  deleteBoardCard: (cardId: string) => void;
  toggleCardResolved: (cardId: string) => void;
  toggleCardTag: (cardId: string, kind: 'decision' | 'question' | 'todo' | 'highlight') => void;
  updateCardDetail: (cardId: string, detailIndex: number, newText: string) => void;
  moveBoardCard: (params: {
    cardId: string;
    targetTopicId: string;
    targetCardId?: string;
    position: 'before' | 'after' | 'inside';
  }) => void;
  promoteDetailToCard: (params: {
    sourceCardId: string;
    detailIndex: number;
    targetTopicId: string;
    targetCardId?: string;
    position?: 'before' | 'after';
  }) => void;
  addCustomLink: (fromNodeKey: string, toNodeKey: string) => void;
  updateCustomLink: (
    linkId: string,
    patch: { label?: string; color?: string; dashed?: boolean; reverse?: boolean }
  ) => void;
  removeCustomLink: (linkId: string) => void;
  addTopic: (title: string) => void;
  renameTopic: (topicId: string, newTitle: string) => void;
  addDraftNote: (text: string) => void;
  updateDraftNote: (id: string, text: string) => void;
  deleteDraftNote: (id: string) => void;
  pinCurrentMoment: (captureTimeMs?: number) => void;
  setTranscriptSticker: (anchor: Pick<Annotation, 'segmentId' | 'sourceLang' | 'quote' | 'startOffset' | 'endOffset'>, kind?: 'highlight' | 'todo' | 'question') => void;
  reassignSpeakerBatch: (segmentIds: string[], speakerId: string) => void;
  editTranscript: (segmentId: string, text: string, lang?: 'original' | 'translation') => void;
  resolveCorrection: (id: string, accept: boolean, followup?: string) => void;
  addTranscriptComment: (anchor: Pick<TranscriptComment, 'sourceLang' | 'quote' | 'startOffset' | 'endOffset'> & { segmentId: string }, text: string, kind?: TranscriptComment['kind']) => boolean;
  deleteTranscriptComment: (segmentId: string, commentId: string) => void;
  applyTranscriptCommentActions: (epoch: number, actions: TranscriptCommentAction[]) => void;
  recordQAReply: (reply: {
    segmentId: string;
    quote: string;
    question: string;
    answer: string;
    anchor?: Pick<TranscriptComment, 'sourceLang' | 'startOffset' | 'endOffset'>;
  }) => void;
  removePinnedMoment: (pinId: string) => void;
  setLiveSpeakPromptResult: (prompt: {
    detectedMode?: 'reply' | 'proactive';
    openingLine: string;
    keywords: string[];
    missingGaps: string[];
    detailedPoints: string[];
    triggerQuestion?: string;
    citationSegmentIds?: string[];
    citationDocIds?: string[];
    relevantMarkIds?: string[];
    frozenSegments?: FrozenSegmentSnapshot[];
    frozenDocs?: FrozenDocSnapshot[];
    frozenMarks?: SpeakRelevantMark[];
  }) => void;
  openDocPreview: (docId: string | null) => void;
  setPromptOpen: (open: boolean, intent?: 'auto' | 'answer' | 'speak') => void;
  setActivePromptIdx: (idx: number) => void;
  setSetupDrawerOpen: (open: boolean, tab?: SetupTab) => void;
  setExportModalOpen: (open: boolean) => void;
  setReviewModalOpen: (open: boolean) => void;
  setAutoScrollPaused: (paused: boolean) => void;
  updatePrivacy: (patch: Partial<PrivacySettings>) => void;
  toggleAudioTrack: (track: AudioTrack) => void;
  setAudioTrackEnabled: (track: AudioTrack, enabled: boolean) => void;
  addReferenceDoc: (title: string, content: string, sourceType: ReferenceDoc['sourceType'], persistent?: boolean) => void;
  removeReferenceDoc: (docId: string) => void;
  addGlossaryTerm: (term: string, explanation?: string, aliases?: string) => void;
  removeGlossaryTerm: (term: string) => void;
  restoreFromArchive: (sessionData: Record<string, unknown>) => void;
  appendBoardRegion: (region: BoardRegion, epoch: number) => void;
  trackBoardRegion: (request: BoardRegionRequest, epoch: number) => void;
  commitBoardRegionRequest: (request: BoardRegionRequest, region: BoardRegion | undefined, epoch: number) => void;

  // 逐字稿交互
  addAnnotation: (params: {
    segmentId: string;
    kind: AnnotationKind;
    sourceLang: 'original' | 'translation';
    quote: string;
    startOffset: number;
    endOffset: number;
    assignee?: string;
    dueDate?: string;
  }) => void;
  toggleAnnotationVisibility: (segmentId: string, annotationId: string) => void;
  askSelectionQuestion: (segmentId: string, quote: string, prompt: string) => void;
  renameSpeaker: (speakerId: string, newName: string) => void;
  mergeSpeaker: (sourceSpeakerId: string, targetSpeakerId: string) => void;
  createSpeakerAndReassign: (params: {
    segmentId: string;
    splitQuote?: string;
    startOffset?: number;
    endOffset?: number;
  }) => void;
  reassignSegmentSpeaker: (params: {
    segmentId: string;
    targetSpeakerId: string;
    splitQuote?: string;
    startOffset?: number;
    endOffset?: number;
  }) => void;
  updateCardKind: (cardId: string, kind: BoardCardKind) => void;
  convertCardToTodo: (cardId: string) => void;

  // 撤销
  undo: () => void;
  redo: () => void;
  clearToast: () => void;
}

function dedupeStrings(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function isProtectedCard(c: BoardCard): boolean {
  return (
    c.cardId.startsWith('card_user_') ||
    Boolean(c.annotationId) ||
    c.kind === 'highlight' ||
    c.kind === 'todo' ||
    Boolean(c.userLocked) ||
    Boolean(c.manualDetails && c.manualDetails.length > 0)
  );
}

function resolveTopicIdForSegment(
  s: Pick<MeetingStore, 'topics' | 'cards' | 'activeTopicId'>,
  seg: TranscriptSegment
): { topicId: string; createdTopic?: Topic } {
  const validTopicIds = new Set(s.topics.map((t) => t.topicId));

  // 1. 若该句已被某张有效大纲卡片引用，复用其 topicId
  const linkedCard = s.cards.find(
    (c) => c.sourceSegmentIds.includes(seg.id) && validTopicIds.has(c.topicId)
  );
  if (linkedCard) return { topicId: linkedCard.topicId };

  // 2. 按时间范围匹配议题
  const rangedTopic = s.topics.find((t) =>
    t.timeRanges.some(
      (r) => r.endMs > 0 && seg.startMs >= r.startMs && seg.startMs <= r.endMs
    )
  );
  if (rangedTopic) return { topicId: rangedTopic.topicId };

  // 3. 当前活跃议题（前提是存在于 topics）
  if (validTopicIds.has(s.activeTopicId)) {
    return { topicId: s.activeTopicId };
  }

  // 4. 第一个已有议题
  if (s.topics.length > 0) {
    return { topicId: s.topics[0].topicId };
  }

  // 5. 兜底创建一个可见的「未归类议题」
  const createdTopic: Topic = {
    topicId: 'topic_uncategorized',
    title: '未归类议题',
    summary: '自动归档的人工标注与补充条目',
    timeRanges: [{ startMs: seg.startMs, endMs: seg.endMs }],
  };
  return { topicId: createdTopic.topicId, createdTopic };
}

function stableDetailIds(card: BoardCard, details: string[]): string[] {
  const available = new Map<string, string[]>();
  card.details?.forEach((detail, index) => {
    const ids = available.get(detail) ?? [];
    ids.push(card.detailIds?.[index] ?? `card:${card.cardId}:detail:${index}`);
    available.set(detail, ids);
  });
  return details.map((detail) => available.get(detail)?.shift() ?? `card:${card.cardId}:detail:${crypto.randomUUID()}`);
}

function mergeLiveBoardState(
  s: Pick<MeetingStore, 'topics' | 'cards' | 'activeTopicId' | 'deletedCardIds' | 'boardChanges'> & { editingBoardId?: string },
  incomingTopics: Topic[],
  incomingCards: BoardCard[]
): Pick<MeetingStore, 'topics' | 'cards' | 'activeTopicId'> {
  const deletedSet = new Set(s.deletedCardIds);
  const touched = new Set(Object.keys(s.boardChanges.nodes));
  if (s.editingBoardId) touched.add(s.editingBoardId);
  const filteredIncomingCards = incomingCards.filter((c) => !deletedSet.has(c.cardId));

  // 1. 保留用户手动创建、标注、待办、改名、勾完成或加过子节点的受保护卡片
  const protectedCards = s.cards.filter((card) => isProtectedCard(card) ||
    [...touched].some((id) => id === `card:${card.cardId}` || id.startsWith(`card:${card.cardId}:`)));
  const consumedProtectedIds = new Set<string>();

  // 2. 合并议题：保留新议题，同时保护超出 24 句窗口的历史议题或被受保护卡片引用的旧议题
  const incomingTopicList = incomingTopics.length > 0 ? incomingTopics : s.topics;
  const incomingTopicIds = new Set(incomingTopicList.map((t) => t.topicId));
  const earliestIncomingMs = incomingTopicList.reduce((min, t) => {
    const tMin = t.timeRanges.reduce((m, r) => Math.min(m, r.startMs), Number.POSITIVE_INFINITY);
    return Math.min(min, tMin);
  }, Number.POSITIVE_INFINITY);

  const preservedOldTopics = s.topics.filter((oldTopic) => {
    if (incomingTopicIds.has(oldTopic.topicId)) return false;
    if (oldTopic.topicId === 'live_topic_1' && incomingTopics.length > 0) return false;
    const hasProtectedRef = protectedCards.some((c) => c.topicId === oldTopic.topicId);
    const oldMaxEnd = oldTopic.timeRanges.reduce((m, r) => Math.max(m, r.endMs), 0);
    const isEarlierHistory =
      Number.isFinite(earliestIncomingMs) && oldMaxEnd > 0 && oldMaxEnd < earliestIncomingMs;
    return hasProtectedRef || isEarlierHistory;
  });

  const mergedTopics = [...preservedOldTopics, ...incomingTopicList];
  const validTopicIds = new Set(mergedTopics.map((t) => t.topicId));
  const fallbackTopicId =
    incomingTopicList[0]?.topicId ?? mergedTopics[0]?.topicId ?? 'live_topic_1';

  // 3. 将 AI 新下发卡片与受保护卡片安全合并（保留用户改名、完成状态 resolved、手动类型与子节点）
  const mergedIncoming: BoardCard[] = filteredIncomingCards.map((inc) => {
    const normalizedTopicId = validTopicIds.has(inc.topicId) ? inc.topicId : fallbackTopicId;

    let matched = protectedCards.find(
      (p) => !consumedProtectedIds.has(p.cardId) && p.cardId === inc.cardId
    );
    if (!matched && inc.sourceSegmentIds.length > 0) {
      matched = protectedCards.find(
        (p) =>
          !consumedProtectedIds.has(p.cardId) &&
          !p.cardId.startsWith('card_user_') &&
          !p.annotationId &&
          p.kind === inc.kind && p.topicId === normalizedTopicId &&
          p.sourceSegmentIds.length === inc.sourceSegmentIds.length &&
          p.sourceSegmentIds.every((sid) => inc.sourceSegmentIds.includes(sid))
      );
    }

    if (!matched) {
      return { ...inc, topicId: normalizedTopicId };
    }

    consumedProtectedIds.add(matched.cardId);
    // 若用户手动修改或删除过该卡片的子项，锁定子项列表，绝不让自动大纲把已改/已删旧项写回
    const mergedDetails = matched.detailsLocked
      ? [...(matched.details ?? [])]
      : dedupeStrings([
          ...(inc.details ?? []),
          ...(matched.manualDetails ?? matched.details ?? []),
        ]);
    const keepMatchedKind =
      matched.kind === 'highlight' ||
      matched.kind === 'todo' ||
      Boolean(matched.annotationId);

    return {
      ...inc,
      cardId: matched.cardId,
      topicId: matched.userLocked && validTopicIds.has(matched.topicId) ? matched.topicId : normalizedTopicId,
      origin: matched.origin ?? inc.origin,
      editedByUser: matched.editedByUser ?? inc.editedByUser,
      kind: keepMatchedKind ? matched.kind : inc.kind,
      status: matched.userLocked ? matched.status : inc.status,
      title: matched.userLocked ? matched.title : inc.title,
      body: matched.userLocked ? matched.body : inc.body,
      visibility: matched.visibility,
      annotationId: matched.annotationId ?? inc.annotationId,
      detailIds: stableDetailIds(matched, mergedDetails),
      details: mergedDetails.length > 0 ? mergedDetails : undefined,
      manualDetails: matched.manualDetails,
      userLocked: matched.userLocked,
      detailsLocked: matched.detailsLocked,
      version: Math.max(inc.version, matched.version) + 1,
    };
  });

  // 4. 追加未被合并进去的受保护卡片
  const remainingProtected = protectedCards
    .filter((p) => !consumedProtectedIds.has(p.cardId))
    .map((p) => (validTopicIds.has(p.topicId) ? p : { ...p, topicId: fallbackTopicId }));

  // 5. 保留来自历史已保留议题的非受保护卡片
  const preservedTopicIds = new Set(preservedOldTopics.map((t) => t.topicId));
  const existingMergedIds = new Set([
    ...mergedIncoming.map((c) => c.cardId),
    ...remainingProtected.map((c) => c.cardId),
  ]);
  const preservedHistoryCards = s.cards.filter(
    (c) =>
      preservedTopicIds.has(c.topicId) &&
      !existingMergedIds.has(c.cardId) &&
      !consumedProtectedIds.has(c.cardId)
  );

  return {
    topics: mergedTopics,
    cards: [...preservedHistoryCards, ...remainingProtected, ...mergedIncoming],
    activeTopicId: validTopicIds.has(s.activeTopicId) ? s.activeTopicId : fallbackTopicId,
  };
}

function replaceTranscriptSegment(
  state: MeetingStore, previous: TranscriptSegment, revised: TranscriptSegment, label: string,
): Partial<MeetingStore> {
  const entry: UndoEntry = {
    epoch: state.meetingEpoch,
    label,
    revert: (current) => ({
      segments: current.segments.map((segment) => segment.id === previous.id
        ? restoreTranscriptChange(previous, revised, segment) : segment),
    }),
  };
  return {
    segments: state.segments.map((segment) => segment.id === previous.id ? revised : segment),
    undoStack: [...state.undoStack.slice(-49), entry],
  };
}

function restoreTranscriptChange(previous: TranscriptSegment, applied: TranscriptSegment, current: TranscriptSegment): TranscriptSegment {
  const fields: Record<string, unknown> = {};
  for (const key of Object.keys({ ...previous, ...applied }) as (keyof TranscriptSegment)[]) {
    if (previous[key] === applied[key]) continue;
    if (key === 'comments' || key === 'annotations') {
      const saved = (previous[key] ?? []) as (TranscriptComment | Annotation)[];
      const changed = (applied[key] ?? []) as (TranscriptComment | Annotation)[];
      const from = new Map(changed.map((item) => [item.id, item]));
      const to = new Map(saved.map((item) => [item.id, item]));
      const next = new Map((current[key] ?? []).map((item) => [item.id, item]));
      for (const id of new Set([...from.keys(), ...to.keys()])) {
        if (from.get(id) === to.get(id)) continue;
        const item = to.get(id);
        if (item) next.set(id, item);
        else next.delete(id);
      }
      fields[key] = [...next.values()];
    } else if (current[key] === applied[key]) {
      fields[key] = previous[key];
    }
  }
  return { ...current, ...fields };
}

function restoreBoardChange(previous: BoardChanges, applied: BoardChanges, current: BoardChanges): BoardChanges {
  const nodes = { ...current.nodes };
  for (const id of new Set([...Object.keys(previous.nodes), ...Object.keys(applied.nodes)])) {
    if (previous.nodes[id] === applied.nodes[id] || nodes[id] !== applied.nodes[id]) continue;
    if (id in previous.nodes) nodes[id] = previous.nodes[id];
    else delete nodes[id];
  }
  return { nodes, edges: current.edges === applied.edges ? previous.edges : current.edges };
}

function reverseUndo(before: MeetingStore, undone: Partial<MeetingStore>): UndoEntry['revert'] {
  return (current) => {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(undone) as (keyof MeetingStore)[]) {
      const oldValue = before[key];
      const afterValue = undone[key];
      const currentValue = current[key];
      if (key === 'boardChanges' && undone.boardChanges) {
        result[key] = restoreBoardChange(before.boardChanges, undone.boardChanges, current.boardChanges);
      } else if (Array.isArray(oldValue) && Array.isArray(afterValue) && Array.isArray(currentValue)) {
        const id = (item: unknown) => {
          if (item && typeof item === 'object') {
            const object = item as Record<string, unknown>;
            return object.id ?? object.cardId ?? object.topicId ?? item;
          }
          return item;
        };
        const prior = new Map(oldValue.map((item) => [id(item), item]));
        const after = new Map(afterValue.map((item) => [id(item), item]));
        const changed = new Set([...prior.keys(), ...after.keys()].filter((key) => prior.get(key) !== after.get(key)));
        const live = new Map(currentValue.map((item) => [id(item), item]));
        const ordered = oldValue.flatMap((item) => {
          const key = id(item);
          if (changed.has(key)) {
            if (after.has(key) && live.has(key) && oldValue === before.segments) {
              return [restoreTranscriptChange(item as TranscriptSegment,
                after.get(key) as TranscriptSegment, live.get(key) as TranscriptSegment)];
            }
            return [item];
          }
          return live.has(key) ? [live.get(key)] : [];
        });
        result[key] = [...ordered, ...currentValue.filter((item) => !prior.has(id(item)) && !changed.has(id(item)))];
      } else if (currentValue === afterValue) {
        result[key] = oldValue;
      }
    }
    return result as Partial<MeetingStore>;
  };
}

const savedPrefs = loadSavedPrefs();

export const useMeetingStore = create<MeetingStore>((set, get) => ({
  meetingTitle: '新会议',
  meetingEpoch: 0,
  isLiveSession: false,
  viewingArchive: false,
  suspendedLiveState: null,
  sessionFinalized: false,
  sessionStatus: 'setup',
  elapsedSeconds: 0,
  activeSpeakerIds: [],

  speakers: { spk_pending: PENDING_SPEAKER },
  segments: [],
  topics: [],
  cards: [],
  boardRegions: [],
  boardChanges: { nodes: {} },
  boardReviewText: {},
  boardRegionRequests: [],
  customLinks: [],
  deletedCardIds: [],
  draftNotes: [],
  pinnedMoments: [],
  lastPinFlashAt: 0,
  glossary: readLibrary<TermEntry>(HOTWORDS_KEY),
  docs: readLibrary<ReferenceDoc>(MATERIALS_KEY),
  audioSelection: savedPrefs.defaultAudioSelection ?? {},
  audioSources: [
    { track: 'app', enabled: savedPrefs.defaultTracks?.app ?? true, deviceName: '系统音频', status: 'ok', level: 0, sampleText: '' },
    { track: 'mic', enabled: savedPrefs.defaultTracks?.mic ?? true, deviceName: '麦克风', status: 'ok', level: 0, sampleText: '' },
  ],
  speakPrompts: [],
  qaReplies: [],
  reviewItems: [],
  reviewRunning: false,
  privacy: {
    outlineEverySegments: savedPrefs.outlineEverySegments === 8 || savedPrefs.outlineEverySegments === 12 ? savedPrefs.outlineEverySegments : 4,
    commentReviewIntervalSeconds: Math.max(0, Math.min(600, savedPrefs.commentReviewIntervalSeconds ?? 60)),
    correctionBatchSize: savedPrefs.correctionBatchSize ?? 6,
    boardReviewSeconds: savedPrefs.boardReviewSeconds ?? 240,
    boardReviewNodes: savedPrefs.boardReviewNodes ?? 12,
    appearance: savedPrefs.appearance === 'dark' ? 'dark' : 'light',
    uiTextSize: boundedFontSize(savedPrefs.uiTextSize, 'ui', UI_FONT_SCALE[savedPrefs.uiFontScale ?? 'standard']?.base ?? 13.5),
    settingsTextSize: typeof savedPrefs.settingsTextSize === 'number' ? Math.max(13, Math.min(20, Math.round(savedPrefs.settingsTextSize))) : 16,
    transcriptTextSize: boundedFontSize(savedPrefs.transcriptTextSize, 'transcript', TRANSCRIPT_FONT_SCALE[savedPrefs.transcriptFontScale ?? savedPrefs.fontScale ?? 'standard']?.text ?? 15),
    boardTextSize: boundedFontSize(savedPrefs.boardTextSize, 'board', BOARD_FONT_SCALE[savedPrefs.boardFontScale ?? savedPrefs.fontScale ?? 'standard']?.card ?? 14.5),
    cloudProcessingEnabled: savedPrefs.offlineMode !== true && savedPrefs.cloudProcessingEnabled !== false,
    offlineMode: savedPrefs.offlineMode === true,
    accentColor: savedPrefs.accentColor,
    backgroundColor: savedPrefs.backgroundColor,
    hideFromScreenShare: savedPrefs.hideFromScreenShare ?? false,
    saveRawAudio: false,
    llmMode: 'deepseek',
    reduceMotion: false,
    displayOrder: savedPrefs.displayOrder ?? 'original_first',
    targetLanguage: savedPrefs.targetLanguage ?? 'zh',
    defaultAudioSelection: savedPrefs.defaultAudioSelection ?? {},
    defaultTracks: savedPrefs.defaultTracks ?? { app: true, mic: true },
    shortcuts: savedPrefs.shortcuts,
    showBothLanguages: savedPrefs.showBothLanguages ?? true,
    transcriptLineHeight: savedPrefs.transcriptLineHeight,
    transcriptParagraphGap: savedPrefs.transcriptParagraphGap,
    promptTextSize: savedPrefs.promptTextSize,
    boardRadius: savedPrefs.boardRadius,
    boardStroke: savedPrefs.boardStroke,
    boardTreeGap: savedPrefs.boardTreeGap ?? 112,
    boardShowSpeaker: savedPrefs.boardShowSpeaker ?? true,
    boardStickers: savedPrefs.boardStickers,
    boardStickerDisplay: savedPrefs.boardStickerDisplay ?? 'both',
    boardMenuStickerCols: savedPrefs.boardMenuStickerCols ?? 5,
    autosaveSeconds: savedPrefs.autosaveSeconds ?? 15,
    fontScale: savedPrefs.boardFontScale ?? savedPrefs.fontScale ?? 'standard',
    uiFontScale: savedPrefs.uiFontScale ?? 'standard',
    transcriptFontScale: savedPrefs.transcriptFontScale ?? 'standard',
    boardFontScale: savedPrefs.boardFontScale ?? savedPrefs.fontScale ?? 'standard',
    outlineDocFontScale: savedPrefs.outlineDocFontScale ?? 'standard',
    archiveDir: savedPrefs.archiveDir ?? '~/Documents/TapeMeetings',
    archiveFormat: savedPrefs.archiveFormat ?? 'zip',
    autoSaveArchive: savedPrefs.autoSaveArchive ?? false,
  },

  activeTopicId: '',
  highlightedSegmentId: null,
  relatedSegmentIds: [],
  activeLinkAnchor: null,
  locateRequestNonce: 0,
  selectedDocPreview: null,
  promptOpen: false,
  promptIntent: 'auto',
  activePromptIdx: 0,
  setupDrawerOpen: false,
  setupDrawerTab: 'permissions',
  exportModalOpen: false,
  reviewModalOpen: false,
  autoScrollPaused: false,
  toastMessage: null,

  backendConnected: false,
  backendStatusText: '等待本地引擎',
  liveReplayRunning: false,
  macPermissions: {
    mic: 'unknown',
    screenAudio: 'unknown',
    isNativeApp: false,
  },

  undoStack: [],
  redoStack: [],

  setBackendStatus: (backendConnected, backendStatusText) =>
    set({ backendConnected, backendStatusText, engineIssue: undefined }),
  setMacPermissions: (macPermissions) => set({ macPermissions }),
  setReplayStatus: (liveReplayRunning, message) =>
    set((s) => ({
      liveReplayRunning,
      toastMessage: message ? message : s.toastMessage,
    })),
  setToastMessage: (toastMessage) => set({ toastMessage }),
  setAudioDeviceStatus: (track, status, message) =>
    set((s) => ({
      audioSources: s.audioSources.map((src) =>
        src.track === track ? { ...src, status } : src
      ),
      toastMessage: message ?? s.toastMessage,
    })),

  applyLiveReset: (title, epoch, meetingId, resumed) =>
    set((s) => resumed && s.viewingArchive ? {
      meetingId, meetingTitle: title, engineIssue: undefined, meetingEpoch: epoch ?? s.meetingEpoch + 1,
      isLiveSession: true, viewingArchive: false, suspendedLiveState: null,
      sessionStatus: 'recording', sessionFinalized: false, activeSpeakerIds: [],
      undoStack: [], redoStack: [], redoBase: undefined,
    } : ({
      meetingId,
      engineIssue: undefined,
      modelIssue: undefined,
      meetingTitle: title,
      meetingEpoch: epoch !== undefined ? epoch : s.meetingEpoch + 1,
      isLiveSession: true,
      viewingArchive: false,
      suspendedLiveState: null,
      sessionFinalized: false,
      sessionStatus: 'recording',
      elapsedSeconds: 0,
      activeSpeakerIds: [],
      speakers: { spk_pending: PENDING_SPEAKER },
      segments: [],
      topics: [
        {
          topicId: 'live_topic_1',
          title: '实时讨论主线',
          summary: '正在基于本地流式转写实时沉淀议题',
          timeRanges: [{ startMs: 0, endMs: 0 }],
        },
      ],
      cards: [],
      boardRegions: [],
      boardChanges: { nodes: {} },
      boardReviewText: {},
      boardRegionRequests: !s.isLiveSession && !s.viewingArchive && s.sessionStatus === 'setup' ? s.boardRegionRequests : [],
      customLinks: [],
      deletedCardIds: [],
      draftNotes: [],
      pinnedMoments: [],
      qaReplies: [],
      reviewItems: [],
      reviewRunning: false,
      reviewMessage: undefined,
      reviewModalOpen: false,
      speakPrompts: [],
      activePromptIdx: 0,
      selectedDocPreview: null,
      docs: s.docs,
      activeTopicId: 'live_topic_1',
      highlightedSegmentId: null,
      relatedSegmentIds: [],
      activeLinkAnchor: null,
      autoScrollPaused: false,
      undoStack: [], redoStack: [], redoBase: undefined,
      boardLocation: undefined, editingBoardId: undefined,
    })),

  applyLiveSnapshot: (snapshot) =>
    set((s) => {
      // 正在查看历史归档时，WS 重连快照只更新后台暂存的活动会议，绝不覆盖正在浏览的历史归档
      if (s.viewingArchive) {
        if (!s.suspendedLiveState) return s;
        const live = s.suspendedLiveState;
        const nextEpoch = snapshot.epoch ?? live.meetingEpoch;
        if (snapshot.epoch !== undefined && snapshot.epoch !== live.meetingEpoch) return s;
        const snapTopics = snapshot.board?.topics ?? snapshot.topics ?? [];
        const snapCards = snapshot.board?.cards ?? snapshot.cards ?? [];
        const mergedSpeakers: Record<string, Speaker> = {
          ...live.speakers,
          spk_pending: PENDING_SPEAKER,
        };
        for (const sp of snapshot.speakers ?? []) {
          const existing = mergedSpeakers[sp.id];
          mergedSpeakers[sp.id] = existing?.isConfirmed ? existing : sp;
        }
        const boardState =
          snapTopics.length > 0 || snapCards.length > 0
            ? mergeLiveBoardState({ ...s, ...live }, snapTopics, snapCards)
            : { topics: live.topics, cards: live.cards, activeTopicId: live.activeTopicId };
        return {
          suspendedLiveState: {
            ...live,
            meetingTitle: snapshot.meetingTitle || live.meetingTitle,
            meetingEpoch: nextEpoch,
            sessionFinalized: snapshot.finalized ?? live.sessionFinalized,
            sessionStatus: snapshot.sessionStatus ?? live.sessionStatus,
            speakers: mergedSpeakers,
            segments: snapshot.segments ?? live.segments,
            ...boardState,
            elapsedSeconds: Math.max(live.elapsedSeconds, snapshot.elapsedSeconds ?? 0),
          },
        };
      }
      const nextEpoch = snapshot.epoch ?? s.meetingEpoch;
      const isSameEpoch =
        s.isLiveSession && snapshot.epoch !== undefined && snapshot.epoch === s.meetingEpoch;

      const snapTopics = snapshot.board?.topics ?? snapshot.topics ?? [];
      const snapCards = snapshot.board?.cards ?? snapshot.cards ?? [];
      const incomingSegments = snapshot.segments ?? [];

      // 1. 说话人合并：同场重连保留所有本地新建/已改名说话人；冷窗/换场从快照初始化
      const mergedSpeakers: Record<string, Speaker> = isSameEpoch
        ? { ...s.speakers, spk_pending: PENDING_SPEAKER }
        : { spk_pending: PENDING_SPEAKER };
      for (const sp of snapshot.speakers ?? []) {
        const existing = mergedSpeakers[sp.id];
        mergedSpeakers[sp.id] = existing?.isConfirmed ? existing : sp;
      }

      // 2. 逐字稿合并：同场重连绝不覆盖已拆句切片，且保留人工归属与标注
      let nextSegments: TranscriptSegment[];
      if (isSameEpoch) {
        const existingById = new Map(s.segments.map((seg) => [seg.id, seg]));
        const incomingIdSet = new Set(incomingSegments.map((seg) => seg.id));
        nextSegments = [];
        for (const inc of incomingSegments) {
          const splitSlices = s.segments.filter((seg) => seg.sourceSegmentId === inc.id);
          if (splitSlices.length > 0) {
            splitSlices.forEach((slice, idx) => {
              nextSegments.push(
                idx === 0 && inc.translation && !slice.translation
                  ? { ...slice, translation: inc.translation }
                  : slice
              );
            });
            continue;
          }
          const prev = existingById.get(inc.id);
          if (prev) {
            nextSegments.push({
              ...inc,
              speakerId: prev.speakerStatus === 'manual' ? prev.speakerId : inc.speakerId,
              speakerStatus: prev.speakerStatus === 'manual' ? 'manual' : inc.speakerStatus,
              ...retainTranscriptEdits(prev, inc),
              annotations: prev.annotations,
            });
          } else {
            nextSegments.push(inc);
          }
        }
        // 保留尚未落入后端快照的本地片段（如在途 partial）
        for (const seg of s.segments) {
          const origin = seg.sourceSegmentId ?? seg.id;
          if (!incomingIdSet.has(origin) && !nextSegments.some((x) => x.id === seg.id)) {
            nextSegments.push(seg);
          }
        }
      } else {
        nextSegments = incomingSegments;
      }

      const maxEndMs = nextSegments.reduce((acc, seg) => Math.max(acc, seg.endMs), 0);
      const snapElapsed =
        snapshot.elapsedSeconds !== undefined
          ? snapshot.elapsedSeconds
          : Math.round(maxEndMs / 1000);

      // 3. 白板合并：同场重连走受保护合并（保留手工卡/改名/完成态/删除墓碑）；冷窗/换场直接以快照初始化并清除演示遗留
      if (isSameEpoch) {
        const boardState =
          snapTopics.length > 0 || snapCards.length > 0
            ? mergeLiveBoardState(s, snapTopics, snapCards)
            : { topics: s.topics, cards: s.cards, activeTopicId: s.activeTopicId };
        return {
          meetingId: snapshot.meetingId ?? s.meetingId,
          meetingTitle: snapshot.meetingTitle || s.meetingTitle,
          meetingEpoch: nextEpoch,
          isLiveSession: true,
          sessionFinalized: snapshot.finalized ?? s.sessionFinalized,
          sessionStatus: snapshot.sessionStatus ?? s.sessionStatus,
          speakers: mergedSpeakers,
          segments: nextSegments,
          ...boardState,
          elapsedSeconds: Math.max(s.elapsedSeconds, snapElapsed),
        };
      }

      const saved = snapshot.saved;
      if (saved && snapshot.meetingId && saved.meetingId === snapshot.meetingId && !s.isLiveSession) {
        const durable = validateTapeArchive(saved);
        if (durable.ok) {
          const savedSegments = new Map((durable.data.segments as TranscriptSegment[]).map((segment) => [segment.id, segment]));
          const splitOrigins = new Set([...savedSegments.values()].map((segment) => segment.sourceSegmentId).filter(Boolean));
          for (const segment of incomingSegments) {
            if (!savedSegments.has(segment.id) && !splitOrigins.has(segment.id)) savedSegments.set(segment.id, segment);
          }
          const savedSpeakers = durable.data.speakers as typeof mergedSpeakers | undefined;
          return {
            meetingId: snapshot.meetingId,
            meetingTitle: snapshot.meetingTitle || String(durable.data.meetingTitle || '会议记录'),
            meetingEpoch: nextEpoch,
            isLiveSession: true,
            sessionFinalized: Boolean(snapshot.finalized),
            sessionStatus: snapshot.sessionStatus ?? 'ended',
            elapsedSeconds: Math.max(snapElapsed, Number(durable.data.elapsedSeconds ?? 0)),
            speakers: { ...mergedSpeakers, ...savedSpeakers },
            segments: [...savedSegments.values()].sort((left, right) => left.startMs - right.startMs),
            topics: Array.isArray(saved.topics) ? saved.topics as Topic[] : snapTopics,
            cards: Array.isArray(saved.cards) ? saved.cards as BoardCard[] : snapCards,
            customLinks: Array.isArray(saved.customLinks) ? saved.customLinks as BoardCustomLink[] : [],
            boardRegions: restoreBoardRegions(saved.boardRegions),
            boardChanges: saved.boardChanges && typeof saved.boardChanges === 'object' && 'nodes' in saved.boardChanges
              ? saved.boardChanges as BoardChanges : { nodes: {} },
            boardReviewText: saved.boardReviewText && typeof saved.boardReviewText === 'object'
              ? saved.boardReviewText as Record<string, string> : {},
            pinnedMoments: Array.isArray(saved.pinnedMoments) ? saved.pinnedMoments as PinnedMoment[] : [],
            reviewItems: Array.isArray(saved.reviewItems) ? saved.reviewItems as MeetingReviewItem[] : [],
            reviewMessage: typeof saved.reviewMessage === 'string' ? saved.reviewMessage : undefined,
            qaReplies: Array.isArray(saved.qaReplies) ? saved.qaReplies as QAReply[] : [],
            docs: Array.isArray(saved.docs) ? saved.docs as ReferenceDoc[] : s.docs,
          };
        }
      }
      const initTopics =
        snapTopics.length > 0
          ? snapTopics
          : [
              {
                topicId: 'live_topic_1',
                title: '实时讨论主线',
                summary: '正在基于本地流式转写实时沉淀议题',
                timeRanges: [{ startMs: 0, endMs: 0 }],
              },
            ];
      return {
        meetingId: snapshot.meetingId,
        meetingTitle: snapshot.meetingTitle || '实时会议记录',
        meetingEpoch: nextEpoch,
        isLiveSession: true,
        sessionFinalized: Boolean(snapshot.finalized),
        sessionStatus:
          snapshot.sessionStatus ?? (snapshot.finalized ? 'ended' : 'recording'),
        elapsedSeconds: snapElapsed,
        activeSpeakerIds: [],
        speakers: mergedSpeakers,
        segments: nextSegments,
        topics: initTopics,
        cards: snapCards,
        boardRegions: [],
        boardChanges: { nodes: {} },
        boardReviewText: {},
        boardRegionRequests: !s.isLiveSession && !s.viewingArchive && s.sessionStatus === 'setup' ? s.boardRegionRequests : [],
        customLinks: [],
        deletedCardIds: [],
        draftNotes: [],
        pinnedMoments: [],
        qaReplies: [],
      reviewItems: [],
      reviewRunning: false,
      reviewMessage: undefined,
        speakPrompts: [],
        activePromptIdx: 0,
        selectedDocPreview: null,
        docs: s.docs,
        activeTopicId: initTopics[0]?.topicId ?? 'live_topic_1',
        highlightedSegmentId: null,
        relatedSegmentIds: [],
        activeLinkAnchor: null,
        undoStack: [],
      };
    }),

  hydrateFromMirror: (payload) =>
    set((s) => {
      const nextEpoch = payload.meetingEpoch ?? s.meetingEpoch;
      let nextSegments = payload.segments ?? s.segments;
      if (!payload.segments && payload.segmentDelta && payload.segmentDelta.length > 0) {
        const merged = [...s.segments];
        const idxById = new Map(merged.map((seg, i) => [seg.id, i]));
        for (const deltaSeg of payload.segmentDelta) {
          const hit = idxById.get(deltaSeg.id);
          if (hit !== undefined) {
            merged[hit] = deltaSeg;
          } else {
            idxById.set(deltaSeg.id, merged.length);
            merged.push(deltaSeg);
          }
        }
        nextSegments = merged;
      }
      return {
        meetingTitle: payload.meetingTitle ?? s.meetingTitle,
        meetingEpoch: nextEpoch,
        isLiveSession: payload.isLiveSession ?? s.isLiveSession,
        speakers: payload.speakers ?? s.speakers,
        segments: nextSegments,
        cards: payload.cards ?? s.cards,
        glossary: payload.glossary ?? s.glossary,
        pinnedMoments: payload.pinnedMoments ?? s.pinnedMoments,
        docs: payload.docs ?? s.docs,
        privacy: payload.privacy ?? s.privacy,
        promptIntent: payload.promptIntent ?? s.promptIntent,
        // 切换新会议时同步清空旧提示
        speakPrompts: nextEpoch !== s.meetingEpoch ? [] : s.speakPrompts,
      };
    }),

  markSessionFinalized: (epoch) =>
    set((s) => {
      if (s.viewingArchive) {
        if (!s.suspendedLiveState) return s;
        if (epoch !== undefined && epoch !== s.suspendedLiveState.meetingEpoch) return s;
        const live = s.suspendedLiveState;
        const hasPartial = live.segments.some((seg) => seg.status === 'partial');
        return {
          suspendedLiveState: {
            ...live,
            sessionFinalized: true,
            sessionStatus: 'ended',
            activeSpeakerIds: [],
            segments: hasPartial
              ? live.segments.map((seg) => (seg.status === 'partial' ? { ...seg, status: 'final' } : seg))
              : live.segments,
          },
        };
      }
      if (epoch !== undefined && s.isLiveSession && epoch !== s.meetingEpoch) return s;
      const hasPartial = s.segments.some((seg) => seg.status === 'partial');
      return {
        sessionFinalized: true,
        sessionStatus: 'ended',
        activeSpeakerIds: [],
        segments: hasPartial
          ? s.segments.map((seg) => (seg.status === 'partial' ? { ...seg, status: 'final' } : seg))
          : s.segments,
      };
    }),

  applyLiveBoard: (incomingTopics, incomingCards, epoch) =>
    set((s) => {
      if (s.viewingArchive) {
        if (!s.suspendedLiveState) return s;
        if (epoch !== undefined && epoch !== s.suspendedLiveState.meetingEpoch) return s;
        const live = s.suspendedLiveState;
        const merged = mergeLiveBoardState(
          { ...s, ...live },
          incomingTopics,
          incomingCards
        );
        return {
          suspendedLiveState: {
            ...live,
            topics: merged.topics ?? live.topics,
            cards: merged.cards ?? live.cards,
            activeTopicId: merged.activeTopicId ?? live.activeTopicId,
          },
        };
      }
      if (epoch !== undefined && s.isLiveSession && epoch !== s.meetingEpoch) return s;
      return mergeLiveBoardState(s, incomingTopics, incomingCards);
    }),

  upsertLiveSpeaker: (speaker, epoch) =>
    set((s) => {
      if (s.viewingArchive) {
        if (!s.suspendedLiveState) return s;
        if (epoch !== undefined && epoch !== s.suspendedLiveState.meetingEpoch) return s;
        const live = s.suspendedLiveState;
        return {
          suspendedLiveState: {
            ...live,
            speakers: {
              ...live.speakers,
              [speaker.id]: live.speakers[speaker.id]?.isConfirmed ? live.speakers[speaker.id] : speaker,
            },
          },
        };
      }
      if (epoch !== undefined && s.isLiveSession && epoch !== s.meetingEpoch) return s;
      return {
        speakers: {
          ...s.speakers,
          [speaker.id]: s.speakers[speaker.id]?.isConfirmed ? s.speakers[speaker.id] : speaker,
        },
      };
    }),

  upsertLiveSegment: (segment, epoch) =>
    set((s) => {
      // 历史归档预览态：绝不把实时字幕写入历史稿；若后台有活动会议，路由写入活动会议快照
      if (s.viewingArchive) {
        if (!s.suspendedLiveState) return s;
        if (epoch !== undefined && epoch !== s.suspendedLiveState.meetingEpoch) return s;
        const live = s.suspendedLiveState;
        const idx = live.segments.findIndex((item) => item.id === segment.id);
        const nextSegments =
          idx >= 0
            ? live.segments.map((item, i) =>
                i === idx
                  ? {
                      ...segment,
                      speakerId: item.speakerStatus === 'manual' ? item.speakerId : segment.speakerId,
                      speakerStatus: item.speakerStatus === 'manual' ? 'manual' : segment.speakerStatus,
                      ...retainTranscriptEdits(item, segment),
                      annotations: item.annotations,
                    }
                  : item
              )
            : [...live.segments, segment];
        return {
          suspendedLiveState: {
            ...live,
            segments: nextSegments,
            activeSpeakerIds: segment.speakerId !== 'spk_pending' ? [segment.speakerId] : [],
            elapsedSeconds: Math.max(live.elapsedSeconds, Math.round(segment.endMs / 1000)),
          },
        };
      }
      if (epoch !== undefined && s.isLiveSession && epoch !== s.meetingEpoch) return s;
      // 若该句已被用户人工拆句（存在 sourceSegmentId === segment.id 的切片），绝不覆盖已拆文本或重复插入
      const splitSlices = s.segments.filter((item) => item.sourceSegmentId === segment.id);
      if (splitSlices.length > 0) {
        if (!segment.translation) return s;
        const firstSliceId = splitSlices[0].id;
        return {
          segments: s.segments.map((item) =>
            item.id === firstSliceId && !item.translation
              ? { ...item, translation: segment.translation }
              : item
          ),
        };
      }

      const idx = s.segments.findIndex((item) => item.id === segment.id);
      const nextSegments =
        idx >= 0
          ? s.segments.map((item, i) =>
              i === idx
                ? {
                    ...segment,
                    // 严格遵守 PRD：人工纠正优先于自动识别，且保留已有标注与已有译文
                    speakerId: item.speakerStatus === 'manual' ? item.speakerId : segment.speakerId,
                    speakerStatus:
                      item.speakerStatus === 'manual' ? 'manual' : segment.speakerStatus,
                    ...retainTranscriptEdits(item, segment),
                    annotations: item.annotations,
                  }
                : item
            )
          : [...s.segments, segment];

      // 纯离线或未连接本地后端时的本地兜底沉淀：避免在云端 LLM 实时同步时往白板塞入原始 18 字截断句
      let nextCards = s.cards;
      const isOfflineFallback =
        !s.backendConnected || s.privacy.offlineMode || !s.privacy.cloudProcessingEnabled;
      if (
        isOfflineFallback &&
        segment.status === 'final' &&
        segment.text.length >= 14 &&
        !s.cards.some((c) => c.sourceSegmentIds.includes(segment.id)) &&
        s.cards.length < 10
      ) {
        nextCards = [
          ...s.cards,
          {
            cardId: `live_card_${segment.id}`,
            topicId: s.topics[0]?.topicId ?? 'live_topic_1',
            kind: segment.intentTags?.includes('question') ? 'question' : 'opinion',
            title: segment.text.slice(0, 18),
            body: segment.text,
            speakerId: segment.speakerId,
            sourceSegmentIds: [segment.id],
            timestampMs: segment.startMs,
            visibility: 'shared',
            status: 'active',
            version: 1,
          },
        ];
      }

      // 转写可能晚于按键到达，依据音频时间给窗口补齐来源。
      const nextPinnedMoments = s.pinnedMoments.map((pin) => {
        const inWindow = segment.endMs >= pin.windowStartMs && segment.startMs <= pin.windowEndMs;
        const isPrimary = pin.primarySegmentId === segment.id;
        if (!inWindow && !isPrimary) return pin;
        if (!isPrimary && pin.segmentIds.includes(segment.id)) return pin;
        const segmentIds = pin.segmentIds.includes(segment.id) ? pin.segmentIds : [...pin.segmentIds, segment.id];
        if (isPrimary || !pin.primarySegmentId) {
          return {
            ...pin, segmentIds, primarySegmentId: segment.id,
            quote: segment.text.trim().slice(0, 64) || pin.quote,
            activeUntilFinal: segment.status === 'partial',
          };
        }
        return { ...pin, segmentIds };
      });

      return {
        segments: nextSegments,
        cards: nextCards,
        pinnedMoments: nextPinnedMoments.some((pin, index) => pin !== s.pinnedMoments[index]) ? nextPinnedMoments : s.pinnedMoments,
        activeSpeakerIds: segment.speakerId !== 'spk_pending' ? [segment.speakerId] : [],
        elapsedSeconds: Math.max(s.elapsedSeconds, Math.round(segment.endMs / 1000)),
      };
    }),

  patchSegmentTranslation: (segmentId, translation, epoch, textRevision = 0) =>
    set((s) => {
      if (s.viewingArchive) {
        if (!s.suspendedLiveState) return s;
        if (epoch !== undefined && epoch !== s.suspendedLiveState.meetingEpoch) return s;
        const live = s.suspendedLiveState;
        return {
          suspendedLiveState: {
            ...live,
            segments: live.segments.map((item) =>
              item.id === segmentId && (item.textRevision ?? 0) === textRevision ? { ...item, translation } : item
            ),
          },
        };
      }
      if (epoch !== undefined && s.isLiveSession && epoch !== s.meetingEpoch) return s;
      // 如果原句已经被拆句，只给首切片补译文，绝不回写整句文本
      const splitSlice = s.segments.find((item) => item.sourceSegmentId === segmentId);
      if (splitSlice) {
        return {
          segments: s.segments.map((item) =>
            item.id === splitSlice.id ? { ...item, translation } : item
          ),
        };
      }
      const exists = s.segments.some((item) => item.id === segmentId);
      if (!exists) return s;
      return {
        segments: s.segments.map((item) =>
          item.id === segmentId && (item.textRevision ?? 0) === textRevision ? { ...item, translation } : item
        ),
      };
    }),

  patchSegmentRefinedText: (segmentId, text, epoch, textRevision = 0) =>
    set((s) => {
      if (s.viewingArchive) {
        if (!s.suspendedLiveState) return s;
        if (epoch !== undefined && epoch !== s.suspendedLiveState.meetingEpoch) return s;
        const live = s.suspendedLiveState;
        return {
          suspendedLiveState: {
            ...live,
            segments: live.segments.map((item) =>
              item.id === segmentId && (item.textRevision ?? 0) === textRevision
                ? { ...item, rawText: item.rawText ?? item.text, text }
                : item
            ),
          },
        };
      }
      if (epoch !== undefined && s.isLiveSession && epoch !== s.meetingEpoch) return s;
      const exists = s.segments.some((item) => item.id === segmentId);
      if (!exists) return s;
      return {
        segments: s.segments.map((item) =>
          item.id === segmentId && (item.textRevision ?? 0) === textRevision
            ? { ...item, rawText: item.rawText ?? item.text, text }
            : item
        ),
      };
    }),

  clearEngineIssues: () => set({ engineIssue: undefined, modelIssue: undefined }),

  updateAudioLevel: (track, rms) =>
    set((s) => ({
      audioSources: s.audioSources.map((src) =>
        src.track === track ? { ...src, level: rms } : src
      ),
    })),

  setMeetingTitle: (meetingTitle) => set({ meetingTitle }),

  commitBoardChange: (label, boardChanges) => set((state) => ({
    boardChanges,
    undoStack: [...state.undoStack.slice(-49), {
      epoch: state.meetingEpoch, label,
      revert: (current) => ({ boardChanges: restoreBoardChange(state.boardChanges, boardChanges, current.boardChanges) }),
    }],
  })),

  setEditingBoardId: (editingBoardId) => set({ editingBoardId }),
  locateBoardNode: (id) => set((state) => ({ boardLocation: { id, nonce: (state.boardLocation?.nonce ?? 0) + 1 } })),
  setSessionStatus: (sessionStatus) =>
    set((s) => ({
      sessionStatus,
      activeSpeakerIds: sessionStatus === 'recording' && s.isLiveSession ? s.activeSpeakerIds : [],
      exportModalOpen: s.exportModalOpen,
      toastMessage:
        sessionStatus === 'ended'
          ? '已立即停止收音，可校对说话人与可见范围后导出'
          : sessionStatus === 'paused'
            ? '收音已暂停'
            : sessionStatus === 'recording' ? '正在录制' : null,
    })),
  tickElapsed: () =>
    set((s) => (s.sessionStatus === 'recording' ? { elapsedSeconds: s.elapsedSeconds + 1 } : s)),
  setActiveTopicId: (activeTopicId) => set({ activeTopicId }),
  locateSegment: (segmentId, relatedIds) =>
    set((s) => ({
      highlightedSegmentId: segmentId,
      relatedSegmentIds: relatedIds ?? [segmentId],
      locateRequestNonce: s.locateRequestNonce + 1,
      autoScrollPaused: true,
    })),
  setActiveLinkAnchor: (activeLinkAnchor) => set({ activeLinkAnchor }),
  clearRelatedSegments: () =>
    set({ relatedSegmentIds: [], highlightedSegmentId: null, activeLinkAnchor: null }),

  addCustomSubNode: (topicId, text, parentCardId) =>
    set((s) => {
      const trimmed = text.trim();
      if (!trimmed) return s;

      if (parentCardId) {
        const parent = s.cards.find((c) => c.cardId === parentCardId);
        if (!parent) return s;
        const prevDetails = parent.details ? [...parent.details] : undefined;
        const prevManualDetails = parent.manualDetails ? [...parent.manualDetails] : undefined;
        const prevUserLocked = parent.userLocked;

        const entry: UndoEntry = {
          epoch: s.meetingEpoch,
          label: `添加子节点「${trimmed.slice(0, 12)}」`,
          revert: (cur) => ({
            cards: cur.cards.map((c) =>
              c.cardId === parentCardId
                ? {
                    ...c,
                    details: prevDetails,
                    manualDetails: prevManualDetails,
                    userLocked: prevUserLocked,
                  }
                : c
            ),
          }),
        };

        return {
          cards: s.cards.map((c) =>
            c.cardId === parentCardId
              ? {
                  ...c,
                  details: [...(c.details ?? []), trimmed],
                  manualDetails: [...(c.manualDetails ?? []), trimmed],
                  userLocked: true,
                  version: c.version + 1,
                }
              : c
          ),
          undoStack: [...s.undoStack.slice(-19), entry],
          toastMessage: `已添加子节点「${trimmed.slice(0, 16)}」`,
        };
      }

      const validTopicId = s.topics.some((t) => t.topicId === topicId)
        ? topicId
        : s.topics[0]?.topicId ?? 'live_topic_1';
      const newCardId = `card_user_${Date.now()}`;
      const newCard: BoardCard = {
        cardId: newCardId,
        topicId: validTopicId,
        kind: 'opinion',
        title: trimmed,
        body: trimmed,
        speakerId: 'spk_me',
        sourceSegmentIds: s.segments.length > 0 ? [s.segments[s.segments.length - 1].id] : [],
        timestampMs: s.elapsedSeconds * 1000,
        visibility: 'private',
        status: 'active',
        version: 1,
        userLocked: true,
      };
      const entry: UndoEntry = {
        epoch: s.meetingEpoch,
        label: `添加子节点「${trimmed.slice(0, 12)}」`,
        revert: (cur) => ({
          cards: cur.cards.filter((c) => c.cardId !== newCardId),
        }),
      };
      return {
        cards: [...s.cards, newCard],
        undoStack: [...s.undoStack.slice(-19), entry],
        toastMessage: `已在大纲中添加节点「${trimmed.slice(0, 16)}」`,
      };
    }),

  addBoardCardWithId: (topicId, text, options) => {
    const newCardId = `card_user_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;
    set((s) => {
      const validTopicId = s.topics.some((t) => t.topicId === topicId)
        ? topicId
        : s.topics[0]?.topicId ?? 'live_topic_1';
      const titleText = text.trim() || '新要点';
      const kind: BoardCardKind = options?.kind ?? 'opinion';
      const newCard: BoardCard = {
        cardId: newCardId,
        topicId: validTopicId,
        kind,
        title: titleText,
        body: titleText,
        speakerId: 'spk_me',
        sourceSegmentIds: [],
        timestampMs: s.elapsedSeconds * 1000,
        visibility: kind === 'highlight' ? 'private' : 'shared',
        status: 'active',
        version: 1,
        userLocked: true,
        origin: 'manual',
      };
      const nextCards = [...s.cards];
      if (options?.insertAfterCardId) {
        const anchorIdx = nextCards.findIndex((c) => c.cardId === options.insertAfterCardId);
        if (anchorIdx >= 0) {
          nextCards.splice(anchorIdx + 1, 0, newCard);
        } else {
          nextCards.push(newCard);
        }
      } else {
        nextCards.push(newCard);
      }

      const entry: UndoEntry = {
        epoch: s.meetingEpoch,
        label: `新建节点「${titleText.slice(0, 12)}」`,
        revert: (cur) => ({
          cards: cur.cards.filter((c) => c.cardId !== newCardId),
        }),
      };
      return {
        cards: nextCards,
        undoStack: [...s.undoStack.slice(-19), entry],
      };
    });
    return newCardId;
  },

  updateBoardNodeTitle: (cardId, newTitle) =>
    set((s) => {
      const trimmed = newTitle.trim();
      if (!trimmed) return s;
      const target = s.cards.find((c) => c.cardId === cardId);
      if (!target || target.title === trimmed) return s;
      const prevTitle = target.title;
      const prevBody = target.body;
      const prevUserLocked = target.userLocked;

      const entry: UndoEntry = {
        epoch: s.meetingEpoch,
        label: `修改节点「${trimmed.slice(0, 12)}」`,
        revert: (cur) => ({
          cards: cur.cards.map((c) =>
            c.cardId === cardId
              ? { ...c, title: prevTitle, body: prevBody, userLocked: prevUserLocked }
              : c
          ),
        }),
      };

      return {
        cards: s.cards.map((c) =>
          c.cardId === cardId
            ? {
                ...c,
                title: trimmed,
                body: trimmed,
                userLocked: true,
                // 编辑原话生成的节点时，来源严格保持为 transcript，绝不误改为 manual
                origin: c.origin ?? (c.sourceSegmentIds.length > 0 ? 'transcript' : 'manual'),
                editedByUser: true,
                version: c.version + 1,
              }
            : c
        ),
        undoStack: [...s.undoStack.slice(-19), entry],
      };
    }),

  deleteBoardCard: (cardId) =>
    set((s) => {
      const idx = s.cards.findIndex((c) => c.cardId === cardId);
      if (idx === -1) return s;
      const removed = s.cards[idx];
      const removedLinks = s.customLinks.filter(
        (l) => l.fromCardId === cardId || l.toCardId === cardId
      );
      const entry: UndoEntry = {
        epoch: s.meetingEpoch,
        label: `删除节点「${removed.title.slice(0, 12)}」`,
        revert: (cur) => {
          const nextCards = cur.cards.some((c) => c.cardId === removed.cardId)
            ? cur.cards
            : (() => {
                const copy = [...cur.cards];
                copy.splice(Math.min(idx, copy.length), 0, removed);
                return copy;
              })();
          const cardIdSet = new Set(nextCards.map((c) => c.cardId));
          const existingLinkIds = new Set(cur.customLinks.map((l) => l.id));
          const restoredLinks = removedLinks.filter(
            (l) =>
              !existingLinkIds.has(l.id) &&
              (!l.fromCardId || cardIdSet.has(l.fromCardId)) &&
              (!l.toCardId || cardIdSet.has(l.toCardId))
          );
          return {
            cards: nextCards,
            deletedCardIds: cur.deletedCardIds.filter((id) => id !== cardId),
            customLinks:
              restoredLinks.length > 0
                ? [...cur.customLinks, ...restoredLinks]
                : cur.customLinks,
          };
        },
      };
      return {
        cards: s.cards.filter((c) => c.cardId !== cardId),
        deletedCardIds: s.deletedCardIds.includes(cardId)
          ? s.deletedCardIds
          : [...s.deletedCardIds, cardId],
        customLinks: s.customLinks.filter(
          (l) => l.fromCardId !== cardId && l.toCardId !== cardId
        ),
        activeLinkAnchor:
          s.activeLinkAnchor?.nodeKey === `card:${cardId}` ? null : s.activeLinkAnchor,
        undoStack: [...s.undoStack.slice(-19), entry],
        toastMessage: `已删除节点「${removed.title.replace(/^[^·]+·\s*/, '').slice(0, 14)}」`,
      };
    }),

  toggleCardResolved: (cardId) =>
    set((s) => {
      const target = s.cards.find((c) => c.cardId === cardId);
      if (!target) return s;
      const prevStatus = target.status;
      const nextStatus: BoardCard['status'] = prevStatus === 'resolved' ? 'active' : 'resolved';
      const entry: UndoEntry = {
        epoch: s.meetingEpoch,
        label: nextStatus === 'resolved' ? '标记待办完成' : '恢复待办状态',
        revert: (cur) => ({
          cards: cur.cards.map((c) =>
            c.cardId === cardId ? { ...c, status: prevStatus } : c
          ),
        }),
      };
      return {
        cards: s.cards.map((c) =>
          c.cardId === cardId
            ? { ...c, status: nextStatus, userLocked: true, version: c.version + 1 }
            : c
        ),
        undoStack: [...s.undoStack.slice(-19), entry],
      };
    }),

  toggleCardTag: (cardId, targetKind) =>
    set((s) => {
      const target = s.cards.find((c) => c.cardId === cardId);
      if (!target) return s;
      const prevKind = target.kind;
      const prevVisibility = target.visibility;
      const prevStatus = target.status;
      const prevUserLocked = target.userLocked;
      const sameSticker = target.kind === targetKind || (targetKind === 'question' &&
        (target.kind === 'disagreement' || target.kind === 'ai_followup'));
      const nextKind: BoardCardKind = sameSticker ? 'opinion' : targetKind;
      const nextVisibility: BoardCard['visibility'] =
        nextKind === 'highlight' ? 'private' : 'shared';

      const labelMap: Record<BoardCardKind, string> = {
        decision: '赞同 / 已确认',
        question: '疑问 / 待确认',
        todo: '待做事项',
        highlight: '重点高亮',
        opinion: '取消标记',
        proposal: '提议',
        disagreement: '分歧',
        ai_followup: '待追问',
      };

      const entry: UndoEntry = {
        epoch: s.meetingEpoch,
        label: labelMap[nextKind] || '更新标记',
        revert: (cur) => ({
          cards: cur.cards.map((c) =>
            c.cardId === cardId
              ? {
                  ...c,
                  kind: prevKind,
                  visibility: prevVisibility,
                  status: prevStatus,
                  userLocked: prevUserLocked,
                }
              : c
          ),
        }),
      };

      return {
        cards: s.cards.map((c) =>
          c.cardId === cardId
            ? {
                ...c,
                kind: nextKind,
                visibility: nextVisibility,
                status: nextKind === 'decision' ? 'active' : c.status,
                userLocked: true,
                version: c.version + 1,
              }
            : c
        ),
        undoStack: [...s.undoStack.slice(-19), entry],
      };
    }),

  moveBoardCard: ({ cardId, targetTopicId, targetCardId, position }) =>
    set((s) => {
      const origIdx = s.cards.findIndex((c) => c.cardId === cardId);
      if (origIdx === -1) return s;
      const dragged = s.cards[origIdx];
      if (targetCardId === cardId) return s;

      const prevTopicId = dragged.topicId;
      const prevUserLocked = dragged.userLocked;
      const prevBeforeId = origIdx > 0 ? s.cards[origIdx - 1].cardId : null;
      const prevAfterId = origIdx < s.cards.length - 1 ? s.cards[origIdx + 1].cardId : null;

      // 情况 1：拖到另一张卡片内部 -> 降级为其子项（details）
      if (position === 'inside' && targetCardId) {
        const target = s.cards.find((c) => c.cardId === targetCardId);
        if (!target) return s;
        const cleanText =
          dragged.title.replace(/^(?:[★●○☐?⇄✦]\s*)?[^·]{1,8}·\s*/, '').trim() || dragged.title;
        const extraDetails = [cleanText, ...(dragged.details ?? [])];
        const existingTargetDetails = new Set(target.details ?? []);
        const existingTargetManual = new Set(target.manualDetails ?? []);
        const newlyAddedDetails = extraDetails.filter((d) => !existingTargetDetails.has(d));
        const newlyAddedManual = extraDetails.filter((d) => !existingTargetManual.has(d));
        const draggedSnapshot: BoardCard = {
          ...dragged,
          details: dragged.details ? [...dragged.details] : undefined,
          manualDetails: dragged.manualDetails ? [...dragged.manualDetails] : undefined,
        };
        const removedLinks = s.customLinks.filter(
          (l) => l.fromCardId === cardId || l.toCardId === cardId
        );

        const nextCards = s.cards
          .filter((c) => c.cardId !== cardId)
          .map((c) =>
            c.cardId === targetCardId
              ? {
                  ...c,
                  details: dedupeStrings([...(c.details ?? []), ...extraDetails]),
                  manualDetails: dedupeStrings([...(c.manualDetails ?? []), ...extraDetails]),
                  userLocked: true,
                  version: c.version + 1,
                }
              : c
          );

        const entry: UndoEntry = {
          epoch: s.meetingEpoch,
          label: `将节点归入子项`,
          revert: (cur) => {
            const addedSet = new Set(newlyAddedDetails);
            const addedManualSet = new Set(newlyAddedManual);
            const cleaned = cur.cards.map((c) => {
              if (c.cardId !== targetCardId) return c;
              const nextDet = (c.details ?? []).filter((d) => !addedSet.has(d));
              const nextMan = (c.manualDetails ?? []).filter((d) => !addedManualSet.has(d));
              return {
                ...c,
                details: nextDet.length > 0 ? nextDet : undefined,
                manualDetails: nextMan.length > 0 ? nextMan : undefined,
              };
            });
            if (!cleaned.some((c) => c.cardId === draggedSnapshot.cardId)) {
              const afterIdx = prevBeforeId
                ? cleaned.findIndex((c) => c.cardId === prevBeforeId)
                : -1;
              const beforeIdx = prevAfterId
                ? cleaned.findIndex((c) => c.cardId === prevAfterId)
                : -1;
              if (afterIdx >= 0) cleaned.splice(afterIdx + 1, 0, draggedSnapshot);
              else if (beforeIdx >= 0) cleaned.splice(beforeIdx, 0, draggedSnapshot);
              else cleaned.splice(Math.min(origIdx, cleaned.length), 0, draggedSnapshot);
            }
            const idSet = new Set(cleaned.map((c) => c.cardId));
            const existingLinkIds = new Set(cur.customLinks.map((l) => l.id));
            const restoredLinks = removedLinks.filter(
              (l) => !existingLinkIds.has(l.id) && (!l.fromCardId || idSet.has(l.fromCardId)) && (!l.toCardId || idSet.has(l.toCardId))
            );
            return {
              cards: cleaned,
              customLinks:
                restoredLinks.length > 0 ? [...cur.customLinks, ...restoredLinks] : cur.customLinks,
            };
          },
        };
        return {
          cards: nextCards,
          customLinks: s.customLinks.filter(
            (l) => l.fromCardId !== cardId && l.toCardId !== cardId
          ),
          undoStack: [...s.undoStack.slice(-19), entry],
          toastMessage: `已移入「${target.title.replace(/^[^·]+·\s*/, '').slice(0, 12)}」子项`,
        };
      }

      // 情况 2：同级/跨议题调整顺序（定向撤销，绝不抹掉撤销前新到达的卡片）
      const remaining = s.cards.filter((c) => c.cardId !== cardId);
      const updatedDragged: BoardCard = {
        ...dragged,
        topicId: targetTopicId,
        userLocked: true,
        version: dragged.version + 1,
      };
      if (targetCardId) {
        const idx = remaining.findIndex((c) => c.cardId === targetCardId);
        if (idx >= 0) {
          remaining.splice(position === 'after' ? idx + 1 : idx, 0, updatedDragged);
        } else {
          remaining.push(updatedDragged);
        }
      } else {
        remaining.push(updatedDragged);
      }

      const entry: UndoEntry = {
        epoch: s.meetingEpoch,
        label: '拖拽调整节点位置',
        revert: (cur) => {
          const curCard = cur.cards.find((c) => c.cardId === cardId);
          if (!curCard) return {};
          const others = cur.cards.filter((c) => c.cardId !== cardId);
          const restoredCard: BoardCard = {
            ...curCard,
            topicId: prevTopicId,
            userLocked: prevUserLocked,
          };
          const afterIdx = prevBeforeId ? others.findIndex((c) => c.cardId === prevBeforeId) : -1;
          const beforeIdx = prevAfterId ? others.findIndex((c) => c.cardId === prevAfterId) : -1;
          if (afterIdx >= 0) others.splice(afterIdx + 1, 0, restoredCard);
          else if (beforeIdx >= 0) others.splice(beforeIdx, 0, restoredCard);
          else others.splice(Math.min(origIdx, others.length), 0, restoredCard);
          return { cards: others };
        },
      };
      return {
        cards: remaining,
        undoStack: [...s.undoStack.slice(-19), entry],
      };
    }),

  promoteDetailToCard: ({ sourceCardId, detailIndex, targetTopicId, targetCardId, position = 'after' }) =>
    set((s) => {
      const src = s.cards.find((c) => c.cardId === sourceCardId);
      if (!src || !src.details || detailIndex < 0 || detailIndex >= src.details.length) return s;
      const text = src.details[detailIndex];
      const wasInManual = Boolean(src.manualDetails?.includes(text));

      const nextDetails = src.details.filter((_, i) => i !== detailIndex);
      const nextManual = src.manualDetails?.filter((d) => d !== text);

      const promotedCardId = `card_user_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;
      const promotedCard: BoardCard = {
        cardId: promotedCardId,
        topicId: targetTopicId,
        kind: 'opinion',
        title: text,
        body: text,
        speakerId: src.speakerId,
        sourceSegmentIds: [...src.sourceSegmentIds],
        timestampMs: src.timestampMs,
        visibility: 'shared',
        status: 'active',
        version: 1,
        userLocked: true,
      };

      const nextCards = s.cards.map((c) =>
        c.cardId === sourceCardId
          ? {
              ...c,
              details: nextDetails.length > 0 ? nextDetails : undefined,
              manualDetails: nextManual && nextManual.length > 0 ? nextManual : undefined,
              userLocked: true,
              version: c.version + 1,
            }
          : c
      );

      if (targetCardId) {
        const idx = nextCards.findIndex((c) => c.cardId === targetCardId);
        if (idx >= 0) {
          nextCards.splice(position === 'after' ? idx + 1 : idx, 0, promotedCard);
        } else {
          nextCards.push(promotedCard);
        }
      } else {
        nextCards.push(promotedCard);
      }

      const entry: UndoEntry = {
        epoch: s.meetingEpoch,
        label: '提升子项为独立节点',
        revert: (cur) => ({
          cards: cur.cards
            .filter((c) => c.cardId !== promotedCardId)
            .map((c) => {
              if (c.cardId !== sourceCardId) return c;
              const detCopy = [...(c.details ?? [])];
              if (!detCopy.includes(text)) {
                detCopy.splice(Math.min(detailIndex, detCopy.length), 0, text);
              }
              const manCopy = c.manualDetails ? [...c.manualDetails] : [];
              if (wasInManual && !manCopy.includes(text)) manCopy.push(text);
              return {
                ...c,
                details: detCopy,
                manualDetails: manCopy.length > 0 ? manCopy : c.manualDetails,
              };
            }),
        }),
      };
      return {
        cards: nextCards,
        undoStack: [...s.undoStack.slice(-19), entry],
        toastMessage: `已将「${text.slice(0, 14)}」提升为独立节点`,
      };
    }),

  addCustomLink: (fromNodeKey, toNodeKey) =>
    set((s) => {
      if (fromNodeKey === toNodeKey) return s;
      const exists = s.customLinks.some((link) => {
        const [from, to] = linkEndpoints(link);
        return (from === fromNodeKey && to === toNodeKey) || (from === toNodeKey && to === fromNodeKey);
      });
      if (exists) return { toastMessage: '这两个节点之间已有连线' };
      const linkId = `link_${globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2)}`;
      const newLink: BoardCustomLink = {
        id: linkId, fromCardId: linkCardId(fromNodeKey), toCardId: linkCardId(toNodeKey), fromNodeKey, toNodeKey,
      };
      const entry: UndoEntry = {
        epoch: s.meetingEpoch,
        label: '添加节点连线',
        revert: (cur) => ({
          customLinks: cur.customLinks.filter((l) => l.id !== linkId),
        }),
      };
      return {
        customLinks: [...s.customLinks, newLink],
        undoStack: [...s.undoStack.slice(-19), entry],
        toastMessage: '已建立节点关联连线（点击连线可编辑或删除）',
      };
    }),

  updateCustomLink: (linkId, patch) =>
    set((s) => {
      const target = s.customLinks.find((l) => l.id === linkId);
      if (!target) return s;
      const prev = { ...target };
      const updated: BoardCustomLink = {
        ...target,
        ...(patch.label !== undefined ? { label: patch.label.trim() || undefined } : {}),
        ...(patch.color !== undefined ? { color: patch.color } : {}),
        ...(patch.dashed !== undefined ? { dashed: patch.dashed } : {}),
        ...(patch.reverse
          ? { fromCardId: target.toCardId, toCardId: target.fromCardId, fromNodeKey: target.toNodeKey, toNodeKey: target.fromNodeKey }
          : {}),
      };
      const entry: UndoEntry = {
        epoch: s.meetingEpoch,
        label: '编辑节点连线',
        revert: (cur) => ({
          customLinks: cur.customLinks.map((l) => (l.id === linkId ? prev : l)),
        }),
      };
      return {
        customLinks: s.customLinks.map((l) => (l.id === linkId ? updated : l)),
        undoStack: [...s.undoStack.slice(-19), entry],
      };
    }),

  removeCustomLink: (linkId) =>
    set((s) => {
      const removed = s.customLinks.find((l) => l.id === linkId);
      if (!removed) return s;
      const entry: UndoEntry = {
        epoch: s.meetingEpoch,
        label: '删除节点连线',
        revert: (cur) => ({
          customLinks: [...cur.customLinks, removed],
        }),
      };
      return {
        customLinks: s.customLinks.filter((l) => l.id !== linkId),
        undoStack: [...s.undoStack.slice(-19), entry],
        toastMessage: '已删除关联连线',
      };
    }),

  updateCardDetail: (cardId, detailIndex, newText) =>
    set((s) => {
      const target = s.cards.find((c) => c.cardId === cardId);
      if (!target || !target.details || detailIndex < 0 || detailIndex >= target.details.length) {
        return s;
      }
      const trimmed = newText.trim();
      const prevDetails = [...target.details];
      const prevManual = target.manualDetails ? [...target.manualDetails] : undefined;
      const prevDetailsLocked = target.detailsLocked;
      const prevVal = prevDetails[detailIndex];

      const nextDetails = trimmed
        ? prevDetails.map((d, i) => (i === detailIndex ? trimmed : d))
        : prevDetails.filter((_, i) => i !== detailIndex);
      const oldKeys = new Map(prevDetails.map((_, index) => {
        const nextIndex = index > detailIndex && !trimmed ? index - 1 : index;
        return [detailNodeKey(cardId, prevDetails, index),
          index === detailIndex && !trimmed ? null : detailNodeKey(cardId, nextDetails, nextIndex)] as const;
      }));
      const affectedLinks = s.customLinks.filter((link) => linkEndpoints(link).some((key) => oldKeys.has(key) && oldKeys.get(key) !== key));
      const affectedIds = new Set(affectedLinks.map((link) => link.id));
      const customLinks = affectedIds.size === 0 ? s.customLinks : s.customLinks.flatMap((link) => {
        if (!affectedIds.has(link.id)) return [link];
        const [from, to] = linkEndpoints(link);
        const fromNodeKey = oldKeys.has(from) ? oldKeys.get(from) : from;
        const toNodeKey = oldKeys.has(to) ? oldKeys.get(to) : to;
        return fromNodeKey && toNodeKey ? [{ ...link, fromNodeKey, toNodeKey }] : [];
      });
      const nextManual = prevManual
        ? trimmed
          ? prevManual.map((d) => (d === prevVal ? trimmed : d))
          : prevManual.filter((d) => d !== prevVal)
        : trimmed
          ? [trimmed]
          : undefined;

      const entry: UndoEntry = {
        epoch: s.meetingEpoch,
        label: trimmed ? '修改子节点' : '删除子节点',
        revert: (cur) => ({
          customLinks: affectedIds.size ? [...cur.customLinks.filter((link) => !affectedIds.has(link.id)), ...affectedLinks] : cur.customLinks,
          cards: cur.cards.map((c) =>
            c.cardId === cardId
              ? {
                  ...c,
                  details: prevDetails,
                  manualDetails: prevManual,
                  detailsLocked: prevDetailsLocked,
                }
              : c
          ),
        }),
      };
      return {
        customLinks,
        cards: s.cards.map((c) =>
          c.cardId === cardId
            ? {
                ...c,
                details: nextDetails.length > 0 ? nextDetails : undefined,
                manualDetails: nextManual && nextManual.length > 0 ? nextManual : undefined,
                userLocked: true,
                detailsLocked: true,
                version: c.version + 1,
              }
            : c
        ),
        undoStack: [...s.undoStack.slice(-19), entry],
      };
    }),

  addTopic: (title) =>
    set((s) => {
      const trimmed = title.trim();
      if (!trimmed) return s;
      const newTopicId = `topic_user_${Date.now()}`;
      const newTopic: Topic = {
        topicId: newTopicId,
        title: trimmed,
        summary: '手动新建议题',
        timeRanges: [{ startMs: s.elapsedSeconds * 1000, endMs: s.elapsedSeconds * 1000 }],
      };
      const entry: UndoEntry = {
        epoch: s.meetingEpoch,
        label: `新建议题「${trimmed.slice(0, 12)}」`,
        revert: (cur) => ({
          topics: cur.topics.filter((t) => t.topicId !== newTopicId),
        }),
      };
      return {
        topics: [...s.topics, newTopic],
        activeTopicId: newTopicId,
        undoStack: [...s.undoStack.slice(-19), entry],
        toastMessage: `已新建议题「${trimmed.slice(0, 14)}」`,
      };
    }),

  renameTopic: (topicId, newTitle) =>
    set((s) => {
      const trimmed = newTitle.trim();
      const target = s.topics.find((t) => t.topicId === topicId);
      if (!trimmed || !target || target.title === trimmed) return s;
      const prevTitle = target.title;
      const entry: UndoEntry = {
        epoch: s.meetingEpoch,
        label: `重命名议题「${trimmed.slice(0, 12)}」`,
        revert: (cur) => ({
          topics: cur.topics.map((t) =>
            t.topicId === topicId ? { ...t, title: prevTitle } : t
          ),
        }),
      };
      return {
        topics: s.topics.map((t) => (t.topicId === topicId ? { ...t, title: trimmed } : t)),
        undoStack: [...s.undoStack.slice(-19), entry],
      };
    }),

  addDraftNote: (text) =>
    set((s) => {
      const trimmed = text.trim();
      if (!trimmed) return s;
      return {
        draftNotes: [...s.draftNotes, { id: `draft_${Date.now()}`, text: trimmed }],
      };
    }),
  updateDraftNote: (id, text) =>
    set((s) => ({
      draftNotes: text.trim()
        ? s.draftNotes.map((d) => (d.id === id ? { ...d, text: text.trim() } : d))
        : s.draftNotes.filter((d) => d.id !== id),
    })),
  deleteDraftNote: (id) =>
    set((s) => {
      const removed = s.draftNotes.find((d) => d.id === id);
      if (!removed) return s;
      const entry: UndoEntry = {
        epoch: s.meetingEpoch,
        label: '删除草稿',
        revert: (cur) => ({
          draftNotes: [...cur.draftNotes, removed],
        }),
      };
      return {
        draftNotes: s.draftNotes.filter((d) => d.id !== id),
        undoStack: [...s.undoStack.slice(-19), entry],
      };
    }),

  resolveReviewItem: (id, accept) => {
    const state = get();
    const item = state.reviewItems.find((entry) => entry.id === id && entry.status === 'pending');
    if (!item) return;
    const finish = (status: MeetingReviewItem['status']) => state.reviewItems.map((entry) =>
      entry.id === id ? { ...entry, status } : entry);
    if (!accept) {
      set({ reviewItems: finish('skipped') });
      return;
    }
    const changed = () => state.setToastMessage('原内容已更新，请重新复核或略过该建议。');
    let patch: Partial<MeetingStore> = {};
    if (item.kind === 'node') {
      const node = meetingBoard(state).nodes.find((node) => node.id === item.target);
      if (!node || node.text !== item.before) { changed(); return; }
      state.commitBoardChange('接受白板复核', {
        ...state.boardChanges, nodes: { ...state.boardChanges.nodes, [node.id]: { ...node, text: item.after } },
      });
    } else {
      const segment = state.segments.find((segment) => segment.id === item.target);
      if (!segment || (item.kind === 'speaker' ? segment.speakerId : segment.text) !== item.before) { changed(); return; }
      if (item.kind === 'speaker') {
        if (!state.speakers[item.after]) { changed(); return; }
        state.reassignSegmentSpeaker({ segmentId: segment.id, targetSpeakerId: item.after });
      } else {
        patch = replaceTranscriptSegment(state, segment, {
          ...segment, text: item.after, rawText: segment.rawText ?? segment.text,
          textRevision: (segment.textRevision ?? 0) + 1, translation: undefined,
        }, '接受文稿复核');
      }
    }
    const stack = patch.undoStack ?? get().undoStack;
    const entry = stack.at(-1);
    set({
      ...patch, reviewItems: finish('accepted'),
      ...(entry && stack !== state.undoStack ? { undoStack: [...stack.slice(0, -1), {
        ...entry, revert: (current: MeetingStore) => ({
          ...entry.revert(current), reviewItems: current.reviewItems.map((proposal) =>
            proposal.id === id ? { ...proposal, status: 'pending' as const } : proposal),
        }),
      }] } : {}),
    });
  },

  setTranscriptSticker: (anchor, kind) =>
    set((state) => {
      const segment = state.segments.find((item) => item.id === anchor.segmentId);
      if (!segment) return state;
      const annotations = segment.annotations.filter((item) => !['highlight', 'todo', 'question'].includes(item.kind));
      if (kind) {
        const source = anchor.sourceLang === 'original' ? segment.text : segment.translation;
        let start = anchor.startOffset;
        let end = anchor.endOffset;
        if (source?.slice(start, end) !== anchor.quote) {
          const fallbackIdx = source?.indexOf(anchor.quote) ?? -1;
          if (fallbackIdx < 0) return state;
          start = fallbackIdx;
          end = fallbackIdx + anchor.quote.length;
        }
        annotations.push({
          ...anchor,
          startOffset: start,
          endOffset: end,
          id: crypto.randomUUID(),
          kind,
          visibility: 'private',
          createdAtMs: Date.now(),
        });
      }
      return replaceTranscriptSegment(state, segment, { ...segment, annotations }, kind ? '设置文稿贴纸' : '移除文稿贴纸');
    }),

  reassignSpeakerBatch: (ids, speakerId) =>
    set((state) => {
      if (!state.speakers[speakerId]) return state;
      const selected = new Set(ids);
      const previous = new Map(state.segments.filter((part) => selected.has(part.id)).map((part) => [part.id, part]));
      if (!previous.size) return state;
      return {
        segments: state.segments.map((part) => previous.has(part.id) ? { ...part, speakerId, speakerStatus: 'manual' } : part),
        undoStack: [...state.undoStack.slice(-49), {
          epoch: state.meetingEpoch, label: '批量修改发言人', revert: (current: MeetingStore) => ({
            segments: current.segments.map((part) => {
              const old = previous.get(part.id);
              return old ? { ...part, speakerId: old.speakerId, speakerStatus: old.speakerStatus } : part;
            }),
          }),
        }],
      };
    }),

  editTranscript: (segmentId, text, lang = 'original') =>
    set((s) => {
      const previous = s.segments.find((segment) => segment.id === segmentId);
      const clean = text.trim();
      if (!previous || previous.status === 'partial' || !clean) return s;
      const field = lang === 'original' ? 'text' : 'translation';
      if (previous[field] === clean) return s;
      return replaceTranscriptSegment(s, previous, {
        ...previous, [field]: clean,
        rawText: previous.rawText ?? previous.text,
        textRevision: (previous.textRevision ?? 0) + 1,
        translation: lang === 'original' ? undefined : clean,
      }, '编辑文稿');
    }),

  addTranscriptComment: (anchor, rawText, kind = 'comment') => {
    const { segmentId, sourceLang, quote, startOffset, endOffset } = anchor;
    const text = rawText.trim().slice(0, 300);
    const state = get();
    const current = state.segments.find((segment) => segment.id === segmentId);
    const source = sourceLang === 'original' ? current?.text : current?.translation;
    if (!current || current.status === 'partial' || !text || !quote || source?.slice(startOffset, endOffset) !== quote) {
      state.setToastMessage('选中文字已更新，请重新选择');
      return false;
    }
    const comment: TranscriptComment = {
      id: crypto.randomUUID(),
      sourceLang, quote, startOffset, endOffset, text, kind,
      status: kind === 'correction' ? 'pending' : 'review', createdAtMs: Date.now(),
      baseText: source,
    };
    set({
      ...replaceTranscriptSegment(state, current, {
        ...current, comments: [...(current.comments ?? []), comment],
      }, kind === 'correction' ? '提交纠错' : '添加评论'),
      toastMessage: kind === 'correction' ? '纠错已加入队列' : '评论已记录',
    });
    return true;
  },

  deleteTranscriptComment: (segmentId, commentId) =>
    set((state) => {
      const current = state.segments.find((segment) => segment.id === segmentId);
      if (!current?.comments?.some((item) => item.id === commentId)) return state;
      return replaceTranscriptSegment(
        state,
        current,
        { ...current, comments: current.comments.filter((item) => item.id !== commentId) },
        '删除备注'
      );
    }),

  recordQAReply: ({ segmentId, quote, question, answer, anchor }) =>
    set((s) => {
      const reply: QAReply = {
        id: `qa_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        segmentId,
        quote,
        question,
        answer,
        anchor,
        createdAt: new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }),
      };
      return { qaReplies: [reply, ...s.qaReplies] };
    }),

  applyTranscriptCommentActions: (epoch, actions) =>
    set((s) => {
      if (s.meetingEpoch !== epoch) return s;
      const proposals = new Map(actions.map((action) => [action.id, action]));
      return { segments: s.segments.map((segment) => {
        if (!segment.comments?.some((comment) => proposals.has(comment.id))) return segment;
        return { ...segment, comments: segment.comments.map((comment) => {
          const proposal = proposals.get(comment.id);
          const source = comment.sourceLang === 'original' ? segment.text : segment.translation;
          if (!proposal || comment.kind !== 'correction' || comment.status !== 'pending') return comment;
          return { ...comment, proposal: source === comment.baseText ? proposal : undefined, status: 'review' };
        }) };
      }) };
    }),

  resolveCorrection: (id, accept, followup) =>
    set((s) => {
      const previous = s.segments.find((segment) => segment.comments?.some((comment) => comment.id === id));
      const comment = previous?.comments?.find((item) => item.id === id);
      if (!previous || !comment || comment.kind !== 'correction' || comment.status !== 'review') return s;
      const source = comment.sourceLang === 'original' ? previous.text : previous.translation;
      if (source === undefined) return { toastMessage: '选区已失效，请在当前文稿上重新提交纠错' };
      if (!accept) {
        const offset = source.slice(comment.startOffset, comment.endOffset) === comment.quote
          ? comment.startOffset : source.indexOf(comment.quote);
        if (offset < 0 || (offset !== comment.startOffset && source.indexOf(comment.quote, offset + 1) >= 0)) {
          return { toastMessage: '选区已失效，请在当前文稿上重新提交纠错' };
        }
        const comments = previous.comments?.map((item) => item.id === id ? {
          ...item, text: followup?.trim().slice(0, 300) || item.text, status: 'pending' as const, proposal: undefined, baseText: source,
          startOffset: offset, endOffset: offset + item.quote.length, createdAtMs: Date.now(),
        } : item);
        return replaceTranscriptSegment(s, previous, { ...previous, comments }, '重新提交纠错');
      }

      const before = comment.proposal?.original || comment.quote;
      const replacement = comment.proposal?.replacement;
      if (source !== comment.baseText || replacement === undefined) {
        return { toastMessage: '建议已失效或没有改文，请重新提交纠错' };
      }
      const offset = comment.quote.indexOf(before);
      if (!before || offset < 0 || comment.quote.indexOf(before, offset + 1) >= 0 ||
          source.slice(comment.startOffset, comment.endOffset) !== comment.quote) {
        return { toastMessage: '选区已失效，请重新提交纠错' };
      }

      const start = comment.startOffset + offset;
      const revised = source.slice(0, start) + replacement + source.slice(start + before.length);
      const accepted = comment.sourceLang === 'original'
        ? { ...previous, text: revised, translation: undefined }
        : { ...previous, translation: revised };
      const hotword = comment.proposal?.hotword?.trim();
      let nextGlossary = s.glossary;
      if (hotword && !s.glossary.some((g) => g.term.toLowerCase() === hotword.toLowerCase())) {
        nextGlossary = [
          { term: hotword, explanation: '来自人工纠错热词', aliases: [], source: 'glossary' },
          ...s.glossary,
        ];
        saveLibrary(HOTWORDS_KEY, nextGlossary);
        if (s.backendConnected) {
          syncHotwordsToBackend(nextGlossary.flatMap((g) => [g.term, ...(g.aliases ?? [])])).catch(() => {});
        }
      }
      return {
        ...replaceTranscriptSegment(s, previous, {
          ...accepted, textRevision: (previous.textRevision ?? 0) + 1,
          rawText: previous.rawText ?? previous.text,
          comments: previous.comments?.map((item) => item.id === id ? { ...item, status: 'applied' } : item),
        }, '接受纠错'),
        glossary: nextGlossary,
      };
    }),

  pinCurrentMoment: (captureTimeMs) => {
    const state = get();
    if (state.sessionStatus !== 'recording' || state.viewingArchive) return;
    let markedWindow: { start: number; end: number } | undefined;
    set((s) => {
      const nowWall = Date.now();
      const lastSeg = s.segments[s.segments.length - 1];
      // 按键时刻优先取真实会议时钟（静音时不回退到上一句结束时刻）
      const pinTimeMs = Math.round(captureTimeMs ?? Math.max(s.elapsedSeconds * 1000, lastSeg?.endMs ?? 0));
      const windowStartMs = Math.max(0, pinTimeMs - 6000);
      const windowEndMs = pinTimeMs + 1500;

      markedWindow = { start: windowStartMs, end: windowEndMs };
      const captured = s.segments.filter(
        (seg) => seg.endMs >= windowStartMs && seg.startMs <= windowEndMs
      );
      const segmentIds = captured.map((seg) => seg.id);
      const primarySeg = captured.at(-1);
      const primarySegmentId = primarySeg?.id;
      const quote = primarySeg
        ? primarySeg.text.trim().slice(0, 64)
        : `关键时刻 ${formatMs(pinTimeMs)}`;
      const activeUntilFinal = !primarySeg || primarySeg.status === 'partial';

      // 8 秒内连按自动合并扩展同一条 Pin，避免重复堆叠
      const latestPin = s.pinnedMoments[s.pinnedMoments.length - 1];
      if (latestPin && nowWall - latestPin.createdAtMs < 8000) {
        const mergedIds = Array.from(new Set([...latestPin.segmentIds, ...segmentIds]));
        return {
          pinnedMoments: s.pinnedMoments.map((p) =>
            p.id === latestPin.id
              ? {
                  ...p,
                  pinTimeMs,
                  windowEndMs: Math.max(p.windowEndMs, windowEndMs),
                  primarySegmentId: p.primarySegmentId ?? primarySegmentId,
                  segmentIds: mergedIds,
                  quote,
                  activeUntilFinal: p.activeUntilFinal || activeUntilFinal,
                }
              : p
          ),
          lastPinFlashAt: nowWall,
          toastMessage: `已扩展重点标记（${formatMs(latestPin.pinTimeMs)} – ${formatMs(pinTimeMs)}）`,
        };
      }

      const newPin: PinnedMoment = {
        id: `pin_${nowWall}`,
        pinTimeMs,
        windowStartMs,
        windowEndMs,
        primarySegmentId,
        segmentIds,
        quote,
        activeUntilFinal,
        createdAtMs: nowWall,
      };
      const entry: UndoEntry = {
        epoch: s.meetingEpoch,
        label: `标记重点 ${formatMs(pinTimeMs)}`,
        revert: (cur) => ({
          pinnedMoments: cur.pinnedMoments.filter((p) => p.id !== newPin.id),
        }),
      };
      return {
        pinnedMoments: [...s.pinnedMoments, newPin],
        lastPinFlashAt: nowWall,
        undoStack: [...s.undoStack.slice(-19), entry],
        toastMessage: `已标记 ${formatMs(pinTimeMs)} 附近的发言`,
      };
    });

    if (markedWindow && state.backendConnected && state.isLiveSession) {
      void syncTranscriptImportance(state.meetingEpoch, markedWindow.start, markedWindow.end);
    }
  },

  removePinnedMoment: (pinId) =>
    set((s) => {
      const removed = s.pinnedMoments.find((p) => p.id === pinId);
      if (!removed) return s;
      const entry: UndoEntry = {
        epoch: s.meetingEpoch,
        label: '移除 Pin 标记',
        revert: (cur) => ({
          pinnedMoments: [...cur.pinnedMoments, removed].sort((a, b) => a.pinTimeMs - b.pinTimeMs),
        }),
      };
      return {
        pinnedMoments: s.pinnedMoments.filter((p) => p.id !== pinId),
        undoStack: [...s.undoStack.slice(-19), entry],
        toastMessage: '已移除该 Pin 标记',
      };
    }),

  setLiveSpeakPromptResult: (res) =>
    set((s) => {
      // 严格按请求冻结快照与后端显式返回的 citationSegmentIds / citationDocIds / relevantMarkIds 构造依据，绝不事后拼凑无关项
      const citations: SpeakCitation[] = [];
      const frozenSegMap = new Map(
        (res.frozenSegments ?? []).map((seg) => [seg.id, seg])
      );
      const frozenDocMap = new Map((res.frozenDocs ?? []).map((doc) => [doc.id, doc]));
      const frozenMarkMap = new Map((res.frozenMarks ?? []).map((m) => [m.id, m]));

      for (const segId of res.citationSegmentIds ?? []) {
        const frozen = frozenSegMap.get(segId);
        if (frozen) {
          const mm = Math.floor(frozen.startMs / 60000);
          const ss = String(Math.floor((frozen.startMs % 60000) / 1000)).padStart(2, '0');
          citations.push({
            id: `live_cit_seg_${frozen.id}`,
            label: `本场 ${mm}:${ss} · ${frozen.speakerName}`,
            sourceType: 'current_meeting',
            segmentId: frozen.id,
            timestampMs: frozen.startMs,
            snippet: frozen.text,
          });
          continue;
        }
        const liveSeg = s.segments.find((x) => x.id === segId);
        if (liveSeg) {
          const mm = Math.floor(liveSeg.startMs / 60000);
          const ss = String(Math.floor((liveSeg.startMs % 60000) / 1000)).padStart(2, '0');
          citations.push({
            id: `live_cit_seg_${liveSeg.id}`,
            label: `本场 ${mm}:${ss} · ${s.speakers[liveSeg.speakerId]?.displayName ?? '发言人'}`,
            sourceType: 'current_meeting',
            segmentId: liveSeg.id,
            timestampMs: liveSeg.startMs,
            snippet: liveSeg.text,
          });
        }
      }

      for (const docId of res.citationDocIds ?? []) {
        const frozen = frozenDocMap.get(docId);
        if (frozen) {
          citations.push({
            id: `live_cit_doc_${frozen.id}`,
            label: `资料 · ${frozen.title}`,
            sourceType: 'reference_doc',
            docId: frozen.id,
            snippet: frozen.excerpt,
          });
          continue;
        }
        const liveDoc = s.docs.find((d) => d.id === docId);
        if (liveDoc) {
          citations.push({
            id: `live_cit_doc_${liveDoc.id}`,
            label: `资料 · ${liveDoc.title}`,
            sourceType: 'reference_doc',
            docId: liveDoc.id,
            snippet: liveDoc.excerpt,
          });
        }
      }

      const relevantMarks: SpeakRelevantMark[] = [];
      for (const markId of res.relevantMarkIds ?? []) {
        const mark = frozenMarkMap.get(markId);
        if (mark) relevantMarks.push(mark);
      }

      const livePrompt: SpeakPromptCase = {
        promptId: `live_prm_${Date.now()}`,
        mode: res.detectedMode ?? (s.promptIntent === 'speak' ? 'proactive' : 'reply'),
        triggerQuestion: res.triggerQuestion || '基于当前真实会议原话与资料实时生成',
        scenarioTag: citations.length > 0 || relevantMarks.length > 0 ? 'grounded' : 'missing_info',
        openingLine: res.openingLine,
        keywords: res.keywords || [],
        citations: citations.slice(0, 3),
        relevantMarks: relevantMarks.slice(0, 3),
        missingGaps: res.missingGaps || [],
        conflicts: [],
        detailedPoints: res.detailedPoints || [],
      };
      return {
        speakPrompts: [
          livePrompt,
          ...s.speakPrompts.filter((p) => !p.promptId.startsWith('live_prm_')),
        ],
        activePromptIdx: 0,
      };
    }),

  openDocPreview: (docId) =>
    set((s) => ({
      selectedDocPreview: docId ? s.docs.find((d) => d.id === docId) ?? null : null,
    })),
  setPromptOpen: (promptOpen, intent = 'auto') =>
    set((s) => {
      if (!promptOpen) return { promptOpen: false };
      const maxIdx = Math.max(0, s.speakPrompts.length - 1);
      const nextIdx =
        intent === 'answer' ? 0 : intent === 'speak' ? Math.min(2, maxIdx) : Math.min(s.activePromptIdx, maxIdx);
      return { promptOpen: true, promptIntent: intent, activePromptIdx: nextIdx };
    }),
  setActivePromptIdx: (activePromptIdx) => set({ activePromptIdx }),
  setSetupDrawerOpen: (setupDrawerOpen, tab) =>
    set((s) => ({
      setupDrawerOpen,
      setupDrawerTab: tab ?? s.setupDrawerTab,
    })),
  setExportModalOpen: (exportModalOpen) => set({ exportModalOpen }),
  setReviewModalOpen: (reviewModalOpen) => set({ reviewModalOpen }),
  setAutoScrollPaused: (autoScrollPaused) => set({ autoScrollPaused }),

  updatePrivacy: (patch) =>
    set((s) => {
      const next = { ...s.privacy, ...patch };
      next.uiTextSize = boundedFontSize(next.uiTextSize, 'ui', s.privacy.uiTextSize);
      next.transcriptTextSize = boundedFontSize(next.transcriptTextSize, 'transcript', s.privacy.transcriptTextSize);
      next.boardTextSize = boundedFontSize(next.boardTextSize, 'board', s.privacy.boardTextSize);
      if (patch.boardFontScale && !patch.fontScale) {
        next.fontScale = patch.boardFontScale;
      } else if (patch.fontScale && !patch.boardFontScale) {
        next.boardFontScale = patch.fontScale;
      }
      if (patch.offlineMode === true) {
        next.cloudProcessingEnabled = false;
      }
      if (
        patch.outlineEverySegments !== undefined ||
        patch.targetLanguage !== undefined ||
        patch.offlineMode !== undefined ||
        patch.cloudProcessingEnabled !== undefined
      ) {
        if (s.backendConnected) {
          syncSessionConfigToBackend({
            targetLanguage: next.targetLanguage,
            outlineEverySegments: next.outlineEverySegments,
            offlineMode: next.offlineMode,
            enableCloudLLM: next.cloudProcessingEnabled,
          }).catch(() => {});
        }
      }
      savePrefs(next);
      return {
        privacy: next,
        toastMessage:
          patch.offlineMode === true
            ? '已切换为纯本地离线模式：停止所有云端文字请求，本地转写与批注照常可用'
            : patch.hideFromScreenShare !== undefined
              ? patch.hideFromScreenShare
                ? '已开启防录屏/防共享屏幕保护'
                : '已关闭防共享屏幕保护（当前窗口可被共享）'
              : s.toastMessage,
      };
    }),

  toggleAudioTrack: (track) => {
    const state = get();
    const current = state.audioSources.find((source) => source.track === track);
    if (!current) return;
    const enabled = !current.enabled;
    if (state.isLiveSession && (state.sessionStatus === 'recording' || state.sessionStatus === 'paused') &&
      nativeBridge.setTrackEnabled(track, enabled)) return;
    get().setAudioTrackEnabled(track, enabled);
  },

  setAudioSelection: (patch, defaults = false) => {
    const state = get();
    const active = state.sessionStatus === 'recording' || state.sessionStatus === 'paused';
    if (defaults) {
      const audio = { ...state.privacy.defaultAudioSelection, ...patch };
      state.updatePrivacy({ defaultAudioSelection: audio });
      if (!active) set({ audioSelection: { ...state.audioSelection, ...patch } });
      return;
    }
    if (active) {
      if ('microphone' in patch) nativeBridge.changeAudioSource('mic', patch.microphone);
      if ('application' in patch) nativeBridge.changeAudioSource('app', patch.application);
    }
    set({ audioSelection: { ...state.audioSelection, ...patch } });
  },

  setAudioTrackEnabled: (track, enabled) =>
    set((s) => ({
      audioSources: s.audioSources.map((src) => src.track === track
        ? { ...src, enabled, level: enabled ? src.level : 0, status: enabled ? 'ok' : src.status }
        : src),
    })),

  addReferenceDoc: (title, content, sourceType, persistent = false) =>
    set((state) => {
      const clean = content.trim();
      const doc: ReferenceDoc = {
        id: crypto.randomUUID(), title: title.trim() || '参考资料', sourceType, persistent, status: 'ready',
        excerpt: clean.slice(0, 72) + (clean.length > 72 ? '…' : ''), fullText: clean,
      };
      const docs = [doc, ...state.docs];
      if (persistent) saveLibrary(MATERIALS_KEY, [doc, ...readLibrary<ReferenceDoc>(MATERIALS_KEY)]);
      return { docs, toastMessage: `已加入${persistent ? '常驻' : '本场'}资料：${doc.title}` };
    }),

  removeReferenceDoc: (docId) =>
    set((state) => {
      if (state.docs.some((doc) => doc.id === docId && doc.persistent)) {
        saveLibrary(MATERIALS_KEY, readLibrary<ReferenceDoc>(MATERIALS_KEY).filter((doc) => doc.id !== docId));
      }
      return { docs: state.docs.filter((doc) => doc.id !== docId),
        selectedDocPreview: state.selectedDocPreview?.id === docId ? null : state.selectedDocPreview };
    }),

  addGlossaryTerm: (term, explanation = '', aliases) => {
    const cleanTerm = term.trim();
    if (!cleanTerm) return;
    set((s) => {
      const nextGlossary: TermEntry[] = [
        {
          term: cleanTerm,
          explanation: explanation.trim() || '自定义会议热词（已注入实时语音转写与翻译）',
          aliases: aliases
            ? aliases
                .split(/[,，/]/)
                .map((x) => x.trim())
                .filter(Boolean)
            : [],
          source: 'glossary',
        },
        ...s.glossary.filter((g) => g.term.toLowerCase() !== cleanTerm.toLowerCase()),
      ];
      if (s.backendConnected) {
        const hw = nextGlossary.flatMap((g) => [g.term, ...(g.aliases ?? [])]);
        syncHotwordsToBackend(hw).catch(() => {});
      }
      saveLibrary(HOTWORDS_KEY, nextGlossary);
      return {
        glossary: nextGlossary,
        toastMessage: `已添加热词「${cleanTerm}」并同步至语音转写`,
      };
    });
  },

  removeGlossaryTerm: (term) =>
    set((s) => {
      const nextGlossary = s.glossary.filter((g) => g.term !== term);
      if (s.backendConnected) {
        const hw = nextGlossary.flatMap((g) => [g.term, ...(g.aliases ?? [])]);
        syncHotwordsToBackend(hw).catch(() => {});
      }
      saveLibrary(HOTWORDS_KEY, nextGlossary);
      return { glossary: nextGlossary };
    }),

  restoreFromArchive: (sessionData) =>
    set((s) => {
      const checked = validateTapeArchive(sessionData);
      if (!checked.ok) {
        return { toastMessage: checked.error };
      }
      const validData = checked.data;

      // 若当前未处于归档预览态且存在活动会议，先完整暂存现场状态以便后台继续接收实时事件与随时切回
      const nextSuspended: SuspendedLiveSession | null = s.viewingArchive
        ? s.suspendedLiveState
        : s.isLiveSession
          ? {
              meetingTitle: s.meetingTitle,
              meetingId: s.meetingId,
              qaReplies: s.qaReplies,
              reviewItems: s.reviewItems,
              reviewMessage: s.reviewMessage,
              meetingEpoch: s.meetingEpoch,
              isLiveSession: s.isLiveSession,
              sessionFinalized: s.sessionFinalized,
              sessionStatus: s.sessionStatus,
              elapsedSeconds: s.elapsedSeconds,
              activeSpeakerIds: s.activeSpeakerIds,
              speakers: s.speakers,
              segments: s.segments,
              topics: s.topics,
              cards: s.cards,
              boardRegions: s.boardRegions,
              boardChanges: s.boardChanges,
              boardReviewText: s.boardReviewText,
              boardRegionRequests: s.boardRegionRequests,
              customLinks: s.customLinks,
              deletedCardIds: s.deletedCardIds,
              pinnedMoments: s.pinnedMoments,
              glossary: s.glossary,
              docs: s.docs,
              activeTopicId: s.activeTopicId,
            }
          : null;

      const title =
        typeof validData.meetingTitle === 'string' && validData.meetingTitle.trim()
          ? validData.meetingTitle
          : '已恢复的历史会议';
      const speakers =
        validData.speakers && typeof validData.speakers === 'object'
          ? (validData.speakers as Record<string, Speaker>)
          : s.speakers;
      const segments = Array.isArray(validData.segments)
        ? (validData.segments as TranscriptSegment[])
        : [];
      const topics = Array.isArray(validData.topics) ? (validData.topics as Topic[]) : [];
      const cards = Array.isArray(validData.cards) ? (validData.cards as BoardCard[]) : [];
      const customLinks = Array.isArray(validData.customLinks)
        ? (validData.customLinks as BoardCustomLink[])
        : [];
      const pinnedMoments = Array.isArray(validData.pinnedMoments)
        ? (validData.pinnedMoments as PinnedMoment[])
        : [];
      const glossary = s.glossary;
      const docs = Array.isArray(validData.docs) ? (validData.docs as ReferenceDoc[]) : s.docs;
      const elapsedSeconds =
        typeof validData.elapsedSeconds === 'number' ? validData.elapsedSeconds : 0;

      // 历史归档预览绝不触发任何现场后端热词写入，彻底隔离活动会议
      return {
        meetingTitle: title,
        meetingId: typeof validData.meetingId === 'string' ? validData.meetingId : undefined,
        qaReplies: Array.isArray(validData.qaReplies) ? validData.qaReplies as QAReply[] : [],
        reviewItems: Array.isArray(validData.reviewItems) ? validData.reviewItems as MeetingReviewItem[] : [],
        reviewRunning: false,
        reviewMessage: typeof validData.reviewMessage === 'string' ? validData.reviewMessage : undefined,
        meetingEpoch: s.meetingEpoch + 1,
        isLiveSession: false,
        viewingArchive: true,
        suspendedLiveState: nextSuspended,
        sessionFinalized: true,
        sessionStatus: 'ended',
        elapsedSeconds,
        activeSpeakerIds: [],
        speakers: { spk_pending: PENDING_SPEAKER, ...speakers },
        segments,
        topics:
          topics.length > 0
            ? topics
            : [{ topicId: 'restored_1', title: '会议内容', summary: '', timeRanges: [{ startMs: 0, endMs: 0 }] }],
        cards,
        boardRegions: restoreBoardRegions(validData.boardRegions),
        boardReviewText: validData.boardReviewText && typeof validData.boardReviewText === 'object'
          ? validData.boardReviewText as Record<string, string> : {},
        boardChanges: validData.boardChanges && typeof validData.boardChanges === 'object' && 'nodes' in validData.boardChanges
          ? validData.boardChanges as BoardChanges : { nodes: {} },
        boardRegionRequests: [],
        customLinks,
        deletedCardIds: [],
        pinnedMoments,
        glossary,
        docs,
        activeTopicId: topics[0]?.topicId ?? 'restored_1',
        highlightedSegmentId: null,
        relatedSegmentIds: [],
        activeLinkAnchor: null,
        undoStack: [],
        toastMessage: nextSuspended
          ? `正在预览历史归档「${title}」（当前直播仍在后台记录）`
          : `已无损还原会议归档「${title}」`,
      };
    }),

  appendBoardRegion: (region, epoch) =>
    set((s) => {
      if (s.viewingArchive || s.meetingEpoch !== epoch || s.boardRegions.some((item) => item.id === region.id)) return s;
      return { boardRegions: [...s.boardRegions, region] };
    }),

  trackBoardRegion: (request, epoch) =>
    set((s) => s.meetingEpoch === epoch && !s.viewingArchive
      ? { boardRegionRequests: [...s.boardRegionRequests, request] } : s),

  commitBoardRegionRequest: (request, region, epoch) =>
    set((s) => {
      if (s.meetingEpoch !== epoch || s.viewingArchive || !s.boardRegionRequests.some(({ id }) => id === request.id)) return s;
      const regions = !region ? s.boardRegions : s.boardRegions.some(({ id }) => id === region.id)
        ? s.boardRegions.map((entry) => entry.id === region.id ? region : entry)
        : [...s.boardRegions, region];
      return {
        boardRegionRequests: s.boardRegionRequests.map((entry) => entry.id === request.id ? request : entry),
        boardRegions: regions,
      };
    }),

  exitArchivePreview: () =>
    set((s) => {
      if (!s.viewingArchive || !s.suspendedLiveState) {
        return { viewingArchive: false, suspendedLiveState: null };
      }
      const live = s.suspendedLiveState;
      return {
        ...live,
        viewingArchive: false,
        suspendedLiveState: null,
        highlightedSegmentId: null,
        relatedSegmentIds: [],
        activeLinkAnchor: null,
        toastMessage: `已切回活动会议「${live.meetingTitle}」`,
      };
    }),

  addAnnotation: ({ segmentId, kind, sourceLang, quote, startOffset, endOffset, assignee, dueDate }) =>
    set((s) => {
      const seg = s.segments.find((x) => x.id === segmentId);
      if (!seg) return s;

      const label =
        kind === 'highlight'
          ? '高亮标记'
          : kind === 'todo'
            ? '标记待做'
            : kind === 'question'
              ? '标记疑问'
              : '标记待回顾';

      const annId = `ann_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const newAnn: Annotation = {
        id: annId,
        segmentId,
        kind,
        sourceLang,
        quote,
        startOffset,
        endOffset,
        visibility: kind === 'highlight' || kind === 'review' ? 'private' : 'shared',
        assignee,
        dueDate,
        resolved: false,
        createdAtMs: Date.now(),
      };

      const nextSegments = s.segments.map((item) =>
        item.id === segmentId ? { ...item, annotations: [...item.annotations, newAnn] } : item
      );

      let nextTopics = s.topics;
      let nextCards = s.cards;
      let addedCardId: string | null = null;
      let createdTopicId: string | null = null;

      if (kind === 'highlight' || kind === 'todo' || kind === 'question') {
        const cardKind: BoardCardKind =
          kind === 'highlight' ? 'highlight' : kind === 'todo' ? 'todo' : 'question';
        const prefix =
          kind === 'highlight' ? '我的重点' : kind === 'todo' ? '候选待办' : '待确认疑问';

        const resolved = resolveTopicIdForSegment(s, seg);
        if (resolved.createdTopic) {
          nextTopics = [...s.topics, resolved.createdTopic];
          createdTopicId = resolved.createdTopic.topicId;
        }

        addedCardId = `card_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        nextCards = [
          ...s.cards,
          {
            cardId: addedCardId,
            topicId: resolved.topicId,
            kind: cardKind,
            title: `${prefix} · ${quote.slice(0, 14)}${quote.length > 14 ? '…' : ''}`,
            body: quote,
            speakerId: seg.speakerId,
            sourceSegmentIds: [seg.id],
            timestampMs: seg.startMs,
            visibility: newAnn.visibility,
            status: 'active',
            version: 1,
            annotationId: annId,
            assignee,
            dueDate,
            userLocked: true,
          },
        ];
      }

      const entry: UndoEntry = {
        epoch: s.meetingEpoch,
        label,
        revert: (cur) => ({
          segments: cur.segments.map((item) =>
            item.id === segmentId
              ? { ...item, annotations: item.annotations.filter((a) => a.id !== annId) }
              : item
          ),
          cards: addedCardId ? cur.cards.filter((c) => c.cardId !== addedCardId) : cur.cards,
          topics: createdTopicId
            ? cur.topics.filter((t) => t.topicId !== createdTopicId)
            : cur.topics,
        }),
      };

      return {
        topics: nextTopics,
        segments: nextSegments,
        cards: nextCards,
        undoStack: [...s.undoStack.slice(-19), entry],
        toastMessage:
          kind === 'highlight'
            ? '已高亮并同步到右栏「我的重点」白板'
            : kind === 'todo'
              ? '已加入候选待办并同步到白板'
              : kind === 'question'
                ? '已挂入当前议题的待确认区'
                : '已加入个人待回顾清单',
      };
    }),

  toggleAnnotationVisibility: (segmentId, annotationId) =>
    set((s) => ({
      segments: s.segments.map((seg) =>
        seg.id !== segmentId
          ? seg
          : {
              ...seg,
              annotations: seg.annotations.map((a) =>
                a.id === annotationId
                  ? { ...a, visibility: a.visibility === 'private' ? 'shared' : 'private' }
                  : a
              ),
            }
      ),
      cards: s.cards.map((c) =>
        c.annotationId === annotationId
          ? { ...c, visibility: c.visibility === 'private' ? 'shared' : 'private' }
          : c
      ),
    })),

  askSelectionQuestion: (segmentId, quote, prompt) =>
    set((s) => {
      const offline = s.privacy.offlineMode || !s.privacy.cloudProcessingEnabled;
      const answer = offline
        ? '当前离线模式没有可用的回答。可查看本场词典或稍后再试。'
        : '问答服务暂未响应。你的问题和原文摘录已留在本场会议。';

      const reply: QAReply = {
        id: `qa_${Date.now()}`,
        segmentId,
        quote,
        question: prompt,
        answer,
        createdAt: new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }),
      };

      return {
        qaReplies: [reply, ...s.qaReplies],
        toastMessage: offline ? '离线模式下已保留提问草稿' : '已保留问题，问答服务暂未响应',
      };
    }),

  renameSpeaker: (speakerId, newName) =>
    set((s) => {
      const trimmed = newName.trim();
      const prevSpk = s.speakers[speakerId];
      if (!trimmed || !prevSpk) return s;
      const prevDisplayName = prevSpk.displayName;
      const prevIsConfirmed = prevSpk.isConfirmed;

      const entry: UndoEntry = {
        epoch: s.meetingEpoch,
        label: `改名为 ${trimmed}`,
        revert: (cur) => {
          const currentSpk = cur.speakers[speakerId];
          if (!currentSpk) return {};
          return {
            speakers: {
              ...cur.speakers,
              [speakerId]: {
                ...currentSpk,
                displayName: prevDisplayName,
                isConfirmed: prevIsConfirmed,
              },
            },
          };
        },
      };

      return {
        speakers: {
          ...s.speakers,
          [speakerId]: {
            ...prevSpk,
            displayName: trimmed,
            isConfirmed: true,
          },
        },
        undoStack: [...s.undoStack.slice(-19), entry],
        toastMessage: `已改名为「${trimmed}」，发言稿与白板已同步更新`,
      };
    }),

  mergeSpeaker: (sourceSpeakerId, targetSpeakerId) =>
    set((s) => {
      if (sourceSpeakerId === targetSpeakerId || !s.speakers[targetSpeakerId]) return s;
      const prevSource = s.speakers[sourceSpeakerId];
      const srcName = prevSource?.displayName ?? sourceSpeakerId;
      const dstName = s.speakers[targetSpeakerId].displayName;

      const affectedSegs = new Map<
        string,
        { speakerId: string; speakerStatus: TranscriptSegment['speakerStatus'] }
      >();
      s.segments.forEach((seg) => {
        if (seg.speakerId === sourceSpeakerId) {
          affectedSegs.set(seg.id, { speakerId: seg.speakerId, speakerStatus: seg.speakerStatus });
        }
      });
      const affectedCards = new Map<string, string | undefined>();
      s.cards.forEach((c) => {
        if (c.speakerId === sourceSpeakerId) {
          affectedCards.set(c.cardId, c.speakerId);
        }
      });

      const entry: UndoEntry = {
        epoch: s.meetingEpoch,
        label: `合并 ${srcName} → ${dstName}`,
        revert: (cur) => ({
          speakers: prevSource
            ? {
                ...cur.speakers,
                [sourceSpeakerId]: {
                  ...(cur.speakers[sourceSpeakerId] ?? prevSource),
                  mergedInto: prevSource.mergedInto ?? null,
                },
              }
            : cur.speakers,
          segments: cur.segments.map((seg) => {
            const old = affectedSegs.get(seg.id);
            return old ? { ...seg, speakerId: old.speakerId, speakerStatus: old.speakerStatus } : seg;
          }),
          cards: cur.cards.map((c) =>
            affectedCards.has(c.cardId) ? { ...c, speakerId: affectedCards.get(c.cardId) } : c
          ),
        }),
      };

      const nextSpeakers = { ...s.speakers };
      if (nextSpeakers[sourceSpeakerId]) {
        nextSpeakers[sourceSpeakerId] = {
          ...nextSpeakers[sourceSpeakerId],
          mergedInto: targetSpeakerId,
        };
      }

      return {
        speakers: nextSpeakers,
        segments: s.segments.map((seg) =>
          seg.speakerId === sourceSpeakerId
            ? { ...seg, speakerId: targetSpeakerId, speakerStatus: 'manual' }
            : seg
        ),
        cards: s.cards.map((c) =>
          c.speakerId === sourceSpeakerId ? { ...c, speakerId: targetSpeakerId } : c
        ),
        undoStack: [...s.undoStack.slice(-19), entry],
        toastMessage: `已将「${srcName}」合并至「${dstName}」（保留目标形象）`,
      };
    }),

  createSpeakerAndReassign: ({ segmentId, splitQuote, startOffset, endOffset }) => {
    const state = get();
    const activeCount = Object.values(state.speakers).filter((sp) => sp.id !== 'spk_pending').length;
    const nextChar = String.fromCharCode(65 + Math.min(25, activeCount));
    const newId = `spk_${Date.now()}`;
    const avatarId = GEOMETRY_ORDER[activeCount % GEOMETRY_ORDER.length];
    const newSpeaker: Speaker = {
      id: newId,
      code: nextChar,
      displayName: `发言人 ${nextChar}`,
      avatarId,
      roleHint: '新建发言人 · 可点击改名',
      isConfirmed: false,
    };
    set((s) => ({
      speakers: { ...s.speakers, [newId]: newSpeaker },
    }));
    get().reassignSegmentSpeaker({ segmentId, targetSpeakerId: newId, splitQuote, startOffset, endOffset });
  },

  reassignSegmentSpeaker: ({ segmentId, targetSpeakerId, splitQuote, startOffset, endOffset }) =>
    set((s) => {
      const idx = s.segments.findIndex((seg) => seg.id === segmentId);
      if (idx === -1 || !s.speakers[targetSpeakerId]) return s;
      const seg = s.segments[idx];
      const targetName = s.speakers[targetSpeakerId].displayName;

      let nextSegments: TranscriptSegment[];
      let qaReplies = s.qaReplies;
      const q = splitQuote?.trim();
      let pos = -1;
      if (q && q.length < seg.text.trim().length) {
        if (
          startOffset !== undefined &&
          endOffset !== undefined &&
          startOffset >= 0 &&
          endOffset <= seg.text.length &&
          seg.text.slice(startOffset, endOffset) === q
        ) {
          pos = startOffset;
        } else {
          const found = seg.text.indexOf(q);
          if (found >= 0 && seg.text.indexOf(q, found + 1) < 0) pos = found;
        }
      }
      if (q && pos < 0) return { toastMessage: '选区已改变，请重新选择要拆分的文字' };
      const canSplit = Boolean(q && pos >= 0);

      let entry: UndoEntry;

      if (canSplit && q) {
        const before = seg.text.slice(0, pos).trim();
        const after = seg.text.slice(pos + q.length).trim();
        const totalLen = Math.max(seg.text.length, 1);
        const dur = seg.endMs - seg.startMs;
        const splitStart = Math.round(seg.startMs + (pos / totalLen) * dur);
        const splitEnd = Math.round(seg.startMs + ((pos + q.length) / totalLen) * dur);
        const originId = seg.sourceSegmentId ?? seg.id;
        const stamp = Date.now();

        const parts: TranscriptSegment[] = [];
        if (before) {
          parts.push({
            ...seg,
            id: `${originId}_head_${stamp}`,
            sourceSegmentId: originId,
            endMs: splitStart,
            text: before,
          });
        }
        parts.push({
          ...seg,
          id: `${originId}_split_${stamp}`,
          sourceSegmentId: originId,
          startMs: splitStart,
          endMs: splitEnd,
          speakerId: targetSpeakerId,
          speakerStatus: 'manual',
          text: q,
          translation: undefined,
          annotations: [],
        });
        if (after) {
          parts.push({
            ...seg,
            id: `${originId}_tail_${stamp}`,
            sourceSegmentId: originId,
            startMs: splitEnd,
            text: after,
            translation: undefined,
            annotations: [],
          });
        }
        const starts = before ? [0, pos, pos + q.length] : [pos, pos + q.length];
        parts.forEach((part) => { part.comments = []; });
        for (const comment of seg.comments ?? []) {
          const partIndex = parts.findIndex((part, partIndex) => {
            const start = starts[partIndex] + seg.text.slice(starts[partIndex]).indexOf(part.text);
            return (comment.sourceLang === 'original' ? part.text : part.translation)?.slice(
              comment.startOffset - start, comment.endOffset - start,
            ) === comment.quote;
          });
          if (partIndex < 0) {
            parts[0].comments?.push({ ...comment, status: comment.status === 'pending' ? 'review' : comment.status });
            continue;
          }
          const start = starts[partIndex] + seg.text.slice(starts[partIndex]).indexOf(parts[partIndex].text);
          parts[partIndex].comments?.push({ ...comment, startOffset: comment.startOffset - start, endOffset: comment.endOffset - start });
        }
        qaReplies = s.qaReplies.map((reply) => {
          if (reply.segmentId !== segmentId) return reply;
          const offset = reply.anchor?.startOffset ?? -1;
          const match = reply.anchor?.sourceLang !== 'translation' && offset >= 0
            ? parts.findIndex((part, index) => {
                const start = starts[index] + seg.text.slice(starts[index]).indexOf(part.text);
                return offset >= start && offset + reply.quote.length <= start + part.text.length;
              }) : -1;
          const partIndex = Math.max(0, match);
          const part = parts[partIndex];
          const start = starts[partIndex] + seg.text.slice(starts[partIndex]).indexOf(part.text);
          return {
            ...reply, segmentId: part.id,
            anchor: reply.anchor && { ...reply.anchor, startOffset: match >= 0 ? offset - start : -1,
              endOffset: match >= 0 ? offset - start + reply.quote.length : -1 },
          };
        });
        const createdIds = new Set(parts.map((p) => p.id));
        const originalSeg = { ...seg };
        entry = {
          epoch: s.meetingEpoch,
          label: `拆分并改归属给 ${targetName}`,
          revert: (cur) => {
            const firstIdx = cur.segments.findIndex((item) => createdIds.has(item.id));
            if (firstIdx === -1) return {};
            const restored: TranscriptSegment[] = [];
            let inserted = false;
            for (const item of cur.segments) {
              if (createdIds.has(item.id)) {
                if (!inserted) {
                  restored.push(originalSeg);
                  inserted = true;
                }
              } else {
                restored.push(item);
              }
            }
            const originals = new Map(s.qaReplies.filter((reply) => reply.segmentId === segmentId)
              .map((reply) => [reply.id, reply]));
            return {
              segments: restored,
              qaReplies: cur.qaReplies.map((reply) => originals.get(reply.id) ??
                (createdIds.has(reply.segmentId) ? { ...reply, segmentId } : reply)),
            };
          },
        };
        nextSegments = [...s.segments.slice(0, idx), ...parts, ...s.segments.slice(idx + 1)];
      } else {
        const prevSpeakerId = seg.speakerId;
        const prevSpeakerStatus = seg.speakerStatus;
        const affectedCards = new Map<string, string | undefined>();
        s.cards.forEach((c) => {
          if (c.sourceSegmentIds.includes(segmentId)) {
            affectedCards.set(c.cardId, c.speakerId);
          }
        });
        entry = {
          epoch: s.meetingEpoch,
          label: `改归属给 ${targetName}`,
          revert: (cur) => ({
            segments: cur.segments.map((item) =>
              item.id === segmentId
                ? { ...item, speakerId: prevSpeakerId, speakerStatus: prevSpeakerStatus }
                : item
            ),
            cards: cur.cards.map((c) =>
              affectedCards.has(c.cardId) ? { ...c, speakerId: affectedCards.get(c.cardId) } : c
            ),
          }),
        };
        nextSegments = s.segments.map((item) =>
          item.id === segmentId
            ? { ...item, speakerId: targetSpeakerId, speakerStatus: 'manual' }
            : item
        );
      }

      const nextCards = !canSplit
        ? s.cards.map((c) =>
            c.sourceSegmentIds.includes(segmentId) ? { ...c, speakerId: targetSpeakerId } : c
          )
        : s.cards;

      return {
        segments: nextSegments,
        qaReplies,
        cards: nextCards,
        undoStack: [...s.undoStack.slice(-19), entry],
        toastMessage: canSplit
          ? `已拆分所选半句并改归「${targetName}」`
          : `已将该段改归「${targetName}」，白板同步更新`,
      };
    }),

  updateCardKind: (cardId, kind) =>
    set((s) => {
      const target = s.cards.find((c) => c.cardId === cardId);
      if (!target) return s;
      const prevKind = target.kind;
      const prevStatus = target.status;
      const prevUserLocked = target.userLocked;

      const entry: UndoEntry = {
        epoch: s.meetingEpoch,
        label: '修改白板卡片类型',
        revert: (cur) => ({
          cards: cur.cards.map((c) =>
            c.cardId === cardId
              ? { ...c, kind: prevKind, status: prevStatus, userLocked: prevUserLocked }
              : c
          ),
        }),
      };
      return {
        cards: s.cards.map((c) =>
          c.cardId === cardId
            ? {
                ...c,
                kind,
                status: kind === 'decision' ? 'active' : c.status,
                userLocked: true,
                version: c.version + 1,
              }
            : c
        ),
        undoStack: [...s.undoStack.slice(-19), entry],
        toastMessage: kind === 'decision' ? '卡片已转为「已确认决定」' : '白板卡片状态已更新',
      };
    }),

  convertCardToTodo: (cardId) =>
    set((s) => {
      const card = s.cards.find((c) => c.cardId === cardId);
      if (!card) return s;
      const prevKind = card.kind;
      const prevTitle = card.title;
      const prevUserLocked = card.userLocked;

      const entry: UndoEntry = {
        epoch: s.meetingEpoch,
        label: '白板卡片转待办',
        revert: (cur) => ({
          cards: cur.cards.map((c) =>
            c.cardId === cardId
              ? { ...c, kind: prevKind, title: prevTitle, userLocked: prevUserLocked }
              : c
          ),
        }),
      };

      return {
        cards: s.cards.map((c) =>
          c.cardId === cardId
            ? {
                ...c,
                kind: 'todo',
                title: c.title.replace(/^[^·]+·\s*/, '待办 · '),
                userLocked: true,
                version: c.version + 1,
              }
            : c
        ),
        undoStack: [...s.undoStack.slice(-19), entry],
        toastMessage: '已转为行动项，散会纪要中可补负责人与期限',
      };
    }),

  undo: () =>
    set((s) => {
      const last = s.undoStack.at(-1);
      if (!last || last.epoch !== s.meetingEpoch) return s;
      const patch = last.revert(s);
      const undoStack = s.undoStack.slice(0, -1);
      const redo = s.redoBase === s.undoStack ? s.redoStack : [];
      return {
        ...patch, undoStack, redoBase: undoStack,
        redoStack: [...redo, { entry: last, apply: reverseUndo(s, patch) }],
        toastMessage: `已撤销：${last.label}`,
      };
    }),

  redo: () =>
    set((s) => {
      const next = s.redoStack.at(-1);
      if (!next || s.redoBase !== s.undoStack || next.entry.epoch !== s.meetingEpoch) return s;
      const undoStack = [...s.undoStack, next.entry];
      return {
        ...next.apply(s), undoStack, redoBase: undoStack, redoStack: s.redoStack.slice(0, -1),
        toastMessage: `已重做：${next.entry.label}`,
      };
    }),

  clearToast: () => set({ toastMessage: null }),
}));
