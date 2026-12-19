import { GatewayTimeoutError, UpstreamError } from '../errors';
import {
  extractErrorDetail,
  extractTokenUsage,
  isAbortOrTimeoutError,
  stripControlChars,
} from './aiResponseParser';
import { redactSecret } from './aiSecretRedaction';

const HARD_CEILING_CAP_MS = 600000;
const HARD_CEILING_CAP_THRESHOLD_MS = 60000;
const HARD_CEILING_MULTIPLIER = 3;
const MAX_STREAM_ERROR_DETAIL_LENGTH = 1000;

interface SseAccumulatorState {
  contentParts: string[];
  contentBytes: number;
  maxContentBytes: number;
  hasContentField: boolean;
  finishReason: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  sawDone: boolean;
}

function computeStreamHardCeilingMs(stallTimeoutMs: number): number {
  const scaled = stallTimeoutMs * HARD_CEILING_MULTIPLIER;
  if (stallTimeoutMs >= HARD_CEILING_CAP_THRESHOLD_MS) {
    return Math.min(scaled, HARD_CEILING_CAP_MS);
  }
  return scaled;
}

function createTimeoutError(): Error {
  const err = new Error('The operation timed out');
  err.name = 'TimeoutError';
  return err;
}

function createSignalAbortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) {
    return reason;
  }
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  return err;
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
    timer.unref();
  }
}

async function cancelQuietly(
  stream: ReadableStream<Uint8Array> | ReadableStreamDefaultReader<Uint8Array>,
): Promise<void> {
  try {
    await stream.cancel();
  } catch {
    // Ignore cancellation errors while surfacing the primary result or error.
  }
}

function releaseLockQuietly(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  try {
    reader.releaseLock();
  } catch {
    // Ignore release errors after cancellation.
  }
}

function throwStreamError(detail: string): never {
  const suffix = detail.length > 0 ? `: ${detail}` : '';
  throw new UpstreamError(`AI provider stream error${suffix}`);
}

function extractStreamErrorDetail(record: Record<string, unknown>, apiKey: string | null): string {
  const fromStandardError = extractErrorDetail(
    JSON.stringify(record),
    apiKey,
    'application/json',
  );
  if (fromStandardError.length > 0) {
    return fromStandardError;
  }
  if (typeof record.message === 'string') {
    const cleaned = stripControlChars(record.message).trim();
    if (cleaned.length > 0) {
      return redactSecret(cleaned, apiKey).slice(0, MAX_STREAM_ERROR_DETAIL_LENGTH);
    }
  }
  return '';
}

function appendDeltaContent(content: unknown, state: SseAccumulatorState): void {
  if (typeof content === 'string') {
    state.hasContentField = true;
    if (content.length > 0) {
      state.contentBytes += Buffer.byteLength(content, 'utf8');
      if (state.contentBytes > state.maxContentBytes) {
        throw new UpstreamError('AI response exceeded maximum allowed size');
      }
      state.contentParts.push(content);
    }
    return;
  }
  if (!Array.isArray(content)) {
    return;
  }
  for (const item of content) {
    if (
      typeof item === 'object' &&
      item !== null &&
      'type' in item &&
      item.type === 'text' &&
      'text' in item &&
      typeof item.text === 'string'
    ) {
      state.hasContentField = true;
      if (item.text.length > 0) {
        state.contentBytes += Buffer.byteLength(item.text, 'utf8');
        if (state.contentBytes > state.maxContentBytes) {
          throw new UpstreamError('AI response exceeded maximum allowed size');
        }
        state.contentParts.push(item.text);
      }
    }
  }
}

