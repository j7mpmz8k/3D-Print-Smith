import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent, DragEvent } from 'react';
import type { CadAssetMeta, CadStoredFormat } from '../api/cadAssetsApi';
import { formatActionError } from '../api/httpClient';
import type { VersionSaveSource } from '../hooks/useProject';
import {
  CAD_FILE_ACCEPT,
  cancelCadConversion,
  convertCadFile,
  detectCadFormat,
} from '../lib/cadConverter';
import type { CadConversionResult, CadImportTransform } from '../lib/cadConverter';
import { isRasterImageFile } from '../lib/imageUtils';
import CadAssetList from './CadAssetList';
import CadStagedCard from './CadStagedCard';
import ErrorBanner from './ErrorBanner';
import './CadPanel.css';

interface CadPanelProps {
  projectId: number;
  cadAssets: CadAssetMeta[];
  scadCode: string;
  loading: boolean;
  error: string;
  isOwner: boolean;
  editingEnabled: boolean;
  aiGenerating: boolean;
  hasUnsavedCode: boolean;
  droppedCadFile: File | null;
  onDroppedCadConsumed: () => void;
  onUploadCadAsset: (
    file: Blob,
    filename: string,
    storedFormat: CadStoredFormat,
    sourceFormat: string,
  ) => Promise<CadAssetMeta>;
  onDeleteCadAsset: (cadAssetId: number) => Promise<void>;
  onSaveVersion: (
    scadCode: string,
    source: VersionSaveSource,
    prompt: string | null,
  ) => Promise<void>;
}

const DEFAULT_TRANSFORM: CadImportTransform = {
  scaleFactor: 1,
  rotateYUpToZUp: false,
  centerOnBuildPlate: true,
};
const SUPPORTED_FORMATS_HINT =
  'STEP, IGES, BREP, STL, OBJ, PLY, 3MF, GLB/GLTF, AMF, DAE, OFF, SVG, DXF, SCAD';

function hasFileTransfer(event: DragEvent<HTMLElement>): boolean {
  const types = event.dataTransfer.types;
  for (const item of types) {
    if (item === 'Files') {
      return true;
    }
  }
  return false;
}

