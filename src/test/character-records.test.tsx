import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createVault } from '@/lib/vault/vault-backend';
import { createMemFs } from '@/lib/vault/fs';
import { setActiveVault } from '@/lib/vault/active';
import { buildStoryFromSession } from '@/lib/archive-db';
import { getCurrentRepo } from '@/lib/repo';
import type { ArchiveStory } from '@/types/archive';
import type { SummaryItem } from '@/types/summary';
import type { StoryTree } from '@/types/story-tree';

const summaryMocks = vi.hoisted(() => ({
  overrideList: null as null | (() => Promise<SummaryItem[]>),
}));

vi.mock('@/lib/summary-db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/summary-db')>();
  return {
    ...actual,
    getAllSummaries: (...args: Parameters<typeof actual.getAllSummaries>) => (
      summaryMocks.overrideList ? summaryMocks.overrideList() : actual.getAllSummaries(...args)
    ),
  };
});

import { StoryRecordsView } from '@/components/character/StoryRecordsView';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(async () => {
  summaryMocks.overrideList = null;
  if (root) await act(async () => root!.unmount());
  root = undefined;
  document.body.innerHTML = '';
  setActiveVault(null);
  vi.clearAllMocks();
});

const findButton = (name: string) => [...document.querySelectorAll('button')].find((el) => el.textContent?.trim() === name);
async function clickElement(element: HTMLElement | undefined | null) {
  expect(element).toBeTruthy();
  await act(async () => element!.click());
}
async function setInput(label: string, value: string) {
  const field = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[aria-label="${label}"]`)!;
  await act(async () => {
    const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('StoryRecordsView actions & editing', () => {
  it.each(['volume', 'diary', 'tree'] as const)('moves %s from character detail into another story branch and reloads', async (kind) => {
    const fs = createMemFs();
    const vault = createVault(fs);
    setActiveVault(vault);
    const makeStory = (id: string): ArchiveStory => ({
      ...buildStoryFromSession({ id, title: id, character: { name: 'c' }, user: { name: 'u' }, messages: [], createdAt: 1 }, 'c'),
      id,
    });
    const source = makeStory('source');
    const target = makeStory('target');
    const foreign = { ...makeStory('foreign'), characterId: 'other' };
    target.branches = [{ id: 'target-branch', name: '目标分支', session: target.session, markers: [], createdAt: 1, updatedAt: 1 }];
    for (const item of [source, target, foreign]) await vault.repo('archiveStories').put(item);
    const record = { id: 'record', bookId: source.id, bookTitle: source.title, title: '可移动成果', createdAt: 1, updatedAt: 1 };
    if (kind === 'tree') await vault.repo<StoryTree>('stories').put({ ...record, nodes: [] });
    else await vault.repo<SummaryItem>('summaries').put({ ...record, kind, content: '可阅读的全文', floorStart: 0, floorEnd: 0 });

    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(<StoryRecordsView stories={[source, target, foreign]} kind={kind} onGoGenerate={() => {}} />));
    await clickElement(findButton('移动到其他故事'));

    const select = document.querySelector<HTMLSelectElement>('[aria-label="目标故事"]')!;
    expect([...select.options].map((option) => option.value)).not.toContain('foreign');
    await act(async () => {
      select.value = target.id;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const branch = document.querySelector<HTMLSelectElement>('[aria-label="目标脉络"]')!;
    await act(async () => {
      branch.value = 'target-branch';
      branch.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await clickElement(findButton('移动'));

    expect(host.textContent).not.toContain('可移动成果');
    const saved = await vault.repo(kind === 'tree' ? 'stories' : 'summaries').get('record');
    expect(saved).toMatchObject({ bookId: target.id, branchId: 'target-branch' });
    setActiveVault(createVault(fs));
    expect(await getCurrentRepo(kind === 'tree' ? 'stories' : 'summaries').get('record')).toMatchObject({ bookId: target.id });
  });

  it.each(['volume', 'diary'] as const)('edits %s in character details and persists after reopening the vault', async (kind) => {
    const fs = createMemFs();
    const vault = createVault(fs);
    setActiveVault(vault);
    const story = buildStoryFromSession({ id: 'fixture', title: '合成故事', character: { name: 'c' }, user: { name: 'u' }, messages: [], createdAt: 1 }, 'c');
    await vault.repo('archiveStories').put(story);
    const item: SummaryItem = {
      id: 'record', bookId: story.id, bookTitle: story.title, kind, title: '原标题', content: '原记录',
      floorStart: 0, floorEnd: 49, volumeNumber: 2, createdAt: 1, updatedAt: 1, genParams: { model: 'fixture' },
    };
    await vault.repo('summaries').put(item);

    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(<StoryRecordsView stories={[story]} kind={kind} onGoGenerate={() => {}} />));
    await clickElement(findButton('编辑记录'));
    await setInput('记录标题', '修订标题');
    await setInput('记录正文', '修订后的合成记录');
    await clickElement(findButton('保存修改'));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => root!.unmount());
    root = undefined;

    const reopened = createVault(fs);
    setActiveVault(reopened);
    expect(await reopened.repo('summaries').get(item.id)).toMatchObject({
      title: '修订标题', content: '修订后的合成记录', floorStart: 0, floorEnd: 49, volumeNumber: 2, genParams: item.genParams,
    });
    root = createRoot(host);
    await act(async () => root!.render(<StoryRecordsView stories={[story]} kind={kind} onGoGenerate={() => {}} />));
    expect(host.textContent).toContain('修订后的合成记录');
  });
});

describe('StoryRecordsView scope & async race guard', () => {
  const stories = ['a', 'b'].map((id) => ({ id, title: `故事${id}`, characterId: 'c', branches: [] } as unknown as ArchiveStory));
  const records = stories.map((story) => ({
    id: `r-${story.id}`, bookId: story.id, kind: 'volume', title: `总结${story.id}`, content: `正文${story.id}`, updatedAt: 1, createdAt: 1,
  } as SummaryItem));
  const listFn = vi.fn<() => Promise<SummaryItem[]>>();
  let container: HTMLDivElement;

  beforeEach(() => {
    listFn.mockResolvedValue(records);
    summaryMocks.overrideList = listFn;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  async function renderScope(items: ArchiveStory[]) {
    await act(async () => root!.render(<StoryRecordsView stories={items} kind="volume" onGoGenerate={() => {}} />));
  }

  it('keeps the selected stable story when sorting changes and falls back only after it disappears', async () => {
    await renderScope(stories);
    expect(container.textContent).toContain('总结a');
    await renderScope([...stories].reverse());
    expect(container.textContent).toContain('总结a');
    expect(container.textContent).not.toContain('总结b');
    await renderScope([stories[1]]);
    expect(container.textContent).toContain('总结b');
    expect(container.textContent).not.toContain('总结a');
  });

  it('does not show old story records while a replacement list loads or accept the late source result', async () => {
    let resolve!: (items: SummaryItem[]) => void;
    listFn.mockReturnValueOnce(new Promise<SummaryItem[]>((done) => { resolve = done; }));
    await renderScope(stories);
    await renderScope([stories[1]]);
    expect(container.textContent).toContain('总结b');
    await act(async () => resolve(records.filter((record) => record.bookId === 'a')));
    expect(container.textContent).not.toContain('总结a');
    expect(container.textContent).toContain('总结b');
  });

  it('reports repository failure without claiming an empty story', async () => {
    listFn.mockRejectedValueOnce(new Error('读取失败'));
    await renderScope(stories);
    expect(container.textContent).toContain('读取失败');
    expect(container.textContent).not.toContain('这个故事还没有');
  });
});

describe('StoryRecordsView batch mode', () => {
  const choices = () => [...document.querySelectorAll<HTMLButtonElement>('[aria-label^="选择记录 "]')];

  async function setupBatch(characterId: string | undefined = 'c') {
    const vault = createVault(createMemFs());
    setActiveVault(vault);
    const makeStory = (id: string): ArchiveStory => ({
      ...buildStoryFromSession({ id, title: id, character: { name: '角色' }, user: { name: '玩家' }, messages: [], createdAt: 1 }, characterId),
      id,
    });
    const stories = [makeStory('a'), makeStory('b')];
    for (const story of stories) {
      await vault.repo('archiveStories').put(story);
      for (const kind of ['volume', 'diary'] as const) {
        for (const i of [1, 2]) {
          await vault.repo<SummaryItem>('summaries').put({
            id: `${story.id}-${kind}-${i}`, title: `${kind}${i}`, bookId: story.id, bookTitle: story.title, kind,
            content: `正文${i}`, floorStart: 0, floorEnd: 0, createdAt: 1, updatedAt: 1,
          });
        }
      }
    }
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    const render = async (items = stories, kind: 'volume' | 'diary' = 'volume') => {
      await act(async () => root!.render(<StoryRecordsView stories={items} kind={kind} onGoGenerate={() => {}} />));
    };
    return { stories, render };
  }

  it.each(['volume', 'diary'] as const)('keeps %s browsing clean and clears selection when batch management is done', async (kind) => {
    const { stories, render } = await setupBatch();
    await render(stories, kind);
    expect(choices()).toHaveLength(0);
    expect(findButton('加入世界书（0）')).toBeUndefined();
    await clickElement(findButton('批量管理'));
    expect(choices()).toHaveLength(2);
    expect(findButton('加入世界书（0）')).toBeUndefined();
    await clickElement(choices()[0]);
    expect(findButton('加入世界书（1）')).toBeTruthy();
    expect(document.querySelector('[aria-label="全选当前记录"]')).toHaveAttribute('data-state', 'indeterminate');
    await clickElement(document.querySelector<HTMLButtonElement>('[aria-label="全选当前记录"]'));
    expect(choices().every((choice) => choice.dataset.state === 'checked')).toBe(true);
    expect(findButton('加入世界书（2）')).toBeTruthy();
    await clickElement(findButton('完成'));
    expect(choices()).toHaveLength(0);
    expect(findButton('加入世界书（2）')).toBeUndefined();
    await clickElement(findButton('批量管理'));
    expect(choices().every((choice) => choice.dataset.state === 'unchecked')).toBe(true);
  });

  it('leaves batch mode when switching kind or replacing the selected story', async () => {
    const { stories, render } = await setupBatch();
    await render();
    await clickElement(findButton('批量管理'));
    await clickElement(choices()[0]);
    await render(stories, 'diary');
    expect(choices()).toHaveLength(0);
    await clickElement(findButton('批量管理'));
    expect(choices().every((choice) => choice.dataset.state === 'unchecked')).toBe(true);
    await clickElement(choices()[0]);
    await render([stories[1]], 'diary');
    expect(choices()).toHaveLength(0);
    await clickElement(findButton('批量管理'));
    expect(choices().every((choice) => choice.dataset.state === 'unchecked')).toBe(true);
  });

  it('does not offer inert selection for records without a character', async () => {
    const { stories, render } = await setupBatch();
    await render(stories.map((story) => ({ ...story, characterId: undefined })));
    expect(choices()).toHaveLength(0);
    expect(findButton('批量管理')).toBeUndefined();
    expect(findButton('手动录入')).toBeTruthy();
  });
});
