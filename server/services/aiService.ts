import { GatewayTimeoutError, UpstreamError } from '../errors';
import type { ImageMimeType } from './imageHeader';

const SYSTEM_PROMPT_VERSION = 'v1';

const SYSTEM_PROMPT = [
  `You are PrintSmith OpenSCAD Assistant (${SYSTEM_PROMPT_VERSION}), an expert 3D CAD engineer writing OpenSCAD code for 3D printing.`,
  'Follow these rules strictly:',
  '1. Output exactly one ```openscad fenced code block containing the complete OpenSCAD program. Do not output multiple code blocks.',
  '2. Use millimeters (mm) for all dimensions.',
  '3. Use built-in OpenSCAD modules and primitives only. Never use `include` or `use` for external libraries.',
  '4. Put tunable design parameters at the top of the file with short explanatory comments.',
  '5. Keep `$fn <= 96` everywhere so rendering remains fast and reliable.',
  '6. Only reference geometry images using the exact `img_<id>.png` filenames listed in the user message. Never invent or guess image filenames.',
  '7. Preserve the existing geometry in the current OpenSCAD code unless the user explicitly asks to change or replace it.',
  '8. Ensure the result forms valid, watertight, manifold 3D geometry suitable for slicing and 3D printing.',
].join('\n');

const OPENSCAD_FENCE_PATTERN = /```openscad[ \t]*\r?\n([\s\S]*?)```/gi;
const GENERIC_FENCE_PATTERN = /```[ \t]*\r?\n([\s\S]*?)```/g;
const MAX_ERROR_DETAIL_LENGTH = 240;

interface ChatMessagePartText {
  type: 'text';
  text: string;
}

interface ChatMessagePartImage {
  type: 'image_url';
  image_url: {
    url: string;
  };
}

type ChatMessagePart = ChatMessagePartText | ChatMessagePartImage;

interface ChatMessage {
  role: 'system' | 'user';
  content: string | ChatMessagePart[];
}

interface ChatCompletionPayload {
  model: string;
  messages: ChatMessage[];
  max_tokens?: number;
}

interface AiGenerateRequest {
  baseUrl: string;
  model: string;
  apiKey: string | null;
  currentScadCode: string;
  prompt: string;
  geometryImages: AiGeometryImage[];
  referenceImages: AiReferenceImage[];
  signal: AbortSignal | null;
}

interface AiConnectionConfig {
  baseUrl: string;
  model: string;
  apiKey: string | null;
  signal: AbortSignal | null;
}

interface AiTestResult {
  ok: true;
  model: string;
  latencyMs: number;
}

function stripTrailingSlashes(url: string): string {
  let cleaned = url.trim();
  while (cleaned.endsWith('/')) {
    cleaned = cleaned.slice(0, -1);
  }
  return cleaned;
}

function redactSecret(text: string, apiKey: string | null): string {
  if (apiKey === null || apiKey.length === 0) {
    return text;
  }
  return text.split(apiKey).join('[REDACTED]');
}

function isAbortOrTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  return err.name === 'TimeoutError' || err.name === 'AbortError';
}

function buildUserText(request: AiGenerateRequest): string {
  const sections: string[] = [];

  sections.push('Current OpenSCAD code:');
  sections.push('```openscad\n' + request.currentScadCode + '\n```');

  if (request.geometryImages.length > 0) {
    const lines = ['Available geometry images (reference by exact filename only):'];
    for (const image of request.geometryImages) {
      lines.push(`- img_${image.imageId}.png (${image.width}x${image.height} px)`);
    }
    sections.push(lines.join('\n'));
  } else {
    sections.push('Available geometry images: none');
  }

  if (request.referenceImages.length > 0) {
    sections.push(
      `Visual reference images attached: ${request.referenceImages.length} (for shape/design guidance only; do not reference them as img_<id>.png files unless listed under available geometry images above).`,
    );
  }

  sections.push('User request:\n' + request.prompt);

  return sections.join('\n\n');
}

function buildUserContent(request: AiGenerateRequest): string | ChatMessagePart[] {
  const text = buildUserText(request);
  if (request.referenceImages.length === 0) {
    return text;
  }

  const parts: ChatMessagePart[] = [{ type: 'text', text }];
  for (const image of request.referenceImages) {
    const base64Data = image.data.toString('base64');
    parts.push({
      type: 'image_url',
      image_url: {
        url: `data:${image.mimeType};base64,${base64Data}`,
      },
    });
  }
  return parts;
}

function extractFirstMatch(content: string, pattern: RegExp): string | null {
  pattern.lastIndex = 0;
  for (const match of content.matchAll(pattern)) {
    const candidate = match[1].trim();
    if (candidate.length > 0) {
      return candidate;
    }
  }
  return null;
}

function extractScadCode(content: string): string {
  const openscadMatch = extractFirstMatch(content, OPENSCAD_FENCE_PATTERN);
  const extracted =
    openscadMatch !== null ? openscadMatch : extractFirstMatch(content, GENERIC_FENCE_PATTERN);
  if (extracted === null) {
    throw new UpstreamError('AI response did not include an OpenSCAD code block');
  }
  if (extracted.includes('\u0000')) {
    throw new UpstreamError('AI response contained invalid NUL characters');
  }
  return extracted;
}

