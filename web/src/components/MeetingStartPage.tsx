import { useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronRight,
  FolderOpen,
  Music,
  Play,
  SlidersHorizontal,
} from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { listMeetingSnapshots, openMeetingSnapshot } from '../services/meetingSnapshots';
import { useStartMeeting } from '../hooks/useStartMeeting';
import { isRunningInMacOSApp, nativeBridge } from '../services/nativeBridge';
import { openMeetingArchive } from '../services/openMeetingArchive';
import { useMeetingStore } from '../store/useMeetingStore';
import { useAudioInventory, useLiveAudioMonitor } from './AudioSetup';
import { HelpTip } from './HelpTip';
import { PreflightModels } from './ModelSettingsPanel';
import './meetingStartPage.css';

const FALLBACK_ICON_COLORS = ['#2563eb', '#059669', '#7c3aed', '#d97706'];

/** 简洁紧凑的左下角实时拾音条（进入页面自动响应真实麦克风/系统内录音量） */
function PickupEqualizer({ level, enabled }: { level: number; enabled: boolean }) {
  const weights = [0.45, 0.78, 1.0, 0.68, 0.92, 0.56, 0.38];
  const clamped = Math.max(0, Math.min(1, level));
  const active = enabled && clamped > 0.03;

  return (
    <div
      className="tape-pickup-bars"
      data-enabled={enabled ? 'true' : 'false'}
      data-active={active ? 'true' : 'false'}
      aria-label={enabled ? (active ? '正在拾音' : '实时监听中') : '已关闭'}
      title={enabled ? (active ? '正在拾音' : '实时监听中') : '已关闭'}
    >
      {weights.map((weight, idx) => {
        const pct = enabled
          ? Math.min(100, Math.max(16, Math.round((clamped * 0.9 + 0.14) * weight * 100)))
          : 14;
        return <span key={idx} style={{ height: `${pct}%` }} />;
      })}
    </div>
  );
}

