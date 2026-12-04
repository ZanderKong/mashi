import { useCallback, useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { isRunningInMacOSApp, nativeBridge } from '../services/nativeBridge';
import { useMeetingStore } from '../store/useMeetingStore';
import type { AudioSelection } from '../types/meeting';

export type AudioDeviceItem = { id: string; name: string; uid?: string; icon?: string; color?: string };
export type AudioInventory = { input: AudioDeviceItem[]; output: AudioDeviceItem[]; applications: AudioDeviceItem[] };

export function useAudioInventory() {
  const [inventory, setInventory] = useState<AudioInventory>();
  const native = isRunningInMacOSApp();

  useEffect(() => {
    if (!native) return;
    const onEvent = (event: Event) => {
      const { kind, message } = (event as CustomEvent<{ kind: string; message: string }>).detail;
      if (kind === 'audio_devices') {
        try {
          setInventory(JSON.parse(message));
        } catch {
          // ignore
        }
      }
    };
    window.addEventListener('tape:audio-preview', onEvent);
    nativeBridge.listAudioDevices();
    return () => window.removeEventListener('tape:audio-preview', onEvent);
  }, [native]);

  return inventory;
}

/**
 * 自动常开实时拾音监听 Hook（用于会前启动台与设置权限页）：
 * - 页面打开时自动启动原生预览监听（不会进入任何会议转录），切走或开始录制时自动停止
 * - 当麦克风/系统音源开关或设备变化时自动平滑重启监听
 */
export function useLiveAudioMonitor(active: boolean) {
  const { sources, selection, sessionStatus } = useMeetingStore(
    useShallow((s) => ({
      sources: s.audioSources,
      selection: s.audioSelection,
      sessionStatus: s.sessionStatus,
    }))
  );
  const native = isRunningInMacOSApp();
  const [levels, setLevels] = useState({ app: 0, mic: 0 });
  const [toneFound, setToneFound] = useState(false);
  const [previewError, setPreviewError] = useState('');

  const previewReadyRef = useRef(false);
  const previewHasSystemRef = useRef(false);
  const pendingMusicRef = useRef(false);
  const detectingMusicRef = useRef(false);

  const appEnabled = sources.some((s) => s.track === 'app' && s.enabled);
  const micEnabled = sources.some((s) => s.track === 'mic' && s.enabled);
  const isRecording = sessionStatus === 'recording' || sessionStatus === 'paused';

  useEffect(() => {
    if (!native || !active || isRecording) {
      if (native && !isRecording) nativeBridge.stopAudioPreview();
      previewReadyRef.current = false;
      previewHasSystemRef.current = false;
      setLevels({ app: 0, mic: 0 });
      return;
    }

    const onEvent = (event: Event) => {
      const { kind, message } = (event as CustomEvent<{ kind: string; message: string }>).detail;
      if (kind === 'preview_track') {
        if (message.startsWith('app:')) previewHasSystemRef.current = message === 'app:on';
      } else if (kind === 'preview_ready') {
        previewReadyRef.current = true;
        if (pendingMusicRef.current && previewHasSystemRef.current) {
          detectingMusicRef.current = true;
          nativeBridge.playTestTone(undefined, true);
        }
        pendingMusicRef.current = false;
      } else if (kind === 'preview_level') {
        const [track, value, tone] = message.split(':');
        if (track !== 'app' && track !== 'mic') return;
        setLevels((old) => ({ ...old, [track]: Math.min(1, Math.max(0, Number(value) || 0)) }));
        if (track === 'app' && detectingMusicRef.current && Number(tone) >= 0.035) {
          setToneFound(true);
          detectingMusicRef.current = false;
        }
      } else if (kind === 'preview_error') {
        setPreviewError(message);
        pendingMusicRef.current = false;
        detectingMusicRef.current = false;
      }
    };

    window.addEventListener('tape:audio-preview', onEvent);

    if (appEnabled || micEnabled) {
      previewReadyRef.current = false;
      previewHasSystemRef.current = false;
      setPreviewError('');
      setToneFound(false);
      const mode = appEnabled && micEnabled ? 'dual' : micEnabled ? 'micOnly' : 'appOnly';
      // Ensure previous preview cleanly stops before starting with updated sources/device
      nativeBridge.stopAudioPreview();
      const t = window.setTimeout(() => {
        nativeBridge.startAudioPreview(mode, selection);
      }, 90);
      return () => {
        window.clearTimeout(t);
        window.removeEventListener('tape:audio-preview', onEvent);
        nativeBridge.stopAudioPreview();
      };
    }

    nativeBridge.stopAudioPreview();
    setLevels({ app: 0, mic: 0 });
    return () => {
      window.removeEventListener('tape:audio-preview', onEvent);
      nativeBridge.stopAudioPreview();
    };
  }, [native, active, isRecording, appEnabled, micEnabled, selection.microphone, selection.application]);

  const playSystemMusic = useCallback(() => {
    if (!native || !appEnabled) return;
    setToneFound(false);
    if (!previewReadyRef.current) {
      pendingMusicRef.current = true;
      return;
    }
    if (!previewHasSystemRef.current) return;
    detectingMusicRef.current = true;
    nativeBridge.playTestTone(undefined, true);
  }, [native, appEnabled]);

  return { levels, toneFound, previewError, playSystemMusic };
}

export function AudioSetup({ defaults = false }: { testing?: boolean; defaults?: boolean }) {
  const { selection, setSelection } = useMeetingStore(
    useShallow((state) => ({
      selection: defaults ? state.privacy.defaultAudioSelection ?? {} : state.audioSelection,
      setSelection: state.setAudioSelection,
    }))
  );
  const inventory = useAudioInventory();
  const native = isRunningInMacOSApp();

  function update(key: keyof AudioSelection, value: string) {
    setSelection({ [key]: value || undefined }, defaults);
  }

  if (!native) return null;

  return (
    <div className="tape-device-selection">
      <div className="tape-device-row">
        <span>系统音频来源</span>
        <select
          className="tape-select"
          aria-label="系统音频来源"
          value={selection.application ?? ''}
          onChange={(event) => update('application', event.target.value)}
        >
          <option value="">全部应用</option>
          {inventory?.applications.map((app) => (
            <option key={app.id} value={app.id}>
              {app.name}
            </option>
          ))}
          {selection.application && !inventory?.applications.some((app) => app.id === selection.application) && (
            <option value={selection.application}>已选指定应用</option>
          )}
        </select>
      </div>

      <div className="tape-device-row">
        <span>麦克风设备</span>
        <select
          className="tape-select"
          aria-label="麦克风设备"
          value={selection.microphone ?? ''}
          onChange={(event) => update('microphone', event.target.value)}
        >
          <option value="">系统默认输入</option>
          {inventory?.input.map((device) => (
            <option key={device.id} value={device.uid}>
              {device.name}
            </option>
          ))}
          {selection.microphone && !inventory?.input.some((device) => device.uid === selection.microphone) && (
            <option value={selection.microphone}>上次所选设备</option>
          )}
        </select>
      </div>
    </div>
  );
}
