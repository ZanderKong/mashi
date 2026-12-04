import { boardChildren, type MeetingNode } from './meetingBoard';

export interface NodeLayoutBox {
  x: number;
  y: number;
  width: number;
  height: number;
  depth: number;
  rootId: string;
}

export interface TreeLayoutResult {
  boxes: Map<string, NodeLayoutBox>;
  treeOrigins: Map<string, { x: number; y: number; width: number; height: number }>;
  visibleIds: Set<string>;
}

const ORIGIN_X = 48;
const ORIGIN_Y = 48;
const INDENT_X = 44;
const ROW_GAP_Y = 16;
const TREE_GAP_X = 112;

/**
 * Estimate a CJK-aware card width & height before React Flow reports DOM `measured` dimensions.
 * Once React Flow measures the real rendered node size, the exact `measuredHeights` take over.
 */
export function estimateNodeSize(
  node: MeetingNode,
  depth: number,
  fontSize: number,
  measured?: { width?: number; height?: number },
  showSpeaker = true
): { width: number; height: number } {
  const isRoot = depth === 0;
  const maxWidth = isRoot ? 260 : 256;
  const minWidth = isRoot ? 136 : 156;
  const textFont = isRoot ? fontSize * 1.04 : fontSize;
  const lineHeight = Math.round(textFont * 1.48);

  if (measured?.width && measured?.height && measured.width > 20 && measured.height > 20) {
    return { width: Math.ceil(measured.width), height: Math.ceil(measured.height) };
  }

  // Approximate visual character width (CJK ~ 1em, ASCII ~ 0.56em)
  const lines = (node.text || '未命名').split('\n');
  let maxLineUnits = 0;
  for (const line of lines) {
    let units = 0;
    for (const ch of line) {
      units += ch.charCodeAt(0) > 127 ? 1 : 0.58;
    }
    if (units > maxLineUnits) maxLineUnits = units;
  }

  const paddingX = isRoot ? 32 : 28;
  const width = Math.ceil(Math.min(maxWidth, Math.max(minWidth, maxLineUnits * textFont + paddingX)));
  const charsPerLine = Math.max(6, (width - paddingX) / textFont);
  let totalLines = 0;
  for (const line of lines) {
    let units = 0;
    for (const ch of line) units += ch.charCodeAt(0) > 127 ? 1 : 0.58;
    totalLines += Math.max(1, Math.ceil(units / charsPerLine));
  }

  const hasMeta = !isRoot && Boolean((showSpeaker && node.speakerId) || node.isComment);
  const metaHeight = hasMeta ? Math.round(fontSize * 1.35) + 4 : 0;
  const paddingY = isRoot ? 20 : 18;
  const height = Math.ceil(Math.max(isRoot ? 42 : 40, totalLines * lineHeight + metaHeight + paddingY));
  return { width, height };
}

/**
 * Deterministic vertical-orthogonal multi-tree layout:
 * - Each root discussion topic grows strictly downward (indenting children by INDENT_X per depth).
 * - Distinct topic trees sit side-by-side horizontally with generous TREE_GAP_X breathing room.
 */
export function layoutVerticalTrees(
  nodes: MeetingNode[],
  collapsedIds: Set<string>,
  fontSize: number,
  measuredSizes: Map<string, { width: number; height: number }>,
  treeGapX = TREE_GAP_X,
  showSpeaker = true
): TreeLayoutResult {
  const childrenMap = boardChildren(nodes);
  const roots = childrenMap.get(null) ?? [];
  const boxes = new Map<string, NodeLayoutBox>();
  const treeOrigins = new Map<string, { x: number; y: number; width: number; height: number }>();
  const visibleIds = new Set<string>();

  let treeCursorX = ORIGIN_X;

  for (const root of roots) {
    const startX = treeCursorX;
    let cursorY = ORIGIN_Y;
    let maxRight = startX + 160;
    const visited = new Set<string>();

    const visit = (node: MeetingNode, depth: number) => {
      if (visited.has(node.id)) return;
      visited.add(node.id);
      visibleIds.add(node.id);

      const x = startX + depth * INDENT_X;
      const y = cursorY;
      const size = estimateNodeSize(node, depth, fontSize, measuredSizes.get(node.id), showSpeaker);
      boxes.set(node.id, { x, y, width: size.width, height: size.height, depth, rootId: root.id });
      if (x + size.width > maxRight) maxRight = x + size.width;

      cursorY += size.height + ROW_GAP_Y;

      if (!collapsedIds.has(node.id)) {
        for (const child of childrenMap.get(node.id) ?? []) {
          visit(child, depth + 1);
        }
      }
    };

    visit(root, 0);

    const treeWidth = Math.max(220, maxRight - startX);
    const treeHeight = Math.max(60, cursorY - ORIGIN_Y);
    treeOrigins.set(root.id, { x: startX, y: ORIGIN_Y, width: treeWidth, height: treeHeight });
    treeCursorX = startX + treeWidth + Math.max(40, treeGapX);
  }

  return { boxes, treeOrigins, visibleIds };
}
