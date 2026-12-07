import { useEffect, useRef, useState } from 'react';
import { getCadAssetUrl } from '../api/cadAssetsApi';
import type { CadAssetMeta } from '../api/cadAssetsApi';
import { formatActionError } from '../api/httpClient';
import type { VersionSaveSource } from '../hooks/useProject';
import {
  formatCadConversionBadge,
  formatCadDimensions,
  generateCadImportScad,
  hasCadDimensions,
} from '../lib/cadConverter';

interface CadAssetListProps {
  projectId: number;
  cadAssets: CadAssetMeta[];
  loading: boolean;
  isOwner: boolean;
  editingEnabled: boolean;
  hasUnsavedCode: boolean;
  externalBusy: boolean;
  onApplyingChange: (applying: boolean) => void;
  onError: (message: string) => void;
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

  useEffect(() => {
    setApplyingAssetId(null);
  }, [props.projectId]);

  async function handleUseAssetInModel(asset: CadAssetMeta): Promise<void> {
    if (!props.editingEnabled || props.externalBusy || applyingAssetId !== null) {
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

  const busy = props.externalBusy || applyingAssetId !== null;

  return (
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
                {formatCadConversionBadge(asset.sourceFormat, asset.storedFormat)}
              </span>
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

            <div className="cad-item-actions">
              <a
                href={getCadAssetUrl(asset.cadAssetId)}
                download={asset.filename}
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
  );
}
