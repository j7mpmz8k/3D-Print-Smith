import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AiGenerationError, GatewayTimeoutError, UpstreamError } from '../errors';
import { parseModelsList } from '../services/aiModelsParser';
import type { AiGenerateRequest } from '../services/aiPromptBuilder';
import { AiService } from '../services/aiService';
import { MeshAiService } from '../services/meshAiService';

const BASE_URL = 'https://llm.example.com/v1';
const MESH_BASE_URL = 'https://mesh.example.com';
const MODEL = 'e2ee-glm-5-3-flash';
const API_KEY = 'sk-stream-secret-9999';

function createGenerateRequest(signal: AbortSignal | null): AiGenerateRequest {
  return {
    baseUrl: BASE_URL,
    model: MODEL,
    apiKey: API_KEY,
    currentScadCode: 'cube(10);',
    prompt: 'Make a rounded box',
    recentPrompts: [],
    geometryImages: [],
    referenceImages: [],
    cadAssets: [],
    viewportSnapshot: null,
    laserHighlights: [],
    signal,
  };
}

function sseResponseFromChunks(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  });
}

function createHangingFetchTracker(): {
  fetchFn: typeof fetch;
  waitForNextCall: () => Promise<void>;
} {
  let pendingResolve: (() => void) | null = null;
  let queuedCalls = 0;

  const fetchFn: typeof fetch = (_input, init) => {
    if (pendingResolve !== null) {
      const resolve = pendingResolve;
      pendingResolve = null;
      resolve();
    } else {
      queuedCalls += 1;
    }
    return new Promise<Response>((_resolve, reject) => {
      const signal =
        init !== undefined && init.signal !== undefined && init.signal !== null
          ? init.signal
          : null;
      if (signal === null) {
        reject(new Error('Expected abort signal'));
        return;
      }
      if (signal.aborted) {
        const err = new Error('The operation timed out');
        err.name = 'TimeoutError';
        reject(err);
        return;
      }
      signal.addEventListener(
        'abort',
        () => {
          const reason: unknown = signal.reason;
          if (reason instanceof Error) {
            reject(reason);
            return;
          }
          const err = new Error('The operation timed out');
          err.name = 'TimeoutError';
          reject(err);
        },
        { once: true },
      );
    });
  };

  const waitForNextCall = (): Promise<void> => {
    if (queuedCalls > 0) {
      queuedCalls -= 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      pendingResolve = resolve;
    });
  };

  return { fetchFn, waitForNextCall };
}

