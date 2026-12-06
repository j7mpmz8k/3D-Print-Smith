import { Link } from 'react-router-dom';
import ErrorBanner from './ErrorBanner';

interface ProjectLoadingStateProps {
  error: string;
}

export default function ProjectLoadingState(props: ProjectLoadingStateProps) {
  return (
    <main className="page project-page">
      {props.error.length > 0 ? (
        <>
          <ErrorBanner message={props.error} />
          <p>
            <Link to="/">Back to Dashboard</Link>
          </p>
        </>
      ) : (
        <p className="muted">Loading project…</p>
      )}
    </main>
  );
}
