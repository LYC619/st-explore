import { act, createRef, forwardRef, useImperativeHandle, useLayoutEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ArchiveCharacter } from '@/types/archive';
import type { StoryIndexEntry } from '@/lib/archive-index';
import type { SummaryItem } from '@/types/summary';
import { setCurrentVaultId } from '@/lib/vault/vault-scope';
import { setActiveVault } from '@/lib/vault/active';
import { groupReviewRecords, reviewStories } from '@/components/library/review/review-model';
import { getReviewSession } from '@/components/library/review/review-session';

const api = vi.hoisted(() => ({
  summaries: vi.fn(),
  updateCharacter: vi.fn(),
  updateStory: vi.fn(),
  flush: vi.fn(),
  reader: vi.fn(),
  ready: vi.fn(),
}));
vi.mock('@/lib/summary-db', () => ({ getAllSummaries: api.summaries }));
vi.mock('@/lib/archive-db', () => ({ updateCharacter: api.updateCharacter, updateArchiveStory: api.updateStory }));
vi.mock('@/components/character/InlineStoryReader', () => ({
  InlineStoryReader: forwardRef(function Reader({ storyId, onReadyChange }: { storyId: string; onReadyChange?: (ready: boolean) => void }, ref) {
    useLayoutEffect(() => {
      onReadyChange?.(false);
      api.ready(onReadyChange);
      return () => onReadyChange?.(false);
    }, [onReadyChange]);
    api.reader(storyId);
    useImperativeHandle(ref, () => ({ flushPendingSave: api.flush }));
    return <p>正文 {storyId}</p>;
  }),
}));

import { LibraryReviewView, type LibraryReviewHandle } from '@/components/library/review/LibraryReviewView';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
Element.prototype.scrollIntoView = () => {};

describe('review aggregation & session model', () => {
  const mkStory = (id: string, extra = {}): StoryIndexEntry => ({
    id, characterId: 'a', title: id, createdAt: 1, updatedAt: 1, markers: [], floorCount: 0, meta: { modelsUsed: [], playTimeMs: null }, ...extra,
  });
  const mkRecord = (id: string, extra = {}): SummaryItem => ({
    id, bookId: 's1', bookTitle: 's1', title: id, kind: 'volume', floorStart: 0, floorEnd: 10, createdAt: 1, updatedAt: 1, content: id, ...extra,
  });

  it('uses story IDs and never attaches an orphan by its title', () => {
    const groups = groupReviewRecords([mkStory('s1')], [mkRecord('owned'), mkRecord('orphan', { bookId: null }), mkRecord('other', { bookId: 's2', bookTitle: 's1' })], 'volume');
    expect(groups.flatMap((g) => g.branches.flatMap((b) => b.records.map((r) => r.id)))).toEqual(['owned']);
  });

  it('shows main, known branches and explicitly deleted branches in that order', () => {
    const groups = groupReviewRecords(
      [mkStory('s1', { branchIndex: [{ id: 'live', name: '另一种结局' }] })],
      [mkRecord('deleted', { branchId: 'gone' }), mkRecord('live', { branchId: 'live' }), mkRecord('main')],
      'volume',
    );
    expect(groups[0].branches.map((b) => [b.name, b.deleted])).toEqual([['主线', false], ['另一种结局', false], ['已删除分支 · gone', true]]);
  });

  it('orders summaries by volume/floors/creation/ID and diary by creation time; keeps viewed-first story order', () => {
    const volGroups = groupReviewRecords(
      [mkStory('s1')],
      [mkRecord('manual'), mkRecord('v2', { volumeNumber: 2 }), mkRecord('later', { volumeNumber: 1, floorStart: 3 }), mkRecord('newer', { volumeNumber: 1, createdAt: 4 }), mkRecord('older', { volumeNumber: 1 })],
      'volume',
    );
    expect(volGroups[0].branches[0].records.map((r) => r.id)).toEqual(['older', 'newer', 'later', 'v2', 'manual']);

    const diaryGroups = groupReviewRecords(
      [mkStory('s1')],
      [mkRecord('new', { kind: 'diary', createdAt: 5, volumeNumber: 1 }), mkRecord('old', { kind: 'diary', createdAt: 1, volumeNumber: 10, updatedAt: 9 }), mkRecord('summary')],
      'diary',
    );
    expect(diaryGroups[0].branches[0].records.map((r) => r.id)).toEqual(['old', 'new']);

    expect(reviewStories([mkStory('new', { createdAt: 3 }), mkStory('foreign', { characterId: 'b' }), mkStory('old'), mkStory('viewed', { lastViewedAt: 5 })], 'a').map((s) => s.id))
      .toEqual(['viewed', 'old', 'new']);
  });

  it('remembers tab, selection and separate positions only within its vault session', () => {
    const a = getReviewSession('vault-a-model');
    expect(a.tab).toBe('overview');
    a.tab = 'volume';
    a.selectedId = 'a';
    a.characters.set('a', { storyId: 's1', scroll: { volume: 312, diary: 91 } });
    expect(getReviewSession('vault-a-model').characters.get('a')).toEqual({ storyId: 's1', scroll: { volume: 312, diary: 91 } });
    expect(getReviewSession('vault-b-model').tab).toBe('overview');
    expect(getReviewSession('vault-b-model').characters.size).toBe(0);
  });
});

