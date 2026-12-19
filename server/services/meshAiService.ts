import { BadRequestError, UpstreamError } from '../errors';
import type { MeshAiProvider } from '../models/meshAiSettingsModel';
import { stripControlChars } from './aiResponseParser';
import {
  createRequestDeadline,
  MeshAiHttpClient,
  stripTrailingSlashes,
} from './meshAiHttp';
import {
  asRecord,
  assertTripoSuccessEnvelope,
  runMeshyTask,
  runTripoTask,
  type MeshReferenceImage,
} from './meshAiProviders';
import {
  assertSafeAiEndpointUrl,
  isAllowedLoopbackHost,
  type DnsLookupFn,
} from './urlSafety';

const MAX_SELF_HOSTED_STL_BYTES = 25 * 1024 * 1024;
const MAX_REMOTE_GLB_BYTES = 15 * 1024 * 1024;
const MAX_HEALTH_DETAIL_LENGTH = 80;
const PROBE_TIMEOUT_CAP_MS = 15000;
const GLB_HEADER_BYTES = 12;
const GLB_MAGIC = 'glTF';
const GLB_VERSION = 2;

interface MeshAiTestConfig {
  provider: MeshAiProvider;
  baseUrl: string;
  apiKey: string | null;
  signal: AbortSignal | null;
}

interface MeshAiTestResult {
  ok: true;
  message: string;
}

interface SelfHostedMeshRequest {
  baseUrl: string;
  apiKey: string | null;
  prompt: string;
  imageDataUrl: string | null;
  signal: AbortSignal | null;
}

interface RemoteMeshRequest {
  provider: 'meshy' | 'tripo';
  baseUrl: string;
  apiKey: string | null;
  prompt: string;
  referenceImage: MeshReferenceImage | null;
  signal: AbortSignal | null;
}

interface RemoteMeshGlbResult {
  glbBuffer: Buffer;
  provider: 'meshy' | 'tripo';
}

function readCleanString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  if (typeof value !== 'string') {
    return null;
  }
  const cleaned = stripControlChars(value).trim();
  if (cleaned.length === 0) {
    return null;
  }
  return cleaned.slice(0, MAX_HEALTH_DETAIL_LENGTH);
}

function formatSelfHostedHealthMessage(parsed: unknown): string {
  const record = asRecord(parsed);
  if (record === null) {
    throw new UpstreamError('Self-hosted mesh server returned an invalid health response');
  }
  const status = typeof record.status === 'string' ? record.status.trim().toLowerCase() : '';
  if (status !== 'ok') {
    throw new UpstreamError('Self-hosted mesh server reported an unhealthy status');
  }

  const infoParts: string[] = [];
  const candidateKeys = ['device', 'gpu', 'gpu_name', 'model'];
  for (const key of candidateKeys) {
    const value = readCleanString(record, key);
    if (value !== null && !infoParts.includes(value)) {
      infoParts.push(value);
    }
  }
  if (infoParts.length > 0) {
    return `Connected to Self-Hosted Hunyuan3D (${infoParts.join(', ')})`;
  }
  return 'Connected to Self-Hosted Hunyuan3D';
}

function requireProviderApiKey(provider: 'meshy' | 'tripo', apiKey: string | null): string {
  if (apiKey === null || apiKey.trim().length === 0) {
    const label = provider === 'meshy' ? 'Meshy' : 'Tripo3D';
    throw new BadRequestError(`Please save an API key for ${label} in AI Settings first`);
  }
  return apiKey;
}

function validateGlbHeader(glbBuffer: Buffer): void {
  if (glbBuffer.byteLength < GLB_HEADER_BYTES) {
    throw new UpstreamError('Mesh AI provider returned an invalid GLB file');
  }
  if (glbBuffer.toString('ascii', 0, 4) !== GLB_MAGIC) {
    throw new UpstreamError('Mesh AI provider returned an invalid GLB file');
  }
  if (glbBuffer.readUInt32LE(4) !== GLB_VERSION) {
    throw new UpstreamError('Mesh AI provider returned an invalid GLB file');
  }
  if (glbBuffer.readUInt32LE(8) !== glbBuffer.byteLength) {
    throw new UpstreamError('Mesh AI provider returned an invalid GLB file');
  }
}

export type { MeshReferenceImage } from './meshAiProviders';

export class MeshAiService {
  private httpClient: MeshAiHttpClient;
  private timeoutMs: number;
  private pollIntervalMs: number;

