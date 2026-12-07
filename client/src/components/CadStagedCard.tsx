import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import type { CadAssetMeta, CadStoredFormat } from '../api/cadAssetsApi';
import { formatActionError } from '../api/httpClient';
import type { VersionSaveSource } from '../hooks/useProject';
import {
  formatCadConversionBadge,
  formatCadDimensions,
  generateCadImportScad,
  hasCadDimensions,
  is2dCadFormat,
  isMeshOrBrepFormat,
} from '../lib/cadConverter';
import type { CadConversionResult, CadImportTransform } from '../lib/cadConverter';
import { normalizeExportFileName, triggerBlobDownload } from '../lib/stlDownload';

interface CadStagedCardProps {
  projectId: number;
  stagedFile: File | null;
  stagedFileFormat: string;
  stagedResult: CadConversionResult;
  transform: CadImportTransform;
  editingEnabled: boolean;
  hasUnsavedCode: boolean;
  converting: boolean;
  externalBusy: boolean;
  onTransformChange: (nextTransform: CadImportTransform) => void;
  onSavingChange: (saving: boolean) => void;
  onError: (message: string) => void;
  onUploadCadAsset: (
    file: Blob,
    filename: string,
    storedFormat: CadStoredFormat,
    sourceFormat: string,
  ) => Promise<CadAssetMeta>;
  onSaveVersion: (
    scadCode: string,
    source: VersionSaveSource,
    prompt: string | null,
  ) => Promise<void>;
  onCancel: () => void;
}

const DEFAULT_EXTRUDE_HEIGHT = 5;
const DEFAULT_SVG_DPI = 96;

function parseScaleFactor(rawValue: string): number {
  switch (rawValue) {
    case '25.4':
      return 25.4;
    case '1000':
      return 1000;
    default:
      return 1;
  }
}

