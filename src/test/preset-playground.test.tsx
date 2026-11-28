import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PresetPlayground } from '@/components/preset/PresetPlayground';
import { buildPresetPlaygroundRequest, selectPlaygroundWorldEntries } from '@/lib/preset-playground';
import { streamPresetPlayground } from '@/lib/preset-playground-stream';
import { parsePreset } from '@/lib/preset-parser';
import { prepareCompletion } from '@/lib/roleplay/provider';
import { createMemFs } from '@/lib/vault/fs';
import { createVault } from '@/lib/vault/vault-backend';
import { setActiveVault } from '@/lib/vault/active';
import { persistProfiles } from '@/components/ai-tools/api-profiles';
import { DEFAULT_ENTRY, type WorldBook, type WorldBookItem } from '@/types/worldbook';
import type { PresetItem } from '@/types/preset';
import type { ArchiveCharacter } from '@/types/archive';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('temporary preset prompt pipeline', () => {
  const preset = parsePreset({
    temperature: 0.42, top_p: 0.9, openai_max_tokens: 350, custom_prompt_post_processing: 'merge',
    prompts: [
      { identifier: 'main', role: 'system', content: '主预设 {{char}} 对 {{user}}。{{setvar::style::简洁}}' },
      ...['worldInfoBefore', 'charDescription', 'charPersonality', 'scenario', 'dialogueExamples', 'worldInfoAfter', 'chatHistory'].map((identifier) => ({ identifier, marker: true })),
      { identifier: 'depth', role: 'system', content: '深度提示 {{getvar::style}}', injection_position: 1, injection_depth: 0 },
      { identifier: 'off-depth', role: 'system', content: '禁用绝对注入', injection_position: 1, injection_depth: 0 },
      { identifier: 'post', role: 'system', content: '末尾风格 {{getvar::style}}' },
    ],
    prompt_order: [{ character_id: 100000, order: ['main', 'worldInfoBefore', 'charDescription', 'charPersonality', 'scenario', 'dialogueExamples', 'worldInfoAfter', 'chatHistory', 'depth', 'off-depth', 'post'].map((identifier) => ({ identifier, enabled: identifier !== 'off-depth' })) }],
  });
  const character = { name: '林', description: '住在港城', personality: '直率', scenario: '正在码头', mes_example: '{{char}}: 范例应答' };
  const worldbook: WorldBook = {
    entries: {
      '1': { ...DEFAULT_ENTRY, uid: 1, constant: true, position: 0, content: '世界常驻信息' },
      '2': { ...DEFAULT_ENTRY, uid: 2, key: ['港城'], keysecondary: ['码头'], position: 1, content: '港城关键词信息' },
      '3': { ...DEFAULT_ENTRY, uid: 3, key: ['荒漠'], content: '未命中内容' },
      '4': { ...DEFAULT_ENTRY, uid: 4, constant: true, enabled: false, content: '禁用世界书' },
      '5': { ...DEFAULT_ENTRY, uid: 5, constant: true, position: 6, depth: 0, role: 1, content: '深度世界信息' },
    },
  };

  it('uses native ST completion group 100001 even when legacy group 100000 is empty', () => {
    const p = parsePreset({
      prompts: [{ identifier: 'main', role: 'system', content: 'NATIVE_COMPLETION_PROMPT' }, { identifier: 'chatHistory', marker: true }],
      prompt_order: [{ character_id: 100000, order: [] }, { character_id: 100001, order: [{ identifier: 'main', enabled: true }, { identifier: 'chatHistory', enabled: true }] }],
    });
    const built = buildPresetPlaygroundRequest({ preset: p, messages: [{ role: 'user', content: '继续' }] });
    expect(JSON.stringify(built.messages)).toContain('NATIVE_COMPLETION_PROMPT');
    expect(built.messages.at(-1)?.content).toBe('继续');
  });

  it.each(['openai_responses', 'claude_messages', 'gemini_interactions'])('uses matching custom %s source entry and preserves inactive source YAML', (format) => {
    const raw = {
      prompts: [], prompt_order: [], chat_completion_source: 'custom', custom_api_format: format, additional_parameters_migration_version: 1,
      custom_exclude_body: 'invalid legacy scalar',
      additional_parameters_by_source: { custom: { include_body: 'stream: false' }, [`custom_${format}`]: { include_body: 'top_k: 17', exclude_body: '', include_headers: 'X-Request: fixture' } },
    };
    const parsed = parsePreset(raw);
    const before = structuredClone(parsed);
    const built = buildPresetPlaygroundRequest({ preset: parsed, messages: [{ role: 'user', content: 'hello' }] });
    const prepared = prepareCompletion({ apiUrl: 'https://example.invalid/v1/chat/completions', model: 'test', apiKey: '' }, built.request);
    expect(prepared.body).toMatchObject({ top_k: 17, stream: true });
    expect(prepared.headers).toMatchObject({ 'X-Request': 'fixture' });
    expect(parsed).toEqual(before);
  });

  it('uses ST source parameters instead of dormant legacy YAML after migration', () => {
    const input = parsePreset({
      ...JSON.parse(JSON.stringify(preset.originalData)), prompts: [], prompt_order: [],
      chat_completion_source: 'custom', additional_parameters_migration_version: 1,
      custom_exclude_body: '{}', custom_include_body: 'stream: false',
      additional_parameters_by_source: { custom: { include_body: 'top_k: 24', exclude_body: '- temperature', include_headers: '' } },
    });
    const built = buildPresetPlaygroundRequest({ preset: input, messages: [{ role: 'user', content: 'hello' }] });
    const result = prepareCompletion({ apiUrl: 'https://example.invalid/v1/chat/completions', model: 'test', apiKey: '' }, built.request);
    expect(result.body.top_k).toBe(24);
    expect(result.body.temperature).toBeUndefined();
    expect(result.body.stream).toBe(true);
  });

  it('uses enabled order, card markers, local variables, keyword world info and depth without changing assets', () => {
    const before = structuredClone({ preset, character, worldbook });
    const built = buildPresetPlaygroundRequest({ preset, character, worldbook, userName: '旅人', messages: [{ role: 'user', content: '去港城码头' }] });
    const content = built.messages.map((message) => message.content).join('\n');
    for (const text of ['主预设 林 对 旅人', '住在港城', '直率', '正在码头', '林: 范例应答', '世界常驻信息', '港城关键词信息', '深度世界信息', '深度提示 简洁', '末尾风格 简洁']) expect(content).toContain(text);
    for (const text of ['禁用绝对注入', '禁用世界书', '未命中内容', '{{getvar']) expect(content).not.toContain(text);
    expect(built.messages.at(-1)?.content).toBe('末尾风格 简洁');
    expect(built.messages.find((message) => message.content === '深度世界信息')?.role).toBe('user');
    expect(built.worldEntryCount).toBe(3);
    expect({ preset, character, worldbook }).toEqual(before);
    const prepared = prepareCompletion({ apiUrl: 'https://fixture.invalid/v1/chat/completions', apiKey: 'fixture', model: 'chosen-model' }, built.request);
    expect(prepared.body).toMatchObject({ model: 'chosen-model', temperature: 0.42, top_p: 0.9, max_tokens: 350, stream: true });
    expect(JSON.stringify(prepared.body.messages)).toContain('港城关键词信息');
    expect(prepared.body).not.toHaveProperty('prompts');
  });

  it('honors secondary keyword logic, scan depth, manual world modes, disabled markers, depth anchoring, and safe macro warnings', () => {
    const history = [{ role: 'user' as const, content: '港城码头' }, { role: 'assistant' as const, content: '回复' }];
    const book: WorldBook = { entries: { x: { ...DEFAULT_ENTRY, uid: 1, key: ['港城'], keysecondary: ['码头'], selectiveLogic: 2, content: '内容' } } };
    expect(selectPlaygroundWorldEntries(book, history, 'keywords')).toHaveLength(0);
    book.entries.x.selectiveLogic = 3;
    expect(selectPlaygroundWorldEntries(book, history, 'keywords')).toHaveLength(1);
    book.entries.x.scanDepth = 1;
    expect(selectPlaygroundWorldEntries(book, history, 'keywords')).toHaveLength(0);
    book.entries.x.scanDepth = 0;
    expect(selectPlaygroundWorldEntries(book, history, 'keywords')).toHaveLength(0);
    expect(selectPlaygroundWorldEntries(book, history, 'constant')).toHaveLength(0);
    expect(selectPlaygroundWorldEntries(book, history, 'all')).toHaveLength(1);

    const limited = parsePreset({ prompts: [{ identifier: 'main', content: 'Main' }], prompt_order: [{ character_id: 100000, order: [{ identifier: 'main', enabled: true }] }] });
    const builtLimited = buildPresetPlaygroundRequest({ preset: limited, character, worldbook, messages: [{ role: 'user', content: 'Hello' }] });
    expect(builtLimited.messages.at(-2)?.content).toBe('Hello');
    expect(builtLimited.warnings.join(' ')).toContain('未启用角色设定插槽');
    expect(builtLimited.warnings.join(' ')).toContain('世界书位置对应的预设插槽未启用');

    const injected = parsePreset({
      prompts: [
        { identifier: 'chatHistory', marker: true },
        { identifier: 'last', content: 'after history', injection_position: 1, injection_depth: 0 },
        { identifier: 'before', content: 'before latest user', injection_position: 1, injection_depth: 1 },
      ],
      prompt_order: [{ character_id: 100000, order: ['chatHistory', 'last', 'before'].map((identifier) => ({ identifier, enabled: true })) }],
    });
    expect(buildPresetPlaygroundRequest({ preset: injected, messages: [{ role: 'user', content: 'current user' }] }).messages.map((m) => m.content))
      .toEqual(['before latest user', 'current user', 'after history']);

    const scripted = parsePreset({
      prompts: [{ identifier: 'main', content: 'Hello {{script::run}}' }], prompt_order: [],
      extensions: { scripts: [{ type: 'script', name: 'script', content: 'throw new Error("must not execute")' }] },
    });
    const builtScripted = buildPresetPlaygroundRequest({ preset: scripted, messages: [{ role: 'user', content: 'Hi' }] });
    expect(builtScripted.warnings.join(' ')).toContain('不执行');
    expect(builtScripted.warnings.join(' ')).toContain('script');
    expect(JSON.stringify(builtScripted.messages)).not.toContain('must not execute');
  });
});

