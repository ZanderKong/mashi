import type { ShortcutBindings } from '../utils/shortcuts';

export type SetupTab = 'permissions' | 'appearance' | 'assistance' | 'models' | 'data';
export type SessionStatus = 'setup' | 'recording' | 'paused' | 'ended';
export type AudioTrack = 'app' | 'mic';
export type SpeakerStatus = 'pending' | 'stable' | 'uncertain' | 'manual';
export type SegmentStatus = 'partial' | 'final' | 'refined';
export type AnnotationKind = 'highlight' | 'review' | 'todo' | 'question';
export type BoardCardKind =
  | 'highlight'
  | 'question'
  | 'opinion'
  | 'proposal'
  | 'decision'
  | 'todo'
  | 'disagreement'
  | 'ai_followup';

export interface Speaker {
  id: string;
  code: string; // A, B, C...
  displayName: string;
  avatarId: string;
  roleHint?: string;
  isMe?: boolean;
  isConfirmed?: boolean;
  mergedInto?: string | null;
}

export interface TermEntry {
  term: string;
  aliases?: string[];
  explanation: string;
  candidates?: string[];
  source: 'glossary' | 'inferred';
}

export interface Annotation {
  id: string;
  segmentId: string;
  kind: AnnotationKind;
  sourceLang: 'original' | 'translation';
  quote: string;
  startOffset: number;
  endOffset: number;
  visibility: 'private' | 'shared';
  assignee?: string;
  dueDate?: string;
  resolved?: boolean;
  createdAtMs: number;
}

export interface TranscriptComment {
  id: string;
  sourceLang: 'original' | 'translation';
  quote: string;
  startOffset: number;
  endOffset: number;
  text: string;
  status: 'pending' | 'applied' | 'review';
  kind?: 'comment' | 'correction';
  proposal?: TranscriptCommentAction;
  baseText?: string;
  createdAtMs: number;
}

export interface TranscriptCommentAction {
  id: string;
  original?: string;
  replacement?: string;
  hotword?: string;
}

export interface TranscriptSegment {
  id: string;
  track: AudioTrack;
  startMs: number;
  endMs: number;
  speakerId: string;
  speakerStatus: SpeakerStatus;
  status: SegmentStatus;
  text: string;
  translation?: string;
  overlaps?: boolean;
  terms: TermEntry[];
  intentTags?: ('question' | 'proposal' | 'confirm' | 'decision')[];
  annotations: Annotation[];
  comments?: TranscriptComment[];
  rawText?: string;
  textRevision?: number;
  sourceSegmentId?: string;
}

export interface BoardCard {
  cardId: string;
  topicId: string;
  parentCardId?: string | null;
  kind: BoardCardKind;
  title: string;
  body: string;
  speakerId?: string;
  sourceSegmentIds: string[];
  timestampMs: number;
  visibility: 'private' | 'shared';
  status: 'active' | 'superseded' | 'resolved';
  version: number;
  annotationId?: string;
  supersedesCardId?: string;
  details?: string[];
  detailIds?: string[];
  assignee?: string;
  dueDate?: string;
  userLocked?: boolean;
  /** 用户编辑或删除过子项后锁定子项列表，避免后续自动大纲把已改/已删旧项重新写回 */
  detailsLocked?: boolean;
  manualDetails?: string[];
  /** 来源归属：transcript 表示原话/划词生成（人工编辑后仍保持 transcript）；manual 仅表示用户纯手写新增 */
  origin?: 'transcript' | 'manual';
  editedByUser?: boolean;
}

export interface Topic {
  topicId: string;
  title: string;
  summary: string;
  timeRanges: { startMs: number; endMs: number }[];
}

export interface ReferenceDoc {
  id: string;
  title: string;
  sourceType: 'history' | 'reference_doc' | 'glossary';
  persistent?: boolean;
  status: 'ready' | 'parsing' | 'error';
  excerpt: string;
  fullText: string;
  errorMsg?: string;
}

export interface PinnedMoment {
  id: string;
  pinTimeMs: number;
  windowStartMs: number;
  windowEndMs: number;
  /** 触发 Pin 时锁定的主发言片段 ID，仅该片段定稿可更新主引文，避免被另一条音轨覆盖 */
  primarySegmentId?: string;
  segmentIds: string[];
  quote: string;
  activeUntilFinal?: boolean;
  createdAtMs: number;
}

