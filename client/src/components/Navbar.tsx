import { useState } from 'react';
import { Link, NavLink } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import './Navbar.css';

export default function Navbar() {
  const auth = useAuth();
  const [submitting, setSubmitting] = useState(false);

  const user = auth.user;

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
    </header>
  );
}
