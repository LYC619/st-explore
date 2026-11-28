import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MoveRecordDialog } from '@/components/organize/MoveRecordDialog';
import { RecordWorkbench } from '@/components/organize/RecordWorkbench';
import { createMemFs } from '@/lib/vault/fs';
import { createVault } from '@/lib/vault/vault-backend';
import { setActiveVault } from '@/lib/vault/active';
import {
  buildCharacterFromCard,
  buildStoryFromSession,
  getCharacter,
  updateCharacter,
  withArchiveStoryLock,
} from '@/lib/archive-db';
import * as archiveDb from '@/lib/archive-db';
import * as worldbookDb from '@/lib/worldbook-db';
import { getCurrentRepo } from '@/lib/repo';
import { captureCharacterNote, captureRecord } from '@/lib/record-capture';
import { saveRecordsToWorldbook } from '@/lib/record-to-worldbook';
import { DEFAULT_ENTRY, type WorldBookItem } from '@/types/worldbook';
import type { ArchiveCharacter, ArchiveStory } from '@/types/archive';
import type { SummaryItem } from '@/types/summary';
import type { ChatSession } from '@/types/chat';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  document.body.innerHTML = '';
  setActiveVault(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('record capture & character note concurrency', () => {
  it('captures a stable saved source once, separates coverage from its floor, and preserves diary perspective', async () => {
    const vault = createVault(createMemFs());
    setActiveVault(vault);
    const story = buildStoryFromSession({
      id: 's', title: '原故事', character: { name: '多人卡' }, user: { name: 'u' }, createdAt: 1,
      messages: Array.from({ length: 12 }, (_, i) => ({ id: `m${i}`, role: 'assistant', content: `正文${i}` })),
    });
    await vault.repo('archiveStories').put(story);
    const input = {
      recordId: 'capture-one', storyId: story.id, branchId: null, messageId: 'm11', kind: 'diary' as const,
      content: '修剪后的日记', title: '日记', diaryOwner: '乔伊', range: { start: 0, end: 9 },
    };
    const result = await captureRecord(input);
    await captureRecord(input);
    expect(result).toMatchObject({ floorStart: 0, floorEnd: 9, diaryOwner: '乔伊', source: { messageId: 'm11', floor: 11 }, bookId: story.id });
    expect(await vault.repo<SummaryItem>('summaries').list()).toHaveLength(1);
    await expect(captureRecord({ ...input, recordId: 'bad', messageId: 'missing' })).rejects.toThrow(/来源/);
    await expect(captureRecord({ ...input, recordId: 'bad', branchId: 'missing' })).rejects.toThrow(/分支/);
    expect((await captureRecord({ ...input, recordId: 'capture-two', range: undefined })).rangeDetached).toBe(true);
    const pasted = await captureRecord({ ...input, recordId: 'capture-three', messageId: undefined, range: undefined });
    expect(pasted).toMatchObject({ rangeDetached: false, floorStart: 0, floorEnd: 11 });
  });

  it('captures into character notes idempotently without replacing existing notes or waiting on story lock', async () => {
    const vault = createVault(createMemFs());
    setActiveVault(vault);
    const character = { ...buildCharacterFromCard({ name: '备注角色' }), notes: [{ id: 'old', body: '已有备注', at: 1 }] };
    await vault.repo('characters').put(character);
    const story = buildStoryFromSession({
      id: 's', title: '备注来源', character: { name: '角色' }, user: { name: 'u' }, createdAt: 1,
      messages: [{ id: 'm', role: 'assistant', content: '原文' }],
    }, character.id);
    await vault.repo('archiveStories').put(story);
    const before = JSON.stringify(await vault.repo('archiveStories').get(story.id));
    const input = { recordId: 'note', storyId: story.id, branchId: null, messageId: 'm', content: '选中的摘录', title: '新备注', expectedSource: '原文' };
    await captureCharacterNote(input);
    await captureCharacterNote(input);
    const saved = await getCharacter(character.id);
    expect(saved!.notes).toHaveLength(2);
    expect(saved!.notes!.find((n) => n.id === 'old')!.body).toBe('已有备注');
    expect(saved!.notes!.find((n) => n.id === 'note')!.body).toContain('选中的摘录');
    expect(JSON.stringify(await vault.repo('archiveStories').get(story.id))).toBe(before);
    await expect(captureCharacterNote({ ...input, recordId: 'wrong', expectedSource: '旧原文' })).rejects.toThrow(/修改/);

    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const held = withArchiveStoryLock(story.id, async () => { enter(); await gate; });
    await entered;
    let timer: ReturnType<typeof setTimeout>;
    const parallel = captureCharacterNote({ recordId: 'parallel', storyId: story.id, branchId: null, messageId: 'm', content: '摘录' });
    try {
      await Promise.race([parallel, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('备注不应等待故事队列')), 500); })]);
    } finally {
      clearTimeout(timer!);
      release();
      await held;
      await parallel;
    }

    await vault.repo<ArchiveStory>('archiveStories').put({ ...story, characterId: undefined });
    await expect(captureCharacterNote({ ...input, recordId: 'unbound' })).rejects.toThrow(/绑定角色/);
  });
});

