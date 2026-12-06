import { useState } from 'react';
import type { FormEvent } from 'react';
import type { ProjectDetail, ProjectPatch } from '../api/projectsApi';
import { getApiErrorMessage } from '../api/httpClient';
import ErrorBanner from './ErrorBanner';
import './ProjectHeader.css';

interface ProjectHeaderProps {
  project: ProjectDetail;
  onUpdate: (patch: ProjectPatch) => Promise<void>;
}

export default function ProjectHeader(props: ProjectHeaderProps) {
  const project = props.project;
  const [renaming, setRenaming] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  function startRenaming(): void {
    setTitleDraft(project.title);
    setError('');
    setRenaming(true);
  }

  async function handleRenameSubmit(formEvent: FormEvent<HTMLFormElement>): Promise<void> {
    formEvent.preventDefault();
    if (saving) {
      return;
    }
    const trimmedTitle = titleDraft.trim();
    if (trimmedTitle.length === 0) {
      setError('Project title cannot be empty.');
      return;
    }
    setError('');
    setSaving(true);
    try {
      await props.onUpdate({ title: trimmedTitle });
      setRenaming(false);
    } catch (caught) {
      setError(getApiErrorMessage(caught));
    } finally {
      setSaving(false);
    }
  }

  async function handleVisibilityToggle(): Promise<void> {
    if (saving) {
      return;
    }
    const nextVisibility = project.visibility === 'private' ? 'public' : 'private';
    setError('');
    setSaving(true);
    try {
      await props.onUpdate({ visibility: nextVisibility });
    } catch (caught) {
      setError(getApiErrorMessage(caught));
    } finally {
      setSaving(false);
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
            <button type="submit" className="btn btn-primary" disabled={saving}>
              {saving ? 'Saving…' : 'Save'}
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => setRenaming(false)}
              disabled={saving}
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
                disabled={saving}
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
      </div>
      <ErrorBanner message={error} />
      {project.isOwner && (
        <button
          type="button"
          className="btn btn-ghost project-header-visibility"
          onClick={handleVisibilityToggle}
          disabled={saving}
        >
          {project.visibility === 'private' ? 'Make Public' : 'Make Private'}
        </button>
      )}
    </header>
  );
}
