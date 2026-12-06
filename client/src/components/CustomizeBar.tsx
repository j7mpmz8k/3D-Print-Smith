import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import type { ScadParameter } from '../lib/scadParams';
import './CustomizeBar.css';

interface CustomizeBarProps {
  params: ScadParameter[];
  resetKey: number;
  readOnly: boolean;
  onParamChange: (name: string, nextValue: number) => void;
}

interface LockedBounds {
  min: number;
  max: number;
  step: number;
}

interface CustomizeParamRowProps {
  param: ScadParameter;
  bounds: LockedBounds;
  readOnly: boolean;
  onParamChange: (name: string, nextValue: number) => void;
}

function CustomizeParamRow(props: CustomizeParamRowProps) {
  const [draftText, setDraftText] = useState(String(props.param.value));
  const focusedRef = useRef(false);

  useEffect(() => {
    if (!focusedRef.current) {
      setDraftText(String(props.param.value));
    }
  }, [props.param.value]);

  function handleRangeChange(event: ChangeEvent<HTMLInputElement>): void {
    const parsed = Number(event.target.value);
    if (!Number.isFinite(parsed)) {
      return;
    }
    setDraftText(String(parsed));
    props.onParamChange(props.param.name, parsed);
  }

  function handleNumberChange(event: ChangeEvent<HTMLInputElement>): void {
    const raw = event.target.value;
    setDraftText(raw);
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed === '-' || trimmed === '.' || trimmed === '-.') {
      return;
    }
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) {
      props.onParamChange(props.param.name, parsed);
    }
  }

  function handleNumberFocus(): void {
    focusedRef.current = true;
  }

  function handleNumberBlur(): void {
    focusedRef.current = false;
    setDraftText(String(props.param.value));
  }

  const sliderId = `scad-param-slider-${props.param.name}`;
  const numberId = `scad-param-number-${props.param.name}`;

  return (
    <div className="customize-param-row">
      <div className="customize-param-header">
        <label className="customize-param-name" htmlFor={sliderId}>
          {props.param.name}
        </label>
        {props.param.comment.length > 0 ? (
          <span className="customize-param-comment muted" title={props.param.comment}>
            {props.param.comment}
          </span>
        ) : null}
      </div>
      <div className="customize-param-controls">
        <input
          id={sliderId}
          type="range"
          className="customize-param-slider"
          min={props.bounds.min}
          max={props.bounds.max}
          step={props.bounds.step}
          value={props.param.value}
          disabled={props.readOnly}
          onChange={handleRangeChange}
        />
        <input
          id={numberId}
          type="number"
          className="customize-param-number"
          aria-label={`${props.param.name} value`}
          step={props.bounds.step}
          value={draftText}
          disabled={props.readOnly}
          onChange={handleNumberChange}
          onFocus={handleNumberFocus}
          onBlur={handleNumberBlur}
        />
      </div>
    </div>
  );
}

export default function CustomizeBar(props: CustomizeBarProps) {
  const [open, setOpen] = useState(true);
  // Lock initial slider bounds per parameter name during live drags so the
  // thumb never jumps when extractScadParameters re-derives bounds from the
  // updated value. Cleared whenever the loaded version changes.
  const lockedBoundsRef = useRef<Map<string, LockedBounds>>(new Map());
  const lastResetKeyRef = useRef<number>(props.resetKey);

  if (lastResetKeyRef.current !== props.resetKey) {
    lockedBoundsRef.current = new Map();
    lastResetKeyRef.current = props.resetKey;
  }

  function resolveBounds(param: ScadParameter): LockedBounds {
    const existing = lockedBoundsRef.current.get(param.name);
    if (existing === undefined) {
      const initial: LockedBounds = {
        min: param.min,
        max: param.max,
        step: param.step,
      };
      lockedBoundsRef.current.set(param.name, initial);
      return initial;
    }
    if (param.value < existing.min || param.value > existing.max) {
      const expanded: LockedBounds = {
        min: Math.min(existing.min, param.min, param.value),
        max: Math.max(existing.max, param.max, param.value),
        step: existing.step,
      };
      lockedBoundsRef.current.set(param.name, expanded);
      return expanded;
    }
    return existing;
  }

  if (props.params.length === 0) {
    return null;
  }

  return (
    <div className="customize-bar">
      <div className="customize-bar-head">
        <button
          type="button"
          className="customize-bar-toggle"
          aria-expanded={open}
          onClick={() => setOpen((current) => !current)}
        >
          <span className="customize-bar-chevron" aria-hidden="true">
            {open ? '▾' : '▸'}
          </span>
          <span>{`Customize (${props.params.length})`}</span>
        </button>
        {open && !props.readOnly ? (
          <span className="customize-bar-hint muted">
            Drag sliders for live 3D preview; click Save as version to keep changes.
          </span>
        ) : null}
      </div>

      {open ? (
        <div className="customize-bar-grid">
          {props.params.map((param) => (
            <CustomizeParamRow
              key={param.name}
              param={param}
              bounds={resolveBounds(param)}
              readOnly={props.readOnly}
              onParamChange={props.onParamChange}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}
