import crypto from 'node:crypto';
import { BadRequestError, GatewayTimeoutError, UpstreamError } from '../errors';
import {
  extractErrorDetail,
  isAbortOrTimeoutError,
  readBoundedResponseBuffer,
  readBoundedResponseText,
} from './aiResponseParser';
import { redactSecret } from './aiSecretRedaction';
import {
  assertSafeAiEndpointUrl,
  isLocalAiUrlAllowed,
  resolveAndValidateHost,
  type DnsLookupFn,
} from './urlSafety';

const MAX_JSON_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 256 * 1024;

interface MeshJsonRequestOptions {
  endpoint: string;
  method: 'GET' | 'POST';
  apiKey: string | null;
  body: string | Buffer | null;
  contentType: string | null;
  deadline: RequestDeadline;
}

interface MeshBinaryRequestOptions {
  endpoint: string;
  method: 'GET' | 'POST';
  apiKey: string | null;
  secretToRedact: string | null;
  body: string | null;
  contentType: string | null;
  maxBytes: number;
  isDownloadUrl: boolean;
  allowLoopbackDownload: boolean;
  deadline: RequestDeadline;
}

function assertSafeDownloadUrl(rawUrl: string, allowLocal: boolean): URL {
  if (/\s/.test(rawUrl)) {
    throw new BadRequestError('Model download URL must not contain whitespace');
  }
  const parsed = assertSafeAiEndpointUrl(rawUrl, allowLocal);
  if (parsed.username.length > 0 || parsed.password.length > 0 || parsed.hash.length > 0) {
    throw new BadRequestError('Model download URL must not contain credentials or fragments');
  }
  return parsed;
}

function classifyFetchError(
  err: unknown,
  deadline: RequestDeadline,
  secretToRedact: string | null,
  fallbackMessage: string,
): Error {
  if (err instanceof UpstreamError || err instanceof GatewayTimeoutError) {
    return err;
  }
  if (deadline.callerSignal !== null && deadline.callerSignal.aborted) {
    return new UpstreamError('Mesh AI request was cancelled');
  }
  if (deadline.timeoutSignal.aborted || isAbortOrTimeoutError(err)) {
    return new GatewayTimeoutError('Mesh AI request timed out');
  }
  const message = err instanceof Error ? err.message : fallbackMessage;
  return new UpstreamError(`Mesh AI request failed: ${redactSecret(message, secretToRedact)}`);
}

export interface RequestDeadline {
  callerSignal: AbortSignal | null;
  timeoutSignal: AbortSignal;
  combinedSignal: AbortSignal;
  dispose(): void;
}

export function stripTrailingSlashes(url: string): string {
  let cleaned = url.trim();
  while (cleaned.endsWith('/')) {
    cleaned = cleaned.slice(0, -1);
  }
  return cleaned;
}

export function createRequestDeadline(
  timeoutMs: number,
  callerSignal: AbortSignal | null,
): RequestDeadline {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    const err = new Error('The operation timed out');
    err.name = 'TimeoutError';
    controller.abort(err);
  }, timeoutMs);
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
    timer.unref();
  }
  const timeoutSignal = controller.signal;
  const onCallerAbort = (): void => {
    clearTimeout(timer);
  };
  if (callerSignal !== null) {
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const combinedSignal =
    callerSignal === null ? timeoutSignal : AbortSignal.any([callerSignal, timeoutSignal]);
  return {
    callerSignal,
    timeoutSignal,
    combinedSignal,
    dispose(): void {
      clearTimeout(timer);
      if (callerSignal !== null) {
        callerSignal.removeEventListener('abort', onCallerAbort);
      }
    },
  };
}

export function buildMultipartFileBody(
  fieldName: string,
  filename: string,
  mimeType: string,
  data: Buffer,
): { body: Buffer; contentType: string } {
  const boundary = `----PrintSmithMeshBoundary${crypto.randomBytes(16).toString('hex')}`;
  const safeFilename = filename.replace(/[^A-Za-z0-9._-]/g, '_');
  const preamble = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${fieldName}"; filename="${safeFilename}"\r\n` +
      `Content-Type: ${mimeType}\r\n\r\n`,
    'utf8',
  );
  const epilogue = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return {
    body: Buffer.concat([preamble, data, epilogue]),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

export function sleepWithSignal(delayMs: number, deadline: RequestDeadline): Promise<void> {
  if (deadline.callerSignal !== null && deadline.callerSignal.aborted) {
    return Promise.reject(new UpstreamError('Mesh AI request was cancelled'));
  }
  if (deadline.timeoutSignal.aborted) {
    return Promise.reject(new GatewayTimeoutError('Mesh AI request timed out'));
  }
  if (delayMs <= 0) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      if (deadline.callerSignal !== null && deadline.callerSignal.aborted) {
        reject(new UpstreamError('Mesh AI request was cancelled'));
        return;
      }
      reject(new GatewayTimeoutError('Mesh AI request timed out'));
    };

    const timer = setTimeout(() => {
      deadline.combinedSignal.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);

    deadline.combinedSignal.addEventListener('abort', onAbort, { once: true });
  });
}

