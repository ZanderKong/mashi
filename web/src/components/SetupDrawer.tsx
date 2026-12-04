import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Archive,
  Check,
  ChevronDown,
  ChevronRight,
  FolderOpen,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { listArchivesViaBackend, openArchivePathViaBackend, type ArchiveListItem } from '../services/backendClient';
import { listMeetingSnapshots, openMeetingSnapshot } from '../services/meetingSnapshots';
import { isRunningInMacOSApp, nativeBridge } from '../services/nativeBridge';
import { openMeetingArchive } from '../services/openMeetingArchive';
import { useMeetingStore } from '../store/useMeetingStore';
import type { BoardStickerDef, BoardStickerDisplay, BoardStickerIconKey, SetupTab } from '../types/meeting';
import { BASE_APPEARANCE } from '../utils/appearance';
import {
  getStickerIcon,
  resolveBoardStickers,
  STICKER_COLOR_SWATCHES,
  STICKER_ICON_KEYS,
  STICKER_ICON_MAP,
} from '../utils/boardStickers';
import { FONT_SIZE_LIMITS } from '../utils/fontScales';
import {
  captureShortcutEvent,
  DEFAULT_SHORTCUTS,
  formatShortcutDisplay,
  getShortcut,
  type ShortcutAction,
} from '../utils/shortcuts';
import { useAudioInventory, useLiveAudioMonitor } from './AudioSetup';
import { FontSizeControl } from './FontSizeControl';
import { HelpTip } from './HelpTip';
import { MeetingMaterials } from './MeetingMaterials';
import { ModelSettingsPanel } from './ModelSettingsPanel';
import { NativeDialog } from './NativeDialog';
import './settings.css';

const TABS: Record<SetupTab, { title: string }> = {
  permissions: { title: '权限与隐私' },
  appearance: { title: '外观与语言' },
  assistance: { title: '会议辅助' },
  models: { title: '模型与策略' },
  data: { title: '数据管理' },
};

const FONT_TARGETS = [
  { key: 'settingsTextSize', label: '设置界面', limits: [13, 20] as const },
  { key: 'transcriptTextSize', label: '转录文稿', limits: FONT_SIZE_LIMITS.transcript },
  { key: 'boardTextSize', label: '白板', limits: FONT_SIZE_LIMITS.board },
  { key: 'promptTextSize', label: '提词界面', limits: FONT_SIZE_LIMITS.transcript },
  { key: 'uiTextSize', label: '软件界面', limits: FONT_SIZE_LIMITS.ui },
] as const;

const ACCENT_SWATCHES = ['#2563eb', '#059669', '#7c3aed', '#e11d48', '#d97706', '#0f172a'] as const;

const SHORTCUT_ITEMS: { action: ShortcutAction; label: string }[] = [
  { action: 'prompt', label: '提词浮窗' },
  { action: 'toggleRecord', label: '开始 / 暂停录制' },
  { action: 'search', label: '全局搜索' },
];

export function SetupDrawer() {
  const { open, tab, setOpen, settingsTextSize } = useMeetingStore(
    useShallow((s) => ({
      open: s.setupDrawerOpen,
      tab: s.setupDrawerTab,
      setOpen: s.setSetupDrawerOpen,
      settingsTextSize: s.privacy.settingsTextSize ?? 16,
    }))
  );

  const scroll = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (scroll.current) scroll.current.scrollTop = 0;
  }, [tab]);

  useEffect(() => {
    document.documentElement.style.setProperty('--settings-font-size', `${settingsTextSize}px`);
  }, [settingsTextSize]);

  if (!open) return null;
  const close = () => setOpen(false);

  return (
    <NativeDialog aria-label="Tape 设置" className="tape-settings-dialog" onDismiss={close}>
      <aside className="tape-settings-sidebar">
        <div className="tape-settings-identity">设置</div>
        <nav aria-label="设置分类">
          <ul className="tape-settings-nav-list">
            {(Object.keys(TABS) as SetupTab[]).map((id) => (
              <li key={id}>
                <button
                  type="button"
                  className="tape-settings-nav-item"
                  aria-current={tab === id ? 'page' : undefined}
                  onClick={() => setOpen(true, id)}
                >
                  <span>{TABS[id].title}</span>
                </button>
              </li>
            ))}
          </ul>
        </nav>
      </aside>

      <div className="tape-settings-content">
        <header className="tape-settings-toolbar">
          <button
            type="button"
            autoFocus
            className="tape-icon-button"
            aria-label="关闭设置"
            onClick={close}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </header>
        <div
          className="tape-settings-scroll"
          ref={scroll}
          role="region"
          aria-label={TABS[tab].title}
          tabIndex={0}
        >
          {tab === 'permissions' && <PermissionSettings />}
          {tab === 'appearance' && <AppearanceSettings />}
          {tab === 'assistance' && <AssistanceSettings />}
          {tab === 'models' && <ModelSettingsPanel />}
          {tab === 'data' && <ArchiveSettings onOpen={close} />}
        </div>
      </div>
    </NativeDialog>
  );
}

