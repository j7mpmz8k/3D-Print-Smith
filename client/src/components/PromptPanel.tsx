import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent, KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Link } from 'react-router-dom';
import type { AiLaserHighlight } from '../api/aiApi';
import type { CadAssetMeta, CadStoredFormat } from '../api/cadAssetsApi';
import { getApiErrorMessage, isAbortError, shouldShowAiSettingsLink } from '../api/httpClient';
import type { ImageMeta } from '../api/imagesApi';
import type { VersionDetail } from '../api/versionsApi';
import type { VersionSaveSource } from '../hooks/useProject';
import { formatCadDimensions, hasCadDimensions } from '../lib/cadConverter';
import { getLaserColorHex, getLaserColorLabel } from '../lib/laserUtils';
import { extractCadAssetReferences } from '../lib/scadCadRefs';
import CadAssetThumb from './CadAssetThumb';
import ErrorBanner from './ErrorBanner';
import OrganicMeshPanel from './OrganicMeshPanel';
import './PromptPanel.css';

type AttachmentRole = 'none' | 'reference' | 'geometry' | 'both';
type PromptMode = 'parametric' | 'organic';

interface PromptPanelProps {
  projectId: number;
  scadCode: string;
  images: ImageMeta[];
  cadAssets: CadAssetMeta[];
  // False while viewing a historical version or while another AI job runs:
  // AI output creates versions, so generation must not run concurrently or
  // against anything other than the latest version.
  editingEnabled: boolean;
  aiGenerating: boolean;
  // True when the CodePanel holds unsaved edits that a new version would
  // silently wipe; generating confirms first.
  hasUnsavedCode: boolean;
  onOrganicBusyChange: (busy: boolean) => void;
  laserHighlights: AiLaserHighlight[];
  hasLaserStrokes: boolean;
  onClearLaserMarks: () => void;
  captureViewportSnapshot: (includeLaserOverlay: boolean) => string | null;
  onGenerate: (
    prompt: string,
    referenceImageIds: number[],
    geometryImageIds: number[],
    cadAssetIds: number[],
    viewportSnapshot: string | null,
    laserHighlights: AiLaserHighlight[],
    signal: AbortSignal,
  ) => Promise<void>;
  onApplyOrganicVersion: (version: VersionDetail, cadAsset: CadAssetMeta) => void;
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

const MAX_PROMPT_LENGTH = 4000;
const MAX_REFERENCE_IMAGES = 6;
const MAX_GEOMETRY_IMAGES = 10;
const MAX_CAD_ASSETS = 6;
const PROMPT_PLACEHOLDER =
  'Describe a 3D part or edit, e.g. phone stand 80 mm wide with 15 degree tilt...';

function parseRole(rawRole: string): AttachmentRole {
  switch (rawRole) {
    case 'reference':
      return 'reference';
    case 'geometry':
      return 'geometry';
    case 'both':
      return 'both';
    default:
      return 'none';
  }
}

function roleIncludes(role: AttachmentRole, target: 'reference' | 'geometry'): boolean {
  if (role === 'both') {
    return true;
  }
  return role === target;
}

export default function PromptPanel(props: PromptPanelProps) {
  const [mode, setMode] = useState<PromptMode>('parametric');
  const [prompt, setPrompt] = useState('');
  const [roles, setRoles] = useState<Record<number, AttachmentRole>>({});
  const [selectedCadIds, setSelectedCadIds] = useState<number[]>([]);
  const [includeViewport, setIncludeViewport] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState('');
  const [showSettingsLink, setShowSettingsLink] = useState(false);
  const [notice, setNotice] = useState('');

  // Latest projectId; async completions compare against it so a response that
  // arrives after the user navigated to another project never touches state.
  const projectIdRef = useRef<number>(props.projectId);
  projectIdRef.current = props.projectId;
  const abortControllerRef = useRef<AbortController | null>(null);
  const parametricTabRef = useRef<HTMLButtonElement | null>(null);
  const organicTabRef = useRef<HTMLButtonElement | null>(null);

  // Switching projects aborts any in-flight generation and wipes every local
  // input, so attachments picked for the previous project can never be sent.
  useEffect(() => {
    setMode('parametric');
    setPrompt('');
    setRoles({});
    setSelectedCadIds([]);
    setIncludeViewport(false);
    setGenerating(false);
    setError('');
    setShowSettingsLink(false);
    setNotice('');
    if (abortControllerRef.current !== null) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
  }, [props.projectId]);

  // Leaving the editor cancels the request instead of leaving it running.
  useEffect(() => {
    return () => {
      if (abortControllerRef.current !== null) {
        abortControllerRef.current.abort();
      }
    };
  }, []);

  let referenceCount = 0;
  let geometryCount = 0;
  for (const image of props.images) {
    const roleValue = roles[image.imageId];
    const role: AttachmentRole = roleValue === undefined ? 'none' : roleValue;
    if (roleIncludes(role, 'reference')) {
      referenceCount += 1;
    }
    if (roleIncludes(role, 'geometry')) {
      geometryCount += 1;
    }
  }

  function collectCountsForOthers(imageId: number): { reference: number; geometry: number } {
    let reference = 0;
    let geometry = 0;
    for (const image of props.images) {
      if (image.imageId === imageId) {
        continue;
      }
      const roleValue = roles[image.imageId];
      const role: AttachmentRole = roleValue === undefined ? 'none' : roleValue;
      if (roleIncludes(role, 'reference')) {
        reference += 1;
      }
      if (roleIncludes(role, 'geometry')) {
        geometry += 1;
      }
    }
    return { reference, geometry };
  }

  function handleRoleChange(imageId: number, nextRole: AttachmentRole): void {
    if (generating) {
      return;
    }
    const others = collectCountsForOthers(imageId);
    if (roleIncludes(nextRole, 'reference') && others.reference + 1 > MAX_REFERENCE_IMAGES) {
      setNotice(`At most ${MAX_REFERENCE_IMAGES} images can be attached as Reference.`);
      return;
    }
    if (roleIncludes(nextRole, 'geometry') && others.geometry + 1 > MAX_GEOMETRY_IMAGES) {
      setNotice(`At most ${MAX_GEOMETRY_IMAGES} images can be attached as Geometry.`);
      return;
    }
    setNotice('');
    setRoles((current) => {
      const next = { ...current };
      if (nextRole === 'none') {
        delete next[imageId];
      } else {
        next[imageId] = nextRole;
      }
      return next;
    });
  }

  const activeCadIdSet = new Set<number>(selectedCadIds);
  const activeSelectedCadIds: number[] = [];
  for (const asset of props.cadAssets) {
    if (activeCadIdSet.has(asset.cadAssetId)) {
      activeSelectedCadIds.push(asset.cadAssetId);
    }
  }

  const inModelCadAssetIds = new Set<number>();
  for (const ref of extractCadAssetReferences(props.scadCode)) {
    inModelCadAssetIds.add(ref.cadAssetId);
  }

  function handleCadToggle(cadAssetId: number): void {
    if (generating) {
      return;
    }
    if (activeCadIdSet.has(cadAssetId)) {
      setNotice('');
      setSelectedCadIds((current) => current.filter((id) => id !== cadAssetId));
      return;
    }
    if (activeSelectedCadIds.length >= MAX_CAD_ASSETS) {
      setNotice(`At most ${MAX_CAD_ASSETS} CAD files can be attached to a prompt.`);
      return;
    }
    setNotice('');
    setSelectedCadIds((current) => [...current, cadAssetId]);
  }

  function handlePromptChange(event: ChangeEvent<HTMLTextAreaElement>): void {
    setPrompt(event.target.value);
  }

  function handleCancel(): void {
    if (abortControllerRef.current !== null) {
      abortControllerRef.current.abort();
    }
  }

  async function handleGenerate(): Promise<void> {
    if (generating || props.editingEnabled === false || props.aiGenerating) {
      return;
    }
    const trimmedPrompt = prompt.trim();
    if (trimmedPrompt.length === 0) {
      setNotice('Describe the part or the edit you want before generating.');
      return;
    }
    if (props.hasUnsavedCode) {
      const confirmed = window.confirm(
        'Generating with AI will create a new version and discard your unsaved code edits. Continue?',
      );
      if (!confirmed) {
        return;
      }
    }

    const referenceImageIds: number[] = [];
    const geometryImageIds: number[] = [];
    for (const image of props.images) {
      const roleValue = roles[image.imageId];
      const role: AttachmentRole = roleValue === undefined ? 'none' : roleValue;
      if (roleIncludes(role, 'reference')) {
        referenceImageIds.push(image.imageId);
      }
      if (roleIncludes(role, 'geometry')) {
        geometryImageIds.push(image.imageId);
      }
    }

    const hasLaserMarks = props.hasLaserStrokes || props.laserHighlights.length > 0;
    const willIncludeViewport = hasLaserMarks || includeViewport;
    const viewportSnapshot = willIncludeViewport
      ? props.captureViewportSnapshot(hasLaserMarks)
      : null;

    const targetProjectId = props.projectId;
    const controller = new AbortController();
    abortControllerRef.current = controller;
    setError('');
    setShowSettingsLink(false);
    setNotice('');
    setGenerating(true);

    try {
      await props.onGenerate(
        trimmedPrompt,
        referenceImageIds,
        geometryImageIds,
        activeSelectedCadIds,
        viewportSnapshot,
        props.laserHighlights,
        controller.signal,
      );
      if (projectIdRef.current !== targetProjectId) {
        return;
      }
      // Success: useProject already selected the new version, so a blank
      // panel is ready for the next idea.
      setPrompt('');
      setRoles({});
      setSelectedCadIds([]);
      setIncludeViewport(false);
      setError('');
      setShowSettingsLink(false);
      setNotice('');
      props.onClearLaserMarks();
    } catch (caught) {
      if (projectIdRef.current !== targetProjectId) {
        return;
      }
      if (isAbortError(caught)) {
        setNotice('Generation cancelled.');
        return;
      }
      if (shouldShowAiSettingsLink(caught)) {
        setShowSettingsLink(true);
        setError(getApiErrorMessage(caught));
        return;
      }
      setError(getApiErrorMessage(caught));
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
      if (projectIdRef.current === targetProjectId) {
        setGenerating(false);
      }
    }
  }

  const trimmedLength = prompt.trim().length;
  const hasLaserMarks = props.hasLaserStrokes || props.laserHighlights.length > 0;
  const willIncludeViewport = hasLaserMarks || includeViewport;
  let laserHeading = 'Laser marks (visual overlay)';
  if (props.laserHighlights.length === 1) {
    laserHeading = 'Laser marks (1 marked region)';
  } else if (props.laserHighlights.length > 1) {
    laserHeading = `Laser marks (${props.laserHighlights.length} marked regions)`;
  }

  function handleModeTabKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    let nextMode: PromptMode | null = null;
    switch (event.key) {
      case 'ArrowLeft':
      case 'ArrowRight':
        nextMode = mode === 'parametric' ? 'organic' : 'parametric';
        break;
      case 'Home':
        nextMode = 'parametric';
        break;
      case 'End':
        nextMode = 'organic';
        break;
      default:
        return;
    }
    event.preventDefault();
    setMode(nextMode);
    if (nextMode === 'parametric' && parametricTabRef.current !== null) {
      parametricTabRef.current.focus();
    } else if (nextMode === 'organic' && organicTabRef.current !== null) {
      organicTabRef.current.focus();
    }
  }

