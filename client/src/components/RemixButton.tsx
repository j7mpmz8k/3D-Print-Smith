import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { projectsApi } from '../api/projectsApi';
import { getApiErrorMessage } from '../api/httpClient';
import { useAuth } from '../contexts/AuthContext';
import ErrorBanner from './ErrorBanner';
import './RemixButton.css';

type ProjectVisibility = 'private' | 'public';

interface RemixButtonProps {
  projectId: number;
  versionId: number;
  visibility: ProjectVisibility;
}

// Only meaningful for signed-in viewers of a public project; renders nothing
// otherwise.
export default function RemixButton(props: RemixButtonProps) {
  const auth = useAuth();
  const navigate = useNavigate();
  const [remixing, setRemixing] = useState(false);
  const [error, setError] = useState('');

  if (auth.user === null || props.visibility !== 'public') {
    return null;
  }

  async function handleRemix(): Promise<void> {
    if (remixing) {
      return;
    }
    setError('');
    setRemixing(true);
    try {
      const remixed = await projectsApi.remixProject(props.projectId, props.versionId);
      navigate(`/projects/${remixed.projectId}`);
    } catch (caught) {
      setError(getApiErrorMessage(caught));
    } finally {
      setRemixing(false);
    }
  }

  return (
    <span className="remix-button">
      <ErrorBanner message={error} />
      <button
        type="button"
        className="btn btn-primary remix-button-btn"
        onClick={handleRemix}
        disabled={remixing}
      >
        {remixing ? 'Remixing…' : 'Remix'}
      </button>
    </span>
  );
}
