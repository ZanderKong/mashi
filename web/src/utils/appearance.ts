const HEX = /^#[\da-f]{6}$/i;
const black = '#09090b';
const white = '#ffffff';

export function isThemeColor(value?: string): value is string {
  return Boolean(value && HEX.test(value));
}

function channels(color: string) {
  return [1, 3, 5].map((offset) => parseInt(color.slice(offset, offset + 2), 16));
}

function mix(first: string, second: string, amount: number) {
  const to = channels(second);
  return '#' + channels(first).map((value, index) =>
    Math.round(value * (1 - amount) + to[index] * amount).toString(16).padStart(2, '0')
  ).join('');
}

function luminance(color: string) {
  return channels(color).reduce((sum, byte, index) => {
    const srgb = byte / 255;
    const linear = srgb <= .04045 ? srgb / 12.92 : ((srgb + .055) / 1.055) ** 2.4;
    return sum + linear * [.2126, .7152, .0722][index];
  }, 0);
}

function contrast(a: string, b: string) {
  const l1 = luminance(a), l2 = luminance(b);
  return (Math.max(l1, l2) + .05) / (Math.min(l1, l2) + .05);
}

const foreground = (color: string) => contrast(black, color) >= contrast(white, color) ? black : white;

function readable(candidate: string, against: string) {
  const fallback = foreground(against);
  if (contrast(candidate, against) >= 4.5) return candidate;
  for (let step = 1; step < 20; step++) {
    const adjusted = mix(candidate, fallback, step / 20);
    if (contrast(adjusted, against) >= 4.5) return adjusted;
  }
  return fallback;
}

export const BASE_APPEARANCE = {
  light: { background: '#fafafa', surface: '#ffffff', accent: '#2563eb' },
  dark: { background: '#0a0a0c', surface: '#121215', accent: '#60a5fa' },
} as const;

export function customPalette(dark: boolean, background?: string, accent?: string): Record<string, string> {
  const theme = BASE_APPEARANCE[dark ? 'dark' : 'light'];
  const nativePaper = theme.background;
  const nativeCard = theme.surface;
  const paper = isThemeColor(background) ? background : nativePaper;
  const paperInk = foreground(paper);
  const cardTarget = paperInk === black ? white : '#18181b';
  const card = isThemeColor(background) ? mix(paper, cardTarget, dark ? .14 : .45) : nativeCard;
  const baseAccent = isThemeColor(accent) ? accent : theme.accent;
  const ink = readable(mix(paperInk, paper, .04), paper);
  const accentInk = readable(readable(baseAccent, paper), card);
  return {
    '--bg-paper': paper,
    '--bg-card': card,
    '--bg-paper-deep': mix(paper, paperInk, dark ? .03 : .025),
    '--bg-subtle': mix(paper, paperInk, dark ? .06 : .04),
    '--bg-hover': mix(paper, paperInk, dark ? .10 : .07),
    '--field-stroke': mix(card, paperInk, dark ? .16 : .12),
    '--ink-primary': ink,
    '--ink-secondary': readable(mix(ink, paper, .26), card),
    '--ink-muted': readable(mix(ink, paper, .44), card),
    '--ink-faint': readable(mix(ink, paper, .58), card),
    '--ink-on-strong': foreground(accentInk),
    '--ink-on-inverse': foreground(ink),
    '--accent-brick': accentInk,
    '--accent-brick-deep': mix(accentInk, paperInk, .14),
    '--accent-brick-soft': mix(card, accentInk, dark ? .18 : .10),
    '--accent-brick-border': mix(card, accentInk, dark ? .44 : .32),
    '--accent-sage': readable(dark ? '#34d399' : '#059669', card),
    '--accent-sage-soft': mix(card, dark ? '#34d399' : '#059669', dark ? .16 : .10),
    '--border-hairline': mix(paper, paperInk, dark ? .12 : .09),
    '--border-strong': mix(paper, paperInk, dark ? .22 : .18),
    '--board-dot': mix(paper, paperInk, dark ? .14 : .12),
    '--board-edge': mix(paper, paperInk, dark ? .28 : .24),
    '--selection-bg': mix(paper, accentInk, .22),
  };
}
