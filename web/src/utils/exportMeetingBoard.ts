import { layoutMeetingBoard, nodeSticker, stickers, visibleBoard } from './meetingBoard';
import type { MeetingEdge, MeetingNode } from './meetingBoard';
import type { TranscriptSegment } from '../types/meeting';

export async function renderMeetingBoard(
  nodes: MeetingNode[], edges: MeetingEdge[], segments: TranscriptSegment[],
  includePrivate: boolean, font: number,
): Promise<Blob> {
  const visible = visibleBoard(nodes, includePrivate);
  const layout = layoutMeetingBoard(visible, new Set(), font);
  const canvas = document.createElement('canvas');
  const scale = Math.min(2, 16000 / layout.width, 16000 / layout.height, Math.sqrt(64_000_000 / (layout.width * layout.height)));
  canvas.width = Math.ceil(layout.width * scale);
  canvas.height = Math.ceil(layout.height * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法绘制白板');
  ctx.scale(scale, scale);
  ctx.fillStyle = '#FAFAFA';
  ctx.fillRect(0, 0, layout.width, layout.height);
  ctx.strokeStyle = '#D4D4D8';
  ctx.lineWidth = 1.5;
  const relationships = visible.flatMap((node) => node.parentId
    ? [{ from: node.parentId, to: node.id, label: node.parentLabel ?? '', dashed: false }] : []);
  const customLines = edges.map((e) => ({ ...e, dashed: true }));
  for (const line of [...relationships, ...customLines]) {
    const from = layout.positions.get(line.from);
    const to = layout.positions.get(line.to);
    if (!from || !to) continue;
    const sx = from.x + from.width;
    const sy = from.y + from.height / 2;
    const ey = to.y + to.height / 2;
    const mid = (sx + to.x) / 2;
    ctx.save();
    ctx.strokeStyle = line.dashed ? '#71717A' : '#D4D4D8';
    if (line.dashed) ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(sx, sy);
    ctx.bezierCurveTo(mid, sy, mid, ey, to.x, ey);
    ctx.stroke();
    ctx.restore();
    if (line.label) {
      ctx.font = '500 11.5px -apple-system, BlinkMacSystemFont, sans-serif';
      const tw = ctx.measureText(line.label).width;
      const lx = mid;
      const ly = (sy + ey) / 2;
      ctx.fillStyle = '#FFFFFF';
      ctx.beginPath();
      ctx.roundRect(lx - tw / 2 - 7, ly - 10, tw + 14, 20, 6);
      ctx.fill();
      ctx.strokeStyle = '#E4E4E7';
      ctx.stroke();
      ctx.fillStyle = '#3F3F46';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(line.label, lx, ly);
      ctx.textAlign = 'start';
      ctx.textBaseline = 'top';
    }
  }
  const stickerColors: Record<string, { bg: string; text: string }> = {
    confirmed: { bg: '#ECFDF5', text: '#047857' },
    todo: { bg: '#EFF6FF', text: '#1D4ED8' },
    uncertain: { bg: '#FFFBEB', text: '#B45309' },
  };
  for (const node of visible) {
    const bounds = layout.positions.get(node.id);
    if (!bounds) continue;
    const isRoot = !node.parentId;
    ctx.beginPath();
    ctx.roundRect(bounds.x, bounds.y, bounds.width, bounds.height, 10);
    ctx.fillStyle = node.isComment ? '#F4F4F5' : '#FFFFFF';
    ctx.fill();
    ctx.strokeStyle = isRoot ? '#18181B' : '#E4E4E7';
    ctx.lineWidth = isRoot ? 1.5 : 1;
    ctx.stroke();
    ctx.fillStyle = node.isComment ? '#52525B' : '#18181B';
    ctx.font = `${isRoot ? '600' : '400'} ${font}px -apple-system, BlinkMacSystemFont, sans-serif`;
    ctx.textBaseline = 'top';
    bounds.lines.forEach((line, index) => ctx.fillText(line, bounds.x + 14, bounds.y + 12 + index * layout.lineHeight));
    const sticker = nodeSticker(node, segments);
    if (sticker) {
      const palette = (stickerColors as Record<string, { bg: string; text: string }>)[sticker] ?? { bg: '#F4F4F5', text: '#3F3F46' };
      const label = stickers[sticker] ?? sticker;
      ctx.font = '500 10.5px -apple-system, BlinkMacSystemFont, sans-serif';
      const w = ctx.measureText(label).width + 12;
      ctx.fillStyle = palette.bg;
      ctx.beginPath();
      ctx.roundRect(bounds.x + bounds.width - w - 10, bounds.y + bounds.height - 22, w, 16, 4);
      ctx.fill();
      ctx.fillStyle = palette.text;
      ctx.fillText(label, bounds.x + bounds.width - w - 4, bounds.y + bounds.height - 19);
    }
  }
  return new Promise((resolve, reject) =>
    canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('白板图片生成失败')), 'image/png'));
}