describe('saveRecordsToWorldbook', () => {
  it.each(['existing', 'new'] as const)('does not restore a character reference removed while a %s batch save is in flight', async (mode) => {
    const vault = createVault(createMemFs());
    setActiveVault(vault);
    const card = buildCharacterFromCard({ name: '并发引用' });
    card.assets = [{ kind: 'worldbook', assetId: 'base', relations: ['primary'] }];
    await vault.repo('characters').put(card);
    const story = buildStoryFromSession({ id: 's', title: '故事', character: { name: 'c' }, user: { name: 'u' }, messages: [], createdAt: 1 }, card.id);
    await vault.repo('archiveStories').put(story);
    const record: SummaryItem = { id: 'r', kind: 'volume', title: '总结', content: '正文', bookId: story.id, bookTitle: story.title, floorStart: 0, floorEnd: 0, createdAt: 1, updatedAt: 1 };
    await vault.repo('summaries').put(record);
    await vault.repo<WorldBookItem>('worldbooks').put({ id: 'base', title: '书', createdAt: 1, updatedAt: 1, worldbook: { entries: {} } });
    const save = worldbookDb.saveWorldBook;
    vi.spyOn(worldbookDb, 'saveWorldBook').mockImplementationOnce(async (item, expected) => {
      await updateCharacter(card.id, () => ({ assets: [] }));
      await save(item, expected);
    });
    await expect(saveRecordsToWorldbook({
      characterId: card.id, targetId: mode === 'existing' ? 'base' : undefined, newBookId: 'new', newTitle: '新书',
      records: [record], operationId: 'race', duplicateMode: 'skip',
    })).rejects.toThrow(/引用|关联/);
    expect((await vault.repo<ArchiveCharacter>('characters').get(card.id))!.assets).toEqual([]);
  });

  it('appends disabled records with safe UIDs to one derived book, deduplicates, and updates on request', async () => {
    const fs = createMemFs();
    const vault = createVault(fs);
    setActiveVault(vault);
    const card = buildCharacterFromCard({ name: '归档卡' });
    card.assets = [{ kind: 'worldbook', assetId: 'base', relations: ['embedded'] }];
    await vault.repo('characters').put(card);
    const story = buildStoryFromSession({ id: 's', title: '故事', character: { name: 'c' }, user: { name: 'u' }, messages: [], createdAt: 1 }, card.id);
    await vault.repo('archiveStories').put(story);
    const records: SummaryItem[] = [1, 2, 3, 4].map((i) => ({
      id: `r${i}`, kind: i < 3 ? 'volume' : 'diary', title: '同标题', bookId: story.id, bookTitle: story.title,
      content: `成果${i}`, diaryOwner: i > 2 ? `人物${i}` : undefined, volumeNumber: i < 3 ? i : undefined,
      floorStart: 0, floorEnd: 0, createdAt: 1, updatedAt: 1,
    }));
    for (const record of records) await vault.repo('summaries').put(record);
    const base: WorldBookItem = {
      id: 'base', title: '原书', createdAt: 1, updatedAt: 1,
      worldbook: { entries: Object.fromEntries([0, 2, 50].map((uid) => [String(uid), { ...DEFAULT_ENTRY, uid, content: '保留' }])) },
    };
    await vault.repo('worldbooks').put(base);

    const input = { characterId: card.id, targetId: base.id, records, operationId: 'op', duplicateMode: 'skip' as const };
    const first = await saveRecordsToWorldbook(input);
    const second = await saveRecordsToWorldbook(input);
    expect(second.targetId).toBe(first.targetId);
    expect((await vault.repo<WorldBookItem>('worldbooks').get('base'))!.worldbook).toEqual(base.worldbook);
    const book = (await vault.repo<WorldBookItem>('worldbooks').get(first.targetId))!;
    expect(Object.values(book.worldbook.entries)).toHaveLength(7);
    expect(Object.values(book.worldbook.entries).filter((e) => e.steRecordSource).every((e) => !e.enabled)).toBe(true);
    expect(new Set(Object.values(book.worldbook.entries).map((e) => e.uid)).size).toBe(7);

    records[0] = { ...records[0], content: '修改后的成果', updatedAt: 2 };
    await vault.repo('summaries').put(records[0]);
    await saveRecordsToWorldbook({ ...input, records, duplicateMode: 'update', operationId: 'op2' });
    setActiveVault(createVault(fs));
    const current = (await getCurrentRepo<WorldBookItem>('worldbooks').get(first.targetId))!;
    expect(Object.values(current.worldbook.entries)).toHaveLength(7);
    expect(Object.values(current.worldbook.entries).some((e) => e.content === '修改后的成果')).toBe(true);
    expect((await getCurrentRepo<ArchiveCharacter>('characters').get(card.id))!.assets?.[0].assetId).toBe(first.targetId);
  });
});

