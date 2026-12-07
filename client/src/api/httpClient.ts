const REQUESTED_WITH_HEADER = '3DPrintSmith';
const NETWORK_UNREACHABLE_MESSAGE =
  'Unable to reach the server. Please check your connection and try again.';

function extractErrorMessage(payload: unknown, status: number): string {
  if (typeof payload === 'object' && payload !== null && 'error' in payload) {
    const record = payload as Record<string, unknown>;
    const message = record.error;
    if (typeof message === 'string' && message.length > 0) {
      return message;
    }
  }
  return `Request failed with status ${status}`;
}

export class ApiError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

export function getApiErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    return error.message;
  }
  return NETWORK_UNREACHABLE_MESSAGE;
}

export function formatActionError(caught: unknown, fallback: string): string {
  if (caught instanceof ApiError) {
    return getApiErrorMessage(caught);
  }
  if (caught instanceof TypeError && /fetch|network|load failed/i.test(caught.message)) {
    return NETWORK_UNREACHABLE_MESSAGE;
  }
  if (caught instanceof Error && caught.message.length > 0) {
    return caught.message;
  }
  return fallback;
}

export function isAbortError(caught: unknown): boolean {
  if (caught instanceof DOMException) {
    return caught.name === 'AbortError';
  }
  return caught instanceof Error && caught.name === 'AbortError';
}

// The AI route answers 400 both for unconfigured AI settings and for invalid
// input; only the settings case gets the direct link to /settings. A 502 whose
// upstream body reports an LLM 401/403 means the stored API key was rejected
// or is missing — that also points straight at AI Settings.
export function shouldShowAiSettingsLink(caught: unknown): boolean {
  if (!(caught instanceof ApiError)) {
    return false;
  }
  if (caught.status === 400 && caught.message.toLowerCase().includes('settings')) {
    return true;
  }
  return caught.status === 502 && /status (401|403)\b/.test(caught.message);
}

export async function requestJson<T>(path: string, options: RequestInit): Promise<T> {
  const headers = new Headers(options.headers);
  headers.set('Accept', 'application/json');
  headers.set('X-Requested-With', REQUESTED_WITH_HEADER);
  if (typeof options.body === 'string') {
    headers.set('Content-Type', 'application/json');
  }

  const response = await fetch(path, { ...options, headers, credentials: 'include' });
  const rawBody = await response.text();

  let payload: unknown = null;
  if (rawBody.length > 0) {
    try {
      payload = JSON.parse(rawBody) as unknown;
    } catch {
      payload = null;
    }
  }

  if (!response.ok) {
    throw new ApiError(response.status, extractErrorMessage(payload, response.status));
  }

  return payload as T;
}

export async function fetchBytes(path: string, signal: AbortSignal): Promise<Uint8Array> {
  const response = await fetch(path, {
    credentials: 'include',
    signal,
    headers: { 'X-Requested-With': REQUESTED_WITH_HEADER },
  });
  if (!response.ok) {
    throw new ApiError(response.status, `Request failed with status ${response.status}`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

export async function fetchStaticBytes(url: string): Promise<Uint8Array> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new ApiError(response.status, `Request failed with status ${response.status}`);
  }
  return new Uint8Array(await response.arrayBuffer());
}
