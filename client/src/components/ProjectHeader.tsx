import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Link } from 'react-router-dom';
import type { ProjectDetail, ProjectPatch, RemixOrigin } from '../api/projectsApi';
import { getApiErrorMessage } from '../api/httpClient';
import ErrorBanner from './ErrorBanner';
import PublishToggle from './PublishToggle';
import RemixButton from './RemixButton';
import './ProjectHeader.css';

interface ProjectHeaderProps {
  project: ProjectDetail;
  selectedVersionId: number;
  onUpdate: (patch: ProjectPatch) => Promise<void>;
}

const MAX_DESCRIPTION_LENGTH = 2000;

function RemixAttribution(props: { origin: RemixOrigin }) {
  if (props.origin.status === 'available') {
    return (
      <span>
        Remixed from{' '}
        <Link to={`/projects/${props.origin.projectId}`}>{props.origin.projectTitle}</Link>
        {' '}by {props.origin.ownerUsername}
      </span>
    );
  }
  return <span>Remixed from a deleted project</span>;
}

export default function ProjectHeader(props: ProjectHeaderProps) {
  const project = props.project;
  const [renaming, setRenaming] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [editingDescription, setEditingDescription] = useState(false);
  const [descriptionDraft, setDescriptionDraft] = useState('');
  const [saving, setSaving] = useState(false);
  // True while PublishToggle's visibility PATCH is in flight; Rename and
  // description edits must not start or submit a concurrent PATCH then.
  const [publishing, setPublishing] = useState(false);
  const [error, setError] = useState('');
  const projectIdRef = useRef(project.projectId);
  projectIdRef.current = project.projectId;
  const headerBusy = saving || publishing;
  const hasDescription = project.description.trim().length > 0;

  useEffect(() => {
    setRenaming(false);
    setEditingDescription(false);
    setSaving(false);
    setPublishing(false);
    setError('');
  }, [project.projectId]);

  function startRenaming(): void {
    setTitleDraft(project.title);
    setError('');
    setEditingDescription(false);
    setRenaming(true);
  }

  function startEditingDescription(): void {
    setDescriptionDraft(project.description);
    setError('');
    setRenaming(false);
    setEditingDescription(true);
  }

  async function handleRenameSubmit(formEvent: FormEvent<HTMLFormElement>): Promise<void> {
    formEvent.preventDefault();
    if (headerBusy) {
      return;
    }
    const trimmedTitle = titleDraft.trim();
    if (trimmedTitle.length === 0) {
      setError('Project title cannot be empty.');
      return;
    }
    const targetProjectId = project.projectId;
    setError('');
    setSaving(true);
    try {
      await props.onUpdate({ title: trimmedTitle });
      if (projectIdRef.current === targetProjectId) {
        setRenaming(false);
      }
    } catch (caught) {
      if (projectIdRef.current === targetProjectId) {
        setError(getApiErrorMessage(caught));
      }
    } finally {
      if (projectIdRef.current === targetProjectId) {
        setSaving(false);
      }
    }
  }

  async function handleDescriptionSubmit(formEvent: FormEvent<HTMLFormElement>): Promise<void> {
    formEvent.preventDefault();
    if (headerBusy) {
      return;
    }
    const targetProjectId = project.projectId;
    setError('');
    setSaving(true);
    try {
      await props.onUpdate({ description: descriptionDraft.trim() });
      if (projectIdRef.current === targetProjectId) {
        setEditingDescription(false);
      }
    } catch (caught) {
      if (projectIdRef.current === targetProjectId) {
        setError(getApiErrorMessage(caught));
      }
    } finally {
      if (projectIdRef.current === targetProjectId) {
        setSaving(false);
      }
    }
  }

  const badge = (
    <span className={`visibility-badge visibility-${project.visibility}`}>{project.visibility}</span>
  );

  return (
    <header className="project-header card">
      <div className="project-header-main">
        {renaming ? (
          <form className="project-header-rename" onSubmit={handleRenameSubmit} noValidate>
            <input
              className="text-input"
              type="text"
              aria-label="Project title"
              maxLength={100}
              autoFocus
              value={titleDraft}
              onChange={(inputEvent) => setTitleDraft(inputEvent.target.value)}
            />
            <button type="submit" className="btn btn-primary" disabled={headerBusy}>
              {saving ? 'Saving…' : 'Save'}
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => setRenaming(false)}
              disabled={headerBusy}
            >
              Cancel
            </button>
          </form>
        ) : (
          <div className="project-header-title">
            <h1 className="project-header-name">{project.title}</h1>
            {project.isOwner && (
              <button
                type="button"
                className="btn btn-ghost project-header-rename-btn"
                onClick={startRenaming}
                disabled={headerBusy}
              >
                Rename
              </button>
            )}
          </div>
        )}
        <p className="project-header-sub muted">
          {badge}
          {project.isOwner ? 'Your project' : `by ${project.ownerUsername}`}
        </p>
        {editingDescription ? (
          <form className="project-header-desc-form" onSubmit={handleDescriptionSubmit} noValidate>
            <textarea
              className="text-input project-header-desc-input"
              aria-label="Project description"
              placeholder="Describe your model, print settings, or usage notes…"
              maxLength={MAX_DESCRIPTION_LENGTH}
              rows={2}
              autoFocus
              value={descriptionDraft}
              onChange={(inputEvent) => setDescriptionDraft(inputEvent.target.value)}
            />
            <div className="project-header-desc-actions">
              <button type="submit" className="btn btn-primary" disabled={headerBusy}>
                {saving ? 'Saving…' : 'Save'}
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => setEditingDescription(false)}
                disabled={headerBusy}
              >
                Cancel
              </button>
            </div>
          </form>
        ) : (
          (hasDescription || project.isOwner) && (
            <div className="project-header-desc-row">
              {hasDescription && <p className="project-header-desc">{project.description}</p>}
              {project.isOwner && (
                <button
                  type="button"
                  className="btn btn-ghost project-header-desc-btn"
                  onClick={startEditingDescription}
                  disabled={headerBusy}
                >
                  {hasDescription ? 'Edit description' : 'Add description'}
                </button>
              )}
            </div>
          )
        )}
        {project.remixedFrom !== null && (
          <p className="project-header-remix muted">
            <RemixAttribution origin={project.remixedFrom} />
          </p>
        )}
        <ErrorBanner message={error} />
      </div>
      <div className="project-header-actions">
        {project.isOwner && (
          <PublishToggle
            key={project.projectId}
            visibility={project.visibility}
            disabled={saving}
            onToggle={(nextVisibility) => props.onUpdate({ visibility: nextVisibility })}
            onBusyChange={setPublishing}
          />
        )}
        {/* Owners never remix their own project, and private projects cannot
            be remixed at all. */}
        {!project.isOwner && project.visibility === 'public' && (
          <RemixButton
            projectId={project.projectId}
            versionId={props.selectedVersionId}
            visibility={project.visibility}
          />
        )}
      </div>
    </header>
  );
}