export default function CadPanel(props: CadPanelProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const projectIdRef = useRef<number>(props.projectId);
  projectIdRef.current = props.projectId;
  const conversionRequestIdRef = useRef<number>(0);

  const [stagedFile, setStagedFile] = useState<File | null>(null);
  const [stagedFileFormat, setStagedFileFormat] = useState('');
  const [stagedResult, setStagedResult] = useState<CadConversionResult | null>(null);
  const [transform, setTransform] = useState<CadImportTransform>(DEFAULT_TRANSFORM);
  const [converting, setConverting] = useState(false);
  const [progressStatus, setProgressStatus] = useState('');
  const [savingStaged, setSavingStaged] = useState(false);
  const [applyingAsset, setApplyingAsset] = useState(false);
  const [deletingAsset, setDeletingAsset] = useState(false);
  const [actionError, setActionError] = useState('');
  const [dragActive, setDragActive] = useState(false);

  useEffect(() => {
    conversionRequestIdRef.current += 1;
    cancelCadConversion();
    setStagedFile(null);
    setStagedFileFormat('');
    setStagedResult(null);
    setTransform(DEFAULT_TRANSFORM);
    setConverting(false);
    setProgressStatus('');
    setSavingStaged(false);
    setApplyingAsset(false);
    setDeletingAsset(false);
    setActionError('');
    setDragActive(false);
  }, [props.projectId]);

  useEffect(() => {
    return () => {
      conversionRequestIdRef.current += 1;
      cancelCadConversion();
    };
  }, []);

  function clearStaged(): void {
    conversionRequestIdRef.current += 1;
    cancelCadConversion();
    setStagedFile(null);
    setStagedFileFormat('');
    setStagedResult(null);
    setTransform(DEFAULT_TRANSFORM);
    setConverting(false);
    setProgressStatus('');
    setActionError('');
  }

  async function runConversion(
    file: File,
    nextTransform: CadImportTransform,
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
      const result = await convertCadFile(file, nextTransform, (status) => {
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
    if (savingStaged || applyingAsset || deletingAsset) {
      return;
    }
    let detectedFormat: string;
    try {
      detectedFormat = detectCadFormat(file.name);
    } catch (caught) {
      setActionError(formatActionError(caught, 'Unsupported CAD format.'));
      return;
    }

    conversionRequestIdRef.current += 1;
    cancelCadConversion();
    setTransform(DEFAULT_TRANSFORM);
    setStagedFile(file);
    setStagedFileFormat(detectedFormat);
    void runConversion(file, DEFAULT_TRANSFORM, true);
  }

  const onDroppedCadConsumed = props.onDroppedCadConsumed;
  const stageSelectedFileRef = useRef(stageSelectedFile);
  stageSelectedFileRef.current = stageSelectedFile;

  useEffect(() => {
    if (props.droppedCadFile === null) {
      return;
    }
    const file = props.droppedCadFile;
    onDroppedCadConsumed();
    if (props.isOwner) {
      stageSelectedFileRef.current(file);
    }
  }, [props.droppedCadFile, props.isOwner, onDroppedCadConsumed]);

  function handleBrowseClick(): void {
    const input = fileInputRef.current;
    if (input !== null && !savingStaged && !applyingAsset && !deletingAsset) {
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
    if (!hasFileTransfer(event)) {
      return;
    }
    event.preventDefault();
    if (!dragActive) {
      setDragActive(true);
    }
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>): void {
    if (!hasFileTransfer(event)) {
      return;
    }
    event.preventDefault();
    if (
      event.relatedTarget instanceof Node &&
      event.currentTarget.contains(event.relatedTarget)
    ) {
      return;
    }
    setDragActive(false);
  }

  function handleDrop(event: DragEvent<HTMLDivElement>): void {
    if (!hasFileTransfer(event)) {
      return;
    }
    setDragActive(false);
    const files = event.dataTransfer.files;
    if (files.length === 0) {
      return;
    }
    const dropped = files[0];
    if (isRasterImageFile(dropped)) {
      // Let raster images bubble cleanly to the workspace drop handler so
      // AssetsPanel switches to the Images tab without flashing a CAD error.
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    stageSelectedFile(dropped);
  }

  function handleTransformChange(nextTransform: CadImportTransform): void {
    setTransform(nextTransform);
    if (stagedFile !== null) {
      void runConversion(stagedFile, nextTransform, false);
    }
  }

  const combinedError = actionError.length > 0 ? actionError : props.error;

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
            disabled={savingStaged || applyingAsset || deletingAsset}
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
          <button
            type="button"
            className="btn btn-ghost cad-action-btn"
            onClick={clearStaged}
          >
            Cancel
          </button>
        </div>
      )}

      {props.isOwner && stagedResult !== null && (
        <CadStagedCard
          projectId={props.projectId}
          stagedFile={stagedFile}
          stagedFileFormat={stagedFileFormat}
          stagedResult={stagedResult}
          transform={transform}
          editingEnabled={props.editingEnabled}
          hasUnsavedCode={props.hasUnsavedCode}
          converting={converting}
          externalBusy={applyingAsset || deletingAsset}
          onTransformChange={handleTransformChange}
          onSavingChange={setSavingStaged}
          onError={setActionError}
          onUploadCadAsset={props.onUploadCadAsset}
          onSaveVersion={props.onSaveVersion}
          onCancel={clearStaged}
        />
      )}

      <CadAssetList
        projectId={props.projectId}
        cadAssets={props.cadAssets}
        scadCode={props.scadCode}
        loading={props.loading}
        isOwner={props.isOwner}
        editingEnabled={props.editingEnabled}
        aiGenerating={props.aiGenerating}
        hasUnsavedCode={props.hasUnsavedCode}
        externalBusy={converting || savingStaged}
        onApplyingChange={setApplyingAsset}
        onDeletingChange={setDeletingAsset}
        onError={setActionError}
        onDeleteCadAsset={props.onDeleteCadAsset}
        onSaveVersion={props.onSaveVersion}
      />
    </div>
  );
}
