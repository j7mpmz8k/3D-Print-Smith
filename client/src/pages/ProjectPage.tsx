import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import CodePanel from '../components/CodePanel';
import ErrorBanner from '../components/ErrorBanner';
import ImagePanel from '../components/ImagePanel';
import ModelPreview from '../components/ModelPreview';
import ProjectHeader from '../components/ProjectHeader';
import ProjectNotFound from '../components/ProjectNotFound';
import PromptPanel from '../components/PromptPanel';
import VersionTimeline from '../components/VersionTimeline';
import { useImages } from '../hooks/useImages';
import { useProject } from '../hooks/useProject';
import { buildDownloadFileName, parseProjectId } from '../lib/projectPageUtils';
import './ProjectPage.css';

export default function ProjectPage() {
  const projectId = parseProjectId(useParams().projectId);
  const workspace = useProject(projectId);
  // One lifted images list: uploads/edits in ImagePanel are instantly attachable in PromptPanel.
  const images = useImages(projectId === 0 ? null : projectId);
  const [draftCode, setDraftCode] = useState('');
  // Versions whose thumbnail upload was already attempted: a failed upload
  // must never retry in a loop. Reset when navigating to another project.
  const attemptedThumbnailVersionIds = useRef<Set<number>>(new Set());

  useEffect(() => {
    setDraftCode(workspace.selectedVersion === null ? '' : workspace.selectedVersion.scadCode);
  }, [workspace.selectedVersion]);

  useEffect(() => {
    attemptedThumbnailVersionIds.current = new Set();
  }, [projectId]);

  if (projectId === 0 || workspace.notFound) {
    return <ProjectNotFound />;
  }
  if (workspace.project === null) {
    return (
      <main className="page project-page">
        {workspace.error.length > 0 ? (
          <><ErrorBanner message={workspace.error} /><p><Link to="/">Back to Dashboard</Link></p></>
        ) : <p className="muted">Loading project…</p>}
      </main>
    );
  }

  const project = workspace.project;
  const previewVersion = workspace.previewVersion;
  const isViewingLatest = project.isOwner && workspace.selectedVersionId === project.latestVersion.versionId;
  const editingEnabled = isViewingLatest && !workspace.aiGenerating;
  const hasUnsavedCode = draftCode !== (workspace.selectedVersion === null ? '' : workspace.selectedVersion.scadCode);
  const previewCode = previewVersion === null ? '' : previewVersion.scadCode;
  const saveDisabled = !editingEnabled || workspace.selectedVersion === null || draftCode === workspace.selectedVersion.scadCode;
  const downloadName = buildDownloadFileName(project.title, previewVersion === null ? 0 : previewVersion.versionNumber);

  // Owners auto-capture a thumbnail for the rendered version while it has none;
  // each version is attempted at most once per project visit.
  let thumbnailVersionId: number | null = null;
  let onThumbnailCaptured: ((capturedVersionId: number, pngBlob: Blob) => void) | null = null;
  if (project.isOwner && previewVersion !== null && !previewVersion.hasThumbnail
    && !attemptedThumbnailVersionIds.current.has(previewVersion.versionId)) {
    thumbnailVersionId = previewVersion.versionId;
    onThumbnailCaptured = (capturedVersionId: number, pngBlob: Blob) => {
      attemptedThumbnailVersionIds.current.add(capturedVersionId);
      workspace.uploadThumbnail(capturedVersionId, pngBlob);
    };
  }

  return (
    <main className="page project-page">
      <ProjectHeader project={project} onUpdate={workspace.updateProject}
        selectedVersionId={workspace.selectedVersionId === null ? project.latestVersion.versionId : workspace.selectedVersionId} />
      {workspace.error.length > 0 && <ErrorBanner message={workspace.error} />}
      <div className="project-layout">
        <ImagePanel projectId={project.projectId} images={images.images} loading={images.loading}
          error={images.error} isOwner={project.isOwner} editingEnabled={editingEnabled}
          hasUnsavedCode={hasUnsavedCode} currentVersion={project.latestVersion}
          onUploadImage={images.uploadImage} onSaveVersion={workspace.saveVersion} />
        <section className="preview-pane card" aria-label="3D preview">
          <ModelPreview scadCode={previewCode} downloadFileName={downloadName}
            thumbnailVersionId={thumbnailVersionId} onThumbnailCaptured={onThumbnailCaptured} />
        </section>
        <div className="project-right-column">
          {project.isOwner && (
            <PromptPanel projectId={project.projectId} images={images.images} editingEnabled={isViewingLatest}
              hasUnsavedCode={hasUnsavedCode} onGenerate={workspace.generateAiVersion} />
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
