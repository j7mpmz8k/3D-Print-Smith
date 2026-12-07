import { useCallback, useEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import type { CadAssetMeta, CadStoredFormat } from '../api/cadAssetsApi';
import type { ImageMeta } from '../api/imagesApi';
import type { VersionDetail } from '../api/versionsApi';
import type { VersionSaveSource } from '../hooks/useProject';
import { isRasterImageFile } from '../lib/imageUtils';
import CadPanel from './CadPanel';
import ImagePanel from './ImagePanel';
import './AssetsPanel.css';

type AssetsTab = 'images' | 'cad';

interface AssetsPanelProps {
  projectId: number;
  isOwner: boolean;
  editingEnabled: boolean;
  hasUnsavedCode: boolean;
  currentVersion: VersionDetail;
  onSaveVersion: (
    scadCode: string,
    source: VersionSaveSource,
    prompt: string | null,
  ) => Promise<void>;
  images: ImageMeta[];
  imagesLoading: boolean;
  imagesError: string;
  onUploadImage: (
    file: Blob,
    filename: string,
    derivedFromImageId: number | null,
  ) => Promise<ImageMeta>;
  cadAssets: CadAssetMeta[];
  cadLoading: boolean;
  cadError: string;
  onUploadCadAsset: (
    file: Blob,
    filename: string,
    storedFormat: CadStoredFormat,
    sourceFormat: string,
  ) => Promise<CadAssetMeta>;
  droppedFile: File | null;
  onDroppedFileConsumed: () => void;
}

export default function AssetsPanel(props: AssetsPanelProps) {
  const [searchParams] = useSearchParams();
  const requestedTab: AssetsTab = searchParams.get('tab') === 'cad' ? 'cad' : 'images';
  const [activeTab, setActiveTab] = useState<AssetsTab>(requestedTab);
  const [pendingImageFile, setPendingImageFile] = useState<File | null>(null);
  const [pendingCadFile, setPendingCadFile] = useState<File | null>(null);
  const imagesTabRef = useRef<HTMLButtonElement | null>(null);
  const cadTabRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    setActiveTab(requestedTab);
    setPendingImageFile(null);
    setPendingCadFile(null);
  }, [props.projectId, requestedTab]);

  const onDroppedFileConsumed = props.onDroppedFileConsumed;
  useEffect(() => {
    if (props.droppedFile === null) {
      return;
    }
    const file = props.droppedFile;
    onDroppedFileConsumed();
    if (!props.isOwner) {
      return;
    }
    if (isRasterImageFile(file)) {
      setActiveTab('images');
      setPendingImageFile(file);
    } else {
      setActiveTab('cad');
      setPendingCadFile(file);
    }
  }, [props.droppedFile, props.isOwner, onDroppedFileConsumed]);

  const consumePendingImage = useCallback((): void => {
    setPendingImageFile(null);
  }, []);

  const consumePendingCad = useCallback((): void => {
    setPendingCadFile(null);
  }, []);

  const panelId = activeTab === 'images' ? 'assets-panel-images' : 'assets-panel-cad';
  const labelledBy = activeTab === 'images' ? 'assets-tab-images' : 'assets-tab-cad';

  function handleTabListKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    let nextTab: AssetsTab | null = null;
    switch (event.key) {
      case 'ArrowLeft':
      case 'ArrowRight':
        nextTab = activeTab === 'images' ? 'cad' : 'images';
        break;
      case 'Home':
        nextTab = 'images';
        break;
      case 'End':
        nextTab = 'cad';
        break;
      default:
        return;
    }
    event.preventDefault();
    setActiveTab(nextTab);
    if (nextTab === 'images' && imagesTabRef.current !== null) {
      imagesTabRef.current.focus();
    } else if (nextTab === 'cad' && cadTabRef.current !== null) {
      cadTabRef.current.focus();
    }
  }

  return (
    <aside className="assets-panel card" aria-label="Project assets">
      <div
        className="assets-panel-tabs"
        role="tablist"
        aria-label="Asset categories"
        onKeyDown={handleTabListKeyDown}
      >
        <button
          ref={imagesTabRef}
          id="assets-tab-images"
          type="button"
          role="tab"
          tabIndex={activeTab === 'images' ? 0 : -1}
          aria-selected={activeTab === 'images'}
          aria-controls={activeTab === 'images' ? 'assets-panel-images' : undefined}
          className={`assets-panel-tab${activeTab === 'images' ? ' assets-panel-tab-active' : ''}`}
          onClick={() => setActiveTab('images')}
        >
          {`Images (${props.images.length})`}
        </button>
        <button
          ref={cadTabRef}
          id="assets-tab-cad"
          type="button"
          role="tab"
          tabIndex={activeTab === 'cad' ? 0 : -1}
          aria-selected={activeTab === 'cad'}
          aria-controls={activeTab === 'cad' ? 'assets-panel-cad' : undefined}
          className={`assets-panel-tab${activeTab === 'cad' ? ' assets-panel-tab-active' : ''}`}
          onClick={() => setActiveTab('cad')}
        >
          {`CAD Files (${props.cadAssets.length})`}
        </button>
      </div>

      <div
        id={panelId}
        role="tabpanel"
        aria-labelledby={labelledBy}
        className="assets-panel-body"
      >
        {activeTab === 'images' ? (
          <ImagePanel
            projectId={props.projectId}
            images={props.images}
            loading={props.imagesLoading}
            error={props.imagesError}
            isOwner={props.isOwner}
            editingEnabled={props.editingEnabled}
            hasUnsavedCode={props.hasUnsavedCode}
            currentVersion={props.currentVersion}
            onUploadImage={props.onUploadImage}
            onUploadCadAsset={props.onUploadCadAsset}
            droppedImageFile={pendingImageFile}
            onDroppedImageConsumed={consumePendingImage}
            onSaveVersion={props.onSaveVersion}
          />
        ) : (
          <CadPanel
            projectId={props.projectId}
            cadAssets={props.cadAssets}
            loading={props.cadLoading}
            error={props.cadError}
            isOwner={props.isOwner}
            editingEnabled={props.editingEnabled}
            hasUnsavedCode={props.hasUnsavedCode}
            droppedCadFile={pendingCadFile}
            onDroppedCadConsumed={consumePendingCad}
            onUploadCadAsset={props.onUploadCadAsset}
            onSaveVersion={props.onSaveVersion}
          />
        )}
      </div>
    </aside>
  );
}
