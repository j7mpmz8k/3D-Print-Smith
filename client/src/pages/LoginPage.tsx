import { useState } from 'react';
import type { FormEvent } from 'react';
import { Link, Navigate, useNavigate } from 'react-router-dom';
import { getApiErrorMessage } from '../api/httpClient';
import ErrorBanner from '../components/ErrorBanner';
import { useAuth } from '../contexts/AuthContext';
import './AuthPages.css';

export default function LoginPage() {
  const auth = useAuth();
  const navigate = useNavigate();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  if (auth.loading) {
    return (
      <main className="page auth-page">
        <p className="muted">Loading…</p>
      </main>
    );
  }

  if (auth.user !== null) {
    return <Navigate to="/" replace />;
  }

  async function handleSubmit(formEvent: FormEvent<HTMLFormElement>): Promise<void> {
    formEvent.preventDefault();
    if (submitting) {
      return;
    }
    const trimmedUsername = username.trim();
    if (trimmedUsername.length < 3 || trimmedUsername.length > 30) {
      setError('Username must be 3–30 characters.');
      return;
    }
    if (password.length === 0) {
      setError('Enter your password.');
      return;
    }
    setError('');
    setSubmitting(true);
    try {
      await auth.login(trimmedUsername, password);
      navigate('/', { replace: true });
    } catch (caught) {
      setError(getApiErrorMessage(caught));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="page auth-page">
      <section className="card auth-card">
        <h1 className="auth-title">Welcome back</h1>
        <p className="auth-subtitle muted">Log in to keep shaping your prints.</p>
        <ErrorBanner message={error} />
        <form className="auth-form" onSubmit={handleSubmit} noValidate>
          <div className="field">
            <label className="field-label" htmlFor="login-username">Username</label>
            <input
              id="login-username"
              className="text-input"
              type="text"
              autoComplete="username"
              maxLength={30}
              value={username}
              onChange={(inputEvent) => setUsername(inputEvent.target.value)}
            />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="login-password">Password</label>
            <input
              id="login-password"
              className="text-input"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(inputEvent) => setPassword(inputEvent.target.value)}
            />
          </div>
          <button type="submit" className="btn btn-primary auth-submit" disabled={submitting}>
            {submitting ? 'Logging in…' : 'Log In'}
          </button>
        </form>
        <p className="auth-alt muted">
          New to 3DPrintSmith? <Link to="/signup">Create an account</Link>
        </p>
      </section>
    </main>
  );
}
