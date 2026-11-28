import { afterEach, describe, expect, it, vi } from 'vitest';
import { encode } from 'gpt-tokenizer/encoding/o200k_base';
import { createAgentRuntime } from '@/lib/roleplay/agent-runtime';
import { runToolAgent } from '@/lib/roleplay/tool-agent';
import { createContextLedger } from '@/lib/roleplay/context-ledger';
import { createMemFs } from '@/lib/vault/fs';
import { createVault } from '@/lib/vault/vault-backend';
import { setActiveVault } from '@/lib/vault/active';
import { buildStoryFromSession, saveArchiveStory, updateArchiveStory } from '@/lib/archive-db';
import { getCurrentRepo } from '@/lib/repo';
import type { ArchiveStory } from '@/types/archive';
import type { ChatSession } from '@/types/chat';
import { prepareCompletion } from '@/lib/roleplay/provider';
import { createRuntimeStore, type RuntimeStore } from '@/lib/roleplay/runtime-store';
import { sourceRefs } from '@/lib/roleplay/fingerprint';

afterEach(() => {
  setActiveVault(null);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function runtimeFixture() {
  setActiveVault(createVault(createMemFs()));
  const story = buildStoryFromSession({ id: 's', title: '故事', createdAt: 1, user: { name: '我' }, character: { name: '林' },
    messages: [{ id: 'u', role: 'user', content: '开门' }] });
  await saveArchiveStory(story);
  const store = createRuntimeStore(story.id);
  const runtimeOptions: Parameters<typeof createAgentRuntime>[0] = { storyId: story.id, branchId: null, store,
    stories: getCurrentRepo<ArchiveStory>('archiveStories'), toolProfile: () => ({ model: 'tool', apiUrl: 'https://tool.invalid', apiKey: '' }),
    worldResources: async () => [], isCurrent: () => true };
  const runtime = createAgentRuntime(runtimeOptions);
  await runtime.configure({ mode: 'agent', memoryOwner: 'native-agent' });
  vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
    const request = JSON.parse(init.body);
    const name = request.tools.at(-1).function.name;
    const args = name === 'submit_context' ? { references: [], reminders: [] }
      : { changes: [{ path: 'state.md', body: '事实：门已打开。\n地点：书店。' }], worldbookVersions: [] };
    return new Response(JSON.stringify({ choices: [{ message: { tool_calls: [{ id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] }));
  }));
  const prepared = prepareCompletion({ model: 'main', apiUrl: 'https://main.invalid', apiKey: '' }, { messages: [{ role: 'user', content: '开门' }] });
  return { story, store, runtime, prepared, runtimeOptions };
}

async function persistReply(f: Awaited<ReturnType<typeof runtimeFixture>>) {
  const turn = await f.runtime.prepare(f.prepared, f.story.session, []);
  await f.runtime.finish(turn.turnId, { status: 'succeeded', content: '门已打开。' });
  const session = { ...f.story.session, messages: [...f.story.session.messages, { id: 'a', role: 'assistant' as const, content: '门已打开。',
    rawData: { extra: { ste_runtime: { turnId: turn.turnId, candidateId: 'a:main' } } } }] };
  await updateArchiveStory(f.story.id, () => ({ session }));
  await f.runtime.afterCommit({ storyId: f.story.id, branchId: null, previous: f.story.session, session });
  await f.runtime.flush();
  return turn;
}

describe('agent runtime lifecycle and memory barriers', () => {
  it('runs memory only after a successful matched candidate is persisted, and enforces one memory owner', async () => {
    const f = await runtimeFixture();
    await expect(f.runtime.configure({ mode: 'agent', memoryOwner: 'baibai' })).rejects.toThrow(/维护/);
    await f.runtime.configure({ mode: 'classic', memoryOwner: 'baibai' });
    expect(await f.runtime.configuration()).toEqual({ mode: 'classic', memoryOwner: 'baibai' });
    await f.runtime.configure({ mode: 'agent', memoryOwner: 'native-agent' });

    const turn = await f.runtime.prepare(f.prepared, f.story.session, []);
    await f.runtime.finish(turn.turnId, { status: 'succeeded', content: '门已打开。' });
    const session = { ...f.story.session, messages: [...f.story.session.messages, { id: 'a', role: 'assistant' as const, content: '门已打开。',
      rawData: { extra: { ste_runtime: { turnId: turn.turnId, candidateId: 'a:main' } } } }] };
    const commit = { storyId: f.story.id, branchId: null, previous: f.story.session, session };
    await f.runtime.afterCommit(commit);
    await f.runtime.flush();
    expect(await f.store.read('memory/main/state.md')).toBeNull();
    await updateArchiveStory(f.story.id, () => ({ session }));
    await f.runtime.afterCommit(commit);
    await f.runtime.flush();
    expect(await f.store.read('memory/main/state.md')).toContain('门已打开');
    expect(f.runtime.status().phase).toBe('idle');
  });

  it('never writes factual memory for cancelled or edited prose carrying a prior completion identity', async () => {
    const f = await runtimeFixture();
    const cancelled = await f.runtime.prepare(f.prepared, f.story.session, []);
    await f.runtime.finish(cancelled.turnId, { status: 'cancelled', content: '半截' });
    const cancelledSession = { ...f.story.session, messages: [...f.story.session.messages, { id: 'a', role: 'assistant' as const, content: '半截',
      rawData: { extra: { ste_runtime: { turnId: cancelled.turnId, candidateId: 'a:main' } } } }] };
    await updateArchiveStory(f.story.id, () => ({ session: cancelledSession }));
    await f.runtime.afterCommit({ storyId: f.story.id, branchId: null, previous: f.story.session, session: cancelledSession });
    await f.runtime.flush();
    expect(await f.store.read('memory/main/state.md')).toBeNull();

    const edited = await f.runtime.prepare(f.prepared, f.story.session, []);
    await f.runtime.finish(edited.turnId, { status: 'succeeded', content: '门已打开。' });
    const editedSession = { ...f.story.session, messages: [...f.story.session.messages, { id: 'a', role: 'assistant' as const, content: '门从未打开。',
      rawData: { extra: { ste_runtime: { turnId: edited.turnId, candidateId: 'a:main' } } } }] };
    await updateArchiveStory(f.story.id, () => ({ session: editedSession }));
    await f.runtime.resume(true); await f.runtime.flush();
    expect(await f.store.read('memory/main/state.md')).toBeNull();
  });

  it('limits recovered maintenance to completed candidate and validates canonical candidate receipts', async () => {
    const f = await runtimeFixture();
    const turn = await f.runtime.prepare(f.prepared, f.story.session, []);
    await f.runtime.finish(turn.turnId, { status: 'succeeded', content: '门已打开。' });
    const session = { ...f.story.session, messages: [...f.story.session.messages,
      { id: 'a', role: 'assistant' as const, content: '门已打开。', rawData: { extra: { ste_runtime: { turnId: turn.turnId, candidateId: 'a:main' } } } },
      { id: 'u2', role: 'user' as const, content: '这个后续请求不是已完成剧情' },
      { id: 'partial', role: 'assistant' as const, content: '取消尾部不得出现在维护输入' }] };
    await updateArchiveStory(f.story.id, () => ({ session }));
    await f.runtime.resume(true); await f.runtime.flush();
    const maintenance = vi.mocked(fetch).mock.calls.map(call => JSON.parse(String(call[1]?.body)))
      .find(request => request.tools.at(-1).function.name === 'submit_memory');
    expect(JSON.stringify(maintenance)).not.toContain('取消尾部不得');
    expect(JSON.stringify(maintenance)).not.toContain('这个后续请求');

    const g = await runtimeFixture();
    const rTurn = await g.runtime.prepare(g.prepared, g.story.session, []);
    await g.runtime.finish(rTurn.turnId, { status: 'succeeded', content: '  门已打开。  ' });
    await g.runtime.confirmCandidate(rTurn.turnId, { messageId: 'a', candidateId: 'a:main', content: '门已打开。' });
    await expect(g.runtime.confirmCandidate(rTurn.turnId, { messageId: 'a', candidateId: 'a:main', content: '后来编辑' })).rejects.toThrow(/已登记/);
    await g.runtime.finish(rTurn.turnId, { status: 'cancelled', content: '  门已打开。  ' });
    const gSession = { ...g.story.session, messages: [...g.story.session.messages, { id: 'a', role: 'assistant' as const, content: '门已打开。',
      rawData: { extra: { ste_runtime: { turnId: rTurn.turnId, candidateId: 'a:main' } } } }] };
    await updateArchiveStory(g.story.id, () => ({ session: gSession }));
    await g.runtime.afterCommit({ storyId: g.story.id, branchId: null, previous: g.story.session, session: gSession });
    await g.runtime.resume(true); await g.runtime.flush();
    expect(await g.store.read('memory/main/state.md')).toBeNull();
    expect((await g.runtime.ledger.read(rTurn.turnId)).status).toBe('cancelled');
  });

  it('cancels a send waiting for maintenance without cancelling the already saved turn', async () => {
    const f = await runtimeFixture();
    const initialFetch = vi.mocked(fetch).getMockImplementation()!;
    let startMemory!: () => void, releaseMemory!: (response: Response) => void;
    const started = new Promise<void>(resolve => { startMemory = resolve; });
    const response = new Promise<Response>(resolve => { releaseMemory = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (url, options) => {
      if (JSON.parse(String(options?.body)).tools.at(-1).function.name === 'submit_memory') { startMemory(); return response; }
      return initialFetch(url, options);
    }));
    const turn = await f.runtime.prepare(f.prepared, f.story.session, []);
    await f.runtime.finish(turn.turnId, { status: 'succeeded', content: '门已打开。' });
    const session = { ...f.story.session, messages: [...f.story.session.messages, { id: 'a', role: 'assistant' as const, content: '门已打开。',
      rawData: { extra: { ste_runtime: { turnId: turn.turnId, candidateId: 'a:main' } } } }] };
    await updateArchiveStory(f.story.id, () => ({ session }));
    await f.runtime.afterCommit({ storyId: f.story.id, branchId: null, previous: f.story.session, session });
    await started;
    const controller = new AbortController();
    let outcome: unknown;
    const next = f.runtime.prepare(f.prepared, session, [], controller.signal).then(value => { outcome = value; }, error => { outcome = error; });
    controller.abort();
    try {
      await vi.waitFor(() => expect(outcome).toMatchObject({ name: 'AbortError' }), { timeout: 100, interval: 5 });
    } finally {
      releaseMemory(new Response(JSON.stringify({ choices: [{ message: { tool_calls: [{ id: 'done', type: 'function',
        function: { name: 'submit_memory', arguments: JSON.stringify({ changes: [], worldbookVersions: [] }) } }] } }] })));
      await f.runtime.flush(); await next; f.runtime.close();
    }
    expect(f.runtime.status().phase).toBe('idle');
  });

  it.each([false, true])('replans an invalidated memory proposal preserving manual files (reopen=%s)', async reopen => {
    const f = await runtimeFixture();
    const initialFetch = vi.mocked(fetch).getMockImplementation()!;
    const requests: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url, options) => {
      if (JSON.parse(String(options?.body)).tools.at(-1).function.name !== 'submit_memory') return initialFetch(url, options);
      requests.push(String(options?.body));
      if (requests.length === 1) {
        await f.store.write('memory/main/state.md', '用户刚写下的笔记，不能覆盖。');
        return initialFetch(url, options);
      }
      return new Response(JSON.stringify({ choices: [{ message: { tool_calls: [{ id: 'fresh', type: 'function', function: {
        name: 'submit_memory', arguments: JSON.stringify({ changes: [{ path: 'events/entry.md', body: '已保存的开门事件。' }], worldbookVersions: [] }),
      } }] } }] }));
    }));
    await persistReply(f);
    expect(f.runtime.status().phase).toBe('memory-pending');
    if (reopen) { f.runtime.close(); f.runtime = createAgentRuntime(f.runtimeOptions); }
    await f.runtime.resume(true); await f.runtime.flush();
    expect(f.runtime.status().phase).toBe('idle');
    expect(requests).toHaveLength(2);
    expect(await f.store.read('memory/main/state.md')).toBe('用户刚写下的笔记，不能覆盖。');
    expect(await f.store.read('memory/main/events/entry.md')).toContain('已保存的开门事件');
  });

  it('replays a committed memory transaction after a transient receipt failure without generating it again', async () => {
    const f = await runtimeFixture();
    const write = f.store.write.bind(f.store);
    let fail = true;
    f.store.write = async (path, text) => {
      if (fail && path.includes('/maintenance/') && JSON.parse(text).status === 'committed') throw new Error('临时写入失败');
      return write(path, text);
    };
    await persistReply(f);
    expect(f.runtime.status().phase).toBe('memory-pending');
    const before = await f.store.read('memory/main/state.md');
    fail = false;
    await f.runtime.resume(true); await f.runtime.flush();
    expect(f.runtime.status().phase).toBe('idle');
    expect(await f.store.read('memory/main/state.md')).toBe(before);
    expect(vi.mocked(fetch).mock.calls.filter(call => JSON.parse(String(call[1]?.body)).tools.at(-1).function.name === 'submit_memory')).toHaveLength(1);
  });
});

