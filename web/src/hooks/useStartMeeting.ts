import { useEffect, useState } from 'react';
import { meetingSnapshot, saveMeetingSnapshot } from '../services/meetingSnapshots';
import { nativeBridge } from '../services/nativeBridge';
import { useMeetingStore } from '../store/useMeetingStore';

export function useStartMeeting(active: boolean, onStarted?: () => void) {
  const [starting, setStarting] = useState(false);
  const [captureFailure, setCaptureFailure] = useState('');

  useEffect(() => {
    if (!starting) return;
    if (active) {
      setStarting(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setStarting(false);
      setCaptureFailure('还未收到收音确认，可以重试。');
    }, 8000);
    return () => window.clearTimeout(timer);
  }, [active, starting]);

  useEffect(() => {
    const failed = (event: Event) => {
      setStarting(false);
      const detail = (event as CustomEvent<string | undefined>).detail;
      setCaptureFailure(detail || '本地转录引擎启动失败，请重试。');
    };
    window.addEventListener('tape:capture-failed', failed);
    return () => window.removeEventListener('tape:capture-failed', failed);
  }, []);

  async function start() {
    const store = useMeetingStore.getState();
    if (!store.backendConnected) {
      store.setToastMessage('本地引擎正在连接，请稍后再试');
      return;
    }
    const system = store.audioSources.find((source) => source.track === 'app')?.enabled;
    const mic = store.audioSources.find((source) => source.track === 'mic')?.enabled;
    if (starting || (!system && !mic)) return;
    const resumeId = store.viewingArchive ? store.meetingId ?? crypto.randomUUID() : undefined;
    if (store.viewingArchive && store.suspendedLiveState && !store.suspendedLiveState.sessionFinalized) return;
    if (resumeId) {
      setStarting(true);
      try {
        await saveMeetingSnapshot(resumeId, meetingSnapshot(store));
      } catch {
        setCaptureFailure('续录前未能保存会议快照，请重试。');
        setStarting(false);
        return;
      }
    }
    setCaptureFailure('');
    store.setExportModalOpen(false);
    if (nativeBridge.startCapture(system && mic ? 'dual' : system ? 'appOnly' : 'micOnly', resumeId, store.audioSelection)) {
      setStarting(true);
      onStarted?.();
    } else {
      setStarting(false);
      store.setToastMessage('请在 Tape.app 中开始收音');
    }
  }

  return { start, starting, captureFailure };
}
