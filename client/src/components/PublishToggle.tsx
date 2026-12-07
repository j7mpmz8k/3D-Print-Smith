import { useState } from 'react';
import { getApiErrorMessage } from '../api/httpClient';
import type { ProjectVisibility } from '../api/projectsApi';
import ErrorBanner from './ErrorBanner';
import './PublishToggle.css';

interface PublishToggleProps {
  visibility: ProjectVisibility;
  // Set while another header action (e.g. a rename save) is in flight so the
  // two project PATCHes can never race concurrently.
  disabled: boolean;
  onToggle: (nextVisibility: ProjectVisibility) => Promise<void>;
  onBusyChange: (busy: boolean) => void;
}

export default function PublishToggle(props: PublishToggleProps) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  async function handleToggle(): Promise<void> {
    if (saving || props.disabled) {
      return;
    }
    const nextVisibility: ProjectVisibility = props.visibility === 'private' ? 'public' : 'private';
    setError('');
    setSaving(true);
    props.onBusyChange(true);
    try {
      await props.onToggle(nextVisibility);
    } catch (caught) {
      setError(getApiErrorMessage(caught));
    } finally {
      setSaving(false);
      props.onBusyChange(false);
    }
  }

  return (
    <span className="publish-toggle">
      <ErrorBanner message={error} />
      <button
        type="button"
        className="btn btn-ghost publish-toggle-btn"
        onClick={handleToggle}
        disabled={saving || props.disabled}
      >
        {props.visibility === 'private' ? 'Make Public' : 'Make Private'}
      </button>
    </span>
  );
}