describe('AiService SSE streaming, retries, and timeouts', () => {
  it('assembles chunked SSE content, extracts usage, and sends streaming payload fields', async () => {
    const capturedPayloads: Record<string, unknown>[] = [];
    const fetchStub: typeof fetch = async (_input, init) => {
      const bodyText = init !== undefined && typeof init.body === 'string' ? init.body : '';
      capturedPayloads.push(JSON.parse(bodyText) as Record<string, unknown>);
      return sseResponseFromChunks([
        ': keepalive\n\n',
        'data: {"choices":[{"delta":{"reasoning_content":"Step 1: ignore ```openscad\\nfake();\\n```"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"Here is your model:\\n```open',
        'scad\\n// width 20\\ncube([20, 20, 20]);\\n```"}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":310,"completion_tokens":88}}\n\n',
        'data: [DONE]\n\n',
      ]);
    };

    const service = new AiService(fetchStub, 5000, null);
    const result = await service.generateScad(createGenerateRequest(null));

    assert.equal(capturedPayloads.length, 1);
    assert.equal(capturedPayloads[0].stream, true);
    assert.deepEqual(capturedPayloads[0].stream_options, { include_usage: true });
    assert.equal(capturedPayloads[0].max_tokens, 16384);
    assert.equal(capturedPayloads[0].reasoning_effort, 'low');

    assert.equal(result.scadCode, '// width 20\ncube([20, 20, 20]);');
    assert.equal(result.rawResponse.includes('fake()'), false);
    assert.equal(result.promptTokens, 310);
    assert.equal(result.completionTokens, 88);
  });

  it('keeps stream alive past stall timeout when reasoning/keepalive chunks arrive, then finishes cleanly', async () => {
    const encoder = new TextEncoder();
    const fetchStub: typeof fetch = async () => {
      const timers: ReturnType<typeof setTimeout>[] = [];
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const schedule = (delayMs: number, chunk: string, closeAfter: boolean): void => {
            const timer = setTimeout(() => {
              controller.enqueue(encoder.encode(chunk));
              if (closeAfter) {
                controller.close();
              }
            }, delayMs);
            timers.push(timer);
          };
          // Total duration ~140 ms > 80 ms stall timeout, < 240 ms hard ceiling (80 * 3).
          schedule(35, ': processing\n\n', false);
          schedule(70, 'data: {"choices":[{"delta":{"reasoning_content":"still thinking"}}]}\n\n', false);
          schedule(105, 'data: {"choices":[{"delta":{"reasoning":"almost done"}}]}\n\n', false);
          schedule(
            140,
            'data: {"choices":[{"delta":{"content":"```openscad\\nsphere(r = 12);\\n```"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
            true,
          );
        },
        cancel() {
          for (const timer of timers) {
            clearTimeout(timer);
          }
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    };

    const service = new AiService(fetchStub, 80, null);
    const result = await service.generateScad(createGenerateRequest(null));
    assert.equal(result.scadCode, 'sphere(r = 12);');
  });

  it('times out with GatewayTimeoutError when an SSE stream stalls mid-flight', async () => {
    const encoder = new TextEncoder();
    const fetchStub: typeof fetch = async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode('data: {"choices":[{"delta":{"reasoning_content":"starting"}}]}\n\n'),
          );
          // Never sends another chunk or closes.
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    };

    const service = new AiService(fetchStub, 60, null);
    await assert.rejects(
      () => service.generateScad(createGenerateRequest(null)),
      (err: unknown) => err instanceof GatewayTimeoutError && /timed out/i.test(err.message),
    );
  });

  it('enforces the hard wall-clock ceiling even when keepalive chunks keep arriving', async () => {
    const encoder = new TextEncoder();
    const fetchStub: typeof fetch = async () => {
      let interval: ReturnType<typeof setInterval> | null = null;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          interval = setInterval(() => {
            controller.enqueue(encoder.encode(': keepalive\n\n'));
          }, 20);
        },
        cancel() {
          if (interval !== null) {
            clearInterval(interval);
            interval = null;
          }
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    };

    // Stall timeout = 60 ms -> hard ceiling = 180 ms.
    const service = new AiService(fetchStub, 60, null);
    await assert.rejects(
      () => service.generateScad(createGenerateRequest(null)),
      (err: unknown) => err instanceof GatewayTimeoutError && /timed out/i.test(err.message),
    );
  });

  it('reports truncation error for finish_reason length in SSE (both partial content and reasoning-only)', async () => {
    const partialFetch: typeof fetch = async () =>
      sseResponseFromChunks([
        'data: {"choices":[{"delta":{"content":"```openscad\\ncube(10);"}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":50,"completion_tokens":16384}}\n\n',
        'data: [DONE]\n\n',
      ]);

    const partialService = new AiService(partialFetch, 5000, null);
    await assert.rejects(
      () => partialService.generateScad(createGenerateRequest(null)),
      (err: unknown) =>
        err instanceof AiGenerationError &&
        /cut off before finishing/i.test(err.message) &&
        err.promptTokens === 50 &&
        err.completionTokens === 16384,
    );

    const reasoningOnlyFetch: typeof fetch = async () =>
      sseResponseFromChunks([
        'data: {"choices":[{"delta":{"reasoning_content":"deep thought..."}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":60,"completion_tokens":16384}}\n\n',
        'data: [DONE]\n\n',
      ]);

    const reasoningOnlyService = new AiService(reasoningOnlyFetch, 5000, null);
    await assert.rejects(
      () => reasoningOnlyService.generateScad(createGenerateRequest(null)),
      (err: unknown) =>
        err instanceof AiGenerationError &&
        /cut off before finishing/i.test(err.message) &&
        err.rawResponse === null &&
        err.promptTokens === 60 &&
        err.completionTokens === 16384,
    );
  });

  it('surfaces mid-stream SSE error events as UpstreamError with API key redacted', async () => {
    const fetchStub: typeof fetch = async () =>
      sseResponseFromChunks([
        'data: {"choices":[{"delta":{"reasoning_content":"working"}}]}\n\n',
        `data: {"error":{"message":"Upstream failure for key ${API_KEY}"}}\n\n`,
      ]);

    const service = new AiService(fetchStub, 5000, null);
    await assert.rejects(
      () => service.generateScad(createGenerateRequest(null)),
      (err: unknown) =>
        err instanceof UpstreamError &&
        !err.message.includes(API_KEY) &&
        err.message.includes('[REDACTED]'),
    );
  });

  it('retries cleanly on 400 and 422 rejecting reasoning_effort and stream_options', async () => {
    const seenPayloads: Record<string, unknown>[] = [];
    const fetchStub: typeof fetch = async (_input, init) => {
      const bodyText = init !== undefined && typeof init.body === 'string' ? init.body : '';
      const parsed = JSON.parse(bodyText) as Record<string, unknown>;
      seenPayloads.push(parsed);

      if ('reasoning_effort' in parsed) {
        return new Response(
          JSON.stringify({ error: { message: 'Unprocessable field: reasoning_effort' } }),
          { status: 422, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if ('stream_options' in parsed) {
        return new Response(
          JSON.stringify({ error: { message: 'Unknown parameter: stream_options' } }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return sseResponseFromChunks([
        'data: {"choices":[{"delta":{"content":"```openscad\\ncube(42);\\n```"},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    };

    const service = new AiService(fetchStub, 5000, null);
    const result = await service.generateScad(createGenerateRequest(null));

    assert.equal(result.scadCode, 'cube(42);');
    assert.equal(seenPayloads.length, 3);
    assert.equal(seenPayloads[0].reasoning_effort, 'low');
    assert.deepEqual(seenPayloads[0].stream_options, { include_usage: true });
    assert.equal('reasoning_effort' in seenPayloads[1], false);
    assert.deepEqual(seenPayloads[1].stream_options, { include_usage: true });
    assert.equal('reasoning_effort' in seenPayloads[2], false);
    assert.equal('stream_options' in seenPayloads[2], false);
    assert.equal(seenPayloads[2].stream, true);
  });

  it('remains compatible with plain application/json non-streaming responses', async () => {
    const fetchStub: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: { role: 'assistant', content: '```openscad\ncube(15);\n```' },
            },
          ],
          usage: { prompt_tokens: 22, completion_tokens: 11 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const service = new AiService(fetchStub, 5000, null);
    const result = await service.generateScad(createGenerateRequest(null));
    assert.equal(result.scadCode, 'cube(15);');
    assert.equal(result.promptTokens, 22);
    assert.equal(result.completionTokens, 11);
  });

  it('enforces the 2 MB assembled content cap on SSE streams while allowing >2 MB of reasoning wire framing', async () => {
    const bigReasoning = 'r'.repeat(256 * 1024);
    const reasoningChunks: string[] = [];
    while (reasoningChunks.length < 10) {
      reasoningChunks.push(`data: {"choices":[{"delta":{"reasoning_content":"${bigReasoning}"}}]}\n\n`);
    }
    reasoningChunks.push(
      'data: {"choices":[{"delta":{"content":"```openscad\\ncube(12);\\n```"},"finish_reason":"stop"}]}\n\n',
    );
    reasoningChunks.push('data: [DONE]\n\n');

    const okService = new AiService(async () => sseResponseFromChunks(reasoningChunks), 5000, null);
    const okResult = await okService.generateScad(createGenerateRequest(null));
    assert.equal(okResult.scadCode, 'cube(12);');

    const bigText = 'x'.repeat(256 * 1024);
    const chunks: string[] = [];
    while (chunks.length < 10) {
      chunks.push(`data: {"choices":[{"delta":{"content":"${bigText}"}}]}\n\n`);
    }
    const fetchStub: typeof fetch = async () => sseResponseFromChunks(chunks);

    const service = new AiService(fetchStub, 5000, null);
    await assert.rejects(
      () => service.generateScad(createGenerateRequest(null)),
      (err: unknown) => err instanceof UpstreamError && /exceeded maximum allowed size/i.test(err.message),
    );
  });
});

describe('Fast-fail probe timeouts and offline model filtering', () => {
  it('caps AiService.testConnection and listModels timeouts at 15 seconds', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const tracker = createHangingFetchTracker();
    const service = new AiService(tracker.fetchFn, 180000, null);

    let testSettled = false;
    const testPromise = service
      .testConnection({ baseUrl: BASE_URL, model: MODEL, apiKey: API_KEY, signal: null })
      .then(
        () => {
          testSettled = true;
          return null;
        },
        (err: unknown) => {
          testSettled = true;
          return err;
        },
      );

    await tracker.waitForNextCall();
    t.mock.timers.tick(14999);
    await Promise.resolve();
    assert.equal(testSettled, false, 'testConnection must not time out before 15,000 ms');

    t.mock.timers.tick(1);
    const testErr = await testPromise;
    assert.ok(testErr instanceof GatewayTimeoutError, 'testConnection must time out at 15,000 ms');

    let modelsSettled = false;
    const modelsPromise = service
      .listModels({ baseUrl: BASE_URL, apiKey: API_KEY, signal: null })
      .then(
        () => {
          modelsSettled = true;
          return null;
        },
        (err: unknown) => {
          modelsSettled = true;
          return err;
        },
      );

    await tracker.waitForNextCall();
    t.mock.timers.tick(14999);
    await Promise.resolve();
    assert.equal(modelsSettled, false, 'listModels must not time out before 15,000 ms');

    t.mock.timers.tick(1);
    const modelsErr = await modelsPromise;
    assert.ok(modelsErr instanceof GatewayTimeoutError, 'listModels must time out at 15,000 ms');
  });

  it('caps MeshAiService.testConnection timeout at 15 seconds while honoring smaller timeouts', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const longTracker = createHangingFetchTracker();
    const longTimeoutMesh = new MeshAiService(longTracker.fetchFn, 300000, 1000, null);

    let settled = false;
    const probePromise = longTimeoutMesh
      .testConnection({
        provider: 'self_hosted',
        baseUrl: MESH_BASE_URL,
        apiKey: null,
        signal: null,
      })
      .then(
        () => {
          settled = true;
          return null;
        },
        (err: unknown) => {
          settled = true;
          return err;
        },
      );

    await longTracker.waitForNextCall();
    t.mock.timers.tick(14999);
    await Promise.resolve();
    assert.equal(settled, false, 'MeshAiService.testConnection must not time out before 15,000 ms');

    t.mock.timers.tick(1);
    const probeErr = await probePromise;
    assert.ok(probeErr instanceof GatewayTimeoutError, 'MeshAiService.testConnection must cap at 15,000 ms');

    const shortTracker = createHangingFetchTracker();
    const shortTimeoutMesh = new MeshAiService(shortTracker.fetchFn, 50, 10, null);
    let shortSettled = false;
    const shortPromise = shortTimeoutMesh
      .testConnection({
        provider: 'self_hosted',
        baseUrl: MESH_BASE_URL,
        apiKey: null,
        signal: null,
      })
      .then(
        () => {
          shortSettled = true;
          return null;
        },
        (err: unknown) => {
          shortSettled = true;
          return err;
        },
      );
    await shortTracker.waitForNextCall();
    t.mock.timers.tick(50);
    const shortErr = await shortPromise;
    assert.equal(shortSettled, true);
    assert.ok(shortErr instanceof GatewayTimeoutError, 'MeshAiService.testConnection must honor smaller timeoutMs');
  });

  it('filters out models where model_spec.offline is true', () => {
    const models = parseModelsList(
      {
        data: [
          {
            id: 'e2ee-glm-5-3-flash',
            model_spec: {
              name: 'GLM 5.3 Flash (E2EE)',
              offline: false,
              capabilities: { supportsVision: true },
            },
          },
          {
            id: 'deprecated-offline-model',
            model_spec: {
              name: 'Offline Model',
              offline: true,
              capabilities: { supportsVision: true },
            },
          },
          {
            id: 'z-ai-glm-5-3-flash',
            model_spec: {
              name: 'GLM 5.3 Flash',
              capabilities: { supportsVision: false },
            },
          },
          {
            id: 'plain-model',
          },
        ],
      },
      false,
    );

    assert.deepEqual(models, [
      { id: 'z-ai-glm-5-3-flash', label: 'GLM 5.3 Flash', supportsVision: false },
      { id: 'e2ee-glm-5-3-flash', label: 'GLM 5.3 Flash (E2EE)', supportsVision: true },
      { id: 'plain-model', label: 'plain-model', supportsVision: null },
    ]);
  });
});
