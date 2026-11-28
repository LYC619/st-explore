// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { prepareCompletion, sendCompletion } from '@/lib/roleplay/provider';
import { tokenizeTavern } from '@/lib/roleplay/tokenizer';
import { createTokenCountCache } from '@/lib/roleplay/token-count-cache';

let server: Server;
let url: string;
let received: { path?: string; authorization?: string; body: Record<string, unknown> };
beforeAll(async () => {
  server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk.toString();
    received = { path: request.url, authorization: request.headers.authorization, body: JSON.parse(text) };
    if (request.url === '/fail') {
      response.writeHead(429, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: { message: '限流，请稍后再试' } }));
    } else if (received.body.stream) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write('data: {"choices":[{"delta":{"content":"雨夜"}}]}\n\n');
      response.end('data: {"choices":[],"usage":{"prompt_tokens":23,"prompt_tokens_details":{"cached_tokens":16}}}\n\ndata: [DONE]\n\n');
    } else {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '请进' }, finish_reason: 'stop' }] }));
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { server?.closeAllConnections(); await new Promise<void>(resolve => server?.close(() => resolve())); });

describe('shared profile completion transport', () => {
  it('accepts a legacy empty exclusion object as no exclusions', async () => {
    await sendCompletion({ apiUrl: url, apiKey: '', model: 'chosen' }, { messages: [], temperature: 0.7, custom_exclude_body: '{}' });
    expect(received.body.temperature).toBe(0.7);
    await expect(sendCompletion({ apiUrl: url, apiKey: '', model: 'chosen' }, { messages: [], custom_exclude_body: 'temperature: true' })).rejects.toThrow('字段名列表');
  });

  it('uses the exact configured endpoint and profile identity while preserving ST messages and sampling', async () => {
    const messages = [{ role: 'system', content: '扮演' }, { role: 'user', content: '开门' }];
    const response = await sendCompletion({ apiUrl: `${url}/custom/completion?version=1`, apiKey: 'fixture-key', model: 'profile-model' }, {
      model: 'stale-model', messages, temperature: 0.6, max_tokens: 120,
      custom_url: 'https://wrong.invalid', proxy_password: 'must-not-leak', chat_completion_source: 'custom', user_name: '旅人', type: 'normal',
    });
    expect(response.ok).toBe(true);
    expect(received.path).toBe('/custom/completion?version=1');
    expect(received.authorization).toBe('Bearer fixture-key');
    expect(received.body).toEqual({ model: 'profile-model', messages, temperature: 0.6, max_tokens: 120 });
  });

  it('preserves tool messages and tool arguments without placing tool traces in any separate credentials store', async () => {
    const messages = [{ role: 'assistant', content: null, tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'search_memory', arguments: '{"query":"雨夜"}' } }] },
      { role: 'tool', tool_call_id: 'call-1', content: '事件原文' }];
    await sendCompletion({ apiUrl: `${url}/tools`, apiKey: '', model: 'tool-model' }, { messages, tools: [{ type: 'function', function: { name: 'read_memory', parameters: { type: 'object' } } }], tool_choice: 'auto' });
    expect(received.body.messages).toEqual(messages);
    expect(received.body.tool_choice).toBe('auto');
    expect(received.authorization).toBeUndefined();
  });

  it('passes the actual SSE and provider usage through to the original ST streaming processor', async () => {
    const response = await sendCompletion({ apiUrl: `${url}/stream`, apiKey: '', model: 'model' }, {
      messages: [{ role: 'user', content: '开门' }], stream: true, stream_options: { include_usage: true },
    });
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const stream = await response.text();
    expect(stream).toContain('雨夜');
    expect(stream).toContain('"cached_tokens":16');
    expect(stream).toContain('[DONE]');
  });

  it('preserves HTTP failure status and honors cancellation before starting a request', async () => {
    const profile = { apiUrl: `${url}/fail`, apiKey: '', model: 'model' };
    const response = await sendCompletion(profile, { messages: [] });
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: { message: '限流，请稍后再试' } });
    const controller = new AbortController(); controller.abort();
    await expect(sendCompletion(profile, { messages: [] }, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('applies custom YAML body changes before sending the actual provider request', async () => {
    await sendCompletion({ apiUrl: url + '/custom', apiKey: '', model: 'chosen' }, {
      messages: [{ role: 'user', content: '开门' }], temperature: 0.7, max_tokens: 50,
      custom_include_body: 'top_k: 40\nprovider_option:\n  enabled: true\nmodel: ignored',
      custom_exclude_body: '- temperature',
    });
    expect(received.body).toEqual({ model: 'chosen', messages: [{ role: 'user', content: '开门' }], max_tokens: 50,
      top_k: 40, provider_option: { enabled: true } });
  });

  it('rejects unsupported configured transformations instead of silently sending a different prompt', async () => {
    const profile = { apiUrl: url + '/custom', apiKey: '', model: 'chosen' };
    await sendCompletion(profile, { messages: [], custom_prompt_post_processing: 'strict' });
    expect(received.body.messages).toEqual([{ role: 'user', content: "Let's get started." }]);
    await expect(sendCompletion(profile, { messages: [], custom_include_body: '[broken' })).rejects.toThrow('YAML');
    await expect(sendCompletion(profile, { messages: [], custom_include_headers: 'Authorization: other-key' })).rejects.toThrow('连接配置');
  });
});

