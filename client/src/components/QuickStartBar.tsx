import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import type { ProjectDetail } from '../api/projectsApi';
import { getApiErrorMessage } from '../api/httpClient';
import ErrorBanner from './ErrorBanner';
import './QuickStartBar.css';

type QuickStartAction = 'cad' | 'lithophane';

interface QuickStartBarProps {
  onCreate: (title: string) => Promise<ProjectDetail>;
}

function ImportIcon() {
  return (
    <svg className="quick-start-icon" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
      <path
        d="M10 3v9m0-9-3 3m3-3 3 3M3.5 13v2.5A1.5 1.5 0 0 0 5 17h10a1.5 1.5 0 0 0 1.5-1.5V13"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function LithophaneIcon() {
  return (
    <svg className="quick-start-icon" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
      <rect
        x="3"
        y="4"
        width="14"
        height="12"
        rx="2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
      />
      <circle cx="7.5" cy="8.2" r="1.3" fill="currentColor" />
      <path
        d="M3.5 14 7.8 10.2l2.9 2.6 2.2-1.8 3.6 3"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ExploreIcon() {
  return (
    <svg className="quick-start-icon" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
      <circle cx="10" cy="10" r="7" fill="none" stroke="currentColor" strokeWidth="1.8" />
      <polygon
        points="12.8,7.2 11.2,11.2 7.2,12.8 8.8,8.8"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export default function QuickStartBar(props: QuickStartBarProps) {
  const navigate = useNavigate();
  const [creating, setCreating] = useState<QuickStartAction | null>(null);
  const [error, setError] = useState('');
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  async function handleCreate(action: QuickStartAction, title: string, query: string): Promise<void> {
    if (creating !== null) {
      return;
    }
    setError('');
    setCreating(action);
    try {
      const project = await props.onCreate(title);
      if (mountedRef.current) {
        navigate(`/projects/${project.projectId}${query}`);
      }
    } catch (caught) {
      if (mountedRef.current) {
        setError(getApiErrorMessage(caught));
      }
    } finally {
      if (mountedRef.current) {
        setCreating(null);
      }
    }
  }

  return (
    <section className="quick-start-bar" aria-label="Quick start">
      <ErrorBanner message={error} />
      <div className="quick-start-row">
        <span className="quick-start-label">Quick start:</span>
        <div className="quick-start-actions">
          <button
            type="button"
            className="btn btn-ghost quick-start-action"
            disabled={creating !== null}
            onClick={() => handleCreate('cad', 'CAD Import', '?tab=cad')}
          >
            <ImportIcon />
            <span>{creating === 'cad' ? 'Creating…' : 'Import CAD / STL'}</span>
          </button>
          <button
            type="button"
            className="btn btn-ghost quick-start-action"
            disabled={creating !== null}
            onClick={() => handleCreate('lithophane', 'Lithophane Project', '')}
          >
            <LithophaneIcon />
            <span>{creating === 'lithophane' ? 'Creating…' : 'Photo Lithophane'}</span>
          </button>
          <Link to="/explore" className="btn btn-ghost quick-start-action">
            <ExploreIcon />
            <span>Browse Explore</span>
          </Link>
        </div>
      </div>
    </section>
  );
}
