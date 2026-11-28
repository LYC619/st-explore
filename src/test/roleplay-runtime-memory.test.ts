import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { closeDB } from '@/lib/idb';
import { buildStoryFromSession, saveArchiveStory, saveCharacter, updateArchiveStory, updateCharacter } from '@/lib/archive-db';
import type { ArchiveCharacter } from '@/types/archive';
import { getActiveVault, setActiveVault } from '@/lib/vault/active';
import { createVault } from '@/lib/vault/vault-backend';
import { createMemFs } from '@/lib/vault/fs';
import { createRuntimeStore } from '@/lib/roleplay/runtime-store';
import { createMemoryRepository } from '@/lib/roleplay/memory';
import { sourceRefs } from '@/lib/roleplay/fingerprint';

beforeEach(() => { closeDB(); vi.stubGlobal('indexedDB', new IDBFactory()); });
afterEach(() => { setActiveVault(null); closeDB(); vi.unstubAllGlobals(); });

async function newStory() {
  const item = buildStoryFromSession({ id: 'session', title: '雨夜', createdAt: 1, messages: [], user: { name: '我' }, character: { name: '林' } });
  await saveArchiveStory(item);
  return item;
}

describe('roleplay runtime store', () => {
  it('writes readable files beside the story, follows story renames, rereads external edits, and isolates IDB stories', async () => {
    const fs = createMemFs(); setActiveVault(createVault(fs));
    const item = await newStory(); const store = createRuntimeStore(item.id);
    await store.write('memory/main/state.md', '雨夜，北门外。');
    const directory = await getActiveVault()!.pathOf('archiveStories', item.id);
    expect(await fs.readText(directory + '/memory/main/state.md')).toBe('雨夜，北门外。');
    await updateArchiveStory(item.id, () => ({ title: '新名字' }));
    expect(await store.read('memory/main/state.md')).toBe('雨夜，北门外。');
    expect(await store.list('memory/main')).toEqual(['memory/main/state.md']);

    const renamedDir = await getActiveVault()!.pathOf('archiveStories', item.id);
    await fs.writeText(renamedDir + '/memory/main/state.md', '手动');
    expect(await store.read('memory/main/state.md')).toBe('手动');

    setActiveVault(null);
    const one = await newStory(), two = await newStory();
    const a = createRuntimeStore(one.id), b = createRuntimeStore(two.id);
    await a.write('memory/main/state.md', '甲');
    await b.write('memory/main/state.md', '乙');
    expect(await a.read('memory/main/state.md')).toBe('甲');
    expect(await b.read('memory/main/state.md')).toBe('乙');
  });

  it('rejects paths outside roleplay files and invalidates writes after switching vaults', async () => {
    const fs = createMemFs(); setActiveVault(createVault(fs));
    const item = await newStory(), store = createRuntimeStore(item.id);
    for (const path of ['../故事.json', 'memory/main/../../故事.json', 'memory\\main\\state.md', '/memory/main/state.md', '故事.json']) {
      await expect(store.write(path, 'bad')).rejects.toThrow(/路径/);
    }
    setActiveVault(null);
    await expect(store.write('memory/main/state.md', 'late')).rejects.toThrow(/切换/);
  });

  it('serializes directory resolution and writing with a concurrent story rename', async () => {
    const fs = createMemFs(); setActiveVault(createVault(fs));
    const item = await newStory(), store = createRuntimeStore(item.id);
    let entered!: () => void, unlock!: () => void;
    const reached = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { unlock = resolve; });
    const mkdir = fs.mkdir.bind(fs);
    fs.mkdir = async path => { await mkdir(path); if (path.endsWith('/memory/main')) { entered(); await gate; } };
    const writing = store.write('memory/main/state.md', '改名前正在写入的记忆');
    await reached;
    let renamed = false;
    const rename = updateArchiveStory(item.id, () => ({ title: '改名后的故事' })).then(() => { renamed = true; });
    try { await new Promise(resolve => setTimeout(resolve, 10)); expect(renamed).toBe(false); }
    finally { unlock(); }
    await Promise.all([writing, rename]);
    expect(await store.read('memory/main/state.md')).toBe('改名前正在写入的记忆');
  });

  it('keeps underStoryLock runtime writes with the story when its parent character is renamed', async () => {
    const base = createMemFs();
    let hold = false, entered!: () => void, unlock!: () => void;
    const reached = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { unlock = resolve; });
    const fs = { ...base, async mkdir(path: string) {
      if (hold && path.endsWith('/memory/main')) { hold = false; entered(); await gate; }
      await base.mkdir(path);
    } };
    const vault = createVault(fs); setActiveVault(vault);
    const character = { id: 'runtime-parent', name: 'Synthetic parent', card: { name: 'Synthetic parent' },
      tags: [], status: '未开始', createdAt: 1, updatedAt: 1 } as ArchiveCharacter;
    await saveCharacter(character);
    const item = await newStory();
    await updateArchiveStory(item.id, () => ({ characterId: character.id }));
    const oldDirectory = await vault.pathOf('archiveStories', item.id);
    const store = createRuntimeStore(item.id);
    hold = true;
    const writing = updateArchiveStory(item.id, async () => {
      await store.underStoryLock!.write('memory/main/state.md', 'synthetic memory');
      return undefined;
    });
    await reached;
    let renamed = false;
    const rename = updateCharacter(character.id, () => ({ name: 'Synthetic renamed' })).then(() => { renamed = true; });
    try { await new Promise(resolve => setTimeout(resolve, 20)); expect(renamed).toBe(false); }
    finally { unlock(); await Promise.all([writing, rename]); }
    expect(await store.read('memory/main/state.md')).toBe('synthetic memory');
    expect((await base.stat(oldDirectory!)).exists).toBe(false);
    expect(await createVault(base).pathOf('archiveStories', item.id)).toContain('角色/Synthetic renamed/故事/');
  });

  it('finishes runtime remove before a parent-character move', async () => {
    const base = createMemFs();
    let hold = false, entered!: () => void, unlock!: () => void;
    const reached = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { unlock = resolve; });
    const fs = { ...base, async stat(path: string) {
      if (hold && path.endsWith('/memory/main/state.md')) { hold = false; entered(); await gate; }
      return base.stat(path);
    } };
    const vault = createVault(fs); setActiveVault(vault);
    const character = { id: 'runtime-parent', name: 'Synthetic parent', card: { name: 'Synthetic parent' },
      tags: [], status: '未开始', createdAt: 1, updatedAt: 1 } as ArchiveCharacter;
    await saveCharacter(character);
    const item = await newStory();
    await updateArchiveStory(item.id, () => ({ characterId: character.id }));
    const store = createRuntimeStore(item.id);
    await store.write('memory/main/state.md', 'synthetic memory');
    hold = true;
    const pending = store.remove('memory/main/state.md');
    await reached;
    let renamed = false;
    const rename = updateCharacter(character.id, () => ({ name: 'Synthetic renamed' })).then(() => { renamed = true; });
    try { await new Promise(resolve => setTimeout(resolve, 20)); expect(renamed).toBe(false); }
    finally { unlock(); await rename; }
    await pending;
    expect(await store.read('memory/main/state.md')).toBeNull();
  });
});

