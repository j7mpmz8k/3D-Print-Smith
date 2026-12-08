import { useParams } from 'react-router-dom';
import AssetsPanel from '../components/AssetsPanel';
import CodePanel from '../components/CodePanel';
import ErrorBanner from '../components/ErrorBanner';
import ModelPreview from '../components/ModelPreview';
import ProjectHeader from '../components/ProjectHeader';
import ProjectLoadingState from '../components/ProjectLoadingState';
import ProjectNotFound from '../components/ProjectNotFound';
import PromptPanel from '../components/PromptPanel';
import VersionTimeline from '../components/VersionTimeline';
import { useCadAssets } from '../hooks/useCadAssets';
import { useImages } from '../hooks/useImages';
import { useProject } from '../hooks/useProject';
import { useViewportBridge } from '../hooks/useViewportBridge';
import { buildDownloadFileName, parseProjectId } from '../lib/projectPageUtils';
import './ProjectPage.css';

export default function ProjectPage() {
  const projectId = parseProjectId(useParams().projectId);
  const workspace = useProject(projectId);
  const images = useImages(projectId === 0 ? null : projectId);
  const cadAssets = useCadAssets(projectId === 0 ? null : projectId);
  const isOwner = workspace.project !== null && workspace.project.isOwner;
  const bridge = useViewportBridge({
    projectId, isOwner, selectedVersionId: workspace.selectedVersionId,
    selectedVersion: workspace.selectedVersion, previewVersion: workspace.previewVersion,
    generateAiVersion: workspace.generateAiVersion, applyCreatedVersion: workspace.applyCreatedVersion,
    refreshCadAssets: cadAssets.refresh, uploadThumbnail: workspace.uploadThumbnail,
  });

  if (projectId === 0 || workspace.notFound) {
    return <ProjectNotFound />;
  }
  if (workspace.project === null) {
    return <ProjectLoadingState error={workspace.error} />;
  }

  const project = workspace.project;
  const previewVersion = workspace.previewVersion;
  const latestVersionId = project.latestVersion.versionId;
  const isViewingLatest =
    project.isOwner
    && workspace.selectedVersionId === latestVersionId
    && workspace.selectedVersion !== null
    && workspace.selectedVersion.versionId === latestVersionId
    && workspace.previewVersion !== null
    && workspace.previewVersion.versionId === latestVersionId;
  const editingEnabled = isViewingLatest && !workspace.aiGenerating;
  const saveDisabled = !editingEnabled || workspace.selectedVersion === null || !bridge.hasUnsavedCode;
  const downloadName = buildDownloadFileName(project.title, previewVersion === null ? 0 : previewVersion.versionNumber);

  return (
    <main className="page project-page" onDragEnter={bridge.handleDragEnter} onDragOver={bridge.handleDragOver}
      onDragLeave={bridge.handleDragLeave} onDrop={bridge.handleDrop}>
      {bridge.dragActive && <div className="project-drop-overlay" role="status"><div className="project-drop-overlay-card">Drop CAD or image file to add to project</div></div>}
      <ProjectHeader project={project} onUpdate={workspace.updateProject}
        selectedVersionId={workspace.selectedVersionId === null ? project.latestVersion.versionId : workspace.selectedVersionId} />
      {workspace.error.length > 0 && <ErrorBanner message={workspace.error} />}
      <div className="project-layout">
        <AssetsPanel projectId={project.projectId} isOwner={project.isOwner} editingEnabled={editingEnabled} aiGenerating={workspace.aiGenerating}
          hasUnsavedCode={bridge.hasUnsavedCode} scadCode={bridge.previewCode} currentVersion={project.latestVersion} onSaveVersion={workspace.saveVersion}
          images={images.images} imagesLoading={images.loading} imagesError={images.error} onUploadImage={images.uploadImage} onDeleteImage={images.deleteImage}
          cadAssets={cadAssets.cadAssets} cadLoading={cadAssets.loading} cadError={cadAssets.error} onUploadCadAsset={cadAssets.uploadCadAsset}
          onDeleteCadAsset={cadAssets.deleteCadAsset} droppedFile={bridge.droppedFile} onDroppedFileConsumed={bridge.clearDroppedFile} />
        <section className="preview-pane card" aria-label="3D preview">
          <ModelPreview projectId={project.projectId} scadCode={bridge.previewCode}
            downloadFileName={downloadName} isOwner={project.isOwner} editingEnabled={editingEnabled}
            hasUnsavedCode={bridge.draftCode !== bridge.previewCode}
            thumbnailVersionId={bridge.canCaptureThumb && previewVersion !== null ? previewVersion.versionId : null}
            onThumbnailCaptured={bridge.canCaptureThumb ? bridge.handleThumbnailCaptured : null}
            aiGenerating={workspace.aiGenerating} onFixWithAi={editingEnabled ? bridge.handleFixWithAi : null}
            onSaveVersion={workspace.saveVersion} onUploadCadAsset={cadAssets.uploadCadAsset}
            laserClearTick={bridge.laserClearTick} onLaserHighlightsChange={bridge.setLaserHighlights}
            onRegisterSnapshotCapture={bridge.registerSnapshotCapture} />
        </section>
        <div className="project-right-column">
          {project.isOwner && (
            <PromptPanel projectId={project.projectId} scadCode={bridge.previewCode} images={images.images} cadAssets={cadAssets.cadAssets}
              editingEnabled={editingEnabled} aiGenerating={workspace.aiGenerating} hasUnsavedCode={bridge.hasUnsavedCode}
              laserHighlights={bridge.laserHighlights} hasLaserStrokes={bridge.hasLaserStrokes} onClearLaserMarks={bridge.clearLaserMarks}
              captureViewportSnapshot={bridge.captureViewportSnapshot} onGenerate={bridge.handleGenerateAi}
              onApplyOrganicVersion={bridge.handleApplyOrganicVersion} onUploadCadAsset={cadAssets.uploadCadAsset}
              onSaveVersion={workspace.saveVersion} onOrganicBusyChange={workspace.setOrganicGenerating} />
          )}
          <VersionTimeline projectId={project.projectId} versions={workspace.versions} selectedVersionId={workspace.selectedVersionId}
            latestVersionId={project.latestVersion.versionId} isOwner={project.isOwner && !workspace.aiGenerating}
            onSelect={workspace.selectVersion} onRestore={workspace.restoreVersion} />
        </div>
      </div>
      {workspace.selectedVersion !== null && (
        <CodePanel code={bridge.draftCode} committedCode={bridge.committedCode} resetKey={workspace.selectedVersion.versionId}
          readOnly={!editingEnabled} saveDisabled={saveDisabled} onChange={bridge.setDraftCode}
          onSliderPreview={bridge.scheduleSliderPreview} onSave={workspace.saveManualVersion} />
      )}
      {workspace.selectedVersion === null && workspace.error.length === 0 && <p className="muted project-code-loading">Loading version code…</p>}
    </main>
  );
}
