import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import type { CadAssetMeta, CadStoredFormat } from '../api/cadAssetsApi';
import type { ImageMeta } from '../api/imagesApi';
import type { VersionDetail } from '../api/versionsApi';
import type { VersionSaveSource } from '../hooks/useProject';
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
}

export default function AssetsPanel(props: AssetsPanelProps) {
  const [searchParams] = useSearchParams();
  const requestedTab: AssetsTab = searchParams.get('tab') === 'cad' ? 'cad' : 'images';
  const [activeTab, setActiveTab] = useState<AssetsTab>(requestedTab);

  useEffect(() => {
    setActiveTab(requestedTab);
  }, [props.projectId, requestedTab]);

  const panelId = activeTab === 'images' ? 'assets-panel-images' : 'assets-panel-cad';
  const labelledBy = activeTab === 'images' ? 'assets-tab-images' : 'assets-tab-cad';

  return (
    <aside className="assets-panel card" aria-label="Project assets">
      <div className="assets-panel-tabs" role="tablist" aria-label="Asset categories">
        <button
          id="assets-tab-images"
          type="button"
          role="tab"
          aria-selected={activeTab === 'images'}
          aria-controls="assets-panel-images"
          className={`assets-panel-tab${activeTab === 'images' ? ' assets-panel-tab-active' : ''}`}
          onClick={() => setActiveTab('images')}
        >
          {`Images (${props.images.length})`}
        </button>
        <button
          id="assets-tab-cad"
          type="button"
          role="tab"
          aria-selected={activeTab === 'cad'}
          aria-controls="assets-panel-cad"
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
            onUploadCadAsset={props.onUploadCadAsset}
            onSaveVersion={props.onSaveVersion}
          />
        )}
      </div>
    </aside>
  );
}
