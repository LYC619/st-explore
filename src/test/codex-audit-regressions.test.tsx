import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { createMemFs } from '@/lib/vault/fs';
import { createVault } from '@/lib/vault/vault-backend';
import { getVaultEpoch, setActiveVault } from '@/lib/vault/active';
import { TreeWorkbench } from '@/components/organize/TreeWorkbench';
import { getAllStoryTrees, saveStoryTree } from '@/lib/story-tree-db';
import { deleteSummary, editSummary, getAllSummaries, saveSummary, saveSummaryIfCurrent } from '@/lib/summary-db';
import { getArchiveStory, saveArchiveStory } from '@/lib/archive-db';
import { StoryTreeWorkspace } from '@/components/organize/StoryTreeWorkspace';
import { encodeLiveChat } from '@/lib/roleplay/live-chat';
import { openStorySession } from '@/lib/roleplay/story-session';
import type { DraftState } from '@/tavern/bridge-types';
import { readingPackSource } from '@/lib/data-source/reading-pack-source';
import { runToolAgent } from '@/lib/roleplay/tool-agent';
import { performWriteback, restoreBackup } from '@/lib/vault/st-writeback';
import { parseJsonl } from '@/lib/adapters/st/chat-jsonl';
import { saveTextFile } from '@/lib/roleplay/export-package-file';
import { WorldModelGateway } from '@/play/agents/model-gateway';
import { DEFAULT_AI_SETTINGS } from '@/play/agents/state';
import { beginBudget } from '@/play/agents/budget';
import type { WorldIntelligence } from '@/play/agents/types';
import { installDraftRecovery } from '@/tavern/draft-recovery';
import type { ArchiveStory } from '@/types/archive';
import type { StoryTree } from '@/types/story-tree';
import type { SummaryItem } from '@/types/summary';
import type { ParsedReadingPack } from '@/types/reading-pack';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  window.dispatchEvent(new Event('pagehide'));
  setActiveVault(null);
  vi.unstubAllGlobals();
  vi.useRealTimers();
  Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
  document.body.replaceChildren();
  document.head.replaceChildren();
});

function syntheticJsonl(content: string): string {
  return [
    JSON.stringify({ user_name: 'synthetic user', character_name: 'synthetic character' }),
    JSON.stringify({ name: 'synthetic character', is_user: false, send_date: 1000, mes: content }),
  ].join('\n');
}

function syntheticStory(content: string): ArchiveStory {
  const { messages, metadata } = parseJsonl(syntheticJsonl(content));
  return {
    id: 'audit-story',
    characterId: 'audit-char',
    title: 'synthetic',
    session: {
      id: 'audit-chat',
      title: 'synthetic',
      messages,
      character: { name: 'synthetic character' },
      user: { name: 'synthetic user' },
      createdAt: 1,
      rawMetadata: metadata,
    },
    markers: [],
    meta: { modelsUsed: [], playTimeMs: null },
    sourcePath: 'synthetic-source.jsonl',
    createdAt: 1,
    updatedAt: 1,
  };
}

