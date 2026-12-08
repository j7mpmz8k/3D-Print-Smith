import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { formatActionError } from '../api/httpClient';
import type { AiFixRequest } from '../hooks/useViewportBridge';
import type { ParsedModel } from '../lib/laserUtils';
import { exportModelFile, type ExportFormat } from '../lib/meshExporter';
import type { PrintabilityAnalysis } from '../lib/printabilityCheck';
import { extractCadAssetReferences } from '../lib/scadCadRefs';
import ErrorBanner from './ErrorBanner';

const BUILD_PLATE_MM = 220;

interface ModelPreviewToolbarProps {
  projectId: number;
  scadCode: string;
  laserClearTick: number;
  isOwner: boolean;
  editingEnabled: boolean;
  parsedModel: ParsedModel | null;
  printability: PrintabilityAnalysis | null;
  activeTool: 'none' | 'laser' | 'edit3d' | 'measure';
  wireframe: boolean;
  backlit: boolean;
  sectionActive: boolean;
  showOverhangs: boolean;
  exportReady: boolean;
  exportStl: ArrayBuffer | null;
  exportFileName: string | null;
  fixingWithAi: boolean;
  fixingTarget: AiFixRequest['kind'] | null;
  fixError: string;
  showFixSettingsLink: boolean;
  onFixWithAi: ((request: AiFixRequest) => void) | null;
  onToggleTool: (tool: 'laser' | 'edit3d' | 'measure') => void;
  onResetView: () => void;
  onToggleWireframe: () => void;
  onToggleBacklit: () => void;
  onToggleSection: () => void;
  onToggleOverhangs: () => void;
}

function formatMm(value: number): string {
  return value.toFixed(1);
}

function controlClassName(active: boolean): string {
  if (active) {
    return 'btn btn-ghost model-preview-control model-preview-control-active';
  }
  return 'btn btn-ghost model-preview-control';
}

function hasImportedMeshAsset(scadCode: string): boolean {
  const cadRefs = extractCadAssetReferences(scadCode);
  for (const ref of cadRefs) {
    if (ref.filename.endsWith('.stl') || ref.filename.endsWith('.off')) {
      return true;
    }
  }
  return false;
}

