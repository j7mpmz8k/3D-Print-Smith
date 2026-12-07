import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { projectsApi, type ProjectVisibility } from '../api/projectsApi';
import { getApiErrorMessage } from '../api/httpClient';
import { useAuth } from '../contexts/AuthContext';
import ErrorBanner from './ErrorBanner';
import './RemixButton.css';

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
  // The remix request may outlive this component (viewer signed out or left
  // the project page); never touch state or the router afterwards.
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setError('');
  }, [props.projectId]);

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
      if (isMountedRef.current) {
        navigate(`/projects/${remixed.projectId}`);
      }
    } catch (caught) {
      if (isMountedRef.current) {
        setError(getApiErrorMessage(caught));
      }
    } finally {
      if (isMountedRef.current) {
        setRemixing(false);
      }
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
