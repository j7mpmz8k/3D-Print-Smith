import {
  AiGenerationError,
  GatewayTimeoutError,
  UpstreamError,
} from '../errors';
import { parseModelsList, type AiModelOption } from './aiModelsParser';
import {
  buildSystemPrompt,
  buildUserContent,
  type AiGenerateRequest,
  type ChatCompletionPayload,
  type ChatMessage,
} from './aiPromptBuilder';
import {
  extractAssistantText,
  extractErrorDetail,
  extractFinishReason,
  extractFirstChoiceMessage,
  extractScadCode,
  extractTokenUsage,
  isAbortOrTimeoutError,
  isUnsupportedFieldError,
  readBoundedResponseText,
} from './aiResponseParser';
import { redactSecret } from './aiSecretRedaction';
import {
  isEventStreamContentType,
  readBoundedTextWithDeadline,
  readSseCompletion,
  StallDeadline,
  type ParsedCompletionResult,
} from './aiSseParser';
import {
  assertSafeAiEndpointUrl,
  isLocalAiUrlAllowed,
  resolveAndValidateHost,
  type DnsLookupFn,
} from './urlSafety';

const MAX_AI_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_AI_SSE_STREAM_BYTES = 16 * 1024 * 1024;
const DEFAULT_GENERATE_MAX_TOKENS = 16384;
const DEFAULT_REASONING_EFFORT = 'low';
const PROBE_TIMEOUT_CAP_MS = 15000;
const TRUNCATED_RESPONSE_MESSAGE =
  'AI response was cut off before finishing the OpenSCAD code. Try a simpler prompt or try again.';

interface AiConnectionConfig {
  baseUrl: string;
  model: string;
  apiKey: string | null;
  signal: AbortSignal | null;
}

interface AiListModelsConfig {
  baseUrl: string;
  apiKey: string | null;
  signal: AbortSignal | null;
}

interface AiTestResult {
  ok: true;
  model: string;
  latencyMs: number;
}

type AiFetch = typeof fetch;

function stripTrailingSlashes(url: string): string {
  let cleaned = url.trim();
  while (cleaned.endsWith('/')) {
    cleaned = cleaned.slice(0, -1);
  }
  return cleaned;
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
    timer.unref();
  }
}

export type {
  AiCadAsset,
  AiGeometryImage,
  AiLaserColor,
  AiLaserHighlight,
  AiReferenceImage,
  AiViewportSnapshot,
} from './aiPromptBuilder';

export interface AiGenerateResult {
  scadCode: string;
  rawResponse: string;
  durationMs: number;
  promptTokens: number | null;
  completionTokens: number | null;
}

export class AiService {
  private fetchFn: AiFetch;
  private timeoutMs: number;
  private dnsLookup: DnsLookupFn | null;

