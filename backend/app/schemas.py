from __future__ import annotations

from typing import Literal, Optional
from pydantic import BaseModel, Field

AudioTrack = Literal["app", "mic"]
SpeakerStatus = Literal["pending", "stable", "uncertain", "manual"]
SegmentStatus = Literal["partial", "final", "refined"]
BoardCardKind = Literal[
    "highlight",
    "question",
    "opinion",
    "proposal",
    "decision",
    "todo",
    "disagreement",
    "ai_followup",
]


class TranscriptCommentReviewItem(BaseModel):
    id: str = Field(min_length=1, max_length=100)
    sourceLang: Literal["original", "translation"]
    quote: str = Field(min_length=1, max_length=400)
    context: str = Field(max_length=500)
    text: str = Field(min_length=1, max_length=300)


class TranscriptCommentReviewRequest(BaseModel):
    comments: list[TranscriptCommentReviewItem] = Field(min_length=1, max_length=6)
    offlineMode: bool = False


class TranscriptCorrection(BaseModel):
    segmentId: str = Field(min_length=1, max_length=160)
    before: str = Field(max_length=16000)
    after: str = Field(max_length=16000)
    original: str = Field(min_length=1, max_length=60)
    replacement: str = Field(min_length=1, max_length=60)


class TranscriptCorrectionsRequest(BaseModel):
    epoch: int = Field(ge=0)
    edits: list[TranscriptCorrection] = Field(min_length=1, max_length=6)


class ImportanceRequest(BaseModel):
    epoch: int = Field(ge=0)
    startMs: int = Field(ge=0)
    endMs: int = Field(ge=0)


class SpeakerModel(BaseModel):
    id: str
    code: str
    displayName: str
    avatarId: str
    roleHint: Optional[str] = None
    isMe: bool = False
    isConfirmed: bool = False
    mergedInto: Optional[str] = None


class TermEntryModel(BaseModel):
    term: str
    aliases: list[str] = Field(default_factory=list)
    explanation: str
    candidates: list[str] = Field(default_factory=list)
    source: Literal["glossary", "inferred"] = "inferred"


class AnnotationModel(BaseModel):
    id: str
    segmentId: str
    kind: Literal["highlight", "review", "todo", "question"]
    sourceLang: Literal["original", "translation"] = "original"
    quote: str
    startOffset: int
    endOffset: int
    visibility: Literal["private", "shared"] = "private"
    assignee: Optional[str] = None
    dueDate: Optional[str] = None
    resolved: bool = False
    createdAtMs: int


class TranscriptSegmentModel(BaseModel):
    id: str
    track: AudioTrack
    startMs: int
    endMs: int
    speakerId: str
    speakerStatus: SpeakerStatus = "stable"
    status: SegmentStatus = "final"
    text: str
    translation: Optional[str] = None
    overlaps: bool = False
    terms: list[TermEntryModel] = Field(default_factory=list)
    intentTags: list[Literal["question", "proposal", "confirm", "decision"]] = Field(
        default_factory=list
    )
    annotations: list[AnnotationModel] = Field(default_factory=list)


class TopicModel(BaseModel):
    topicId: str
    title: str
    summary: str
    timeRanges: list[dict[str, int]] = Field(default_factory=list)


class BoardCardModel(BaseModel):
    cardId: str
    topicId: str
    parentCardId: Optional[str] = None
    kind: BoardCardKind
    title: str
    body: str
    speakerId: Optional[str] = None
    sourceSegmentIds: list[str] = Field(default_factory=list)
    timestampMs: int
    visibility: Literal["private", "shared"] = "shared"
    status: Literal["active", "superseded", "resolved"] = "active"
    version: int = 1
    annotationId: Optional[str] = None
    supersedesCardId: Optional[str] = None
    details: list[str] = Field(default_factory=list)
    assignee: Optional[str] = Field(default=None, max_length=80)
    dueDate: Optional[str] = Field(default=None, max_length=40)


class ReferenceDocModel(BaseModel):
    id: str
    title: str
    sourceType: Literal["history", "reference_doc", "glossary"] = "reference_doc"
    status: Literal["ready", "parsing", "error"] = "ready"
    excerpt: str
    fullText: str
    errorMsg: Optional[str] = None


class AskSelectionRequest(BaseModel):
    segmentId: str
    quote: str
    question: str
    contextText: str = ""
    docs: list[dict] = Field(default_factory=list)
    offlineMode: bool = False


class SpeakPromptRequest(BaseModel):
    intent: Literal["auto", "answer", "speak"] = "auto"
    recentSegments: list[dict] = Field(default_factory=list)
    reviewQuotes: list[str] = Field(default_factory=list)
    pinnedMoments: list[dict] = Field(default_factory=list)
    keyMarks: list[dict] = Field(default_factory=list)
    docs: list[dict] = Field(default_factory=list)
    offlineMode: bool = False


class BoardRegionSegment(BaseModel):
    id: str = Field(min_length=1, max_length=160)
    startMs: int = Field(ge=0)
    speaker: str = Field(max_length=80)
    text: str = Field(min_length=1, max_length=240)


class BoardRegionCard(BaseModel):
    id: str = Field(min_length=1, max_length=160)
    topic: str = Field(max_length=60)
    text: str = Field(max_length=160)
    sourceSegmentIds: list[str] = Field(max_length=3)


class BoardRegionDocument(BaseModel):
    title: str = Field(max_length=100)
    excerpt: str = Field(max_length=240)


class BoardRegionRequest(BaseModel):
    focus: str = Field(min_length=1, max_length=120)
    segments: list[BoardRegionSegment] = Field(min_length=1, max_length=14)
    cards: list[BoardRegionCard] = Field(default_factory=list, max_length=5)
    docs: list[BoardRegionDocument] = Field(default_factory=list, max_length=2)
    freshSegmentIds: list[str] = Field(default_factory=list, max_length=14)
    offlineMode: bool = False


class BoardRegionItemDraft(BaseModel):
    title: str = Field(min_length=1, max_length=96)
    detail: str = Field(default="", max_length=160)
    sourceSegmentIds: list[str] = Field(min_length=1, max_length=6)
    cardId: Optional[str] = None


class BoardRegionGroupDraft(BaseModel):
    title: str = Field(min_length=1, max_length=48)
    items: list[BoardRegionItemDraft] = Field(min_length=1, max_length=10)


class BoardRegionDraft(BaseModel):
    title: str = Field(min_length=1, max_length=60)
    groups: list[BoardRegionGroupDraft] = Field(min_length=1, max_length=4)


class ReplayWavRequest(BaseModel):
    wavPath: Optional[str] = None
    speed: float = 1.0  # 1.0 = 真实时间 1x 倍速回放，2.0 = 2 倍速快速测试
    maxSeconds: Optional[float] = None
    track: AudioTrack = "app"
    targetLanguage: Literal["zh", "en"] = "zh"
    enableCloudLLM: bool = True


class HotwordsRequest(BaseModel):
    hotwords: list[str] = Field(default_factory=list)


class SessionConfigRequest(BaseModel):
    outlineEverySegments: Literal[4, 8, 12] = 4
    targetLanguage: Literal["zh", "en"] = "zh"
    offlineMode: bool = False
    enableCloudLLM: bool = True


class ArchiveSaveRequest(BaseModel):
    boardPng: Optional[str] = Field(default=None, max_length=20_000_000)
    archiveDir: Optional[str] = None
    format: Literal["zip", "folder"] = "zip"
    meetingTitle: str = "未命名会议"
    markdown: str = ""
    sessionData: dict = Field(default_factory=dict)


class ArchiveOpenRequest(BaseModel):
    path: str
