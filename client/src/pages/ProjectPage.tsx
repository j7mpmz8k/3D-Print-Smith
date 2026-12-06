import { useEffect, useRef, useState } from 'react';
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
import { buildAiFixPrompt, buildDownloadFileName, parseProjectId } from '../lib/projectPageUtils';
import './ProjectPage.css';

export default function ProjectPage() {
  const projectId = parseProjectId(useParams().projectId);
  const workspace = useProject(projectId);
  const images = useImages(projectId === 0 ? null : projectId);
  const cadAssets = useCadAssets(projectId === 0 ? null : projectId);
  const [draftCode, setDraftCode] = useState('');
  const attemptedThumbnailVersionIds = useRef<Set<number>>(new Set());
  const fixAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    setDraftCode(workspace.selectedVersion === null ? '' : workspace.selectedVersion.scadCode);
  }, [workspace.selectedVersion]);
  useEffect(() => {
    attemptedThumbnailVersionIds.current = new Set();
    return () => {
      if (fixAbortRef.current !== null) {
        fixAbortRef.current.abort();
        fixAbortRef.current = null;
      }
    };
  }, [projectId]);

  if (projectId === 0 || workspace.notFound) {
    return <ProjectNotFound />;
  }
  if (workspace.project === null) {
    return <ProjectLoadingState error={workspace.error} />;
  }

  const project = workspace.project;
  const previewVersion = workspace.previewVersion;
  const isViewingLatest = project.isOwner && workspace.selectedVersionId === project.latestVersion.versionId;
  const editingEnabled = isViewingLatest && !workspace.aiGenerating;
  const hasUnsavedCode = draftCode !== (workspace.selectedVersion === null ? '' : workspace.selectedVersion.scadCode);
  const previewCode = previewVersion === null ? '' : previewVersion.scadCode;
  const saveDisabled = !editingEnabled || workspace.selectedVersion === null || draftCode === workspace.selectedVersion.scadCode;
  const downloadName = buildDownloadFileName(project.title, previewVersion === null ? 0 : previewVersion.versionNumber);
  const canCaptureThumb = project.isOwner && previewVersion !== null && !previewVersion.hasThumbnail
    && !attemptedThumbnailVersionIds.current.has(previewVersion.versionId);

  function handleFixWithAi(compileError: string): Promise<void> {
    fixAbortRef.current = new AbortController();
    return workspace.generateAiVersion(buildAiFixPrompt(compileError), [], [], [], fixAbortRef.current.signal);
  }
  function handleThumbnailCaptured(capturedVersionId: number, pngBlob: Blob): void {
    attemptedThumbnailVersionIds.current.add(capturedVersionId);
    workspace.uploadThumbnail(capturedVersionId, pngBlob);
  }

  return (
    <main className="page project-page">
      <ProjectHeader project={project} onUpdate={workspace.updateProject}
        selectedVersionId={workspace.selectedVersionId === null ? project.latestVersion.versionId : workspace.selectedVersionId} />
      {workspace.error.length > 0 && <ErrorBanner message={workspace.error} />}
      <div className="project-layout">
        <AssetsPanel projectId={project.projectId} isOwner={project.isOwner} editingEnabled={editingEnabled}
          hasUnsavedCode={hasUnsavedCode} currentVersion={project.latestVersion} onSaveVersion={workspace.saveVersion}
          images={images.images} imagesLoading={images.loading} imagesError={images.error} onUploadImage={images.uploadImage}
          cadAssets={cadAssets.cadAssets} cadLoading={cadAssets.loading} cadError={cadAssets.error} onUploadCadAsset={cadAssets.uploadCadAsset} />
        <section className="preview-pane card" aria-label="3D preview">
          <ModelPreview scadCode={previewCode} downloadFileName={downloadName}
            thumbnailVersionId={canCaptureThumb ? previewVersion.versionId : null}
            onThumbnailCaptured={canCaptureThumb ? handleThumbnailCaptured : null}
            aiGenerating={workspace.aiGenerating} onFixWithAi={editingEnabled ? handleFixWithAi : null} />
        </section>
        <div className="project-right-column">
          {project.isOwner && (
            <PromptPanel projectId={project.projectId} images={images.images} cadAssets={cadAssets.cadAssets}
              editingEnabled={isViewingLatest} hasUnsavedCode={hasUnsavedCode} onGenerate={workspace.generateAiVersion} />
          )}
          <VersionTimeline versions={workspace.versions} selectedVersionId={workspace.selectedVersionId}
            latestVersionId={project.latestVersion.versionId} isOwner={project.isOwner && !workspace.aiGenerating}
            onSelect={workspace.selectVersion} onRestore={workspace.restoreVersion} />
        </div>
      </div>
      {workspace.selectedVersion !== null && (
        <CodePanel code={draftCode} readOnly={!editingEnabled} saveDisabled={saveDisabled}
          onChange={setDraftCode} onSave={workspace.saveManualVersion} />
      )}
      {workspace.selectedVersion === null && workspace.error.length === 0 && <p className="muted project-code-loading">Loading version code…</p>}
    </main>
  );
}
