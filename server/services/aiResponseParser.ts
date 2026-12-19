import { UpstreamError } from '../errors';
import { redactSecret } from './aiSecretRedaction';

const MAX_ERROR_DETAIL_LENGTH = 1000;

interface FencedBlock {
  tag: string;
  content: string;
}

// A fenced block opens on its own line (``` plus optional info tag) and closes
// on its own bare ``` line. Parsing line-by-line in one pass guarantees a
// closing fence can never pair with the next opening fence.
function openingFenceTag(line: string): string | null {
  if (!/^[ \t]*```/.test(line)) {
    return null;
  }
  return line.slice(line.indexOf('```') + 3).trim();
}

function isClosingFence(line: string): boolean {
  return /^[ \t]*```[ \t]*$/.test(line);
}

function parseFencedBlocks(text: string): FencedBlock[] {
  const blocks: FencedBlock[] = [];
  let tag: string | null = null;
  let contentLines: string[] = [];

  for (const rawLine of text.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (tag === null) {
      const openingTag = openingFenceTag(line);
      if (openingTag !== null) {
        tag = openingTag;
        contentLines = [];
      }
      continue;
    }
    if (isClosingFence(line)) {
      blocks.push({ tag, content: contentLines.join('\n') });
      tag = null;
      contentLines = [];
      continue;
    }
    contentLines.push(line);
  }
  // An unclosed block at end-of-text is never complete and is discarded.
  return blocks;
}

function selectScadBlock(blocks: FencedBlock[]): string | null {
  for (const block of blocks) {
    const normalizedTag = block.tag.toLowerCase();
    if ((normalizedTag === 'openscad' || normalizedTag === 'scad') && block.content.trim().length > 0) {
      return block.content.trim();
    }
  }
  for (const block of blocks) {
    if (block.tag === '' && block.content.trim().length > 0) {
      return block.content.trim();
    }
  }
  // Last resort for replies holding exactly one fenced block; replies whose
  // blocks are ALL tagged as prose (plaintext/text/markdown/...) are rejected.
  if (blocks.length === 1 && blocks[0].content.trim().length > 0) {
    return blocks[0].content.trim();
  }
  return null;
}

function errorMessageFromRecord(record: Record<string, unknown>): string | null {
  if (typeof record.error === 'string') {
    return record.error;
  }
  if (
    typeof record.error === 'object' &&
    record.error !== null &&
    'message' in record.error &&
    typeof record.error.message === 'string'
  ) {
    return record.error.message;
  }
  if (typeof record.detail === 'string') {
    return record.detail;
  }
  return null;
}

function extractParsedErrorMessage(parsed: unknown): string | null {
  const candidates: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
  for (const candidate of candidates) {
    if (typeof candidate !== 'object' || candidate === null) {
      continue;
    }
    const message = errorMessageFromRecord(candidate as Record<string, unknown>);
    if (message !== null) {
      return message;
    }
  }
  return null;
}

function isJsonContentType(contentType: string | null): boolean {
  if (contentType === null) {
    return false;
  }
  return /(?:application\/json|\+json)(?:\s*;|$)/i.test(contentType);
}

function parseTokenCount(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    return null;
  }
  return value;
}

export function isControlCharCode(code: number): boolean {
  return code <= 0x1f || code === 0x7f || (code >= 0x80 && code <= 0x9f);
}

export function stripControlChars(value: string): string {
  const chars: string[] = [];
  for (const char of value) {
    if (!isControlCharCode(char.charCodeAt(0))) {
      chars.push(char);
    }
  }
  return chars.join('');
}

export async function readBoundedResponseBuffer(
  response: Response,
  maxBytes: number,
): Promise<Buffer> {
  const body = response.body;
  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const trimmedLength = contentLengthHeader.trim();
    if (/^\d+$/.test(trimmedLength)) {
      const declaredBytes = Number(trimmedLength);
      if (
        Number.isFinite(declaredBytes) &&
        Number.isInteger(declaredBytes) &&
        declaredBytes > maxBytes
      ) {
        if (body !== null) {
          try {
            await body.cancel();
          } catch {
            // Ignore stream cancellation errors so the size limit error surfaces cleanly.
          }
        }
        throw new UpstreamError('AI response exceeded maximum allowed size');
      }
    }
  }

  if (body === null) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength > maxBytes) {
      throw new UpstreamError('AI response exceeded maximum allowed size');
    }
    return buffer;
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      totalBytes += chunk.value.byteLength;
      if (totalBytes > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // Ignore stream cancellation errors so the size limit error surfaces cleanly.
        }
        throw new UpstreamError('AI response exceeded maximum allowed size');
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes);
}

export async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const buffer = await readBoundedResponseBuffer(response, maxBytes);
  return buffer.toString('utf8');
}

export function isAbortOrTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  return err.name === 'TimeoutError' || err.name === 'AbortError';
}

export function isUnsupportedFieldError(err: unknown, fieldName: string): boolean {
  if (!(err instanceof UpstreamError)) {
    return false;
  }
  const hasValidationStatus =
    err.message.includes('status 400') || err.message.includes('status 422');
  if (!hasValidationStatus) {
    return false;
  }
  return err.message.toLowerCase().includes(fieldName.toLowerCase());
}

export function extractFinishReason(parsedBody: unknown): string | null {
  if (typeof parsedBody !== 'object' || parsedBody === null || !('choices' in parsedBody)) {
    return null;
  }
  const choices = parsedBody.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    return null;
  }
  const firstChoice = choices[0] as Record<string, unknown> | undefined;
  if (firstChoice !== undefined && typeof firstChoice.finish_reason === 'string') {
    return firstChoice.finish_reason;
  }
  return null;
}

export function extractScadCode(content: string): string {
  const extracted = selectScadBlock(parseFencedBlocks(content));
  if (extracted === null) {
    throw new UpstreamError('AI response did not include an OpenSCAD code block');
  }
  if (extracted.includes('\u0000')) {
    throw new UpstreamError('AI response contained invalid NUL characters');
  }
  return extracted;
}

export function extractErrorDetail(
  bodyText: string,
  apiKey: string | null,
  contentType: string | null,
): string {
  const trimmed = bodyText.trim();
  if (trimmed.length === 0) {
    return '';
  }
  const isProduction = process.env.NODE_ENV === 'production';
  if (isProduction && !isJsonContentType(contentType)) {
    return '';
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    if (isProduction) {
      return '';
    }
    // Non-JSON upstream error body in dev/test; fall back to bounded plain text.
    return redactSecret(stripControlChars(trimmed), apiKey).slice(0, MAX_ERROR_DETAIL_LENGTH);
  }
  const message = extractParsedErrorMessage(parsed);
  if (message === null) {
    if (isProduction) {
      return '';
    }
    return redactSecret(stripControlChars(trimmed), apiKey).slice(0, MAX_ERROR_DETAIL_LENGTH);
  }
  const cleaned = stripControlChars(message).trim();
  return redactSecret(cleaned, apiKey).slice(0, MAX_ERROR_DETAIL_LENGTH);
}

export function extractFirstChoiceMessage(parsedBody: unknown): Record<string, unknown> {
  if (typeof parsedBody !== 'object' || parsedBody === null || !('choices' in parsedBody)) {
    throw new UpstreamError('AI provider returned an invalid response');
  }
  const choices = parsedBody.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new UpstreamError('AI provider returned no completion choices');
  }
  const firstChoice = choices[0] as Record<string, unknown> | undefined;
  if (!firstChoice || typeof firstChoice.message !== 'object' || firstChoice.message === null) {
    throw new UpstreamError('AI provider returned an invalid completion message');
  }
  return firstChoice.message as Record<string, unknown>;
}

export function extractAssistantText(parsedBody: unknown): string {
  const message = extractFirstChoiceMessage(parsedBody);
  if (!('content' in message)) {
    throw new UpstreamError('AI provider returned an invalid completion message');
  }

  const content = message.content;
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

export function extractTokenUsage(parsedBody: unknown): {
  promptTokens: number | null;
  completionTokens: number | null;
} {
  if (typeof parsedBody !== 'object' || parsedBody === null || !('usage' in parsedBody)) {
    return { promptTokens: null, completionTokens: null };
  }
  const usage = parsedBody.usage;
  if (typeof usage !== 'object' || usage === null) {
    return { promptTokens: null, completionTokens: null };
  }
  const usageRecord = usage as Record<string, unknown>;
  return {
    promptTokens: parseTokenCount(usageRecord.prompt_tokens),
    completionTokens: parseTokenCount(usageRecord.completion_tokens),
  };
}
