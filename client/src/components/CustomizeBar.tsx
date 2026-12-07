import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import type {
  CustomizerParam,
  ScadBooleanParam,
  ScadEnumParam,
  ScadNumberParam,
  ScadStringParam,
} from '../lib/scadParams';
import './CustomizeBar.css';

interface CustomizeBarProps {
  params: CustomizerParam[];
  resetKey: number;
  readOnly: boolean;
  canReset: boolean;
  onParamChange: (name: string, nextValue: number | string | boolean) => void;
  onReset: () => void;
}

interface LockedBounds {
  min: number;
  max: number;
  step: number;
}

interface NumberParamRowProps {
  param: ScadNumberParam;
  bounds: LockedBounds;
  onParamChange: (name: string, nextValue: number | string | boolean) => void;
}

interface StringParamRowProps {
  param: ScadStringParam;
  onParamChange: (name: string, nextValue: number | string | boolean) => void;
}

interface BooleanParamRowProps {
  param: ScadBooleanParam;
  onParamChange: (name: string, nextValue: number | string | boolean) => void;
}

interface EnumParamRowProps {
  param: ScadEnumParam;
  onParamChange: (name: string, nextValue: number | string | boolean) => void;
}

function ParamHeader(props: { name: string; comment: string; htmlFor: string }) {
  return (
    <div className="customize-param-header">
      <label className="customize-param-name" htmlFor={props.htmlFor}>
        {props.name}
      </label>
      {props.comment.length > 0 ? (
        <span className="customize-param-comment muted" title={props.comment}>
          {props.comment}
        </span>
      ) : null}
    </div>
  );
}

function NumberParamRow(props: NumberParamRowProps) {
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
      <ParamHeader name={props.param.name} comment={props.param.comment} htmlFor={sliderId} />
      <div className="customize-param-controls">
        <input
          id={sliderId}
          type="range"
          className="customize-param-slider"
          min={props.bounds.min}
          max={props.bounds.max}
          step={props.bounds.step}
          value={props.param.value}
          onChange={handleRangeChange}
        />
        <input
          id={numberId}
          type="number"
          className="customize-param-number"
          aria-label={`${props.param.name} value`}
          step={props.bounds.step}
          value={draftText}
          onChange={handleNumberChange}
          onFocus={handleNumberFocus}
          onBlur={handleNumberBlur}
        />
      </div>
    </div>
  );
}

function StringParamRow(props: StringParamRowProps) {
  const inputId = `scad-param-string-${props.param.name}`;

  function handleTextChange(event: ChangeEvent<HTMLInputElement>): void {
    props.onParamChange(props.param.name, event.target.value);
  }

  return (
    <div className="customize-param-row">
      <ParamHeader name={props.param.name} comment={props.param.comment} htmlFor={inputId} />
      <div className="customize-param-controls">
        <input
          id={inputId}
          type="text"
          className="customize-param-text"
          maxLength={props.param.maxLength}
          value={props.param.value}
          onChange={handleTextChange}
        />
      </div>
    </div>
  );
}

function BooleanParamRow(props: BooleanParamRowProps) {
  const checkboxId = `scad-param-bool-${props.param.name}`;

  function handleCheckboxChange(event: ChangeEvent<HTMLInputElement>): void {
    props.onParamChange(props.param.name, event.target.checked);
  }

  return (
    <div className="customize-param-row">
      <ParamHeader name={props.param.name} comment={props.param.comment} htmlFor={checkboxId} />
      <div className="customize-param-controls">
        <label className="customize-param-bool-wrap" htmlFor={checkboxId}>
          <input
            id={checkboxId}
            type="checkbox"
            className="customize-param-checkbox"
            checked={props.param.value}
            onChange={handleCheckboxChange}
          />
          <span className="customize-param-bool-state">
            {props.param.value ? 'Enabled' : 'Disabled'}
          </span>
        </label>
      </div>
    </div>
  );
}

function EnumParamRow(props: EnumParamRowProps) {
  const selectId = `scad-param-enum-${props.param.name}`;

  let selectedIndex = -1;
  for (const [index, option] of props.param.options.entries()) {
    if (option.value === props.param.value) {
      selectedIndex = index;
      break;
    }
  }

  function handleSelectChange(event: ChangeEvent<HTMLSelectElement>): void {
    const parsedIndex = Number(event.target.value);
    if (
      !Number.isInteger(parsedIndex)
      || parsedIndex < 0
      || parsedIndex >= props.param.options.length
    ) {
      return;
    }
    props.onParamChange(props.param.name, props.param.options[parsedIndex].value);
  }

  return (
    <div className="customize-param-row">
      <ParamHeader name={props.param.name} comment={props.param.comment} htmlFor={selectId} />
      <div className="customize-param-controls">
        <select
          id={selectId}
          className="customize-param-select"
          value={selectedIndex >= 0 ? String(selectedIndex) : '__custom__'}
          onChange={handleSelectChange}
        >
          {selectedIndex < 0 ? (
            <option value="__custom__">{String(props.param.value)}</option>
          ) : null}
          {props.param.options.map((option, index) => (
            <option key={`${props.param.name}-${index}`} value={String(index)}>
              {option.label}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}

export default function CustomizeBar(props: CustomizeBarProps) {
  const [open, setOpen] = useState(true);
  // Lock initial slider bounds per parameter name during live drags so the
  // thumb never jumps when extractCustomizerParams re-derives bounds from the
  // updated value. Cleared whenever the loaded version changes or defaults reset.
  const lockedBoundsRef = useRef<Map<string, LockedBounds>>(new Map());
  const lastResetKeyRef = useRef<number>(props.resetKey);

  if (lastResetKeyRef.current !== props.resetKey) {
    lockedBoundsRef.current = new Map();
    lastResetKeyRef.current = props.resetKey;
  }

  function resolveBounds(param: ScadNumberParam): LockedBounds {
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

  function handleReset(): void {
    lockedBoundsRef.current = new Map();
    props.onReset();
  }

  function renderParamRow(param: CustomizerParam) {
    switch (param.kind) {
      case 'number':
        return (
          <NumberParamRow
            key={param.name}
            param={param}
            bounds={resolveBounds(param)}
            onParamChange={props.onParamChange}
          />
        );
      case 'string':
        return (
          <StringParamRow
            key={param.name}
            param={param}
            onParamChange={props.onParamChange}
          />
        );
      case 'boolean':
        return (
          <BooleanParamRow
            key={param.name}
            param={param}
            onParamChange={props.onParamChange}
          />
        );
      case 'enum':
        return (
          <EnumParamRow
            key={param.name}
            param={param}
            onParamChange={props.onParamChange}
          />
        );
    }
  }

  if (props.params.length === 0) {
    return null;
  }

  const hintText = props.readOnly
    ? 'Previewing custom values — download STL/3MF above, or remix to edit your own copy.'
    : 'Adjust parameters for live 3D preview; click Save as version to keep changes.';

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
        <div className="customize-bar-head-actions">
          {open ? <span className="customize-bar-hint muted">{hintText}</span> : null}
          {props.canReset ? (
            <button
              type="button"
              className="btn btn-ghost customize-bar-reset"
              onClick={handleReset}
            >
              Reset defaults
            </button>
          ) : null}
        </div>
      </div>

      {open ? (
        <div className="customize-bar-grid">
          {props.params.map((param) => renderParamRow(param))}
        </div>
      ) : null}
    </div>
  );
}
