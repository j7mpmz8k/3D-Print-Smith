import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import type { CadAssetMeta, CadStoredFormat } from '../api/cadAssetsApi';
import { formatActionError, getApiErrorMessage } from '../api/httpClient';
import type { ImageMeta } from '../api/imagesApi';
import type { VersionDetail } from '../api/versionsApi';
import type { VersionSaveSource } from '../hooks/useProject';
import { buildUploadFilename, downscaleImageFile } from '../lib/imageUtils';
import { replaceGeometryImageId } from '../lib/scadImageRefs';
import ErrorBanner from './ErrorBanner';
import ImageEditor from './ImageEditor';
import LithophaneForm from './LithophaneForm';
import './ImagePanel.css';

interface ImagePanelProps {
  projectId: number;
  // Shared, lifted image state owned by ProjectPage (single useImages call),
  // so uploads and edits made here are immediately attachable in PromptPanel.
  images: ImageMeta[];
  loading: boolean;
  error: string;
  onUploadImage: (
    file: Blob,
    filename: string,
    derivedFromImageId: number | null,
  ) => Promise<ImageMeta>;
  onDeleteImage: (imageId: number) => Promise<void>;
  onUploadCadAsset: (
    file: Blob,
    filename: string,
    storedFormat: CadStoredFormat,
    sourceFormat: string,
  ) => Promise<CadAssetMeta>;
  droppedImageFile: File | null;
  onDroppedImageConsumed: () => void;
  isOwner: boolean;
  // True only when the owner is viewing the latest version: "Use in model"
  // and lithophane saves create versions, so they must not run against a
  // historical preview.
  editingEnabled: boolean;
  aiGenerating: boolean;
  // True when the CodePanel holds unsaved edits that a new version would
  // silently wipe; destructive image actions confirm first.
  hasUnsavedCode: boolean;
  currentVersion: VersionDetail;
  onSaveVersion: (
    scadCode: string,
    source: VersionSaveSource,
    prompt: string | null,
  ) => Promise<void>;
}

const MAX_UPLOAD_LONG_SIDE = 1024;

function findRootAncestorId(image: ImageMeta, imageById: Map<number, ImageMeta>): number {
  const visited = new Set<number>();
  visited.add(image.imageId);
  let rootId = image.imageId;
  let cursorId = image.derivedFromImageId;
  while (cursorId !== null && !visited.has(cursorId)) {
    visited.add(cursorId);
    rootId = cursorId;
    const parent = imageById.get(cursorId);
    if (parent === undefined) {
      break;
    }
    cursorId = parent.derivedFromImageId;
  }
  return rootId;
}

function findSiblingGeometryId(
  rootId: number,
  imageById: Map<number, ImageMeta>,
  geometryImageIds: Set<number>,
): number | null {
  let matchedId: number | null = null;
  for (const geometryImageId of geometryImageIds) {
    const geometryImage = imageById.get(geometryImageId);
    if (geometryImage === undefined) {
      continue;
    }
    if (findRootAncestorId(geometryImage, imageById) !== rootId) {
      continue;
    }
    if (matchedId !== null) {
      // Several geometry images share this root — ambiguous replacement.
      return null;
    }
    matchedId = geometryImageId;
  }
  return matchedId;
}

function findGeometryAncestorId(
  image: ImageMeta,
  imageById: Map<number, ImageMeta>,
  geometryImageIds: Set<number>,
): number | null {
  // The image itself already feeds the model: replacing anything would
  // duplicate or self-clobber its own reference.
  if (geometryImageIds.has(image.imageId)) {
    return null;
  }

  // 1) Direct ancestors first: parent, grandparent, ... .
  const visited = new Set<number>();
  visited.add(image.imageId);
  let cursorId = image.derivedFromImageId;
  let rootId = image.imageId;
  while (cursorId !== null && !visited.has(cursorId)) {
    if (geometryImageIds.has(cursorId)) {
      return cursorId;
    }
    visited.add(cursorId);
    rootId = cursorId;
    const parent = imageById.get(cursorId);
    if (parent === undefined) {
      break;
    }
    cursorId = parent.derivedFromImageId;
  }

  // 2) No ancestor is the active geometry: fall back to a UNIQUE geometry
  // image sharing the same root, so sibling derivations (e.g. a second edit
  // of the image the lithophane came from) still offer "Use in model".
  return findSiblingGeometryId(rootId, imageById, geometryImageIds);
}

function confirmDiscardsUnsavedEdits(action: string): boolean {
  return window.confirm(
    `${action} will create a new version and discard your unsaved code edits. Continue?`,
  );
}

