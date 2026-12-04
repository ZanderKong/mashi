import { useEffect, useId, useRef, useState } from 'react';
import { Info, TriangleAlert } from 'lucide-react';

export function HelpTip({ label, children, warning = false }: {
  label: string;
  children: string;
  warning?: boolean;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const bubble = useRef<HTMLSpanElement>(null);
  const timer = useRef<number>();
  const [open, setOpen] = useState(false);

  function schedule(next: boolean, delay: number) {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setOpen(next), delay);
  }

  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => {
    const tip = bubble.current;
    const control = trigger.current;
    if (!open || !tip || !control) return;
    tip.showPopover?.();
    const place = () => {
      const anchor = control.getBoundingClientRect();
      const { width, height } = tip.getBoundingClientRect();
      const left = Math.max(10, Math.min(innerWidth - width - 10, anchor.left + (anchor.width - width) / 2));
      const below = anchor.top < height + 15 && anchor.bottom + height + 15 < innerHeight;
      const top = below ? anchor.bottom + 6 : Math.max(8, anchor.top - height - 6);
      tip.style.left = `${left}px`;
      tip.style.top = `${top}px`;
    };
    place();
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !tip.contains(event.target) && !control.contains(event.target)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    };
    addEventListener('resize', place);
    document.addEventListener('scroll', place, true);
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('keydown', escape, true);
    return () => {
      tip.hidePopover?.();
      removeEventListener('resize', place);
      document.removeEventListener('scroll', place, true);
      document.removeEventListener('pointerdown', dismiss, true);
      document.removeEventListener('keydown', escape, true);
    };
  }, [open]);

  return (
    <span className="tape-help">
      <button type="button" ref={trigger} className="tape-help-trigger" data-warning={warning || undefined}
        aria-label={label} aria-expanded={open} aria-controls={id} aria-describedby={id}
        onPointerEnter={() => schedule(true, 140)} onPointerLeave={() => schedule(false, 160)}
        onFocus={(event) => { if (event.currentTarget.matches(':focus-visible')) schedule(true, 0); }}
        onBlur={() => schedule(false, 0)}
        onClick={() => { window.clearTimeout(timer.current); setOpen(true); }}>
        {warning ? <TriangleAlert size={14} aria-hidden="true" /> : <Info size={14} aria-hidden="true" />}
      </button>
      <span id={id} ref={bubble} role="tooltip" className="tape-help-bubble"
        {...{ popover: 'manual' }} data-open={open || undefined}
        onPointerEnter={() => window.clearTimeout(timer.current)}
        onPointerLeave={() => schedule(false, 160)}>{children}</span>
    </span>
  );
}
