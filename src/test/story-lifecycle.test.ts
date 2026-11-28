import { beforeEach, describe, expect, it } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import type { ArchiveStory } from '@/types/archive';
import type { ChatSession } from '@/types/chat';
import { openDB, closeDB } from '@/lib/idb';
import {
  buildStoryFromSession,
  buildBranchFromSession,
  getArchiveStory,
  getBranchLine,
  getLastViewedLine,
  resolveInitialBranchId,
  saveArchiveStory,
  updateArchiveStory,
  updateBranchLine,
} from '@/lib/archive-db';
import { normalizeStoryTitle, renameArchiveStory } from '@/lib/story-rename';
import { bindSessionToCharacter } from '@/lib/bind-story';

const makeSession = (id: string, model = 'claude'): ChatSession => ({
  id,
  title: `会话${id}`,
  messages: [
    { id: `${id}-m1`, role: 'user', content: 'hi', rawData: {} },
    { id: `${id}-m2`, role: 'assistant', content: 'hello', rawData: { extra: { model } } },
  ],
  character: { name: 'B' },
  user: { name: 'A' },
  createdAt: 1,
});

describe('story branches: buildBranchFromSession / getBranchLine / updateBranchLine', () => {
  it('建分支、切片查询主线与分支，缺失返回 undefined', () => {
    expect(buildBranchFromSession(makeSession('s2'), '').name).toBe('会话s2');
    expect(buildBranchFromSession(makeSession('s2'), '告白失败线').name).toBe('告白失败线');

    const story = buildStoryFromSession(makeSession('s1'), 'char_1');
    story.lastFloor = 42;
    const branch = buildBranchFromSession(makeSession('s2'), '支线');
    branch.lastFloor = 7;
    story.branches = [branch];

    const trunk = getBranchLine(story, null)!;
    expect(trunk.session.id).toBe('s1');
    expect(trunk.lastFloor).toBe(42);
    expect(trunk.favorites).toEqual([]);

    const line = getBranchLine(story, branch.id)!;
    expect(line.session.id).toBe('s2');
    expect(line.lastFloor).toBe(7);
    expect(getBranchLine(story, 'nope')).toBeUndefined();
  });

  it('updateBranchLine 主线重算 meta 且 lastFloor 变更不 bump updatedAt，分支更新不污染主线与其他分支', () => {
    const story = buildStoryFromSession(makeSession('s1', 'claude'), 'char_1');
    const before = story.updatedAt;
    const next = updateBranchLine(story, null, { session: makeSession('s1b', 'gpt') });
    expect(next.meta.lastModel).toBe('gpt');
    expect(next.updatedAt).toBeGreaterThanOrEqual(before);
    expect(story.session.id).toBe('s1');

    const floorOnly = updateBranchLine(story, null, { lastFloor: 99 });
    expect(floorOnly.lastFloor).toBe(99);
    expect(floorOnly.updatedAt).toBe(before);

    const b1 = buildBranchFromSession(makeSession('s2'), '甲');
    const b2 = buildBranchFromSession(makeSession('s3'), '乙');
    story.branches = [b1, b2];
    const branched = updateBranchLine(story, b1.id, { favorites: ['s2-m1'], lastFloor: 3 });
    expect(branched.branches!.find((b) => b.id === b1.id)).toMatchObject({ favorites: ['s2-m1'], lastFloor: 3 });
    expect(branched.branches!.find((b) => b.id === b2.id)).toBe(b2);
    expect(branched.session.id).toBe('s1');
    expect(updateBranchLine(story, 'ghost', { lastFloor: 1 })).toBe(story);
  });

  it('getLastViewedLine 与 resolveInitialBranchId 正确区分显式主线、缺省分支与失效回退', () => {
    const story = buildStoryFromSession(makeSession('main'), 'char_1');
    story.lastFloor = 12;
    const branch = buildBranchFromSession(makeSession('branch'), '支线');
    branch.lastFloor = 7;
    story.branches = [branch];

    expect(getLastViewedLine(story)).toMatchObject({ branchId: null, line: { lastFloor: 12 } });
    story.lastViewedBranchId = branch.id;
    expect(getLastViewedLine(story)).toMatchObject({ branchId: branch.id, line: { lastFloor: 7 } });
    expect(resolveInitialBranchId(story, undefined)).toBe(branch.id);
    expect(resolveInitialBranchId(story, null)).toBeNull();
    expect(resolveInitialBranchId(story, branch.id)).toBe(branch.id);
    expect(resolveInitialBranchId(story, 'missing')).toBe(branch.id);

    story.lastViewedBranchId = 'missing';
    expect(getLastViewedLine(story)).toMatchObject({ branchId: null, line: { lastFloor: 12 } });
  });
});

