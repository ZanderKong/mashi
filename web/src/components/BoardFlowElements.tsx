import React, { memo, useEffect, useRef } from 'react';
import {
  BaseEdge,
  EdgeLabelRenderer,
  Handle,
  Position,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import { MessageSquare } from 'lucide-react';
import type { BoardStickerDef, BoardStickerDisplay } from '../types/meeting';
import { getStickerIcon } from '../utils/boardStickers';

export interface TapeFlowNodeData extends Record<string, unknown> {
  text: string;
  depth: number;
  isRoot: boolean;
  isComment: boolean;
  isGuidedRegion: boolean;
  speakerName?: string;
  showSpeaker: boolean;
  stickerDef?: BoardStickerDef;
  stickerDisplay: BoardStickerDisplay;
  hasChildren: boolean;
  childCount: number;
  collapsed: boolean;
  dimmed: boolean;
  isSelected: boolean;
  isDropTarget: boolean;
  isEditing: boolean;
  editingDraft: string;
  fontSize: number;
  metaSize: number;
  radius: number;
  strokeWidth: number;
  onToggleCollapse: (id: string) => void;
  onStartEdit: (id: string, text: string) => void;
  onChangeDraft: (val: string) => void;
  onCommitEdit: (id: string) => void;
  onCancelEdit: () => void;
  onContextMenu: (e: React.MouseEvent, id: string) => void;
}

export type TapeFlowNode = Node<TapeFlowNodeData, 'tapeNode'>;

export interface TapeEdgeData extends Record<string, unknown> {
  label?: string;
  gutterX?: number;
  gutterOffset?: number;
  dimmed?: boolean;
  highlighted?: boolean;
  isEditingLabel?: boolean;
  editingDraft?: string;
  onStartEditLabel?: (edgeId: string, current: string) => void;
  onChangeLabelDraft?: (val: string) => void;
  onCommitLabel?: (edgeId: string) => void;
  onCancelLabel?: () => void;
}

export type TapeFlowEdge = Edge<TapeEdgeData, 'treeOrthogonal' | 'assocOrthogonal'>;

/**
 * Custom React Flow node preserving Tape's minimalist card typography,
 * corner-centered opaque sticker, borderless inline editing, and right-center handle.
 */
export const TapeBoardNode = memo(function TapeBoardNode({ id, data }: NodeProps<TapeFlowNode>) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (data.isEditing && textareaRef.current) {
      const el = textareaRef.current;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
      el.style.height = 'auto';
      el.style.height = `${el.scrollHeight}px`;
    }
  }, [data.isEditing]);

  const stickerDef = data.stickerDef;
  const StickerIcon = stickerDef ? getStickerIcon(stickerDef.icon) : null;
  const showStickerIcon = data.stickerDisplay !== 'text';
  const showStickerText = data.stickerDisplay !== 'icon';

  return (
    <div
      className="tape-rf-node"
      data-root={data.isRoot ? 'true' : undefined}
      data-comment={data.isComment ? 'true' : undefined}
      data-region={data.isGuidedRegion ? 'true' : undefined}
      data-selected={data.isSelected ? 'true' : undefined}
      data-dimmed={data.dimmed ? 'true' : undefined}
      data-drop-target={data.isDropTarget ? 'true' : undefined}
      style={{
        borderRadius: data.radius,
        borderWidth: data.isSelected ? Math.max(1.5, data.strokeWidth) : data.strokeWidth,
        fontSize: data.isRoot ? data.fontSize * 1.04 : data.fontSize,
      }}
      onDoubleClick={(e) => {
        e.stopPropagation();
        data.onStartEdit(id, data.text);
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        data.onContextMenu(e, id);
      }}
    >
      {/* Hidden handles for crisp vertical-orthogonal tree trunk (bottom-left -> child left-center) */}
      <Handle
        id="tree-in"
        type="target"
        position={Position.Left}
        className="tape-rf-handle-hidden"
        isConnectable={false}
      />
      <Handle
        id="tree-out"
        type="source"
        position={Position.Bottom}
        className="tape-rf-handle-hidden"
        style={{ left: 18 }}
        isConnectable={false}
      />

      {/* Single right-center handle in ConnectionMode.Loose: preserves exact drag direction A -> B */}
      <Handle
        id="assoc"
        type="source"
        position={Position.Right}
        className="tape-rf-handle-assoc"
        title="拖拽至另一节点右侧圆点建立指向连线"
      />

      {/* Corner-centered opaque sticker badge */}
      {stickerDef && StickerIcon && (
        <span
          className="tape-rf-sticker"
          data-icon-only={!showStickerText ? 'true' : undefined}
          style={{ backgroundColor: stickerDef.color }}
          title={stickerDef.label}
        >
          {showStickerIcon && <StickerIcon size={showStickerText ? 11 : 12} strokeWidth={2.4} aria-hidden="true" />}
          {showStickerText && <span>{stickerDef.label}</span>}
        </span>
      )}

      {/* Node body: borderless inline editor when editing, clean readable text otherwise */}
      {data.isEditing ? (
        <textarea
          ref={textareaRef}
          className="tape-rf-editor nodrag nopan nowheel"
          rows={1}
          value={data.editingDraft}
          onChange={(e) => {
            data.onChangeDraft(e.target.value);
            e.currentTarget.style.height = 'auto';
            e.currentTarget.style.height = `${e.currentTarget.scrollHeight}px`;
          }}
          onBlur={() => data.onCommitEdit(id)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              data.onCommitEdit(id);
            } else if (e.key === 'Escape') {
              e.preventDefault();
              data.onCancelEdit();
            }
          }}
        />
      ) : (
        <div className="tape-rf-text">{data.text}</div>
      )}

      {/* Subtle metadata footer (speaker display name or comment icon) */}
      {!data.isRoot && ((data.showSpeaker && data.speakerName) || data.isComment) && (
        <div className="tape-rf-meta" style={{ fontSize: data.metaSize }}>
          {data.isComment && <MessageSquare size={11} strokeWidth={2} aria-hidden="true" />}
          <span>{data.isComment ? '评论备注' : data.speakerName}</span>
        </div>
      )}

      {/* Trunk collapse/expand toggle aligned right on the vertical trunk x=18 */}
      {data.hasChildren && (
        <button
          type="button"
          className="tape-rf-collapse-btn nodrag nopan"
          aria-label={data.collapsed ? `展开 ${data.childCount} 个子节点` : '收起子节点'}
          title={data.collapsed ? `展开 ${data.childCount} 个子节点` : '收起子节点'}
          onClick={(e) => {
            e.stopPropagation();
            data.onToggleCollapse(id);
          }}
        >
          {data.collapsed ? `+${data.childCount}` : '−'}
        </button>
      )}
    </div>
  );
});

