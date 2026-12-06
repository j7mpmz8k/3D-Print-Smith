import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import { ApiError, getApiErrorMessage } from '../api/httpClient';
import type { ImageMeta } from '../api/imagesApi';
import type { VersionDetail } from '../api/versionsApi';
import { useImages } from '../hooks/useImages';
import type { VersionSaveSource } from '../hooks/useProject';
import { downscaleImageFile } from '../lib/imageUtils';
import ErrorBanner from './ErrorBanner';
import ImageEditor from './ImageEditor';
import LithophaneForm from './LithophaneForm';
import './ImagePanel.css';

interface ImagePanelProps {
  projectId: number;
  isOwner: boolean;
  currentVersion: VersionDetail;
  onSaveVersion: (
    scadCode: string,
    source: VersionSaveSource,
    prompt: string | null,
  ) => Promise<void>;
}

interface ScadRewriteResult {
  scadCode: string;
  replacedCount: number;
}

const IMAGE_REF_PATTERN = /(?<![a-zA-Z0-9_./-])img_([1-9]\d*)\.png(?![a-zA-Z0-9_.-])/g;
const MAX_IMAGE_ID = 2147483647;
const MAX_UPLOAD_LONG_SIDE = 1024;

// Same-length comment masking matching ScadParser so commented-out references
// are never rewritten and indices stay aligned with the original scadCode.
function maskComments(scadCode: string): string {
  const chars = scadCode.split('');
  let index = 0;
  while (index < chars.length) {
    const char = chars[index];
    const next = index + 1 < chars.length ? chars[index + 1] : '';
    if (char === '/' && next === '/') {
      while (index < chars.length && chars[index] !== '\n') {
        chars[index] = ' ';
        index += 1;
      }
    } else if (char === '/' && next === '*') {
      chars[index] = ' ';
      chars[index + 1] = ' ';
      index += 2;
      while (index < chars.length) {
        if (chars[index] === '*' && index + 1 < chars.length && chars[index + 1] === '/') {
          chars[index] = ' ';
          chars[index + 1] = ' ';
          index += 2;
          break;
        }
        if (chars[index] !== '\n') {
          chars[index] = ' ';
        }
        index += 1;
      }
    } else if (char === '"') {
      index += 1;
      while (index < chars.length && chars[index] !== '"') {
        if (chars[index] === '\\') {
          index += 1;
        }
        index += 1;
      }
      index += 1;
    } else {
      index += 1;
    }
  }
  return chars.join('');
}

function replaceGeometryImageId(
  scadCode: string,
  oldImageId: number,
  newImageId: number,
): ScadRewriteResult {
  const masked = maskComments(scadCode);
  let rewritten = '';
  let copiedUpTo = 0;
  let replacedCount = 0;

  for (const match of masked.matchAll(IMAGE_REF_PATTERN)) {
    const matchedId = Number(match[1]);
    if (matchedId > MAX_IMAGE_ID || matchedId !== oldImageId) {
      continue;
    }
    const matchIndex = match.index;
    rewritten += scadCode.slice(copiedUpTo, matchIndex);
    rewritten += `img_${newImageId}.png`;
    copiedUpTo = matchIndex + match[0].length;
    replacedCount += 1;
  }

  rewritten += scadCode.slice(copiedUpTo);
  return { scadCode: rewritten, replacedCount };
}

function findGeometryAncestorId(
  image: ImageMeta,
  imageById: Map<number, ImageMeta>,
  geometryImageIds: Set<number>,
): number | null {
  const visited = new Set<number>();
  visited.add(image.imageId);
  let cursorId = image.derivedFromImageId;

  while (cursorId !== null && !visited.has(cursorId)) {
    if (geometryImageIds.has(cursorId)) {
      return cursorId;
    }
    visited.add(cursorId);
    const parent = imageById.get(cursorId);
    if (parent === undefined) {
      return null;
    }
    cursorId = parent.derivedFromImageId;
  }
  return null;
}

function formatActionError(caught: unknown, fallback: string): string {
  if (caught instanceof ApiError) {
    return getApiErrorMessage(caught);
  }
  if (caught instanceof Error && caught.message.length > 0) {
    return caught.message;
  }
  return fallback;
}

