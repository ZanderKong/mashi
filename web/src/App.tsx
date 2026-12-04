import React, { useCallback, useEffect, useRef, useState } from 'react';
import { FileText, X } from 'lucide-react';
import { FloatingControlPill } from './components/FloatingControlPill';
import { TranscriptPane } from './components/TranscriptPane';
import { OutlineMindmapPane } from './components/OutlineMindmapPane';
import { LiveSubtitleDock } from './components/LiveSubtitleDock';
import { meetingBoard } from './utils/meetingBoard';
import { MeetingReview } from './components/MeetingReview';
import { MeetingSearch } from './components/MeetingSearch';
import { SpeakPromptModal } from './components/SpeakPromptModal';
import { SetupDrawer } from './components/SetupDrawer';
import { MeetingStartPage } from './components/MeetingStartPage';
import { ExportSummaryModal } from './components/ExportSummaryModal';
import { useShallow } from 'zustand/react/shallow';
import { useMeetingStore } from './store/useMeetingStore';
import { startControlBridge } from './services/controlBridge';
import { connectBackendSession } from './services/backendClient';
import { initWindowSync } from './services/windowSync';
import { nativeBridge } from './services/nativeBridge';
import { customPalette, isThemeColor } from './utils/appearance';
import { getShortcut, matchesShortcut } from './utils/shortcuts';
import { meetingSnapshot, reviewLiveBoard, runMeetingReview, saveMeetingSnapshot } from './services/meetingSnapshots';
import { NativeDialog } from './components/NativeDialog';
import { useTranscriptCommentReview } from './hooks/useTranscriptCommentReview';

const DEFAULT_TRANSCRIPT_WIDTH = 34;

