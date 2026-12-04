import { useEffect, useState } from 'react';

export function FontSizeControl({
  label,
  size,
  limits: [min, max],
  onChange,
}: {
  label: string;
  size: number;
  limits: readonly [number, number];
  onChange: (value: number) => void;
}) {
  const value = Math.round(size);
  const [draft, setDraft] = useState(String(value));

  useEffect(() => {
    setDraft(String(value));
  }, [value]);

  function commit(next: number) {
    if (Number.isFinite(next)) {
      const clamped = Math.max(min, Math.min(max, Math.round(next)));
      onChange(clamped);
      setDraft(String(clamped));
    } else {
      setDraft(String(value));
    }
  }

  return (
    <div className="tape-settings-row">
      <span className="tape-settings-row-label">{label}</span>
      <div className="tape-swiss-stepper" role="group" aria-label={`${label}字号`}>
        <button
          type="button"
          aria-label={`减小${label}字号`}
          disabled={value <= min}
          onClick={() => commit(value - 1)}
        >
          −
        </button>
        <label className="tape-swiss-stepper-val tabular-nums">
          <input
            type="text"
            inputMode="numeric"
            className="tape-swiss-stepper-input"
            aria-label={`${label}字号数值`}
            value={draft}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => commit(parseFloat(draft))}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                commit(parseFloat(draft));
                e.currentTarget.blur();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                setDraft(String(value));
                e.currentTarget.blur();
              }
            }}
          />
          <span className="tape-swiss-stepper-unit">px</span>
        </label>
        <button
          type="button"
          aria-label={`增大${label}字号`}
          disabled={value >= max}
          onClick={() => commit(value + 1)}
        >
          +
        </button>
      </div>
    </div>
  );
}