describe('provider envelope contract', () => {
  const contractProfile = { model: 'fixture', apiUrl: 'https://fixture.invalid/chat/completions', apiKey: '' };
  const prepare = (extra: Record<string, unknown>) => prepareCompletion(contractProfile, { messages: [{ role: 'user', content: 'Synthetic summary' }], ...extra }).body;

  it('maps ST schema value and default strictness to the custom provider envelope', () => {
    const value = { type: 'object', properties: { summary: { type: 'string' } } };
    expect(prepare({ json_schema: { name: 'summary', value } }).response_format).toEqual({ type: 'json_schema', json_schema: { name: 'summary', strict: true, schema: value } });
    expect(prepare({ json_schema: { name: 'summary', strict: false, value } }).response_format).toMatchObject({ json_schema: { strict: false } });
  });

  it('converts numeric ST logprobs before custom YAML overrides', () => {
    expect(prepare({ logprobs: 5 })).toMatchObject({ logprobs: true, top_logprobs: 5 });
    expect(prepare({ logprobs: 5, custom_include_body: 'logprobs: false\ntop_logprobs: 2' })).toMatchObject({ logprobs: false, top_logprobs: 2 });
    expect(prepare({ logprobs: true, top_logprobs: 3 })).toMatchObject({ logprobs: true, top_logprobs: 3 });
  });

  it('applies exclusions last, including the generated response format', () => {
    expect(prepare({ json_schema: { name: 'summary', value: {} }, custom_exclude_body: '- response_format' })).not.toHaveProperty('response_format');
  });
});

describe('native prompt post processing', () => {
  const postProfile = { apiUrl: 'https://fixture.invalid/completion', apiKey: '', model: 'test' };
  const prepare = (mode: string, messages: unknown[], extra = {}) => prepareCompletion(postProfile, {
    messages, custom_prompt_post_processing: mode, user_name: '旅人', char_name: '角色', ...extra,
  }).body.messages;

  it.each(['merge', 'claude', 'merge_tools'])('%s merges adjacent roles without changing source data', mode => {
    const messages = [{ role: 'system', content: 'a' }, { role: 'user', content: 'b' }, { role: 'user', content: 'c' }];
    expect(prepare(mode, messages)).toEqual([{ role: 'system', content: 'a' }, { role: 'user', content: 'b\n\nc' }]);
    expect(messages).toHaveLength(3);
  });
  it.each(['semi', 'semi_tools'])('%s moves later system messages to user', mode => {
    expect(prepare(mode, [{ role: 'system', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'system', content: 'c' }]))
      .toEqual([{ role: 'system', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }]);
  });
  it.each(['strict', 'strict_tools'])('%s inserts the initial user placeholder', mode => {
    expect(prepare(mode, [{ role: 'system', content: 'a' }, { role: 'assistant', content: 'b' }]))
      .toEqual([{ role: 'system', content: 'a' }, { role: 'user', content: "Let's get started." }, { role: 'assistant', content: 'b' }]);
  });
  it('single preserves speaker names in one user message', () => {
    expect(prepare('single', [{ role: 'system', content: 'a' }, { role: 'user', content: 'b' }, { role: 'assistant', content: 'c' }]))
      .toEqual([{ role: 'user', content: 'a\n\n旅人: b\n\n角色: c' }]);
  });
  it('preserves tool boundaries in tools modes and flattens them otherwise', () => {
    const messages = [{ role: 'assistant', content: null, tool_calls: [{ id: 'x' }] }, { role: 'tool', tool_call_id: 'x', content: 'result' }];
    expect(prepare('merge_tools', messages)).toEqual([{ ...messages[0], content: '' }, messages[1]]);
    expect(prepare('merge', messages)).toEqual([{ role: 'assistant', content: '' }, { role: 'user', content: 'result' }]);
  });
  it('keeps media and names in the merged multimodal message', () => {
    const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } };
    expect(prepare('merge', [{ role: 'user', content: [{ type: 'text', text: 'look' }, image] }, { role: 'user', content: 'reply', name: '旅人' }]))
      .toEqual([{ role: 'user', content: [{ type: 'text', text: 'look' }, image, { type: 'text', text: '旅人: reply' }] }]);
  });
  it('converts named examples without duplicating speaker prefixes', () => {
    expect(prepare('merge', [{ role: 'system', name: 'example_user', content: '旅人: b' }, { role: 'system', name: 'example_assistant', content: 'c' }]))
      .toEqual([{ role: 'system', content: '旅人: b\n\n角色: c' }]);
  });
});

