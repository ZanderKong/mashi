import { useCallback, useEffect, useMemo, useRef } from 'react';
import { proposeBoardRegion } from '../services/backendClient';
import { useMeetingStore } from '../store/useMeetingStore';
import { BoardRegion, BoardRegionDraft, BoardRegionRequest, BoardRegionSuggestion } from '../types/boardRegion';
import { BoardCard, TranscriptSegment } from '../types/meeting';
import {
  buildLocalFocusRegion, buildPresetRegion, mergeRegionGroups, reconcileMeetingItems,
  restoreBoardRegions, sameRegionSuggestion, selectBoardRegionContext,
} from '../utils/boardRegions';

const CHECK_MS = 10_000;
const AUTO_INTERVAL_MS = 40_000;
const MODEL_INTERVAL_MS = 45_000;
const MODEL_TIMEOUT_MS = 18_000;

function newRegionId() {
  return globalThis.crypto?.randomUUID?.() ?? `region-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function useBoardRegions() {
  const storedRegions = useMeetingStore((s) => s.boardRegions);
  const cards = useMeetingStore((s) => s.cards);
  const regions = useMemo(() => reconcileMeetingItems(storedRegions, cards), [storedRegions, cards]);
  const epoch = useMeetingStore((s) => s.meetingEpoch);
  const viewingArchive = useMeetingStore((s) => s.viewingArchive);
  const sessionStatus = useMeetingStore((s) => s.sessionStatus);
  const activeJob = useRef<AbortController | null>(null);
  const lastModelAt = useRef(-Infinity);
  const batchesWaitingSince = useRef(new Map<string, number>());
  const presetEvidence = useRef(new Map<string, { cards: BoardCard[]; segments: TranscriptSegment[] }>());
  const autoCheck = useRef<{ at: number; cards: BoardCard[] | null }>({ at: -Infinity, cards: null });

  useEffect(() => {
    lastModelAt.current = -Infinity;
    batchesWaitingSince.current.clear();
    presetEvidence.current.clear();
    autoCheck.current = { at: -Infinity, cards: null };
    return () => {
      activeJob.current?.abort();
      activeJob.current = null;
    };
  }, [epoch, viewingArchive]);

  const check = useCallback(async () => {
    const state = useMeetingStore.getState();
    if (state.viewingArchive || activeJob.current || state.meetingEpoch !== epoch) return;

    // Presets use the latest structured cards, which can arrive after their source transcript.
    for (const request of state.boardRegionRequests) {
      if (request.kind === 'focus') continue;
      const previousEvidence = presetEvidence.current.get(request.id);
      if (previousEvidence?.cards === state.cards && previousEvidence.segments === state.segments) continue;
      presetEvidence.current.set(request.id, { cards: state.cards, segments: state.segments });
      const draft = buildPresetRegion(request.kind, state, true);
      if (!draft) continue;
      const existing = state.boardRegions.find((region) => region.id === request.id);
      if (existing && JSON.stringify(existing.groups) === JSON.stringify(draft.groups)) continue;
      const region: BoardRegion = {
        ...draft, id: request.id, kind: request.kind,
        createdAtMs: existing?.createdAtMs ?? state.elapsedSeconds * 1000,
      };
      state.commitBoardRegionRequest(request, region, epoch);
    }

    if (state.sessionStatus === 'recording' && state.isLiveSession && state.elapsedSeconds >= 40) {
      const now = Date.now();
      const last = autoCheck.current;
      if (now - last.at >= AUTO_INTERVAL_MS && last.cards !== state.cards) {
        autoCheck.current = { at: now, cards: state.cards };
        for (const kind of ['items', 'timeline'] as const) {
          if (state.boardRegions.some((region) => region.kind === kind) ||
            state.boardRegionRequests.some((request) => request.kind === kind)) continue;
          const draft = buildPresetRegion(kind, state);
          if (!draft) continue;
          const entries = draft.groups.flatMap((group) => group.items);
          const evidence = new Set(entries.flatMap((item) => item.sourceSegmentIds));
          const dates = new Set(entries.map((item) => item.label));
          if (entries.length < 3 || evidence.size < 3 || (kind === 'timeline' && dates.size < 2)) continue;
          state.appendBoardRegion({ ...draft, id: newRegionId(), kind, createdAtMs: state.elapsedSeconds * 1000 }, epoch);
          autoCheck.current.cards = null;
          break;
        }
      }
    }

    const focused = state.boardRegionRequests.filter((request) => request.kind === 'focus');
    if (!focused.length) return;
    const finalized = state.segments.filter((segment) => segment.status !== 'partial' && segment.text.trim());
    if (!finalized.length) return;
    const canUseModel = state.backendConnected;
    const offline = state.privacy.offlineMode || !state.privacy.cloudProcessingEnabled;
    // Give requests with the oldest processed audio priority when they share a model budget.
    for (const request of focused.sort((a, b) => (a.checkedThroughMs ?? -1) - (b.checkedThroughMs ?? -1))) {
      const checkedIds = request.checkedSegmentIds;
      const incoming = checkedIds ? finalized.filter((segment) => !checkedIds.has(segment.id)) : finalized;
      if (!incoming.length) continue;
      const now = Date.now();
      const waitingSince = batchesWaitingSince.current.get(request.id) ?? now;
      batchesWaitingSince.current.set(request.id, waitingSince);
      if (checkedIds && state.sessionStatus === 'recording' &&
        incoming.length < 4 && now - waitingSince < 20_000) continue;
      if (canUseModel && now - lastModelAt.current < MODEL_INTERVAL_MS) continue;

      const throughMs = incoming.reduce((latest, segment) => Math.max(latest, segment.endMs), request.checkedThroughMs ?? 0);
      const incomingIds = incoming.map((segment) => segment.id);
      const freshIds = checkedIds ? new Set(incomingIds) : undefined;
      const context = selectBoardRegionContext(request.focus, { ...state, segments: finalized }, freshIds);
      let draft = buildLocalFocusRegion(context);
      if (canUseModel && context.segments.length) {
        const controller = new AbortController();
        activeJob.current = controller;
        lastModelAt.current = now;
        const timeout = window.setTimeout(() => controller.abort(), MODEL_TIMEOUT_MS);
        try {
          const result = await proposeBoardRegion(context, offline, controller.signal);
          if (result.status === 'ready') draft = result.draft;
          if (result.status === 'insufficient') draft = null;
        } catch {
          // The local result keeps the request usable when the model is unavailable.
        } finally {
          window.clearTimeout(timeout);
          if (activeJob.current === controller) activeJob.current = null;
          else return;
        }
      }

      const current = useMeetingStore.getState();
      if (current.meetingEpoch !== epoch || current.viewingArchive) return;
      const previous = current.boardRegions.find((region) => region.id === request.id);
      const [grounded] = draft ? restoreBoardRegions([{
        ...draft, id: request.id, kind: 'focus', focus: request.focus,
        createdAtMs: previous?.createdAtMs ?? throughMs,
      }]) : [];
      let region: BoardRegion | undefined;
      if (grounded) {
        const groups = mergeRegionGroups(previous?.groups ?? [], grounded.groups, freshIds);
        if (groups.length && JSON.stringify(groups) !== JSON.stringify(previous?.groups)) {
          region = { ...grounded, title: previous?.title ?? grounded.title, groups };
        }
      }
      current.commitBoardRegionRequest({
        ...request, checkedThroughMs: throughMs,
        checkedSegmentIds: new Set([...(checkedIds ?? []), ...incomingIds]),
      }, region, epoch);
      batchesWaitingSince.current.delete(request.id);
      if (!previous && !region && !checkedIds && state.sessionStatus === 'ended') {
        current.setToastMessage('本场记录里暂未找到支持这个主题的发言。');
      }
      if (canUseModel) break;
    }
  }, [epoch]);

  useEffect(() => {
    if (viewingArchive) return;
    void check();
    const timer = window.setInterval(() => void check(), CHECK_MS);
    return () => window.clearInterval(timer);
  }, [check, sessionStatus, viewingArchive]);

  const submit = (suggestion: BoardRegionSuggestion) => {
    const state = useMeetingStore.getState();
    if (state.viewingArchive || state.meetingEpoch !== epoch) return false;
    if (state.boardRegionRequests.some((request) => sameRegionSuggestion(request, suggestion))) {
      state.setToastMessage('这个主题已登记。');
      return false;
    }
    const existing = state.boardRegions.find((region) => sameRegionSuggestion(region, suggestion));
    const request: BoardRegionRequest = { ...suggestion, id: existing?.id ?? newRegionId() };
    state.trackBoardRegion(request, epoch);
    void check();
    if (!existing && !useMeetingStore.getState().boardRegions.some((region) => region.id === request.id)) {
      state.setToastMessage(state.sessionStatus === 'ended' ? '正在检索本场记录。' : '主题已登记，有相关内容时会出现在白板。');
    }
    return true;
  };

  return { regions, epoch, viewingArchive, submit };
}
