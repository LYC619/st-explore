import { describe, expect, it, vi } from 'vitest';
import type { Repo } from '@/lib/repo';
import type { ArchiveCharacter, ArchiveStory } from '@/types/archive';
import type { ChatSession } from '@/types/chat';
import { buildBranchFromSession, buildCharacterFromCard, buildStoryFromSession, updateArchiveStory } from '@/lib/archive-db';
import { avatarKey, chatKey, createRoleplayCatalog } from '@/lib/roleplay/catalog';
import { encodeLiveChat } from '@/lib/roleplay/live-chat';
import { sourceRefs } from '@/lib/roleplay/fingerprint';
import { toStoryIndex } from '@/lib/story-index';
import { createMemFs } from '@/lib/vault/fs';
import { createVault } from '@/lib/vault/vault-backend';
import { preserveHiddenTavernTags, roleplayLibraryTags } from '@/lib/roleplay/library-tags';
import { DEFAULT_LIBRARY_TAG_PREFERENCES } from '@/lib/library-tag-preferences';

function memoryRepo<T extends { id: string; updatedAt: number }>(initial: T[]) {
  const items = new Map(initial.map(item => [item.id, structuredClone(item)]));
  let writes = 0, listReads = 0, getReads = 0, lightReads = 0, fail = false;
  const repo: Repo<T> = {
    list: async () => { listReads++; return [...items.values()].map(item => structuredClone(item)); },
    listLight: async () => {
      lightReads++;
      return [...items.values()].map(item => 'session' in item ? toStoryIndex(item as unknown as ArchiveStory) as unknown as T : structuredClone(item));
    },
    get: async id => { getReads++; return structuredClone(items.get(id)); },
    put: async item => { if (fail) throw new Error('磁盘写入失败'); items.set(item.id, structuredClone(item)); writes++; },
    remove: async id => { items.delete(id); },
  };
  return { repo, items, writes: () => writes, listReads: () => listReads, getReads: () => getReads,
    lightReads: () => lightReads, fail: (value: boolean) => { fail = value; } };
}

function character(id: string): ArchiveCharacter {
  return { ...buildCharacterFromCard({ spec: 'chara_card_v2', spec_version: '2.0',
    data: { name: '林', description: '守门人', first_mes: '请进', extensions: { plugin: { keep: true } } },
    custom_card_field: ['keep'],
  }), id };
}

function session(id = 'session'): ChatSession {
  return {
    id, title: '雨夜', createdAt: 1, character: { name: '林' }, user: { name: '旅人' },
    rawMetadata: { foreign_header: { keep: true }, chat_metadata: { plugin: { count: 2 } } },
    messages: [
      { id: 'm1', role: 'user', content: '开门' },
      { id: 'm2', role: 'assistant', content: '请进', rawData: { extra: { plugin: [1, 2] } } },
      { id: 'm3', role: 'user', content: '外面有雨' },
    ],
  };
}

function fixture() {
  const main: ArchiveStory = { ...buildStoryFromSession(session(), 'character-a'), id: 'story-a',
    rating: 8, status: '进行中', sourcePath: '原始聊天.jsonl', lastFloor: 2,
    meta: { modelsUsed: ['model'], playTimeMs: 10, assetSnapshot: { world: 123 } },
    markers: [{ messageId: 'm2', messageIndex: 1, title: '初见', createdAt: 1 }, { messageId: 'm3', messageIndex: 2, title: '雨声', createdAt: 2 }],
    favorites: ['m2', 'm3'], lastViewedBranchId: 'branch-a',
    branches: [{ id: 'branch-a', name: '另一条线', session: session('branch-session'), markers: [], favorites: ['m1'], createdAt: 2, updatedAt: 3 }],
  };
  const second = { ...buildStoryFromSession(session('second'), 'character-a'), id: 'story-b' };
  const other = { ...buildStoryFromSession(session('other'), 'character-b'), id: 'story-c' };
  const stories = memoryRepo([main, second, other]);
  const characters = memoryRepo([character('character-a'), character('character-b'), character('character-empty')]);
  return { stories, characters, options: { stories: stories.repo, characters: characters.repo, storyId: main.id }, main };
}

