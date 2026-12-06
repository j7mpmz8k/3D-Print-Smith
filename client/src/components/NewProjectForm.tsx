import { useState } from 'react';
import type { FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import type { ProjectDetail } from '../api/projectsApi';
import { getApiErrorMessage } from '../api/httpClient';
import ErrorBanner from './ErrorBanner';
import './NewProjectForm.css';

interface NewProjectFormProps {
  onCreate: (title: string) => Promise<ProjectDetail>;
}

export default function NewProjectForm(props: NewProjectFormProps) {
  const navigate = useNavigate();
  const [title, setTitle] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(formEvent: FormEvent<HTMLFormElement>): Promise<void> {
    formEvent.preventDefault();
    if (submitting) {
      return;
    }
    const trimmedTitle = title.trim();
    if (trimmedTitle.length === 0) {
      setError('Give your project a title first.');
      return;
    }
    setError('');
    setSubmitting(true);
    try {
      const created = await props.onCreate(trimmedTitle);
      navigate(`/projects/${created.projectId}`);
    } catch (caught) {
      setError(getApiErrorMessage(caught));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form className="new-project-form" onSubmit={handleSubmit} noValidate>
      <ErrorBanner message={error} />
      <div className="new-project-row">
        <input
          className="text-input new-project-input"
          type="text"
          placeholder="New project title…"
          aria-label="New project title"
          maxLength={100}
          value={title}
          onChange={(inputEvent) => setTitle(inputEvent.target.value)}
        />
        <button type="submit" className="btn btn-primary" disabled={submitting}>
          {submitting ? 'Creating…' : 'New Project'}
        </button>
      </div>
    </form>
  );
}
