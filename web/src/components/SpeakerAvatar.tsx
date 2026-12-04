import React from 'react';

export type GeometricShape = 'circle' | 'square' | 'triangle' | 'diamond' | 'hexagon';

export interface GeometricToken {
  shape: GeometricShape;
  color: string;
  softBg: string;
}

/**
 * 几何形状 × 低饱和杂志色组合池（用于高辨识度区分不同发言人）
 */
export const SPEAKER_GEOMETRY_POOL: Record<string, GeometricToken> = {
  geo_circle_brick: { shape: 'circle', color: '#B64D3E', softBg: '#FDF3F1' },
  geo_square_sage: { shape: 'square', color: '#2E6B56', softBg: '#EEF6F2' },
  geo_triangle_slate: { shape: 'triangle', color: '#3E5C76', softBg: '#EFF4F8' },
  geo_diamond_amber: { shape: 'diamond', color: '#B57322', softBg: '#FCF5EA' },
  geo_hexagon_plum: { shape: 'hexagon', color: '#7A4E6D', softBg: '#F7F0F5' },
  geo_circle_teal: { shape: 'circle', color: '#2E707A', softBg: '#EEF6F7' },
  geo_square_olive: { shape: 'square', color: '#6E7333', softBg: '#F5F6EC' },
  geo_triangle_terracotta: { shape: 'triangle', color: '#A85C43', softBg: '#FBF2EE' },
  geo_neutral: { shape: 'circle', color: '#8E8880', softBg: '#F3EFEA' },
};

export const GEOMETRY_ORDER = [
  'geo_circle_brick',
  'geo_square_sage',
  'geo_triangle_slate',
  'geo_diamond_amber',
  'geo_hexagon_plum',
  'geo_circle_teal',
  'geo_square_olive',
  'geo_triangle_terracotta',
];

interface SpeakerAvatarProps {
  avatarId: string;
  size?: number;
  active?: boolean;
  uncertain?: boolean;
  label?: string;
}

export const SpeakerAvatar: React.FC<SpeakerAvatarProps> = ({
  avatarId,
  size = 28,
  active = false,
  uncertain = false,
  label,
}) => {
  const token = SPEAKER_GEOMETRY_POOL[avatarId] ?? SPEAKER_GEOMETRY_POOL.geo_neutral;
  const fillColor = uncertain ? 'none' : token.color;
  const strokeColor = uncertain ? '#8E8880' : token.color;
  const dash = uncertain ? '3 2' : undefined;

  const renderShape = () => {
    switch (token.shape) {
      case 'square':
        return (
          <rect
            x="6.5"
            y="6.5"
            width="15"
            height="15"
            rx="3.2"
            fill={fillColor}
            stroke={strokeColor}
            strokeWidth="1.8"
            strokeDasharray={dash}
          />
        );
      case 'triangle':
        return (
          <path
            d="M14 5.8 L22.2 20.6 Q22.7 21.5 21.6 21.5 L6.4 21.5 Q5.3 21.5 5.8 20.6 Z"
            fill={fillColor}
            stroke={strokeColor}
            strokeWidth="1.8"
            strokeLinejoin="round"
            strokeDasharray={dash}
          />
        );
      case 'diamond':
        return (
          <path
            d="M14 5.2 L22.8 14 L14 22.8 L5.2 14 Z"
            fill={fillColor}
            stroke={strokeColor}
            strokeWidth="1.8"
            strokeLinejoin="round"
            strokeDasharray={dash}
          />
        );
      case 'hexagon':
        return (
          <path
            d="M14 5.2 L21.6 9.6 L21.6 18.4 L14 22.8 L6.4 18.4 L6.4 9.6 Z"
            fill={fillColor}
            stroke={strokeColor}
            strokeWidth="1.8"
            strokeLinejoin="round"
            strokeDasharray={dash}
          />
        );
      case 'circle':
      default:
        return (
          <circle
            cx="14"
            cy="14"
            r="7.8"
            fill={fillColor}
            stroke={strokeColor}
            strokeWidth="1.8"
            strokeDasharray={dash}
          />
        );
    }
  };

  return (
    <span
      className={active ? 'speaker-avatar-active' : undefined}
      title={label}
      style={{
        width: size,
        height: size,
        borderRadius: '50%',
        backgroundColor: active ? token.softBg : 'transparent',
        boxShadow: active ? `0 0 0 1.5px ${token.color}` : 'none',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
        position: 'relative',
      }}
    >
      <svg width={size * 0.86} height={size * 0.86} viewBox="0 0 28 28" aria-hidden="true">
        {renderShape()}
      </svg>
    </span>
  );
};
