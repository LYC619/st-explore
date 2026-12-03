import { describe, expect, it, vi } from 'vitest';
import { monitorCompletion } from '@/lib/roleplay/completion-monitor';
import { createProcessLog, processDetail } from '@/lib/roleplay/process-log';
import { captureRequest, compareRequests, importRequest, responseObservation } from '@/lib/roleplay/request-diagnostics';

describe('completion monitor', () => {
  it('observes complete streamed tool output and exact SSE bytes with cache usage', async () => {
    const events = [
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'game_content', arguments: '{"content":' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"完成"}' } }] } }] },
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    ];
    const toolText = events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join('') + 'data: [DONE]\n\n';
    const finished = vi.fn();
    expect(await monitorCompletion(new Response(toolText), { stream: true, onFinish: finished }).text()).toBe(toolText);
    expect(finished).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      status: 'succeeded', content: '', finishReason: 'tool_calls',
      toolCalls: [{ name: 'game_content', arguments: '{"content":"完成"}' }],
    }));

    const sseText = 'data: {"choices":[{"delta":{"content":"屋内"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":40,"prompt_tokens_details":{"cached_tokens":32}}}\n\ndata: [DONE]\n\n';
    const onSse = vi.fn();
    expect(await monitorCompletion(new Response(sseText, { headers: { 'Content-Type': 'text/event-stream' } }), { onFinish: onSse }).text()).toBe(sseText);
    expect(onSse).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      status: 'succeeded', content: '屋内', usage: { prompt_tokens: 40, prompt_tokens_details: { cached_tokens: 32 } },
    }));
  });

  it('validates nonstreaming replies/tool calls and rejects incomplete/filtered/closed/cancelled streams', async () => {
    for (const [args, finishReason, status] of [['{}', 'tool_calls', 'succeeded'], ['{', 'tool_calls', 'failed'], ['{}', null, 'failed'], ['{}', 'content_filter', 'failed']] as const) {
      const finished = vi.fn();
      const text = JSON.stringify({ choices: [{ message: { tool_calls: [{ function: { name: 'example', arguments: args } }] }, finish_reason: finishReason }] });
      expect(await monitorCompletion(new Response(text), { stream: false, onFinish: finished }).text()).toBe(text);
      expect(finished).toHaveBeenCalledWith(expect.objectContaining({ status }));
    }

    const success = vi.fn(), failure = vi.fn(), truncated = vi.fn();
    await monitorCompletion(new Response(JSON.stringify({ choices: [{ message: { content: '已完成' }, finish_reason: 'stop' }] })), { onFinish: success }).text();
    await monitorCompletion(new Response(JSON.stringify({ choices: [{ message: { content: '' }, finish_reason: 'content_filter' }] })), { onFinish: failure }).text();
    await monitorCompletion(new Response('data: {"choices":[{"delta":{"content":"没写完"}}]}\n\n', { headers: { 'Content-Type': 'text/event-stream' } }), { onFinish: truncated }).text();
    expect(success).toHaveBeenCalledWith(expect.objectContaining({ status: 'succeeded' }));
    expect(failure).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }));
    expect(truncated).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }));

    const controller = new AbortController(), onCancel = vi.fn();
    const reading = monitorCompletion(new Response(new ReadableStream()), { signal: controller.signal, onFinish: onCancel }).text();
    controller.abort();
    await expect(reading).rejects.toMatchObject({ name: 'AbortError' });
    expect(onCancel).toHaveBeenCalledWith(expect.objectContaining({ status: 'cancelled' }));
  });

  it('revokes provisional success when stopped during receipt save and avoids prefetching terminal blocks', async () => {
    let unlock!: () => void, reached!: () => void;
    const gate = new Promise<void>(resolve => { unlock = resolve; });
    const entered = new Promise<void>(resolve => { reached = resolve; });
    const controller = new AbortController();
    const states: string[] = [];
    const response = monitorCompletion(new Response('data: {"choices":[{"delta":{"content":"尚未释放的完整回复"}}]}\n\ndata: [DONE]\n\n',
      { headers: { 'Content-Type': 'text/event-stream' } }), {
      signal: controller.signal, onFinish: async outcome => { states.push(outcome.status); if (outcome.status === 'succeeded') { reached(); await gate; } },
    });
    const reading = response.text();
    await entered; controller.abort(); unlock();
    await expect(reading).rejects.toMatchObject({ name: 'AbortError' });
    expect(states.at(-1)).toBe('cancelled');

    const encoder = new TextEncoder();
    const chunks = ['data: {"choices":[{"delta":{"content":"已显示的半截"}}]}\n\n', 'data: [DONE]\n\n'];
    const upstream = new ReadableStream<Uint8Array>({
      pull(output) { output.enqueue(encoder.encode(chunks.shift()!)); if (!chunks.length) output.close(); },
    });
    const pullAbort = new AbortController(), onFinish = vi.fn();
    const pullRes = monitorCompletion(new Response(upstream, { headers: { 'Content-Type': 'text/event-stream' } }), { signal: pullAbort.signal, onFinish });
    const reader = pullRes.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('已显示的半截');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(onFinish).not.toHaveBeenCalled();
    pullAbort.abort();
    await expect(reader.read()).rejects.toMatchObject({ name: 'AbortError' });
    expect(onFinish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'cancelled', content: '已显示的半截' }));
  });
});

