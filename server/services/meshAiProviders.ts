import { UpstreamError } from '../errors';
import { stripControlChars } from './aiResponseParser';
import { redactSecret } from './aiSecretRedaction';
import type { ImageMimeType } from './imageHeader';
import {
  buildMultipartFileBody,
  MeshAiHttpClient,
  sleepWithSignal,
  type RequestDeadline,
} from './meshAiHttp';

const MAX_PROVIDER_ERROR_LENGTH = 1000;
const TRIPO_FACE_LIMIT = 50000;

function imageExtensionForMimeType(mimeType: ImageMimeType): string {
  switch (mimeType) {
    case 'image/png':
      return 'png';
    case 'image/jpeg':
      return 'jpg';
    case 'image/webp':
      return 'webp';
  }
}

function extractMeshyTaskId(parsed: unknown): string {
  const record = asRecord(parsed);
  if (record === null) {
    throw new UpstreamError('Meshy returned an invalid task response');
  }
  const resultId = record.result;
  if (typeof resultId === 'string' && resultId.trim().length > 0) {
    return resultId.trim();
  }
  const directId = record.id;
  if (typeof directId === 'string' && directId.trim().length > 0) {
    return directId.trim();
  }
  throw new UpstreamError('Meshy response did not include a task ID');
}

function extractMeshyErrorDetail(record: Record<string, unknown>, apiKey: string): string {
  const taskError = asRecord(record.task_error);
  if (taskError !== null && typeof taskError.message === 'string') {
    const cleaned = stripControlChars(taskError.message).trim();
    if (cleaned.length > 0) {
      return `: ${redactSecret(cleaned, apiKey).slice(0, MAX_PROVIDER_ERROR_LENGTH)}`;
    }
  }
  return '';
}

export interface MeshReferenceImage {
  mimeType: ImageMimeType;
  data: Buffer;
  dataUrl: string;
}