export default function ModelPreviewToolbar(props: ModelPreviewToolbarProps) {
  const [exportingFormat, setExportingFormat] = useState<ExportFormat | null>(null);
  const [exportError, setExportError] = useState('');

  const mountedRef = useRef(true);
  const projectIdRef = useRef(props.projectId);
  projectIdRef.current = props.projectId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setExportError('');
  }, [props.projectId, props.scadCode, props.laserClearTick]);

  const parsedModel = props.parsedModel;
  const printability = props.printability;

  const importsMeshAsset = useMemo(
    () => hasImportedMeshAsset(props.scadCode),
    [props.scadCode],
  );

  async function handleExport(format: ExportFormat): Promise<void> {
    if (
      exportingFormat !== null
      || !props.exportReady
      || props.exportStl === null
      || props.exportFileName === null
      || parsedModel === null
    ) {
      return;
    }
    const targetProjectId = props.projectId;
    setExportingFormat(format);
    setExportError('');
    try {
      await exportModelFile(
        props.exportStl,
        parsedModel.geometry,
        props.exportFileName,
        format,
      );
    } catch (caught) {
      if (mountedRef.current && projectIdRef.current === targetProjectId) {
        setExportError(formatActionError(caught, 'Unable to export 3D model.'));
      }
    } finally {
      if (mountedRef.current) {
        setExportingFormat(null);
      }
    }
  }

  const exceedsBuildPlate =
    parsedModel !== null
    && (parsedModel.dimensions.x > BUILD_PLATE_MM || parsedModel.dimensions.y > BUILD_PLATE_MM);

  const exportDisabled =
    !props.exportReady
    || props.exportStl === null
    || props.exportFileName === null
    || parsedModel === null
    || exportingFormat !== null;

  let overhangBadgeLabel = '';
  if (props.showOverhangs && printability !== null) {
    if (printability.overhangTriangleCount > 0) {
      const pctText =
        printability.overhangPercent > 0 ? String(printability.overhangPercent) : '<0.1';
      overhangBadgeLabel = `${pctText}% overhangs (>45°)`;
    } else {
      overhangBadgeLabel = 'No steep overhangs (>45°)';
    }
  }

  let floatingWarningLabel = '';
  if (printability !== null && printability.floatingIslandCount > 0) {
    floatingWarningLabel =
      printability.floatingIslandCount === 1
        ? 'Floating part detected — needs supports'
        : `Floating parts (${printability.floatingIslandCount}) — needs supports`;
  }

  const showMeshHealth = printability !== null && printability.totalTriangleCount > 0;
  const canFixPrintability =
    props.isOwner && props.exportReady && props.onFixWithAi !== null;
  let openEdgesTooltip = '';
  if (printability !== null && !printability.isWatertight) {
    if (importsMeshAsset) {
      openEdgesTooltip =
        'Non-manifold edge(s) may live inside the imported .stl/.off mesh file. OpenSCAD code cannot repair triangles inside an imported mesh; most slicers auto-repair minor pinch edges on import.';
    } else {
      openEdgesTooltip =
        'Non-manifold or open edges detected in the rendered OpenSCAD geometry.';
    }
  }

  return (
    <>
      <div className="model-preview-toolbar">
        <div className="model-preview-meta">
          <div className="model-preview-dimensions">
            {parsedModel !== null ? (
              <span>
                {formatMm(parsedModel.dimensions.x)} × {formatMm(parsedModel.dimensions.y)} ×{' '}
                {formatMm(parsedModel.dimensions.z)} mm
              </span>
            ) : (
              <span className="muted">No model rendered</span>
            )}
          </div>
          {showMeshHealth && printability !== null ? (
            <span className="model-preview-badge-group">
              <span
                className={
                  printability.isWatertight
                    ? 'model-preview-mesh-badge model-preview-mesh-badge-ok'
                    : 'model-preview-mesh-badge model-preview-mesh-badge-warn'
                }
                role="status"
                title={openEdgesTooltip.length > 0 ? openEdgesTooltip : undefined}
              >
                {printability.isWatertight
                  ? 'Watertight'
                  : `Open edges (${printability.openEdgeCount})`}
              </span>
              {canFixPrintability && printability.openEdgeCount > 0 && !importsMeshAsset ? (
                <button
                  type="button"
                  className="btn model-preview-warn-fix-btn"
                  disabled={props.fixingWithAi}
                  aria-label="Fix non-manifold open edges with AI"
                  onClick={() => {
                    if (props.onFixWithAi !== null) {
                      props.onFixWithAi({
                        kind: 'openEdges',
                        openEdgeCount: printability.openEdgeCount,
                      });
                    }
                  }}
                >
                  {props.fixingTarget === 'openEdges' ? 'Fixing…' : 'Fix with AI'}
                </button>
              ) : null}
            </span>
          ) : null}
          {exceedsBuildPlate ? (
            <span className="model-preview-plate-warning" role="status">
              Exceeds 220×220 mm plate
            </span>
          ) : null}
          {floatingWarningLabel.length > 0 && printability !== null ? (
            <span className="model-preview-badge-group">
              <span className="model-preview-floating-warning" role="status">
                {floatingWarningLabel}
              </span>
              {canFixPrintability && printability.floatingIslandCount > 0 ? (
                <button
                  type="button"
                  className="btn model-preview-warn-fix-btn"
                  disabled={props.fixingWithAi}
                  aria-label="Fix floating parts with AI"
                  onClick={() => {
                    if (props.onFixWithAi !== null) {
                      props.onFixWithAi({
                        kind: 'floatingParts',
                        floatingIslandCount: printability.floatingIslandCount,
                      });
                    }
                  }}
                >
                  {props.fixingTarget === 'floatingParts' ? 'Fixing…' : 'Fix with AI'}
                </button>
              ) : null}
            </span>
          ) : null}
          {overhangBadgeLabel.length > 0 && printability !== null ? (
            <span
              className={
                printability.overhangTriangleCount > 0
                  ? 'model-preview-overhang-badge model-preview-overhang-badge-warn'
                  : 'model-preview-overhang-badge model-preview-overhang-badge-ok'
              }
              role="status"
            >
              {overhangBadgeLabel}
            </span>
          ) : null}
        </div>
        <div className="model-preview-actions">
          {props.isOwner ? (
            <>
              <button
                type="button"
                className={controlClassName(props.activeTool === 'laser')}
                aria-pressed={props.activeTool === 'laser'}
                disabled={!props.editingEnabled || parsedModel === null}
                onClick={() => props.onToggleTool('laser')}
              >
                Laser
              </button>
              <button
                type="button"
                className={controlClassName(props.activeTool === 'edit3d')}
                aria-pressed={props.activeTool === 'edit3d'}
                disabled={!props.editingEnabled || parsedModel === null}
                onClick={() => props.onToggleTool('edit3d')}
              >
                3D Edit
              </button>
            </>
          ) : null}
          <button
            type="button"
            className={controlClassName(props.activeTool === 'measure')}
            aria-pressed={props.activeTool === 'measure'}
            title="Measure distance (M)"
            disabled={parsedModel === null}
            onClick={() => props.onToggleTool('measure')}
          >
            Measure
          </button>
          <button
            type="button"
            className={controlClassName(props.sectionActive)}
            aria-pressed={props.sectionActive}
            title="Inspect horizontal Z cross-section"
            disabled={parsedModel === null}
            onClick={props.onToggleSection}
          >
            Section
          </button>
          <button
            type="button"
            className={controlClassName(props.backlit)}
            aria-pressed={props.backlit}
            title="Warm backlit lithophane preview"
            disabled={parsedModel === null}
            onClick={props.onToggleBacklit}
          >
            Backlit
          </button>
          <button
            type="button"
            className="btn btn-ghost model-preview-control"
            title="Reset camera view (F)"
            disabled={parsedModel === null}
            onClick={props.onResetView}
          >
            Reset View
          </button>
          <button
            type="button"
            className={controlClassName(props.wireframe)}
            aria-pressed={props.wireframe}
            title="Toggle wireframe (W)"
            disabled={parsedModel === null}
            onClick={props.onToggleWireframe}
          >
            Wireframe
          </button>
          <button
            type="button"
            className={controlClassName(props.showOverhangs)}
            aria-pressed={props.showOverhangs}
            disabled={parsedModel === null}
            onClick={props.onToggleOverhangs}
          >
            Overhangs
          </button>
          <div className="model-preview-export-group" role="group" aria-label="Export 3D model">
            <button
              type="button"
              className="btn btn-primary model-preview-download"
              disabled={exportDisabled}
              onClick={() => {
                void handleExport('stl');
              }}
            >
              Download STL
            </button>
            <button
              type="button"
              className="btn btn-ghost model-preview-export-btn"
              title="Download 3MF package (millimeters)"
              disabled={exportDisabled}
              onClick={() => {
                void handleExport('3mf');
              }}
            >
              {exportingFormat === '3mf' ? '3MF…' : '3MF'}
            </button>
            <button
              type="button"
              className="btn btn-ghost model-preview-export-btn"
              title="Download Wavefront OBJ"
              disabled={exportDisabled}
              onClick={() => {
                void handleExport('obj');
              }}
            >
              {exportingFormat === 'obj' ? 'OBJ…' : 'OBJ'}
            </button>
            <button
              type="button"
              className="btn btn-ghost model-preview-export-btn"
              title="Download binary glTF (GLB, Y-up, mm)"
              disabled={exportDisabled}
              onClick={() => {
                void handleExport('glb');
              }}
            >
              {exportingFormat === 'glb' ? 'GLB…' : 'GLB'}
            </button>
          </div>
        </div>
      </div>

      {exportError.length > 0 ? (
        <div className="model-preview-export-error">
          <ErrorBanner message={exportError} />
        </div>
      ) : null}

      {props.fixError.length > 0 ? (
        <div className="model-preview-toolbar-fix-feedback">
          <ErrorBanner message={props.fixError} />
          {props.showFixSettingsLink ? (
            <Link to="/settings" className="btn btn-ghost model-preview-settings-link">
              Open AI Settings
            </Link>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