describe('LibraryReviewView interaction', () => {
  let root: Root;
  let host: HTMLDivElement;
  let counter = 0;
  const characters = ['a', 'b', 'c'].map((id) => ({
    id, name: `角色${id}`, tags: [], card: { name: id }, status: '未开始', createdAt: 1, updatedAt: 1,
  } as ArchiveCharacter));
  const stories = ['a', 'b'].map((id) => ({
    id: `s-${id}`, characterId: id, title: `故事${id}`, markers: [], floorCount: 3, createdAt: 1, updatedAt: 1, meta: { modelsUsed: [], playTimeMs: null },
  } as StoryIndexEntry));
  const summaries = ['a', 'b'].map((id) => ({
    id, bookId: `s-${id}`, bookTitle: id, title: `总结${id}`, kind: 'volume', content: `${id} 的总结全文`, floorStart: 0, floorEnd: 2, createdAt: 1, updatedAt: 1,
  } as SummaryItem));
  const changed = vi.fn();
  const reviewRef = createRef<LibraryReviewHandle>();

  async function render(cards = characters, key = 'default') {
    await act(async () => root.render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <LibraryReviewView ref={reviewRef} key={key} characters={cards} storyIndex={stories} onCharacterChange={changed} onStoriesChange={async () => {}} />
      </MemoryRouter>,
    ));
  }
  async function click(text: string) {
    const button = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === text || b.getAttribute('aria-label') === text);
    expect(button, text).toBeTruthy();
    await act(async () => button!.click());
  }
  async function input(label: string, value: string) {
    const el = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[aria-label="${label}"]`)!;
    expect(el).toBeTruthy();
    await act(async () => {
      Object.getOwnPropertyDescriptor(el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value')!.set!.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  beforeEach(() => {
    Element.prototype.scrollIntoView = () => {};
    setCurrentVaultId(`review-test-${++counter}`);
    vi.clearAllMocks();
    api.summaries.mockResolvedValue(summaries);
    api.flush.mockResolvedValue(undefined);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    setCurrentVaultId(null);
  });

  it('opens overview then keeps summary tab and restores each character scroll without rereading all records', async () => {
    await render();
    expect(document.querySelector('[role=tab][aria-selected=true]')).toHaveTextContent('总览');
    await click('总结');
    expect(host).toHaveTextContent('a 的总结全文');
    const pane = document.querySelector<HTMLElement>('[data-review-scroll]')!;
    await act(async () => { pane.scrollTop = 217; pane.dispatchEvent(new Event('scroll')); });
    await click('选择角色b');
    expect(host).toHaveTextContent('b 的总结全文');
    expect(pane.scrollTop).toBe(0);
    await click('选择角色a');
    expect(pane.scrollTop).toBe(217);
    await click('选择角色c');
    expect(document.querySelector('[role=tab][aria-selected=true]')).toHaveTextContent('总结');
    expect(host).toHaveTextContent('还没有总结');
    expect(api.summaries).toHaveBeenCalledTimes(1);
    expect(api.reader).not.toHaveBeenCalled();
  });

  it('restores story pixels only when the mounted reader is ready and ignores loading scroll events', async () => {
    const session = getReviewSession();
    session.selectedId = 'a';
    session.tab = 'stories';
    session.characters.set('a', { storyId: 's-a', scroll: {}, storyScroll: 450 });
    await render();
    const pane = document.querySelector<HTMLElement>('[data-review-scroll]')!;
    await act(async () => { pane.scrollTop = 0; pane.dispatchEvent(new Event('scroll')); });
    expect(session.characters.get('a')?.storyScroll).toBe(450);
    const ready = api.ready.mock.calls.at(-1)?.[0] as ((value: boolean) => void) | undefined;
    expect(ready).toBeTypeOf('function');
    await act(async () => ready!(true));
    expect(pane.scrollTop).toBe(450);
    await click('选择角色b');
    await click('选择角色a');
    await act(async () => { pane.scrollTop = 0; pane.dispatchEvent(new Event('scroll')); });
    expect(session.characters.get('a')?.storyScroll).toBe(450);
    await act(async () => api.ready.mock.calls.at(-1)![0](true));
    expect(pane.scrollTop).toBe(450);
  });

  it('distinguishes read failure from empty and retries, and filters only-with-stories', async () => {
    api.summaries.mockRejectedValueOnce(new Error('磁盘不可读'));
    await render();
    await click('总结');
    expect(host).toHaveTextContent('读取总结和日记失败');
    expect(host).not.toHaveTextContent('还没有总结');
    await click('重试读取');
    expect(host).toHaveTextContent('a 的总结全文');

    const checkbox = document.querySelector<HTMLInputElement>('[aria-label="仅有故事"]')!;
    await act(async () => checkbox.click());
    expect(document.querySelector('[aria-label="选择角色c"]')).toBeNull();
    expect(document.querySelector('[role=tab][aria-selected=true]')).toHaveTextContent('总结');
  });

  it('waits for reader save and keeps current content on failure, and lets toolbar await saves', async () => {
    await render();
    await click('故事');
    await click('阅读 故事a');
    expect(host).toHaveTextContent('正文 s-a');
    await act(async () => api.ready.mock.calls.at(-1)![0](true));
    const pane = document.querySelector<HTMLElement>('[data-review-scroll]')!;
    pane.scrollTop = 351;

    api.flush.mockRejectedValueOnce(new Error('不能保存'));
    await expect(reviewRef.current!.flushPendingSave()).rejects.toThrow('不能保存');
    expect(getReviewSession().characters.get('a')?.storyScroll).toBeUndefined();
    await reviewRef.current!.flushPendingSave();
    expect(getReviewSession().characters.get('a')?.storyScroll).toBe(351);

    api.flush.mockRejectedValueOnce(new Error('只读目录'));
    await click('选择角色b');
    expect(host).toHaveTextContent('正文 s-a');
    expect(host).toHaveTextContent('故事尚未保存');
    await click('选择角色b');
    expect(host).not.toHaveTextContent('正文 s-a');
    await click('选择角色a');
    expect(host).toHaveTextContent('正文 s-a');
  });

  it('keeps failed note inputs, retries with captured entity, and guards in-flight selection switches', async () => {
    api.updateCharacter.mockRejectedValueOnce(new Error('写入失败')).mockImplementation(async (id, update) => ({
      ...characters.find((c) => c.id === id),
      ...await update(characters.find((c) => c.id === id)),
    }));
    await render();
    await click('备注');
    await click('新建备注');
    await input('备注正文', '新的心得');
    await click('保存');
    expect(document.querySelector('textarea')).toHaveValue('新的心得');
    expect(document.body).toHaveTextContent('写入失败');
    await click('保存');
    expect(api.updateCharacter.mock.calls.map((c) => c[0])).toEqual(['a', 'a']);
    expect(changed).toHaveBeenCalledWith(expect.objectContaining({ id: 'a', notes: [expect.objectContaining({ body: '新的心得' })] }));
    expect(changed.mock.calls[0][0].updatedAt).toBeGreaterThan(1);
  });

  it('does not submit an edit twice or change its entity when selection moves during a save', async () => {
    let finish!: (value: ArchiveCharacter) => void;
    api.updateCharacter.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    await render();
    await click('备注');
    await click('新建备注');
    await input('备注正文', 'A 的心得');
    await click('保存');
    await click('保存中…');
    expect(api.updateCharacter).toHaveBeenCalledTimes(1);
    await click('选择角色b');
    await act(async () => finish({ ...characters[0], notes: [{ id: 'n', body: 'A 的心得', at: 2 }] }));
    expect(api.updateCharacter.mock.calls[0][0]).toBe('a');
    expect(changed.mock.calls[0][0].id).toBe('a');
    expect(document.querySelector('h2')).toHaveTextContent('角色b');
  });

  it('saves rating and labels through shared domain and keeps failed story status selection for retry', async () => {
    api.updateCharacter.mockImplementation(async (_id, update) => ({ ...characters[0], ...await update(characters[0]) }));
    await render();
    await click('编辑评分和标签');
    await input('评分', '8');
    await input('标签', '人物/少女');
    await click('保存评分和标签');
    expect(changed).toHaveBeenCalledWith(expect.objectContaining({ rating: 8, tags: expect.arrayContaining(['人物/少女', '评价/精品']) }));
    expect(changed.mock.calls[0][0].updatedAt).toBeGreaterThan(1);

    api.updateStory.mockRejectedValueOnce(new Error('状态写入失败')).mockResolvedValue({ id: 's-a', status: '已完结' });
    await click('故事');
    const select = document.querySelector<HTMLSelectElement>('select')!;
    await act(async () => { select.value = '已完结'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    await click('保存状态');
    expect(host).toHaveTextContent('状态写入失败');
    expect(select.value).toBe('已完结');
    await click('保存状态');
    expect(api.updateStory.mock.calls.map((call) => call[0])).toEqual(['s-a', 's-a']);
    expect(await api.updateStory.mock.calls[1][1]({})).toMatchObject({ status: '已完结' });
    expect((await api.updateStory.mock.calls[1][1]({})).updatedAt).toBeGreaterThan(1);
  });

  it('uses shared note/heading navigation and remembers each character independently', async () => {
    const cards = characters.map((character) => ({
      ...character,
      notes: [
        { id: 'older', at: 1, body: `# ${character.id} 较早备注\n\n## 跳转位置\n\n这里是原文` },
        { id: 'newer', at: 2, body: `# ${character.id} 最新备注` },
      ],
    }));
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    await render(cards);
    await click('备注');
    expect(host.querySelector('aside[aria-label="备注导航"]')).not.toBeNull();
    const note = [...host.querySelectorAll<HTMLButtonElement>('nav[aria-label="切换备注"] button')].find((b) => b.textContent?.includes('a 较早备注'));
    expect(note).toBeTruthy();
    await act(async () => note!.click());
    await click('跳转位置');
    expect(document.activeElement).toHaveTextContent('跳转位置');
    expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ block: 'start' }));
    await click('选择角色b');
    expect(host.querySelector('[data-notes-browser] h1')).toHaveTextContent('b 最新备注');
    expect(host.querySelector('[aria-current="location"]')).toBeNull();
    await click('选择角色a');
    expect(host.querySelector('[data-notes-browser] h1')).toHaveTextContent('a 较早备注');
    await render(cards, 'reopen-review');
    expect(host.querySelector('[data-notes-browser] h1')).toHaveTextContent('a 较早备注');
    await click('编辑备注');
    expect(document.querySelector('textarea[aria-label="备注正文"]')).toHaveValue(cards[0].notes[0].body);
    await click('预览');
    expect(document.querySelector('[role="dialog"] .chat-markdown h2')).toHaveTextContent('跳转位置');
  });

  it('handles empty filtered directory, late character responses, vault remounts, and long-document scroll retention', async () => {
    await render();
    await render([]);
    expect(document.querySelector('h2')).toBeNull();
    expect(host).toHaveTextContent('没有符合条件的角色');

    let finishChar!: (value: SummaryItem[]) => void;
    api.summaries.mockImplementationOnce(() => new Promise((resolve) => { finishChar = resolve; }));
    await render(characters, 'late-char');
    await click('总结');
    expect(host).toHaveTextContent('加载中…');
    expect(host).not.toHaveTextContent('还没有总结');
    await click('选择角色b');
    await act(async () => finishChar(summaries));
    expect(host).toHaveTextContent('b 的总结全文');
    expect(host).not.toHaveTextContent('a 的总结全文');

    let finishVault!: (value: SummaryItem[]) => void;
    api.summaries.mockImplementationOnce(() => new Promise((resolve) => { finishVault = resolve; }));
    setCurrentVaultId('review-old-vault');
    await render(characters, 'old-vault');
    await click('总结');
    setCurrentVaultId('review-next-vault');
    setActiveVault(null);
    api.summaries.mockResolvedValue([]);
    await render(characters, 'next-vault');
    await click('总结');
    await act(async () => finishVault(summaries));
    expect(host).toHaveTextContent('还没有总结');
    expect(host).not.toHaveTextContent('a 的总结全文');

    setCurrentVaultId('review-scroll-vault');
    const session = getReviewSession();
    session.selectedId = 'a';
    session.tab = 'volume';
    session.characters.set('a', { scroll: { volume: 845 } });
    let finishScroll!: (value: SummaryItem[]) => void;
    api.summaries.mockImplementationOnce(() => new Promise((resolve) => { finishScroll = resolve; }));
    await render(characters, 'scroll-vault');
    const pane = document.querySelector<HTMLElement>('[data-review-scroll]')!;
    await act(async () => { pane.scrollTop = 0; pane.dispatchEvent(new Event('scroll')); });
    await act(async () => finishScroll(summaries));
    expect(pane.scrollTop).toBe(845);
  });
});
