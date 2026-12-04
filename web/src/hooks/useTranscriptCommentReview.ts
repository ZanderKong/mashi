import { useEffect } from 'react';
import { reviewTranscriptComments } from '../services/backendClient';
import { useMeetingStore } from '../store/useMeetingStore';
import type { TranscriptCommentAction } from '../types/meeting';

export function useTranscriptCommentReview(enabled: boolean) {
  const interval = useMeetingStore((state) => state.privacy.commentReviewIntervalSeconds);
  const batchSize = useMeetingStore((state) => state.privacy.correctionBatchSize ?? 6);
  useEffect(() => {
    if (!enabled) return;
    let inFlight: AbortController | undefined;
    let failures = 0;
    let lastEpoch = -1;

    async function review() {
      const state = useMeetingStore.getState();
      if (!state.backendConnected || inFlight || (state.viewingArchive && !state.reviewRunning)) return;
      if (lastEpoch !== state.meetingEpoch) {
        failures = 0;
        lastEpoch = state.meetingEpoch;
      }
      const candidates: Parameters<typeof reviewTranscriptComments>[0] = [];
      for (const segment of state.segments) {
        if (segment.status === 'partial') continue;
        for (const comment of segment.comments ?? []) {
          if (comment.kind !== 'correction' || comment.status !== 'pending') continue;
          const source = comment.sourceLang === 'original' ? segment.text : segment.translation ?? '';
          if (source !== comment.baseText) continue;
          candidates.push({
            id: comment.id, text: comment.text, sourceLang: comment.sourceLang, quote: comment.quote.slice(0, 400),
            context: source.slice(Math.max(0, comment.startOffset - 70), comment.endOffset + 70).slice(0, 500),
          });
          if (candidates.length === batchSize) break;
        }
        if (candidates.length === batchSize) break;
      }
      if (!candidates.length) return;
      const oldest = Math.min(...state.segments.flatMap((segment) =>
        (segment.comments ?? []).filter((comment) => candidates.some(({ id }) => id === comment.id))
          .map((comment) => comment.createdAtMs),
      ));
      if (!state.sessionFinalized && candidates.length < batchSize && (!interval || Date.now() - oldest < interval * 1000)) return;

      const controller = new AbortController();
      inFlight = controller;
      try {
        const actions = await reviewTranscriptComments(
          candidates, state.privacy.offlineMode || !state.privacy.cloudProcessingEnabled, controller.signal,
        );
        if (controller.signal.aborted || useMeetingStore.getState().meetingEpoch !== state.meetingEpoch) return;
        if (!actions && ++failures < 3) return;
        failures = 0;
        const byId = new Map((actions ?? []).map((action) => [action.id, action]));
        const complete: TranscriptCommentAction[] = candidates.map(({ id }) => byId.get(id) ?? { id });
        useMeetingStore.getState().applyTranscriptCommentActions(state.meetingEpoch, complete);
      } finally {
        inFlight = undefined;
      }
    }

    const timer = window.setInterval(() => {
      void review();
    }, 1000);
    const unsubscribe = useMeetingStore.subscribe((state, previous) => {
      if (state.segments !== previous.segments || state.sessionFinalized !== previous.sessionFinalized) void review();
    });
    return () => {
      window.clearInterval(timer);
      inFlight?.abort();
      unsubscribe();
    };
  }, [enabled, interval, batchSize]);
}