export default function ImagePanel(props: ImagePanelProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  // Latest projectId; async handlers compare against it so a downscale that
  // outlives a project switch never uploads into the wrong project.
  const projectIdRef = useRef<number>(props.projectId);
  projectIdRef.current = props.projectId;
  const [uploading, setUploading] = useState(false);
  const [applyingImageId, setApplyingImageId] = useState<number | null>(null);
  const [deletingImageId, setDeletingImageId] = useState<number | null>(null);
  const [actionError, setActionError] = useState('');
  const [editingImage, setEditingImage] = useState<ImageMeta | null>(null);
  const [lithophaneImage, setLithophaneImage] = useState<ImageMeta | null>(null);

  useEffect(() => {
    setUploading(false);
    setApplyingImageId(null);
    setDeletingImageId(null);
    setActionError('');
    setEditingImage(null);
    setLithophaneImage(null);
  }, [props.projectId]);

  const geometryImageIds = new Set<number>();
  for (const link of props.currentVersion.images) {
    if (link.role === 'geometry') {
      geometryImageIds.add(link.imageId);
    }
  }

  const imageById = new Map<number, ImageMeta>();
  for (const image of props.images) {
    imageById.set(image.imageId, image);
  }

  async function uploadImageFile(file: File): Promise<void> {
    if (uploading || deletingImageId !== null) {
      return;
    }

    const targetProjectId = props.projectId;
    setActionError('');
    setUploading(true);
    try {
      const scaledBlob = await downscaleImageFile(file, MAX_UPLOAD_LONG_SIDE);
      if (projectIdRef.current !== targetProjectId) {
        return;
      }
      await props.onUploadImage(scaledBlob, buildUploadFilename(file.name), null);
    } catch (caught) {
      if (projectIdRef.current !== targetProjectId) {
        return;
      }
      setActionError(formatActionError(caught, 'Unable to upload image.'));
    } finally {
      if (projectIdRef.current === targetProjectId) {
        setUploading(false);
      }
    }
  }

  const onDroppedImageConsumed = props.onDroppedImageConsumed;
  const uploadImageFileRef = useRef(uploadImageFile);
  uploadImageFileRef.current = uploadImageFile;

  useEffect(() => {
    if (props.droppedImageFile === null) {
      return;
    }
    const file = props.droppedImageFile;
    onDroppedImageConsumed();
    if (props.isOwner) {
      void uploadImageFileRef.current(file);
    }
  }, [props.droppedImageFile, props.isOwner, onDroppedImageConsumed]);

  function handleUploadClick(): void {
    const input = fileInputRef.current;
    if (input !== null && !uploading && deletingImageId === null) {
      input.click();
    }
  }

  async function handleFileSelected(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const files = event.target.files;
    const file = files === null || files.length === 0 ? null : files[0];
    event.target.value = '';
    if (file === null) {
      return;
    }
    await uploadImageFile(file);
  }

  async function handleSaveEditedImage(
    blob: Blob,
    filename: string,
    derivedFromImageId: number,
  ): Promise<void> {
    await props.onUploadImage(blob, filename, derivedFromImageId);
  }

  function handleLithophaneClick(image: ImageMeta): void {
    if (applyingImageId !== null || deletingImageId !== null) {
      return;
    }
    if (props.hasUnsavedCode && !confirmDiscardsUnsavedEdits('Generating a lithophane')) {
      return;
    }
    setLithophaneImage(image);
  }

  async function handleUseInModel(image: ImageMeta, ancestorId: number): Promise<void> {
    if (applyingImageId !== null || deletingImageId !== null) {
      return;
    }
    if (props.hasUnsavedCode && !confirmDiscardsUnsavedEdits('Updating the model image')) {
      return;
    }
    const targetProjectId = props.projectId;
    const rewritten = replaceGeometryImageId(
      props.currentVersion.scadCode,
      ancestorId,
      image.imageId,
      image.width,
      image.height,
    );
    if (rewritten.replacedCount === 0) {
      setActionError(`Could not find img_${ancestorId}.png in the current model code.`);
      return;
    }

    setActionError('');
    setApplyingImageId(image.imageId);
    try {
      await props.onSaveVersion(
        rewritten.scadCode,
        'image_edit',
        `Updated image to ${image.originalFilename}`,
      );
    } catch (caught) {
      if (projectIdRef.current !== targetProjectId) {
        return;
      }
      setActionError(getApiErrorMessage(caught));
    } finally {
      // Guarded (no bare return) so an exception raised mid-try is never
      // swallowed by the finally block; the projectId-reset effect already
      // cleared this panel's state after a navigation anyway.
      if (projectIdRef.current === targetProjectId) {
        setApplyingImageId(null);
      }
    }
  }

  async function handleDeleteImage(image: ImageMeta): Promise<void> {
    if (
      deletingImageId !== null
      || applyingImageId !== null
      || uploading
      || props.aiGenerating
    ) {
      return;
    }
    const confirmed = window.confirm(
      `Delete "${image.originalFilename}"? This cannot be undone.`,
    );
    if (!confirmed) {
      return;
    }
    const targetProjectId = props.projectId;
    setActionError('');
    setDeletingImageId(image.imageId);
    try {
      await props.onDeleteImage(image.imageId);
    } catch (caught) {
      if (projectIdRef.current !== targetProjectId) {
        return;
      }
      setActionError(getApiErrorMessage(caught));
    } finally {
      if (projectIdRef.current === targetProjectId) {
        setDeletingImageId(null);
      }
    }
  }

  const combinedError = actionError.length > 0 ? actionError : props.error;

  return (
    <div className="image-panel">
      <div className="image-panel-head">
        <h2 className="panel-title">Images</h2>
        {props.isOwner && (
          <>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              className="image-panel-file-input"
              onChange={handleFileSelected}
            />
            <button
              type="button"
              className="btn btn-primary image-panel-upload-btn"
              onClick={handleUploadClick}
              disabled={uploading || deletingImageId !== null}
            >
              {uploading ? 'Uploading…' : 'Upload'}
            </button>
          </>
        )}
      </div>

      <ErrorBanner message={combinedError} />

      {props.loading && props.images.length === 0 ? (
        <p className="muted image-panel-empty">Loading images…</p>
      ) : null}

      {!props.loading && props.images.length === 0 ? (
        <p className="muted image-panel-empty">
          {props.isOwner
            ? 'No images yet. Upload a photo or sketch to remove backgrounds, erase, draw, crop, or turn into a lithophane.'
            : 'No images in this project.'}
        </p>
      ) : null}

      {props.images.length > 0 && (
        <ul className="image-list">
          {props.images.map((image) => {
            const ancestorId = props.isOwner
              ? findGeometryAncestorId(image, imageById, geometryImageIds)
              : null;
            const isDerived = image.derivedFromImageId !== null;
            const isApplying = applyingImageId === image.imageId;
            const isDeleting = deletingImageId === image.imageId;
            const cardBusy = applyingImageId !== null || deletingImageId !== null;
            const deleteDisabled = cardBusy || uploading || props.aiGenerating;

            return (
              <li key={image.imageId} className="image-item">
                <div className="image-item-row">
                  <div className="image-thumb-box">
                    <img
                      src={image.url}
                      alt={image.originalFilename}
                      className="image-thumb"
                      loading="lazy"
                    />
                  </div>
                  <div className="image-meta">
                    <p className="image-filename" title={image.originalFilename}>
                      {image.originalFilename}
                    </p>
                    <p className="image-dimensions muted">
                      {image.width} × {image.height}
                    </p>
                    {isDerived && <span className="image-derived-badge">Derived</span>}
                  </div>
                </div>

                {props.isOwner && (
                  <div className="image-actions">
                    <button
                      type="button"
                      className="btn btn-ghost image-action-btn"
                      onClick={() => setEditingImage(image)}
                      disabled={cardBusy}
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost image-action-btn"
                      onClick={() => handleLithophaneClick(image)}
                      disabled={!props.editingEnabled || cardBusy}
                      title={
                        props.editingEnabled
                          ? undefined
                          : 'Switch to the latest version to generate a lithophane'
                      }
                    >
                      Lithophane
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost image-action-btn image-delete-btn"
                      onClick={() => handleDeleteImage(image)}
                      disabled={deleteDisabled}
                      title={
                        props.aiGenerating
                          ? 'Wait for the current AI generation to finish'
                          : undefined
                      }
                    >
                      {isDeleting ? 'Deleting…' : 'Delete'}
                    </button>
                    {ancestorId !== null && (
                      <button
                        type="button"
                        className="btn btn-primary image-action-btn image-use-btn"
                        onClick={() => handleUseInModel(image, ancestorId)}
                        disabled={!props.editingEnabled || cardBusy}
                        title={
                          props.editingEnabled
                            ? undefined
                            : 'Switch to the latest version to update the model'
                        }
                      >
                        {isApplying ? 'Applying…' : 'Use in model'}
                      </button>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {props.isOwner && editingImage !== null && (
        <ImageEditor
          image={editingImage}
          onSaveNewImage={handleSaveEditedImage}
          onClose={() => setEditingImage(null)}
        />
      )}

      {props.isOwner && props.editingEnabled && lithophaneImage !== null && (
        <LithophaneForm
          image={lithophaneImage}
          onUploadImage={props.onUploadImage}
          onUploadCadAsset={props.onUploadCadAsset}
          onSaveLithophaneVersion={async (scadCode, prompt) => {
            await props.onSaveVersion(scadCode, 'lithophane', prompt);
          }}
          onClose={() => setLithophaneImage(null)}
        />
      )}
    </div>
  );
}