export const App: React.FC = () => {
  const {
    reduceMotion,
    uiTextSize,
    appearance,
    backgroundColor,
    accentColor,
    promptOpen,
    setPromptOpen,
    pinCurrentMoment,
    tickElapsed,
    toastMessage,
    clearToast,
    selectedDocPreview,
    openDocPreview,
    undoCount,
    undo,
    setActiveLinkAnchor,
    viewingArchive,
    suspendedLiveState,
    exitArchivePreview,
  } = useMeetingStore(
    useShallow((s) => ({
      reduceMotion: s.privacy.reduceMotion,
      uiTextSize: s.privacy.uiTextSize,
      appearance: s.privacy.appearance,
      backgroundColor: s.privacy.backgroundColor,
      accentColor: s.privacy.accentColor,
      promptOpen: s.promptOpen,
      setPromptOpen: s.setPromptOpen,
      pinCurrentMoment: s.pinCurrentMoment,
      tickElapsed: s.tickElapsed,
      toastMessage: s.toastMessage,
      clearToast: s.clearToast,
      selectedDocPreview: s.selectedDocPreview,
      openDocPreview: s.openDocPreview,
      undoCount: s.undoStack.length,
      undo: s.undo,
      setActiveLinkAnchor: s.setActiveLinkAnchor,
      viewingArchive: s.viewingArchive,
      suspendedLiveState: s.suspendedLiveState,
      exitArchivePreview: s.exitArchivePreview,
    }))
  );

  const meetingEpoch = useMeetingStore((state) => state.meetingEpoch);
  const sessionStatus = useMeetingStore((state) => state.sessionStatus);
  const [openingWorkspace, setOpeningWorkspace] = useState(false);
  const [preparingAfterEpoch, setPreparingAfterEpoch] = useState<number | null>(null);
  const showStartPage = !viewingArchive && (sessionStatus === 'setup'
    ? !openingWorkspace
    : sessionStatus === 'ended' && preparingAfterEpoch === meetingEpoch);

  const openPreparation = () => {
    setOpeningWorkspace(false);
    useMeetingStore.getState().clearEngineIssues();
    if (sessionStatus === 'ended') {
      const state = useMeetingStore.getState();
      useMeetingStore.setState({ audioSelection: state.privacy.defaultAudioSelection ?? {},
        docs: state.docs.filter((doc) => doc.persistent),
        audioSources: state.audioSources.map((source) => ({
          ...source, enabled: state.privacy.defaultTracks?.[source.track] ?? true,
        })) });
      setPreparingAfterEpoch(meetingEpoch);
    }
  };
  const isStandalonePrompt = window.location.hash === '#/prompt';
  useTranscriptCommentReview(!isStandalonePrompt);

  const autosaveSeconds = useMeetingStore((state) => state.privacy.autosaveSeconds ?? 15);
  const [searchOpen, setSearchOpen] = useState(false);
  const backendHealth = useMeetingStore(useShallow((state) => ({
    connected: state.backendConnected,
    message: state.engineIssue ?? state.modelIssue ?? '',
    issue: Boolean(state.engineIssue || state.modelIssue),
  })));
  const [dismissedErrorKey, setDismissedErrorKey] = useState<string | null>(null);
  const activeErrorKey = !backendHealth.connected
    ? 'offline'
    : backendHealth.issue
      ? `issue:${backendHealth.message}`
      : null;
  useEffect(() => {
    if (!activeErrorKey) setDismissedErrorKey(null);
  }, [activeErrorKey]);
  const [splitRatio, setSplitRatio] = useState(DEFAULT_TRANSCRIPT_WIDTH);
  const [transcriptMinimized, setTranscriptMinimized] = useState(false);
  const [isDraggingSplit, setIsDraggingSplit] = useState(false);
  const [topBarHovered, setTopBarHovered] = useState(false);
  const [isNarrow, setIsNarrow] = useState(() => window.innerWidth < 960);
  const [narrowTab, setNarrowTab] = useState<'transcript' | 'board'>('transcript');
  const revealTranscript = useCallback(() => {
    if (isNarrow) setNarrowTab('transcript');
    setTranscriptMinimized(false);
  }, [isNarrow]);
  const draggingRef = useRef(false);

  // 独立「界面字体」设置：同步调整根字号基准
  useEffect(() => {
    document.documentElement.style.fontSize = `${uiTextSize}px`;
    document.documentElement.style.setProperty('--ui-text-size', `${uiTextSize}px`);
    document.documentElement.style.setProperty('--ui-scale', String(uiTextSize / 13.5));
    document.documentElement.dataset.appearance = appearance;
  }, [uiTextSize, appearance]);

  useEffect(() => {
    if (!isThemeColor(backgroundColor) && !isThemeColor(accentColor)) return;
    const palette = customPalette(appearance === 'dark', backgroundColor, accentColor);
    const style = document.documentElement.style;
    for (const [name, value] of Object.entries(palette)) style.setProperty(name, value);
    return () => { for (const name of Object.keys(palette)) style.removeProperty(name); };
  }, [appearance, backgroundColor, accentColor]);

  useEffect(() => {
    const onResize = () => setIsNarrow(window.innerWidth < 960);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // 鼠标移入顶部 38px 原生标题栏区域时，柔和显出标准 macOS 透明毛玻璃顶栏
  useEffect(() => {
    if (isStandalonePrompt) return;
    const onMove = (e: MouseEvent) => {
      setTopBarHovered((prev) => {
        const next = e.clientY <= 38;
        return prev === next ? prev : next;
      });
    };
    const onLeave = () => setTopBarHovered(false);
    window.addEventListener('mousemove', onMove);
    document.addEventListener('mouseleave', onLeave);
    return () => {
      window.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseleave', onLeave);
    };
  }, [isStandalonePrompt]);

  useEffect(() => {
    const role = isStandalonePrompt ? 'prompt' : 'main';
    const disconnect = connectBackendSession(role);
    const stopSync = initWindowSync(role);
    if (role === 'main') {
      nativeBridge.checkPermissions();
      nativeBridge.setHideFromScreenShare(useMeetingStore.getState().privacy.hideFromScreenShare);
    }
    return () => {
      stopSync();
      disconnect();
    };
  }, [isStandalonePrompt]);

  useEffect(() => {
    if (isStandalonePrompt) return;
    window.__tapeNativeEvent = (event) => {
      if (!event) return;
      const store = useMeetingStore.getState();
      if (event.kind && ['audio_devices', 'preview_level', 'preview_ready', 'preview_track', 'preview_error'].includes(event.kind)) {
        window.dispatchEvent(new CustomEvent('tape:audio-preview', { detail: event }));
      } else if (event.kind === 'capture_started') {
        store.clearEngineIssues();
        if (event.message) store.setToastMessage(event.message);
      } else if (event.kind === 'capture_failed') {
        if (!store.isLiveSession) store.setSessionStatus('setup');
        nativeBridge.checkPermissions();
        if (event.message) store.setToastMessage(event.message);
        window.dispatchEvent(new CustomEvent('tape:capture-failed', { detail: event.message }));
      } else if (event.kind === 'capture_stopping') {
        if (store.isLiveSession && !store.sessionFinalized) store.setSessionStatus('ended');
      } else if (event.kind === 'system_audio_degraded') {
        store.setAudioDeviceStatus('app', 'permission_denied', event.message);
        store.setSessionStatus('recording');
      } else if (event.kind === 'ws_error') {
        useMeetingStore.setState({ engineIssue: event.message || '音频推流连接异常' });
      } else if (event.kind === 'pin_moment') {
        const time = Number(event.message);
        store.pinCurrentMoment(event.message && Number.isFinite(time) ? time : undefined);
      } else if (event.kind === 'permissions_status' && event.message) {
        try {
          const parsed = JSON.parse(event.message);
          store.setMacPermissions({
            mic: parsed.mic ?? 'unknown',
            screenAudio: parsed.screenAudio ?? 'unknown',
            isNativeApp: Boolean(parsed.isNativeApp),
          });
        } catch {
          // ignore malformed permission payload
        }
      } else if (event.kind === 'track_state' && event.message) {
        const [tr, st] = event.message.split(':');
        if (tr === 'app' || tr === 'mic') {
          store.setAudioTrackEnabled(tr, st === 'on');
        }
      } else if (event.kind === 'source_unavailable' && event.message) {
        useMeetingStore.setState({ engineIssue: event.message });
      } else if (event.message) {
        store.setToastMessage(event.message);
      }
    };
    return () => {
      delete window.__tapeNativeEvent;
    };
  }, [isStandalonePrompt]);

  useEffect(() => {
    if (isStandalonePrompt) return;
    let inFlight = false;
    let previous = '';
    async function save() {
      const state = useMeetingStore.getState();
      if (inFlight || !state.meetingId || state.viewingArchive || !state.backendConnected) return;
      const snapshot = meetingSnapshot(state);
      const signature = JSON.stringify(snapshot);
      if (signature === previous) return;
      inFlight = true;
      try {
        await saveMeetingSnapshot(state.meetingId, snapshot);
        previous = signature;
      } catch {
        state.setToastMessage('自动保存失败，将在下一次保存时重试。');
      } finally {
        inFlight = false;
      }
    }
    const interval = window.setInterval(() => void save(), autosaveSeconds * 1000);
    const unsubscribe = useMeetingStore.subscribe((state, prior) => {
      if (state.meetingId !== prior.meetingId || state.sessionFinalized !== prior.sessionFinalized) void save();
      if (!prior.sessionFinalized && state.sessionFinalized && state.isLiveSession && state.meetingId && !state.viewingArchive) {
        useMeetingStore.getState().setReviewModalOpen(true);
        void runMeetingReview();
      }
    });
    return () => { window.clearInterval(interval); unsubscribe(); };
  }, [isStandalonePrompt, autosaveSeconds]);

  useEffect(() => {
    if (isStandalonePrompt) return;
    let epoch = -1;
    let inFlight = false;
    let changedAt = 0;
    let checked = new Map<string, string>();
    const timer = window.setInterval(() => {
      const state = useMeetingStore.getState();
      if (state.meetingEpoch !== epoch) {
        epoch = state.meetingEpoch;
        checked = new Map();
        changedAt = 0;
      }
      if (inFlight || !state.meetingId || !state.backendConnected || state.viewingArchive || state.sessionStatus !== 'recording') return;
      const current = new Map(meetingBoard({ ...state, boardReviewText: undefined }).nodes.map((node) =>
        [node.id, JSON.stringify([node.text, node.parentId, node.sticker])]));
      const changes = [...current].filter(([id, text]) => checked.get(id) !== text).length
        + [...checked.keys()].filter((id) => !current.has(id)).length;
      if (!changes) { changedAt = 0; return; }
      changedAt ||= Date.now();
      if (changes < (state.privacy.boardReviewNodes ?? 12) && Date.now() - changedAt < (state.privacy.boardReviewSeconds ?? 120) * 1000) return;
      inFlight = true;
      checked = current;
      changedAt = 0;
      void reviewLiveBoard().catch(() => {}).finally(() => { inFlight = false; });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isStandalonePrompt]);

  useEffect(() => {
    const timer = window.setInterval(() => tickElapsed(), 1000);
    return () => window.clearInterval(timer);
  }, [tickElapsed]);

  // 可自定义快捷键：提词（默认 ⌥Space）、开始/暂停（默认 ⇧⌘Space）、全局搜索（默认 ⌘F）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (document.body.dataset.recordingShortcut === 'true') return;
      const target = e.target;
      const state = useMeetingStore.getState();
      const shortcuts = state.privacy.shortcuts;

      if (matchesShortcut(e, getShortcut(shortcuts, 'search'))) {
        e.preventDefault();
        if (!showStartPage) setSearchOpen((value) => !value);
        return;
      }
      if (matchesShortcut(e, getShortcut(shortcuts, 'toggleRecord'))) {
        if (target instanceof Element && target.closest('input, textarea, [contenteditable]')) return;
        if (state.sessionStatus === 'recording' || state.sessionStatus === 'paused') {
          e.preventDefault();
          nativeBridge.setPaused(state.sessionStatus === 'recording');
          state.setSessionStatus(state.sessionStatus === 'recording' ? 'paused' : 'recording');
        } else {
          document.querySelector<HTMLButtonElement>('.tape-start-primary, .tape-meeting-start')?.click();
        }
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        if (target instanceof Element && target.closest('input, textarea, [contenteditable]:not([contenteditable="false"])')) return;
        e.preventDefault();
        if (e.shiftKey) state.redo();
        else state.undo();
        return;
      }
      if (matchesShortcut(e, getShortcut(shortcuts, 'prompt'))) {
        e.preventDefault();
        setPromptOpen(!promptOpen, 'auto');
      } else if (e.ctrlKey && e.altKey && !e.metaKey && e.code === 'KeyP') {
        e.preventDefault();
        pinCurrentMoment();
      } else if (e.key === 'Escape' && promptOpen) {
        setPromptOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [promptOpen, setPromptOpen, pinCurrentMoment, showStartPage]);

  useEffect(() => {
    if (!toastMessage) return;
    const t = window.setTimeout(() => clearToast(), 3400);
    return () => window.clearTimeout(t);
  }, [toastMessage, clearToast]);

  useEffect(() => {
    if (isStandalonePrompt) return;
    return startControlBridge();
  }, [isStandalonePrompt]);

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!draggingRef.current) return;
      const pct = (e.clientX / window.innerWidth) * 100;
      setSplitRatio(Math.min(68, Math.max(24, pct)));
    };
    const onUp = () => {
      if (!draggingRef.current) return;
      draggingRef.current = false;
      setIsDraggingSplit(false);
      document.body.style.cursor = '';
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, []);

  if (isStandalonePrompt) {
    return (
      <div className={reduceMotion ? 'reduce-motion' : undefined}>
        <SpeakPromptModal standalone />
      </div>
    );
  }

  const showFloatingSubtitle = !showStartPage && !isNarrow && transcriptMinimized;
  const smoothLayoutTransition =
    reduceMotion || isDraggingSplit
      ? 'none'
      : 'width 260ms cubic-bezier(0.22, 1, 0.36, 1), opacity 180ms ease';

  return (
    <div
      className={reduceMotion ? 'reduce-motion' : undefined}
      onContextMenu={(e) => {
        const target = e.target as HTMLElement | null;
        if (target?.closest('input, textarea, [contenteditable="true"]')) return;
        const sel = window.getSelection()?.toString().trim();
        if (sel) return;
        e.preventDefault();
      }}
      style={{
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        backgroundColor: 'var(--bg-paper)',
        position: 'relative',
      }}
    >
      {/* 原生风格悬停顶栏：平时全透明不占位，鼠标移到窗口顶缘平滑显出标准 macOS 毛玻璃标题栏，按住空白处即可拖动窗口 */}
      <div
        aria-label="窗口原生标题栏"
        onMouseDown={(e) => {
          if (e.button !== 0) return;
          if ((e.target as HTMLElement)?.closest('button, input, a, [data-no-window-drag="true"]')) {
            return;
          }
          nativeBridge.startWindowDrag();
        }}
        onDoubleClick={(e) => {
          if ((e.target as HTMLElement)?.closest('button, input, a, [data-no-window-drag="true"]')) {
            return;
          }
          nativeBridge.zoomWindow();
        }}
        style={{
          position: 'fixed',
          top: 0,
          left: 0,
          right: 0,
          height: 38,
          zIndex: 23,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          backgroundColor: topBarHovered ? 'var(--bg-paper)' : 'transparent',
          borderBottom: topBarHovered
            ? '1px solid var(--border-hairline)'
            : '1px solid transparent',
          backdropFilter: topBarHovered ? 'blur(18px) saturate(1.2)' : 'none',
          WebkitBackdropFilter: topBarHovered ? 'blur(18px) saturate(1.2)' : 'none',
          boxShadow: topBarHovered ? '0 1px 6px rgba(31, 30, 28, 0.04)' : 'none',
          transition:
            'background-color 160ms ease, border-color 160ms ease, box-shadow 160ms ease',
          cursor: 'default',
          userSelect: 'none',
        }}
      >
        <span
          style={{
            opacity: topBarHovered ? 1 : 0,
            transition: 'opacity 150ms ease',
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            fontSize: 'calc(12.5px * var(--ui-scale, 1))',
            fontWeight: 600,
            color: 'var(--ink-secondary)',
            letterSpacing: '0.02em',
            pointerEvents: 'none',
          }}
        >
          <img
            src="/mashi-icon.svg"
            alt=""
            width={15}
            height={15}
            style={{ borderRadius: 3.5, display: 'block' }}
          />
          <span>Mashi</span>
        </span>
      </div>

      {/* 历史归档预览返回条（当直播仍在后台运行时显示，一键切回活动会议） */}
      {viewingArchive && suspendedLiveState && (
        <div
          className="fade-in"
          data-no-window-drag="true"
          style={{
            position: 'fixed',
            top: 44,
            left: '50%',
            transform: 'translateX(-50%)',
            zIndex: 55,
            display: 'inline-flex',
            alignItems: 'center',
            gap: 10,
            padding: '6px 14px',
            borderRadius: 99,
            backgroundColor: 'var(--ink-primary)',
            color: 'var(--ink-on-inverse)',
            fontSize: 'calc(12px * var(--ui-scale, 1))',
            boxShadow: 'var(--shadow-float)',
          }}
        >
          <span>正在查看历史归档（当前会议仍在后台记录）</span>
          <button
            onClick={exitArchivePreview}
            style={{
              padding: '2px 9px',
              borderRadius: 99,
              backgroundColor: 'var(--accent-brick)',
              color: 'var(--ink-on-strong)',
              fontSize: 'calc(11.5px * var(--ui-scale, 1))',
              fontWeight: 500,
            }}
          >
            返回活动会议
          </button>
        </div>
      )}

      {activeErrorKey && dismissedErrorKey !== activeErrorKey && (
        <div
          className="tape-engine-status fade-in"
          data-offline={!backendHealth.connected || undefined}
          data-warning={(backendHealth.connected && backendHealth.issue) || undefined}
          role="alert"
          title={backendHealth.connected ? backendHealth.message : '本地引擎断开'}
        >
          <span className="tape-engine-status-dot" />
          <span className="tape-engine-status-text">
            {backendHealth.connected ? backendHealth.message : '本地引擎断开'}
          </span>
          <button
            type="button"
            className="tape-engine-dismiss"
            aria-label="关闭提示"
            title="关闭提示"
            onClick={() => {
              if (backendHealth.issue) {
                useMeetingStore.getState().clearEngineIssues();
              } else {
                setDismissedErrorKey(activeErrorKey);
              }
            }}
          >
            <X size={12} />
          </button>
        </div>
      )}

      {showStartPage ? (
        <MeetingStartPage
          returning={sessionStatus === 'ended'}
          onOpenWorkspace={() => {
            setOpeningWorkspace(true);
            setPreparingAfterEpoch(null);
          }}
        />
      ) : (
        <>
          {isNarrow && narrowTab === 'transcript' && <div className="tape-narrow-meeting-controls">
            <FloatingControlPill onPrepare={openPreparation} onSearch={() => setSearchOpen(true)} />
          </div>}


          {/* 窄窗口切换条 */}
          {isNarrow && (
            <div
              style={{
                display: 'flex',
                borderBottom: '1px solid var(--border-hairline)',
                backgroundColor: 'var(--bg-subtle)',
                padding: '44px 12px 6px',
                gap: 8,
              }}
            >
              <button
                onClick={() => setNarrowTab('transcript')}
                style={{
                  flex: 1,
                  padding: '6px 10px',
                  borderRadius: 'var(--radius-sm)',
                  fontSize: 'calc(13px * var(--ui-scale, 1))',
                  fontWeight: narrowTab === 'transcript' ? 600 : 400,
                  backgroundColor: narrowTab === 'transcript' ? 'var(--bg-card)' : 'transparent',
                  color: narrowTab === 'transcript' ? 'var(--accent-brick)' : 'var(--ink-secondary)',
                }}
              >
                实时字幕
              </button>
              <button
                onClick={() => setNarrowTab('board')}
                style={{
                  flex: 1,
                  padding: '6px 10px',
                  borderRadius: 'var(--radius-sm)',
                  fontSize: 'calc(13px * var(--ui-scale, 1))',
                  fontWeight: narrowTab === 'board' ? 600 : 400,
                  backgroundColor: narrowTab === 'board' ? 'var(--bg-card)' : 'transparent',
                  color: narrowTab === 'board' ? 'var(--accent-brick)' : 'var(--ink-secondary)',
                }}
              >
                白板
              </button>
            </div>
          )}

          {/* 主工作区：左侧实时文稿（可平滑收起为可拖动/改尺寸的底部字幕框） + 细分割线 + 右侧白板/文稿 */}
          <main
            style={{
              flex: 1,
              display: 'flex',
              minHeight: 0,
              position: 'relative',
              overflow: 'hidden',
            }}
          >
            {/* 左侧：实时逐字稿（收起后退出键盘焦点与可访问性树） */}
            <div
              aria-hidden={!isNarrow && transcriptMinimized ? true : undefined}
              ref={(el) => {
                if (!el) return;
                if (!isNarrow && transcriptMinimized) {
                  el.setAttribute('inert', '');
                } else {
                  el.removeAttribute('inert');
                }
              }}
              style={{
                width: isNarrow
                  ? '100%'
                  : transcriptMinimized
                    ? '0%'
                    : `${splitRatio}%`,
                opacity: !isNarrow && transcriptMinimized ? 0 : 1,
                pointerEvents: !isNarrow && transcriptMinimized ? 'none' : 'auto',
                display: isNarrow && narrowTab !== 'transcript' ? 'none' : 'block',
                height: '100%',
                minWidth: 0,
                overflow: 'hidden',
                transition: smoothLayoutTransition,
              }}
            >
              <TranscriptPane
                key={meetingEpoch}
                onMinimize={
                  !isNarrow
                    ? () => {
                        setActiveLinkAnchor(null);
                        setTranscriptMinimized(true);
                      }
                    : undefined
                }
              />
            </div>

            {/* 极简细分割线（拖动调比例，双击恢复默认） */}
            {!isNarrow && !transcriptMinimized && (
              <div
                className="tape-split-handle"
                role="separator"
                aria-orientation="vertical"
                title="拖动调整比例 · 双击恢复默认"
                onMouseDown={() => {
                  draggingRef.current = true;
                  setIsDraggingSplit(true);
                  document.body.style.cursor = 'col-resize';
                }}
                onDoubleClick={() => setSplitRatio(DEFAULT_TRANSCRIPT_WIDTH)}
              />
            )}

            {/* 右侧：白板 */}
            <div
              style={{
                width: isNarrow
                  ? '100%'
                  : transcriptMinimized
                    ? '100%'
                    : `${100 - splitRatio}%`,
                display: isNarrow && narrowTab !== 'board' ? 'none' : 'block',
                height: '100%',
                minWidth: 0,
                transition: smoothLayoutTransition,
              }}
            >
              <OutlineMindmapPane
                key={meetingEpoch}
                transcriptMinimized={showFloatingSubtitle}
                onRequestExpandTranscript={revealTranscript}
                meetingControls={isNarrow && narrowTab === 'transcript' ? null
                  : <FloatingControlPill onPrepare={openPreparation} onSearch={() => setSearchOpen(true)} />}
              />
            </div>
          </main>

          {/* 收起左侧文稿后的底部实时字幕框（支持拖动位置与拖拽尺寸并持久记忆） */}
          {showFloatingSubtitle && (
            <LiveSubtitleDock onExpand={() => setTranscriptMinimized(false)} />
          )}
        </>
      )}

      {/* 提词与会议设置 */}
      {searchOpen && <MeetingSearch dismiss={() => setSearchOpen(false)}
        showTranscript={revealTranscript} showBoard={() => setNarrowTab('board')} />}
      <SpeakPromptModal boardInset={showStartPage || isNarrow || transcriptMinimized ? 0 : splitRatio} />
      <SetupDrawer />
      <ExportSummaryModal />
      {!showStartPage && <MeetingReview key={meetingEpoch} />}

      {/* 导入资料原文预览弹窗 */}
      {selectedDocPreview && (
        <NativeDialog aria-label="参考资料预览" className="tape-document-preview" onDismiss={() => openDocPreview(null)}>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                padding: '13px 18px',
                borderBottom: '1px solid var(--border-hairline)',
                backgroundColor: 'var(--bg-card)',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <FileText size={15} color="var(--accent-brick)" />
                <span style={{ fontFamily: 'var(--font-serif)', fontWeight: 600 }}>
                  {selectedDocPreview.title}
                </span>
              </div>
              <button type="button" aria-label="关闭资料预览" onClick={() => openDocPreview(null)} style={{ color: 'var(--ink-muted)' }}>
                <X size={15} />
              </button>
            </div>
            <div
              style={{
                padding: '16px 20px',
                whiteSpace: 'pre-wrap',
                fontSize: 'calc(13.5px * var(--ui-scale, 1))',
                lineHeight: 1.75,
                color: 'var(--ink-primary)',
                overflowY: 'auto',
              }}
            >
              {selectedDocPreview.fullText}
            </div>
        </NativeDialog>
      )}

      {/* 轻量状态反馈 Toast */}
      {toastMessage && (
        <div
          className="fade-in"
          role="status"
          style={{
            position: 'fixed',
            bottom: showFloatingSubtitle ? 210 : 74,
            left: '50%',
            transform: 'translateX(-50%)',
            zIndex: 80,
            padding: '7px 15px',
            borderRadius: 99,
            backgroundColor: 'var(--ink-primary)',
            color: 'var(--ink-on-inverse)',
            fontSize: 'calc(12px * var(--ui-scale, 1))',
            boxShadow: 'var(--shadow-float)',
            maxWidth: '88vw',
            display: 'inline-flex',
            alignItems: 'center',
            gap: 10,
          }}
        >
          <span>{toastMessage}</span>
          {undoCount > 0 && !toastMessage.startsWith('已撤销') && (
            <button
              onClick={undo}
              style={{
                color: '#F3B6AA',
                fontSize: 'calc(11.5px * var(--ui-scale, 1))',
                fontWeight: 500,
                textDecoration: 'underline',
                padding: 0,
              }}
            >
              撤销 (⌘Z)
            </button>
          )}
        </div>
      )}
    </div>
  );
};

export default App;
