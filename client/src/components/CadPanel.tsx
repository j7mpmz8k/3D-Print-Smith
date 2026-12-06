import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent, DragEvent } from 'react';
import { getCadAssetUrl } from '../api/cadAssetsApi';
import type { CadAssetMeta, CadStoredFormat } from '../api/cadAssetsApi';
import { ApiError, getApiErrorMessage } from '../api/httpClient';
import type { VersionSaveSource } from '../hooks/useProject';
import {
  CAD_FILE_ACCEPT,
  convertCadFile,
  detectCadFormat,
  generateCadImportScad,
  is2dCadFormat,
  isMeshOrBrepFormat,
} from '../lib/cadConverter';
import type { CadConversionResult, CadImportTransform } from '../lib/cadConverter';
import { downloadStl } from '../lib/stlDownload';
import ErrorBanner from './ErrorBanner';
import './CadPanel.css';

interface CadPanelProps {
  projectId: number;
  cadAssets: CadAssetMeta[];
  loading: boolean;
  error: string;
  isOwner: boolean;
  editingEnabled: boolean;
  hasUnsavedCode: boolean;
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
}

const DEFAULT_SCALE_FACTOR = 1;
const DEFAULT_EXTRUDE_HEIGHT = 5;
const DEFAULT_SVG_DPI = 96;
const SUPPORTED_FORMATS_HINT =
  'STEP, IGES, BREP, STL, OBJ, PLY, 3MF, GLB/GLTF, AMF, DAE, OFF, SVG, DXF, SCAD';

function formatActionError(caught: unknown, fallback: string): string {
  if (caught instanceof ApiError) {
    return getApiErrorMessage(caught);
  }
  if (caught instanceof Error && caught.message.length > 0) {
    return caught.message;
  }
  return fallback;
}

function confirmDiscardsUnsavedEdits(action: string): boolean {
  return window.confirm(
    `${action} will create a new version and discard your unsaved code edits. Continue?`,
  );
}

function formatDimension(mm: number): string {
  if (Math.abs(mm) < 1 && mm !== 0) {
    return Number(mm.toFixed(2)).toString();
  }
  return Number(mm.toFixed(1)).toString();
}

function hasDimensions(sizeX: number, sizeY: number, sizeZ: number): boolean {
  return sizeX > 0 || sizeY > 0 || sizeZ > 0;
}

function formatDimensions(sizeX: number, sizeY: number, sizeZ: number): string {
  return `${formatDimension(sizeX)} × ${formatDimension(sizeY)} × ${formatDimension(sizeZ)} mm`;
}