export function MeetingStartPage({
  onOpenWorkspace,
  returning,
}: {
  onOpenWorkspace: () => void;
  returning: boolean;
}) {
  const {
    sources,
    selection,
    setAudioSelection,
    permissions,
    connected,
    hotwords,
    documents,
    openSettings,
    toggleSource,
    modelsOpen,
  } = useMeetingStore(
    useShallow((s) => ({
      sources: s.audioSources,
      selection: s.audioSelection,
      setAudioSelection: s.setAudioSelection,
      permissions: s.macPermissions,
      connected: s.backendConnected,
      hotwords: s.glossary.length,
      documents: s.docs.length,
      modelsOpen: s.setupDrawerOpen,
      openSettings: s.setSetupDrawerOpen,
      toggleSource: s.toggleAudioTrack,
    }))
  );

  const inventory = useAudioInventory();
  // 启动页自动实时拾音监听（设置弹窗打开时暂停交由设置页接管，避免预览冲突）
  const { levels, toneFound, previewError, playSystemMusic } = useLiveAudioMonitor(!modelsOpen);
  const [recent, setRecent] = useState<Awaited<ReturnType<typeof listMeetingSnapshots>>>([]);
  const [openPicker, setOpenPicker] = useState<'app' | 'mic' | null>(null);

  const archive = useRef<HTMLInputElement>(null);
  const native = isRunningInMacOSApp();
  const { start, starting, captureFailure } = useStartMeeting(false);

  useEffect(() => {
    if (!connected) return;
    let current = true;
    void listMeetingSnapshots()
      .then((items) => {
        if (current) setRecent(items.slice(0, 4));
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [connected]);

  useEffect(() => {
    if (!native) return;
    const recheck = () => nativeBridge.checkPermissions();
    window.addEventListener('focus', recheck);
    return () => window.removeEventListener('focus', recheck);
  }, [native]);

  useEffect(() => {
    if (!openPicker) return;
    const onDown = (e: PointerEvent) => {
      if (!(e.target instanceof Element) || !e.target.closest('.tape-audio-card-br')) {
        setOpenPicker(null);
      }
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [openPicker]);

  const appSource = sources.find((s) => s.track === 'app') ?? { track: 'app' as const, enabled: true };
  const micSource = sources.find((s) => s.track === 'mic') ?? { track: 'mic' as const, enabled: true };

  // Multi-select applications state
  const selectedAppIds: string[] =
    selection.applications && selection.applications.length > 0
      ? selection.applications
      : selection.application
        ? selection.application.split(',').filter(Boolean)
        : [];

  function setSelectedApps(nextIds: string[]) {
    if (nextIds.length === 0) {
      setAudioSelection({ applications: undefined, application: undefined }, false);
    } else {
      setAudioSelection({ applications: nextIds, application: nextIds.join(',') }, false);
    }
  }

  function toggleAppSelection(appId: string) {
    if (selectedAppIds.includes(appId)) {
      setSelectedApps(selectedAppIds.filter((id) => id !== appId));
    } else {
      setSelectedApps([...selectedAppIds, appId]);
    }
  }

  const allApps = inventory?.applications ?? [];
  const displayedApps =
    selectedAppIds.length === 0
      ? allApps.slice(0, 3)
      : selectedAppIds
          .map((id) => allApps.find((a) => a.id === id) ?? { id, name: id })
          .slice(0, 3);

  const selectedMicName =
    inventory?.input.find((d) => d.uid === selection.microphone)?.name ??
    (selection.microphone ? '已选麦克风' : '系统默认麦克风');

  const startUnavailable = !native
    ? '录制需要 Mashi 桌面应用。'
    : !connected
      ? '正在连接本地转录引擎…'
      : !sources.some((source) => source.enabled)
        ? '至少启用一个收音来源。'
        : '';

  return (
    <main className="tape-start" aria-labelledby="tape-start-title">
      <div className="tape-start-shell">
        <header className="tape-start-header">
          <div className="tape-start-brand">
            <img
              src="/mashi-icon.svg"
              alt="Mashi"
              className="tape-start-logo"
              width={28}
              height={28}
            />
            <div className="tape-start-brand-text">
              <h1 id="tape-start-title">Mashi</h1>
              <span className="tape-start-tagline">会议辅助 · 自动转录与白板绘制</span>
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 18 }}>
            <input
              type="file"
              hidden
              ref={archive}
              accept=".zip,.json"
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = '';
                if (file) void openMeetingArchive(file);
              }}
            />
            <button type="button" className="tape-start-link" onClick={() => archive.current?.click()}>
              <FolderOpen size={14} aria-hidden="true" />
              打开归档
            </button>
            <button
              type="button"
              className="tape-start-link"
              onClick={() => openSettings(true, 'permissions')}
            >
              <SlidersHorizontal size={14} aria-hidden="true" />
              设置
            </button>
          </div>
        </header>

        <div className="tape-start-columns">
          {/* 第一列：轻柔无阴影收音来源卡片 + 自动实时拾音条 */}
          <div className="tape-start-left-col" aria-label="收音来源">
            {/* 卡片 1：电脑内录收音 */}
            <div
              role="button"
              tabIndex={0}
              className="tape-audio-card"
              data-enabled={appSource.enabled ? 'true' : 'false'}
              onClick={() => {
                if (starting) return;
                toggleSource('app');
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  toggleSource('app');
                }
              }}
            >
              <div className="tape-audio-card-tl">
                <span className="tape-audio-card-title">电脑内录</span>
                {native && permissions.screenAudio !== 'granted' && (
                  <button
                    type="button"
                    className="tape-card-corner-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      nativeBridge.requestPermission('screenAudio');
                    }}
                  >
                    请求录屏权限
                  </button>
                )}
              </div>

              <div className="tape-audio-card-tr">
                <button
                  type="button"
                  className="tape-card-corner-btn"
                  disabled={!native || !appSource.enabled}
                  title="播放测试音乐并验证是否进入系统监听通道（不进入正式转录）"
                  onClick={(e) => {
                    e.stopPropagation();
                    playSystemMusic();
                  }}
                >
                  <Music size={12} />
                  <span>播音检测</span>
                </button>
              </div>

              <div className="tape-audio-card-bl">
                <PickupEqualizer level={levels.app} enabled={appSource.enabled} />
              </div>

              <div className="tape-audio-card-br" onClick={(e) => e.stopPropagation()}>
                <button
                  type="button"
                  className="tape-card-device-trigger"
                  onClick={() => setOpenPicker((cur) => (cur === 'app' ? null : 'app'))}
                  title="点击选择要收音的指定应用（支持多选）"
                >
                  {displayedApps.length > 0 && (
                    <span className="tape-app-icons-row">
                      {displayedApps.map((app, idx) =>
                        app.icon ? (
                          <img
                            key={app.id}
                            src={app.icon}
                            alt={app.name}
                            title={app.name}
                            className="tape-app-mini-icon"
                          />
                        ) : (
                          <span
                            key={app.id}
                            title={app.name}
                            className="tape-app-mini-fallback"
                            style={{ background: app.color || FALLBACK_ICON_COLORS[idx % FALLBACK_ICON_COLORS.length] }}
                          >
                            {app.name.slice(0, 1).toUpperCase()}
                          </span>
                        )
                      )}
                      {(selectedAppIds.length === 0 ? allApps.length > 3 : selectedAppIds.length > 3) && (
                        <span style={{ color: 'var(--ink-muted)', fontSize: 12 }}>…</span>
                      )}
                    </span>
                  )}
                  <span className="tape-card-device-emphasis">
                    {selectedAppIds.length === 0 ? '全部应用' : `${selectedAppIds.length} 个应用`}
                  </span>
                </button>

                {openPicker === 'app' && (
                  <div className="tape-card-picker fade-in" role="dialog" aria-label="选择内录应用">
                    <button
                      type="button"
                      className="tape-card-picker-item"
                      onClick={() => setSelectedApps([])}
                    >
                      <span style={{ fontWeight: selectedAppIds.length === 0 ? 600 : 450 }}>全部应用</span>
                      {selectedAppIds.length === 0 && <Check size={13} color="var(--accent-brick)" />}
                    </button>
                    {allApps.length === 0 ? (
                      <div style={{ padding: '8px 0', fontSize: 12, color: 'var(--ink-muted)' }}>
                        {native ? '未检测到正在运行的可选应用' : '桌面端运行时自动识别运行中的应用与图标'}
                      </div>
                    ) : (
                      allApps.map((app, idx) => {
                        const checked = selectedAppIds.includes(app.id);
                        return (
                          <label key={app.id} className="tape-card-picker-item" style={{ cursor: 'pointer' }}>
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                              {app.icon ? (
                                <img src={app.icon} alt="" className="tape-app-mini-icon" style={{ width: 16, height: 16 }} />
                              ) : (
                                <span
                                  className="tape-app-mini-fallback"
                                  style={{
                                    width: 16,
                                    height: 16,
                                    background: app.color || FALLBACK_ICON_COLORS[idx % FALLBACK_ICON_COLORS.length],
                                  }}
                                >
                                  {app.name.slice(0, 1).toUpperCase()}
                                </span>
                              )}
                              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                {app.name}
                              </span>
                            </span>
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleAppSelection(app.id)}
                            />
                          </label>
                        );
                      })
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* 卡片 2：麦克风收音（进入页面即自动实时监听，无需手动试音按钮） */}
            <div
              role="button"
              tabIndex={0}
              className="tape-audio-card"
              data-enabled={micSource.enabled ? 'true' : 'false'}
              onClick={() => {
                if (starting) return;
                toggleSource('mic');
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  toggleSource('mic');
                }
              }}
            >
              <div className="tape-audio-card-tl">
                <span className="tape-audio-card-title">麦克风</span>
                {native && permissions.mic !== 'granted' && (
                  <button
                    type="button"
                    className="tape-card-corner-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      nativeBridge.requestPermission('mic');
                    }}
                  >
                    请求麦克风权限
                  </button>
                )}
              </div>

              <div className="tape-audio-card-bl">
                <PickupEqualizer level={levels.mic} enabled={micSource.enabled} />
              </div>

              <div className="tape-audio-card-br" onClick={(e) => e.stopPropagation()}>
                <button
                  type="button"
                  className="tape-card-device-trigger"
                  onClick={() => setOpenPicker((cur) => (cur === 'mic' ? null : 'mic'))}
                  title="点击切换麦克风输入设备"
                >
                  <span className="tape-card-device-text">{selectedMicName}</span>
                </button>

                {openPicker === 'mic' && (
                  <div className="tape-card-picker fade-in" role="dialog" aria-label="选择麦克风设备">
                    <button
                      type="button"
                      className="tape-card-picker-item"
                      onClick={() => {
                        setAudioSelection({ microphone: undefined }, false);
                        setOpenPicker(null);
                      }}
                    >
                      <span>系统默认麦克风</span>
                      {!selection.microphone && <Check size={13} color="var(--accent-brick)" />}
                    </button>
                    {(inventory?.input ?? []).map((device) => (
                      <button
                        key={device.id}
                        type="button"
                        className="tape-card-picker-item"
                        onClick={() => {
                          setAudioSelection({ microphone: device.uid }, false);
                          setOpenPicker(null);
                        }}
                      >
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {device.name}
                        </span>
                        {selection.microphone === device.uid && <Check size={13} color="var(--accent-brick)" />}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {toneFound && (
              <div className="tape-audio-card-note" role="status" style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <CheckCircle2 size={13} />
                已确认测试音乐经过系统内录通道
              </div>
            )}
            {previewError && (
              <div className="tape-start-error" role="alert">
                {previewError}
              </div>
            )}
          </div>

          {/* 第二列：低存在感细线极简平铺（无卡片、无阴影） */}
          <div className="tape-start-right-col">
            <PreflightModels openAdvanced={() => openSettings(true, 'models')} settingsOpen={modelsOpen} />

            <section className="tape-start-section" aria-labelledby="tape-start-materials">
              <div className="tape-start-section-heading">
                <h2 id="tape-start-materials">会前资料</h2>
              </div>
              <button
                type="button"
                className="tape-start-row tape-start-row-btn"
                onClick={() => openSettings(true, 'assistance')}
              >
                <span>热词词库</span>
                <span className="tape-start-row-meta">
                  {hotwords} 项
                  <ChevronRight size={14} />
                </span>
              </button>
              <button
                type="button"
                className="tape-start-row tape-start-row-btn"
                onClick={() => openSettings(true, 'assistance')}
              >
                <span>参考文档</span>
                <span className="tape-start-row-meta">
                  {documents} 份
                  <ChevronRight size={14} />
                </span>
              </button>
            </section>

            {recent.length > 0 && (
              <section className="tape-start-section" aria-labelledby="tape-start-recent">
                <div className="tape-start-section-heading">
                  <h2 id="tape-start-recent">最近会议</h2>
                  <button
                    type="button"
                    className="tape-start-link"
                    onClick={() => openSettings(true, 'data')}
                  >
                    全部记录
                  </button>
                </div>
                {recent.map((item) => (
                  <button
                    key={item.meetingId}
                    type="button"
                    className="tape-start-row tape-start-row-btn"
                    onClick={() =>
                      void openMeetingSnapshot(item.meetingId).catch(() =>
                        useMeetingStore.getState().setToastMessage('未能恢复会议')
                      )
                    }
                  >
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {item.meetingTitle}
                    </span>
                    <span className="tape-start-row-meta">
                      {item.sessionStatus !== 'ended' ? '异常退出 · 恢复' : <ChevronRight size={14} />}
                    </span>
                  </button>
                ))}
              </section>
            )}

            <footer className="tape-start-footer">
              <div className="tape-start-footer-row">
                <button
                  type="button"
                  className="tape-start-primary"
                  disabled={Boolean(startUnavailable) || starting}
                  onClick={() => {
                    nativeBridge.stopAudioPreview();
                    start();
                  }}
                >
                  <Play size={14} aria-hidden="true" />
                  {starting ? '正在连接音源…' : '开始录制'}
                </button>
                {startUnavailable && (
                  <HelpTip label="开始录制条件" warning>
                    {startUnavailable}
                  </HelpTip>
                )}
                <button
                  type="button"
                  className="tape-start-link"
                  onClick={onOpenWorkspace}
                  disabled={starting}
                >
                  {returning ? '返回上场会议' : '直接进入工作区'}
                  <ArrowRight size={14} aria-hidden="true" />
                </button>
              </div>
              {captureFailure && (
                <p className="tape-start-error" role="alert">
                  {captureFailure}
                </p>
              )}
            </footer>
          </div>
        </div>
      </div>
    </main>
  );
}
