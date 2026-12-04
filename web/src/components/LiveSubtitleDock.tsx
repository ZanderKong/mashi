import React, { useEffect, useRef, useState } from 'react';
import { TranscriptPane } from './TranscriptPane';

interface LiveSubtitleDockProps {
  onExpand: () => void;
}

interface BoxGeometry {
  x: number;
  y: number;
  w: number;
  h: number;
}

const STORAGE_KEY = 'tape_subtitle_box_v3';
const MIN_W = 360;
const MAX_W = 960;
const MIN_H = 148;
const MAX_H = 520;

function getDefaultBox(): BoxGeometry {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1440;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 900;
  const w = Math.min(600, Math.max(MIN_W, vw - 460));
  const h = 200;
  return {
    x: Math.round((vw - w) / 2),
    // 默认位置上移至底部控制栏（缩放/筛选/快速跳转/提词）上方，避免遮挡
    y: Math.max(44, vh - h - 76),
    w,
    h,
  };
}

function clampBox(b: BoxGeometry): BoxGeometry {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1440;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 900;
  const w = Math.min(Math.min(MAX_W, vw - 24), Math.max(MIN_W, Math.round(b.w)));
  const h = Math.min(Math.min(MAX_H, vh - 54), Math.max(MIN_H, Math.round(b.h)));
  const x = Math.min(Math.max(12, Math.round(b.x)), Math.max(12, vw - w - 12));
  const y = Math.min(Math.max(40, Math.round(b.y)), Math.max(40, vh - h - 12));
  return { x, y, w, h };
}

function loadSavedBox(): BoxGeometry {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const p = JSON.parse(raw);
      if (typeof p?.x === 'number' && typeof p?.y === 'number' && typeof p?.w === 'number' && typeof p?.h === 'number') {
        return clampBox(p);
      }
    }
  } catch {
    // ignore
  }
  return getDefaultBox();
}

/**
 * 无顶栏收起态悬浮转录文稿窗口：
 * - 默认位于左下角控制坞之上，不遮挡筛选/快速跳转/提词按钮；提词展开菜单层级高于本窗口
 * - 去掉顶栏，按住任意边缘空白区域即可拖动移动，拖拽四边/右下角调尺寸，双击空白边缘居中复位
 */
export const LiveSubtitleDock: React.FC<LiveSubtitleDockProps> = ({ onExpand }) => {
  const [box, setBox] = useState<BoxGeometry>(() => loadSavedBox());
  const opRef = useRef<{
    mode: 'drag' | 'resize-l' | 'resize-r' | 'resize-t' | 'resize-b' | 'resize-br';
    sx: number;
    sy: number;
    orig: BoxGeometry;
  } | null>(null);

  const persistBox = (next: BoxGeometry) => {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    const onResize = () => setBox((prev) => clampBox(prev));
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      const op = opRef.current;
      if (!op) return;
      const dx = e.clientX - op.sx;
      const dy = e.clientY - op.sy;
      const next = { ...op.orig };
      if (op.mode === 'drag') {
        next.x = op.orig.x + dx;
        next.y = op.orig.y + dy;
      } else {
        if (op.mode === 'resize-r' || op.mode === 'resize-br') next.w = op.orig.w + dx;
        if (op.mode === 'resize-l') {
          const nw = Math.min(MAX_W, Math.max(MIN_W, op.orig.w - dx));
          next.x = op.orig.x + (op.orig.w - nw);
          next.w = nw;
        }
        if (op.mode === 'resize-t') {
          const nh = Math.min(MAX_H, Math.max(MIN_H, op.orig.h - dy));
          next.y = op.orig.y + (op.orig.h - nh);
          next.h = nh;
        }
        if (op.mode === 'resize-b' || op.mode === 'resize-br') next.h = op.orig.h + dy;
      }
      setBox(clampBox(next));
    };
    const onUp = () => {
      if (!opRef.current) return;
      opRef.current = null;
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
      setBox((cur) => {
        persistBox(cur);
        return cur;
      });
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, []);

  const beginOp = (
    mode: NonNullable<typeof opRef.current>['mode'],
    e: React.MouseEvent,
    cursor: string
  ) => {
    e.stopPropagation();
    e.preventDefault();
    opRef.current = { mode, sx: e.clientX, sy: e.clientY, orig: { ...box } };
    document.body.style.userSelect = 'none';
    document.body.style.cursor = cursor;
  };

  const handleBlankEdgeMouseDown = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (
      target?.closest(
        '[data-transcript-text], button, input, textarea, select, a, .tape-selection-tools, .tape-popover-card, .tape-speaker-editor'
      )
    ) {
      return;
    }
    beginOp('drag', e, 'grabbing');
  };

  return (
    <aside
      aria-label="悬浮转录文稿"
      className="fade-in"
      onWheel={(e) => e.stopPropagation()}
      onMouseDown={handleBlankEdgeMouseDown}
      onDoubleClick={(e) => {
        const target = e.target as HTMLElement | null;
        if (target?.closest('[data-transcript-text], button, input, textarea, select')) return;
        const def = getDefaultBox();
        setBox(def);
        persistBox(def);
      }}
      style={{
        position: 'fixed',
        left: box.x,
        top: box.y,
        width: box.w,
        height: box.h,
        zIndex: 36,
        borderRadius: 'var(--radius-lg)',
        background: 'var(--bg-glass)',
        border: '1px solid var(--border-strong)',
        boxShadow: 'var(--shadow-modal)',
        backdropFilter: 'blur(22px) saturate(1.4)',
        WebkitBackdropFilter: 'blur(22px) saturate(1.4)',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        cursor: 'grab',
      }}
    >
      {/* 四边与右下角隐形缩放热区 */}
      <div onMouseDown={(e) => beginOp('resize-t', e, 'ns-resize')} style={{ position: 'absolute', top: 0, left: 14, right: 14, height: 5, cursor: 'ns-resize', zIndex: 12 }} />
      <div onMouseDown={(e) => beginOp('resize-b', e, 'ns-resize')} style={{ position: 'absolute', bottom: 0, left: 14, right: 14, height: 5, cursor: 'ns-resize', zIndex: 12 }} />
      <div onMouseDown={(e) => beginOp('resize-l', e, 'ew-resize')} style={{ position: 'absolute', left: 0, top: 14, bottom: 14, width: 6, cursor: 'ew-resize', zIndex: 12 }} />
      <div onMouseDown={(e) => beginOp('resize-r', e, 'ew-resize')} style={{ position: 'absolute', right: 0, top: 14, bottom: 14, width: 6, cursor: 'ew-resize', zIndex: 12 }} />
      <div onMouseDown={(e) => beginOp('resize-br', e, 'nwse-resize')} style={{ position: 'absolute', right: 0, bottom: 0, width: 14, height: 14, cursor: 'nwse-resize', zIndex: 14 }} />

      {/* 顶部隐形空白边缘拖动带（无可见顶栏） */}
      <div
        onMouseDown={(e) => beginOp('drag', e, 'grabbing')}
        style={{ height: 10, flexShrink: 0, cursor: 'grab' }}
      />

      <div style={{ flex: 1, minHeight: 0, position: 'relative' }}>
        <TranscriptPane compact onExpand={onExpand} />
      </div>
    </aside>
  );
};