export interface SpeakRelevantMark {
  id: string;
  kind: 'pin' | 'review' | 'todo' | 'question' | 'highlight';
  label: string;
  text: string;
  segmentId?: string;
  cardId?: string;
  timestampMs?: number;
}

export interface SpeakCitation {
  id: string;
  label: string;
  sourceType: 'history' | 'current_meeting' | 'reference_doc';
  segmentId?: string;
  docId?: string;
  timestampMs?: number;
  snippet: string;
}

export interface SpeakPromptCase {
  promptId: string;
  mode: 'reply' | 'proactive';
  triggerQuestion: string;
  scenarioTag: 'grounded' | 'missing_info' | 'conflict';
  openingLine: string;
  keywords: string[];
  citations: SpeakCitation[];
  relevantMarks?: SpeakRelevantMark[];
  missingGaps: string[];
  conflicts: { label: string; time: string; detail: string; status: string }[];
  detailedPoints: string[];
}

export interface QAReply {
  id: string;
  segmentId: string;
  quote: string;
  question: string;
  answer: string;
  anchor?: Pick<TranscriptComment, 'sourceLang' | 'startOffset' | 'endOffset'>;
  createdAt: string;
}

export interface AudioSourceState {
  track: AudioTrack;
  enabled: boolean;
  deviceName: string;
  status: 'ok' | 'disconnected' | 'permission_denied';
  level: number; // 0..1
  sampleText: string;
}

export type BoardFontScale = 'compact' | 'standard' | 'comfortable' | 'large';

export interface BoardCustomLink {
  id: string;
  fromCardId: string;
  toCardId: string;
  fromNodeKey?: string;
  toNodeKey?: string;
  label?: string;
  color?: string;
  dashed?: boolean;
}

export interface AudioSelection {
  microphone?: string;
  application?: string;
  applications?: string[];
  speaker?: string;
}

export type BoardStickerIconKey =
  | 'check'
  | 'help'
  | 'list'
  | 'star'
  | 'flag'
  | 'alert'
  | 'bookmark'
  | 'flame'
  | 'lightbulb'
  | 'pin'
  | 'sparkles'
  | 'tag';

export interface BoardStickerDef {
  id: string;
  label: string;
  icon: BoardStickerIconKey;
  color: string;
}

export type BoardStickerDisplay = 'both' | 'icon' | 'text';

export interface PrivacySettings {
  defaultAudioSelection?: AudioSelection;
  defaultTracks?: Record<AudioTrack, boolean>;
  shortcuts?: ShortcutBindings;
  settingsTextSize?: number;
  promptTextSize?: number;
  boardRadius?: number;
  boardStroke?: number;
  boardTreeGap?: number;
  boardShowSpeaker?: boolean;
  boardStickers?: BoardStickerDef[];
  boardStickerDisplay?: BoardStickerDisplay;
  boardMenuStickerCols?: number;
  autosaveSeconds?: number;
  outlineEverySegments: 4 | 8 | 12;
  commentReviewIntervalSeconds: number;
  correctionBatchSize?: number;
  boardReviewSeconds?: number;
  boardReviewNodes?: number;
  appearance: 'light' | 'dark';
  accentColor?: string;
  backgroundColor?: string;
  uiTextSize: number;
  transcriptTextSize: number;
  showBothLanguages?: boolean;
  transcriptLineHeight?: number;
  transcriptParagraphGap?: number;
  boardTextSize: number;
  cloudProcessingEnabled: boolean;
  offlineMode: boolean;
  hideFromScreenShare: boolean;
  saveRawAudio: boolean;
  llmMode: 'deepseek' | 'hybrid' | 'local';
  reduceMotion: boolean;
  displayOrder: 'original_first' | 'translation_first';
  targetLanguage: 'zh' | 'en';
  /** 兼容旧字段（镜像 boardFontScale） */
  fontScale: BoardFontScale;
  /** 独立四套字号：界面 / 转录文稿 / 白板脑图 / 白板文稿 */
  uiFontScale: BoardFontScale;
  transcriptFontScale: BoardFontScale;
  boardFontScale: BoardFontScale;
  outlineDocFontScale: BoardFontScale;
  /** 会议归档默认保存设置 */
  archiveDir: string;
  archiveFormat: 'zip' | 'folder';
  autoSaveArchive: boolean;
}


export interface MeetingReviewItem {
  id: string;
  kind: 'transcript' | 'speaker' | 'node';
  target: string;
  before: string;
  after: string;
  status: 'pending' | 'accepted' | 'skipped';
}
