import React, { useEffect, useState } from 'react';
import { useMeetingStore } from '../store/useMeetingStore';

interface LineCoords {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/**
 * 极浅跨栏虚线指引：
 * 从右侧选中的大纲节点左侧边缘，平滑连向左侧高亮原话的右侧中心。
 * 随滚动与窗口变化实时微调，移出视野自动隐藏，零交互阻挡。
 */
export const CrossPaneConnector: React.FC = () => {
  const activeLinkAnchor = useMeetingStore((s) => s.activeLinkAnchor);
  const locateRequestNonce = useMeetingStore((s) => s.locateRequestNonce);
  const [coords, setCoords] = useState<LineCoords | null>(null);

  useEffect(() => {
    if (!activeLinkAnchor) {
      setCoords(null);
      return;
    }

    let rafId = 0;

    const compute = () => {
      const target = document.querySelector<HTMLElement>(
        `[data-segment-id="${activeLinkAnchor.segmentId}"]`
      );
      if (!target) {
        setCoords(null);
        return;
      }
      const rect = target.getBoundingClientRect();
      // 段落滑出可视区域时隐藏虚线
      if (rect.bottom < 20 || rect.top > window.innerHeight - 20) {
        setCoords(null);
        return;
      }
      const leftEdgeX = rect.right + 2;
      const leftMidY = rect.top + rect.height / 2;

      // 优先实时测量右侧大纲节点的当前 DOM 坐标，避免拖拽分栏或编辑文本后端点漂移
      let boardX = activeLinkAnchor.boardClientX;
      let boardY = activeLinkAnchor.boardClientY;
      if (activeLinkAnchor.nodeKey) {
        const boardEl = document.querySelector<HTMLElement>(
          `[data-board-node-id="${CSS.escape(activeLinkAnchor.nodeKey)}"]`
        );
        if (boardEl) {
          const bRect = boardEl.getBoundingClientRect();
          if (bRect.bottom < 10 || bRect.top > window.innerHeight - 10) {
            setCoords(null);
            return;
          }
          boardX = Math.round(bRect.left - 4);
          boardY = Math.round(bRect.top + bRect.height / 2);
        }
      }

      if (boardX <= leftEdgeX + 8) {
        setCoords(null);
        return;
      }

      setCoords({
        x1: leftEdgeX,
        y1: leftMidY,
        x2: boardX,
        y2: boardY,
      });
    };

    const scheduleCompute = () => {
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(compute);
    };

    compute();
    // 滚动动画期间持续刷新几帧确保平滑跟随
    const t1 = window.setTimeout(compute, 160);
    const t2 = window.setTimeout(compute, 380);
    const t3 = window.setTimeout(compute, 650);

    window.addEventListener('scroll', scheduleCompute, true);
    window.addEventListener('resize', scheduleCompute);

    return () => {
      cancelAnimationFrame(rafId);
      window.clearTimeout(t1);
      window.clearTimeout(t2);
      window.clearTimeout(t3);
      window.removeEventListener('scroll', scheduleCompute, true);
      window.removeEventListener('resize', scheduleCompute);
    };
  }, [activeLinkAnchor, locateRequestNonce]);

  if (!coords) return null;

  const dx = coords.x2 - coords.x1;
  const bend = Math.min(120, Math.max(40, dx * 0.42));
  const pathD = `M ${coords.x1} ${coords.y1} C ${coords.x1 + bend} ${coords.y1}, ${coords.x2 - bend} ${coords.y2}, ${coords.x2} ${coords.y2}`;

  return (
    <svg
      aria-hidden="true"
      style={{
        position: 'fixed',
        inset: 0,
        width: '100vw',
        height: '100vh',
        pointerEvents: 'none',
        zIndex: 22,
      }}
    >
      <path
        d={pathD}
        fill="none"
        stroke="var(--accent-brick)"
        strokeOpacity="0.45"
        strokeWidth="1.5"
        strokeDasharray="4 4"
        strokeLinecap="round"
      />
      <circle cx={coords.x1} cy={coords.y1} r="3" fill="var(--accent-brick)" fillOpacity="0.65" />
      <circle cx={coords.x2} cy={coords.y2} r="3" fill="var(--accent-brick)" fillOpacity="0.65" />
    </svg>
  );
};
