import { Link } from 'react-router-dom';
import ErrorBanner from '../components/ErrorBanner';
import NewProjectForm from '../components/NewProjectForm';
import ProjectCard from '../components/ProjectCard';
import StarterTemplates from '../components/StarterTemplates';
import { useProjects } from '../hooks/useProjects';
import './DashboardPage.css';

export default function DashboardPage() {
  const workspace = useProjects();

  if (workspace.loading) {
    return (
      <main className="page">
        <p className="muted">Loading your projects…</p>
      </main>
    );
  }

  return (
    <main className="page dashboard-page">
      <div className="dashboard-head">
        <div>
          <h1>My Projects</h1>
          <p className="muted">Every project keeps a full version history you can restore.</p>
        </div>
      </div>
      <NewProjectForm onCreate={workspace.createProject} />
      <StarterTemplates onCreateTemplate={workspace.createProjectFromTemplate} />
      {workspace.error.length > 0 && <ErrorBanner message={workspace.error} />}
      {workspace.projects.length === 0 ? (
        <section className="card dashboard-empty">
          <h2>No projects yet</h2>
          <p className="muted">
            Name your first project above and you&apos;ll land in the editor with starter code.
          </p>
        </section>
      ) : (
        <div className="project-grid">
          {workspace.projects.map((project) => (
            <ProjectCard key={project.projectId} project={project} onDelete={workspace.deleteProject} />
          ))}
        </div>
      )}
      <p className="dashboard-explore muted">
        Looking for inspiration? <Link to="/explore">Browse Explore</Link>.
      </p>
    </main>
  );
}
