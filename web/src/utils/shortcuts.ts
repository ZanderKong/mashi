export interface ShortcutSpec {
  code: string;
  meta?: boolean;
  ctrl?: boolean;
  alt?: boolean;
  shift?: boolean;
}

export type ShortcutAction = 'prompt' | 'toggleRecord' | 'search';
export type ShortcutBindings = Partial<Record<ShortcutAction, ShortcutSpec>>;

export const DEFAULT_SHORTCUTS: Record<ShortcutAction, ShortcutSpec> = {
  prompt: { code: 'Space', alt: true },
  toggleRecord: { code: 'Space', meta: true, shift: true },
  search: { code: 'KeyF', meta: true },
};

export function getShortcut(bindings: ShortcutBindings | undefined, action: ShortcutAction): ShortcutSpec {
  return bindings?.[action] ?? DEFAULT_SHORTCUTS[action];
}

export function matchesShortcut(e: KeyboardEvent, spec: ShortcutSpec): boolean {
  const wantMeta = Boolean(spec.meta);
  const wantCtrl = Boolean(spec.ctrl);
  const wantAlt = Boolean(spec.alt);
  const wantShift = Boolean(spec.shift);
  const metaOrCtrlMatch = wantMeta
    ? (e.metaKey || e.ctrlKey) && !wantCtrl
    : e.metaKey === wantMeta && e.ctrlKey === wantCtrl;
  const exactModifiers =
    (wantMeta ? e.metaKey || e.ctrlKey : !e.metaKey && e.ctrlKey === wantCtrl) &&
    e.altKey === wantAlt &&
    e.shiftKey === wantShift;
  if (!exactModifiers && !metaOrCtrlMatch) return false;
  if (!exactModifiers) return false;
  return e.code === spec.code;
}

export function captureShortcutEvent(e: KeyboardEvent): ShortcutSpec | null {
  if (['MetaLeft', 'MetaRight', 'ShiftLeft', 'ShiftRight', 'AltLeft', 'AltRight', 'ControlLeft', 'ControlRight'].includes(e.code)) {
    return null;
  }
  if (!e.metaKey && !e.ctrlKey && !e.altKey) return null;
  return {
    code: e.code,
    meta: e.metaKey || undefined,
    ctrl: e.ctrlKey || undefined,
    alt: e.altKey || undefined,
    shift: e.shiftKey || undefined,
  };
}

function prettyKeyCode(code: string): string {
  if (code === 'Space') return 'Space';
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  const map: Record<string, string> = {
    Slash: '/',
    Backslash: '\\',
    Comma: ',',
    Period: '.',
    Semicolon: ';',
    BracketLeft: '[',
    BracketRight: ']',
    Minus: '-',
    Equal: '=',
    Enter: '↵',
    Tab: '⇥',
  };
  return map[code] ?? code;
}

export function formatShortcutDisplay(spec: ShortcutSpec): string {
  const parts: string[] = [];
  if (spec.ctrl) parts.push('⌃');
  if (spec.alt) parts.push('⌥');
  if (spec.shift) parts.push('⇧');
  if (spec.meta) parts.push('⌘');
  parts.push(prettyKeyCode(spec.code));
  return parts.join(' ');
}
