const OBJECT_URL_REVOKE_MS = 1000;

export function normalizeExportFileName(baseFileName: string, extension: string): string {
  const trimmed = baseFileName.trim();
  const stripped = trimmed.replace(/\.(stl|obj|glb|3mf)$/i, '').trim();
  const stem = stripped.length > 0 ? stripped : 'model';
  return `${stem}.${extension}`;
}

export function triggerBlobDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.style.display = 'none';
  let appended = false;
  try {
    document.body.appendChild(link);
    appended = true;
    link.click();
  } finally {
    if (appended) {
      document.body.removeChild(link);
    }
    window.setTimeout(() => {
      URL.revokeObjectURL(url);
    }, OBJECT_URL_REVOKE_MS);
  }
}

/**
 * Triggers a browser download of compiled STL bytes using a temporary object URL.
 */
export function downloadStl(stl: ArrayBuffer, fileName: string): void {
  const safeName = normalizeExportFileName(fileName, 'stl');
  const blob = new Blob([stl], { type: 'model/stl' });
  triggerBlobDownload(blob, safeName);
}