describe('STE-01: TreeWorkbench revision-guarded autosave & unmount flush', () => {
  it('flushes the previous tree title while keeping the newly created tree selected', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    setActiveVault(createVault(createMemFs()));
    const owner = syntheticStory('owner');
    await saveArchiveStory(owner);
    await saveStoryTree({ id: 'tree-A', bookId: owner.id, bookTitle: owner.title, title: 'first tree', nodes: [], createdAt: 1, updatedAt: 1, autoSaved: false });
    const container = document.createElement('div'); document.body.append(container);
    const root = createRoot(container);
    const title = () => container.querySelector<HTMLInputElement>('[data-story-tree-selector] input:not([type=file])')!;
    try {
      await act(async () => root.render(<StoryTreeWorkspace story={owner} currentBranchId={null} />));
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(title(), 'edited first tree');
        title().dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => Array.from(container.querySelectorAll('button')).find(button => button.textContent?.trim() === '新建')!.click());
      const trees = await getAllStoryTrees();
      expect(trees).toHaveLength(2);
      expect(trees.find(tree => tree.id === 'tree-A')?.title).toBe('edited first tree');
      expect(title().value).toBe(trees.find(tree => tree.id !== 'tree-A')?.title);
    } finally { await act(async () => root.unmount()); }
  });

  it('keeps newer edit B dirty when earlier save A finishes, and persists B on unmount', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    Element.prototype.hasPointerCapture = () => false;
    Element.prototype.setPointerCapture = () => {};
    Element.prototype.releasePointerCapture = () => {};
    Element.prototype.scrollIntoView = () => {};

    const mem = createMemFs();
    let holdNextWrite = false;
    let releaseWrite!: () => void;
    let notifyBlocked!: () => void;
    const blocked = new Promise<void>(resolve => { notifyBlocked = resolve; });
    const gate = new Promise<void>(resolve => { releaseWrite = resolve; });
    const vault = createVault({
      ...mem,
      async writeText(path, text) {
        if (holdNextWrite) {
          holdNextWrite = false;
          notifyBlocked();
          await gate;
        }
        await mem.writeText(path, text);
      },
    });
    setActiveVault(vault);

    const tree: StoryTree = {
      id: 'audit-tree',
      bookId: null,
      bookTitle: '',
      title: 'initial',
      nodes: [],
      createdAt: 1,
      updatedAt: 1,
    };
    await saveStoryTree(tree);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    let changeTitle!: (title: string) => void;
    let saveCount = 0;
    const waiters: Array<() => void> = [];
    const waitForSaves = (target: number) => new Promise<void>(resolve => {
      if (saveCount >= target) resolve();
      else waiters.push(() => { if (saveCount >= target) resolve(); });
    });
    const onChanged = vi.fn(() => {
      saveCount++;
      waiters.forEach(fn => fn());
    });

    await act(async () => {
      root.render(
        <TreeWorkbench
          tree={tree}
          session={null}
          onChanged={onChanged}
          renderHeader={props => {
            changeTitle = props.onTitleChange;
            return <span>{props.title}</span>;
          }}
        />,
      );
    });

    holdNextWrite = true;
    await act(async () => { changeTitle('revision A'); });
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    await blocked;

    // Newer edit B occurs while save A is still in flight
    await act(async () => { changeTitle('revision B'); });
    await act(async () => {
      releaseWrite();
      await waitForSaves(1);
    });
    expect(container.textContent).toContain('revision B');

    // Leave before B's 600ms debounce timer fires -> unmount must flush B
    await act(async () => { root.unmount(); });
    await waitForSaves(2);

    const stored = (await getAllStoryTrees()).find(item => item.id === tree.id);
    expect(stored?.title).toBe('revision B');
    expect(onChanged).toHaveBeenCalledTimes(2);
    container.remove();
  });

  it('persists a node edit made while an earlier title save is in flight', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    Element.prototype.hasPointerCapture = () => false;
    Element.prototype.setPointerCapture = () => {};
    Element.prototype.releasePointerCapture = () => {};
    Element.prototype.scrollIntoView = () => {};

    const mem = createMemFs();
    let holdNextWrite = false;
    let releaseWrite!: () => void;
    let notifyBlocked!: () => void;
    const blocked = new Promise<void>(resolve => { notifyBlocked = resolve; });
    const gate = new Promise<void>(resolve => { releaseWrite = resolve; });
    setActiveVault(createVault({
      ...mem,
      async writeText(path, text) {
        if (holdNextWrite) {
          holdNextWrite = false;
          notifyBlocked();
          await gate;
        }
        await mem.writeText(path, text);
      },
    }));

    const tree: StoryTree = {
      id: 'audit-tree-node',
      bookId: null,
      bookTitle: '',
      title: 'initial',
      nodes: [],
      createdAt: 1,
      updatedAt: 1,
    };
    await saveStoryTree(tree);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    let changeTitle!: (title: string) => void;
    let saveCount = 0;
    const waiters: Array<() => void> = [];
    const waitForSaves = (target: number) => new Promise<void>(resolve => {
      if (saveCount >= target) resolve();
      else waiters.push(() => { if (saveCount >= target) resolve(); });
    });
    const onChanged = vi.fn(() => {
      saveCount++;
      waiters.forEach(fn => fn());
    });

    await act(async () => {
      root.render(
        <TreeWorkbench
          tree={tree}
          session={null}
          onChanged={onChanged}
          renderHeader={props => {
            changeTitle = props.onTitleChange;
            return <span>{props.title}</span>;
          }}
        />,
      );
    });

    holdNextWrite = true;
    await act(async () => { changeTitle('title A'); });
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    await blocked;

    // Click "根节点" button to add a node while save A is still in flight
    const addRootBtn = Array.from(container.querySelectorAll('button')).find(btn => btn.textContent?.includes('根节点'))!;
    await act(async () => { addRootBtn.click(); });

    await act(async () => {
      releaseWrite();
      await waitForSaves(1);
    });
    await act(async () => { root.unmount(); });
    await waitForSaves(2);

    const stored = (await getAllStoryTrees()).find(item => item.id === tree.id);
    expect(stored?.title).toBe('title A');
    expect(stored?.nodes).toHaveLength(1);
    container.remove();
  });
});