describe('MoveRecordDialog & RecordWorkbench discard workflow', () => {
  it('moves diary via lightweight index without loading full stories/characters, preserving provenance', async () => {
    const vault = createVault(createMemFs());
    setActiveVault(vault);
    const source = buildStoryFromSession({ id: 'a', character: { name: '角色' }, user: { name: '我' }, title: '原故事', messages: [], createdAt: 1 });
    const target = buildStoryFromSession({ id: 'b', character: { name: '角色' }, user: { name: '我' }, title: '另一故事', messages: [], createdAt: 1 });
    target.branches = [{ id: 'branch', name: '保留的分支', session: target.session, markers: [], createdAt: 1, updatedAt: 1 }];
    const fullStories = vi.spyOn(archiveDb, 'getAllArchiveStories');
    const fullCharacters = vi.spyOn(archiveDb, 'getAllCharacters');
    await vault.repo('archiveStories').put(source);
    await vault.repo('archiveStories').put(target);
    const record: SummaryItem = { id: 'sum', kind: 'diary', title: '日记', content: '保留文字', bookId: source.id, bookTitle: source.title, floorStart: 2, floorEnd: 3, createdAt: 1, updatedAt: 1 };
    await vault.repo('summaries').put(record);
    const moved = vi.fn();
    const close = vi.fn();
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(<MoveRecordDialog open record={record} onOpenChange={close} onMoved={moved} />));
    const select = document.querySelector<HTMLSelectElement>('select[aria-label="目标故事"]')!;
    await act(async () => { select.value = target.id; select.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(fullStories).not.toHaveBeenCalled();
    expect(fullCharacters).not.toHaveBeenCalled();
    const branch = document.querySelector<HTMLSelectElement>('select[aria-label="目标脉络"]')!;
    expect(branch.textContent).toContain('保留的分支');
    await act(async () => { branch.value = 'branch'; branch.dispatchEvent(new Event('change', { bubbles: true })); });
    await act(async () => [...document.querySelectorAll('button')].find((b) => b.textContent === '移动')!.click());
    expect(moved).toHaveBeenCalledWith(expect.objectContaining({ bookId: target.id, branchId: 'branch', content: '保留文字', rangeDetached: true }));
    expect(close).toHaveBeenCalledWith(false);
    expect(await vault.repo('summaries').get('sum')).toMatchObject({ bookId: target.id, provenance: { bookId: source.id } });
  });

  it('生成结果「不要了」确认后连同库内暂存记录一并删除，取消保留，无 onDiscarded 时隐藏按钮', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    Element.prototype.scrollIntoView = () => {};
    const vault = createVault(createMemFs());
    setActiveVault(vault);
    const session: ChatSession = {
      id: 's1', title: '测试故事', createdAt: 1, character: { name: '角色' }, user: { name: '用户' },
      messages: Array.from({ length: 4 }, (_, i) => ({ id: `m${i}`, role: i % 2 ? 'user' : 'assistant', content: `第 ${i} 楼` })),
    };
    const story = { id: 'story-1', title: '测试故事', session, markers: [], favorites: [], meta: { modelsUsed: [], playTimeMs: null }, createdAt: 1, updatedAt: 1 } as ArchiveStory;
    const autoSaved: SummaryItem = {
      id: 'sum-auto', bookId: 'story-1', bookTitle: '测试故事', kind: 'volume',
      title: '第一卷', volumeNumber: 1, floorStart: 0, floorEnd: 3, content: '卷一正文',
      createdAt: 1, updatedAt: 1, autoSaved: true,
    };
    await vault.repo('archiveStories').put(story);
    await vault.repo('summaries').put(autoSaved);

    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    const buttonBy = (scope: ParentNode, text: string) => [...scope.querySelectorAll('button')].find((b) => b.textContent?.includes(text));

    await act(async () => root!.render(<MemoryRouter><RecordWorkbench story={story} kind="volume" record={autoSaved} defaultBranchId={null} onSaved={vi.fn()} /></MemoryRouter>));
    expect(buttonBy(host, '不要了')).toBeUndefined();

    const onDiscarded = vi.fn();
    await act(async () => root!.render(
      <MemoryRouter><RecordWorkbench story={story} kind="volume" record={autoSaved} defaultBranchId={null} onSaved={vi.fn()} onDiscarded={onDiscarded} /></MemoryRouter>,
    ));
    await act(async () => { buttonBy(host, '不要了')!.click(); });
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(await vault.repo('summaries').get('sum-auto')).toBeDefined();

    await act(async () => { buttonBy(document, '取消')!.click(); });
    expect(await vault.repo('summaries').get('sum-auto')).toBeDefined();
    expect(onDiscarded).not.toHaveBeenCalled();
    expect(host.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('卷一正文');

    await act(async () => { buttonBy(host, '不要了')!.click(); });
    await act(async () => { buttonBy(document, '丢弃')!.click(); });
    expect(await vault.repo('summaries').get('sum-auto')).toBeUndefined();
    expect(onDiscarded).toHaveBeenCalledWith('sum-auto');
    expect(host.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('');
  });
});
