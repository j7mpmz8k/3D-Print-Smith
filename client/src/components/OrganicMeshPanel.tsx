import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import { Link } from 'react-router-dom';
import type { CadAssetMeta, CadStoredFormat } from '../api/cadAssetsApi';
import {
  formatActionError,
  getApiErrorMessage,
  isAbortError,
  shouldShowAiSettingsLink,
} from '../api/httpClient';
import type { ImageMeta } from '../api/imagesApi';
import { generateOrganicMesh } from '../api/meshAiApi';
import type { VersionDetail } from '../api/versionsApi';
import type { VersionSaveSource } from '../hooks/useProject';
import { convertCadFile } from '../lib/cadConverter';
import ErrorBanner from './ErrorBanner';
import './OrganicMeshPanel.css';

interface OrganicMeshPanelProps {
  projectId: number;
  images: ImageMeta[];
  editingEnabled: boolean;
  aiGenerating: boolean;
  hasUnsavedCode: boolean;
  onBusyChange: (busy: boolean) => void;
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
  onClearLaserMarks: () => void;
}

const MAX_ORGANIC_PROMPT_LENGTH = 1000;
const ORGANIC_PROMPT_PLACEHOLDER = 'Naruto figurine standing on a rock, anime style';
const DEFAULT_PROGRESS_TEXT = 'Generating organic 3D mesh… this can take 15–90 seconds.';

function decodeBase64ToBytes(base64: string): Uint8Array {
  const binary = window.atob(base64.trim());
  const bytes = new Uint8Array(binary.length);
  let index = 0;
  while (index < binary.length) {
    bytes[index] = binary.charCodeAt(index);
    index += 1;
  }
  return bytes;
}

function buildOrganicGlbScad(cadAssetId: number): string {
  return (
    'scale_factor = 1.0; // [0.2:0.05:3.0]\n'
    + 'scale([scale_factor, scale_factor, scale_factor])\n'
    + `  import("cad_${cadAssetId}.stl");\n`
  );
}

function parseSelectedImageId(rawValue: string): number | null {
  if (rawValue.length === 0) {
    return null;
  }
  const parsed = Number(rawValue);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return null;
  }
  return parsed;
}

function resolveValidImageId(selectedId: number | null, images: ImageMeta[]): number | null {
  if (selectedId === null) {
    return null;
  }
  for (const image of images) {
    if (image.imageId === selectedId) {
      return selectedId;
    }
  }
  return null;
}

