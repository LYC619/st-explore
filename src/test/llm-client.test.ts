// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

const platform = vi.hoisted(() => ({
  isTauri: vi.fn(() => false),
  fetch: vi.fn(),
  invoke: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
}));
vi.mock('@/lib/runtime', () => ({ isTauri: platform.isTauri }));
vi.mock('@tauri-apps/plugin-http', () => ({ fetch: platform.fetch }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: platform.invoke }));

import { callOpenAIMessages, createLLMClient, fetchModels, LLMError, type FetchTransport } from '@/lib/llm';

const config = { apiUrl: 'https://synthetic.invalid/v1/chat/completions', apiKey: 'synthetic-secret-key', model: 'synthetic' };
const messages = [{ role: 'user' as const, content: 'Synthetic request' }];
const json = (content: string, finish = 'stop') => new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: finish }] }), { headers: { 'Content-Type': 'application/json' } });
const sse = (body: string) => new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
const delta = (content: string) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
const done = 'data: [DONE]\n\n';
const capture = <T,>(promise: Promise<T>) => promise.then(value => ({ value, error: undefined }), error => ({ value: undefined, error: error as LLMError }));

afterEach(() => {
  platform.isTauri.mockReturnValue(false);
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('unified bounded completion transport', () => {
  it('respects Retry-After and then succeeds without changing the body', async () => {
    vi.useFakeTimers();
    const transport = vi.fn().mockResolvedValueOnce(new Response('', { status: 429, headers: { 'Retry-After': '2' } })).mockImplementationOnce(async () => json('ok'));
    const client = createLLMClient({ transport, random: () => 0 });
    const result = capture(client.complete(config, messages));
    await vi.advanceTimersByTimeAsync(1999);
    expect(transport).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await result).value?.text).toBe('ok');
    expect(transport.mock.calls[0][1].body).toBe(transport.mock.calls[1][1].body);
  });

  it('uses at most three retries for service failures and limits 504/524 gateway errors to one retry', async () => {
    vi.useFakeTimers();
    const transport = vi.fn(async () => new Response('', { status: 503 }));
    const result = capture(createLLMClient({ transport, random: () => 0 }).complete(config, messages));
    await vi.advanceTimersByTimeAsync(7000);
    expect((await result).error).toMatchObject({ category: 'service', attempts: 4, status: 503 });
    expect(transport).toHaveBeenCalledTimes(4);

    for (const status of [504, 524]) {
      const gwTransport = vi.fn(async () => new Response('', { status }));
      const gwResult = capture(createLLMClient({ transport: gwTransport, random: () => 0 }).complete(config, messages));
      await vi.advanceTimersByTimeAsync(1000);
      expect((await gwResult).error?.attempts).toBe(2);
      expect(gwTransport).toHaveBeenCalledTimes(2);
    }
  });

  it('does not retry authentication failures or excessive Retry-After cooldowns, and hides remote secrets', async () => {
    const transport = vi.fn(async () => new Response('Bearer synthetic-secret-key', { status: 401 }));
    const { error } = await capture(createLLMClient({ transport }).complete(config, messages));
    expect(error).toMatchObject({ category: 'permission', attempts: 1, status: 401 });
    expect(error?.message).not.toContain('synthetic-secret-key');
    expect(transport).toHaveBeenCalledTimes(1);

    const cooldown = vi.fn(async () => new Response('', { status: 429, headers: { 'Retry-After': '601' } }));
    await expect(createLLMClient({ transport: cooldown }).complete(config, messages)).rejects.toMatchObject({ category: 'rate_limit', attempts: 1, retryAfterMs: 601000 });
    expect(cooldown).toHaveBeenCalledOnce();
  });

  it('enforces first-byte, idle-stream, non-streaming, and model-list timeouts', async () => {
    vi.useFakeTimers();
    const firstByte = vi.fn(async () => new Response(new ReadableStream(), { headers: { 'Content-Type': 'text/event-stream' } }));
    const fbRes = capture(createLLMClient({ transport: firstByte }).complete(config, messages, { onChunk: () => {}, firstByteMs: 100 }));
    await vi.advanceTimersByTimeAsync(100);
    expect((await fbRes).error).toMatchObject({ category: 'timeout', attempts: 1 });

    const chunks: string[] = [];
    const idle = vi.fn(async () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(delta('partial synthetic content'))); } }), { headers: { 'Content-Type': 'text/event-stream' } }));
    const idleRes = capture(createLLMClient({ transport: idle }).complete(config, messages, { onChunk: c => chunks.push(c), idleMs: 20 }));
    await vi.advanceTimersByTimeAsync(20);
    const { error: idleErr } = await idleRes;
    expect(idleErr).toMatchObject({ category: 'interrupted', attempts: 1, partialText: 'partial synthetic content' });
    expect(JSON.stringify(idleErr)).not.toContain('partial synthetic content');
    expect(chunks).toEqual(['partial synthetic content']);

    const stalled = vi.fn(() => new Promise<Response>(() => {}));
    const stalledRes = capture(createLLMClient({ transport: stalled }).complete(config, messages, { totalMs: 30 }));
    await vi.advanceTimersByTimeAsync(30);
    expect((await stalledRes).error?.category).toBe('timeout');

    const modelRes = capture(createLLMClient({ transport: stalled }).models(config.apiUrl, config.apiKey));
    await vi.advanceTimersByTimeAsync(30000);
    expect((await modelRes).error).toMatchObject({ category: 'timeout', attempts: 1 });
  });

  it('handles backoff/live cancellation without leaking abort reasons, and preserves early-EOF partial text', async () => {
    vi.useFakeTimers();
    const transport = vi.fn(async () => new Response('', { status: 503 }));
    const controller = new AbortController();
    const result = capture(createLLMClient({ transport }).complete(config, messages, { signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(0);
    controller.abort('synthetic-secret-key');
    const { error } = await result;
    expect(error).toMatchObject({ category: 'cancelled', name: 'AbortError' });
    expect(error?.message).not.toContain('synthetic-secret-key');
    expect(transport).toHaveBeenCalledTimes(1);
    vi.useRealTimers();

    const liveCtrl = new AbortController();
    const liveRes = capture(createLLMClient({ transport: async () => new Response(new ReadableStream()) }).complete(config, messages, { signal: liveCtrl.signal, onChunk: () => {} }));
    liveCtrl.abort(config.apiKey);
    expect((await liveRes).error).toMatchObject({ category: 'cancelled' });

    const { error: eofErr } = await capture(createLLMClient({ transport: async () => sse(delta('partial')) }).complete(config, messages, { onChunk: () => {} }));
    expect(eofErr).toMatchObject({ category: 'interrupted', partialText: 'partial' });
  });

  it.each([
    [{ error: { code: 'content_filter', message: 'synthetic-private-response' } }, 'blocked'],
    [{ choices: [{ message: { content: '' }, finish_reason: 'stop' }] }, 'empty'],
    [{ choices: [{ message: { content: null, refusal: 'synthetic-private-response' } }] }, 'blocked'],
  ])('reports embedded errors, empty replies and explicit refusals without retrying (%s)', async (body, category) => {
    const transport = vi.fn(async () => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } }));
    const { error } = await capture(createLLMClient({ transport }).complete(config, messages));
    expect(error?.category).toBe(category);
    expect(error?.message).not.toContain('synthetic-private-response');
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('handles truncated replies, malformed SSE lines, split Unicode chunks, in-stream safety errors, and model probes', async () => {
    await expect(createLLMClient({ transport: async () => json('partial body', 'length') }).complete(config, messages))
      .resolves.toMatchObject({ text: 'partial body', truncated: true, attempts: 1 });

    await expect(createLLMClient({ transport: async () => sse('data: broken\n\n' + delta('ok') + done) }).complete(config, messages, { onChunk: () => {} }))
      .resolves.toMatchObject({ text: 'ok', malformedLines: 1 });
    await expect(createLLMClient({ transport: async () => sse('data: broken\n\n' + done) }).complete(config, messages, { onChunk: () => {} }))
      .rejects.toMatchObject({ category: 'parse' });

    const cancel = vi.fn();
    const bytes = new TextEncoder().encode(delta('合成回复🙂') + 'data: {"choices":[{"finish_reason":"length"}]}\n\n' + done);
    const stream = new ReadableStream<Uint8Array>({ start(c) { for (const byte of bytes) c.enqueue(Uint8Array.of(byte)); }, cancel });
    await expect(createLLMClient({ transport: async () => new Response(stream) }).complete(config, messages, { onChunk: () => {} }))
      .resolves.toMatchObject({ text: '合成回复🙂', truncated: true });
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);

    const { error } = await capture(createLLMClient({
      transport: async () => sse(delta('partial') + 'data: {"error":{"code":"content_filter","message":"synthetic-secret-key"}}\n\n'),
    }).complete(config, messages, { onChunk: () => {} }));
    expect(error).toMatchObject({ category: 'blocked', partialText: 'partial' });
    expect(error?.message).not.toContain(config.apiKey);

    const probeFail = vi.fn(async () => new Response('', { status: 503 }));
    await expect(createLLMClient({ transport: probeFail }).complete(config, messages, { purpose: 'probe' })).rejects.toMatchObject({ attempts: 1 });
    const modelTransport = vi.fn<FetchTransport>(async () => new Response(JSON.stringify({ data: [{ id: 'z' }, { id: 'a' }, { id: 'a' }, { id: null }] })));
    await expect(createLLMClient({ transport: modelTransport }).models(config.apiUrl, '')).resolves.toEqual(['a', 'z']);
    expect(new Headers(modelTransport.mock.calls[0][1].headers).has('Authorization')).toBe(false);
  });

  it('uses native desktop HTTP in Tauri runtime and emits only safe classified diagnostics', async () => {
    platform.isTauri.mockReturnValue(true);
    const browserFetch = vi.fn();
    vi.stubGlobal('fetch', browserFetch);
    const desktopCfg = { apiKey: 'synthetic-key', apiUrl: 'https://synthetic-host.invalid/v1/chat/completions', model: 'synthetic-private-model' };
    platform.fetch.mockImplementation(async () => new Response('synthetic-private-response synthetic-key', { status: 401 }));
    await expect(callOpenAIMessages(desktopCfg, [{ role: 'user', content: 'synthetic-private-prompt' }])).rejects.toMatchObject({ category: 'permission', attempts: 1 });
    await expect(fetchModels(desktopCfg.apiUrl, desktopCfg.apiKey)).rejects.toMatchObject({ category: 'permission' });
    expect(platform.fetch).toHaveBeenCalledTimes(2);
    expect(browserFetch).not.toHaveBeenCalled();
    expect(platform.invoke).toHaveBeenCalled();
    expect(platform.invoke.mock.calls[0][0]).toBe('write_diagnostic_event');
    const diagnostic = JSON.stringify(platform.invoke.mock.calls);
    expect(diagnostic).toContain('permission');
    for (const privateValue of ['synthetic-key', 'synthetic-host', 'synthetic-private-model', 'synthetic-private-response', 'synthetic-private-prompt']) {
      expect(diagnostic).not.toContain(privateValue);
    }
  });
});