describe('STE-02: reading pack conditional summary overwrite under summary lock', () => {
  async function setupSummaryFixture() {
    setActiveVault(createVault(createMemFs()));
    const owner = { ...syntheticStory('synthetic owner'), characterId: undefined, sourcePath: undefined };
    await saveArchiveStory(owner);
    const original: SummaryItem = {
      id: 'audit-summary',
      bookId: owner.id,
      bookTitle: owner.title,
      kind: 'volume',
      title: 'synthetic summary',
      content: 'initial local content',
      floorStart: 0,
      floorEnd: 0,
      createdAt: 1,
      updatedAt: 1,
    };
    await saveSummary(original);
    const incoming: SummaryItem = { ...original, content: 'older pack content', updatedAt: 2 };
    const parsed: ParsedReadingPack = {
      manifest: {
        app: 'silly-tavern-explorer',
        kind: 'reading-pack',
        format: 1,
        exportedAt: '2026-11-28T00:00:00Z',
        producedBy: { runtime: 'web', appVersion: 'synthetic' },
        characters: [],
        stories: [{ id: owner.id, title: owner.title, updatedAt: owner.updatedAt, floors: 1 }],
        summaryCount: 1,
        mediaCount: 0,
      },
      characters: [],
      stories: [owner],
      summaries: [incoming],
      media: new Map(),
    };
    const input = {
      parsed,
      origin: 'synthetic.ste-reading',
      existing: { characters: [], stories: [owner], summaries: [original] },
    };
    return { owner, original, incoming, input };
  }

  it.each(['queued', 'custom'] as const)('preserves a same-ID summary created after the add preview (%s)', async mode => {
    const { original, input } = await setupSummaryFixture();
    await deleteSummary(original.id);
    input.existing.summaries = [];
    const plan = await readingPackSource.inspect(input);
    await saveSummary(original);
    const result = await readingPackSource.apply(input, plan, {
      importCharacter: vi.fn(), importStory: vi.fn(), saveSummary: item => saveSummary(item),
      ...(mode === 'queued' ? { saveSummaryIfCurrent } : { getSummary: async () => (await getAllSummaries())[0] }),
    });
    expect(result.written.summaries).toBe(0);
    expect(result.warnings[0]).toContain('已有更新');
    expect((await getAllSummaries())[0].content).toBe(original.content);
  });

  it.each(['saveSummaryIfCurrent', 'legacySaveSummary'] as const)(
    'skips stale overwrite and warns when local summary was edited after preview (%s)',
    async mode => {
      const { incoming, input } = await setupSummaryFixture();
      const plan = await readingPackSource.inspect(input);
      expect(plan.summaries[0].action).toBe('overwrite');

      const current = (await getAllSummaries())[0];
      await editSummary(current, { title: current.title, content: 'newer local edit' }, getVaultEpoch());
      const edited = (await getAllSummaries())[0];
      expect(edited.updatedAt).toBeGreaterThan(incoming.updatedAt);

      const unexpected = async () => { throw new Error('unexpected write'); };
      const result = await readingPackSource.apply(input, plan, {
        getCharacter: async () => undefined,
        getStory: async () => undefined,
        saveCharacter: unexpected,
        saveStory: unexpected,
        saveSummary,
        ...(mode === 'saveSummaryIfCurrent' ? { saveSummaryIfCurrent } : {}),
      });

      expect(result.written.summaries).toBe(0);
      expect(result.skipped).toBe(2); // 1 unchanged story + 1 conflict summary
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain('已有更新');
      expect((await getAllSummaries())[0]).toMatchObject({
        content: 'newer local edit',
        updatedAt: edited.updatedAt,
      });
    },
  );

  it('skips overwrite and does not resurrect a summary deleted after preview', async () => {
    const { original, input } = await setupSummaryFixture();
    const plan = await readingPackSource.inspect(input);
    expect(plan.summaries[0].action).toBe('overwrite');

    await deleteSummary(original.id);
    expect(await getAllSummaries()).toEqual([]);

    const unexpected = async () => { throw new Error('unexpected write'); };
    const result = await readingPackSource.apply(input, plan, {
      getCharacter: async () => undefined,
      getStory: async () => undefined,
      saveCharacter: unexpected,
      saveStory: unexpected,
      saveSummary,
      saveSummaryIfCurrent,
    });

    expect(result.written.summaries).toBe(0);
    expect(result.skipped).toBe(2); // 1 unchanged story + 1 deleted summary
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('已被删除');
    expect(await getAllSummaries()).toEqual([]);
  });
});