export default function OrganicMeshPanel(props: OrganicMeshPanelProps) {
  const [prompt, setPrompt] = useState('');
  const [referenceImageId, setReferenceImageId] = useState<number | null>(null);
  const [generating, setGenerating] = useState(false);
  const [progressText, setProgressText] = useState(DEFAULT_PROGRESS_TEXT);
  const [error, setError] = useState('');
  const [showSettingsLink, setShowSettingsLink] = useState(false);
  const [notice, setNotice] = useState('');

  const mountedRef = useRef(true);
  const projectIdRef = useRef<number>(props.projectId);
  projectIdRef.current = props.projectId;
  const onBusyChangeRef = useRef(props.onBusyChange);
  onBusyChangeRef.current = props.onBusyChange;
  const abortControllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (abortControllerRef.current !== null) {
        abortControllerRef.current.abort();
        abortControllerRef.current = null;
      }
      onBusyChangeRef.current(false);
    };
  }, []);

  useEffect(() => {
    setPrompt('');
    setReferenceImageId(null);
    setGenerating(false);
    setProgressText(DEFAULT_PROGRESS_TEXT);
    setError('');
    setShowSettingsLink(false);
    setNotice('');
    if (abortControllerRef.current !== null) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    onBusyChangeRef.current(false);
  }, [props.projectId]);

  const validReferenceImageId = resolveValidImageId(referenceImageId, props.images);
  const trimmedPrompt = prompt.trim();
  const hasInput = trimmedPrompt.length > 0 || validReferenceImageId !== null;

  function handlePromptChange(event: ChangeEvent<HTMLTextAreaElement>): void {
    setPrompt(event.target.value);
  }

  function handleImageChange(event: ChangeEvent<HTMLSelectElement>): void {
    setReferenceImageId(parseSelectedImageId(event.target.value));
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
    if (!hasInput) {
      setNotice('Enter a prompt or pick a reference image before generating.');
      return;
    }
    if (props.hasUnsavedCode) {
      const confirmed = window.confirm(
        'Generating an organic 3D mesh will create a new version and discard your unsaved code edits. Continue?',
      );
      if (!confirmed) {
        return;
      }
    }

    const targetProjectId = props.projectId;
    const controller = new AbortController();
    abortControllerRef.current = controller;
    setError('');
    setShowSettingsLink(false);
    setNotice('');
    setProgressText(DEFAULT_PROGRESS_TEXT);
    setGenerating(true);
    props.onBusyChange(true);

    try {
      const result = await generateOrganicMesh(
        targetProjectId,
        {
          prompt: trimmedPrompt,
          referenceImageId: validReferenceImageId,
        },
        controller.signal,
      );
      if (!mountedRef.current || projectIdRef.current !== targetProjectId) {
        return;
      }
      if (controller.signal.aborted) {
        setNotice('Mesh generation cancelled.');
        return;
      }

      if (result.kind === 'version') {
        props.onApplyOrganicVersion(result.version, result.cadAsset);
      } else {
        setProgressText('Converting 3D mesh to binary STL…');
        const bytes = decodeBase64ToBytes(result.glbBase64);
        const glbFile = new File([bytes.slice().buffer], result.filename, {
          type: 'model/gltf-binary',
        });
        const converted = await convertCadFile(
          glbFile,
          {
            scaleFactor: 1,
            rotateYUpToZUp: true,
            centerOnBuildPlate: true,
          },
          (status) => {
            if (mountedRef.current && projectIdRef.current === targetProjectId) {
              setProgressText(status);
            }
          },
        );
        if (!mountedRef.current || projectIdRef.current !== targetProjectId) {
          return;
        }
        if (controller.signal.aborted) {
          setNotice('Mesh generation cancelled.');
          return;
        }
        if (converted.kind !== 'asset') {
          throw new Error('Converted mesh did not produce a binary STL asset.');
        }

        setProgressText('Uploading converted STL to CAD Files…');
        const uploaded = await props.onUploadCadAsset(
          converted.blob,
          converted.uploadFilename,
          'stl',
          'glb',
        );
        if (!mountedRef.current || projectIdRef.current !== targetProjectId) {
          return;
        }
        if (controller.signal.aborted) {
          setNotice('Mesh generation cancelled.');
          return;
        }

        setProgressText('Creating project version…');
        const scadCode = buildOrganicGlbScad(uploaded.cadAssetId);
        await props.onSaveVersion(scadCode, 'cad_import', result.promptLabel);
        if (!mountedRef.current || projectIdRef.current !== targetProjectId) {
          return;
        }
        props.onClearLaserMarks();
      }

      setPrompt('');
      setReferenceImageId(null);
      setError('');
      setShowSettingsLink(false);
      setNotice('Organic 3D mesh imported into your project.');
    } catch (caught) {
      if (!mountedRef.current || projectIdRef.current !== targetProjectId) {
        return;
      }
      if (isAbortError(caught)) {
        setNotice('Mesh generation cancelled.');
        return;
      }
      if (shouldShowAiSettingsLink(caught)) {
        setShowSettingsLink(true);
        setError(getApiErrorMessage(caught));
        return;
      }
      setError(formatActionError(caught, 'Failed to generate organic 3D mesh.'));
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
      if (mountedRef.current && projectIdRef.current === targetProjectId) {
        setGenerating(false);
        onBusyChangeRef.current(false);
      }
    }
  }

  let generateButtonTitle: string | undefined = undefined;
  if (props.aiGenerating) {
    generateButtonTitle = 'Wait for the current AI generation to finish';
  } else if (!props.editingEnabled) {
    generateButtonTitle = 'Switch to the latest version to generate a 3D mesh';
  }

  return (
    <div className="organic-mesh-panel">
      <p className="organic-mesh-helper muted">
        Generates a sculpted 3D mesh (figurines, characters, organic shapes) and imports it into CAD Files so you can resize, add a base, drill holes, or stamp text.
      </p>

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
        <label className="field-label" htmlFor="organic-mesh-prompt">
          Describe the sculpted mesh (optional with image)
        </label>
        <textarea
          id="organic-mesh-prompt"
          className="prompt-textarea"
          value={prompt}
          onChange={handlePromptChange}
          placeholder={ORGANIC_PROMPT_PLACEHOLDER}
          maxLength={MAX_ORGANIC_PROMPT_LENGTH}
          rows={4}
          disabled={generating}
        />
        <span className="prompt-counter muted">
          {prompt.length} / {MAX_ORGANIC_PROMPT_LENGTH} characters
        </span>
      </div>

      <div className="prompt-field">
        <label className="field-label" htmlFor="organic-mesh-reference-image">
          Reference image
        </label>
        <select
          id="organic-mesh-reference-image"
          className="organic-mesh-select"
          value={validReferenceImageId === null ? '' : String(validReferenceImageId)}
          onChange={handleImageChange}
          disabled={generating}
        >
          <option value="">None (Text-to-3D)</option>
          {props.images.map((image) => (
            <option key={image.imageId} value={String(image.imageId)}>
              {image.originalFilename}
            </option>
          ))}
        </select>
        <p className="prompt-attachment-hint muted">
          Pick an uploaded project image for Image-to-3D, or leave blank for Text-to-3D.
        </p>
      </div>

      <div className="prompt-actions organic-mesh-actions">
        {generating ? (
          <>
            <span className="organic-mesh-progress muted" role="status" aria-live="polite">
              {progressText}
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
            disabled={props.editingEnabled === false || props.aiGenerating || !hasInput}
            title={generateButtonTitle}
          >
            Generate 3D Mesh
          </button>
        )}
      </div>
    </div>
  );
}