describe('roleplay memory repository', () => {
  async function memoryFixture() {
    setActiveVault(createVault(createMemFs()));
    const story = buildStoryFromSession({ id: 's', title: '雨夜', createdAt: 1, user: { name: '我' }, character: { name: '林' }, messages: [
      { id: 'u1', role: 'user', content: '开门' }, { id: 'a1', role: 'assistant', content: '林打开北门。' },
      { id: 'u2', role: 'user', content: '进屋' }, { id: 'a2', role: 'assistant', content: '两人坐在屋里。' },
    ] });
    await saveArchiveStory(story);
    const store = createRuntimeStore(story.id).underStoryLock!;
    const memory = createMemoryRepository({ storyId: story.id, branchId: null, store });
    return { story, store, memory, refs: sourceRefs(story.session) };
  }

  it('commits readable sourced memory idempotently, invalidates edited sources, and protects manual edits', async () => {
    const f = await memoryFixture();
    const change = { path: 'state.md', body: '时间：雨夜\n地点：屋内\n在场：旅人、林', expectedDigest: null };
    await f.memory.commit({ operationId: 'turn-1', sourceRefs: [f.refs[3]], changes: [change] });
    const file = await f.store.read('memory/main/state.md');
    expect(file).toContain('sourceRefs:');
    await f.memory.commit({ operationId: 'turn-1', sourceRefs: [f.refs[3]], changes: [change] });
    expect(await f.store.read('memory/main/state.md')).toBe(file);

    await f.memory.commit({ operationId: 'manual', sourceRefs: [], manual: true, changes: [{ path: 'style.md', body: '第三人称', expectedDigest: null }] });
    await updateArchiveStory(f.story.id, current => ({ session: { ...current.session,
      messages: current.session.messages.map(m => m.id === 'a1' ? { ...m, content: '林没有开门。' } : m) } }));
    const result = await f.memory.list();
    expect(result.documents.find(d => d.path === 'state.md')?.status).toBe('invalidated');
    expect(result.documents.find(d => d.path === 'style.md')).toMatchObject({ owner: 'manual', status: 'active' });
    await expect(f.memory.commit({ operationId: 'late', sourceRefs: [f.refs[3]], changes: [{ path: 'events/late.md', body: '迟到', expectedDigest: null }] })).rejects.toThrow(/来源/);
  });

  it('protects external edits both against stale digests and after rereading as manual owner', async () => {
    const f = await memoryFixture();
    await f.memory.commit({ operationId: 'first', sourceRefs: [f.refs[1]], changes: [{ path: 'state.md', body: '门口', expectedDigest: null }] });
    const doc = (await f.memory.list()).documents[0];
    await f.store.write('memory/main/state.md', (await f.store.read('memory/main/state.md')) + '\n用户补充：门是红色。');
    await expect(f.memory.commit({ operationId: 'stale', sourceRefs: [f.refs[3]], changes: [{ path: 'state.md', body: '屋内', expectedDigest: doc.digest }] })).rejects.toThrow(/修改/);
    const state = (await f.memory.list()).documents[0];
    expect(state.owner).toBe('manual');
    await expect(f.memory.commit({ operationId: 'next', sourceRefs: [f.refs[3]], changes: [{ path: state.path, body: '屋内', expectedDigest: state.digest }] })).rejects.toThrow(/手动/);
  });

  it('recovers prepared partial writes, isolates conflicting manual changes, and rolls back deleted-source writes', async () => {
    const f = await memoryFixture();
    const write = f.store.write.bind(f.store);
    let fail = true;
    f.store.write = async (path, text) => {
      if (fail && path === 'memory/main/events/entry.md') throw new Error('断电');
      return write(path, text);
    };
    await expect(f.memory.commit({ operationId: 'partial', sourceRefs: [f.refs[3]], changes: [
      { path: 'state.md', body: '屋内', expectedDigest: null }, { path: 'events/entry.md', body: '进屋', expectedDigest: null },
    ] })).rejects.toThrow('断电');
    fail = false;
    expect((await f.memory.list()).documents.filter(d => d.status === 'active')).toHaveLength(2);
    const state = (await f.memory.list()).documents.find(d => d.path === 'state.md')!;
    const entry = (await f.memory.list()).documents.find(d => d.path === 'events/entry.md')!;
    fail = true;
    await expect(f.memory.commit({ operationId: 'conflict', sourceRefs: [f.refs[3]], changes: [
      { path: 'state.md', body: '新状态', expectedDigest: state.digest }, { path: 'events/entry.md', body: '新事件', expectedDigest: entry.digest },
    ] })).rejects.toThrow('断电');
    fail = false;
    await write('memory/main/state.md', '用户在断电后重新写下的笔记');
    const recovered = await f.memory.list();
    expect(recovered.conflicts).toContain('conflict');
    expect(recovered.documents.filter(d => d.status === 'active')).toHaveLength(0);

    const g = await memoryFixture();
    await g.store.write('memory/main/style.md', '用户写下的文风约定');
    const gWrite = g.store.write.bind(g.store);
    g.store.write = async (path, text) => { if (path === 'memory/main/events/late.md') throw new Error('写入中断'); return gWrite(path, text); };
    await expect(g.memory.commit({ operationId: 'old-history', sourceRefs: [g.refs[3]], changes: [
      { path: 'state.md', body: '尚未完成', expectedDigest: null }, { path: 'events/late.md', body: '尚未完成', expectedDigest: null },
    ] })).rejects.toThrow('写入中断');
    g.store.write = gWrite;
    await updateArchiveStory(g.story.id, current => ({ session: { ...current.session, messages: current.session.messages.slice(0, 2) } }));
    expect((await g.memory.list()).documents).toMatchObject([{ path: 'style.md', owner: 'manual', status: 'active' }]);
    expect(await g.store.read('memory/main/state.md')).toBeNull();
  });
});
