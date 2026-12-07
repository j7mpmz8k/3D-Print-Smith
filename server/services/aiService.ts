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
  extractFirstChoiceMessage,
  extractScadCode,
  extractTokenUsage,
  isAbortOrTimeoutError,
  isTruncatedChoice,
  isUnsupportedReasoningEffortError,
  readBoundedResponseText,
} from './aiResponseParser';
import { redactSecret } from './aiSecretRedaction';
import {
  assertSafeAiEndpointUrl,
  isLocalAiUrlAllowed,
  resolveAndValidateHost,
  type DnsLookupFn,
} from './urlSafety';

const MAX_AI_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_GENERATE_MAX_TOKENS = 8192;
const DEFAULT_REASONING_EFFORT = 'low';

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
    const payload: ChatCompletionPayload = {
      model: request.model,
      max_tokens: DEFAULT_GENERATE_MAX_TOKENS,
      reasoning_effort: DEFAULT_REASONING_EFFORT,
      messages,
    };

    let parsedBody: unknown;
    try {
      parsedBody = await this.postChatCompletion(
        request.baseUrl,
        request.apiKey,
        payload,
        request.signal,
      );
    } catch (err) {
      const callerAborted = request.signal !== null && request.signal.aborted;
      if (!callerAborted && isUnsupportedReasoningEffortError(err)) {
        const fallbackPayload: ChatCompletionPayload = {
          model: request.model,
          max_tokens: DEFAULT_GENERATE_MAX_TOKENS,
          messages,
        };
        parsedBody = await this.postChatCompletion(
          request.baseUrl,
          request.apiKey,
          fallbackPayload,
          request.signal,
        );
      } else {
        throw err;
      }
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

    // Redact before extracting the fenced block so an API key echoed inside
    // ```openscad never persists in versions.scad_code or ai_requests.raw_response.
    const rawResponse = redactSecret(assistantText, request.apiKey);
    let scadCode: string;
    try {
      scadCode = extractScadCode(rawResponse);
    } catch (err) {
      if (err instanceof UpstreamError) {
        const message = isTruncatedChoice(parsedBody)
          ? 'AI response was cut off before finishing the OpenSCAD code. Try a simpler prompt or try again.'
          : err.message;
        throw new AiGenerationError(message, {
          rawResponse,
          durationMs: Date.now() - startMs,
          promptTokens: tokenUsage.promptTokens,
          completionTokens: tokenUsage.completionTokens,
        });
      }
      throw err;
    }
    return {
      scadCode,
      rawResponse,
      durationMs: Date.now() - startMs,
      promptTokens: tokenUsage.promptTokens,
      completionTokens: tokenUsage.completionTokens,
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
    const parsedUrl = assertSafeAiEndpointUrl(endpoint);
    if (this.dnsLookup !== null) {
      await resolveAndValidateHost(parsedUrl.hostname, this.dnsLookup, isLocalAiUrlAllowed());
    }
    const parsedBody = await this.requestJson(
      endpoint,
      'GET',
      config.apiKey,
      null,
      config.signal,
    );
    const isGoogleHost = parsedUrl.hostname.toLowerCase() === 'generativelanguage.googleapis.com';
    return parseModelsList(parsedBody, isGoogleHost);
  }

  private async postChatCompletion(
    baseUrl: string,
    apiKey: string | null,
    payload: ChatCompletionPayload,
    callerSignal: AbortSignal | null,
  ): Promise<unknown> {
    const endpoint = `${stripTrailingSlashes(baseUrl)}/chat/completions`;
    const parsedUrl = assertSafeAiEndpointUrl(endpoint);
    if (this.dnsLookup !== null) {
      await resolveAndValidateHost(parsedUrl.hostname, this.dnsLookup, isLocalAiUrlAllowed());
    }
    return this.requestJson(endpoint, 'POST', apiKey, JSON.stringify(payload), callerSignal);
  }

  private async requestJson(
    endpoint: string,
    method: 'GET' | 'POST',
    apiKey: string | null,
    body: string | null,
    callerSignal: AbortSignal | null,
  ): Promise<unknown> {
    const headers: Record<string, string> = {};
    if (body !== null) {
      headers['Content-Type'] = 'application/json';
    }
    if (apiKey !== null && apiKey.length > 0) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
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
  }
}