describe('agent runtime source invalidation and future exclusion', () => {
  async function sourceFixture() {
    setActiveVault(createVault(createMemFs()));
    const story = buildStoryFromSession({ id: 's', title: '故事', createdAt: 1, user: { name: '我' }, character: { name: '林' },
      messages: [{ id: 'u', role: 'user', content: '开门' }] });
    await saveArchiveStory(story);
    const runtime = createAgentRuntime({ storyId: story.id, branchId: null, store: createRuntimeStore(story.id),
      stories: getCurrentRepo<ArchiveStory>('archiveStories'), toolProfile: () => ({ model: 'tool', apiUrl: 'https://tool.invalid', apiKey: '' }),
      worldResources: async () => [], isCurrent: () => true });
    await runtime.configure({ mode: 'agent', memoryOwner: 'native-agent' });
    const memoryRequests: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body));
      let name = request.tools.at(-1).function.name;
      let args: unknown = { references: [], reminders: [] };
      if (name === 'submit_memory') {
        memoryRequests.push(JSON.stringify(request));
        const input = JSON.parse(request.messages[1].content);
        if (input.availableIndex.includes('memory:state.md') && !request.messages.some((m: { role: string }) => m.role === 'tool')) {
          name = 'read_source'; args = { id: 'memory:state.md', offset: 0 };
        } else {
          args = { changes: [{ path: 'state.md', body: input.recentMessages.at(-1).content }], worldbookVersions: [] };
        }
      }
      return new Response(JSON.stringify({ choices: [{ message: { tool_calls: [{ id: 'call', type: 'function',
        function: { name, arguments: JSON.stringify(args) } }] } }] }));
    }));
    const prepared = prepareCompletion({ model: 'main', apiUrl: 'https://main.invalid', apiKey: '' }, { messages: [{ role: 'user', content: '开门' }] });
    async function completed(id: string, content: string): Promise<ChatSession> {
      const turn = await runtime.prepare(prepared, story.session, []);
      await runtime.finish(turn.turnId, { status: 'succeeded', content });
      return { ...story.session, messages: [...story.session.messages, { id, role: 'assistant', content,
        rawData: { extra: { ste_runtime: { turnId: turn.turnId, candidateId: `candidate:${turn.turnId}` } } } }] };
    }
    async function adopt(session: ChatSession) {
      await updateArchiveStory(story.id, () => ({ session }));
      await runtime.afterCommit({ storyId: story.id, branchId: null, previous: story.session, session });
      await runtime.flush();
    }
    return { story, runtime, completed, adopt, memoryRequests };
  }

  it('rebuilds an existing memory after its original source message is deleted', async () => {
    const f = await sourceFixture();
    await f.adopt(await f.completed('a1', '旧剧情：门已打开。'));
    await updateArchiveStory(f.story.id, () => ({ session: f.story.session }));
    expect((await f.runtime.memory.read('state.md'))?.status).toBe('invalidated');
    f.memoryRequests.length = 0;
    await f.adopt(await f.completed('a2', '新剧情：门仍然紧闭。'));
    expect(await f.runtime.memory.read('state.md')).toMatchObject({ body: '新剧情：门仍然紧闭。', status: 'active', revision: 2 });
    expect(f.memoryRequests.join('\n')).toContain('旧剧情：门已打开。');
  });

  it.each([false, true])('excludes memory sourced after the recovered reply even when invalidated=%s', async invalidated => {
    const f = await sourceFixture();
    const completed = await f.completed('a1', '本轮已完成剧情');
    const later: ChatSession = { ...completed, messages: [...completed.messages, { id: 'later', role: 'assistant', content: '后续回复' }] };
    await updateArchiveStory(f.story.id, () => ({ session: later }));
    await f.runtime.memory.commit({ operationId: 'future-memory', sourceRefs: [sourceRefs(later).at(-1)!],
      changes: [{ path: 'future.md', body: 'FUTURE_MEMORY_MUST_NOT_LEAK', expectedDigest: null }] });
    if (invalidated) {
      await updateArchiveStory(f.story.id, () => ({ session: { ...later, messages: later.messages.map(m =>
        m.id === 'later' ? { ...m, content: '已修改后续回复' } : m) } }));
    }
    await f.runtime.resume(true); await f.runtime.flush();
    expect(f.memoryRequests.join('\n')).not.toContain('FUTURE_MEMORY_MUST_NOT_LEAK');
    expect((await f.runtime.memory.read('state.md'))?.body).toBe('本轮已完成剧情');
  });
});