function replacementFixture() {
  const f = fixture();
  const original = f.stories.items.get('story-a')!;
  original.title = 'same-name';
  original.session.rawMetadata = { ...original.session.rawMetadata, ste_catalog: { fileName: 'same-name' } };
  const replacement = { ...buildStoryFromSession(session('replacement-session'), 'character-a'), id: 'replacement-story', title: 'same-name' };
  replacement.session.messages[0].content = 'replacement-only prose';
  replacement.session.rawMetadata = { ...replacement.session.rawMetadata, ste_catalog: { fileName: 'same-name' } };
  function replace(change: 'delete' | 'rebind') {
    if (change === 'delete') f.stories.items.delete(original.id);
    else f.stories.items.set(original.id, { ...original, characterId: 'character-b' });
    f.stories.items.set(replacement.id, structuredClone(replacement));
  }
  return { ...f, replacement, replace };
}

describe('roleplay character/chat catalog', () => {
  it('hides unbound unused placeholders while preserving their stories and direct chat entry', async () => {
    const source = (id: string, name: string) => ({ ...buildStoryFromSession({ ...session(id), character: { name } }), id });
    const stories = memoryRepo([source('active', 'unused'), source('other', 'unused'), source('named', '真实角色')]);
    const characters = memoryRepo<ArchiveCharacter>([]);
    const catalog = await createRoleplayCatalog({ stories: stories.repo, characters: characters.repo, storyId: 'active' });
    const list = await catalog.characters();
    expect(list.map(item => item.name)).toEqual(expect.arrayContaining(['未绑定角色 · 雨夜', '真实角色']));
    expect(list).toHaveLength(2);
    const other = await createRoleplayCatalog({ stories: stories.repo, characters: characters.repo, storyId: 'other' });
    expect((await other.characters()).find(item => item.avatar === other.initial.avatar)?.name).toBe('未绑定角色 · 雨夜');
    expect(stories.items.size).toBe(3);
    expect(stories.writes()).toBe(0);
  });

  it('reads one requested character without rescanning unrelated characters or stories', async () => {
    const f = fixture();
    const catalog = await createRoleplayCatalog(f.options);
    const before = { characters: f.characters.listReads(), stories: f.stories.listReads(),
      characterGets: f.characters.getReads(), storyGets: f.stories.getReads() };
    f.characters.items.get('character-a')!.card.data!.description = '刚修改的角色正文';
    const selected = await catalog.character(avatarKey('character-a'));
    expect(selected).toMatchObject({ avatar: avatarKey('character-a'), description: '刚修改的角色正文',
      custom_card_field: ['keep'], data: { extensions: { plugin: { keep: true } } } });
    expect(f.characters.listReads() - before.characters).toBe(0);
    expect(f.stories.listReads() - before.stories).toBe(0);
    expect(f.characters.getReads() - before.characterGets).toBe(1);
    expect(f.stories.getReads() - before.storyGets).toBe(2);
  });

  it('uses stable, collision-free keys and enumerates all stored mainlines and internal branches', async () => {
    const f = fixture();
    const catalog = await createRoleplayCatalog({ ...f.options, branchId: null });
    expect(chatKey('a~b', null)).not.toBe(chatKey('a', 'b'));
    expect(chatKey('a', null)).not.toBe(chatKey('a', 'main'));
    expect(avatarKey('a/b')).not.toBe(avatarKey('a%2Fb'));
    expect(catalog.initial).toMatchObject({ storyId: 'story-a', branchId: null, avatar: avatarKey('character-a'), key: chatKey('story-a', null) });
    const chats = await catalog.chats(avatarKey('character-a'));
    expect(chats).toHaveLength(3);
    expect(new Set(chats.map(chat => chat.file_name)).size).toBe(3);
    expect(chats[0]).toMatchObject({ key: catalog.initial.key, chat_items: 3, mes: '外面有雨' });
    for (const chat of chats) expect((await catalog.locate(avatarKey('character-a'), chat.file_name))?.key).toBe(chat.key);
    expect(await catalog.chats(avatarKey('character-b'))).toHaveLength(1);
    expect(f.stories.lightReads()).toBeGreaterThan(0);
    expect(f.stories.listReads()).toBe(0);
    expect(f.stories.writes()).toBe(0);
  });

  it('prefers the requested branch, restores last line when omitted, and isolates captured repositories', async () => {
    const f = fixture();
    const selected = await createRoleplayCatalog({ ...f.options, branchId: 'branch-a' });
    expect(selected.initial.branchId).toBe('branch-a');
    const chars = await selected.characters();
    expect(chars.find(item => item.avatar === avatarKey('character-a'))?.chat).toBe(selected.initial.fileName);
    expect((await createRoleplayCatalog(f.options)).initial.branchId).toBe('branch-a');
    await expect(createRoleplayCatalog({ ...f.options, branchId: 'missing' })).rejects.toThrow(/分支不存在/);
    await expect(createRoleplayCatalog({ ...f.options, storyId: 'missing' })).rejects.toThrow(/故事不存在/);
    expect(chars[0]).toMatchObject({ name: '林', description: '守门人', custom_card_field: ['keep'], data: { extensions: { plugin: { keep: true } } } });

    const b = fixture();
    const first = await createRoleplayCatalog({ ...f.options, branchId: null });
    const second = await createRoleplayCatalog({ ...b.options, branchId: null });
    await first.rename(first.initial.avatar, first.initial.fileName, '库 A 的新名字');
    expect(f.stories.items.get('story-a')?.title).toBe('库 A 的新名字');
    expect(b.stories.items.get('story-a')?.title).toBe('雨夜');
    expect((await second.existingLine(second.initial.avatar, second.initial.fileName))?.story.title).toBe('雨夜');
  });

  it('reads known chats from their current story without loading every body on each lookup or save', async () => {
    const f = fixture();
    const catalog = await createRoleplayCatalog({ ...f.options, branchId: null });
    const lists = f.stories.listReads();
    await catalog.locate(catalog.initial.avatar, catalog.initial.key);
    await updateArchiveStory('story-a', current => ({ session: { ...current.session,
      messages: current.session.messages.map(message => ({ ...message, content: '最新正文' })),
    } }), f.stories.repo);
    const line = await catalog.existingLine(catalog.initial.avatar, catalog.initial.fileName);
    expect(line?.line.session.messages[0].content).toBe('最新正文');
    await catalog.resolveForSave(catalog.initial.avatar, catalog.initial.fileName, encodeLiveChat(session()));
    expect(f.stories.listReads()).toBe(lists);
    expect(f.stories.getReads()).toBeGreaterThanOrEqual(3);
    await f.stories.repo.remove('story-a');
    await expect(catalog.locate(catalog.initial.avatar, catalog.initial.fileName)).rejects.toThrow(/不存在|删除/);
    expect(f.stories.listReads()).toBe(lists);
  });

  it.each(['delete', 'rebind'] as const)('never transfers an issued filename to a replacement story after %s', async change => {
    const f = replacementFixture();
    const catalog = await createRoleplayCatalog({ ...f.options, branchId: null });
    const issued = { ...catalog.initial };
    f.replace(change);
    const refreshed = await catalog.chats(issued.avatar);
    const stale = encodeLiveChat(session()); stale[1].mes = 'late original prose';
    await expect(catalog.resolveForSave(issued.avatar, issued.fileName, stale)).rejects.toThrow(/不存在|删除|角色/);
    await expect(catalog.existingLine(issued.avatar, issued.fileName)).rejects.toThrow(/不存在|删除|角色/);
    const replacement = refreshed.find(chat => chat.key === chatKey('replacement-story', null))!;
    expect(replacement.file_name).not.toBe(`${issued.fileName}.jsonl`);
    const located = await catalog.locate(issued.avatar, replacement.file_name);
    expect(located?.storyId).toBe('replacement-story');
    expect((await catalog.resolveForSave(issued.avatar, located!.fileName, encodeLiveChat(f.replacement.session))).storyId).toBe('replacement-story');
    expect(f.stories.items.get('replacement-story')).toEqual(f.replacement);
  });

  it('does not rename a replacement story when an old rename was already awaiting its list during rebind', async () => {
    const f = replacementFixture();
    let blockList = false, release!: () => void, started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { started = resolve; });
    const queuedRepo: Repo<ArchiveStory> = { ...f.stories.repo, listLight: async () => {
      if (blockList) { blockList = false; started(); await gate; }
      return f.stories.repo.listLight();
    } };
    const catalog = await createRoleplayCatalog({ ...f.options, stories: queuedRepo, branchId: null });
    blockList = true;
    const rejected = expect(catalog.rename(catalog.initial.avatar, catalog.initial.fileName, 'late original rename')).rejects.toThrow(/不存在|删除|角色/);
    await entered;
    f.replace('rebind');
    release();
    await rejected;
    expect(f.stories.items.get('replacement-story')).toEqual(f.replacement);
    expect(f.stories.writes()).toBe(0);
  });

  it('keeps disambiguated persistent filenames round-trippable through locate, existingLine and save resolution', async () => {
    const f = fixture();
    for (const id of ['story-a', 'story-b']) {
      const story = f.stories.items.get(id)!;
      story.session.rawMetadata = { ...story.session.rawMetadata, ste_catalog: { fileName: 'shared-alias' } };
    }
    const catalog = await createRoleplayCatalog({ ...f.options, branchId: null });
    const sharedKeys = new Set([chatKey('story-a', null), chatKey('story-b', null)]);
    const chats = (await catalog.chats(catalog.initial.avatar)).filter(chat => sharedKeys.has(chat.key));
    expect(new Set(chats.map(chat => chat.file_name)).size).toBe(2);
    for (const chat of chats) {
      const located = await catalog.locate(catalog.initial.avatar, chat.file_name);
      const current = await catalog.existingLine(catalog.initial.avatar, located!.fileName);
      expect(current?.locator).toEqual(located);
      const resolved = await catalog.resolveForSave(catalog.initial.avatar, located!.fileName, encodeLiveChat(current!.line.session));
      expect(resolved).toMatchObject({ key: chat.key, fileName: located!.fileName, created: false });
      expect((await catalog.locate(catalog.initial.avatar, chat.key))?.fileName).toBe(located!.fileName);
    }
    await expect(catalog.locate(catalog.initial.avatar, 'shared-alias')).rejects.toThrow(/重名|多个/);
  });

  it('leaves another character chat pending until saving and creates it once for overlapping saves', async () => {
    const f = fixture();
    const catalog = await createRoleplayCatalog({ ...f.options, branchId: null });
    const empty = (await catalog.characters()).find(item => item.avatar === avatarKey('character-empty'))!;
    expect(await catalog.locate(empty.avatar, empty.chat)).toBeUndefined();
    expect(await catalog.chats(empty.avatar)).toEqual([]);
    const payload = encodeLiveChat(session('new'));
    const anotherCatalog = await createRoleplayCatalog({ ...f.options, branchId: null });
    const [first, second] = await Promise.all([
      catalog.resolveForSave(empty.avatar, empty.chat, payload),
      anotherCatalog.resolveForSave(empty.avatar, `${empty.chat}.jsonl`, payload),
    ]);
    expect(first.created).toBe(true);
    expect(second).toMatchObject({ storyId: first.storyId, branchId: null, created: false, key: first.key });
    expect(f.stories.writes()).toBe(1);
    const stored = f.stories.items.get(first.storyId)!;
    expect(stored.characterId).toBe('character-empty');
    expect(stored.session.rawMetadata?.foreign_header).toEqual({ keep: true });
    const changed = structuredClone(payload); changed[2].mes = '由 session 保存的下一版';
    await catalog.resolveForSave(empty.avatar, empty.chat, changed);
    expect(f.stories.writes()).toBe(1);
  });

  it('creates nested checkpoints inside the parent story while retaining parent, branches and bookmarks', async () => {
    const f = fixture();
    const catalog = await createRoleplayCatalog({ ...f.options, branchId: null });
    await updateArchiveStory('story-a', () => ({ rating: 9 }), f.stories.repo);
    const before = structuredClone(f.stories.items.get('story-a')!);
    const payload = encodeLiveChat(before.session).slice(0, 3);
    payload[0] = { user_name: 'unused', character_name: 'unused', chat_metadata: { main_chat: catalog.initial.fileName, checkpoint: true } };
    const child = await catalog.resolveForSave(catalog.initial.avatar, '雨夜 - Checkpoint #1', payload);
    expect(child).toMatchObject({ storyId: 'story-a', created: true });
    const after = f.stories.items.get('story-a')!;
    expect(after).toMatchObject({ session: before.session, markers: before.markers, favorites: before.favorites, meta: before.meta, rating: 9 });
    const branch = after.branches!.find(item => item.id === child.branchId)!;
    expect(branch.session.rawMetadata?.ste_catalog.runtimeParent).toEqual({ schema: 1,
      storyId: 'story-a', branchId: child.branchId, parentBranchId: null, sourceRefs: sourceRefs(before.session).slice(0, 2) });
    expect(branch.markers).toEqual([before.markers[0]]);
    expect(branch.favorites).toEqual(['m2']);
    expect((await catalog.resolveForSave(catalog.initial.avatar, '雨夜 - Checkpoint #1', payload)).created).toBe(false);
    const grandchildPayload = encodeLiveChat(branch.session);
    grandchildPayload[0].chat_metadata!.main_chat = child.fileName;
    const grandchild = await catalog.resolveForSave(child.avatar, '分支的分支', grandchildPayload);
    const descendant = f.stories.items.get('story-a')!.branches!.find(item => item.id === grandchild.branchId)!;
    expect(descendant.session.rawMetadata?.ste_catalog.runtimeParent).toEqual({ schema: 1,
      storyId: 'story-a', branchId: grandchild.branchId, parentBranchId: child.branchId, sourceRefs: sourceRefs(branch.session) });
  });

  it('renames only display metadata, persists old aliases, treats filenames as opaque aliases, and rejects collisions', async () => {
    const f = fixture();
    const catalog = await createRoleplayCatalog({ ...f.options, branchId: null });
    await expect(catalog.locate(catalog.initial.avatar, '雨夜')).rejects.toThrow(/重名|多个/);
    const before = structuredClone(f.stories.items.get('story-a')!);
    const renamed = await catalog.rename(catalog.initial.avatar, `${catalog.initial.fileName}.jsonl`, '新故事名.jsonl');
    expect(renamed.sanitizedFileName).toBe('新故事名');
    const after = f.stories.items.get('story-a')!;
    expect(after).toMatchObject({ title: '新故事名', rating: 8, status: '进行中', sourcePath: '原始聊天.jsonl', session: { messages: before.session.messages } });
    const reopened = await createRoleplayCatalog({ ...f.options, branchId: null });
    expect((await reopened.locate(catalog.initial.avatar, catalog.initial.fileName))?.key).toBe(catalog.initial.key);
    expect((await reopened.locate(catalog.initial.avatar, '新故事名'))?.key).toBe(catalog.initial.key);
    await expect(reopened.rename(catalog.initial.avatar, chatKey('story-b', null), '新故事名')).rejects.toThrow(/重名|占用/);
    expect((await reopened.rename(avatarKey('character-b'), chatKey('story-c', null), '新故事名')).locator.storyId).toBe('story-c');
    expect((await reopened.rename(catalog.initial.avatar, chatKey('story-a', 'branch-a'), '改名的支线')).locator.branchId).toBe('branch-a');
    const pathAlias = await reopened.rename(catalog.initial.avatar, '新故事名', '../名字/只是别名');
    expect(pathAlias.sanitizedFileName).toBe('../名字/只是别名');
    expect(f.stories.items.get('story-a')?.sourcePath).toBe('原始聊天.jsonl');
  });

  it('resolves stable identities after renaming to a stable key and importing a branch copy', async () => {
    const f = fixture();
    const catalog = await createRoleplayCatalog({ ...f.options, branchId: null });
    await catalog.rename(catalog.initial.avatar, catalog.initial.fileName, catalog.initial.key);
    const copied = structuredClone(f.stories.items.get('story-a')!.session);
    const imported = buildBranchFromSession(copied, '导入的支线');
    await updateArchiveStory('story-a', current => ({ branches: [...current.branches ?? [], imported] }), f.stories.repo);
    const reopened = await createRoleplayCatalog({ ...f.options, branchId: null });
    const chats = await reopened.chats(reopened.initial.avatar);
    for (const branchId of [null, imported.id]) {
      const key = chatKey('story-a', branchId);
      const listed = chats.find(chat => chat.key === key)!;
      const located = await reopened.locate(reopened.initial.avatar, key);
      expect(located).toMatchObject({ storyId: 'story-a', branchId, key, fileName: listed.file_name.replace(/\.jsonl$/, '') });
      expect(await reopened.resolveForSave(reopened.initial.avatar, key, encodeLiveChat(copied))).toMatchObject({ storyId: 'story-a', branchId, key, created: false });
      await expect(reopened.locate(avatarKey('character-b'), key)).rejects.toThrow(/角色/);
    }
  });

  it('rejects a deleted branch key retained in an imported copy aliases both on refresh and after reopening', async () => {
    const f = fixture();
    const catalog = await createRoleplayCatalog({ ...f.options, branchId: 'branch-a' });
    const original = catalog.initial;
    await catalog.rename(original.avatar, original.key, '改名后的分支');
    const copied = structuredClone(f.stories.items.get('story-a')!.branches![0].session);
    const imported = buildBranchFromSession(copied, '导入的分支副本');
    await updateArchiveStory('story-a', current => ({ branches: [...current.branches ?? [], imported] }), f.stories.repo);
    const beforeDeletion = await createRoleplayCatalog({ ...f.options, branchId: null });
    await updateArchiveStory('story-a', current => ({ branches: current.branches!.filter(branch => branch.id !== original.branchId) }), f.stories.repo);
    const reopened = await createRoleplayCatalog({ ...f.options, branchId: null });
    for (const current of [beforeDeletion, reopened]) {
      await current.chats(original.avatar);
      await expect(current.locate(original.avatar, original.key)).rejects.toThrow(/不存在|删除/);
      await expect(current.resolveForSave(original.avatar, original.key, encodeLiveChat(copied))).rejects.toThrow(/不存在|删除/);
      const child = encodeLiveChat(copied); child[0].chat_metadata!.main_chat = original.key;
      await expect(current.resolveForSave(original.avatar, '已删父聊天的新分支', child)).rejects.toThrow(/不存在|删除/);
      expect(await current.locate(original.avatar, chatKey('story-a', imported.id))).toMatchObject({ branchId: imported.id });
    }
  });

  it('handles unbound synthetic characters, validation rejections, retryable failures, and isCurrent guards', async () => {
    const f = fixture();
    const unbound = { ...buildStoryFromSession(session('unbound')), id: 'unbound' };
    f.stories.items.set(unbound.id, unbound);
    const unboundCat = await createRoleplayCatalog({ ...f.options, storyId: unbound.id, branchId: null });
    const unboundCreated = await unboundCat.resolveForSave(unboundCat.initial.avatar, '未绑定的新聊天', encodeLiveChat(session('unbound-new')));
    expect(f.stories.items.get(unboundCreated.storyId)?.characterId).toBeUndefined();
    expect(f.characters.writes()).toBe(0);

    let current = true;
    const catalog = await createRoleplayCatalog({ ...f.options, branchId: null, isCurrent: () => current });
    const badPayload = encodeLiveChat(session()); badPayload.push({ mes: '没有 ID', is_user: false });
    await expect(catalog.resolveForSave(catalog.initial.avatar, '坏消息', badPayload)).rejects.toThrow(/消息.*ID/);
    const missingParent = encodeLiveChat(session()); missingParent[0].chat_metadata!.main_chat = '不存在的父聊天';
    await expect(catalog.resolveForSave(catalog.initial.avatar, '坏分支', missingParent)).rejects.toThrow(/父聊天|原聊天/);
    await expect(catalog.resolveForSave('missing.png', '坏角色', encodeLiveChat(session()))).rejects.toThrow(/角色不存在/);
    await expect(catalog.rename(catalog.initial.avatar, catalog.initial.fileName, ' ')).rejects.toThrow(/名称/);
    await expect(catalog.rename(catalog.initial.avatar, catalog.initial.fileName, 'bad\u0000name')).rejects.toThrow(/名称/);

    f.stories.fail(true);
    await expect(catalog.resolveForSave(avatarKey('character-empty'), '重试聊天', encodeLiveChat(session()))).rejects.toThrow('磁盘写入失败');
    expect(await catalog.locate(avatarKey('character-empty'), '重试聊天')).toBeUndefined();
    f.stories.fail(false);
    expect((await catalog.resolveForSave(avatarKey('character-empty'), '重试聊天', encodeLiveChat(session()))).created).toBe(true);

    current = false;
    await expect(catalog.rename(catalog.initial.avatar, catalog.initial.fileName, '迟到的名字')).rejects.toThrow(/切换|关闭|失效/);
  });

  it('opens the chat directory without loading unrelated story bodies, then reads only the chosen character chats', async () => {
    const disk = createMemFs();
    for (let i = 0; i < 12; i++) {
      const char = { ...buildCharacterFromCard({ name: `角色${i}` }), id: `c${i}` };
      await disk.writeText(`角色/C${i}/档案.json`, JSON.stringify(char));
      for (let j = 0; j < 2; j++) {
        const story = { ...buildStoryFromSession({ id: `session-${i}-${j}`, title: '同名', createdAt: 1,
          character: { name: char.name }, user: { name: '用户' },
          messages: [{ id: 'm1', role: 'assistant' as const, content: '保留完整正文'.repeat(100) }],
          rawMetadata: { ste_catalog: { fileName: '共同名称', aliases: ['旧名称'] }, chat_metadata: { plugin: { keep: true } } },
        }, char.id), id: `s${i}-${j}` };
        await disk.writeText(`角色/C${i}/故事/S${j}/故事.json`, JSON.stringify(story));
      }
    }
    const read = vi.spyOn(disk, 'readText');
    const vault = createVault(disk), stories = vault.repo<ArchiveStory>('archiveStories'), characters = vault.repo<ArchiveCharacter>('characters');
    await stories.listLight(); read.mockClear();
    const catalog = await createRoleplayCatalog({ stories, characters, storyId: 's0-0' });
    expect(await catalog.characters()).toHaveLength(12);
    const bodyPaths = () => read.mock.calls.map(([file]) => file).filter(file => file.endsWith('/故事.json'));
    expect(bodyPaths().every(file => file === '角色/C0/故事/S0/故事.json')).toBe(true);
    const chats = await catalog.chats(avatarKey('c0'));
    expect(chats).toHaveLength(2);
    expect(bodyPaths().every(file => file.startsWith('角色/C0/'))).toBe(true);
    expect((await catalog.existingLine(avatarKey('c0'), chats[0].file_name))?.line.session.messages[0].content).toBe('保留完整正文'.repeat(100));
  });
});

