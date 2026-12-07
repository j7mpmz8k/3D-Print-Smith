import { useState } from 'react';
import { Link, NavLink } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { useTheme } from '../hooks/useTheme';
import './Navbar.css';

function SunIcon() {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="4" />
      <line x1="12" y1="2" x2="12" y2="4" />
      <line x1="12" y1="20" x2="12" y2="22" />
      <line x1="4.93" y1="4.93" x2="6.34" y2="6.34" />
      <line x1="17.66" y1="17.66" x2="19.07" y2="19.07" />
      <line x1="2" y1="12" x2="4" y2="12" />
      <line x1="20" y1="12" x2="22" y2="12" />
      <line x1="4.93" y1="19.07" x2="6.34" y2="17.66" />
      <line x1="17.66" y1="6.34" x2="19.07" y2="4.93" />
    </svg>
  );
}

function MoonIcon() {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
    </svg>
  );
}

export default function Navbar() {
  const auth = useAuth();
  const themeState = useTheme();
  const [submitting, setSubmitting] = useState(false);

  const user = auth.user;
  const isDark = themeState.theme === 'dark';

  async function handleLogout(): Promise<void> {
    if (submitting) {
      return;
    }
    setSubmitting(true);
    try {
      await auth.logout();
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <header className="navbar">
      <Link to="/" className="navbar-brand">
        3DPrintSmith
      </Link>
      <nav className="navbar-links" aria-label="Primary">
        {!auth.loading && user === null && (
          <>
            <NavLink to="/explore" className={(navProps) => `nav-link${navProps.isActive ? ' nav-link-active' : ''}`}>
              Explore
            </NavLink>
            <NavLink to="/login" className={(navProps) => `nav-link${navProps.isActive ? ' nav-link-active' : ''}`}>
              Log In
            </NavLink>
            <NavLink to="/signup" className={(navProps) => `nav-link${navProps.isActive ? ' nav-link-active' : ''}`}>
              Sign Up
            </NavLink>
          </>
        )}
        {!auth.loading && user !== null && (
          <>
            <NavLink to="/" className={(navProps) => `nav-link${navProps.isActive ? ' nav-link-active' : ''}`}>
              Dashboard
            </NavLink>
            <NavLink to="/explore" className={(navProps) => `nav-link${navProps.isActive ? ' nav-link-active' : ''}`}>
              Explore
            </NavLink>
            <NavLink to="/settings" className={(navProps) => `nav-link${navProps.isActive ? ' nav-link-active' : ''}`}>
              Settings
            </NavLink>
          </>
        )}
      </nav>
      <div className="navbar-actions">
        <button
          type="button"
          className="btn btn-ghost navbar-theme-toggle"
          onClick={themeState.toggleTheme}
          aria-label={isDark ? 'Switch to light theme' : 'Switch to dark theme'}
        >
          {isDark ? <SunIcon /> : <MoonIcon />}
          <span>{isDark ? 'Light' : 'Dark'}</span>
        </button>
        {user !== null && (
          <div className="navbar-user">
            <span className="navbar-username">{user.username}</span>
            <button
              type="button"
              className="btn btn-ghost navbar-logout"
              onClick={handleLogout}
              disabled={submitting}
            >
              {submitting ? 'Logging out…' : 'Log Out'}
            </button>
          </div>
        )}
      </div>
    </header>
  );
}