describe('Tavern tokenizer boundary and token count cache', () => {
  it('encodes known cl100k tokens and decodes Unicode and literal special-token text', () => {
    expect(tokenizeTavern('/api/tokenizers/openai/encode?model=gpt-4', { text: 'Hello world' }))
      .toMatchObject({ count: 2, ids: [9906, 1917] });
    const text = '雨夜，店门开了。<|endoftext|>';
    const encoded = tokenizeTavern('/api/tokenizers/openai/encode?model=gpt-4o', { text });
    expect(tokenizeTavern('/api/tokenizers/openai/decode?model=gpt-4o', { ids: encoded.ids }).text).toBe(text);
  });

  it('matches the upstream OpenAI message framing contract, including batch and names', () => {
    const message = { role: 'user', content: 'Hello world' };
    expect(tokenizeTavern('/api/tokenizers/openai/count?model=gpt-4', [message]).token_count).toBe(9);
    expect(tokenizeTavern('/api/tokenizers/openai/count-batch?model=gpt-4', [message, { ...message, name: 'Alice' }]).token_counts)
      .toEqual([9, 11]);
  });

  it('counts cumulative prefixes and fills the remaining results once ST’s text threshold is reached', () => {
    const result = tokenizeTavern('/api/tokenizers/openai/count-prefix-batch?model=gpt-4', {
      base: 'Hello', suffixes: [' world', ' again', '!'], stop_at: 8,
    });
    expect(result.token_counts).toEqual([9, 9, 9]);
  });

  it('labels the fallback as an estimate and rejects unsupported tokenizer routes', () => {
    expect(tokenizeTavern('/api/tokenizers/openai/count?model=custom-model', [{ role: 'user', content: 'hello' }]))
      .toMatchObject({ estimated: true, encoding: 'o200k_base' });
    expect(() => tokenizeTavern('/api/tokenizers/llama/encode', { text: 'hello' })).toThrow('分词器');
    expect(() => tokenizeTavern('/api/tokenizers/openai/decode', { ids: [-1] })).toThrow();
  });

  it('reuses exact counts including zero, recalculates edits, and releases on clear', () => {
    const encode = vi.fn((text: string) => text.length);
    const cache = createTokenCountCache(encode);
    expect(cache.count('')).toBe(0); expect(cache.count('')).toBe(0);
    expect(cache.count('正文')).toBe(2); expect(cache.count('正文')).toBe(2);
    expect(cache.count('正文。')).toBe(3);
    expect(encode).toHaveBeenCalledTimes(3);
    cache.clear(); cache.count('正文'); expect(encode).toHaveBeenCalledTimes(4);
  });

  it('evicts least recently used text by both character and entry limits, bypassing oversized input', () => {
    const encode = vi.fn((text: string) => text.length);
    const cache = createTokenCountCache(encode, 5, 2);
    cache.count('aa'); cache.count('bb'); cache.count('aa'); cache.count('ccc');
    encode.mockClear(); cache.count('aa'); expect(encode).not.toHaveBeenCalled();
    cache.count('bb'); expect(encode).toHaveBeenCalledTimes(1);
    cache.count('123456'); cache.count('123456'); expect(encode).toHaveBeenCalledTimes(3);
    const small = createTokenCountCache(encode, 100, 1);
    small.count('a'); small.count('b'); encode.mockClear(); small.count('a');
    expect(encode).toHaveBeenCalledOnce();
  });
});
