import { useEffect, useRef, useState } from 'react';
import { getCadAssetUrl } from '../api/cadAssetsApi';
import type { CadAssetMeta } from '../api/cadAssetsApi';
import { formatActionError, getApiErrorMessage } from '../api/httpClient';
import type { VersionSaveSource } from '../hooks/useProject';
import {
  formatCadConversionBadge,
  formatCadDimensions,
  generateCadImportScad,
  hasCadDimensions,
} from '../lib/cadConverter';
import { extractCadAssetReferences } from '../lib/scadCadRefs';
import CadAssetThumb from './CadAssetThumb';

interface CadAssetListProps {
  projectId: number;
  cadAssets: CadAssetMeta[];
  scadCode: string;
  loading: boolean;
  isOwner: boolean;
  editingEnabled: boolean;
  aiGenerating: boolean;
  hasUnsavedCode: boolean;
  externalBusy: boolean;
  onApplyingChange: (applying: boolean) => void;
  onDeletingChange: (deleting: boolean) => void;
  onError: (message: string) => void;
  onDeleteCadAsset: (cadAssetId: number) => Promise<void>;
  onSaveVersion: (
    scadCode: string,
    source: VersionSaveSource,
    prompt: string | null,
  ) => Promise<void>;
}

const DEFAULT_EXTRUDE_HEIGHT = 5;
const DEFAULT_SVG_DPI = 96;

function formatByteLength(byteLength: number): string {
  if (byteLength >= 1024 * 1024) {
    return `${(byteLength / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (byteLength >= 1024) {
    return `${Math.max(1, Math.round(byteLength / 1024))} KB`;
  }
  return `${byteLength} B`;
}

export default function CadAssetList(props: CadAssetListProps) {
  const projectIdRef = useRef<number>(props.projectId);
  projectIdRef.current = props.projectId;
  const [applyingAssetId, setApplyingAssetId] = useState<number | null>(null);
  const [deletingCadAssetId, setDeletingCadAssetId] = useState<number | null>(null);

  useEffect(() => {
    setApplyingAssetId(null);
    setDeletingCadAssetId(null);
  }, [props.projectId]);

  async function handleUseAssetInModel(asset: CadAssetMeta): Promise<void> {
    if (
      !props.editingEnabled
      || props.externalBusy
      || applyingAssetId !== null
      || deletingCadAssetId !== null
    ) {
      return;
    }
    if (
      props.hasUnsavedCode &&
      !window.confirm(
        'Using this CAD file in the model will create a new version and discard your unsaved code edits. Continue?',
      )
    ) {
      return;
    }

    const targetProjectId = props.projectId;
    props.onError('');
    setApplyingAssetId(asset.cadAssetId);
    props.onApplyingChange(true);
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
      props.onError(formatActionError(caught, 'Unable to use CAD file in the model.'));
    } finally {
      if (projectIdRef.current === targetProjectId) {
        setApplyingAssetId(null);
        props.onApplyingChange(false);
      }
    }
  }

  async function handleDeleteAsset(asset: CadAssetMeta): Promise<void> {
    if (
      deletingCadAssetId !== null
      || applyingAssetId !== null
      || props.externalBusy
      || props.aiGenerating
    ) {
      return;
    }
    const confirmed = window.confirm(
      `Delete "${asset.originalFilename}"? This cannot be undone.`,
    );
    if (!confirmed) {
      return;
    }

    const targetProjectId = props.projectId;
    props.onError('');
    setDeletingCadAssetId(asset.cadAssetId);
    props.onDeletingChange(true);
    try {
      await props.onDeleteCadAsset(asset.cadAssetId);
    } catch (caught) {
      if (projectIdRef.current !== targetProjectId) {
        return;
      }
      props.onError(getApiErrorMessage(caught));
    } finally {
      if (projectIdRef.current === targetProjectId) {
        setDeletingCadAssetId(null);
        props.onDeletingChange(false);
      }
    }
  }

  if (props.loading && props.cadAssets.length === 0) {
    return <p className="muted cad-panel-empty">Loading CAD files…</p>;
  }

  if (props.cadAssets.length === 0) {
    return (
      <p className="muted cad-panel-empty">
        {props.isOwner
          ? 'No CAD files saved yet. Upload a STEP, STL, OBJ, SVG, or other CAD file to convert or import.'
          : 'No CAD files in this project.'}
      </p>
    );
  }

  const activeCadAssetIds = new Set<number>();
  for (const ref of extractCadAssetReferences(props.scadCode)) {
    activeCadAssetIds.add(ref.cadAssetId);
  }

  const busy = props.externalBusy || applyingAssetId !== null || deletingCadAssetId !== null;
  const deleteDisabled = busy || props.aiGenerating;

  return (
    <ul className="cad-list">
      {props.cadAssets.map((asset) => {
        const isApplying = applyingAssetId === asset.cadAssetId;
        const isDeleting = deletingCadAssetId === asset.cadAssetId;
        const inModel = activeCadAssetIds.has(asset.cadAssetId);
        const downloadLabel =
          asset.storedFormat === 'stl'
            ? 'Download STL'
            : `Download ${asset.storedFormat.toUpperCase()}`;
        return (
          <li key={asset.cadAssetId} className="cad-item">
            <div className="cad-item-row">
              <CadAssetThumb
                cadAssetId={asset.cadAssetId}
                originalFilename={asset.originalFilename}
                hasThumbnail={asset.hasThumbnail}
              />
              <div className="cad-item-body">
                <div className="cad-item-head">
                  <p className="cad-filename" title={asset.originalFilename}>
                    {asset.originalFilename}
                  </p>
                </div>

                <div className="cad-item-badges">
                  <span className="cad-format-badge">
                    {formatCadConversionBadge(asset.sourceFormat, asset.storedFormat)}
                  </span>
                  {inModel && <span className="cad-in-model-badge">In model</span>}
                </div>

                <div className="cad-item-meta muted">
                  {hasCadDimensions(asset.sizeX, asset.sizeY, asset.sizeZ) && (
                    <span>{formatCadDimensions(asset.sizeX, asset.sizeY, asset.sizeZ)}</span>
                  )}
                  <span>
                    {asset.triangleCount > 0
                      ? `${asset.triangleCount.toLocaleString()} tris · ${formatByteLength(asset.byteLength)}`
                      : formatByteLength(asset.byteLength)}
                  </span>
                </div>
              </div>
            </div>

            <div className="cad-item-actions">
              <a
                href={getCadAssetUrl(asset.cadAssetId)}
                download={asset.filename}
                className="btn btn-ghost cad-action-btn cad-download-link"
              >
                {downloadLabel}
              </a>
              {props.isOwner && (
                <>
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
                  <button
                    type="button"
                    className="btn btn-ghost cad-action-btn cad-delete-btn"
                    onClick={() => handleDeleteAsset(asset)}
                    disabled={deleteDisabled}
                    title={
                      props.aiGenerating
                        ? 'Wait for the current AI generation to finish'
                        : undefined
                    }
                  >
                    {isDeleting ? 'Deleting…' : 'Delete'}
                  </button>
                </>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