describe('story rename & bindSessionToCharacter', () => {
  beforeEach(() => {
    closeDB();
    (globalThis as unknown as { indexedDB: IDBFactory }).indexedDB = new IDBFactory();
  });

  function seed(store: string, item: Record<string, unknown>): Promise<void> {
    return openDB().then(
      (db) =>
        new Promise((resolve, reject) => {
          const tx = db.transaction(store, 'readwrite');
          tx.objectStore(store).put(item);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        }),
    );
  }

  function mkPlainStory(title: string): ArchiveStory {
    return {
      id: 's1',
      title,
      session: { id: 'session-1', title, messages: [], character: { name: '测试' }, user: { name: '用户' }, createdAt: 1 },
      markers: [],
      meta: { modelsUsed: [], playTimeMs: null },
      createdAt: 1,
      updatedAt: 1,
    };
  }

  it('normalizeStoryTitle & renameArchiveStory 同步主线 session.title 并拒绝空标题', async () => {
    expect(normalizeStoryTitle('  新故事  ')).toBe('新故事');
    expect(() => normalizeStoryTitle('  ')).toThrow('故事名称不能为空');

    await saveArchiveStory(mkPlainStory('旧名'));
    await expect(renameArchiveStory('s1', '   ')).rejects.toThrow('故事名称不能为空');
    expect((await getArchiveStory('s1'))?.title).toBe('旧名');

    await renameArchiveStory('s1', '  新名  ');
    const renamed = await getArchiveStory('s1');
    expect(renamed?.title).toBe('新名');
    expect(renamed?.session.title).toBe('新名');

    await updateArchiveStory('s1', (cur) => {
      let updated = updateBranchLine(cur, null, { session: { ...cur.session, messages: [] } });
      if (cur.session.title && cur.session.title !== cur.title) {
        updated = { ...updated, title: cur.session.title };
      }
      return updated;
    });
    expect((await getArchiveStory('s1'))?.title).toBe('新名');
  });

  const bindSession: ChatSession = {
    id: 's1',
    title: '绑定测试',
    messages: [{ id: 'm1', role: 'user', content: 'hi' }, { id: 'm2', role: 'assistant', content: 'hello（改过）' }],
    character: { name: 'B' },
    user: { name: 'A' },
    createdAt: 1,
  };

  it('绑定正在编辑的分支保留主线，后台新回复不被旧绑定快照覆盖', async () => {
    const main = { ...bindSession, title: '主线', messages: [bindSession.messages[0]] };
    await seed('archiveStories', {
      id: 'branch-story',
      title: '主线',
      session: main,
      markers: [],
      branches: [{ id: 'b', name: '分支', session: bindSession, markers: [], favorites: [], createdAt: 1, updatedAt: 1 }],
      meta: { modelsUsed: [], playTimeMs: null },
      createdAt: 1,
      updatedAt: 1,
    });
    const edited = { ...bindSession, title: '分支改名', messages: [...bindSession.messages, { id: 'new', role: 'assistant' as const, content: '新内容' }] };
    const result = await bindSessionToCharacter({
      characterId: 'character', storyId: 'branch-story', branchId: 'b', expectedSession: bindSession, session: edited, markers: [], favorites: [],
    });
    expect(result.story.session).toEqual(main);
    expect(result.story.title).toBe('主线');
    expect(result.story.branches?.[0].session).toEqual(edited);

    await expect(bindSessionToCharacter({
      characterId: 'other', storyId: 'branch-story', branchId: 'b', expectedSession: bindSession, session: bindSession, markers: [], favorites: [],
    })).rejects.toThrow('新的聊天内容');
    expect((await getArchiveStory('branch-story'))?.branches?.[0].session).toEqual(edited);
  });

  it('已有未绑定故事原地升级保留成果计数；未落库会话新建绑定故事', async () => {
    const now = Date.now();
    await seed('archiveStories', {
      id: 'astory_u1',
      title: '旧标题',
      session: { ...bindSession, messages: [bindSession.messages[0]] },
      markers: [],
      meta: { modelsUsed: [], playTimeMs: null },
      createdAt: now,
      updatedAt: now,
    });
    await seed('summaries', { id: 'sm1', bookId: 'astory_u1', bookTitle: '旧标题', kind: 'volume', title: '卷一', floorStart: 0, floorEnd: 1, content: 'x', createdAt: now, updatedAt: now });
    await seed('stories', { id: 'tr1', bookId: 'astory_u1', title: '树', nodes: [], createdAt: now, updatedAt: now });

    const { story, carried } = await bindSessionToCharacter({
      characterId: 'char_1',
      storyId: 'astory_u1',
      session: bindSession,
      markers: [{ messageId: 'm2', messageIndex: 1, title: '第一章', createdAt: now } as never],
      favorites: ['m2'],
    });
    expect(story).toMatchObject({ id: 'astory_u1', characterId: 'char_1', title: '绑定测试' });
    expect(carried).toBe(2);
    const persisted = await getArchiveStory('astory_u1');
    expect(persisted?.characterId).toBe('char_1');
    expect(persisted?.session.messages).toHaveLength(2);
    expect(persisted?.favorites).toEqual(['m2']);

    const fresh = await bindSessionToCharacter({ characterId: 'char_2', storyId: null, session: bindSession, markers: [], favorites: [] });
    expect(fresh.story.characterId).toBe('char_2');
    expect(fresh.carried).toBe(0);
    expect((await getArchiveStory(fresh.story.id))?.session.messages).toHaveLength(2);
  });
});