  constructor(fetchFn: AiFetch, timeoutMs: number, dnsLookup: DnsLookupFn | null) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Error('AI_TIMEOUT_MS must be a positive number');
    }
    this.fetchFn = fetchFn;
    this.timeoutMs = timeoutMs;
    this.dnsLookup = dnsLookup;
  }

  async generateScad(request: AiGenerateRequest): Promise<AiGenerateResult> {
    const startMs = Date.now();
    const messages: ChatMessage[] = [
      { role: 'system', content: buildSystemPrompt() },
      { role: 'user', content: buildUserContent(request) },
    ];

    let includeReasoningEffort = true;
    let includeStreamOptions = true;
    let completion: ParsedCompletionResult;

    while (true) {
      const payload: ChatCompletionPayload = {
        model: request.model,
        max_tokens: DEFAULT_GENERATE_MAX_TOKENS,
        stream: true,
        messages,
      };
      if (includeReasoningEffort) {
        payload.reasoning_effort = DEFAULT_REASONING_EFFORT;
      }
      if (includeStreamOptions) {
        payload.stream_options = { include_usage: true };
      }

      try {
        completion = await this.postChatCompletionStreamOrJson(
          request.baseUrl,
          request.apiKey,
          payload,
          request.signal,
          startMs,
        );
        break;
      } catch (err) {
        const callerAborted = request.signal !== null && request.signal.aborted;
        if (callerAborted) {
          throw err;
        }
        const rejectReasoning =
          includeReasoningEffort && isUnsupportedFieldError(err, 'reasoning_effort');
        const rejectStreamOptions =
          includeStreamOptions &&
          (isUnsupportedFieldError(err, 'stream_options') ||
            isUnsupportedFieldError(err, 'include_usage'));
        if (!rejectReasoning && !rejectStreamOptions) {
          throw err;
        }
        if (rejectReasoning) {
          includeReasoningEffort = false;
        }
        if (rejectStreamOptions) {
          includeStreamOptions = false;
        }
      }
    }

    if (completion.assistantText === null) {
      const emptyMessage =
        completion.finishReason === 'length'
          ? TRUNCATED_RESPONSE_MESSAGE
          : 'AI provider returned empty completion content';
      throw new AiGenerationError(emptyMessage, {
        rawResponse: null,
        durationMs: Date.now() - startMs,
        promptTokens: completion.promptTokens,
        completionTokens: completion.completionTokens,
      });
    }

    // Redact before extracting the fenced block so an API key echoed inside
    // ```openscad never persists in versions.scad_code or ai_requests.raw_response.
    const rawResponse = redactSecret(completion.assistantText, request.apiKey);
    let scadCode: string;
    try {
      scadCode = extractScadCode(rawResponse);
    } catch (err) {
      if (err instanceof UpstreamError) {
        const message =
          completion.finishReason === 'length' ? TRUNCATED_RESPONSE_MESSAGE : err.message;
        throw new AiGenerationError(message, {
          rawResponse,
          durationMs: Date.now() - startMs,
          promptTokens: completion.promptTokens,
          completionTokens: completion.completionTokens,
        });
      }
      throw err;
    }

    return {
      scadCode,
      rawResponse,
      durationMs: Date.now() - startMs,
      promptTokens: completion.promptTokens,
      completionTokens: completion.completionTokens,
    };
  }

  async testConnection(config: AiConnectionConfig): Promise<AiTestResult> {
    const startMs = Date.now();
    const payload: ChatCompletionPayload = {
      model: config.model,
      max_tokens: 16,
      messages: [{ role: 'user', content: 'Reply with OK.' }],
    };
    const probeTimeoutMs = Math.min(this.timeoutMs, PROBE_TIMEOUT_CAP_MS);
    const parsedBody = await this.postChatCompletionJson(
      config.baseUrl,
      config.apiKey,
      payload,
      config.signal,
      probeTimeoutMs,
    );
    // Reasoning models can return content: null under max_tokens: 16; any well
    // formed choices[0].message object from a 200 response proves the
    // connection and credentials work.
    extractFirstChoiceMessage(parsedBody);
    return {
      ok: true,
      model: config.model,
      latencyMs: Date.now() - startMs,
    };
  }

  async listModels(config: AiListModelsConfig): Promise<AiModelOption[]> {
    const endpoint = `${stripTrailingSlashes(config.baseUrl)}/models`;
    const parsedUrl = await this.validateEndpointUrl(endpoint);
    const probeTimeoutMs = Math.min(this.timeoutMs, PROBE_TIMEOUT_CAP_MS);
    const parsedBody = await this.requestJson(
      endpoint,
      'GET',
      config.apiKey,
      null,
      config.signal,
      probeTimeoutMs,
    );
    const isGoogleHost = parsedUrl.hostname.toLowerCase() === 'generativelanguage.googleapis.com';
    return parseModelsList(parsedBody, isGoogleHost);
  }

  private async validateEndpointUrl(endpoint: string): Promise<URL> {
    const parsedUrl = assertSafeAiEndpointUrl(endpoint);
    if (this.dnsLookup !== null) {
      await resolveAndValidateHost(parsedUrl.hostname, this.dnsLookup, isLocalAiUrlAllowed());
    }
    return parsedUrl;
  }

  private async postChatCompletionJson(
    baseUrl: string,
    apiKey: string | null,
    payload: ChatCompletionPayload,
    callerSignal: AbortSignal | null,
    timeoutMs: number,
  ): Promise<unknown> {
    const endpoint = `${stripTrailingSlashes(baseUrl)}/chat/completions`;
    await this.validateEndpointUrl(endpoint);
    return this.requestJson(endpoint, 'POST', apiKey, JSON.stringify(payload), callerSignal, timeoutMs);
  }

  private async postChatCompletionStreamOrJson(
    baseUrl: string,
    apiKey: string | null,
    payload: ChatCompletionPayload,
    callerSignal: AbortSignal | null,
    startMs: number,
  ): Promise<ParsedCompletionResult> {
    const endpoint = `${stripTrailingSlashes(baseUrl)}/chat/completions`;
    await this.validateEndpointUrl(endpoint);

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream, application/json',
    };
    if (apiKey !== null && apiKey.length > 0) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    const deadline = new StallDeadline(this.timeoutMs, callerSignal);
    try {
      let response: Response;
      try {
        response = await this.fetchFn(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          signal: deadline.signal,
          redirect: 'error',
        });
      } catch (err) {
        if (deadline.callerAborted) {
          throw new UpstreamError('AI request was cancelled');
        }
        if (deadline.timedOut || isAbortOrTimeoutError(err)) {
          throw new GatewayTimeoutError('AI request timed out');
        }
        const message = err instanceof Error ? err.message : 'Network error';
        throw new UpstreamError(`AI request failed: ${redactSecret(message, apiKey)}`);
      }

      deadline.touch();

      if (!response.ok) {
        const errorText = await readBoundedTextWithDeadline(
          response,
          MAX_AI_RESPONSE_BYTES,
          apiKey,
          deadline,
        );
        const detail = extractErrorDetail(
          errorText,
          apiKey,
          response.headers.get('content-type'),
        );
        const suffix = detail.length > 0 ? `: ${detail}` : '';
        throw new UpstreamError(`AI provider returned status ${response.status}${suffix}`);
      }

      if (isEventStreamContentType(response.headers.get('content-type'))) {
        return await readSseCompletion(
          response,
          MAX_AI_SSE_STREAM_BYTES,
          MAX_AI_RESPONSE_BYTES,
          apiKey,
          deadline,
        );
      }

      const responseText = await readBoundedTextWithDeadline(
        response,
        MAX_AI_RESPONSE_BYTES,
        apiKey,
        deadline,
      );
      let parsedBody: unknown;
      try {
        parsedBody = JSON.parse(responseText) as unknown;
      } catch {
        throw new UpstreamError('AI provider returned invalid JSON');
      }

      const tokenUsage = extractTokenUsage(parsedBody);
      let assistantText: string;
      try {
        assistantText = extractAssistantText(parsedBody);
      } catch (err) {
        if (err instanceof UpstreamError) {
          throw new AiGenerationError(err.message, {
            rawResponse: null,
            durationMs: Date.now() - startMs,
            promptTokens: tokenUsage.promptTokens,
            completionTokens: tokenUsage.completionTokens,
          });
        }
        throw err;
      }

      return {
        assistantText,
        finishReason: extractFinishReason(parsedBody),
        promptTokens: tokenUsage.promptTokens,
        completionTokens: tokenUsage.completionTokens,
      };
    } finally {
      deadline.dispose();
    }
  }

  private async requestJson(
    endpoint: string,
    method: 'GET' | 'POST',
    apiKey: string | null,
    body: string | null,
    callerSignal: AbortSignal | null,
    timeoutMs: number,
  ): Promise<unknown> {
    const headers: Record<string, string> = {};
    if (body !== null) {
      headers['Content-Type'] = 'application/json';
    }
    if (apiKey !== null && apiKey.length > 0) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    const timeoutController = new AbortController();
    const timer = setTimeout(() => {
      const timeoutErr = new Error('The operation timed out');
      timeoutErr.name = 'TimeoutError';
      timeoutController.abort(timeoutErr);
    }, timeoutMs);
    unrefTimer(timer);

    const timeoutSignal = timeoutController.signal;
    const combinedSignal =
      callerSignal === null ? timeoutSignal : AbortSignal.any([callerSignal, timeoutSignal]);

    const requestInit: RequestInit = {
      method,
      headers,
      signal: combinedSignal,
      redirect: 'error',
    };
    if (body !== null) {
      requestInit.body = body;
    }

    try {
      let response: Response;
      try {
        response = await this.fetchFn(endpoint, requestInit);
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
        responseText = await readBoundedResponseText(response, MAX_AI_RESPONSE_BYTES);
      } catch (err) {
        if (err instanceof UpstreamError) {
          throw err;
        }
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
        const detail = extractErrorDetail(
          responseText,
          apiKey,
          response.headers.get('content-type'),
        );
        const suffix = detail.length > 0 ? `: ${detail}` : '';
        throw new UpstreamError(`AI provider returned status ${response.status}${suffix}`);
      }

      try {
        return JSON.parse(responseText) as unknown;
      } catch {
        throw new UpstreamError('AI provider returned invalid JSON');
      }
    } finally {
      clearTimeout(timer);
    }
  }
}
