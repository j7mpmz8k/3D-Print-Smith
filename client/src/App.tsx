import type { ReactNode } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import Navbar from './components/Navbar';
import { AuthProvider, useAuth } from './contexts/AuthContext';
import LoginPage from './pages/LoginPage';
import SignupPage from './pages/SignupPage';

interface ShellProps {
  title: string;
  children: ReactNode;
}

function Shell({ title, children }: ShellProps) {
  return (
    <main className="page">
      <section className="card shell-card">
        <h1 className="shell-title">{title}</h1>
        <div className="shell-body">{children}</div>
      </section>
    </main>
  );
}

function DashboardShell() {
  return (
    <Shell title="My Projects">
      <p>Projects you create will appear here.</p>
    </Shell>
  );
}

function ExploreShell() {
  return (
    <Shell title="Explore">
      <p>Public projects from the community will appear here.</p>
    </Shell>
  );
}

function SettingsShell() {
  return (
    <Shell title="Settings">
      <p>AI provider settings will appear here.</p>
    </Shell>
  );
}

function ProjectShell() {
  return (
    <Shell title="Project Workspace">
      <p>The modeling workspace for this project will appear here.</p>
    </Shell>
  );
}

interface RequireAuthProps {
  children: ReactNode;
}

function RequireAuth(props: RequireAuthProps) {
  const auth = useAuth();
  if (auth.loading) {
    return (
      <main className="page">
        <p className="muted">Loading…</p>
      </main>
    );
  }
  if (auth.user === null) {
    return <Navigate to="/login" replace />;
  }
  return <>{props.children}</>;
}

export default function App() {
  return (
    <BrowserRouter>
      <AuthProvider>
        <Navbar />
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/signup" element={<SignupPage />} />
          <Route
            path="/"
            element={
              <RequireAuth>
                <DashboardShell />
              </RequireAuth>
            }
          />
          <Route path="/explore" element={<ExploreShell />} />
          <Route
            path="/settings"
            element={
              <RequireAuth>
                <SettingsShell />
              </RequireAuth>
            }
          />
          <Route path="/projects/:projectId" element={<ProjectShell />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </AuthProvider>
    </BrowserRouter>
  );
}