describe('STE-03: native Anthropic and Gemini tool calling in runToolAgent', () => {
  it.each(['anthropic', 'gemini'] as const)(
    'passes native tool schemas, tool choice, multi-round history, and parses %s tool calls',
    async protocol => {
      const requests: Record<string, unknown>[] = [];
      vi.stubGlobal('fetch', vi.fn(async (_url: string, options: RequestInit) => {
        const body = JSON.parse(String(options.body)) as Record<string, unknown>;
        requests.push(body);
        const round = requests.length;

        if (protocol === 'anthropic') {
          if (round === 1) {
            return new Response(JSON.stringify({
              content: [{ type: 'tool_use', id: 'toolu_1', name: 'search_sources', input: { query: '北门', kind: 'worldbook' } }],
              stop_reason: 'tool_use',
              usage: { input_tokens: 100, output_tokens: 20 },
            }), { headers: { 'Content-Type': 'application/json' } });
          }
          if (round === 2) {
            return new Response(JSON.stringify({
              content: [{ type: 'tool_use', id: 'toolu_2', name: 'read_source', input: { id: 'world:1', offset: 0 } }],
              stop_reason: 'tool_use',
              usage: { input_tokens: 140, output_tokens: 25 },
            }), { headers: { 'Content-Type': 'application/json' } });
          }
          return new Response(JSON.stringify({
            content: [{ type: 'tool_use', id: 'toolu_3', name: 'submit_context', input: { references: ['r1'], reminders: ['保留北门线索'] } }],
            stop_reason: 'tool_use',
            usage: { input_tokens: 180, output_tokens: 30 },
          }), { headers: { 'Content-Type': 'application/json' } });
        }

        if (round === 1) {
          return new Response(JSON.stringify({
            candidates: [{
              content: { role: 'model', parts: [{ text: 'before' }, { thoughtSignature: 'test-signature', functionCall: { id: 'native-call', name: 'search_sources', args: { query: '北门', kind: 'worldbook' } } }, { text: 'after' }] },
              finishReason: 'STOP',
            }],
            usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 },
          }), { headers: { 'Content-Type': 'application/json' } });
        }
        if (round === 2) {
          return new Response(JSON.stringify({
            candidates: [{
              content: { role: 'model', parts: [{ functionCall: { name: 'read_source', args: { id: 'world:1', offset: 0 } } }] },
              finishReason: 'STOP',
            }],
            usageMetadata: { promptTokenCount: 140, candidatesTokenCount: 25 },
          }), { headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({
          candidates: [{
            content: { role: 'model', parts: [{ functionCall: { name: 'submit_context', args: { references: ['r1'], reminders: ['保留北门线索'] } } }] },
            finishReason: 'STOP',
          }],
          usageMetadata: { promptTokenCount: 180, candidatesTokenCount: 30 },
        }), { headers: { 'Content-Type': 'application/json' } });
      }));

      const profile = {
        protocol,
        model: protocol === 'anthropic' ? 'claude-sonnet-4-5' : 'gemini-2.5-flash',
        apiUrl: protocol === 'anthropic'
          ? 'https://synthetic.invalid/v1/messages'
          : 'https://synthetic.invalid/v1beta/models',
        apiKey: '',
      };
      const session = {
        id: 'synthetic-session',
        title: 'synthetic',
        createdAt: 1,
        user: { name: '旅人' },
        character: { name: '林' },
        messages: [{ id: 'm1', role: 'user' as const, content: '查看北门' }],
      };
      const result = await runToolAgent({
        phase: 'context',
        profile,
        session,
        maxRounds: 3,
        resources: [{
          id: 'world:1',
          kind: 'worldbook',
          label: '书店北门',
          keywords: ['北门'],
          content: '北门只能从里侧打开。',
        }],
      });

      expect(result.calls).toBe(3);
      expect(result.references).toHaveLength(1);
      expect(result.supplement).toContain('北门只能从里侧打开。');
      expect(result.supplement).toContain('保留北门线索');
      expect(result.usage).toHaveLength(3);
      expect(requests).toHaveLength(3);

      if (protocol === 'anthropic') {
        expect(requests[0].tools).toEqual(expect.arrayContaining([
          expect.objectContaining({ name: 'search_sources', input_schema: expect.any(Object) }),
          expect.objectContaining({ name: 'submit_context', input_schema: expect.any(Object) }),
        ]));
        expect(requests[0].tool_choice).toEqual({ type: 'auto', disable_parallel_tool_use: true });
        expect(requests[2].tool_choice).toEqual({ type: 'tool', name: 'submit_context', disable_parallel_tool_use: true });
        const round2Messages = requests[1].messages as Array<{ role: string; content: unknown }>;
        expect(round2Messages.some(m => m.role === 'assistant' && Array.isArray(m.content) && m.content.some((b: { type?: string }) => b.type === 'tool_use'))).toBe(true);
        expect(round2Messages.some(m => m.role === 'user' && Array.isArray(m.content) && m.content.some((b: { type?: string; tool_use_id?: string }) => b.type === 'tool_result' && b.tool_use_id === 'toolu_1'))).toBe(true);
      } else {
        const decls = (requests[0].tools as Array<{ functionDeclarations: Array<Record<string, unknown>> }>)[0].functionDeclarations;
        expect(decls.map(d => d.name)).toEqual(['search_sources', 'read_source', 'submit_context']);
        expect(JSON.stringify(decls)).not.toContain('additionalProperties');
        expect(requests[0].toolConfig).toEqual({ functionCallingConfig: { mode: 'AUTO' } });
        expect(requests[2].toolConfig).toEqual({ functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['submit_context'] } });
        const round2Contents = requests[1].contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
        expect(round2Contents.find(c => c.role === 'model')?.parts).toEqual([{ text: 'before' },
          { thoughtSignature: 'test-signature', functionCall: { id: 'native-call', name: 'search_sources', args: { query: '北门', kind: 'worldbook' } } }, { text: 'after' }]);
        expect(round2Contents.some(c => c.role === 'user' && c.parts.some(p => {
          const fr = p.functionResponse as { name?: string } | undefined;
          return fr?.name === 'search_sources';
        }))).toBe(true);
      }
    },
  );
});