export class MeshAiHttpClient {
  private fetchFn: typeof fetch;
  private dnsLookup: DnsLookupFn | null;

  constructor(fetchFn: typeof fetch, dnsLookup: DnsLookupFn | null) {
    this.fetchFn = fetchFn;
    this.dnsLookup = dnsLookup;
  }

  private async validateEndpoint(
    endpoint: string,
    isDownloadUrl: boolean,
    allowLoopbackDownload: boolean,
  ): Promise<void> {
    const allowLocal = isDownloadUrl
      ? isLocalAiUrlAllowed() && allowLoopbackDownload
      : isLocalAiUrlAllowed();
    const parsedUrl = isDownloadUrl
      ? assertSafeDownloadUrl(endpoint, allowLocal)
      : assertSafeAiEndpointUrl(endpoint, allowLocal);
    if (this.dnsLookup !== null) {
      await resolveAndValidateHost(parsedUrl.hostname, this.dnsLookup, allowLocal);
    }
  }

  async requestJson(options: MeshJsonRequestOptions): Promise<unknown> {
    await this.validateEndpoint(options.endpoint, false, false);

    const headers: Record<string, string> = {};
    if (options.contentType !== null) {
      headers['Content-Type'] = options.contentType;
    }
    if (options.apiKey !== null && options.apiKey.length > 0) {
      headers.Authorization = `Bearer ${options.apiKey}`;
    }

    const requestInit: RequestInit = {
      method: options.method,
      headers,
      signal: options.deadline.combinedSignal,
      redirect: 'error',
    };
    if (options.body !== null) {
      requestInit.body =
        typeof options.body === 'string' ? options.body : Uint8Array.from(options.body);
    }

    let response: Response;
    try {
      response = await this.fetchFn(options.endpoint, requestInit);
    } catch (err) {
      throw classifyFetchError(err, options.deadline, options.apiKey, 'Network error');
    }

    let responseText: string;
    try {
      responseText = await readBoundedResponseText(response, MAX_JSON_RESPONSE_BYTES);
    } catch (err) {
      throw classifyFetchError(
        err,
        options.deadline,
        options.apiKey,
        'Failed to read Mesh AI response',
      );
    }

    if (!response.ok) {
      const detail = extractErrorDetail(
        responseText,
        options.apiKey,
        response.headers.get('content-type'),
      );
      const suffix = detail.length > 0 ? `: ${detail}` : '';
      throw new UpstreamError(`Mesh AI provider returned status ${response.status}${suffix}`);
    }

    try {
      return JSON.parse(responseText) as unknown;
    } catch {
      throw new UpstreamError('Mesh AI provider returned invalid JSON');
    }
  }

  async requestBinary(options: MeshBinaryRequestOptions): Promise<Buffer> {
    await this.validateEndpoint(
      options.endpoint,
      options.isDownloadUrl,
      options.allowLoopbackDownload,
    );

    const headers: Record<string, string> = {};
    if (options.contentType !== null) {
      headers['Content-Type'] = options.contentType;
    }
    if (options.apiKey !== null && options.apiKey.length > 0) {
      headers.Authorization = `Bearer ${options.apiKey}`;
    }

    const requestInit: RequestInit = {
      method: options.method,
      headers,
      signal: options.deadline.combinedSignal,
      redirect: 'error',
    };
    if (options.body !== null) {
      requestInit.body = options.body;
    }

    let response: Response;
    try {
      response = await this.fetchFn(options.endpoint, requestInit);
    } catch (err) {
      throw classifyFetchError(err, options.deadline, options.secretToRedact, 'Network error');
    }

    if (!response.ok) {
      let errorText = '';
      try {
        errorText = await readBoundedResponseText(response, MAX_ERROR_BODY_BYTES);
      } catch {
        errorText = '';
      }
      const detail = extractErrorDetail(
        errorText,
        options.secretToRedact,
        response.headers.get('content-type'),
      );
      const suffix = detail.length > 0 ? `: ${detail}` : '';
      throw new UpstreamError(`Mesh AI provider returned status ${response.status}${suffix}`);
    }

    let buffer: Buffer;
    try {
      buffer = await readBoundedResponseBuffer(response, options.maxBytes);
    } catch (err) {
      throw classifyFetchError(
        err,
        options.deadline,
        options.secretToRedact,
        'Failed to read Mesh AI binary response',
      );
    }

    if (buffer.byteLength === 0) {
      throw new UpstreamError('Mesh AI provider returned an empty 3D mesh file');
    }
    return buffer;
  }
}