/**
 * Pure 90-degree vertical trunk -> horizontal branch edge (matches Reference Image 2).
 */
export const TreeOrthogonalEdge = memo(function TreeOrthogonalEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  data,
}: EdgeProps<TapeFlowEdge>) {
  const sx = Math.round(sourceX);
  const sy = Math.round(sourceY);
  const tx = Math.round(targetX);
  const ty = Math.round(targetY);
  const d = `M ${sx} ${sy} L ${sx} ${ty} L ${tx} ${ty}`;

  return (
    <BaseEdge
      id={id}
      path={d}
      style={{
        stroke: data?.highlighted ? 'var(--accent-brick)' : 'var(--board-edge)',
        strokeWidth: data?.highlighted ? 2 : 1.5,
        opacity: data?.dimmed ? 0.2 : 1,
        transition: 'stroke 120ms ease, opacity 140ms ease',
      }}
    />
  );
});

/**
 * Custom association edge: ALWAYS connects right-center -> right-center via clean 90° orthogonal gutter.
 */
export const AssocOrthogonalEdge = memo(function AssocOrthogonalEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  selected,
  markerEnd,
  data,
}: EdgeProps<TapeFlowEdge>) {
  const sx = Math.round(sourceX);
  const sy = Math.round(sourceY);
  const tx = Math.round(targetX);
  const ty = Math.round(targetY);
  const baseRight = Math.max(sx, tx, data?.gutterX ?? Math.max(sx, tx));
  const gutter = Math.round(baseRight + 28 + (data?.gutterOffset ?? 0));
  const d = `M ${sx} ${sy} L ${gutter} ${sy} L ${gutter} ${ty} L ${tx + 4} ${ty}`;
  const labelX = gutter;
  const labelY = Math.round((sy + ty) / 2);

  return (
    <>
      <BaseEdge
        id={id}
        path={d}
        markerEnd={markerEnd}
        interactionWidth={16}
        style={{
          stroke: selected || data?.highlighted ? 'var(--accent-brick)' : 'var(--ink-faint)',
          strokeWidth: selected || data?.highlighted ? 1.5 : 1.15,
          strokeDasharray: selected || data?.highlighted ? '4 3' : '4 4',
          opacity: data?.dimmed ? 0.16 : selected || data?.highlighted ? 0.92 : 0.62,
        }}
      />
      {(data?.label || data?.isEditingLabel || selected) && (
        <EdgeLabelRenderer>
          <div
            className="tape-rf-edge-label nodrag nopan"
            style={{
              transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
            }}
            onDoubleClick={(e) => {
              e.stopPropagation();
              data?.onStartEditLabel?.(id, data?.label ?? '');
            }}
          >
            {data?.isEditingLabel ? (
              <input
                autoFocus
                className="tape-rf-edge-input"
                value={data.editingDraft ?? ''}
                placeholder="输入连线关系…"
                onChange={(e) => data.onChangeLabelDraft?.(e.target.value)}
                onBlur={() => data.onCommitLabel?.(id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    data.onCommitLabel?.(id);
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    data.onCancelLabel?.();
                  }
                }}
              />
            ) : (
              <button
                type="button"
                className="tape-rf-edge-pill"
                data-empty={!data?.label ? 'true' : undefined}
                onClick={(e) => {
                  e.stopPropagation();
                  data?.onStartEditLabel?.(id, data?.label ?? '');
                }}
              >
                {data?.label || '添加说明'}
              </button>
            )}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
});

export const TAPE_NODE_TYPES = {
  tapeNode: TapeBoardNode,
};

export const TAPE_EDGE_TYPES = {
  treeOrthogonal: TreeOrthogonalEdge,
  assocOrthogonal: AssocOrthogonalEdge,
};
