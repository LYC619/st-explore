import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SummaryWorkspace } from '@/components/organize/SummaryWorkspace';
import { StoryRecordsView } from '@/components/character/StoryRecordsView';
import { CaptureRecordDialog } from '@/components/summary/CaptureRecordDialog';
import { SummaryGallery } from '@/components/summary/SummaryGallery';
import { SavedSummaryList } from '@/components/summary/SavedSummaryList';
import { createMemFs } from '@/lib/vault/fs';
import { createVault } from '@/lib/vault/vault-backend';
import { setActiveVault } from '@/lib/vault/active';
import { buildStoryFromSession } from '@/lib/archive-db';
import { summaryToObsidian } from '@/lib/obsidian-export';
import type { ArchiveStory } from '@/types/archive';
import type { SummaryItem, SummaryKind } from '@/types/summary';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  document.body.innerHTML = '';
  setActiveVault(null);
  vi.restoreAllMocks();
});

const button = (text: string) => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)!;
const activateTab = async (label: string) => {
  const tab = [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes(label));
  expect(tab, label).toBeDefined();
  await act(async () => {
    tab!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    tab!.click();
  });
};

async function fill(label: string, value: string) {
  const el = document.querySelector<HTMLInputElement | HTMLSelectElement>(`[aria-label="${label}"]`)!;
  expect(el, label).not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
}

async function setup() {
  const fs = createMemFs();
  const vault = createVault(fs);
  setActiveVault(vault);
  const story = buildStoryFromSession({
    id: 's',
    title: '故事',
    createdAt: 1,
    character: { name: 'c' },
    user: { name: 'u' },
    messages: Array.from({ length: 10 }, (_, i) => ({ id: `m${i}`, role: 'assistant', content: `正文${i}` })),
  });
  await vault.repo('archiveStories').put(story);
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  Element.prototype.scrollIntoView = vi.fn();
  return { fs, vault, story, host };
}

function ControlledWorkspace({
  story,
  initialKind = 'volume',
  onKindChange = () => {},
}: {
  story: ArchiveStory;
  initialKind?: SummaryKind | 'mini';
  onKindChange?: (kind: SummaryKind | 'mini') => void;
}) {
  const [kind, setKind] = useState<SummaryKind | 'mini'>(initialKind);
  return (
    <SummaryWorkspace
      story={story}
      currentBranchId={null}
      kind={kind}
      onKindChange={(next) => {
        setKind(next);
        onKindChange(next);
      }}
    />
  );
}

