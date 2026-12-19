import { UpstreamError } from '../errors';
import { isControlCharCode, stripControlChars } from './aiResponseParser';

const MAX_MODEL_ID_LENGTH = 200;
const MAX_MODEL_LABEL_LENGTH = 200;
const MAX_MODELS_CATALOG_SIZE = 500;

function containsControlChar(value: string): boolean {
  for (const char of value) {
    if (isControlCharCode(char.charCodeAt(0))) {
      return true;
    }
  }
  return false;
}

function sanitizeModelLabel(raw: string): string {
  const cleaned = stripControlChars(raw).trim();
  if (cleaned.length <= MAX_MODEL_LABEL_LENGTH) {
    return cleaned;
  }
  return cleaned.slice(0, MAX_MODEL_LABEL_LENGTH).trim();
}

function isModelOffline(record: Record<string, unknown>): boolean {
  if (typeof record.model_spec === 'object' && record.model_spec !== null) {
    const modelSpec = record.model_spec as Record<string, unknown>;
    if (modelSpec.offline === true) {
      return true;
    }
  }
  return false;
}

function extractModelLabel(record: Record<string, unknown>, id: string): string {
  if (typeof record.model_spec === 'object' && record.model_spec !== null) {
    const modelSpec = record.model_spec as Record<string, unknown>;
    if (typeof modelSpec.name === 'string') {
      const sanitized = sanitizeModelLabel(modelSpec.name);
      if (sanitized.length > 0) {
        return sanitized;
      }
    }
  }
  if (typeof record.displayName === 'string') {
    const sanitized = sanitizeModelLabel(record.displayName);
    if (sanitized.length > 0) {
      return sanitized;
    }
  }
  return id;
}

function extractSupportsVision(
  record: Record<string, unknown>,
  id: string,
  isGoogleHost: boolean,
): boolean | null {
  if (typeof record.model_spec === 'object' && record.model_spec !== null) {
    const modelSpec = record.model_spec as Record<string, unknown>;
    if (typeof modelSpec.capabilities === 'object' && modelSpec.capabilities !== null) {
      const capabilities = modelSpec.capabilities as Record<string, unknown>;
      if (typeof capabilities.supportsVision === 'boolean') {
        return capabilities.supportsVision;
      }
    }
  }
  if (isGoogleHost && /^gemini-/i.test(id) && !/embedding/i.test(id)) {
    return true;
  }
  return null;
}

export interface AiModelOption {
  id: string;
  label: string;
  supportsVision: boolean | null;
}

export function parseModelsList(parsedBody: unknown, isGoogleHost: boolean): AiModelOption[] {
  if (typeof parsedBody !== 'object' || parsedBody === null) {
    throw new UpstreamError('AI provider returned an invalid models list');
  }
  const container = parsedBody as Record<string, unknown>;
  let rawEntries: unknown[] | null = null;
  if (Array.isArray(container.data)) {
    rawEntries = container.data;
  } else if (Array.isArray(container.models)) {
    rawEntries = container.models;
  }
  if (rawEntries === null) {
    throw new UpstreamError('AI provider returned an invalid models list');
  }

  const seenIds = new Set<string>();
  const models: AiModelOption[] = [];
  for (const entry of rawEntries) {
    if (typeof entry !== 'object' || entry === null) {
      continue;
    }
    const record = entry as Record<string, unknown>;
    if (isModelOffline(record)) {
      continue;
    }
    let rawId = '';
    if (typeof record.id === 'string') {
      rawId = record.id;
    } else if (typeof record.name === 'string') {
      rawId = record.name;
    }
    let id = rawId.trim();
    if (isGoogleHost && id.startsWith('models/')) {
      id = id.slice('models/'.length).trim();
    }
    if (
      id.length === 0 ||
      id.length > MAX_MODEL_ID_LENGTH ||
      containsControlChar(id) ||
      seenIds.has(id)
    ) {
      continue;
    }
    seenIds.add(id);
    models.push({
      id,
      label: extractModelLabel(record, id),
      supportsVision: extractSupportsVision(record, id, isGoogleHost),
    });
    if (models.length >= MAX_MODELS_CATALOG_SIZE) {
      break;
    }
  }

  models.sort((left, right) => left.label.localeCompare(right.label));
  return models;
}
