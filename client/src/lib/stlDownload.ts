function normalizeStlFileName(fileName: string): string {
  const trimmed = fileName.trim();
  if (trimmed.length === 0) {
    return 'model.stl';
  }
  if (trimmed.toLowerCase().endsWith('.stl')) {
    return trimmed;
  }
  return `${trimmed}.stl`;
}

/**
 * Triggers a browser download of compiled STL bytes using a temporary object URL.
 */
export function downloadStl(stl: ArrayBuffer, fileName: string): void {
  const safeName = normalizeStlFileName(fileName);
  const blob = new Blob([stl], { type: 'model/stl' });
  const url = URL.createObjectURL(blob);

  const link = document.createElement('a');
  link.href = url;
  link.download = safeName;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);

  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
}
