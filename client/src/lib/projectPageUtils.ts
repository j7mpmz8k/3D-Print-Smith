// Route IDs are positive 32-bit integers; anything else can never resolve.
const PROJECT_ID_PATTERN = /^[1-9]\d*$/;
const MAX_PROJECT_ID = 2147483647;
const MAX_AI_FIX_ERROR_LENGTH = 1500;

export function parseProjectId(rawProjectId: string | undefined): number {
  if (rawProjectId === undefined || !PROJECT_ID_PATTERN.test(rawProjectId)) {
    return 0;
  }
  const parsed = Number(rawProjectId);
  return parsed <= MAX_PROJECT_ID ? parsed : 0;
}

export function buildDownloadFileName(title: string, versionNumber: number): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug.length === 0 ? `project-v${versionNumber}.stl` : `${slug}-v${versionNumber}.stl`;
}

export function buildAiFixPrompt(compileError: string): string {
  return (
    'Fix the following OpenSCAD compile error in the current code while preserving the intended 3D design:\n\n'
    + compileError.trim().slice(0, MAX_AI_FIX_ERROR_LENGTH)
  );
}