describe('preset playground SSE & JSON streaming', () => {
  const config = { apiUrl: 'https://fixture.invalid/v1/chat/completions', apiKey: 'fixture', model: 'fixture-model' };
  const request = { messages: [{ role: 'user' as const, content: 'fixture question' }], temperature: 0.4 };
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  it('sends real provider envelope, consumes split SSE deltas, and reports unfinished streams', async () => {
    const encoder = new TextEncoder();
    const fetcher = vi.fn(async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"你'));
        controller.enqueue(encoder.encode('好"}}]}\n\ndata: [DONE]\n\n'));
        controller.close();
      },
    }), { headers: { 'content-type': 'text/event-stream' } }));
    vi.stubGlobal('fetch', fetcher);
    const received = vi.fn();
    expect(await streamPresetPlayground(config, request, new AbortController().signal, received)).toBe('你好');
    expect(received).toHaveBeenCalledWith('你好');
    const [, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toMatchObject({ model: 'fixture-model', messages: request.messages, temperature: 0.4, stream: true });

    vi.stubGlobal('fetch', vi.fn(async () => new Response('data: {"choices":[{"delta":{"content":"半段"}}]}\n\n', { headers: { 'content-type': 'text/event-stream' } })));
    const partialReceived = vi.fn();
    await expect(streamPresetPlayground(config, request, new AbortController().signal, partialReceived)).rejects.toThrow('未完整结束');
    expect(partialReceived).toHaveBeenCalledWith('半段');
  });

  it.each(['complete answer', ''])('finishes a terminal SSE response without waiting for connection close (%j)', async (text) => {
    vi.useFakeTimers();
    const cancelled = vi.fn();
    const parent = new AbortController();
    const received = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`));
      },
      cancel: cancelled,
    }), { headers: { 'content-type': 'text/event-stream' } })));
    let result: { value: string } | { error: string } | undefined;
    const pending = streamPresetPlayground(config, request, parent.signal, received, { idleTimeoutMs: 100 })
      .then((value) => { result = { value }; }, (error: Error) => { result = { error: error.message }; });
    await vi.advanceTimersByTimeAsync(1);
    try {
      expect(result).toEqual(text ? { value: text } : { error: '回复未完整结束或模型返回空内容，可重试本轮。' });
      expect(cancelled).toHaveBeenCalledOnce();
      if (text) expect(received).toHaveBeenCalledWith(text);
    } finally {
      parent.abort();
      await pending;
    }
  });

  it('accepts non-streaming JSON replies and aborts/times out noncancellable or stalled transports', async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: '完整回复' }, finish_reason: 'stop' }] }), { headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetcher);
    const jsonReceived = vi.fn();
    expect(await streamPresetPlayground(config, { ...request, custom_include_body: 'stream: false' }, new AbortController().signal, jsonReceived)).toBe('完整回复');
    expect(JSON.parse(String((fetcher.mock.calls[0] as unknown as [string, RequestInit])[1].body)).stream).toBe(false);
    expect(jsonReceived).toHaveBeenCalledExactlyOnceWith('完整回复');

    let resolve!: (value: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((done) => { resolve = done; })));
    const controller = new AbortController();
    const abortReceived = vi.fn();
    const abortPending = streamPresetPlayground(config, request, controller.signal, abortReceived);
    controller.abort();
    await expect(abortPending).rejects.toMatchObject({ name: 'AbortError' });
    const abortCancelled = vi.fn();
    resolve(new Response(new ReadableStream({ cancel: abortCancelled }), { headers: { 'content-type': 'application/json' } }));
    await vi.waitFor(() => expect(abortCancelled).toHaveBeenCalledOnce());
    expect(abortReceived).not.toHaveBeenCalled();

    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
    const timeoutReceived = vi.fn();
    const timeoutPending = streamPresetPlayground(config, request, new AbortController().signal, timeoutReceived, { idleTimeoutMs: 100 });
    const rejected = expect(timeoutPending).rejects.toThrow('未返回数据');
    await vi.advanceTimersByTimeAsync(101);
    await rejected;
    expect(timeoutReceived).not.toHaveBeenCalled();
  });

  it('reports reasoning, resets idle timer on received data, and releases stalled responses', async () => {
    vi.useFakeTimers();
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const encoder = new TextEncoder();
    const cancelled = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream({ start(controller) { source = controller; }, cancel: cancelled }), { headers: { 'content-type': 'text/event-stream' } })));
    const reasoning = vi.fn();
    const received = vi.fn();
    const pending = streamPresetPlayground(config, request, new AbortController().signal, received, { idleTimeoutMs: 100, onReasoning: reasoning });
    const rejected = expect(pending).rejects.toThrow('未返回数据');
    await vi.advanceTimersByTimeAsync(80);
    source.enqueue(encoder.encode('data: {"choices":[{"delta":{"reasoning_content":"thinking"}}]}\n\n'));
    await vi.advanceTimersByTimeAsync(80);
    expect(reasoning).toHaveBeenCalledOnce();
    expect(cancelled).not.toHaveBeenCalled();
    source.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
    await vi.advanceTimersByTimeAsync(80);
    expect(received).toHaveBeenCalledWith('partial');
    expect(cancelled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(21);
    await rejected;
    expect(cancelled).toHaveBeenCalledOnce();
  });
});

describe('PresetPlayground UI workflow', () => {
  let root: Root | undefined;
  afterEach(async () => {
    if (root) await act(async () => root!.unmount());
    root = undefined;
    setActiveVault(null);
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const sseResponse = (content: string) => new Response(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === text)!;
  const textarea = () => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="试用消息"]')!;
  const fill = (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea(), value);
    textarea().dispatchEvent(new Event('input', { bubbles: true }));
  });
  const select = (label: string, value: string) => act(async () => {
    const el = document.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
    el.value = value;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const click = (text: string) => act(async () => button(text).click());
  const settle = (check: () => void) => vi.waitFor(async () => {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    check();
  });
  const render = (id = 'p1') => act(async () => root!.render(<MemoryRouter><PresetPlayground presetId={id} /></MemoryRouter>));

  async function fixture() {
    localStorage.clear();
    sessionStorage.clear();
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    const vault = createVault(createMemFs());
    setActiveVault(vault);
    persistProfiles([{ id: 'fixture-service', name: '测试服务', apiUrl: 'https://fixture.invalid/v1/chat/completions', apiKey: 'fixture-key', model: 'fixture-model' }], 'fixture-service');
    for (const id of ['p1', 'p2']) {
      await vault.repo<PresetItem>('presets').put({
        id, title: id, createdAt: 1, updatedAt: 2,
        preset: parsePreset({
          temperature: 0.31,
          prompts: [{ identifier: 'main', content: `启用预设 ${id} {{char}}/{{user}}` }, { identifier: 'off', content: '禁用预设块' }, ...['charDescription', 'worldInfoBefore', 'worldInfoAfter', 'chatHistory'].map((identifier) => ({ identifier, marker: true }))],
          prompt_order: [{ character_id: 100000, order: ['main', 'off', 'charDescription', 'worldInfoBefore', 'worldInfoAfter', 'chatHistory'].map((identifier) => ({ identifier, enabled: identifier !== 'off' })) }],
        }),
      });
    }
    await vault.repo<ArchiveCharacter>('characters').put({ id: 'c1', name: '阿林', card: { name: '阿林', description: '角色描述：港城守卫', first_mes: '你好，{{user}}' }, tags: [], status: '未开始', createdAt: 1, updatedAt: 2 });
    await vault.repo<WorldBookItem>('worldbooks').put({ id: 'w1', title: '港城世界书', worldbook: { entries: { '0': { ...DEFAULT_ENTRY, uid: 0, key: ['港城'], content: '港城世界条目' } } }, createdAt: 1, updatedAt: 2 });
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await render();
    await settle(() => expect(document.querySelector('select[aria-label="试用角色卡"] option[value="c1"]')).not.toBeNull());
    return vault;
  }

  it('only sends on action, compiles chosen assets into real request, and never persists trial history', async () => {
    const fetcher = vi.fn(async () => sseResponse('夹具回复'));
    vi.stubGlobal('fetch', fetcher);
    const vault = await fixture();
    const before = await Promise.all(['presets', 'characters', 'worldbooks', 'archiveStories'].map((store) => vault.repo(store as 'presets').list()));
    expect(fetcher).not.toHaveBeenCalled();
    await select('试用角色卡', 'c1');
    await select('试用世界书', 'w1');
    expect(fetcher).not.toHaveBeenCalled();
    await fill('请介绍港城');
    await click('发送');
    await settle(() => expect(document.querySelector('[role="log"]')?.textContent).toContain('夹具回复'));
    const [, options] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(String(options.body));
    expect(body).toMatchObject({ model: 'fixture-model', temperature: 0.31, stream: true });
    for (const text of ['启用预设 p1 阿林/你', '角色描述：港城守卫', '港城世界条目', '请介绍港城']) expect(JSON.stringify(body.messages)).toContain(text);
    expect(JSON.stringify(body.messages)).not.toContain('禁用预设块');
    expect(await Promise.all(['presets', 'characters', 'worldbooks', 'archiveStories'].map((store) => vault.repo(store as 'presets').list()))).toEqual(before);
    await click('清空');
    expect(document.querySelector('[role="log"]')?.textContent).not.toContain('夹具回复');
  });

  it('retries a failed turn without duplicating user message, stops cleanly, and aborts on version/vault switches', async () => {
    const retryFetcher = vi.fn()
      .mockResolvedValueOnce(new Response('{"error":{"message":"fixture unavailable"}}', { status: 503 }))
      .mockImplementationOnce(async () => sseResponse('重试成功'));
    vi.stubGlobal('fetch', retryFetcher);
    await fixture();
    await fill('一条问题');
    await click('发送');
    await settle(() => {
      const alert = document.querySelector('[role="alert"]')?.textContent ?? '';
      expect(alert).toContain('HTTP 503');
      expect(alert).not.toContain('fixture unavailable');
    });
    await click('重试本轮');
    await settle(() => expect(document.querySelector('[role="log"]')?.textContent).toContain('重试成功'));
    expect(JSON.parse(String((retryFetcher.mock.calls[1][1] as RequestInit).body)).messages.filter((m: { role: string }) => m.role === 'user')).toHaveLength(1);

    await act(async () => root!.unmount());
    root = undefined;
    document.body.innerHTML = '';

    let release!: (value: Response) => void;
    let signal: AbortSignal | undefined;
    const switchFetcher = vi.fn((_url: string, options: RequestInit) => {
      signal = options.signal as AbortSignal;
      return new Promise<Response>((resolve) => { release = resolve; });
    });
    vi.stubGlobal('fetch', switchFetcher);
    await fixture();
    await fill('旧版本问题');
    await click('发送');
    await settle(() => expect(switchFetcher).toHaveBeenCalledOnce());
    await render('p2');
    expect(signal?.aborted).toBe(true);
    await act(async () => { release(sseResponse('旧响应不得混入')); });
    expect(document.querySelector('[role="log"]')?.textContent).not.toContain('旧响应不得混入');
    expect(textarea().value).toBe('');

    await fill('新版本问题');
    await click('发送');
    await settle(() => expect(switchFetcher).toHaveBeenCalledTimes(2));
    await click('停止');
    expect(button('重试本轮')).toBeEnabled();
    expect(textarea()).toBeEnabled();
    await act(async () => { release(sseResponse('不接受的后到回复')); });
    expect(document.querySelector('[role="log"]')?.textContent).not.toContain('不接受的后到回复');

    await fill('切库测试');
    await click('发送');
    await settle(() => expect(switchFetcher).toHaveBeenCalledTimes(3));
    await act(async () => setActiveVault(createVault(createMemFs())));
    expect(signal?.aborted).toBe(true);
    await act(async () => { release(sseResponse('旧资料库回复')); });
    expect(document.querySelector('[role="log"]')?.textContent).not.toContain('旧资料库回复');
  });
});
