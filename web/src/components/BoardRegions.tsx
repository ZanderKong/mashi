import { ArrowUpLeft, Plus } from '@phosphor-icons/react';
import { memo, useEffect, useRef, useState } from 'react';
import { useBoardRegions } from '../hooks/useBoardRegions';
import { BoardRegion } from '../types/boardRegion';
import { MAX_REGION_FOCUS_LENGTH } from '../utils/boardRegions';
import { formatMs } from '../utils/format';
import './boardRegions.css';

export const BoardRegionCanvas = memo(function BoardRegionCanvas({
  regions, register, locate,
}: {
  regions: BoardRegion[];
  register: (id: string, element: HTMLElement | null) => void;
  locate: (ids: string[]) => void;
}) {
  if (!regions.length) return null;
  return (
    <div className="tape-board-region-rail">
      {regions.map((region) => (
        <section
          key={region.id}
          ref={(element) => register(region.id, element)}
          className="tape-board-region"
          data-board-region={region.id}
          aria-label={region.title}
        >
          <header className="tape-board-region-heading">
            <h2>{region.title}</h2>
            <span title="区域生成时的会议时间">{formatMs(region.createdAtMs)}</span>
          </header>
          <ul className="tape-board-region-tree">
            {region.groups.map((group, i) => (
              <li key={i} className="tape-board-region-branch">
                {group.title && <h3>{group.title}</h3>}
                <ul>
                  {group.items.map((item, index) => (
                    <li key={`${item.id}:${index}`}>
                      <button
                        type="button"
                        className="tape-board-region-node"
                        aria-label={`查看原话：${item.title}`}
                        data-mindmap-interactive="true"
                        data-board-region-control="true"
                        onClick={() => locate(item.sourceSegmentIds)}
                      >
                        <span>
                          {item.label && <span className="tape-board-region-label">{item.label}</span>}
                          <span>{item.title}</span>
                          {item.detail && <small>{item.detail}</small>}
                        </span>
                        <ArrowUpLeft size={13} aria-hidden="true" />
                      </button>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
});

type RegionState = ReturnType<typeof useBoardRegions>;

export function BoardRegionControls({ state, activeId, onJump, topics, onTopicJump }: {
  state: RegionState;
  activeId: string | null;
  onJump: (id: string | null) => void;
  topics: { topicId: string; title: string }[];
  onTopicJump: (id: string) => void;
}) {
  const { regions, epoch, viewingArchive, submit } = state;
  const [open, setOpen] = useState(false);
  const [focus, setFocus] = useState('');
  const [newIds, setNewIds] = useState<Set<string>>(new Set());
  const [liveAnnouncement, setLiveAnnouncement] = useState('');
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const tree = useRef<HTMLDetailsElement>(null);
  const previous = useRef({ epoch, ids: new Set(regions.map((region) => region.id)) });

  useEffect(() => {
    const ids = new Set(regions.map((region) => region.id));
    const added = previous.current.epoch === epoch ? regions.filter((region) => !previous.current.ids.has(region.id)) : [];
    previous.current = { epoch, ids };
    setNewIds(new Set(added.map((region) => region.id)));
    setLiveAnnouncement(added.length ? `新增白板区域：${added.map((r) => r.title).join('、')}` : '');
  }, [regions, epoch]);

  useEffect(() => {
    setOpen(false);
    setFocus('');
    if (tree.current) tree.current.open = false;
  }, [epoch]);

  useEffect(() => {
    if (!open) return;
    input.current?.focus();
    const closeOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', closeOutside);
    return () => document.removeEventListener('pointerdown', closeOutside);
  }, [open]);

  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };

  const jump = (action: () => void) => {
    if (tree.current) tree.current.open = false;
    setOpen(false);
    action();
  };
  const entries = [
    ...topics.map((topic) => ({
      key: `topic:${topic.topicId}`,
      title: topic.title,
      active: false,
      isNew: false,
      go: () => onTopicJump(topic.topicId),
    })),
    ...regions.map((region) => ({
      key: `region:${region.id}`,
      title: region.title,
      active: activeId === region.id,
      isNew: newIds.has(region.id),
      go: () => onJump(region.id),
    })),
  ];
  const treeEntry = (entry: typeof entries[number]) => (
    <button key={entry.key} type="button" title={entry.title}
      className={entry.isNew ? 'tape-board-region-born' : undefined}
      aria-current={entry.active ? 'location' : undefined} onClick={() => jump(entry.go)}>
      {entry.title}
    </button>
  );
  return (
    <div ref={root} className="tape-board-region-tools" data-board-region-control="true">
      <span className="tape-board-region-sr" role="status">{liveAnnouncement}</span>
      <details ref={tree} className="tape-board-region-nav">
        <summary>树</summary>
        <nav aria-label="白板区域">
          <button type="button" onClick={() => jump(() => onJump(null))}>主线</button>
          {entries.slice(0, 3).map(treeEntry)}
          {entries.length > 3 && (
            <details className="tape-tree-more">
              <summary>更多</summary>
              <div className="tape-tree-extra">{entries.slice(3).map(treeEntry)}</div>
            </details>
          )}
          {!viewingArchive && (
            <button ref={trigger} type="button" className="tape-board-region-suggest"
              aria-expanded={open} onClick={() => setOpen((value) => !value)}>
              <Plus size={14} weight="bold" aria-hidden="true" />
              引导添加议题树
            </button>
          )}
        </nav>
      </details>
      {open && !viewingArchive && (
        <form
          className="tape-field-composer tape-board-region-form"
          aria-label="建议白板区域"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.stopPropagation();
              close();
            }
          }}
          onSubmit={(event) => {
            event.preventDefault();
            const value = focus.trim();
            if (value && submit({ kind: 'focus', focus: value })) {
              setFocus('');
              close();
            }
          }}
        >
          <textarea
            ref={input}
            aria-label="白板建议"
            placeholder="例如：请把会上提到的上线风险、负责人和处理期限整理成一棵议题树。"
            value={focus}
            rows={4}
            maxLength={MAX_REGION_FOCUS_LENGTH}
            required
            onChange={(event) => setFocus(event.target.value)}
          />
          <button className="tape-field-action" type="submit" disabled={!focus.trim()}>提交建议</button>
        </form>
      )}
    </div>
  );
}
