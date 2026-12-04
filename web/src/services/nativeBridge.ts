import type { AudioSelection } from '../types/meeting';
/**
 * WebView <-> macOS Swift 原生壳桥接层：
 * - 在 Tape.app 中运行时，通过 window.webkit.messageHandlers.tapeNative 直接控制原生音频采集、防录屏与独立浮窗
 * - 在普通浏览器中运行时自动静默降级，不报错
 */

declare global {
  interface Window {
    webkit?: {
      messageHandlers?: {
        tapeNative?: {
          postMessage: (msg: Record<string, unknown>) => void;
        };
      };
    };
    __tapeNativeEvent?: (event: { kind?: string; message?: string; type?: string; payload?: Record<string, unknown> }) => void;
  }
}

export function isRunningInMacOSApp(): boolean {
  return Boolean(window.webkit?.messageHandlers?.tapeNative);
}

function postNative(action: string, payload: Record<string, unknown> = {}): boolean {
  const handler = window.webkit?.messageHandlers?.tapeNative;
  if (!handler) return false;
  handler.postMessage({ action, ...payload });
  return true;
}

export interface MacPermissionsStatus {
  mic: 'granted' | 'denied' | 'restricted' | 'not_determined' | 'unknown';
  screenAudio: 'granted' | 'not_granted' | 'unknown';
  isNativeApp: boolean;
}

export const nativeBridge = {
  startCapture: (mode: 'dual' | 'micOnly' | 'appOnly', resumeMeetingId?: string, selection: AudioSelection = {}) => postNative('startCapture', { mode, resumeMeetingId, ...selection }),
  listAudioDevices: () => postNative('listAudioDevices'),
  startAudioPreview: (mode: 'dual' | 'micOnly' | 'appOnly', selection: AudioSelection) => postNative('startAudioPreview', { mode, ...selection }),
  stopAudioPreview: () => postNative('stopAudioPreview'),
  playTestTone: (speaker?: string, melody = false) => postNative('playTestTone', { speaker, melody }),
  changeAudioSource: (track: 'app' | 'mic', value?: string) => postNative('changeAudioSource', { track, value }),
  stopCapture: () => postNative('stopCapture'),
  setPaused: (paused: boolean) => postNative('setPaused', { paused }),
  setTrackEnabled: (track: 'app' | 'mic', enabled: boolean) =>
    postNative('setTrackEnabled', { track, enabled }),
  checkPermissions: () => postNative('checkPermissions'),
  requestPermission: (kind: 'mic' | 'screenAudio' | 'all') =>
    postNative('requestPermission', { kind }),
  openPrivacySettings: (kind: 'mic' | 'screenAudio') =>
    postNative('openPrivacySettings', { kind }),
  setHideFromScreenShare: (hidden: boolean) => postNative('setHideFromScreenShare', { hidden }),
  togglePromptPanel: () => postNative('togglePromptPanel'),
  focusMainWindow: () => postNative('focusMainWindow'),
  startWindowDrag: () => postNative('startWindowDrag'),
  zoomWindow: () => postNative('zoomWindow'),
};