export default function ImagePanel(props: ImagePanelProps) {
  const imagesState = useImages(props.projectId);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [uploading, setUploading] = useState(false);
  const [applyingImageId, setApplyingImageId] = useState<number | null>(null);
  const [actionError, setActionError] = useState('');
  const [editingImage, setEditingImage] = useState<ImageMeta | null>(null);
  const [lithophaneImage, setLithophaneImage] = useState<ImageMeta | null>(null);

  useEffect(() => {
    setUploading(false);
    setApplyingImageId(null);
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
  for (const image of imagesState.images) {
    imageById.set(image.imageId, image);
  }

  function handleUploadClick(): void {
    const input = fileInputRef.current;
    if (input !== null && !uploading) {
      input.click();
    }
  }

  async function handleFileSelected(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const files = event.target.files;
    const file = files === null || files.length === 0 ? null : files[0];
    event.target.value = '';
    if (file === null || uploading) {
      return;
    }

    setActionError('');
    setUploading(true);
    try {
      const scaledBlob = await downscaleImageFile(file, MAX_UPLOAD_LONG_SIDE);
      const filename = file.name.trim().length > 0 ? file.name.trim() : 'upload.png';
      await imagesState.uploadImage(scaledBlob, filename, null);
    } catch (caught) {
      setActionError(formatActionError(caught, 'Unable to upload image.'));
    } finally {
      setUploading(false);
    }
  }

  async function handleSaveEditedImage(
    blob: Blob,
    filename: string,
    derivedFromImageId: number,
  ): Promise<void> {
    await imagesState.uploadImage(blob, filename, derivedFromImageId);
  }

  async function handleUseInModel(image: ImageMeta, ancestorId: number): Promise<void> {
    if (applyingImageId !== null) {
      return;
    }
    const rewritten = replaceGeometryImageId(
      props.currentVersion.scadCode,
      ancestorId,
      image.imageId,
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
      setActionError(getApiErrorMessage(caught));
    } finally {
      setApplyingImageId(null);
    }
  }

  const combinedError = actionError.length > 0 ? actionError : imagesState.error;

  return (
    <aside className="image-panel card" aria-label="Project images">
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
              disabled={uploading}
            >
              {uploading ? 'Uploading…' : 'Upload'}
            </button>
          </>
        )}
      </div>

      <ErrorBanner message={combinedError} />

      {imagesState.loading && imagesState.images.length === 0 ? (
        <p className="muted image-panel-empty">Loading images…</p>
      ) : null}

      {!imagesState.loading && imagesState.images.length === 0 ? (
        <p className="muted image-panel-empty">
          {props.isOwner
            ? 'No images yet. Upload a photo or sketch to edit or turn into a lithophane.'
            : 'No images in this project.'}
        </p>
      ) : null}

      {imagesState.images.length > 0 && (
        <ul className="image-list">
          {imagesState.images.map((image) => {
            const ancestorId = props.isOwner
              ? findGeometryAncestorId(image, imageById, geometryImageIds)
              : null;
            const isDerived = image.derivedFromImageId !== null;
            const isApplying = applyingImageId === image.imageId;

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
                      disabled={applyingImageId !== null}
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost image-action-btn"
                      onClick={() => setLithophaneImage(image)}
                      disabled={applyingImageId !== null}
                    >
                      Lithophane
                    </button>
                    {ancestorId !== null && (
                      <button
                        type="button"
                        className="btn btn-primary image-action-btn image-use-btn"
                        onClick={() => handleUseInModel(image, ancestorId)}
                        disabled={applyingImageId !== null}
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

      {props.isOwner && lithophaneImage !== null && (
        <LithophaneForm
          image={lithophaneImage}
          onUploadImage={imagesState.uploadImage}
          onSaveLithophaneVersion={async (scadCode, prompt) => {
            await props.onSaveVersion(scadCode, 'lithophane', prompt);
          }}
          onClose={() => setLithophaneImage(null)}
        />
      )}
    </aside>
  );
}