describe('STE-04: unique, sortable writeback & restore protection backup filenames', () => {
  it('retains both original versions from overlapping writes and restores at the same millisecond', async () => {
    const vault = createMemFs(), owner = syntheticStory('owner');
    let count = 0;
    const remote = { readText: async () => syntheticJsonl(`original-${++count}`), writeText: async () => {} };
    const writes = await Promise.all([performWriteback(vault, remote, owner, 1), performWriteback(vault, remote, owner, 1)]);
    const paths = writes.map(write => write.story.writebacks![0].backupFile!);
    const restores = await Promise.all(paths.map(path => restoreBackup(vault, remote, owner, path, 1)));
    const files = [...paths, ...restores.map(restore => restore.protection!.backupFile!)];
    expect(new Set(files).size).toBe(4);
    expect(await Promise.all(files.map(path => vault.readText(path)))).toEqual([1, 2, 3, 4].map(index => syntheticJsonl(`original-${index}`)));
  });

  it('keeps distinct backups for same-second and same-millisecond serial writebacks', async () => {
    const vault = createMemFs();
    const remote = createMemFs();
    await remote.writeText('synthetic-source.jsonl', syntheticJsonl('original remote version'));

    const first = await performWriteback(vault, remote, syntheticStory('local version A'), 1700000000100);
    const second = await performWriteback(vault, remote, { ...syntheticStory('local version B'), writebacks: first.story.writebacks }, 1700000000200);
    const third = await performWriteback(vault, remote, { ...syntheticStory('local version C'), writebacks: second.story.writebacks }, 1700000000200);

    const files = third.story.writebacks!.map(r => r.backupFile!);
    expect(new Set(files).size).toBe(3);
    // Lexicographical order matches chronological creation order
    expect(files[2] < files[1]).toBe(true);
    expect(files[1] < files[0]).toBe(true);
    expect(await vault.readText(files[2])).toContain('original remote version');
    expect(await vault.readText(files[1])).toContain('local version A');
    expect(await vault.readText(files[0])).toContain('local version B');
    expect(await vault.list('.ste/写回备份/audit-story')).toHaveLength(3);
  });

  it('keeps distinct protection backups for same-second and same-millisecond serial restores', async () => {
    const vault = createMemFs();
    const remote = createMemFs();
    await vault.writeText('synthetic-a.jsonl', syntheticJsonl('restore target A'));
    await vault.writeText('synthetic-b.jsonl', syntheticJsonl('restore target B'));
    await vault.writeText('synthetic-c.jsonl', syntheticJsonl('restore target C'));
    await remote.writeText('synthetic-source.jsonl', syntheticJsonl('original before restores'));

    const first = await restoreBackup(vault, remote, syntheticStory('unused'), 'synthetic-a.jsonl', 1700000000100);
    const second = await restoreBackup(vault, remote, syntheticStory('unused'), 'synthetic-b.jsonl', 1700000000200);
    const third = await restoreBackup(vault, remote, syntheticStory('unused'), 'synthetic-c.jsonl', 1700000000200);

    const paths = [first.protection!.backupFile!, second.protection!.backupFile!, third.protection!.backupFile!];
    expect(new Set(paths).size).toBe(3);
    expect(paths[0] < paths[1]).toBe(true);
    expect(paths[1] < paths[2]).toBe(true);
    expect(await vault.readText(paths[0])).toContain('original before restores');
    expect(await vault.readText(paths[1])).toContain('restore target A');
    expect(await vault.readText(paths[2])).toContain('restore target B');
  });
});