function SettingsRow({ label, help, children }: { label: string; help?: string; children: ReactNode }) {
  return (
    <div className="tape-settings-row">
      <div className="tape-settings-row-label">
        <span>{label}</span>
        {help && <HelpTip label={`${label}说明`}>{help}</HelpTip>}
      </div>
      <div className="tape-settings-row-control">{children}</div>
    </div>
  );
}

function Switch({
  label,
  checked,
  onChange,
  disabled,
}: {
  label: string;
  checked: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-label={label}
      aria-checked={checked}
      disabled={disabled}
      className="tape-swiss-switch"
      onClick={() => onChange(!checked)}
    >
      <span />
    </button>
  );
}

function Choice<T extends string | number>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly (readonly [T, string])[];
  onChange: (value: T) => void;
}) {
  return (
    <div className="tape-settings-choice" role="group" aria-label={label}>
      {options.map(([option, name]) => (
        <button
          type="button"
          key={option}
          aria-pressed={value === option}
          onClick={() => onChange(option)}
        >
          {name}
        </button>
      ))}
    </div>
  );
}

/* 统一瑞士锐角预设数字选择器（替代原生数字上下箭头） */
function PresetSetting({
  label,
  value,
  options,
  update,
}: {
  label: string;
  value: number;
  options: readonly (readonly [number, string])[];
  update: (value: number) => void;
}) {
  return (
    <SettingsRow label={label}>
      <div className="tape-swiss-presets" role="group" aria-label={label}>
        {options.map(([optVal, optLabel]) => (
          <button
            key={optVal}
            type="button"
            aria-pressed={value === optVal}
            onClick={() => update(optVal)}
          >
            {optLabel}
          </button>
        ))}
      </div>
    </SettingsRow>
  );
}

/* 统一瑞士锐角步进调节器（支持点击减加与中间数字直接输入，无原生数字箭头） */
function StepperSetting({
  label,
  unit = '',
  value,
  min,
  max,
  step = 1,
  decimals = 0,
  update,
}: {
  label: string;
  unit?: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  decimals?: number;
  update: (value: number) => void;
}) {
  const formatVal = (n: number) => (decimals > 0 ? n.toFixed(decimals) : String(Math.round(n)));
  const [draft, setDraft] = useState(() => formatVal(value));

  useEffect(() => {
    setDraft(formatVal(value));
  }, [value, decimals]);

  const apply = (next: number) => {
    if (!Number.isFinite(next)) {
      setDraft(formatVal(value));
      return;
    }
    const clamped = Math.min(max, Math.max(min, Number(next.toFixed(decimals))));
    update(clamped);
    setDraft(formatVal(clamped));
  };

  return (
    <SettingsRow label={label}>
      <div className="tape-swiss-stepper" role="group" aria-label={label}>
        <button type="button" aria-label={`减小${label}`} disabled={value <= min} onClick={() => apply(value - step)}>
          −
        </button>
        <label className="tape-swiss-stepper-val tabular-nums">
          <input
            type="text"
            inputMode={decimals > 0 ? 'decimal' : 'numeric'}
            className="tape-swiss-stepper-input"
            aria-label={`${label}数值`}
            value={draft}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => apply(parseFloat(draft))}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                apply(parseFloat(draft));
                e.currentTarget.blur();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                setDraft(formatVal(value));
                e.currentTarget.blur();
              }
            }}
          />
          {unit && <span className="tape-swiss-stepper-unit">{unit}</span>}
        </label>
        <button type="button" aria-label={`增大${label}`} disabled={value >= max} onClick={() => apply(value + step)}>
          +
        </button>
      </div>
    </SettingsRow>
  );
}

function ShortcutRecorderRow({
  action,
  label,
}: {
  action: ShortcutAction;
  label: string;
}) {
  const shortcuts = useMeetingStore((s) => s.privacy.shortcuts);
  const update = useMeetingStore((s) => s.updatePrivacy);
  const [recording, setRecording] = useState(false);

  const current = getShortcut(shortcuts, action);
  const isCustom = Boolean(shortcuts?.[action]);

  useEffect(() => {
    if (!recording) return;
    document.body.dataset.recordingShortcut = 'true';
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') {
        setRecording(false);
        return;
      }
      const captured = captureShortcutEvent(e);
      if (!captured) return;
      update({ shortcuts: { ...shortcuts, [action]: captured } });
      setRecording(false);
    };
    const onClickOutside = () => setRecording(false);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('mousedown', onClickOutside);
    return () => {
      delete document.body.dataset.recordingShortcut;
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('mousedown', onClickOutside);
    };
  }, [recording, action, shortcuts, update]);

  return (
    <SettingsRow label={label}>
      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
        {isCustom && !recording && (
          <button
            type="button"
            className="tape-quiet-button"
            onClick={() => {
              const next = { ...shortcuts };
              delete next[action];
              update({ shortcuts: next });
            }}
          >
            恢复默认 ({formatShortcutDisplay(DEFAULT_SHORTCUTS[action])})
          </button>
        )}
        <button
          type="button"
          className="tape-shortcut-btn"
          data-recording={recording ? 'true' : undefined}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={() => setRecording((v) => !v)}
          title="点击后按下新组合键（需包含 ⌘ / ⌥ / ⌃）"
        >
          {recording ? '请按下快捷键…' : formatShortcutDisplay(current)}
        </button>
      </div>
    </SettingsRow>
  );
}

