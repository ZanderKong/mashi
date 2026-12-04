import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, X } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { useMeetingStore } from '../store/useMeetingStore';
import { stopRealWavReplay } from '../services/backendClient';
import { nativeBridge } from '../services/nativeBridge';
import { useStartMeeting } from '../hooks/useStartMeeting';
import { runMeetingReview } from '../services/meetingSnapshots';
import { formatDuration } from '../utils/format';
import { formatShortcutDisplay, getShortcut } from '../utils/shortcuts';
import { AudioSetup } from './AudioSetup';
import './meetingControls.css';

export function FloatingControlPill({ onPrepare, onSearch }: { onPrepare: () => void; onSearch: () => void }) {
  const { status, elapsed, sources, replay, finalized, live, viewingArchive, suspended, promptOpen, shortcuts } =
    useMeetingStore(
      useShallow((s) => ({
        status: s.sessionStatus,
        elapsed: s.elapsedSeconds,
        sources: s.audioSources,
        replay: s.liveReplayRunning,
        finalized: s.sessionFinalized,
        live: s.isLiveSession,
        viewingArchive: s.viewingArchive,
        suspended: Boolean(s.suspendedLiveState && !s.suspendedLiveState.sessionFinalized),
        promptOpen: s.promptOpen,
        shortcuts: s.privacy.shortcuts,
      }))
    );

  const terms = useMeetingStore((state) => state.glossary);
  const [expanded, setExpanded] = useState(false);
  const [showDevices, setShowDevices] = useState(false);
  const [hotword, setHotword] = useState('');
  const dismissTimer = useRef<number>();
  const trigger = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLDivElement>(null);

  const active = status === 'recording' || status === 'paused';
  const preparesNext = status === 'ended' && !viewingArchive;
  const finishing = status === 'ended' && live && !finalized && !viewingArchive;

  const { start, starting, captureFailure } = useStartMeeting(active, () => setExpanded(false));

  useEffect(() => {
    if (!expanded) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) {
        setExpanded(false);
      }
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [expanded]);

  useEffect(() => () => window.clearTimeout(dismissTimer.current), []);

  const close = () => {
    window.clearTimeout(dismissTimer.current);
    setExpanded(false);
  };

  function addHotword() {
    const term = hotword.trim();
    if (!term) return;
    const store = useMeetingStore.getState();
    if (store.glossary.some((item) => item.term.toLowerCase() === term.toLowerCase())) {
      store.setToastMessage(`「${term}」已在热词中`);
    } else {
      store.addGlossaryTerm(term);
    }
    setHotword('');
  }

  async function finish() {
    const store = useMeetingStore.getState();
    store.setSessionStatus('ended');
    nativeBridge.stopCapture();
    if (replay) {
      try {
        await stopRealWavReplay();
      } catch {
        store.setToastMessage('回放结束确认未返回，请检查本地引擎');
      }
    }
    close();
  }

  function openManualSummary() {
    const store = useMeetingStore.getState();
    store.setReviewModalOpen(true);
    if (!store.reviewRunning && store.reviewItems.length === 0 && store.backendConnected && store.segments.length > 0) {
      void runMeetingReview();
    }
    close();
  }

  const sortedTerms = [...terms].sort((a, b) => a.term.localeCompare(b.term, 'zh-Hans-u-co-pinyin'));
  const searchShortcutText = formatShortcutDisplay(getShortcut(shortcuts, 'search'));
  const toggleShortcutText = formatShortcutDisplay(getShortcut(shortcuts, 'toggleRecord'));

  return (
    <div
      ref={root}
      className="tape-meeting-controls"
      onPointerEnter={(event) => {
        if (event.pointerType === 'touch') return;
        window.clearTimeout(dismissTimer.current);
        setExpanded(true);
      }}
      onPointerLeave={() => {
        window.clearTimeout(dismissTimer.current);
        dismissTimer.current = window.setTimeout(() => {
          if (!root.current?.querySelector('input:focus, select:focus')) close();
        }, 180);
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && expanded) {
          event.stopPropagation();
          close();
          trigger.current?.focus();
        }
      }}
    >
      {/* 默认显示「更多工具」，悬停展开菜单时变为「快速提词」（同为 4 字，零宽度抖动） */}
      <button
        ref={trigger}
        type="button"
        className="tape-meeting-primary"
        aria-label={expanded ? '快速提词' : '更多工具'}
        aria-pressed={promptOpen}
        aria-controls={expanded ? 'tape-meeting-panel' : undefined}
        title={`点击打开快速提词 (${formatShortcutDisplay(getShortcut(shortcuts, 'prompt'))}) · 悬停展开更多工具`}
        onClick={() => {
          const store = useMeetingStore.getState();
          store.setPromptOpen(!store.promptOpen, 'auto');
          close();
        }}
      >
        <span>{expanded ? '快速提词' : '更多工具'}</span>
      </button>

      {expanded && (
        <div className="tape-meeting-popup">
          <div className="tape-meeting-panel" id="tape-meeting-panel" role="region" aria-label="会议快捷选项">
            {/* 顶部标题与计时（图 6 极简黑白排版） */}
            <div className="tape-menu-header">
              <span className="tape-menu-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <img
                  src="/mashi-icon.svg"
                  alt=""
                  width={15}
                  height={15}
                  style={{ borderRadius: 3.5, display: 'block' }}
                />
                <span>MASHI</span>
              </span>
              <span className="tape-menu-timer">
                <span className="tape-capture-dot" data-state={status} />
                <span>{formatDuration(elapsed)}</span>
              </span>
            </div>
            <hr className="tape-menu-rule-strong" />

            {/* 1. 快速添加热词（最上方，无框无色极简输入 + 添加） */}
            <form
              className="tape-menu-hotword-form"
              onSubmit={(event) => {
                event.preventDefault();
                addHotword();
              }}
            >
              <input
                className="tape-menu-hotword-input"
                aria-label="快速添加热词"
                placeholder="快速添加热词…"
                maxLength={40}
                value={hotword}
                onChange={(event) => setHotword(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) {
                    if (event.key === 'Enter') event.preventDefault();
                  }
                }}
              />
              <button type="submit" className="tape-menu-row-action" disabled={!hotword.trim()}>
                添加
              </button>
            </form>
            {sortedTerms.length > 0 && (
              <div className="tape-menu-hotword-tags">
                {sortedTerms.slice(0, 6).map(({ term }) => (
                  <span key={term} className="tape-menu-hotword-chip">
                    {term}
                    <button
                      type="button"
                      aria-label={`删除热词 ${term}`}
                      onClick={() => useMeetingStore.getState().removeGlossaryTerm(term)}
                    >
                      <X size={10} />
                    </button>
                  </span>
                ))}
                {sortedTerms.length > 6 && (
                  <span className="tape-menu-row-meta">+{sortedTerms.length - 6}</span>
                )}
              </div>
            )}

            <hr className="tape-menu-rule-strong" />

            {/* 2. 收音开关（右侧统一极简方角开关，系统音频 / 麦克风，竖排单列） */}
            {sources.map((source, idx) => {
              const system = source.track === 'app';
              const label = system ? '系统音频' : '麦克风';
              return (
                <div key={source.track}>
                  {idx > 0 && <hr className="tape-menu-rule-light" />}
                  <div className="tape-menu-row">
                    <span>{label}</span>
                    <button
                      type="button"
                      role="switch"
                      aria-label={label}
                      aria-checked={source.enabled}
                      disabled={starting || finishing || viewingArchive}
                      className="tape-swiss-switch"
                      onClick={() => useMeetingStore.getState().toggleAudioTrack(source.track)}
                    >
                      <span />
                    </button>
                  </div>
                </div>
              );
            })}
            {!viewingArchive && (
              <>
                <hr className="tape-menu-rule-light" />
                <button
                  type="button"
                  className="tape-menu-row tape-menu-row-btn"
                  aria-expanded={showDevices}
                  onClick={() => setShowDevices((v) => !v)}
                >
                  <span style={{ color: 'var(--ink-secondary)' }}>收音位置</span>
                  {showDevices ? <ChevronDown size={13} color="var(--ink-muted)" /> : <ChevronRight size={13} color="var(--ink-muted)" />}
                </button>
                {showDevices && (
                  <div className="tape-menu-subbox">
                    <AudioSetup />
                  </div>
                )}
              </>
            )}

            <hr className="tape-menu-rule-strong" />

            {/* 3. 全局搜索 / 4. 设置 */}
            <button
              type="button"
              className="tape-menu-row tape-menu-row-btn"
              onClick={() => {
                onSearch();
                close();
              }}
            >
              <span>全局搜索</span>
              <span className="tape-menu-row-meta">{searchShortcutText}</span>
            </button>
            <hr className="tape-menu-rule-light" />
            <button
              type="button"
              className="tape-menu-row tape-menu-row-btn"
              onClick={() => {
                useMeetingStore.getState().setSetupDrawerOpen(true, 'permissions');
                close();
              }}
            >
              <span>设置</span>
              <ChevronRight size={13} color="var(--ink-muted)" />
            </button>

            <hr className="tape-menu-rule-strong" />

            {/* 5. 结束会议（结束后变为「手动会后总结」） */}
            {status === 'ended' ? (
              <button
                type="button"
                className="tape-menu-row tape-menu-row-btn"
                disabled={finishing}
                onClick={openManualSummary}
              >
                <span>{finishing ? '正在整理尾句…' : '手动会后总结'}</span>
                <span className="tape-menu-row-meta">REVIEW</span>
              </button>
            ) : (
              <button
                type="button"
                className="tape-menu-row tape-menu-row-btn"
                data-danger={active ? 'true' : undefined}
                disabled={!active}
                onClick={() => void finish()}
              >
                <span>结束会议</span>
                <span className="tape-menu-row-meta">END</span>
              </button>
            )}

            <hr className="tape-menu-rule-light" />

            {/* 6. 最底部（最靠近提词按钮）：开始 / 暂停 */}
            {active ? (
              <button
                type="button"
                className="tape-menu-row tape-menu-row-btn"
                onClick={() => {
                  const paused = status === 'recording';
                  nativeBridge.setPaused(paused);
                  useMeetingStore.getState().setSessionStatus(paused ? 'paused' : 'recording');
                }}
              >
                <span style={{ fontWeight: 650 }}>{status === 'recording' ? '暂停录制' : '继续录制'}</span>
                <span className="tape-menu-row-meta">{toggleShortcutText}</span>
              </button>
            ) : (
              <button
                type="button"
                className="tape-menu-row tape-menu-row-btn"
                disabled={
                  starting ||
                  finishing ||
                  suspended ||
                  (!preparesNext && !sources.some((source) => source.enabled))
                }
                onClick={preparesNext ? onPrepare : start}
              >
                <span style={{ fontWeight: 650 }}>
                  {starting
                    ? '正在连接音源…'
                    : viewingArchive
                      ? '继续录制此会议'
                      : status === 'ended'
                        ? '开始新会议'
                        : '开始录制'}
                </span>
                <span className="tape-menu-row-meta">{toggleShortcutText}</span>
              </button>
            )}

            {captureFailure && !active && (
              <p className="tape-meeting-error" role="status">
                {captureFailure}
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