export interface RemoteMeshTaskInput {
  baseUrl: string;
  apiKey: string;
  prompt: string;
  referenceImage: MeshReferenceImage | null;
  pollIntervalMs: number;
  deadline: RequestDeadline;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

export function assertTripoSuccessEnvelope(
  parsed: unknown,
  apiKey: string,
): Record<string, unknown> {
  const record = asRecord(parsed);
  if (record === null) {
    throw new UpstreamError('Tripo3D returned an invalid response');
  }
  if (typeof record.code === 'number' && record.code !== 0) {
    const rawMsg =
      typeof record.message === 'string' ? stripControlChars(record.message).trim() : '';
    const detail =
      rawMsg.length > 0 ? `: ${redactSecret(rawMsg, apiKey).slice(0, MAX_PROVIDER_ERROR_LENGTH)}` : '';
    throw new UpstreamError(`Tripo3D returned error code ${record.code}${detail}`);
  }
  return record;
}

export async function runMeshyTask(
  httpClient: MeshAiHttpClient,
  input: RemoteMeshTaskInput,
): Promise<string> {
  let taskPath: string;
  let payload: Record<string, unknown>;
  if (input.referenceImage !== null) {
    taskPath = '/openapi/v2/image-to-3d';
    payload = {
      image_url: input.referenceImage.dataUrl,
      should_texture: false,
      topology: 'triangle',
    };
  } else {
    taskPath = '/openapi/v2/text-to-3d';
    payload = {
      mode: 'preview',
      prompt: input.prompt,
      ai_model: 'meshy-4',
      topology: 'triangle',
    };
  }

  const createResponse = await httpClient.requestJson({
    endpoint: `${input.baseUrl}${taskPath}`,
    method: 'POST',
    apiKey: input.apiKey,
    body: JSON.stringify(payload),
    contentType: 'application/json',
    deadline: input.deadline,
  });
  const taskId = extractMeshyTaskId(createResponse);
  const pollEndpoint = `${input.baseUrl}${taskPath}/${encodeURIComponent(taskId)}`;

  while (true) {
    const statusBody = await httpClient.requestJson({
      endpoint: pollEndpoint,
      method: 'GET',
      apiKey: input.apiKey,
      body: null,
      contentType: null,
      deadline: input.deadline,
    });
    const record = asRecord(statusBody);
    if (record === null || typeof record.status !== 'string') {
      throw new UpstreamError('Meshy returned an invalid task status response');
    }

    switch (record.status) {
      case 'SUCCEEDED': {
        const modelUrls = asRecord(record.model_urls);
        const glbUrl = modelUrls === null ? null : modelUrls.glb;
        if (typeof glbUrl !== 'string' || glbUrl.trim().length === 0) {
          throw new UpstreamError('Meshy task succeeded without a GLB model URL');
        }
        return glbUrl.trim();
      }
      case 'FAILED':
      case 'EXPIRED':
      case 'CANCELED': {
        const detail = extractMeshyErrorDetail(record, input.apiKey);
        throw new UpstreamError(`Meshy 3D generation ${record.status.toLowerCase()}${detail}`);
      }
      default:
        await sleepWithSignal(input.pollIntervalMs, input.deadline);
        break;
    }
  }
}

export async function runTripoTask(
  httpClient: MeshAiHttpClient,
  input: RemoteMeshTaskInput,
): Promise<string> {
  let taskPayload: Record<string, unknown>;
  if (input.referenceImage !== null) {
    const ext = imageExtensionForMimeType(input.referenceImage.mimeType);
    const multipart = buildMultipartFileBody(
      'file',
      `reference.${ext}`,
      input.referenceImage.mimeType,
      input.referenceImage.data,
    );
    const uploadResponse = await httpClient.requestJson({
      endpoint: `${input.baseUrl}/v2/openapi/upload`,
      method: 'POST',
      apiKey: input.apiKey,
      body: multipart.body,
      contentType: multipart.contentType,
      deadline: input.deadline,
    });
    const uploadRecord = assertTripoSuccessEnvelope(uploadResponse, input.apiKey);
    const uploadData = asRecord(uploadRecord.data);
    const imageToken = uploadData === null ? null : uploadData.image_token;
    if (typeof imageToken !== 'string' || imageToken.trim().length === 0) {
      throw new UpstreamError('Tripo3D image upload did not return an image_token');
    }
    taskPayload = {
      type: 'image_to_model',
      file: {
        type: ext,
        file_token: imageToken.trim(),
      },
      texture: false,
      pbr: false,
      face_limit: TRIPO_FACE_LIMIT,
    };
  } else {
    taskPayload = {
      type: 'text_to_model',
      prompt: input.prompt,
      texture: false,
      pbr: false,
      face_limit: TRIPO_FACE_LIMIT,
    };
  }

  const createResponse = await httpClient.requestJson({
    endpoint: `${input.baseUrl}/v2/openapi/task`,
    method: 'POST',
    apiKey: input.apiKey,
    body: JSON.stringify(taskPayload),
    contentType: 'application/json',
    deadline: input.deadline,
  });
  const createRecord = assertTripoSuccessEnvelope(createResponse, input.apiKey);
  const createData = asRecord(createRecord.data);
  const taskId = createData === null ? null : createData.task_id;
  if (typeof taskId !== 'string' || taskId.trim().length === 0) {
    throw new UpstreamError('Tripo3D did not return a task_id');
  }

  const pollEndpoint = `${input.baseUrl}/v2/openapi/task/${encodeURIComponent(taskId.trim())}`;
  while (true) {
    const statusResponse = await httpClient.requestJson({
      endpoint: pollEndpoint,
      method: 'GET',
      apiKey: input.apiKey,
      body: null,
      contentType: null,
      deadline: input.deadline,
    });
    const statusRecord = assertTripoSuccessEnvelope(statusResponse, input.apiKey);
    const statusData = asRecord(statusRecord.data);
    if (statusData === null || typeof statusData.status !== 'string') {
      throw new UpstreamError('Tripo3D returned an invalid task status response');
    }

    switch (statusData.status) {
      case 'success': {
        const output = asRecord(statusData.output);
        if (output !== null) {
          if (typeof output.model === 'string' && output.model.trim().length > 0) {
            return output.model.trim();
          }
          if (typeof output.base_model === 'string' && output.base_model.trim().length > 0) {
            return output.base_model.trim();
          }
          if (typeof output.pbr_model === 'string' && output.pbr_model.trim().length > 0) {
            return output.pbr_model.trim();
          }
        }
        throw new UpstreamError('Tripo3D task succeeded without a model download URL');
      }
      case 'failed':
      case 'cancelled':
      case 'banned':
      case 'expired':
      case 'unknown': {
        const rawMsg =
          typeof statusData.message === 'string'
            ? stripControlChars(statusData.message).trim()
            : '';
        const detail =
          rawMsg.length > 0
            ? `: ${redactSecret(rawMsg, input.apiKey).slice(0, MAX_PROVIDER_ERROR_LENGTH)}`
            : '';
        throw new UpstreamError(`Tripo3D 3D generation ${statusData.status}${detail}`);
      }
      default:
        await sleepWithSignal(input.pollIntervalMs, input.deadline);
        break;
    }
  }
}