describe('SummaryWorkspace real persistence & record ordering', () => {
  it.each(['volume', 'diary'] as const)('real %s workspace edits volume, guards metadata-only changes, and persists other category', async (kind) => {
    const { fs, vault, story } = await setup();
    await act(async () => root!.render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <SummaryWorkspace story={story} currentBranchId={null} kind={kind} onKindChange={() => {}} />
      </MemoryRouter>,
    ));
    const add = document.querySelector<HTMLButtonElement>('[aria-label="手动添加总结"]')!;
    expect(add.textContent).toContain('手动添加');
    await act(async () => add.click());
    await fill('记录卷号', '2');
    const textarea = document.querySelector<HTMLTextAreaElement>('textarea[placeholder="生成的总结将显示在这里，可自由编辑。"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, '手动正文');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => button('保存').click());
    let saved = (await vault.repo<SummaryItem>('summaries').list())[0];
    expect(saved.volumeNumber).toBe(2);

    await fill('记录卷号', '3');
    await act(async () => button('返回已生成总结').click());
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    await act(async () => button('继续编辑').click());

    await fill('记录卷数类型', 'other');
    await act(async () => button('返回已生成总结').click());
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    await act(async () => button('继续编辑').click());
    await act(async () => button('保存').click());

    saved = (await vault.repo<SummaryItem>('summaries').list())[0];
    expect(saved).toMatchObject({ volumeCategory: 'other', content: '手动正文' });
    expect(saved.volumeNumber).toBeUndefined();
    const reopened = await createVault(fs).repo<SummaryItem>('summaries').get(saved.id);
    expect(reopened).toMatchObject({ volumeCategory: 'other', content: '手动正文' });
    expect(summaryToObsidian(reopened!)).toContain('volumeCategory: other');

    await act(async () => button('返回已生成总结').click());
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    await act(async () => document.querySelector<HTMLButtonElement>('[title="查看或编辑"]')!.click());
    expect(document.querySelector<HTMLSelectElement>('[aria-label="记录卷数类型"]')!.value).toBe('other');
  });

  it.each(['volume', 'diary'] as const)('saved, gallery and character %s lists share stable volume order with other last', async (kind) => {
    const { vault, story, host } = await setup();
    for (const [id, volumeNumber, floorStart, volumeCategory] of [
      ['other', undefined, 0, 'other'],
      ['two', 2, 0, undefined],
      ['old', undefined, 8, undefined],
      ['one', 1, 0, undefined],
    ] as const) {
      await vault.repo<SummaryItem>('summaries').put({
        id, title: id, bookId: story.id, bookTitle: story.title, kind,
        content: '正文', volumeNumber, volumeCategory, floorStart, floorEnd: 9, createdAt: 1, updatedAt: id === 'two' ? 999 : 1,
      });
    }
    for (const component of [
      <SavedSummaryList currentBookId={story.id} refreshKey={0} kind={kind} onAdd={() => {}} onView={() => {}} onRegenerate={() => {}} />,
      <SummaryGallery currentBookId={story.id} refreshKey={0} kind={kind} />,
    ]) {
      await act(async () => root!.render(component));
      const titles = [...host.querySelectorAll('span[title]')].map((element) => element.getAttribute('title'));
      expect(titles).toEqual(['one', 'two', 'old', 'other']);
    }

    await act(async () => root!.render(<StoryRecordsView stories={[story]} kind={kind} onGoGenerate={() => {}} />));
    expect(host.textContent!.indexOf('one')).toBeLessThan(host.textContent!.indexOf('two'));
  });

  it('character capture permits a partial range and defaults a pasted record to all floors', async () => {
    const { vault, story } = await setup();
    await act(async () => root!.render(
      <CaptureRecordDialog storyId={story.id} branchId={null} initialContent="记录正文" onClose={() => {}} onSaved={() => {}} />,
    ));
    await fill('覆盖起始楼', '2');
    await fill('覆盖结束楼', '4');
    await act(async () => button('保存并继续添加').click());
    expect((await vault.repo<SummaryItem>('summaries').list())[0]).toMatchObject({ floorStart: 2, floorEnd: 4, rangeDetached: false });
  });
});

describe('SummaryWorkspace real primary/secondary tab navigation & empty states', () => {
  it('clamps shell overflow, switches between 生成工作台 and 展示页 empty state, and switches secondary kinds independently', async () => {
    const { story, host } = await setup();
    const onKindChange = vi.fn();
    await act(async () => root!.render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <ControlledWorkspace story={story} onKindChange={onKindChange} />
      </MemoryRouter>,
    ));

    const shell = host.querySelector<HTMLElement>('[data-summary-workspace]');
    expect(shell).not.toBeNull();
    expect(shell!.classList.contains('h-full')).toBe(true);
    expect(shell!.classList.contains('min-h-0')).toBe(true);
    expect(shell!.classList.contains('overflow-hidden')).toBe(true);
    expect(host.querySelector('[aria-label="手动添加总结"]')).not.toBeNull();

    await activateTab('展示页');
    expect(host.querySelector('[aria-label="手动添加总结"]')).toBeNull();
    expect(host.textContent).toMatch(/还没有|暂无/);

    await activateTab('角色日记');
    expect(onKindChange).toHaveBeenCalledWith('diary');
    expect(host.querySelector('[aria-label="手动添加总结"]')).toBeNull();

    await activateTab('生成工作台');
    expect(host.querySelector('[aria-label="手动添加总结"]')).not.toBeNull();

    await activateTab('小总结');
    expect(onKindChange).toHaveBeenCalledWith('mini');
    expect(host.textContent).toContain('提取正则');
  });

  it('guards unsaved manual draft when switching summary kind on real workbench', async () => {
    const { story } = await setup();
    const onKindChange = vi.fn();
    await act(async () => root!.render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <ControlledWorkspace story={story} onKindChange={onKindChange} />
      </MemoryRouter>,
    ));

    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="手动添加总结"]')!.click());
    const textarea = document.querySelector<HTMLTextAreaElement>('textarea[placeholder="生成的总结将显示在这里，可自由编辑。"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, '未保存草稿');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });

    await activateTab('角色日记');
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(onKindChange).not.toHaveBeenCalled();

    const discard = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('放弃草稿并切换'))!;
    await act(async () => discard.click());
    expect(onKindChange).toHaveBeenCalledWith('diary');
  });
});