describe('process log and request diagnostics', () => {
  const locator = { key: 'a', storyId: 's', branchId: null, avatar: 'a.png', fileName: 'chat' };
  const body = {
    model: 'm', messages: [{ role: 'system', content: 'rules' }, { role: 'user', content: 'hello' }],
    temperature: 0, tools: [{ type: 'function', function: { name: 'update', parameters: { type: 'object' } } }],
  };

  it('bounds process log turns/details, redacts nested credentials, and survives hostile plugin getters', () => {
    const log = createProcessLog(() => ['credential'], () => 123);
    log.subscribe(() => { throw new Error('broken UI'); });
    const a = log.start(locator, 'normal');
    const b = log.start({ ...locator, key: 'b', branchId: 'branch' }, 'swipe');
    log.bind(a, 'm', 'c', 2); log.event(a, 'request', '请求', { apiKey: 'credential', messages: ['hello credential'] });
    log.finish(a, 'succeeded');
    expect(log.get(a)).toMatchObject({ messageId: 'm', candidateId: 'c', status: 'succeeded', startedAt: 123 });
    expect(log.get(b)).toMatchObject({ key: 'b', status: 'pending', events: [] });
    expect(JSON.stringify(log.snapshot())).not.toContain('credential');
    for (let i = 0; i < 60; i++) log.event(a, 'response', '返回', 'x'.repeat(25_000));
    expect(log.get(a)!.events.length).toBeLessThanOrEqual(40);
    expect(log.get(a)!.events.reduce((n, e) => n + (e.detail?.length ?? 0), 0)).toBeLessThanOrEqual(64_000);
    for (let i = 0; i < 30; i++) log.start(locator, 'normal');
    expect(log.snapshot()).toHaveLength(20);
    log.clear(); expect(log.snapshot()).toEqual([]);

    const redacted = processDetail({ max_tokens: 500, headers: { Authorization: 'anything' }, body: { access_token: 'other' }, prompt: 'key-secret' }, ['key-secret']);
    expect(redacted).toContain('500'); expect(redacted).not.toContain('anything'); expect(redacted).not.toContain('key-secret');
    const id = log.start(locator, 'normal');
    expect(() => log.event(id, 'variables', '变量', { get detail() { throw new Error('plugin getter'); } })).not.toThrow();
    log.event(id, 'variables', '变量', { count: 12n });
    expect(log.get(id)!.events.at(-1)!.detail).toContain('12');
    expect(processDetail({ text: 'x'.repeat(13_000) })).toContain('已截断');
  });

  it('captures, redacts, compares, bounds, and imports request snapshots cleanly', () => {
    const a = captureRequest(body), b = captureRequest({ ...body, temperature: 1, messages: [...body.messages].reverse() });
    expect(compareRequests(a, captureRequest({ ...body, messages: structuredClone(body.messages) })).equal).toBe(true);
    const diff = compareRequests(a, b);
    expect(diff.equal).toBe(false);
    expect(diff.messages.filter(m => m.changed)).toHaveLength(2);
    expect(diff.parameters.changes).toEqual([{ path: '/temperature', kind: 'changed', before: 0, after: 1 }]);
    a.body.messages = []; expect(body.messages).toHaveLength(2);

    const snapshot = captureRequest({ ...body, max_tokens: 123, secret: 'unknown', messages: [{ role: 'user', content: 'credential Bearer abc123' }] }, ['credential']);
    expect(JSON.stringify(snapshot)).not.toContain('credential');
    expect(JSON.stringify(snapshot)).not.toContain('abc123');
    expect(snapshot).toMatchObject({ redacted: true, body: { max_tokens: 123, tools: body.tools } });

    const incomplete = captureRequest({ messages: [{ role: 'user', content: 'x'.repeat(500) }] }, [], 100);
    expect(incomplete.complete).toBe(false); expect(compareRequests(incomplete, incomplete).equal).toBe(false);
    const cyclic: Record<string, unknown> = { ...body }; cyclic.other = cyclic;
    expect(captureRequest(cyclic).complete).toBe(false);
    const log = createProcessLog(); const id = log.start(locator, 'normal');
    expect(() => log.request(id, 'final', { get messages() { throw new Error('plugin'); } })).not.toThrow();
    expect(log.get(id)?.requestUnavailable).toBeTruthy();

    for (const value of [body, { body }, { request: { postData: { text: JSON.stringify(body) }, headers: { Authorization: 'secret' } } }, { log: { entries: [{ request: { postData: { text: JSON.stringify(body) } } }] } }]) {
      expect(importRequest(JSON.stringify(value)).body).toEqual(body);
    }
    const gemini = { contents: [{ role: 'user', parts: [{ text: 'fixture' }] }] };
    const captured = captureRequest(gemini);
    for (const exported of [gemini, captured, { request: { body: gemini } }, { log: { entries: [{ request: { postData: { text: JSON.stringify(gemini) } } }] } }]) {
      expect(compareRequests(captured, importRequest(JSON.stringify(exported))).equal).toBe(true);
    }
    expect(importRequest(JSON.stringify({ ...captureRequest(body), complete: false })).complete).toBe(false);
    expect(() => importRequest(JSON.stringify({ prompts: [] }))).toThrow('实际');
    expect(() => importRequest(JSON.stringify({ log: { entries: [body, body].map(v => ({ request: { postData: { text: JSON.stringify(v) } } })) } }))).toThrow('2');

    expect(responseObservation({ content: '', toolCalls: [{}], finishReason: 'tool_calls', usage: { prompt_tokens: 20, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 10 }, api_key: 'secret' } }))
      .toEqual({ contentChars: 0, toolCalls: 1, finishReason: 'tool_calls', usage: { prompt_tokens: 20, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 10 } } });
    const longKey = captureRequest({ messages: [], ['x'.repeat(10000)]: true }, [], 100);
    expect(longKey.complete).toBe(false);
    expect(JSON.stringify(longKey.body).length).toBeLessThan(200);
  });
});
