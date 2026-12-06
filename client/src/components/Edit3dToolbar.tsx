import { useState } from 'react';
import type { ChangeEvent } from 'react';
import {
  applyScadMirror,
  applyScadPlaneCut,
  applyScadRotate,
  applyScadScale,
} from '../lib/scadTransforms';
import type { PlaneCutKeep, ScadAxis } from '../lib/scadTransforms';
import ErrorBanner from './ErrorBanner';
import './Edit3dToolbar.css';

interface Edit3dToolbarProps {
  currentCode: string;
  modelHeightZ: number;
  rawMinZ: number;
  rawMaxZ: number;
  maxExtent: number;
  islandCount: number;
  editingEnabled: boolean;
  busy: boolean;
  planeCutOpen: boolean;
  planeCutKeep: PlaneCutKeep;
  planeCutZMm: number;
  deleteObjectActive: boolean;
  actionError: string;
  onApplyScadTransform: (nextCode: string, prompt: string) => Promise<void>;
  onTogglePlaneCut: () => void;
  onPlaneCutKeepChange: (keep: PlaneCutKeep) => void;
  onPlaneCutZChange: (zMm: number) => void;
  onToggleDeleteObject: () => void;
}

const AXES: ScadAxis[] = ['x', 'y', 'z'];
const MIN_SCALE_FACTOR = 0.1;
const MAX_SCALE_FACTOR = 10;
const MIN_PLANE_CUT_HEIGHT_MM = 1;
const PLANE_CUT_MARGIN_MM = 0.5;

function formatAxisLabel(axis: ScadAxis): string {
  switch (axis) {
    case 'x':
      return 'X';
    case 'y':
      return 'Y';
    case 'z':
      return 'Z';
  }
}

