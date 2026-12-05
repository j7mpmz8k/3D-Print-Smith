import { useState } from 'react';
import type { FormEvent } from 'react';
import { Link, Navigate, useNavigate } from 'react-router-dom';
import { getApiErrorMessage } from '../api/httpClient';
import ErrorBanner from '../components/ErrorBanner';
import { useAuth } from '../contexts/AuthContext';
import './AuthPages.css';

export default function SignupPage() {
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
    if (password.length < 8) {
      setError('Password must be at least 8 characters.');
      return;
    }
    setError('');
    setSubmitting(true);
    try {
      await auth.signup(trimmedUsername, password);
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
        <h1 className="auth-title">Create your account</h1>
        <p className="auth-subtitle muted">Join the workshop and start designing.</p>
        <ErrorBanner message={error} />
        <form className="auth-form" onSubmit={handleSubmit} noValidate>
          <div className="field">
            <label className="field-label" htmlFor="signup-username">Username</label>
            <input
              id="signup-username"
              className="text-input"
              type="text"
              autoComplete="username"
              maxLength={30}
              value={username}
              onChange={(inputEvent) => setUsername(inputEvent.target.value)}
            />
            <p className="field-hint">3–30 characters.</p>
          </div>
          <div className="field">
            <label className="field-label" htmlFor="signup-password">Password</label>
            <input
              id="signup-password"
              className="text-input"
              type="password"
              autoComplete="new-password"
              value={password}
              onChange={(inputEvent) => setPassword(inputEvent.target.value)}
            />
            <p className="field-hint">At least 8 characters.</p>
          </div>
          <button type="submit" className="btn btn-primary auth-submit" disabled={submitting}>
            {submitting ? 'Creating account…' : 'Sign Up'}
          </button>
        </form>
        <p className="auth-alt muted">
          Already have an account? <Link to="/login">Log in</Link>
        </p>
      </section>
    </main>
  );
}