describe('STE-05: desktop ste-world text export contract', () => {
  it('dispatches save_text_export(extension=ste-world) and handles save or cancellation', async () => {
    const calls: unknown[][] = [];
    (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
      invoke: async (...args: unknown[]) => {
        calls.push(args);
        return calls.length === 1;
      },
    };
    expect(await saveTextFile({
      fileName: 'synthetic.ste-world',
      extension: 'ste-world',
      label: 'STE 世界包',
      text: '{"app":"ste-world"}',
    })).toBe('saved');
    expect(await saveTextFile({
      fileName: 'synthetic.ste-world',
      extension: 'ste-world',
      label: 'STE 世界包',
      text: '{"app":"ste-world"}',
    })).toBe('cancelled');
    expect(calls[0]).toEqual(['save_text_export', {
      fileName: 'synthetic.ste-world',
      extension: 'ste-world',
      content: '{"app":"ste-world"}',
    }, undefined]);

  });
});

describe('STE-06: WorldModelGateway supports native Anthropic and Gemini connections', () => {
  it.each(['anthropic', 'gemini'] as const)(
    'counts unified messages, extracts native %s text/usage, and settles completed receipt',
    async protocol => {
      let data: WorldIntelligence = beginBudget({
        version: 1,
        contextRevision: 0,
        settings: { ...DEFAULT_AI_SETTINGS, mode: 'ai', profileId: 'synthetic', model: 'synthetic' },
        personas: {},
        facts: [],
        receipts: [],
        narratives: [],
        cursor: 0,
      });
      const profile = {
        protocol,
        model: protocol === 'anthropic' ? 'claude-sonnet-4-5' : 'gemini-2.5-flash',
        apiUrl: protocol === 'anthropic'
          ? 'https://synthetic.invalid/v1/messages'
          : 'https://synthetic.invalid/v1beta/models',
        apiKey: '',
      };
      const fetcher = vi.fn(async () => new Response(JSON.stringify(
        protocol === 'anthropic'
          ? { content: [{ type: 'text', text: '{"text":"synthetic result"}' }], stop_reason: 'end_turn', usage: { input_tokens: 11, output_tokens: 9 } }
          : { candidates: [{ content: { role: 'model', parts: [{ text: '{"text":"synthetic result"}' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 9 } },
      ), { headers: { 'Content-Type': 'application/json' } }));
      vi.stubGlobal('fetch', fetcher);

      const gateway = new WorldModelGateway(() => data, async next => { data = next; }, { config: () => profile });
      const res = await gateway.request(
        { purpose: 'scene', tick: 0, system: 'synthetic instruction', context: { input: 'synthetic' } },
        new AbortController().signal,
      );

      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(res.value).toEqual({ text: 'synthetic result' });
      expect(data.receipts.at(-1)).toMatchObject({ status: 'completed', charged: 20, estimated: false });
    },
  );

  it.each(['anthropic', 'gemini'] as const)(
    'detects native %s output truncation and settles actual usage without retrying',
    async protocol => {
      let data: WorldIntelligence = beginBudget({
        version: 1,
        contextRevision: 0,
        settings: { ...DEFAULT_AI_SETTINGS, mode: 'ai', profileId: 'synthetic', model: 'synthetic' },
        personas: {},
        facts: [],
        receipts: [],
        narratives: [],
        cursor: 0,
      });
      const profile = {
        protocol,
        model: protocol === 'anthropic' ? 'claude-sonnet-4-5' : 'gemini-2.5-flash',
        apiUrl: protocol === 'anthropic'
          ? 'https://synthetic.invalid/v1/messages'
          : 'https://synthetic.invalid/v1beta/models',
        apiKey: '',
      };
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(
        protocol === 'anthropic'
          ? { content: [{ type: 'text', text: '{"text":"cut' }], stop_reason: 'max_tokens', usage: { input_tokens: 50, output_tokens: 2048 } }
          : { candidates: [{ content: { role: 'model', parts: [{ text: '{"text":"cut' }] }, finishReason: 'MAX_TOKENS' }], usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 2048 } },
      ), { headers: { 'Content-Type': 'application/json' } })));

      const gateway = new WorldModelGateway(() => data, async next => { data = next; }, { config: () => profile });
      await expect(gateway.request(
        { purpose: 'scene', tick: 0, system: 'synthetic instruction', context: { input: 'synthetic' } },
        new AbortController().signal,
      )).rejects.toThrow('输出额度不足');
      expect(data.receipts.at(-1)).toMatchObject({ status: 'failed', charged: 2098, estimated: false });
    },
  );
});