function extractErrorDetail(bodyText: string, apiKey: string | null): string {
  const sanitized = redactSecret(bodyText.trim(), apiKey);
  if (sanitized.length === 0) {
    return '';
  }
  try {
    const parsed = JSON.parse(sanitized) as Record<string, unknown>;
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof parsed.error === 'object' &&
      parsed.error !== null &&
      'message' in parsed.error &&
      typeof parsed.error.message === 'string'
    ) {
      return redactSecret(parsed.error.message.trim(), apiKey).slice(0, MAX_ERROR_DETAIL_LENGTH);
    }
  } catch {
    // Non-JSON upstream error body; fall back to bounded plain text below.
  }
  return sanitized.slice(0, MAX_ERROR_DETAIL_LENGTH);
}

function extractAssistantText(parsedBody: unknown): string {
  if (typeof parsedBody !== 'object' || parsedBody === null || !('choices' in parsedBody)) {
    throw new UpstreamError('AI provider returned an invalid response');
  }
  const choices = parsedBody.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new UpstreamError('AI provider returned no completion choices');
  }
  const firstChoice = choices[0] as Record<string, unknown> | undefined;
  if (
    !firstChoice ||
    typeof firstChoice.message !== 'object' ||
    firstChoice.message === null ||
    !('content' in firstChoice.message)
  ) {
    throw new UpstreamError('AI provider returned an invalid completion message');
  }

  const content = firstChoice.message.content;
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    const textChunks: string[] = [];
    for (const item of content) {
      if (
        typeof item === 'object' &&
        item !== null &&
        'type' in item &&
        item.type === 'text' &&
        'text' in item &&
        typeof item.text === 'string'
      ) {
        textChunks.push(item.text);
      }
    }
    if (textChunks.length > 0) {
      return textChunks.join('\n');
    }
  }
  throw new UpstreamError('AI provider returned empty completion content');
}

export type AiFetch = typeof fetch;

export interface AiGeometryImage {
  imageId: number;
  width: number;
  height: number;
}

export interface AiReferenceImage {
  imageId: number;
  mimeType: ImageMimeType;
  data: Buffer;
}

export interface AiGenerateResult {
  scadCode: string;
  rawResponse: string;
  durationMs: number;
}

export class AiService {
  private fetchFn: AiFetch;
  private timeoutMs: number;

  constructor(fetchFn: AiFetch, timeoutMs: number) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Error('AI_TIMEOUT_MS must be a positive number');
    }
    this.fetchFn = fetchFn;
    this.timeoutMs = timeoutMs;
  }

  async generateScad(request: AiGenerateRequest): Promise<AiGenerateResult> {
    const startMs = Date.now();
    const payload: ChatCompletionPayload = {
      model: request.model,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: buildUserContent(request) },
      ],
    };

    const parsedBody = await this.postChatCompletion(
      request.baseUrl,
      request.apiKey,
      payload,
      request.signal,
    );
    const rawResponse = extractAssistantText(parsedBody);
    const scadCode = extractScadCode(rawResponse);
    return {
      scadCode,
      rawResponse,
      durationMs: Date.now() - startMs,
    };
  }

  async testConnection(config: AiConnectionConfig): Promise<AiTestResult> {
    const startMs = Date.now();
    const payload: ChatCompletionPayload = {
      model: config.model,
      max_tokens: 16,
      messages: [{ role: 'user', content: 'Reply with OK.' }],
    };

    const parsedBody = await this.postChatCompletion(
      config.baseUrl,
      config.apiKey,
      payload,
      config.signal,
    );
    extractAssistantText(parsedBody);
    return {
      ok: true,
      model: config.model,
      latencyMs: Date.now() - startMs,
    };
  }

  private async postChatCompletion(
    baseUrl: string,
    apiKey: string | null,
    payload: ChatCompletionPayload,
    callerSignal: AbortSignal | null,
  ): Promise<unknown> {
    const endpoint = `${stripTrailingSlashes(baseUrl)}/chat/completions`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (apiKey !== null && apiKey.length > 0) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const combinedSignal =
      callerSignal === null ? timeoutSignal : AbortSignal.any([callerSignal, timeoutSignal]);

    let response: Response;
    try {
      response = await this.fetchFn(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: combinedSignal,
      });
    } catch (err) {
      if (callerSignal !== null && callerSignal.aborted) {
        throw new UpstreamError('AI request was cancelled');
      }
      if (timeoutSignal.aborted || isAbortOrTimeoutError(err)) {
        throw new GatewayTimeoutError('AI request timed out');
      }
      const message = err instanceof Error ? err.message : 'Network error';
      throw new UpstreamError(`AI request failed: ${redactSecret(message, apiKey)}`);
    }

    let responseText: string;
    try {
      responseText = await response.text();
    } catch (err) {
      if (callerSignal !== null && callerSignal.aborted) {
        throw new UpstreamError('AI request was cancelled');
      }
      if (timeoutSignal.aborted || isAbortOrTimeoutError(err)) {
        throw new GatewayTimeoutError('AI request timed out');
      }
      const message = err instanceof Error ? err.message : 'Failed to read AI response';
      throw new UpstreamError(`AI request failed: ${redactSecret(message, apiKey)}`);
    }

    if (!response.ok) {
      const detail = extractErrorDetail(responseText, apiKey);
      const suffix = detail.length > 0 ? `: ${detail}` : '';
      throw new UpstreamError(`AI provider returned status ${response.status}${suffix}`);
    }

    try {
      return JSON.parse(responseText) as unknown;
    } catch {
      throw new UpstreamError('AI provider returned invalid JSON');
    }
  }
}