  constructor(
    fetchFn: typeof fetch,
    timeoutMs: number,
    pollIntervalMs: number,
    dnsLookup: DnsLookupFn | null,
  ) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Error('MESH_AI_TIMEOUT_MS must be a positive number');
    }
    if (!Number.isFinite(pollIntervalMs) || pollIntervalMs < 0) {
      throw new Error('MESH_AI_POLL_INTERVAL_MS must be a non-negative number');
    }
    this.httpClient = new MeshAiHttpClient(fetchFn, dnsLookup);
    this.timeoutMs = timeoutMs;
    this.pollIntervalMs = pollIntervalMs;
  }

  async testConnection(config: MeshAiTestConfig): Promise<MeshAiTestResult> {
    const probeTimeoutMs = Math.min(this.timeoutMs, PROBE_TIMEOUT_CAP_MS);
    const deadline = createRequestDeadline(probeTimeoutMs, config.signal);
    const baseUrl = stripTrailingSlashes(config.baseUrl);

    try {
      switch (config.provider) {
        case 'self_hosted': {
          const parsed = await this.httpClient.requestJson({
            endpoint: `${baseUrl}/health`,
            method: 'GET',
            apiKey: config.apiKey,
            body: null,
            contentType: null,
            deadline,
          });
          return {
            ok: true,
            message: formatSelfHostedHealthMessage(parsed),
          };
        }
        case 'meshy': {
          const apiKey = requireProviderApiKey('meshy', config.apiKey);
          await this.httpClient.requestJson({
            endpoint: `${baseUrl}/openapi/v2/text-to-3d?page_size=1`,
            method: 'GET',
            apiKey,
            body: null,
            contentType: null,
            deadline,
          });
          return {
            ok: true,
            message: 'Connected to Meshy API',
          };
        }
        case 'tripo': {
          const apiKey = requireProviderApiKey('tripo', config.apiKey);
          const parsed = await this.httpClient.requestJson({
            endpoint: `${baseUrl}/v2/openapi/user/balance`,
            method: 'GET',
            apiKey,
            body: null,
            contentType: null,
            deadline,
          });
          const record = assertTripoSuccessEnvelope(parsed, apiKey);
          const data = asRecord(record.data);
          if (data !== null && typeof data.balance === 'number' && Number.isFinite(data.balance)) {
            return {
              ok: true,
              message: `Connected to Tripo3D API (balance: ${data.balance})`,
            };
          }
          return {
            ok: true,
            message: 'Connected to Tripo3D API',
          };
        }
      }
    } finally {
      deadline.dispose();
    }
  }

  async generateSelfHostedStl(request: SelfHostedMeshRequest): Promise<Buffer> {
    const deadline = createRequestDeadline(this.timeoutMs, request.signal);
    const baseUrl = stripTrailingSlashes(request.baseUrl);
    const payload = JSON.stringify({
      prompt: request.prompt.length > 0 ? request.prompt : null,
      imageDataUrl: request.imageDataUrl,
    });

    try {
      return await this.httpClient.requestBinary({
        endpoint: `${baseUrl}/generate`,
        method: 'POST',
        apiKey: request.apiKey,
        secretToRedact: request.apiKey,
        body: payload,
        contentType: 'application/json',
        maxBytes: MAX_SELF_HOSTED_STL_BYTES,
        isDownloadUrl: false,
        allowLoopbackDownload: false,
        deadline,
      });
    } finally {
      deadline.dispose();
    }
  }

  async generateRemoteGlb(request: RemoteMeshRequest): Promise<RemoteMeshGlbResult> {
    const apiKey = requireProviderApiKey(request.provider, request.apiKey);
    const deadline = createRequestDeadline(this.timeoutMs, request.signal);
    const baseUrl = stripTrailingSlashes(request.baseUrl);
    const parsedBaseUrl = assertSafeAiEndpointUrl(baseUrl);
    const allowLoopbackDownload = isAllowedLoopbackHost(parsedBaseUrl.hostname);

    const taskInput = {
      baseUrl,
      apiKey,
      prompt: request.prompt,
      referenceImage: request.referenceImage,
      pollIntervalMs: this.pollIntervalMs,
      deadline,
    };

    try {
      let downloadUrl: string;
      switch (request.provider) {
        case 'meshy':
          downloadUrl = await runMeshyTask(this.httpClient, taskInput);
          break;
        case 'tripo':
          downloadUrl = await runTripoTask(this.httpClient, taskInput);
          break;
      }

      const glbBuffer = await this.httpClient.requestBinary({
        endpoint: downloadUrl,
        method: 'GET',
        apiKey: null,
        secretToRedact: apiKey,
        body: null,
        contentType: null,
        maxBytes: MAX_REMOTE_GLB_BYTES,
        isDownloadUrl: true,
        allowLoopbackDownload,
        deadline,
      });

      validateGlbHeader(glbBuffer);

      return {
        glbBuffer,
        provider: request.provider,
      };
    } finally {
      deadline.dispose();
    }
  }
}