describe('STE-07: draft recovery preserves input typed during load and honors selection generation', () => {
  it.each(['restore response', 'printing', 'saving', 'live chat before selection'])('protects the next chat when switching during %s', async stage => {
    document.body.innerHTML = '<div id="form_sheld"></div><textarea id="send_textarea"></textarea>';
    setActiveVault(createVault(createMemFs()));
    const target = { ...syntheticStory('B original floor'), id: 'B' };
    await saveArchiveStory(target);
    const live = await openStorySession(target.id, null);
    let active = 'file-A', resume!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const pause = () => { entered(); return gate; };
    const save = vi.fn(async () => {
      if (stage === 'saving') await pause();
      else if (active === 'file-B') await live.save([live.payload()[0], ...st.chat]);
    });
    const st: DraftState = { chat: [], chat_metadata: {}, name1: 'user', name2: 'character', getCurrentChatId: () => active,
      printMessages: async () => { if (stage === 'printing') await pause(); }, saveChatConditional: save };
    const recovery = installDraftRecovery(st, { isGenerating: () => false, request: async (path, data) => {
      if (path === '/ste/draft/restore') {
        if (stage === 'restore response' || stage === 'live chat before selection') await pause();
        return Response.json({ chat: encodeLiveChat(syntheticStory('restored A floor').session), input: 'A input' });
      }
      return Response.json(path === '/ste/draft' && (data as { chatKey: string }).chatKey === 'A'
        ? { changed: true, conflict: false, draft: { input: '' } } : null);
    } });
    await recovery.select('A');
    document.querySelector<HTMLButtonElement>('#ste_draft_recovery button')!.click();
    await waiting;
    active = 'file-B';
    st.chat.splice(0, st.chat.length, { mes: 'B original floor' });
    if (stage !== 'live chat before selection') await recovery.select('B');
    const input = document.querySelector<HTMLTextAreaElement>('#send_textarea')!;
    input.value = 'B new input';
    resume();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(input.value).toBe('B new input');
    expect(save).toHaveBeenCalledTimes(stage === 'saving' ? 1 : 0);
    expect(st.chat[0].mes).toBe('B original floor');
    expect((await getArchiveStory('B'))?.session.messages.map(message => message.content)).toEqual(['B original floor']);
  });

  it('preserves text typed while /ste/draft is pending and offers explicit restore/discard banner', async () => {
    vi.useFakeTimers();
    document.body.innerHTML = '<div id="form_sheld"></div><textarea id="send_textarea"></textarea>';
    let complete!: (response: Response) => void;
    const pendingDraft = new Promise<Response>(resolve => { complete = resolve; });
    const host = {
      request: vi.fn(async (path: string) => {
        if (path === '/ste/draft') return pendingDraft;
        return Response.json({});
      }),
      isGenerating: () => false,
    };
    const st = {
      chat: [],
      chat_metadata: {},
      name1: '旅人',
      name2: '林',
      getCurrentChatId: () => 'synthetic-chat',
      printMessages: async () => {},
      saveChatConditional: async () => {},
    };
    const recovery = installDraftRecovery(st, host);

    const selection = recovery.select('synthetic-chat');
    await Promise.resolve();
    const input = document.querySelector<HTMLTextAreaElement>('#send_textarea')!;
    input.value = 'newly typed input';
    input.dispatchEvent(new Event('input', { bubbles: true }));

    complete(new Response(JSON.stringify({ changed: false, conflict: false, draft: { input: 'older recovered input' } })));
    await selection;

    // Newly typed text must not be overwritten
    expect(input.value).toBe('newly typed input');
    const banner = document.querySelector<HTMLElement>('#ste_draft_recovery')!;
    expect(banner.hidden).toBe(false);
    const [restoreBtn, , discardBtn] = Array.from(banner.querySelectorAll('button'));
    expect(restoreBtn.disabled).toBe(false);

    // Discarding keeps the user's newly typed text and hides the banner
    discardBtn.click();
    await vi.waitFor(() => expect(banner.hidden).toBe(true));
    expect(input.value).toBe('newly typed input');
    expect(host.request).toHaveBeenCalledWith('/ste/draft/discard', expect.objectContaining({ chatKey: 'synthetic-chat' }));
  });

  it('allows explicit restore from the banner when user typed during load', async () => {
    document.body.innerHTML = '<div id="form_sheld"></div><textarea id="send_textarea"></textarea>';
    let complete!: (response: Response) => void;
    const pendingDraft = new Promise<Response>(resolve => { complete = resolve; });
    const host = {
      request: vi.fn(async (path: string) => (path === '/ste/draft' ? pendingDraft : Response.json({}))),
      isGenerating: () => false,
    };
    const st = {
      chat: [],
      chat_metadata: {},
      name1: '旅人',
      name2: '林',
      getCurrentChatId: () => 'synthetic-chat',
      printMessages: async () => {},
      saveChatConditional: async () => {},
    };
    const recovery = installDraftRecovery(st, host);

    const selection = recovery.select('synthetic-chat');
    await Promise.resolve();
    const input = document.querySelector<HTMLTextAreaElement>('#send_textarea')!;
    input.value = 'newly typed input';
    input.dispatchEvent(new Event('input', { bubbles: true }));

    complete(new Response(JSON.stringify({ changed: false, conflict: false, draft: { input: 'older recovered input' } })));
    await selection;

    expect(input.value).toBe('newly typed input');
    const banner = document.querySelector<HTMLElement>('#ste_draft_recovery')!;
    const restoreBtn = banner.querySelector('button')!;
    restoreBtn.click();
    await vi.waitFor(() => expect(banner.hidden).toBe(true));
    expect(input.value).toBe('older recovered input');
  });

  it('ignores stale /ste/draft response from an earlier chat selection', async () => {
    document.body.innerHTML = '<div id="form_sheld"></div><textarea id="send_textarea"></textarea>';
    let resolveA!: (response: Response) => void;
    const draftA = new Promise<Response>(resolve => { resolveA = resolve; });
    const host = {
      request: vi.fn(async (_path: string, body?: Record<string, unknown>) => {
        if (body?.chatKey === 'chat-A') return draftA;
        return Response.json({ changed: false, conflict: false, draft: { input: 'chat B draft' } });
      }),
      isGenerating: () => false,
    };
    const st = {
      chat: [],
      chat_metadata: {},
      name1: '旅人',
      name2: '林',
      getCurrentChatId: () => 'chat-B',
      printMessages: async () => {},
      saveChatConditional: async () => {},
    };
    const recovery = installDraftRecovery(st, host);

    const selectA = recovery.select('chat-A');
    await Promise.resolve();
    await recovery.select('chat-B');

    const input = document.querySelector<HTMLTextAreaElement>('#send_textarea')!;
    expect(input.value).toBe('chat B draft');

    resolveA(new Response(JSON.stringify({ changed: false, conflict: false, draft: { input: 'stale chat A draft' } })));
    await selectA;

    expect(input.value).toBe('chat B draft');
  });
});