function applySsePayload(
  parsed: unknown,
  eventType: string,
  apiKey: string | null,
  state: SseAccumulatorState,
): void {
  if (typeof parsed !== 'object' || parsed === null) {
    throw new UpstreamError('AI provider returned an invalid SSE chunk');
  }
  const record = parsed as Record<string, unknown>;
  const hasErrorField = 'error' in record && record.error !== null && record.error !== undefined;
  if (hasErrorField || eventType === 'error') {
    throwStreamError(extractStreamErrorDetail(record, apiKey));
  }

  const usage = extractTokenUsage(record);
  if (usage.promptTokens !== null) {
    state.promptTokens = usage.promptTokens;
  }
  if (usage.completionTokens !== null) {
    state.completionTokens = usage.completionTokens;
  }

  if (!Array.isArray(record.choices) || record.choices.length === 0) {
    return;
  }
  const firstChoice = record.choices[0];
  if (typeof firstChoice !== 'object' || firstChoice === null) {
    return;
  }
  const choiceRecord = firstChoice as Record<string, unknown>;
  if (typeof choiceRecord.finish_reason === 'string' && choiceRecord.finish_reason.length > 0) {
    state.finishReason = choiceRecord.finish_reason;
  }
  if (typeof choiceRecord.delta === 'object' && choiceRecord.delta !== null) {
    appendDeltaContent((choiceRecord.delta as Record<string, unknown>).content, state);
  } else if (typeof choiceRecord.message === 'object' && choiceRecord.message !== null) {
    appendDeltaContent((choiceRecord.message as Record<string, unknown>).content, state);
  }
}

function handleMalformedSseData(
  rawText: string,
  eventType: string,
  apiKey: string | null,
): never {
  if (eventType === 'error') {
    const rawDetail = redactSecret(stripControlChars(rawText), apiKey).slice(
      0,
      MAX_STREAM_ERROR_DETAIL_LENGTH,
    );
    throwStreamError(rawDetail);
  }
  throw new UpstreamError('AI provider returned invalid JSON');
}

function parseSseEventData(
  dataLines: string[],
  eventType: string,
  apiKey: string | null,
  state: SseAccumulatorState,
): void {
  const joined = dataLines.join('\n').trim();
  if (joined.length === 0) {
    return;
  }
  if (joined === '[DONE]') {
    state.sawDone = true;
    return;
  }

  try {
    applySsePayload(JSON.parse(joined) as unknown, eventType, apiKey, state);
    return;
  } catch (err) {
    if (err instanceof UpstreamError) {
      throw err;
    }
  }

  if (dataLines.length === 1) {
    handleMalformedSseData(joined, eventType, apiKey);
  }
  for (const line of dataLines) {
    const trimmedLine = line.trim();
    if (trimmedLine.length === 0) {
      continue;
    }
    if (trimmedLine === '[DONE]') {
      state.sawDone = true;
      continue;
    }
    let lineParsed: unknown;
    try {
      lineParsed = JSON.parse(trimmedLine) as unknown;
    } catch {
      handleMalformedSseData(joined, eventType, apiKey);
    }
    applySsePayload(lineParsed, eventType, apiKey, state);
  }
}

