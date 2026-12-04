import { useEffect, useMemo, useState } from 'react';
import { FileText, GitFork, Search, X } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { useMeetingStore } from '../store/useMeetingStore';
import { meetingBoard } from '../utils/meetingBoard';
import { formatMs } from '../utils/format';
import { NativeDialog } from './NativeDialog';

export function MeetingSearch({
  dismiss,
  showTranscript,
  showBoard,
}: {
  dismiss: () => void;
  showTranscript: () => void;
  showBoard: () => void;
}) {
  const [query, setQuery] = useState('');
  const [selection, setSelection] = useState(0);
  const data = useMeetingStore(
    useShallow((state) => ({
      segments: state.segments,
      cards: state.cards,
      topics: state.topics,
      boardRegions: state.boardRegions,
      customLinks: state.customLinks,
      boardChanges: state.boardChanges,
      boardReviewText: state.boardReviewText,
    }))
  );

  const results = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    if (!needle) return [];
    const text = data.segments.flatMap((entry) => {
      const title = [entry.text, entry.translation].find((value) =>
        value?.toLocaleLowerCase().includes(needle)
      );
      return title ? [{ id: entry.id, title, category: formatMs(entry.startMs), node: false }] : [];
    });
    const nodes = meetingBoard(data)
      .nodes.filter((entry) => entry.text.toLocaleLowerCase().includes(needle))
      .map((entry) => ({ id: entry.id, title: entry.text, category: '白板节点', node: true }));
    return [...nodes, ...text].slice(0, 40);
  }, [data, query]);

  useEffect(() => {
    const result = document.getElementById(`tape-search-result-${selection}`);
    result?.scrollIntoView({ block: 'nearest' });
  }, [selection]);

  function choose(result: (typeof results)[number]) {
    const state = useMeetingStore.getState();
    if (result.node) {
      showBoard();
      state.locateBoardNode(result.id);
    } else {
      showTranscript();
      state.setAutoScrollPaused(true);
      state.locateSegment(result.id);
    }
    dismiss();
  }

  return (
    <NativeDialog className="tape-meeting-search" aria-label="全局搜索" onDismiss={dismiss}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (results[selection]) choose(results[selection]);
        }}
      >
        <Search size={17} aria-hidden="true" />
        <input
          autoFocus
          type="search"
          aria-label="搜索白板节点与转录文稿"
          placeholder="搜索白板节点或转录文稿… (↑↓ 选择，Enter 跳转)"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setSelection(0);
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) {
              if (event.key === 'Enter') event.preventDefault();
              return;
            }
            if (!results.length) return;
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              const direction = event.key === 'ArrowDown' ? 1 : -1;
              setSelection((value) => (value + direction + results.length) % results.length);
            }
          }}
        />
        <span className="tape-kbd">ESC</span>
        <button type="button" className="tape-icon-button" onClick={dismiss} aria-label="关闭搜索">
          <X size={16} />
        </button>
      </form>
      {query.trim() && !results.length && <p role="status">未找到匹配的发言或白板节点</p>}
      {results.length > 0 && (
        <ul>
          {results.map((result, index) => (
            <li key={`${result.node}-${result.id}`}>
              <button
                id={`tape-search-result-${index}`}
                data-active={index === selection || undefined}
                type="button"
                onPointerMove={() => setSelection(index)}
                onClick={() => choose(result)}
              >
                {result.node ? (
                  <GitFork size={14} color="var(--accent-brick)" style={{ flex: 'none' }} />
                ) : (
                  <FileText size={14} color="var(--ink-muted)" style={{ flex: 'none' }} />
                )}
                <span>{result.title}</span>
                <small>{result.category}</small>
              </button>
            </li>
          ))}
        </ul>
      )}
    </NativeDialog>
  );
}
