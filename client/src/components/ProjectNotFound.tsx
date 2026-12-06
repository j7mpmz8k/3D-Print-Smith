import { Link } from 'react-router-dom';
import './ProjectNotFound.css';

export default function ProjectNotFound() {
  return (
    <main className="page project-page">
      <section className="card project-missing">
        <h1>Project not found</h1>
        <p className="muted">
          This project does not exist, was deleted, or is private.
        </p>
        <Link className="btn btn-primary" to="/">Back to Dashboard</Link>
      </section>
    </main>
  );
}
