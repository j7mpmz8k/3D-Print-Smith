import { useEffect, useState } from 'react';
import type { ChangeEvent } from 'react';
import {
  applyScadPlaneCut,
  applyScadResizeToMm,
  applyScadTextStamp,
} from '../lib/scadTransforms';
import type { PlaneCutKeep, ScadAxis, TextStampMode } from '../lib/scadTransforms';
import type { Edit3dSubtool } from './Edit3dToolbar';

interface ModelDimensionsMm {
  x: number;
  y: number;
  z: number;
}

interface DrillPreset {
  label: string;
  diameterMm: number;
}

interface Edit3dSubtoolBarProps {
  activeSubtool: Edit3dSubtool;
  currentCode: string;
  modelDimensions: ModelDimensionsMm;
  rawCenterX: number;
  rawCenterY: number;
  rawMinZ: number;
  rawMaxZ: number;
  maxExtent: number;
  islandCount: number;
  controlsDisabled: boolean;
  busy: boolean;
  planeCutKeep: PlaneCutKeep;
  planeCutZMm: number;
  drillDiameterMm: number;
  onRunTransform: (buildCode: () => string, prompt: string) => void;
  onLocalError: (message: string) => void;
  onPlaneCutKeepChange: (keep: PlaneCutKeep) => void;
  onPlaneCutZChange: (zMm: number) => void;
  onDrillDiameterChange: (diameterMm: number) => void;
}

const DRILL_PRESETS: DrillPreset[] = [
  { label: 'M3 (3.2 mm)', diameterMm: 3.2 },
  { label: 'M4 (4.2 mm)', diameterMm: 4.2 },
  { label: 'M5 (5.2 mm)', diameterMm: 5.2 },
];
const MIN_PLANE_CUT_HEIGHT_MM = 1;
const PLANE_CUT_MARGIN_MM = 0.5;
const MIN_RESIZE_MM = 0.1;
const MAX_RESIZE_MM = 5000;
const MIN_DRILL_MM = 0.5;
const MAX_DRILL_MM = 200;
const MAX_STAMP_LABEL_LENGTH = 40;
const MIN_STAMP_FONT_MM = 2;
const MAX_STAMP_FONT_MM = 100;
const MIN_STAMP_DEPTH_MM = 0.2;
const MAX_STAMP_DEPTH_MM = 20;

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

function subtoolBtnClass(active: boolean): string {
  if (!active) {
    return 'btn btn-ghost edit3d-btn';
  }
  return 'btn btn-ghost edit3d-btn edit3d-btn-active';
}