export default function Edit3dToolbar(props: Edit3dToolbarProps) {
  const [scaleInput, setScaleInput] = useState('1.5');
  const [localError, setLocalError] = useState('');

  const controlsDisabled = !props.editingEnabled || props.busy;
  const canPlaneCut = props.modelHeightZ >= MIN_PLANE_CUT_HEIGHT_MM;
  const minCutZ = PLANE_CUT_MARGIN_MM;
  const maxCutZ = canPlaneCut
    ? Math.max(minCutZ, Number((props.modelHeightZ - PLANE_CUT_MARGIN_MM).toFixed(1)))
    : minCutZ;
  const cutStep = props.modelHeightZ < 10 ? 0.1 : 0.5;
  const clampedCutZ = Math.min(maxCutZ, Math.max(minCutZ, props.planeCutZMm));
  const combinedError = localError.length > 0 ? localError : props.actionError;

  function runTransform(buildCode: () => string, prompt: string): void {
    if (controlsDisabled) {
      return;
    }
    setLocalError('');
    let nextCode: string;
    try {
      nextCode = buildCode();
    } catch (caught) {
      setLocalError(caught instanceof Error ? caught.message : 'Unable to apply 3D edit.');
      return;
    }
    void props.onApplyScadTransform(nextCode, prompt);
  }

  function handleRotate(axis: ScadAxis): void {
    const label = formatAxisLabel(axis);
    runTransform(
      () => applyScadRotate(props.currentCode, axis, 90),
      `Rotated 90° around ${label}`,
    );
  }

  function handleMirror(axis: ScadAxis): void {
    const label = formatAxisLabel(axis);
    runTransform(
      () => applyScadMirror(props.currentCode, axis),
      `Mirrored across ${label}`,
    );
  }

  function handleScaleFactor(factor: number): void {
    if (!Number.isFinite(factor) || factor < MIN_SCALE_FACTOR || factor > MAX_SCALE_FACTOR) {
      setLocalError(`Scale factor must be between ${MIN_SCALE_FACTOR} and ${MAX_SCALE_FACTOR}.`);
      return;
    }
    runTransform(
      () => applyScadScale(props.currentCode, factor, factor, factor),
      `Scaled ${factor}×`,
    );
  }

  function handleApplyScaleInput(): void {
    const parsed = Number(scaleInput.trim());
    handleScaleFactor(parsed);
  }

  function handleScaleInputChange(event: ChangeEvent<HTMLInputElement>): void {
    setScaleInput(event.target.value);
    if (localError.length > 0) {
      setLocalError('');
    }
  }

  function handlePlaneCutSliderChange(event: ChangeEvent<HTMLInputElement>): void {
    const parsed = Number(event.target.value);
    if (Number.isFinite(parsed)) {
      props.onPlaneCutZChange(parsed);
    }
  }

  function handleApplyPlaneCut(): void {
    if (!canPlaneCut) {
      return;
    }
    const keepLabel = props.planeCutKeep === 'above' ? 'above' : 'below';
    runTransform(
      () =>
        applyScadPlaneCut(props.currentCode, props.planeCutKeep, clampedCutZ, {
          minZ: props.rawMinZ,
          maxZ: props.rawMaxZ,
          maxExtent: props.maxExtent,
        }),
      `Plane cut (keep ${keepLabel} ${clampedCutZ.toFixed(1)} mm)`,
    );
  }

  return (
    <div className="edit3d-toolbar" role="region" aria-label="Quick 3D edit tools">
      {combinedError.length > 0 ? <ErrorBanner message={combinedError} /> : null}

      <div className="edit3d-row">
        <div className="edit3d-group">
          <span className="edit3d-label">Rotate 90°</span>
          {AXES.map((axis) => (
            <button
              key={`rot-${axis}`}
              type="button"
              className="btn btn-ghost edit3d-btn"
              disabled={controlsDisabled}
              onClick={() => handleRotate(axis)}
            >
              {`Rot ${formatAxisLabel(axis)}`}
            </button>
          ))}
        </div>

        <div className="edit3d-group">
          <span className="edit3d-label">Mirror</span>
          {AXES.map((axis) => (
            <button
              key={`mirror-${axis}`}
              type="button"
              className="btn btn-ghost edit3d-btn"
              disabled={controlsDisabled}
              onClick={() => handleMirror(axis)}
            >
              {`Mirror ${formatAxisLabel(axis)}`}
            </button>
          ))}
        </div>
      </div>

      <div className="edit3d-row">
        <div className="edit3d-group">
          <span className="edit3d-label">Scale</span>
          <button
            type="button"
            className="btn btn-ghost edit3d-btn"
            disabled={controlsDisabled}
            onClick={() => handleScaleFactor(0.5)}
          >
            0.5×
          </button>
          <button
            type="button"
            className="btn btn-ghost edit3d-btn"
            disabled={controlsDisabled}
            onClick={() => handleScaleFactor(2)}
          >
            2×
          </button>
          <input
            type="number"
            className="edit3d-scale-input"
            aria-label="Scale factor"
            min={MIN_SCALE_FACTOR}
            max={MAX_SCALE_FACTOR}
            step={0.1}
            value={scaleInput}
            disabled={controlsDisabled}
            onChange={handleScaleInputChange}
          />
          <button
            type="button"
            className="btn btn-primary edit3d-btn"
            disabled={controlsDisabled}
            onClick={handleApplyScaleInput}
          >
            Apply
          </button>
        </div>

        <div className="edit3d-group">
          <button
            type="button"
            className={
              props.planeCutOpen
                ? 'btn btn-ghost edit3d-btn edit3d-btn-active'
                : 'btn btn-ghost edit3d-btn'
            }
            aria-pressed={props.planeCutOpen}
            disabled={controlsDisabled}
            onClick={props.onTogglePlaneCut}
          >
            Plane Cut
          </button>
          <button
            type="button"
            className={
              props.deleteObjectActive
                ? 'btn btn-ghost edit3d-btn edit3d-btn-danger-active'
                : 'btn btn-ghost edit3d-btn'
            }
            aria-pressed={props.deleteObjectActive}
            disabled={controlsDisabled || props.islandCount <= 1}
            onClick={props.onToggleDeleteObject}
          >
            Delete Object
          </button>
          {props.islandCount > 1 ? (
            <span className="edit3d-island-badge">{`${props.islandCount} objects detected`}</span>
          ) : (
            <span className="edit3d-hint muted">
              Single solid (1 object) — use Plane Cut or Laser Pointer.
            </span>
          )}
        </div>
      </div>

      {props.deleteObjectActive && props.islandCount > 1 ? (
        <p className="edit3d-subbar edit3d-hint">
          Hover a separate object in the 3D view and click it to delete it as a new version.
        </p>
      ) : null}

      {props.planeCutOpen ? (
        <div className="edit3d-subbar">
          {canPlaneCut ? (
            <>
              <div className="edit3d-group">
                <button
                  type="button"
                  className={
                    props.planeCutKeep === 'above'
                      ? 'btn btn-ghost edit3d-btn edit3d-btn-active'
                      : 'btn btn-ghost edit3d-btn'
                  }
                  aria-pressed={props.planeCutKeep === 'above'}
                  disabled={controlsDisabled}
                  onClick={() => props.onPlaneCutKeepChange('above')}
                >
                  Keep Above
                </button>
                <button
                  type="button"
                  className={
                    props.planeCutKeep === 'below'
                      ? 'btn btn-ghost edit3d-btn edit3d-btn-active'
                      : 'btn btn-ghost edit3d-btn'
                  }
                  aria-pressed={props.planeCutKeep === 'below'}
                  disabled={controlsDisabled}
                  onClick={() => props.onPlaneCutKeepChange('below')}
                >
                  Keep Below
                </button>
              </div>
              <label className="edit3d-cut-slider-wrap">
                <span className="edit3d-label">Cut Z</span>
                <input
                  type="range"
                  className="edit3d-cut-slider"
                  min={minCutZ}
                  max={maxCutZ}
                  step={cutStep}
                  value={clampedCutZ}
                  disabled={controlsDisabled}
                  onChange={handlePlaneCutSliderChange}
                />
                <span className="edit3d-cut-readout">
                  {`${clampedCutZ.toFixed(1)} / ${props.modelHeightZ.toFixed(1)} mm`}
                </span>
              </label>
              <button
                type="button"
                className="btn btn-primary edit3d-btn"
                disabled={controlsDisabled}
                onClick={handleApplyPlaneCut}
              >
                {props.busy ? 'Applying…' : 'Apply Cut'}
              </button>
            </>
          ) : (
            <span className="edit3d-hint muted">
              Model height is under 1.0 mm and cannot be plane-cut.
            </span>
          )}
        </div>
      ) : null}
    </div>
  );
}