  let generateButtonTitle: string | undefined = undefined;
  if (props.aiGenerating) {
    generateButtonTitle = 'Wait for the current AI generation to finish';
  } else if (!props.editingEnabled) {
    generateButtonTitle = 'Switch to the latest version to generate with AI';
  }

  return (
    <aside className="prompt-panel card" aria-label="AI prompt">
      <h2 className="panel-title">AI Prompt</h2>
      <div
        className="prompt-mode-tabs"
        role="tablist"
        aria-label="Generation mode"
        onKeyDown={handleModeTabKeyDown}
      >
        <button
          ref={parametricTabRef}
          id="prompt-tab-parametric"
          type="button"
          role="tab"
          tabIndex={mode === 'parametric' ? 0 : -1}
          aria-selected={mode === 'parametric'}
          aria-controls="prompt-panel-parametric"
          className={`prompt-mode-tab${mode === 'parametric' ? ' prompt-mode-tab-active' : ''}`}
          onClick={() => setMode('parametric')}
        >
          <span className="prompt-mode-title">Parametric CAD</span>
          <span className="prompt-mode-sub">OpenSCAD LLM</span>
        </button>
        <button
          ref={organicTabRef}
          id="prompt-tab-organic"
          type="button"
          role="tab"
          tabIndex={mode === 'organic' ? 0 : -1}
          aria-selected={mode === 'organic'}
          aria-controls="prompt-panel-organic"
          className={`prompt-mode-tab${mode === 'organic' ? ' prompt-mode-tab-active' : ''}`}
          onClick={() => setMode('organic')}
        >
          <span className="prompt-mode-title">Organic 3D</span>
          <span className="prompt-mode-sub">Diffusion / Mesh</span>
        </button>
      </div>

      <div
        id="prompt-panel-parametric"
        role="tabpanel"
        aria-labelledby="prompt-tab-parametric"
        className={mode === 'parametric' ? 'prompt-mode-panel' : undefined}
        hidden={mode !== 'parametric'}
      >
        <ErrorBanner message={error} />
      {showSettingsLink && (
        <Link to="/settings" className="btn btn-ghost prompt-settings-link">
          Open AI Settings
        </Link>
      )}
      {notice.length > 0 && (
        <p className="prompt-notice muted" role="status" aria-live="polite">
          {notice}
        </p>
      )}

      <div className="prompt-field">
        <label className="field-label" htmlFor="prompt-textarea">
          Tell the AI what to build or change
        </label>
        <textarea
          id="prompt-textarea"
          className="prompt-textarea"
          value={prompt}
          onChange={handlePromptChange}
          placeholder={PROMPT_PLACEHOLDER}
          maxLength={MAX_PROMPT_LENGTH}
          rows={4}
          disabled={generating}
        />
        <span className="prompt-counter muted">
          {prompt.length} / {MAX_PROMPT_LENGTH} characters
        </span>
      </div>

      {hasLaserMarks && (
        <div className="prompt-laser-box">
          <div className="prompt-laser-head">
            <span className="field-label">{laserHeading}</span>
            <button
              type="button"
              className="btn btn-ghost prompt-laser-clear"
              disabled={generating}
              onClick={props.onClearLaserMarks}
            >
              Clear marks
            </button>
          </div>
          {props.laserHighlights.length > 0 ? (
            <div className="prompt-laser-chips">
              {props.laserHighlights.map((highlight) => (
                <span key={highlight.color} className="prompt-laser-chip">
                  <span
                    className="prompt-laser-dot"
                    style={{ backgroundColor: getLaserColorHex(highlight.color) }}
                    aria-hidden="true"
                  />
                  <span>{getLaserColorLabel(highlight.color)}</span>
                </span>
              ))}
            </div>
          ) : (
            <p className="prompt-attachment-hint muted">
              Visual laser drawing attached to viewport snapshot (no 3D surface points hit).
            </p>
          )}
        </div>
      )}

      <div className="prompt-viewport-option">
        <label className="prompt-viewport-label">
          <input
            type="checkbox"
            checked={willIncludeViewport}
            disabled={generating || hasLaserMarks}
            onChange={(event) => setIncludeViewport(event.target.checked)}
          />
          <span>Include current 3D view</span>
        </label>
        <p className="prompt-attachment-hint muted">
          {hasLaserMarks
            ? 'Automatically included with Laser Pointer marks so the AI can see each colored region.'
            : 'Send a snapshot of the 3D viewport alongside your prompt for vision-capable AI models.'}
        </p>
      </div>

      {props.images.length > 0 && (
        <div className="prompt-attachments">
          <div className="prompt-attachments-head">
            <span className="field-label">Attachments</span>
            <span className="prompt-caps muted">
              {`Reference ${referenceCount}/${MAX_REFERENCE_IMAGES} · Geometry ${geometryCount}/${MAX_GEOMETRY_IMAGES}`}
            </span>
          </div>
          <ul className="prompt-attachment-list">
            {props.images.map((image) => {
              const roleValue = roles[image.imageId];
              const role: AttachmentRole = roleValue === undefined ? 'none' : roleValue;
              return (
                <li key={image.imageId} className="prompt-attachment">
                  <img
                    src={image.url}
                    alt={image.originalFilename}
                    className="prompt-attachment-thumb"
                    loading="lazy"
                  />
                  <div className="prompt-attachment-meta">
                    <span className="prompt-attachment-name" title={image.originalFilename}>
                      {image.originalFilename}
                    </span>
                    <select
                      className="prompt-role-select"
                      value={role}
                      onChange={(event) =>
                        handleRoleChange(image.imageId, parseRole(event.target.value))
                      }
                      disabled={generating}
                      aria-label={`Attachment role for ${image.originalFilename}`}
                    >
                      <option value="none">Not attached</option>
                      <option value="reference">Reference</option>
                      <option value="geometry">Geometry</option>
                      <option value="both">Both</option>
                    </select>
                  </div>
                </li>
              );
            })}
          </ul>
          <p className="prompt-attachment-hint muted">
            {`Reference images show the AI a sketch or photo of the goal; geometry images are
            exposed to the model code as img_<id>.png heightmaps for surface().`}
          </p>
        </div>
      )}

      {props.cadAssets.length > 0 && (
        <div className="prompt-attachments">
          <div className="prompt-attachments-head">
            <span className="field-label">CAD Files</span>
            <span className="prompt-caps muted">
              {`CAD ${activeSelectedCadIds.length}/${MAX_CAD_ASSETS}`}
            </span>
          </div>
          <ul className="prompt-attachment-list">
            {props.cadAssets.map((asset) => {
              const isSelected = activeCadIdSet.has(asset.cadAssetId);
              const inModel = inModelCadAssetIds.has(asset.cadAssetId);
              return (
                <li key={asset.cadAssetId} className="prompt-cad-attachment">
                  <label className="prompt-cad-label">
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onChange={() => handleCadToggle(asset.cadAssetId)}
                      disabled={generating}
                      aria-label={`Attach CAD file ${asset.originalFilename}`}
                    />
                    <CadAssetThumb
                      cadAssetId={asset.cadAssetId}
                      originalFilename={asset.originalFilename}
                      hasThumbnail={asset.hasThumbnail}
                    />
                    <span className="prompt-attachment-meta">
                      <span className="prompt-cad-name-row">
                        <span className="prompt-attachment-name" title={asset.originalFilename}>
                          {asset.originalFilename}
                        </span>
                        {inModel && <span className="cad-in-model-badge">In model</span>}
                      </span>
                      <span className="prompt-cad-sub muted">
                        <span>{asset.filename}</span>
                        {hasCadDimensions(asset.sizeX, asset.sizeY, asset.sizeZ) && (
                          <span>
                            {formatCadDimensions(asset.sizeX, asset.sizeY, asset.sizeZ)}
                          </span>
                        )}
                      </span>
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
          <p className="prompt-attachment-hint muted">
            {`Attached CAD files are shared with the AI alongside their dimensions so it can call
            import("cad_<id>.<ext>") for CSG edits.`}
          </p>
        </div>
      )}

      <div className="prompt-actions">
        {generating ? (
          <>
            <span className="prompt-thinking muted" role="status" aria-live="polite">
              AI is thinking…
            </span>
            <button type="button" className="btn btn-ghost prompt-cancel-btn" onClick={handleCancel}>
              Cancel
            </button>
          </>
        ) : (
          <button
            type="button"
            className="btn btn-primary prompt-generate-btn"
            onClick={handleGenerate}
            disabled={props.editingEnabled === false || props.aiGenerating || trimmedLength === 0}
            title={generateButtonTitle}
          >
            Generate with AI
          </button>
        )}
      </div>
      </div>

      <div
        id="prompt-panel-organic"
        role="tabpanel"
        aria-labelledby="prompt-tab-organic"
        className={mode === 'organic' ? 'prompt-mode-panel' : undefined}
        hidden={mode !== 'organic'}
      >
        <OrganicMeshPanel
          projectId={props.projectId}
          images={props.images}
          editingEnabled={props.editingEnabled}
          aiGenerating={props.aiGenerating}
          hasUnsavedCode={props.hasUnsavedCode}
          onBusyChange={props.onOrganicBusyChange}
          onApplyOrganicVersion={props.onApplyOrganicVersion}
          onUploadCadAsset={props.onUploadCadAsset}
          onSaveVersion={props.onSaveVersion}
          onClearLaserMarks={props.onClearLaserMarks}
        />
      </div>
    </aside>
  );
}