export default function Edit3dSubtoolBar(props: Edit3dSubtoolBarProps) {
  const [resizeX, setResizeX] = useState(props.modelDimensions.x.toFixed(1));
  const [resizeY, setResizeY] = useState(props.modelDimensions.y.toFixed(1));
  const [resizeZ, setResizeZ] = useState(props.modelDimensions.z.toFixed(1));
  const [lockAspect, setLockAspect] = useState(true);
  const [lastResizeAxis, setLastResizeAxis] = useState<ScadAxis>('x');
  const [drillInput, setDrillInput] = useState(String(props.drillDiameterMm));
  const [stampLabel, setStampLabel] = useState('');
  const [stampMode, setStampMode] = useState<TextStampMode>('emboss');
  const [stampFontSize, setStampFontSize] = useState('8');
  const [stampDepth, setStampDepth] = useState('1.2');

  useEffect(() => {
    setResizeX(props.modelDimensions.x.toFixed(1));
    setResizeY(props.modelDimensions.y.toFixed(1));
    setResizeZ(props.modelDimensions.z.toFixed(1));
    setLastResizeAxis('x');
  }, [
    props.modelDimensions.x,
    props.modelDimensions.y,
    props.modelDimensions.z,
    props.activeSubtool,
  ]);

  useEffect(() => {
    setDrillInput(String(props.drillDiameterMm));
  }, [props.drillDiameterMm]);

  const modelHeightZ = props.modelDimensions.z;
  const canPlaneCut = modelHeightZ >= MIN_PLANE_CUT_HEIGHT_MM;
  const minCutZ = PLANE_CUT_MARGIN_MM;
  const maxCutZ = canPlaneCut
    ? Math.max(minCutZ, Number((modelHeightZ - PLANE_CUT_MARGIN_MM).toFixed(1)))
    : minCutZ;
  const cutStep = modelHeightZ < 10 ? 0.1 : 0.5;
  const clampedCutZ = Math.min(maxCutZ, Math.max(minCutZ, props.planeCutZMm));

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
    props.onRunTransform(
      () =>
        applyScadPlaneCut(props.currentCode, props.planeCutKeep, clampedCutZ, {
          minZ: props.rawMinZ,
          maxZ: props.rawMaxZ,
          maxExtent: props.maxExtent,
        }),
      `Plane cut (keep ${keepLabel} ${clampedCutZ.toFixed(1)} mm)`,
    );
  }

  function handleResizeAxisChange(axis: ScadAxis, raw: string): void {
    setLastResizeAxis(axis);
    props.onLocalError('');
    switch (axis) {
      case 'x':
        setResizeX(raw);
        break;
      case 'y':
        setResizeY(raw);
        break;
      case 'z':
        setResizeZ(raw);
        break;
    }
    if (!lockAspect) {
      return;
    }
    const parsed = Number(raw.trim());
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return;
    }
    let baseDim: number;
    switch (axis) {
      case 'x':
        baseDim = props.modelDimensions.x;
        break;
      case 'y':
        baseDim = props.modelDimensions.y;
        break;
      case 'z':
        baseDim = props.modelDimensions.z;
        break;
    }
    if (baseDim <= 0) {
      return;
    }
    const ratio = parsed / baseDim;
    if (axis !== 'x') {
      setResizeX((props.modelDimensions.x * ratio).toFixed(1));
    }
    if (axis !== 'y') {
      setResizeY((props.modelDimensions.y * ratio).toFixed(1));
    }
    if (axis !== 'z') {
      setResizeZ((props.modelDimensions.z * ratio).toFixed(1));
    }
  }

  function handleApplyResize(): void {
    const parsedX = Number(resizeX.trim());
    const parsedY = Number(resizeY.trim());
    const parsedZ = Number(resizeZ.trim());
    if (lockAspect) {
      let targetValue: number;
      switch (lastResizeAxis) {
        case 'x':
          targetValue = parsedX;
          break;
        case 'y':
          targetValue = parsedY;
          break;
        case 'z':
          targetValue = parsedZ;
          break;
      }
      if (!Number.isFinite(targetValue) || targetValue < MIN_RESIZE_MM || targetValue > MAX_RESIZE_MM) {
        props.onLocalError(`Target size must be between ${MIN_RESIZE_MM} mm and ${MAX_RESIZE_MM} mm.`);
        return;
      }
      const targetMm = {
        x: lastResizeAxis === 'x' ? targetValue : null,
        y: lastResizeAxis === 'y' ? targetValue : null,
        z: lastResizeAxis === 'z' ? targetValue : null,
      };
      props.onRunTransform(
        () => applyScadResizeToMm(props.currentCode, props.modelDimensions, targetMm, true),
        `Resized (${formatAxisLabel(lastResizeAxis)} = ${targetValue.toFixed(1)} mm)`,
      );
      return;
    }

    if (
      !Number.isFinite(parsedX)
      || !Number.isFinite(parsedY)
      || !Number.isFinite(parsedZ)
      || parsedX < MIN_RESIZE_MM
      || parsedX > MAX_RESIZE_MM
      || parsedY < MIN_RESIZE_MM
      || parsedY > MAX_RESIZE_MM
      || parsedZ < MIN_RESIZE_MM
      || parsedZ > MAX_RESIZE_MM
    ) {
      props.onLocalError(`All X, Y, Z dimensions must be between ${MIN_RESIZE_MM} mm and ${MAX_RESIZE_MM} mm.`);
      return;
    }
    props.onRunTransform(
      () =>
        applyScadResizeToMm(
          props.currentCode,
          props.modelDimensions,
          { x: parsedX, y: parsedY, z: parsedZ },
          false,
        ),
      `Resized to ${parsedX.toFixed(1)} × ${parsedY.toFixed(1)} × ${parsedZ.toFixed(1)} mm`,
    );
  }

  function handleDrillInputChange(event: ChangeEvent<HTMLInputElement>): void {
    const raw = event.target.value;
    setDrillInput(raw);
    const parsed = Number(raw.trim());
    if (Number.isFinite(parsed) && parsed >= MIN_DRILL_MM && parsed <= MAX_DRILL_MM) {
      props.onLocalError('');
      props.onDrillDiameterChange(parsed);
    } else if (raw.trim().length > 0) {
      props.onLocalError(`Hole diameter must be between ${MIN_DRILL_MM} mm and ${MAX_DRILL_MM} mm.`);
    }
  }

  function handleDrillInputBlur(): void {
    const parsed = Number(drillInput.trim());
    if (!Number.isFinite(parsed) || parsed < MIN_DRILL_MM || parsed > MAX_DRILL_MM) {
      setDrillInput(String(props.drillDiameterMm));
      props.onLocalError('');
    }
  }

  function handleApplyTextStamp(): void {
    const trimmed = stampLabel.trim();
    if (trimmed.length === 0) {
      props.onLocalError('Enter a label to stamp onto the model.');
      return;
    }
    const fontSize = Number(stampFontSize.trim());
    const depth = Number(stampDepth.trim());
    const verb = stampMode === 'emboss' ? 'Embossed' : 'Debossed';
    props.onRunTransform(
      () =>
        applyScadTextStamp(
          props.currentCode,
          trimmed,
          stampMode,
          fontSize,
          depth,
          { x: props.rawCenterX, y: props.rawCenterY },
          props.rawMaxZ,
        ),
      `${verb} text "${trimmed}"`,
    );
  }

  switch (props.activeSubtool) {
    case 'none':
      return null;
    case 'deleteObject':
      if (props.islandCount <= 1) {
        return null;
      }
      return (
        <p className="edit3d-subbar edit3d-hint">
          Hover a separate object in the 3D view and click it to delete it as a new version.
        </p>
      );
    case 'layFlat':
      return (
        <p className="edit3d-subbar edit3d-hint">
          Click any face on the 3D model to rotate that face flat onto the build plate.
        </p>
      );
    case 'resize':
      return (
        <div className="edit3d-subbar">
          <div className="edit3d-group">
            <label className="edit3d-inline-field">
              <span className="edit3d-label">X</span>
              <input
                type="number"
                className="edit3d-mm-input"
                aria-label="Target X (mm)"
                min={MIN_RESIZE_MM}
                max={MAX_RESIZE_MM}
                step={0.5}
                value={resizeX}
                disabled={props.controlsDisabled}
                onChange={(event) => handleResizeAxisChange('x', event.target.value)}
              />
            </label>
            <label className="edit3d-inline-field">
              <span className="edit3d-label">Y</span>
              <input
                type="number"
                className="edit3d-mm-input"
                aria-label="Target Y (mm)"
                min={MIN_RESIZE_MM}
                max={MAX_RESIZE_MM}
                step={0.5}
                value={resizeY}
                disabled={props.controlsDisabled}
                onChange={(event) => handleResizeAxisChange('y', event.target.value)}
              />
            </label>
            <label className="edit3d-inline-field">
              <span className="edit3d-label">Z</span>
              <input
                type="number"
                className="edit3d-mm-input"
                aria-label="Target Z (mm)"
                min={MIN_RESIZE_MM}
                max={MAX_RESIZE_MM}
                step={0.5}
                value={resizeZ}
                disabled={props.controlsDisabled}
                onChange={(event) => handleResizeAxisChange('z', event.target.value)}
              />
            </label>
            <span className="edit3d-unit muted">mm</span>
            <label className="edit3d-check-wrap">
              <input
                type="checkbox"
                className="edit3d-checkbox"
                checked={lockAspect}
                disabled={props.controlsDisabled}
                onChange={(event) => setLockAspect(event.target.checked)}
              />
              <span>Lock aspect</span>
            </label>
          </div>
          <button
            type="button"
            className="btn btn-primary edit3d-btn"
            disabled={props.controlsDisabled}
            onClick={handleApplyResize}
          >
            {props.busy ? 'Applying…' : 'Apply'}
          </button>
        </div>
      );
    case 'drillHole':
      return (
        <div className="edit3d-subbar">
          <div className="edit3d-group">
            <span className="edit3d-label">Diameter</span>
            {DRILL_PRESETS.map((preset) => {
              const isPresetActive = Math.abs(props.drillDiameterMm - preset.diameterMm) < 0.01;
              return (
                <button
                  key={preset.label}
                  type="button"
                  aria-pressed={isPresetActive}
                  className={subtoolBtnClass(isPresetActive)}
                  disabled={props.controlsDisabled}
                  onClick={() => {
                    props.onLocalError('');
                    props.onDrillDiameterChange(preset.diameterMm);
                  }}
                >
                  {preset.label}
                </button>
              );
            })}
            <input
              type="number"
              className="edit3d-mm-input"
              aria-label="Custom hole diameter (mm)"
              min={MIN_DRILL_MM}
              max={MAX_DRILL_MM}
              step={0.1}
              value={drillInput}
              disabled={props.controlsDisabled}
              onChange={handleDrillInputChange}
              onBlur={handleDrillInputBlur}
            />
            <span className="edit3d-unit muted">mm</span>
          </div>
          <span className="edit3d-hint muted">
            {`Click on the 3D model to drill a ${props.drillDiameterMm} mm through-hole.`}
          </span>
        </div>
      );
    case 'textStamp':
      return (
        <div className="edit3d-subbar">
          <div className="edit3d-group">
            <input
              type="text"
              className="edit3d-stamp-input"
              aria-label="Stamp label"
              placeholder="Label text…"
              maxLength={MAX_STAMP_LABEL_LENGTH}
              value={stampLabel}
              disabled={props.controlsDisabled}
              onChange={(event) => {
                setStampLabel(event.target.value);
                props.onLocalError('');
              }}
            />
            <button
              type="button"
              className={subtoolBtnClass(stampMode === 'emboss')}
              aria-pressed={stampMode === 'emboss'}
              disabled={props.controlsDisabled}
              onClick={() => setStampMode('emboss')}
            >
              Emboss
            </button>
            <button
              type="button"
              className={subtoolBtnClass(stampMode === 'deboss')}
              aria-pressed={stampMode === 'deboss'}
              disabled={props.controlsDisabled}
              onClick={() => setStampMode('deboss')}
            >
              Deboss
            </button>
            <label className="edit3d-inline-field">
              <span className="edit3d-label">Size</span>
              <input
                type="number"
                className="edit3d-mm-input"
                aria-label="Font size (mm)"
                min={MIN_STAMP_FONT_MM}
                max={MAX_STAMP_FONT_MM}
                step={0.5}
                value={stampFontSize}
                disabled={props.controlsDisabled}
                onChange={(event) => setStampFontSize(event.target.value)}
              />
            </label>
            <label className="edit3d-inline-field">
              <span className="edit3d-label">Depth</span>
              <input
                type="number"
                className="edit3d-mm-input"
                aria-label="Stamp depth (mm)"
                min={MIN_STAMP_DEPTH_MM}
                max={MAX_STAMP_DEPTH_MM}
                step={0.2}
                value={stampDepth}
                disabled={props.controlsDisabled}
                onChange={(event) => setStampDepth(event.target.value)}
              />
            </label>
            <span className="edit3d-unit muted">mm</span>
          </div>
          <button
            type="button"
            className="btn btn-primary edit3d-btn"
            disabled={props.controlsDisabled || stampLabel.trim().length === 0}
            onClick={handleApplyTextStamp}
          >
            {props.busy ? 'Applying…' : 'Apply Stamp'}
          </button>
        </div>
      );
    case 'planeCut':
      return (
        <div className="edit3d-subbar">
          {canPlaneCut ? (
            <>
              <div className="edit3d-group">
                <button
                  type="button"
                  className={subtoolBtnClass(props.planeCutKeep === 'above')}
                  aria-pressed={props.planeCutKeep === 'above'}
                  disabled={props.controlsDisabled}
                  onClick={() => props.onPlaneCutKeepChange('above')}
                >
                  Keep Above
                </button>
                <button
                  type="button"
                  className={subtoolBtnClass(props.planeCutKeep === 'below')}
                  aria-pressed={props.planeCutKeep === 'below'}
                  disabled={props.controlsDisabled}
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
                  disabled={props.controlsDisabled}
                  onChange={handlePlaneCutSliderChange}
                />
                <span className="edit3d-cut-readout">
                  {`${clampedCutZ.toFixed(1)} / ${modelHeightZ.toFixed(1)} mm`}
                </span>
              </label>
              <button
                type="button"
                className="btn btn-primary edit3d-btn"
                disabled={props.controlsDisabled}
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
      );
  }
}
