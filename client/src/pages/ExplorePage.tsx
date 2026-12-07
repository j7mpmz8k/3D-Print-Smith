import type { FormEvent } from 'react';
import ErrorBanner from '../components/ErrorBanner';
import ExploreCard from '../components/ExploreCard';
import { useExplore } from '../hooks/useExplore';
import './ExplorePage.css';

export default function ExplorePage() {
  const explore = useExplore();

  function handleSearchSubmit(formEvent: FormEvent<HTMLFormElement>): void {
    formEvent.preventDefault();
    explore.submitSearch(explore.searchInput);
  }

  function handleClear(): void {
    explore.submitSearch('');
  }

  const searchActive = explore.search.length > 0;
  const hasError = explore.error.length > 0;
  const showEmptyState = !explore.loading && !hasError && explore.projects.length === 0;
  const showGrid = !explore.loading && !hasError && explore.projects.length > 0;
  const showPagination = !explore.loading && !hasError && explore.totalPages > 0;

  return (
    <main className="page explore-page">
      <div className="explore-head">
        <h1>Explore</h1>
        <p className="muted">Public projects from the 3DPrintSmith community.</p>
      </div>
      <form className="explore-search" onSubmit={handleSearchSubmit} noValidate>
        <input
          className="text-input explore-search-input"
          type="text"
          placeholder="Search public projects…"
          aria-label="Search public projects"
          maxLength={100}
          value={explore.searchInput}
          onChange={(inputEvent) => explore.updateSearchInput(inputEvent.target.value)}
        />
        <button type="submit" className="btn btn-primary">Search</button>
        {searchActive && (
          <button type="button" className="btn btn-ghost" onClick={handleClear}>Clear</button>
        )}
      </form>
      <ErrorBanner message={explore.error} />
      {hasError && (
        <button type="button" className="btn btn-ghost" onClick={explore.refresh}>Retry</button>
      )}
      {explore.loading && <p className="muted">Loading public projects…</p>}
      {showEmptyState && (
        <section className="card explore-empty">
          <p className="muted">No public projects found.</p>
        </section>
      )}
      {showGrid && (
        <div className="explore-grid">
          {explore.projects.map((project) => (
            <ExploreCard key={project.projectId} project={project} />
          ))}
        </div>
      )}
      {showPagination && (
        <nav className="explore-pagination" aria-label="Explore pagination">
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => explore.setPage(explore.page - 1)}
            disabled={explore.page <= 1}
          >
            Prev
          </button>
          <span className="muted">Page {explore.page} of {explore.totalPages}</span>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => explore.setPage(explore.page + 1)}
            disabled={explore.page >= explore.totalPages}
          >
            Next
          </button>
        </nav>
      )}
    </main>
  );
}