describe('tool agent loop and context ledger', () => {
  const toolSession: ChatSession = { id: 's', title: '书店', createdAt: 1, user: { name: '旅人' }, character: { name: '林' },
    messages: Array.from({ length: 50 }, (_, i) => ({ id: `m${i}`, role: i % 2 ? 'assistant' as const : 'user' as const, content: i === 0 ? 'ONLY_IN_OLD_HISTORY' : `本轮消息${i}` })) };
  const toolProfile = { model: 'tools', apiUrl: 'https://tools.invalid/full-endpoint', apiKey: '' };
  const calls = (name: string, args: unknown, id = 'c') => new Response(JSON.stringify({
    choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }],
  }), { headers: { 'Content-Type': 'application/json' } });

  it('searches and reads verified lore, requires reading existing memory before replacing, and rejects invented sources', async () => {
    const requests: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url, options) => {
      requests.push(JSON.parse(options.body));
      if (requests.length === 1) return calls('search_sources', { query: '北门', kind: 'worldbook' });
      if (requests.length === 2) return calls('read_source', { id: 'world:1', offset: 0 });
      return calls('submit_context', { references: ['r1'], reminders: ['保持第三人称，不替旅人作决定。'] });
    }));
    const result = await runToolAgent({ phase: 'context', profile: toolProfile, session: toolSession,
      resources: [{ id: 'world:1', kind: 'worldbook', label: '书店北门', keywords: ['北门'], content: '北门只能从里侧打开。' }] });
    expect(JSON.stringify(requests[0])).not.toContain('ONLY_IN_OLD_HISTORY');
    expect(result.supplement).toContain('北门只能从里侧打开。');
    expect(result.references).toMatchObject([{ resourceId: 'world:1', text: '北门只能从里侧打开。' }]);

    vi.stubGlobal('fetch', vi.fn(async () => calls('submit_context', { references: ['invented'], reminders: [] })));
    await expect(runToolAgent({ phase: 'context', profile: toolProfile, session: toolSession, resources: [], maxRounds: 3 })).rejects.toThrow(/工具|资料/);

    let n = 0;
    vi.stubGlobal('fetch', vi.fn(async () => ++n === 1 ? calls('read_source', { id: 'memory:state.md', offset: 0 })
      : calls('submit_memory', { changes: [{ path: 'state.md', body: '屋内。\n已发生：旅人进门。' }], worldbookVersions: [] })));
    const mem = await runToolAgent({ phase: 'memory', profile: toolProfile, session: toolSession,
      resources: [{ id: 'memory:state.md', kind: 'memory', label: 'state.md', content: '门外', digest: 'a'.repeat(64), owner: 'agent' }] });
    expect(mem.changes).toEqual([{ path: 'state.md', body: '屋内。\n已发生：旅人进门。', expectedDigest: 'a'.repeat(64) }]);
  });

  it('pages mixed rare-CJK and emoji multibyte source text within token budget without splitting surrogates', async () => {
    const content = `A${'龘'.repeat(700)}${'🧭'.repeat(600)}终`;
    const resource = { id: 'world:unicode', kind: 'worldbook' as const, label: '原文', content };
    const excerpts: { offset: number; text: string; nextOffset: number | null }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url, options) => {
      const request = JSON.parse(options.body);
      const observation = request.messages.filter((m: { role: string }) => m.role === 'tool').at(-1);
      if (!observation) return calls('read_source', { id: resource.id, offset: 0 });
      const excerpt = JSON.parse(observation.content);
      excerpts.push(excerpt);
      return excerpt.nextOffset === null
        ? calls('submit_context', { references: [], reminders: [] })
        : calls('read_source', { id: resource.id, offset: excerpt.nextOffset });
    }));
    await runToolAgent({ phase: 'context', profile: toolProfile, session: { ...toolSession, messages: [] }, resources: [resource] });
    expect(excerpts.length).toBeGreaterThan(1);
    let offset = 0;
    for (const excerpt of excerpts) {
      expect(excerpt.offset).toBe(offset);
      expect(excerpt.text).not.toContain('\uFFFD');
      expect(encode(excerpt.text).length).toBeLessThanOrEqual(1200);
      expect([...excerpt.text].every(char => !(char.length === 1 && /[\uD800-\uDFFF]/u.test(char)))).toBe(true);
      offset += excerpt.text.length;
      expect(excerpt.nextOffset).toBe(offset < content.length ? offset : null);
    }
    expect(excerpts.map(e => e.text).join('')).toBe(content);
  });

  it.each(['request', 'body'] as const)('honors cancellation and bounds stalled tool %s deadlines', async phase => {
    const controller = new AbortController(); controller.abort();
    await expect(runToolAgent({ phase: 'context', profile: toolProfile, session: toolSession, resources: [], signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });

    vi.useFakeTimers();
    let transportSignal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn((_url, options) => {
      transportSignal = options.signal;
      return phase === 'request' ? new Promise(() => {}) : Promise.resolve(new Response(new ReadableStream({ start() {} })));
    }));
    const outcome = runToolAgent({ phase: 'context', profile: toolProfile, session: toolSession, resources: [] }).then(() => 'succeeded', error => error);
    await vi.advanceTimersByTimeAsync(120_001);
    expect(await Promise.race([outcome, Promise.resolve('pending')])).toMatchObject({ name: 'TimeoutError' });
    expect(transportSignal?.aborted).toBe(true);
  });

  it('freezes context ledger supplements across reloads, keeps post-history tails, and excludes cancelled turns', async () => {
    const files = new Map<string, string>();
    const store: RuntimeStore = { storyId: 's', read: async path => files.get(path) ?? null,
      write: async (path, text) => { files.set(path, text); }, remove: async path => { files.delete(path); },
      list: async prefix => [...files.keys()].filter(path => !prefix || path.startsWith(prefix + '/')) };
    const session: ChatSession = { id: 's', title: 's', createdAt: 1, user: { name: '我' }, character: { name: '林' }, messages: [{ id: 'u', role: 'user', content: '开门' }] };
    const prepare = (messages: unknown[]) => prepareCompletion({ apiUrl: 'https://provider.invalid/completion', model: 'main', apiKey: 'never-record-this' }, { messages });
    const ledger = createContextLedger({ store, branchId: null });

    for (const mode of ['strict', 'single']) {
      const p = prepareCompletion({ apiUrl: 'https://provider.invalid/completion', model: 'main', apiKey: '' }, {
        messages: [{ role: 'system', content: '设定' }, { role: 'user', content: '开门' }], custom_prompt_post_processing: mode,
      });
      const res = await createContextLedger({ store: { ...store, read: async () => null, write: async () => {}, list: async () => [] }, branchId: null }).prepare(p, '最新背景', session, 't0');
      const msgs = res.prepared.body.messages as { role: string; content: string }[];
      expect(msgs.slice(1).every(m => m.role !== 'system')).toBe(true);
      if (mode === 'single') expect(msgs).toHaveLength(1);
    }

    const tail = { role: 'system', content: '正文结束后不要解释' };
    const base = [{ role: 'system', content: '设定' }, { role: 'user', content: '开门' }];
    const first = await ledger.prepare(prepare([...base, tail]), '第一轮资料', session, 't1');
    await ledger.finish('t1', 'succeeded');
    session.messages.push({ id: 'a', role: 'assistant', content: '门开了。' });
    await ledger.adopt('t1', session, 'a');
    session.messages.push({ id: 'u2', role: 'user', content: '走进去' });
    const reopened = createContextLedger({ store, branchId: null });
    const second = await reopened.prepare(prepare([...base, { role: 'assistant', content: '门开了。' }, { role: 'user', content: '走进去' }, tail]), '第二轮资料', session, 't2');
    expect((second.prepared.body.messages as unknown[]).slice(0, 3)).toEqual((first.prepared.body.messages as unknown[]).slice(0, 3));
    expect((second.prepared.body.messages as unknown[]).at(-1)).toEqual(tail);
    expect(second.record.cycleId).toBe(first.record.cycleId);
    expect([...files.values()].join('')).not.toContain('never-record-this');

    await reopened.finish('t2', 'cancelled');
    session.messages.push({ id: 'a2', role: 'assistant', content: '半截' });
    await expect(reopened.adopt('t2', session, 'a2')).rejects.toThrow(/成功/);
  });
});