function LivePickupBars({ level, enabled }: { level: number; enabled: boolean }) {
  const weights = [0.48, 0.82, 1, 0.72, 0.88, 0.52];
  const clamped = Math.max(0, Math.min(1, level));
  const active = enabled && clamped > 0.03;
  return (
    <span
      className="tape-settings-live-bars"
      data-enabled={enabled ? 'true' : 'false'}
      data-active={active ? 'true' : 'false'}
      aria-label={enabled ? (active ? '已授权 · 正在拾音' : '已授权 · 实时监听中') : '已授权 · 已关闭'}
      title={enabled ? (active ? '已授权 · 正在拾音' : '已授权 · 实时监听中') : '已授权 · 已关闭'}
    >
      {weights.map((weight, idx) => {
        const pct = enabled ? Math.min(100, Math.max(18, Math.round((clamped * 0.88 + 0.16) * weight * 100))) : 16;
        return <span key={idx} style={{ height: `${pct}%` }} />;
      })}
    </span>
  );
}

function PermissionSettings() {
  const { permissions, status, privacy, update, setAudioSelection } = useMeetingStore(
    useShallow((s) => ({
      permissions: s.macPermissions,
      status: s.sessionStatus,
      privacy: s.privacy,
      update: s.updatePrivacy,
      setAudioSelection: s.setAudioSelection,
    }))
  );
  const inventory = useAudioInventory();
  const { levels } = useLiveAudioMonitor(true);
  const native = isRunningInMacOSApp();
  const defaults = privacy.defaultAudioSelection ?? {};
  const [openPicker, setOpenPicker] = useState<'app' | 'mic' | null>(null);

  useEffect(() => {
    if (native) nativeBridge.checkPermissions();
  }, [native]);

  useEffect(() => {
    if (!openPicker) return;
    const onDown = (event: PointerEvent) => {
      if (!(event.target instanceof Element) || !event.target.closest('.tape-settings-picker-wrap')) {
        setOpenPicker(null);
      }
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [openPicker]);

  const tracks = [
    { track: 'app' as const, kind: 'screenAudio' as const, name: '系统音频' },
    { track: 'mic' as const, kind: 'mic' as const, name: '麦克风' },
  ];

  const selectedAppLabel = defaults.application
    ? inventory?.applications.find((a) => a.id === defaults.application)?.name ?? '指定应用'
    : '全部应用';
  const selectedMicLabel = defaults.microphone
    ? inventory?.input.find((d) => d.uid === defaults.microphone)?.name ?? '已选麦克风'
    : '系统默认输入';

  return (
    <div className="tape-settings-sections">
      {/* 系统音频一行、麦克风一行：右侧依次为 拾音器（未授权时显示授权按钮） / 收音位置选择器 / 开关 */}
      <section>
        <div className="tape-section-heading">
          <h3>默认收音与权限</h3>
          <HelpTip label="默认收音方式说明">
            已授权后自动实时监测拾音，未授权时仅显示授权按钮。默认收音配置与当前会议分开保存。
          </HelpTip>
        </div>
        <div className="tape-settings-group">
          {tracks.map(({ track, kind, name }) => {
            const grant = permissions[kind];
            const authorized = !native || grant === 'granted';
            const checked = privacy.defaultTracks?.[track] ?? true;

            return (
              <div key={track} className="tape-settings-row">
                <span className="tape-settings-audio-name">{name}</span>
                <div className="tape-settings-row-control">
                  {authorized ? (
                    <LivePickupBars level={levels[track]} enabled={checked} />
                  ) : (
                    <button
                      type="button"
                      className="tape-control-button"
                      onClick={() => nativeBridge.requestPermission(kind)}
                    >
                      请求权限
                    </button>
                  )}

                  {authorized && (
                    <div className="tape-settings-picker-wrap">
                      <button
                        type="button"
                        className="tape-settings-picker-trigger"
                        aria-label={track === 'app' ? '默认系统音频来源' : '默认麦克风设备'}
                        aria-expanded={openPicker === track}
                        onClick={() => setOpenPicker((cur) => (cur === track ? null : track))}
                      >
                        <span className="tape-settings-picker-label">
                          {track === 'app' ? selectedAppLabel : selectedMicLabel}
                        </span>
                        <ChevronDown size={13} aria-hidden="true" />
                      </button>

                      {openPicker === track && (
                        <div className="tape-settings-picker-menu fade-in" role="listbox">
                          {track === 'app' ? (
                            <>
                              <button
                                type="button"
                                role="option"
                                aria-selected={!defaults.application}
                                className="tape-settings-picker-option"
                                onClick={() => {
                                  setAudioSelection({ application: undefined, applications: undefined }, true);
                                  setOpenPicker(null);
                                }}
                              >
                                <span>全部应用</span>
                                {!defaults.application && <Check size={14} color="var(--accent-brick)" />}
                              </button>
                              {(inventory?.applications ?? []).map((app) => {
                                const active = defaults.application === app.id;
                                return (
                                  <button
                                    key={app.id}
                                    type="button"
                                    role="option"
                                    aria-selected={active}
                                    className="tape-settings-picker-option"
                                    onClick={() => {
                                      setAudioSelection({ application: app.id, applications: [app.id] }, true);
                                      setOpenPicker(null);
                                    }}
                                  >
                                    <span className="tape-settings-picker-option-main">
                                      {app.icon && <img src={app.icon} alt="" className="tape-settings-picker-icon" />}
                                      <span>{app.name}</span>
                                    </span>
                                    {active && <Check size={14} color="var(--accent-brick)" />}
                                  </button>
                                );
                              })}
                            </>
                          ) : (
                            <>
                              <button
                                type="button"
                                role="option"
                                aria-selected={!defaults.microphone}
                                className="tape-settings-picker-option"
                                onClick={() => {
                                  setAudioSelection({ microphone: undefined }, true);
                                  setOpenPicker(null);
                                }}
                              >
                                <span>系统默认输入</span>
                                {!defaults.microphone && <Check size={14} color="var(--accent-brick)" />}
                              </button>
                              {(inventory?.input ?? []).map((device) => {
                                const active = defaults.microphone === device.uid;
                                return (
                                  <button
                                    key={device.id}
                                    type="button"
                                    role="option"
                                    aria-selected={active}
                                    className="tape-settings-picker-option"
                                    onClick={() => {
                                      setAudioSelection({ microphone: device.uid }, true);
                                      setOpenPicker(null);
                                    }}
                                  >
                                    <span className="tape-settings-picker-option-main">
                                      <span>{device.name}</span>
                                    </span>
                                    {active && <Check size={14} color="var(--accent-brick)" />}
                                  </button>
                                );
                              })}
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  <Switch
                    label={`默认启用${name}`}
                    checked={checked}
                    onChange={(next) => {
                      update({ defaultTracks: { app: true, mic: true, ...privacy.defaultTracks, [track]: next } });
                      if (status !== 'recording' && status !== 'paused') {
                        useMeetingStore.getState().setAudioTrackEnabled(track, next);
                      }
                    }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      </section>

      <section>
        <div className="tape-section-heading">
          <h3>隐私设置</h3>
        </div>
        <div className="tape-settings-group">
          <SettingsRow label="共享屏幕时默认隐藏软件窗口">
            <Switch
              label="共享屏幕时默认隐藏软件窗口"
              checked={privacy.hideFromScreenShare}
              onChange={(checked) => {
                update({ hideFromScreenShare: checked });
                if (native) nativeBridge.setHideFromScreenShare(checked);
              }}
            />
          </SettingsRow>
          <SettingsRow label="纯本地离线模式" help="开启后不发送任何云端模型请求，仅保留本地转录与白板。">
            <Switch
              label="纯本地离线模式"
              checked={privacy.offlineMode}
              onChange={(checked) => update({ offlineMode: checked, cloudProcessingEnabled: !checked })}
            />
          </SettingsRow>
        </div>
      </section>

      <section>
        <div className="tape-section-heading">
          <h3>快捷键（点击修改）</h3>
        </div>
        <div className="tape-settings-group">
          {SHORTCUT_ITEMS.map(({ action, label }) => (
            <ShortcutRecorderRow key={action} action={action} label={label} />
          ))}
        </div>
      </section>
    </div>
  );
}

function AppearanceSettings() {
  const privacy = useMeetingStore((s) => s.privacy);
  const update = useMeetingStore((s) => s.updatePrivacy);
  const [expandFonts, setExpandFonts] = useState(false);
  const base = BASE_APPEARANCE[privacy.appearance];
  const currentAccent = privacy.accentColor ?? base.accent;

  return (
    <div className="tape-settings-sections">
      <section>
        <div className="tape-section-heading">
          <h3>主题与强调色</h3>
        </div>
        <div className="tape-settings-group">
          <SettingsRow label="外观模式">
            <Choice
              label="外观模式"
              value={privacy.appearance}
              options={[
                ['light', '明亮'],
                ['dark', '黑暗'],
              ]}
              onChange={(appearance) => update({ appearance })}
            />
          </SettingsRow>
          <SettingsRow label="强调色">
            <div className="tape-color-swatches">
              {ACCENT_SWATCHES.map((hex) => (
                <button
                  key={hex}
                  type="button"
                  className="tape-swatch-btn"
                  data-active={currentAccent.toLowerCase() === hex}
                  style={{ background: hex }}
                  aria-label={`强调色 ${hex}`}
                  onClick={() => update({ accentColor: hex })}
                />
              ))}
              <input
                type="color"
                className="tape-color-picker"
                aria-label="自定义强调色"
                value={currentAccent}
                onChange={(event) => update({ accentColor: event.target.value })}
              />
              {(privacy.accentColor || privacy.backgroundColor) && (
                <button
                  type="button"
                  className="tape-quiet-button"
                  onClick={() => update({ accentColor: undefined, backgroundColor: undefined })}
                >
                  恢复默认
                </button>
              )}
            </div>
          </SettingsRow>
        </div>
      </section>

      <section>
        <div className="tape-section-heading">
          <h3>字体与排版</h3>
          <HelpTip label="全局字号说明">调整外层「全局字号」会统一覆盖所有单独字号设置；展开下方列表可单独微调各区域。</HelpTip>
        </div>
        <div className="tape-settings-group">
          <FontSizeControl
            label="全局字号"
            limits={[12, 20]}
            size={privacy.settingsTextSize ?? 16}
            onChange={(size) =>
              update({
                settingsTextSize: size,
                uiTextSize: size,
                transcriptTextSize: size,
                boardTextSize: size,
                promptTextSize: size,
              })
            }
          />
          <div>
            <button
              type="button"
              className="tape-settings-collapse-trigger"
              aria-expanded={expandFonts}
              onClick={() => setExpandFonts((v) => !v)}
            >
              <span>单独调整各区域字号、间距与节点样式</span>
              {expandFonts ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            </button>
            {expandFonts && (
              <div className="tape-settings-collapse-body">
                {FONT_TARGETS.map(({ key, label, limits }) => (
                  <FontSizeControl
                    key={key}
                    label={label}
                    limits={limits}
                    size={privacy[key] ?? (key === 'settingsTextSize' ? 16 : 15)}
                    onChange={(size) => update({ [key]: size })}
                  />
                ))}
                <StepperSetting
                  label="转录文稿行间距"
                  value={privacy.transcriptLineHeight ?? 1.7}
                  min={1.2}
                  max={2.4}
                  step={0.1}
                  decimals={1}
                  update={(transcriptLineHeight) => update({ transcriptLineHeight })}
                />
                <StepperSetting
                  label="转录段落间距"
                  unit="px"
                  value={privacy.transcriptParagraphGap ?? 22}
                  min={8}
                  max={44}
                  step={2}
                  update={(transcriptParagraphGap) => update({ transcriptParagraphGap })}
                />
                <StepperSetting
                  label="白板节点圆角"
                  unit="px"
                  value={privacy.boardRadius ?? 10}
                  min={0}
                  max={24}
                  step={2}
                  update={(boardRadius) => update({ boardRadius })}
                />
                <StepperSetting
                  label="白板节点线框粗细"
                  unit="px"
                  value={privacy.boardStroke ?? 1}
                  min={1}
                  max={4}
                  step={1}
                  update={(boardStroke) => update({ boardStroke })}
                />
              </div>
            )}
          </div>
        </div>
      </section>

      <section>
        <div className="tape-section-heading">
          <h3>白板</h3>
          <HelpTip label="白板外观与贴纸说明">
            可自定义议题树之间的横向留白、是否在节点下方展示发言人，以及贴纸的增删改与显示样式。
          </HelpTip>
        </div>
        <div className="tape-settings-group">
          <StepperSetting
            label="不同议题树间距"
            unit="px"
            value={privacy.boardTreeGap ?? 112}
            min={48}
            max={224}
            step={16}
            update={(boardTreeGap) => update({ boardTreeGap })}
          />
          <SettingsRow label="节点显示发言人">
            <Switch
              label="节点显示发言人"
              checked={privacy.boardShowSpeaker !== false}
              onChange={(boardShowSpeaker) => update({ boardShowSpeaker })}
            />
          </SettingsRow>
          <SettingsRow label="白板贴纸显示">
            {(() => {
              const cur = privacy.boardStickerDisplay ?? 'both';
              const showIcon = cur === 'both' || cur === 'icon';
              const showText = cur === 'both' || cur === 'text';
              const togglePart = (part: 'icon' | 'text') => {
                const nextIcon = part === 'icon' ? !showIcon : showIcon;
                const nextText = part === 'text' ? !showText : showText;
                if (!nextIcon && !nextText) return;
                const next: BoardStickerDisplay =
                  nextIcon && nextText ? 'both' : nextIcon ? 'icon' : 'text';
                update({ boardStickerDisplay: next });
              };
              return (
                <div className="tape-sticker-display-checks" role="group" aria-label="白板贴纸显示">
                  <button
                    type="button"
                    className="tape-sticker-check-pill"
                    aria-pressed={showIcon}
                    onClick={() => togglePart('icon')}
                  >
                    {showIcon && <Check size={13} strokeWidth={2.4} aria-hidden="true" />}
                    <span>图标</span>
                  </button>
                  <button
                    type="button"
                    className="tape-sticker-check-pill"
                    aria-pressed={showText}
                    onClick={() => togglePart('text')}
                  >
                    {showText && <Check size={13} strokeWidth={2.4} aria-hidden="true" />}
                    <span>名称</span>
                  </button>
                </div>
              );
            })()}
          </SettingsRow>
          <BoardStickerManager
            stickers={resolveBoardStickers(privacy.boardStickers)}
            onChange={(boardStickers) => update({ boardStickers })}
          />
        </div>
      </section>

      <section>
        <div className="tape-section-heading">
          <h3>优先展示语言</h3>
        </div>
        <div className="tape-settings-group">
          <SettingsRow label="翻译目标语言">
            <Choice
              label="翻译目标语言"
              value={privacy.targetLanguage}
              options={[
                ['zh', '中文'],
                ['en', 'English'],
              ]}
              onChange={(value) => update({ targetLanguage: value })}
            />
          </SettingsRow>
          <SettingsRow label="文稿上层优先展示">
            <Choice
              label="文稿上层优先展示"
              value={privacy.displayOrder}
              options={[
                ['original_first', '原文优先'],
                ['translation_first', '译文优先'],
              ]}
              onChange={(value) => update({ displayOrder: value })}
            />
          </SettingsRow>
          <SettingsRow label="同时展示原文和译文">
            <Switch
              label="同时展示原文和译文"
              checked={privacy.showBothLanguages !== false}
              onChange={(showBothLanguages) => update({ showBothLanguages })}
            />
          </SettingsRow>
        </div>
      </section>
    </div>
  );
}

function BoardStickerManager({
  stickers,
  onChange,
}: {
  stickers: BoardStickerDef[];
  onChange: (next: BoardStickerDef[]) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [editingIconFor, setEditingIconFor] = useState<string | null>(null);

  useEffect(() => {
    if (!editingIconFor) return;
    const onDown = (e: PointerEvent) => {
      if (!(e.target instanceof Element) || !e.target.closest('.tape-sticker-icon-wrap')) {
        setEditingIconFor(null);
      }
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [editingIconFor]);

  const updateOne = (id: string, patch: Partial<BoardStickerDef>) => {
    onChange(stickers.map((item) => (item.id === id ? { ...item, ...patch } : item)));
  };

  const removeOne = (id: string) => {
    if (stickers.length <= 1) return;
    onChange(stickers.filter((item) => item.id !== id));
    if (editingIconFor === id) setEditingIconFor(null);
  };

  const addSticker = () => {
    const usedIcons = new Set(stickers.map((s) => s.icon));
    const nextIcon: BoardStickerIconKey = STICKER_ICON_KEYS.find((k) => !usedIcons.has(k)) ?? 'tag';
    const nextColor = STICKER_COLOR_SWATCHES[stickers.length % STICKER_COLOR_SWATCHES.length];
    const id = `sticker_${Date.now().toString(36)}`;
    onChange([...stickers, { id, label: `标签 ${stickers.length + 1}`, icon: nextIcon, color: nextColor }]);
    setExpanded(true);
  };

  return (
    <div className="tape-sticker-manager">
      <div className="tape-sticker-manager-head">
        <button
          type="button"
          className="tape-sticker-collapse-btn"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          <span>贴纸管理</span>
          <span className="tape-settings-collapse-meta">
            <span>{stickers.length}</span>
            {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </span>
        </button>
        <span className="tape-tip-host tape-sticker-add-host">
          <button type="button" className="tape-sticker-add-btn" onClick={addSticker}>
            <Plus size={13} aria-hidden="true" />
            <span>新增贴纸</span>
          </button>
          <span className="tape-tip-bubble" role="tooltip">
            {stickers.length >= 6 ? `建议 3–5 个（当前 ${stickers.length} 个）` : '建议控制在 3–5 个'}
          </span>
        </span>
      </div>

      {expanded && (
        <div className="tape-sticker-list">
          {stickers.map((item) => {
            const Icon = getStickerIcon(item.icon);
            return (
              <div key={item.id} className="tape-sticker-row">
                <div className="tape-sticker-icon-wrap">
                  <button
                    type="button"
                    className="tape-sticker-icon-btn"
                    style={{ backgroundColor: item.color }}
                    title="更换图标与颜色"
                    aria-label={`更换 ${item.label || '贴纸'} 的图标与颜色`}
                    onClick={() => setEditingIconFor((cur) => (cur === item.id ? null : item.id))}
                  >
                    <Icon size={12} strokeWidth={2.3} color="#ffffff" />
                  </button>
                  {editingIconFor === item.id && (
                    <div className="tape-sticker-popover fade-in" role="dialog" aria-label="选择贴纸图标与颜色">
                      <div className="tape-sticker-popover-icons">
                        {STICKER_ICON_KEYS.map((key) => {
                          const OptIcon = STICKER_ICON_MAP[key].icon;
                          return (
                            <button
                              key={key}
                              type="button"
                              className="tape-sticker-popover-icon"
                              data-active={item.icon === key}
                              title={STICKER_ICON_MAP[key].label}
                              onClick={() => updateOne(item.id, { icon: key })}
                            >
                              <OptIcon size={14} strokeWidth={2.1} />
                            </button>
                          );
                        })}
                      </div>
                      <div className="tape-sticker-popover-colors">
                        {STICKER_COLOR_SWATCHES.map((hex) => (
                          <button
                            key={hex}
                            type="button"
                            className="tape-sticker-color-dot"
                            data-active={item.color.toLowerCase() === hex.toLowerCase()}
                            style={{ backgroundColor: hex }}
                            aria-label={`选择颜色 ${hex}`}
                            onClick={() => updateOne(item.id, { color: hex })}
                          />
                        ))}
                      </div>
                    </div>
                  )}
                </div>

                <input
                  type="text"
                  className="tape-sticker-name-input"
                  value={item.label}
                  maxLength={10}
                  placeholder="输入贴纸名称…"
                  aria-label="贴纸名称"
                  onChange={(e) => updateOne(item.id, { label: e.target.value })}
                  onBlur={(e) => {
                    const trimmed = e.target.value.trim();
                    if (!trimmed) updateOne(item.id, { label: '贴纸' });
                    else if (trimmed !== item.label) updateOne(item.id, { label: trimmed });
                  }}
                />

                <button
                  type="button"
                  className="tape-sticker-del-btn"
                  disabled={stickers.length <= 1}
                  title={stickers.length <= 1 ? '至少保留 1 个贴纸' : `删除贴纸 ${item.label || '贴纸'}`}
                  aria-label={`删除贴纸 ${item.label || '贴纸'}`}
                  onClick={() => removeOne(item.id)}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function AssistanceSettings() {
  const privacy = useMeetingStore((s) => s.privacy);
  const update = useMeetingStore((s) => s.updatePrivacy);
  return (
    <div className="tape-settings-sections">
      <section>
        <div className="tape-section-heading">
          <h3>纠错批处理频率</h3>
          <HelpTip label="纠错批处理频率说明">
            用于将你在文稿或白板中提交的局部纠错批注打包交给 AI，结合上下文统一修正错别字、术语与关联白板内容。采用「或（OR）」触发机制：满足「距离上次处理已达最长等待时间」或「累计待处理纠错达到设定数量」中任意一个条件，即自动触发一次批处理。
          </HelpTip>
        </div>
        <div className="tape-settings-group">
          <PresetSetting
            label="最长等待时间"
            value={privacy.commentReviewIntervalSeconds}
            options={[
              [60, '1min'],
              [240, '4min'],
              [420, '7min'],
              [600, '10min'],
            ]}
            update={(commentReviewIntervalSeconds) => update({ commentReviewIntervalSeconds })}
          />
          <PresetSetting
            label="累计纠错数量"
            value={privacy.correctionBatchSize ?? 6}
            options={[
              [3, '3 条'],
              [6, '6 条'],
              [10, '10 条'],
              [15, '15 条'],
            ]}
            update={(correctionBatchSize) => update({ correctionBatchSize })}
          />
        </div>
      </section>

      <section>
        <div className="tape-section-heading">
          <h3>白板整体检查频率</h3>
          <HelpTip label="白板整体检查频率说明">
            用于让 AI 结合完整会议转录上下文，对整块白板做一次全局整理与复核（归并重复观点、补齐层级细节，并保留你手动改过的节点）。采用「或（OR）」触发机制：满足「距离上次整体检查已达设定间隔」或「白板累计变化节点数达到设定数量」中任意一个条件，即自动触发一次整体检查。
          </HelpTip>
        </div>
        <div className="tape-settings-group">
          <PresetSetting
            label="检查间隔"
            value={privacy.boardReviewSeconds ?? 240}
            options={[
              [60, '1min'],
              [240, '4min'],
              [420, '7min'],
              [600, '10min'],
            ]}
            update={(boardReviewSeconds) => update({ boardReviewSeconds })}
          />
          <PresetSetting
            label="变化节点数"
            value={privacy.boardReviewNodes ?? 12}
            options={[
              [6, '6 个'],
              [12, '12 个'],
              [20, '20 个'],
              [30, '30 个'],
            ]}
            update={(boardReviewNodes) => update({ boardReviewNodes })}
          />
        </div>
      </section>

      <MeetingMaterials />
    </div>
  );
}

function ArchiveSettings({ onOpen }: { onOpen: () => void }) {
  const { dir, format, online } = useMeetingStore(
    useShallow((s) => ({
      dir: s.privacy.archiveDir,
      format: s.privacy.archiveFormat,
      online: s.backendConnected,
    }))
  );
  const autosave = useMeetingStore((state) => state.privacy.autosaveSeconds ?? 15);
  const [state, setState] = useState<{ archives: ArchiveListItem[]; error?: string }>();
  const [snapshots, setSnapshots] = useState<Awaited<ReturnType<typeof listMeetingSnapshots>>>([]);
  const [openError, setOpenError] = useState('');
  const picker = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!online) return;
    let mounted = true;
    void listMeetingSnapshots()
      .then((items) => {
        if (mounted) setSnapshots(items.slice(0, 8));
      })
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, [online]);

  useEffect(() => {
    if (!online) return;
    let stale = false;
    setState(undefined);
    listArchivesViaBackend(dir)
      .then((result) => {
        if (!stale) setState(result ? { archives: result.items } : { archives: [], error: '无法读取最近归档。' });
      })
      .catch(() => {
        if (!stale) setState({ archives: [], error: '无法读取最近归档。' });
      });
    return () => {
      stale = true;
    };
  }, [dir, online]);

  const recoverable = snapshots.filter((item) => item.sessionStatus !== 'ended');

  return (
    <div className="tape-settings-sections">
      <section>
        <div className="tape-section-heading">
          <h3>存储与自动保存</h3>
        </div>
        <div className="tape-settings-group">
          <SettingsRow label="默认存储文件夹">
            <input
              className="tape-field tape-archive-path"
              aria-label="默认存储文件夹"
              defaultValue={dir}
              placeholder="~/Documents/TapeMeetings"
              onBlur={(event) =>
                useMeetingStore
                  .getState()
                  .updatePrivacy({ archiveDir: event.currentTarget.value.trim() || '~/Documents/TapeMeetings' })
              }
              onKeyDown={(event) => {
                if (event.key === 'Enter') event.currentTarget.blur();
              }}
            />
          </SettingsRow>
          <SettingsRow label="归档格式">
            <Choice
              label="归档格式"
              value={format}
              options={[
                ['zip', '.zip'],
                ['folder', '文件夹'],
              ]}
              onChange={(value) => useMeetingStore.getState().updatePrivacy({ archiveFormat: value })}
            />
          </SettingsRow>
          <PresetSetting
            label="自动保存频率"
            value={autosave}
            options={[
              [5, '5s'],
              [15, '15s'],
              [30, '30s'],
              [60, '60s'],
            ]}
            update={(autosaveSeconds) => useMeetingStore.getState().updatePrivacy({ autosaveSeconds })}
          />
        </div>
      </section>

      <section>
        <div className="tape-section-heading">
          <h3>最近会议与导入</h3>
          <button
            type="button"
            className="tape-quiet-button tape-inline-icon"
            onClick={() => picker.current?.click()}
          >
            <FolderOpen size={13} aria-hidden="true" />
            导入会议数据
          </button>
          <input
            ref={picker}
            type="file"
            accept=".zip,.json"
            hidden
            onChange={async (event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              if (!file) return;
              const epoch = useMeetingStore.getState().meetingEpoch;
              await openMeetingArchive(file);
              if (epoch !== useMeetingStore.getState().meetingEpoch) onOpen();
              else setOpenError(useMeetingStore.getState().toastMessage || '无法打开归档。');
            }}
          />
        </div>

        {(snapshots.length > 0 || (online && (state?.archives.length ?? 0) > 0)) && (
          <ul className="tape-archive-list">
            {snapshots.map((item) => (
              <li key={`snap-${item.meetingId}`}>
                <button
                  type="button"
                  onClick={() => {
                    void openMeetingSnapshot(item.meetingId)
                      .then(onOpen)
                      .catch(() => setOpenError('会议打开失败'));
                  }}
                >
                  <Archive size={14} color="var(--ink-muted)" style={{ flex: 'none' }} />
                  <span>{item.meetingTitle}</span>
                  <ChevronRight size={14} color="var(--ink-faint)" style={{ flex: 'none' }} />
                </button>
              </li>
            ))}
            {online &&
              state?.archives.slice(0, 6).map((item) => (
                <li key={`arch-${item.path}`}>
                  <button
                    type="button"
                    onClick={async () => {
                      setOpenError('');
                      try {
                        const opened = await openArchivePathViaBackend(item.path);
                        useMeetingStore.getState().restoreFromArchive(opened.sessionData);
                        onOpen();
                      } catch {
                        setOpenError('无法打开该归档文件');
                      }
                    }}
                  >
                    <Archive size={14} color="var(--ink-muted)" style={{ flex: 'none' }} />
                    <span>{item.meetingTitle || item.name}</span>
                    <ChevronRight size={14} color="var(--ink-faint)" style={{ flex: 'none' }} />
                  </button>
                </li>
              ))}
          </ul>
        )}

        {online && !state && snapshots.length === 0 && (
          <p className="tape-state-line" role="status">
            正在读取本地归档…
          </p>
        )}
        {online && state?.error && (
          <p className="tape-state-line" role="alert">
            {state.error}
          </p>
        )}
        {online && state && !state.error && snapshots.length === 0 && state.archives.length === 0 && (
          <p className="tape-state-line">暂无历史归档记录</p>
        )}

        {recoverable.length > 0 && (
          <div style={{ marginTop: 18 }}>
            <div className="tape-section-heading">
              <h3>异常退出恢复</h3>
            </div>
            <ul className="tape-archive-list">
              {recoverable.map((item) => (
                <li key={item.meetingId}>
                  <button
                    type="button"
                    onClick={() => {
                      void openMeetingSnapshot(item.meetingId)
                        .then(onOpen)
                        .catch(() => setOpenError('恢复会议失败'));
                    }}
                  >
                    <span>{item.meetingTitle}</span>
                    <span className="tape-provider-tag">恢复</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
        {openError && (
          <p className="tape-settings-error" role="alert">
            {openError}
          </p>
        )}
      </section>
    </div>
  );
}
