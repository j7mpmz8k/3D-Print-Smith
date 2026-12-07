import { useEffect, useState } from 'react';
import type { ChangeEvent } from 'react';
import {
  applyScadDropToBed,
  applyScadMirror,
  applyScadRotate,
  applyScadScale,
} from '../lib/scadTransforms';
import type { PlaneCutKeep, ScadAxis } from '../lib/scadTransforms';
import Edit3dSubtoolBar from './Edit3dSubtoolBar';
import ErrorBanner from './ErrorBanner';
import './Edit3dToolbar.css';

export type Edit3dSubtool =
  | 'none'
  | 'planeCut'
  | 'deleteObject'
  | 'layFlat'
  | 'drillHole'
  | 'resize'
  | 'textStamp';

interface ModelDimensionsMm {
  x: number;
  y: number;
  z: number;
}

interface Edit3dToolbarProps {
  currentCode: string;
  modelDimensions: ModelDimensionsMm;
  rawCenterX: number;
  rawCenterY: number;
  rawMinZ: number;
  rawMaxZ: number;
  maxExtent: number;
  islandCount: number;
  editingEnabled: boolean;
  busy: boolean;
  activeSubtool: Edit3dSubtool;
  planeCutKeep: PlaneCutKeep;
  planeCutZMm: number;
  drillDiameterMm: number;
  actionError: string;
  onApplyScadTransform: (nextCode: string, prompt: string) => Promise<void>;
  onToggleSubtool: (subtool: Exclude<Edit3dSubtool, 'none'>) => void;
  onPlaneCutKeepChange: (keep: PlaneCutKeep) => void;
  onPlaneCutZChange: (zMm: number) => void;
  onDrillDiameterChange: (diameterMm: number) => void;
}

const AXES: ScadAxis[] = ['x', 'y', 'z'];
const MIN_SCALE_FACTOR = 0.1;
const MAX_SCALE_FACTOR = 10;
const DROP_TO_BED_EPSILON_MM = 0.01;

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

function subtoolBtnClass(active: boolean, danger: boolean): string {
  if (!active) {
    return 'btn btn-ghost edit3d-btn';
  }
  if (danger) {
    return 'btn btn-ghost edit3d-btn edit3d-btn-danger-active';
  }
  return 'btn btn-ghost edit3d-btn edit3d-btn-active';
}

export default function Edit3dToolbar(props: Edit3dToolbarProps) {
  const [scaleInput, setScaleInput] = useState('1.5');
  const [localError, setLocalError] = useState('');

  useEffect(() => {
    setLocalError('');
  }, [props.activeSubtool]);

  const controlsDisabled = !props.editingEnabled || props.busy;
  const dropToBedDisabled = controlsDisabled || Math.abs(props.rawMinZ) < DROP_TO_BED_EPSILON_MM;
  const combinedError = localError.length > 0 ? localError : props.actionError;

  const planeCutOpen = props.activeSubtool === 'planeCut';
  const deleteObjectActive = props.activeSubtool === 'deleteObject';
  const layFlatActive = props.activeSubtool === 'layFlat';
  const resizeOpen = props.activeSubtool === 'resize';
  const drillHoleActive = props.activeSubtool === 'drillHole';
  const textStampOpen = props.activeSubtool === 'textStamp';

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

  function handleDropToBed(): void {
    if (dropToBedDisabled) {
      return;
    }
    runTransform(
      () => applyScadDropToBed(props.currentCode, props.rawMinZ),
      'Dropped model to build plate',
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
            className="btn btn-ghost edit3d-btn"
            disabled={dropToBedDisabled}
            title={
              Math.abs(props.rawMinZ) < DROP_TO_BED_EPSILON_MM
                ? 'Model already rests at Z = 0'
                : `Translate Z by ${(-props.rawMinZ).toFixed(2)} mm`
            }
            onClick={handleDropToBed}
          >
            Drop to Bed
          </button>
          <button
            type="button"
            className={subtoolBtnClass(layFlatActive, false)}
            aria-pressed={layFlatActive}
            disabled={controlsDisabled}
            onClick={() => props.onToggleSubtool('layFlat')}
          >
            Lay Flat
          </button>
          <button
            type="button"
            className={subtoolBtnClass(resizeOpen, false)}
            aria-pressed={resizeOpen}
            disabled={controlsDisabled}
            onClick={() => props.onToggleSubtool('resize')}
          >
            Resize (mm)
          </button>
          <button
            type="button"
            className={subtoolBtnClass(drillHoleActive, false)}
            aria-pressed={drillHoleActive}
            disabled={controlsDisabled}
            onClick={() => props.onToggleSubtool('drillHole')}
          >
            Drill Hole
          </button>
          <button
            type="button"
            className={subtoolBtnClass(textStampOpen, false)}
            aria-pressed={textStampOpen}
            disabled={controlsDisabled}
            onClick={() => props.onToggleSubtool('textStamp')}
          >
            Text Stamp
          </button>
        </div>
      </div>

      <div className="edit3d-row">
        <div className="edit3d-group">
          <button
            type="button"
            className={subtoolBtnClass(planeCutOpen, false)}
            aria-pressed={planeCutOpen}
            disabled={controlsDisabled}
            onClick={() => props.onToggleSubtool('planeCut')}
          >
            Plane Cut
          </button>
          <button
            type="button"
            className={subtoolBtnClass(deleteObjectActive, true)}
            aria-pressed={deleteObjectActive}
            disabled={controlsDisabled || props.islandCount <= 1}
            onClick={() => props.onToggleSubtool('deleteObject')}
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

      <Edit3dSubtoolBar
        activeSubtool={props.activeSubtool}
        currentCode={props.currentCode}
        modelDimensions={props.modelDimensions}
        rawCenterX={props.rawCenterX}
        rawCenterY={props.rawCenterY}
        rawMinZ={props.rawMinZ}
        rawMaxZ={props.rawMaxZ}
        maxExtent={props.maxExtent}
        islandCount={props.islandCount}
        controlsDisabled={controlsDisabled}
        busy={props.busy}
        planeCutKeep={props.planeCutKeep}
        planeCutZMm={props.planeCutZMm}
        drillDiameterMm={props.drillDiameterMm}
        onRunTransform={runTransform}
        onLocalError={setLocalError}
        onPlaneCutKeepChange={props.onPlaneCutKeepChange}
        onPlaneCutZChange={props.onPlaneCutZChange}
        onDrillDiameterChange={props.onDrillDiameterChange}
      />
    </div>
  );
}