export default function CadStagedCard(props: CadStagedCardProps) {
  const projectIdRef = useRef<number>(props.projectId);
  projectIdRef.current = props.projectId;
  const stagedResultRef = useRef<CadConversionResult>(props.stagedResult);
  stagedResultRef.current = props.stagedResult;

  const [uploadedStagedAsset, setUploadedStagedAsset] = useState<CadAssetMeta | null>(null);
  const [saving, setSaving] = useState(false);
  const [extrudeHeightInput, setExtrudeHeightInput] = useState(String(DEFAULT_EXTRUDE_HEIGHT));
  const [svgDpiInput, setSvgDpiInput] = useState(String(DEFAULT_SVG_DPI));
  const [center2d, setCenter2d] = useState(true);

  useEffect(() => {
    setUploadedStagedAsset(null);
  }, [props.stagedResult]);

  useEffect(() => {
    setUploadedStagedAsset(null);
    setSaving(false);
    setExtrudeHeightInput(String(DEFAULT_EXTRUDE_HEIGHT));
    setSvgDpiInput(String(DEFAULT_SVG_DPI));
    setCenter2d(true);
  }, [props.projectId, props.stagedFile]);

  function setSavingState(nextSaving: boolean): void {
    setSaving(nextSaving);
    props.onSavingChange(nextSaving);
  }

  function handleScaleChange(event: ChangeEvent<HTMLSelectElement>): void {
    props.onTransformChange({
      scaleFactor: parseScaleFactor(event.target.value),
      rotateYUpToZUp: props.transform.rotateYUpToZUp,
      centerOnBuildPlate: props.transform.centerOnBuildPlate,
    });
  }

  function handleRotateChange(event: ChangeEvent<HTMLInputElement>): void {
    props.onTransformChange({
      scaleFactor: props.transform.scaleFactor,
      rotateYUpToZUp: event.target.checked,
      centerOnBuildPlate: props.transform.centerOnBuildPlate,
    });
  }

  function handleCenterBuildPlateChange(event: ChangeEvent<HTMLInputElement>): void {
    props.onTransformChange({
      scaleFactor: props.transform.scaleFactor,
      rotateYUpToZUp: props.transform.rotateYUpToZUp,
      centerOnBuildPlate: event.target.checked,
    });
  }

  function handleDownloadStagedStl(): void {
    if (props.stagedResult.kind !== 'asset' || !props.stagedResult.canDownloadStl) {
      return;
    }
    try {
      triggerBlobDownload(
        props.stagedResult.blob,
        normalizeExportFileName(props.stagedResult.uploadFilename, 'stl'),
      );
    } catch (caught) {
      props.onError(formatActionError(caught, 'Unable to download converted STL.'));
    }
  }

  async function handleImportIntoModel(): Promise<void> {
    if (!props.editingEnabled || props.converting || saving || props.externalBusy) {
      return;
    }

    const activeResult = props.stagedResult;
    let extrudeHeightMm = DEFAULT_EXTRUDE_HEIGHT;
    let svgDpi = DEFAULT_SVG_DPI;
    if (activeResult.kind === 'asset' && is2dCadFormat(activeResult.sourceFormat)) {
      extrudeHeightMm = Number(extrudeHeightInput);
      if (
        !Number.isFinite(extrudeHeightMm) ||
        extrudeHeightMm <= 0 ||
        Number(extrudeHeightMm.toFixed(4)) <= 0
      ) {
        props.onError('Extrude height must be a positive number (at least 0.0001 mm).');
        return;
      }
      if (activeResult.sourceFormat === 'svg') {
        svgDpi = Number(svgDpiInput);
        if (!Number.isFinite(svgDpi) || svgDpi <= 0 || Number(svgDpi.toFixed(4)) <= 0) {
          props.onError('SVG DPI must be a positive number.');
          return;
        }
      }
    }

    if (
      props.hasUnsavedCode &&
      !window.confirm(
        'Importing this CAD file will create a new version and discard your unsaved code edits. Continue?',
      )
    ) {
      return;
    }

    const targetProjectId = props.projectId;
    props.onError('');
    setSavingState(true);
    try {
      if (activeResult.kind === 'scad') {
        await props.onSaveVersion(
          activeResult.scadCode,
          'cad_import',
          `Imported ${activeResult.originalFilename}`,
        );
      } else {
        let uploaded = uploadedStagedAsset;
        if (uploaded === null) {
          uploaded = await props.onUploadCadAsset(
            activeResult.blob,
            activeResult.originalFilename,
            activeResult.storedFormat,
            activeResult.sourceFormat,
          );
          if (
            projectIdRef.current !== targetProjectId ||
            stagedResultRef.current !== activeResult
          ) {
            return;
          }
          setUploadedStagedAsset(uploaded);
        }
        const scadCode = generateCadImportScad(
          {
            filename: uploaded.filename,
            originalFilename: uploaded.originalFilename,
            storedFormat: uploaded.storedFormat,
          },
          { extrudeHeightMm, svgDpi, center2d },
        );
        await props.onSaveVersion(scadCode, 'cad_import', `Imported ${uploaded.originalFilename}`);
      }
      if (projectIdRef.current !== targetProjectId) {
        return;
      }
      props.onCancel();
    } catch (caught) {
      if (projectIdRef.current !== targetProjectId) {
        return;
      }
      props.onError(formatActionError(caught, 'Unable to import CAD file into the model.'));
    } finally {
      if (projectIdRef.current === targetProjectId) {
        setSavingState(false);
      }
    }
  }

  async function handleSaveFileOnly(): Promise<void> {
    const activeResult = props.stagedResult;
    if (activeResult.kind !== 'asset' || props.converting || saving || props.externalBusy) {
      return;
    }
    if (uploadedStagedAsset !== null) {
      props.onCancel();
      return;
    }

    const targetProjectId = props.projectId;
    props.onError('');
    setSavingState(true);
    try {
      await props.onUploadCadAsset(
        activeResult.blob,
        activeResult.originalFilename,
        activeResult.storedFormat,
        activeResult.sourceFormat,
      );
      if (projectIdRef.current !== targetProjectId) {
        return;
      }
      props.onCancel();
    } catch (caught) {
      if (projectIdRef.current !== targetProjectId) {
        return;
      }
      props.onError(formatActionError(caught, 'Unable to save CAD file.'));
    } finally {
      if (projectIdRef.current === targetProjectId) {
        setSavingState(false);
      }
    }
  }

  const stagedResult = props.stagedResult;
  const busy = props.converting || saving || props.externalBusy;
  const showTransformControls =
    props.stagedFileFormat.length > 0 && isMeshOrBrepFormat(props.stagedFileFormat);
  const show2dControls =
    props.stagedFileFormat.length > 0 && is2dCadFormat(props.stagedFileFormat);

  return (
    <section className="cad-staged-card" aria-label="Staged CAD file">
      <div className="cad-staged-head">
        <p className="cad-filename" title={stagedResult.originalFilename}>
          {stagedResult.originalFilename}
        </p>
        <span className="cad-format-badge">
          {stagedResult.kind === 'scad'
            ? 'SCAD'
            : formatCadConversionBadge(stagedResult.sourceFormat, stagedResult.storedFormat)}
        </span>
      </div>

      {stagedResult.kind === 'asset' &&
        hasCadDimensions(stagedResult.sizeX, stagedResult.sizeY, stagedResult.sizeZ) && (
          <p className="cad-metrics muted">
            {formatCadDimensions(stagedResult.sizeX, stagedResult.sizeY, stagedResult.sizeZ)}
            {stagedResult.triangleCount > 0
              ? ` · ${stagedResult.triangleCount.toLocaleString()} tris`
              : ''}
          </p>
        )}

      {showTransformControls && (
        <div className="cad-options">
          <label className="cad-option-field">
            <span className="cad-option-label">Unit scale</span>
            <select
              className="cad-option-select"
              value={String(props.transform.scaleFactor)}
              onChange={handleScaleChange}
              disabled={busy}
            >
              <option value="1">Millimeters (1×)</option>
              <option value="25.4">Inches → mm (25.4×)</option>
              <option value="1000">Meters → mm (1000×)</option>
            </select>
          </label>

          <label className="cad-checkbox-label">
            <input
              type="checkbox"
              checked={props.transform.rotateYUpToZUp}
              onChange={handleRotateChange}
              disabled={busy}
            />
            <span>Y-up → Z-up</span>
          </label>

          <label className="cad-checkbox-label">
            <input
              type="checkbox"
              checked={props.transform.centerOnBuildPlate}
              onChange={handleCenterBuildPlateChange}
              disabled={busy}
            />
            <span>Center on build plate</span>
          </label>
        </div>
      )}

      {show2dControls && (
        <div className="cad-options">
          <label className="cad-option-field">
            <span className="cad-option-label">Extrude height (mm)</span>
            <input
              type="number"
              className="cad-option-input"
              min="0.1"
              step="0.5"
              value={extrudeHeightInput}
              onChange={(event) => setExtrudeHeightInput(event.target.value)}
              disabled={busy}
            />
          </label>

          {props.stagedFileFormat === 'svg' && (
            <label className="cad-option-field">
              <span className="cad-option-label">DPI</span>
              <input
                type="number"
                className="cad-option-input"
                min="1"
                step="1"
                value={svgDpiInput}
                onChange={(event) => setSvgDpiInput(event.target.value)}
                disabled={busy}
              />
            </label>
          )}

          <label className="cad-checkbox-label">
            <input
              type="checkbox"
              checked={center2d}
              onChange={(event) => setCenter2d(event.target.checked)}
              disabled={busy}
            />
            <span>Center 2D</span>
          </label>
        </div>
      )}

      <div className="cad-staged-actions">
        <button
          type="button"
          className="btn btn-primary cad-action-btn cad-action-full"
          onClick={handleImportIntoModel}
          disabled={!props.editingEnabled || busy}
          title={
            props.editingEnabled
              ? undefined
              : 'Switch to the latest version to import into the model'
          }
        >
          {saving ? 'Importing…' : 'Import into Model'}
        </button>

        {stagedResult.kind === 'asset' && (
          <button
            type="button"
            className="btn btn-ghost cad-action-btn"
            onClick={handleSaveFileOnly}
            disabled={busy}
          >
            Save File Only
          </button>
        )}

        {stagedResult.kind === 'asset' && stagedResult.canDownloadStl && (
          <button
            type="button"
            className="btn btn-ghost cad-action-btn"
            onClick={handleDownloadStagedStl}
            disabled={props.converting}
          >
            Download STL
          </button>
        )}

        <button
          type="button"
          className="btn btn-ghost cad-action-btn"
          onClick={props.onCancel}
          disabled={saving}
        >
          Cancel
        </button>
      </div>
    </section>
  );
}