function readChunkWithSignal(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal.aborted) {
    return Promise.reject(createSignalAbortError(signal));
  }
  return new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
    const onAbort = (): void => {
      void cancelQuietly(reader);
      reject(createSignalAbortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    reader.read().then(
      (result) => {
        signal.removeEventListener('abort', onAbort);
        resolve(result);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

async function assertDeclaredLengthWithinLimit(
  response: Response,
  maxBytes: number,
): Promise<void> {
  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader === null) {
    return;
  }
  const trimmedLength = contentLengthHeader.trim();
  if (!/^\d+$/.test(trimmedLength)) {
    return;
  }
  const declaredBytes = Number(trimmedLength);
  if (
    Number.isFinite(declaredBytes) &&
    Number.isInteger(declaredBytes) &&
    declaredBytes > maxBytes
  ) {
    if (response.body !== null) {
      await cancelQuietly(response.body);
    }
    throw new UpstreamError('AI response exceeded maximum allowed size');
  }
}

function classifyStreamError(
  err: unknown,
  deadline: StallDeadline,
  apiKey: string | null,
  fallbackMessage: string,
): Error {
  if (err instanceof UpstreamError || err instanceof GatewayTimeoutError) {
    return err;
  }
  if (deadline.callerAborted) {
    return new UpstreamError('AI request was cancelled');
  }
  if (deadline.timedOut || isAbortOrTimeoutError(err)) {
    return new GatewayTimeoutError('AI request timed out');
  }
  const message = err instanceof Error ? err.message : fallbackMessage;
  return new UpstreamError(`AI request failed: ${redactSecret(message, apiKey)}`);
}

function assertDeadlineNotTriggered(deadline: StallDeadline): void {
  if (deadline.callerAborted) {
    throw new UpstreamError('AI request was cancelled');
  }
  if (deadline.timedOut) {
    throw new GatewayTimeoutError('AI request timed out');
  }
}

export interface ParsedCompletionResult {
  assistantText: string | null;
  finishReason: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
}

export class StallDeadline {
  private controller: AbortController;
  private stallTimeoutMs: number;
  private stallTimer: ReturnType<typeof setTimeout> | null;
  private ceilingTimer: ReturnType<typeof setTimeout> | null;
  private callerSignal: AbortSignal | null;
  private combinedSignal: AbortSignal;
  private timedOutFlag: boolean;
  private disposed: boolean;

  constructor(stallTimeoutMs: number, callerSignal: AbortSignal | null) {
    this.controller = new AbortController();
    this.stallTimeoutMs = stallTimeoutMs;
    this.stallTimer = null;
    this.ceilingTimer = null;
    this.callerSignal = callerSignal;
    this.timedOutFlag = false;
    this.disposed = false;
    this.combinedSignal =
      callerSignal === null
        ? this.controller.signal
        : AbortSignal.any([callerSignal, this.controller.signal]);

    const ceilingMs = computeStreamHardCeilingMs(stallTimeoutMs);
    this.ceilingTimer = setTimeout(() => {
      this.triggerTimeout();
    }, ceilingMs);
    unrefTimer(this.ceilingTimer);
    this.touch();
  }

  get signal(): AbortSignal {
    return this.combinedSignal;
  }

  get timedOut(): boolean {
    return this.timedOutFlag;
  }

  get callerAborted(): boolean {
    return this.callerSignal !== null && this.callerSignal.aborted;
  }

  touch(): void {
    if (this.disposed) {
      return;
    }
    if (this.stallTimer !== null) {
      clearTimeout(this.stallTimer);
    }
    this.stallTimer = setTimeout(() => {
      this.triggerTimeout();
    }, this.stallTimeoutMs);
    unrefTimer(this.stallTimer);
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    if (this.stallTimer !== null) {
      clearTimeout(this.stallTimer);
      this.stallTimer = null;
    }
    if (this.ceilingTimer !== null) {
      clearTimeout(this.ceilingTimer);
      this.ceilingTimer = null;
    }
  }

  private triggerTimeout(): void {
    if (this.disposed) {
      return;
    }
    this.timedOutFlag = true;
    this.controller.abort(createTimeoutError());
    this.dispose();
  }
}

export function isEventStreamContentType(contentType: string | null): boolean {
  if (contentType === null) {
    return false;
  }
  return /(?:text\/event-stream)(?:\s*;|$)/i.test(contentType);
}

export async function readBoundedTextWithDeadline(
  response: Response,
  maxBytes: number,
  apiKey: string | null,
  deadline: StallDeadline,
): Promise<string> {
  await assertDeclaredLengthWithinLimit(response, maxBytes);
  const body = response.body;
  if (body === null) {
    try {
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.byteLength > maxBytes) {
        throw new UpstreamError('AI response exceeded maximum allowed size');
      }
      return buffer.toString('utf8');
    } catch (err) {
      throw classifyStreamError(err, deadline, apiKey, 'Failed to read AI response');
    }
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const chunk = await readChunkWithSignal(reader, deadline.signal);
      if (chunk.done) {
        break;
      }
      if (chunk.value.byteLength > 0) {
        deadline.touch();
      }
      totalBytes += chunk.value.byteLength;
      if (totalBytes > maxBytes) {
        await cancelQuietly(reader);
        throw new UpstreamError('AI response exceeded maximum allowed size');
      }
      chunks.push(chunk.value);
    }
  } catch (err) {
    await cancelQuietly(reader);
    throw classifyStreamError(err, deadline, apiKey, 'Failed to read AI response');
  } finally {
    releaseLockQuietly(reader);
  }

  assertDeadlineNotTriggered(deadline);
  return Buffer.concat(chunks, totalBytes).toString('utf8');
}

export async function readSseCompletion(
  response: Response,
  maxStreamBytes: number,
  maxContentBytes: number,
  apiKey: string | null,
  deadline: StallDeadline,
): Promise<ParsedCompletionResult> {
  await assertDeclaredLengthWithinLimit(response, maxStreamBytes);
  const state: SseAccumulatorState = {
    contentParts: [],
    contentBytes: 0,
    maxContentBytes,
    hasContentField: false,
    finishReason: null,
    promptTokens: null,
    completionTokens: null,
    sawDone: false,
  };
  let eventType = '';
  let eventDataLines: string[] = [];

  const handleLine = (rawLine: string): void => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0) {
      parseSseEventData(eventDataLines, eventType, apiKey, state);
      eventType = '';
      eventDataLines = [];
      return;
    }
    if (line.startsWith(':')) {
      return;
    }
    const colonIndex = line.indexOf(':');
    const field = colonIndex === -1 ? line : line.slice(0, colonIndex);
    let value = colonIndex === -1 ? '' : line.slice(colonIndex + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }
    switch (field) {
      case 'data':
        if (value.trim() === '[DONE]') {
          parseSseEventData(eventDataLines, eventType, apiKey, state);
          eventType = '';
          eventDataLines = [];
          state.sawDone = true;
          break;
        }
        eventDataLines.push(value);
        break;
      case 'event':
        eventType = value.trim();
        break;
      default:
        break;
    }
  };

  const body = response.body;
  if (body === null) {
    const text = await readBoundedTextWithDeadline(response, maxStreamBytes, apiKey, deadline);
    for (const line of text.split('\n')) {
      handleLine(line);
      if (state.sawDone) {
        break;
      }
    }
    if (!state.sawDone && eventDataLines.length > 0) {
      parseSseEventData(eventDataLines, eventType, apiKey, state);
    }
  } else {
    const reader = body.getReader();
    const decoder = new TextDecoder('utf-8');
    let lineBuffer = '';
    let totalBytes = 0;

    try {
      while (!state.sawDone) {
        const chunk = await readChunkWithSignal(reader, deadline.signal);
        if (chunk.done) {
          break;
        }
        if (chunk.value.byteLength > 0) {
          deadline.touch();
        }
        totalBytes += chunk.value.byteLength;
        if (totalBytes > maxStreamBytes) {
          await cancelQuietly(reader);
          throw new UpstreamError('AI response exceeded maximum allowed size');
        }
        lineBuffer += decoder.decode(chunk.value, { stream: true });
        let newlineIndex = lineBuffer.indexOf('\n');
        while (newlineIndex !== -1) {
          const line = lineBuffer.slice(0, newlineIndex);
          lineBuffer = lineBuffer.slice(newlineIndex + 1);
          handleLine(line);
          if (state.sawDone) {
            break;
          }
          newlineIndex = lineBuffer.indexOf('\n');
        }
      }

      if (state.sawDone) {
        await cancelQuietly(reader);
      } else {
        lineBuffer += decoder.decode();
        if (lineBuffer.length > 0) {
          handleLine(lineBuffer);
        }
        if (!state.sawDone && eventDataLines.length > 0) {
          parseSseEventData(eventDataLines, eventType, apiKey, state);
        }
      }
    } catch (err) {
      await cancelQuietly(reader);
      throw classifyStreamError(err, deadline, apiKey, 'Failed to read AI response');
    } finally {
      releaseLockQuietly(reader);
    }
    assertDeadlineNotTriggered(deadline);
  }

  return {
    assistantText: state.hasContentField ? state.contentParts.join('') : null,
    finishReason: state.finishReason,
    promptTokens: state.promptTokens,
    completionTokens: state.completionTokens,
  };
}
