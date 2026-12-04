import { useMeetingStore, validateTapeArchive } from '../store/useMeetingStore';
import { importArchiveFileViaBackend } from './backendClient';

export async function openMeetingArchive(file: File) {
  const store = useMeetingStore.getState();
  try {
    if (store.backendConnected) {
      store.restoreFromArchive((await importArchiveFileViaBackend(file)).sessionData);
      return;
    }
    if (!file.name.toLowerCase().endsWith('.json')) {
      throw new Error('请先连接本地引擎以打开 ZIP 归档');
    }
    const archive = validateTapeArchive(JSON.parse(await file.text()));
    if (!archive.ok) throw new Error(archive.error);
    store.restoreFromArchive(archive.data);
  } catch (error) {
    store.setToastMessage(error instanceof Error ? error.message : '打开会议失败');
  }
}