function formatByteLength(byteLength: number): string {
  if (byteLength >= 1024 * 1024) {
    return `${(byteLength / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (byteLength >= 1024) {
    return `${Math.max(1, Math.round(byteLength / 1024))} KB`;
  }
  return `${byteLength} B`;
}

function formatConversionBadge(sourceFormat: string, storedFormat: string): string {
  const src = sourceFormat.trim().toUpperCase();
  const dst = storedFormat.trim().toUpperCase();
  if (src === dst) {
    return dst;
  }
  return `${src} → ${dst}`;
}

function buildDownloadFilename(originalFilename: string, storedFormat: CadStoredFormat): string {
  const trimmed = originalFilename.trim();
  const lastDot = trimmed.lastIndexOf('.');
  const baseName = lastDot > 0 ? trimmed.slice(0, lastDot) : trimmed;
  const safeBase = baseName.length > 0 ? baseName : 'model';
  return `${safeBase}.${storedFormat}`;
}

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

export default function CadPanel(props: CadPanelProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const projectIdRef = useRef<number>(props.projectId);
  projectIdRef.current = props.projectId;
  const conversionRequestIdRef = useRef<number>(0);

  const [stagedFile, setStagedFile] = useState<File | null>(null);
  const [stagedFileFormat, setStagedFileFormat] = useState('');
  const [stagedResult, setStagedResult] = useState<CadConversionResult | null>(null);
  const [converting, setConverting] = useState(false);
  const [progressStatus, setProgressStatus] = useState('');
  const [saving, setSaving] = useState(false);
  const [applyingAssetId, setApplyingAssetId] = useState<number | null>(null);
  const [actionError, setActionError] = useState('');
  const [dragActive, setDragActive] = useState(false);

  const [scaleFactor, setScaleFactor] = useState(DEFAULT_SCALE_FACTOR);
  const [rotateYUpToZUp, setRotateYUpToZUp] = useState(false);
  const [centerOnBuildPlate, setCenterOnBuildPlate] = useState(true);
  const [extrudeHeightInput, setExtrudeHeightInput] = useState(String(DEFAULT_EXTRUDE_HEIGHT));
  const [svgDpiInput, setSvgDpiInput] = useState(String(DEFAULT_SVG_DPI));
  const [center2d, setCenter2d] = useState(true);

  useEffect(() => {
    conversionRequestIdRef.current += 1;
    setStagedFile(null);
    setStagedFileFormat('');
    setStagedResult(null);
    setConverting(false);
    setProgressStatus('');
    setSaving(false);
    setApplyingAssetId(null);
    setActionError('');
    setDragActive(false);
    setScaleFactor(DEFAULT_SCALE_FACTOR);
    setRotateYUpToZUp(false);
    setCenterOnBuildPlate(true);
    setExtrudeHeightInput(String(DEFAULT_EXTRUDE_HEIGHT));
    setSvgDpiInput(String(DEFAULT_SVG_DPI));
    setCenter2d(true);
  }, [props.projectId]);

  function resetStagedOptions(): void {
    setScaleFactor(DEFAULT_SCALE_FACTOR);
    setRotateYUpToZUp(false);
    setCenterOnBuildPlate(true);
    setExtrudeHeightInput(String(DEFAULT_EXTRUDE_HEIGHT));
    setSvgDpiInput(String(DEFAULT_SVG_DPI));
    setCenter2d(true);
  }

  function clearStaged(): void {
    conversionRequestIdRef.current += 1;
    setStagedFile(null);
    setStagedFileFormat('');
    setStagedResult(null);
    setConverting(false);
    setProgressStatus('');
    setActionError('');
    resetStagedOptions();
  }

  async function runConversion(
    file: File,
    transform: CadImportTransform,
    isFreshSelection: boolean,
  ): Promise<void> {
    conversionRequestIdRef.current += 1;
    const requestId = conversionRequestIdRef.current;
    const targetProjectId = props.projectId;

    setActionError('');
    setConverting(true);
    setProgressStatus('Preparing CAD file…');
    if (isFreshSelection) {
      setStagedResult(null);
    }

    try {
      const result = await convertCadFile(file, transform, (status) => {
        if (projectIdRef.current === targetProjectId && conversionRequestIdRef.current === requestId) {
          setProgressStatus(status);
        }
      });
      if (projectIdRef.current !== targetProjectId || conversionRequestIdRef.current !== requestId) {
        return;
      }
      setStagedResult(result);
    } catch (caught) {
      if (projectIdRef.current !== targetProjectId || conversionRequestIdRef.current !== requestId) {
        return;
      }
      setActionError(formatActionError(caught, 'Unable to convert CAD file.'));
      setStagedResult(null);
      if (isFreshSelection) {
        setStagedFile(null);
        setStagedFileFormat('');
      }
    } finally {
      if (projectIdRef.current === targetProjectId && conversionRequestIdRef.current === requestId) {
        setConverting(false);
        setProgressStatus('');
      }
    }
  }

  function stageSelectedFile(file: File): void {
    if (saving || applyingAssetId !== null) {
      return;
    }
    let detectedFormat: string;
    try {
      detectedFormat = detectCadFormat(file.name);
    } catch (caught) {
      setActionError(formatActionError(caught, 'Unsupported CAD format.'));
      return;
    }

    resetStagedOptions();
    setStagedFile(file);
    setStagedFileFormat(detectedFormat);
    const defaultTransform: CadImportTransform = {
      scaleFactor: DEFAULT_SCALE_FACTOR,
      rotateYUpToZUp: false,
      centerOnBuildPlate: true,
    };
    void runConversion(file, defaultTransform, true);
  }

  function handleBrowseClick(): void {
    const input = fileInputRef.current;
    if (input !== null && !saving && applyingAssetId === null) {
      input.click();
    }
  }

  function handleFileInputChange(event: ChangeEvent<HTMLInputElement>): void {
    const files = event.target.files;
    const file = files === null || files.length === 0 ? null : files[0];
    event.target.value = '';
    if (file !== null) {
      stageSelectedFile(file);
    }
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault();
    if (!dragActive) {
      setDragActive(true);
    }
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault();
    setDragActive(false);
  }

  function handleDrop(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault();
    setDragActive(false);
    const files = event.dataTransfer.files;
    if (files.length === 0) {
      return;
    }
    stageSelectedFile(files[0]);
  }

  function handleScaleChange(event: ChangeEvent<HTMLSelectElement>): void {
    const nextScale = parseScaleFactor(event.target.value);
    setScaleFactor(nextScale);
    if (stagedFile !== null) {
      void runConversion(
        stagedFile,
        { scaleFactor: nextScale, rotateYUpToZUp, centerOnBuildPlate },
        false,
      );
    }
  }

  function handleRotateChange(event: ChangeEvent<HTMLInputElement>): void {
    const nextRotate = event.target.checked;
    setRotateYUpToZUp(nextRotate);
    if (stagedFile !== null) {
      void runConversion(
        stagedFile,
        { scaleFactor, rotateYUpToZUp: nextRotate, centerOnBuildPlate },
        false,
      );
    }
  }

  function handleCenterBuildPlateChange(event: ChangeEvent<HTMLInputElement>): void {
    const nextCenter = event.target.checked;
    setCenterOnBuildPlate(nextCenter);
    if (stagedFile !== null) {
      void runConversion(
        stagedFile,
        { scaleFactor, rotateYUpToZUp, centerOnBuildPlate: nextCenter },
        false,
      );
    }
  }

  async function handleDownloadStagedStl(): Promise<void> {
    if (stagedResult === null || stagedResult.kind !== 'asset' || !stagedResult.canDownloadStl) {
      return;
    }
    try {
      const buffer = await stagedResult.blob.arrayBuffer();
      downloadStl(buffer, buildDownloadFilename(stagedResult.originalFilename, 'stl'));
    } catch (caught) {
      setActionError(formatActionError(caught, 'Unable to download converted STL.'));
    }
  }

  async function handleImportIntoModel(): Promise<void> {
    if (
      stagedResult === null ||
      !props.editingEnabled ||
      converting ||
      saving ||
      applyingAssetId !== null
    ) {
      return;
    }

    let extrudeHeightMm = DEFAULT_EXTRUDE_HEIGHT;
    let svgDpi = DEFAULT_SVG_DPI;
    if (stagedResult.kind === 'asset' && is2dCadFormat(stagedResult.sourceFormat)) {
      extrudeHeightMm = Number(extrudeHeightInput);
      if (!Number.isFinite(extrudeHeightMm) || extrudeHeightMm <= 0) {
        setActionError('Extrude height must be a positive number (mm).');
        return;
      }
      if (stagedResult.sourceFormat === 'svg') {
        svgDpi = Number(svgDpiInput);
        if (!Number.isFinite(svgDpi) || svgDpi <= 0) {
          setActionError('SVG DPI must be a positive number.');
          return;
        }
      }
    }

    if (props.hasUnsavedCode && !confirmDiscardsUnsavedEdits('Importing this CAD file')) {
      return;
    }

    const targetProjectId = props.projectId;
    setActionError('');
    setSaving(true);
    try {
      if (stagedResult.kind === 'scad') {
        await props.onSaveVersion(
          stagedResult.scadCode,
          'cad_import',
          `Imported ${stagedResult.originalFilename}`,
        );
      } else {
        const uploaded = await props.onUploadCadAsset(
          stagedResult.blob,
          stagedResult.originalFilename,
          stagedResult.storedFormat,
          stagedResult.sourceFormat,
        );
        if (projectIdRef.current !== targetProjectId) {
          return;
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
      clearStaged();
    } catch (caught) {
      if (projectIdRef.current !== targetProjectId) {
        return;
      }
      setActionError(formatActionError(caught, 'Unable to import CAD file into the model.'));
    } finally {
      if (projectIdRef.current === targetProjectId) {
        setSaving(false);
      }
    }
  }

  async function handleSaveFileOnly(): Promise<void> {
    if (
      stagedResult === null ||
      stagedResult.kind !== 'asset' ||
      converting ||
      saving ||
      applyingAssetId !== null
    ) {
      return;
    }
    const targetProjectId = props.projectId;
    setActionError('');
    setSaving(true);
    try {
      await props.onUploadCadAsset(
        stagedResult.blob,
        stagedResult.originalFilename,
        stagedResult.storedFormat,
        stagedResult.sourceFormat,
      );
      if (projectIdRef.current !== targetProjectId) {
        return;
      }
      clearStaged();
    } catch (caught) {
      if (projectIdRef.current !== targetProjectId) {
        return;
      }
      setActionError(formatActionError(caught, 'Unable to save CAD file.'));
    } finally {
      if (projectIdRef.current === targetProjectId) {
        setSaving(false);
      }
    }
  }

  async function handleUseAssetInModel(asset: CadAssetMeta): Promise<void> {
    if (!props.editingEnabled || converting || saving || applyingAssetId !== null) {
      return;
    }
    if (props.hasUnsavedCode && !confirmDiscardsUnsavedEdits('Using this CAD file in the model')) {
      return;
    }
    const targetProjectId = props.projectId;
    setActionError('');
    setApplyingAssetId(asset.cadAssetId);
    try {
      const scadCode = generateCadImportScad(
        {
          filename: asset.filename,
          originalFilename: asset.originalFilename,
          storedFormat: asset.storedFormat,
        },
        {
          extrudeHeightMm: DEFAULT_EXTRUDE_HEIGHT,
          svgDpi: DEFAULT_SVG_DPI,
          center2d: true,
        },
      );
      await props.onSaveVersion(scadCode, 'cad_import', `Imported ${asset.originalFilename}`);
    } catch (caught) {
      if (projectIdRef.current !== targetProjectId) {
        return;
      }
      setActionError(formatActionError(caught, 'Unable to use CAD file in the model.'));
    } finally {
      if (projectIdRef.current === targetProjectId) {
        setApplyingAssetId(null);
      }
    }
  }

  const combinedError = actionError.length > 0 ? actionError : props.error;
  const busy = converting || saving || applyingAssetId !== null;
  const showTransformControls = stagedFileFormat.length > 0 && isMeshOrBrepFormat(stagedFileFormat);
  const show2dControls = stagedFileFormat.length > 0 && is2dCadFormat(stagedFileFormat);

  return (
    <div className="cad-panel">
      <div className="cad-panel-head">
        <h2 className="panel-title">CAD Files</h2>
      </div>

      <ErrorBanner message={combinedError} />

      {props.isOwner && (
        <div
          className={`cad-dropzone${dragActive ? ' cad-dropzone-active' : ''}`}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          <input
            ref={fileInputRef}
            type="file"
            accept={CAD_FILE_ACCEPT}
            className="cad-file-input"
            onChange={handleFileInputChange}
          />
          <button
            type="button"
            className="btn btn-primary cad-upload-btn"
            onClick={handleBrowseClick}
            disabled={saving || applyingAssetId !== null}
          >
            Choose CAD File
          </button>
          <p className="cad-dropzone-copy muted">or drag &amp; drop a CAD, mesh, or 2D file</p>
          <p className="cad-formats-hint muted">{SUPPORTED_FORMATS_HINT}</p>
        </div>
      )}

      {converting && (
        <div className="cad-progress" role="status" aria-live="polite">
          <span>{progressStatus.length > 0 ? progressStatus : 'Converting CAD file…'}</span>
        </div>
      )}

      {props.isOwner && stagedResult !== null && (
        <section className="cad-staged-card" aria-label="Staged CAD file">
          <div className="cad-staged-head">
            <p className="cad-filename" title={stagedResult.originalFilename}>
              {stagedResult.originalFilename}
            </p>
            <span className="cad-format-badge">
              {stagedResult.kind === 'scad'
                ? 'SCAD'
                : formatConversionBadge(stagedResult.sourceFormat, stagedResult.storedFormat)}
            </span>
          </div>

          {stagedResult.kind === 'asset' &&
            hasDimensions(stagedResult.sizeX, stagedResult.sizeY, stagedResult.sizeZ) && (
              <p className="cad-metrics muted">
                {formatDimensions(stagedResult.sizeX, stagedResult.sizeY, stagedResult.sizeZ)}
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
                  value={String(scaleFactor)}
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
                  checked={rotateYUpToZUp}
                  onChange={handleRotateChange}
                  disabled={busy}
                />
                <span>Y-up → Z-up</span>
              </label>

              <label className="cad-checkbox-label">
                <input
                  type="checkbox"
                  checked={centerOnBuildPlate}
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

              {stagedFileFormat === 'svg' && (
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
                disabled={converting}
              >
                Download STL
              </button>
            )}

            <button
              type="button"
              className="btn btn-ghost cad-action-btn"
              onClick={clearStaged}
              disabled={saving}
            >
              Cancel
            </button>
          </div>
        </section>
      )}

      {props.loading && props.cadAssets.length === 0 ? (
        <p className="muted cad-panel-empty">Loading CAD files…</p>
      ) : null}

      {!props.loading && props.cadAssets.length === 0 ? (
        <p className="muted cad-panel-empty">
          {props.isOwner
            ? 'No CAD files saved yet. Upload a STEP, STL, OBJ, SVG, or other CAD file to convert or import.'
            : 'No CAD files in this project.'}
        </p>
      ) : null}

      {props.cadAssets.length > 0 && (
        <ul className="cad-list">
          {props.cadAssets.map((asset) => {
            const isApplying = applyingAssetId === asset.cadAssetId;
            const downloadLabel =
              asset.storedFormat === 'stl'
                ? 'Download STL'
                : `Download ${asset.storedFormat.toUpperCase()}`;
            return (
              <li key={asset.cadAssetId} className="cad-item">
                <div className="cad-item-head">
                  <p className="cad-filename" title={asset.originalFilename}>
                    {asset.originalFilename}
                  </p>
                  <span className="cad-format-badge">
                    {formatConversionBadge(asset.sourceFormat, asset.storedFormat)}
                  </span>
                </div>

                <div className="cad-item-meta muted">
                  {hasDimensions(asset.sizeX, asset.sizeY, asset.sizeZ) && (
                    <span>{formatDimensions(asset.sizeX, asset.sizeY, asset.sizeZ)}</span>
                  )}
                  <span>
                    {asset.triangleCount > 0
                      ? `${asset.triangleCount.toLocaleString()} tris · ${formatByteLength(asset.byteLength)}`
                      : formatByteLength(asset.byteLength)}
                  </span>
                </div>

                <div className="cad-item-actions">
                  <a
                    href={getCadAssetUrl(asset.cadAssetId)}
                    download={buildDownloadFilename(asset.originalFilename, asset.storedFormat)}
                    className="btn btn-ghost cad-action-btn cad-download-link"
                  >
                    {downloadLabel}
                  </a>
                  {props.isOwner && (
                    <button
                      type="button"
                      className="btn btn-primary cad-action-btn"
                      onClick={() => handleUseAssetInModel(asset)}
                      disabled={!props.editingEnabled || busy}
                      title={
                        props.editingEnabled
                          ? undefined
                          : 'Switch to the latest version to import into the model'
                      }
                    >
                      {isApplying ? 'Applying…' : 'Use in model'}
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