describe('roleplay library tag projection', () => {
  it('projects type/rating filters and preserves hidden original ST tag data on save', () => {
    const base = { tags: [{ id: 'manual', name: 'ST手动标签' }, { id: 'ste-library:old', name: '旧标签' }], tag_map: { [avatarKey('c')]: ['manual', 'ste-library:old'] } };
    const linked = roleplayLibraryTags([{ id: 'c', tags: ['题材/悬疑', '人物/少女', '待转移'], type: '人物', rating: 8 }], DEFAULT_LIBRARY_TAG_PREFERENCES, base);
    expect(linked.tags.map(tag => tag.name)).toEqual(['人物', '剧情', '玩法', '综合', '同人', '神作', '精品', '及格']);
    expect(linked.tag_map[avatarKey('c')]).toHaveLength(2);
    expect(linked.tag_map[avatarKey('c')]).not.toContain('manual');
    const removed = roleplayLibraryTags([{ id: 'c', tags: [], type: '人物', rating: 8 }], { ...DEFAULT_LIBRARY_TAG_PREFERENCES, deletedCategories: ['类型'] }, base);
    expect(removed.tags.map(tag => tag.name)).toEqual(['神作', '精品', '及格']);

    const saved = preserveHiddenTavernTags({ tags: [{ id: 'manual', name: '原有标签' }], tag_map: { a: ['manual'] } },
      { tags: [{ id: 'ste-library:x', name: '人物' }, { id: 'new', name: '新标签' }], tag_map: { a: ['ste-library:x', 'new'] } });
    expect(saved.tags).toEqual([{ id: 'manual', name: '原有标签' }, { id: 'new', name: '新标签' }]);
    expect(saved.tag_map.a).toEqual(['manual', 'new']);
  });

  it('projects organizing tags and respects deleted tags/categories', () => {
    const characters = [
      { id: 'missing', tags: ['缺总结', '日记完', '其他标签'], type: '人物' as const, rating: 8 },
      { id: 'done', tags: ['总结完', '缺日记'], type: '人物' as const, rating: 8 },
      { id: 'untagged', tags: [], type: '剧情' as const },
    ];
    const preferences = { ...DEFAULT_LIBRARY_TAG_PREFERENCES, chatVisible: [...DEFAULT_LIBRARY_TAG_PREFERENCES.chatVisible!, '缺总结', '总结完', '缺日记', '日记完'] };
    const linked = roleplayLibraryTags(characters, preferences, {});
    expect(linked.tags.slice(8).map(tag => tag.name)).toEqual(['缺总结', '总结完', '缺日记', '日记完']);
    const missing = linked.tags.find(tag => tag.name === '缺总结')!;
    expect(characters.filter(c => linked.tag_map[avatarKey(c.id)].includes(missing.id)).map(c => c.id)).toEqual(['missing']);
    expect(roleplayLibraryTags([...characters].reverse(), preferences, {}).tags).toEqual(linked.tags);

    const shortPrefs = { ...DEFAULT_LIBRARY_TAG_PREFERENCES, chatVisible: ['缺总结', '缺日记'] };
    expect(roleplayLibraryTags([{ id: 'missing', tags: ['缺总结', '缺日记'] }], { ...shortPrefs, deleted: ['缺总结'] }, {}).tags.map(t => t.name)).toEqual(['缺日记']);
    expect(roleplayLibraryTags([{ id: 'missing', tags: ['缺总结', '缺日记'] }], { ...shortPrefs, deletedCategories: ['未分类'] }, {}).tag_map[avatarKey('missing')]).toEqual([]);
  });
});
