import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MarkdownLite } from '@/components/MarkdownLite';
import type { ArchiveCharacter, ArchiveStory } from '@/types/archive';
import type { StoryIndexEntry } from '@/lib/archive-index';
import type { SummaryItem } from '@/types/summary';

const api = vi.hoisted(() => ({ summaries: vi.fn(), toast: vi.fn() }));
vi.mock('@/lib/summary-db', () => ({ getAllSummaries: api.summaries, saveSummary: vi.fn() }));
vi.mock('@/lib/story-tree-db', () => ({ getAllStoryTrees: vi.fn(async () => []) }));
vi.mock('@/components/ai-tools', () => ({ loadAPIConfig: () => ({ apiKey: '' }) }));
vi.mock('@/hooks/use-toast', () => ({ useToast: () => ({ toast: api.toast }) }));
vi.mock('@/components/character/InlineStoryReader', () => ({ InlineStoryReader: () => null }));

import { NotesSection } from '@/components/character/NotesSection';
import { StoryRecordsView } from '@/components/character/StoryRecordsView';
import { ReviewCharacterContent } from '@/components/library/review/ReviewCharacterContent';
import { ReviewEdits } from '@/components/library/review/ReviewEdits';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('MarkdownLite（轻量 MD 渲染）', () => {
  const html = (text: string) => renderToStaticMarkup(<MarkdownLite text={text} />);

  it('渲染标题 h1~h4、粗斜体与代码、有序/无序列表、分隔线、引用块，并转义 HTML', () => {
    const headings = html('# 一\n## 二\n### 三\n#### 四');
    for (const tag of ['<h1', '<h2', '<h3', '<h4']) expect(headings).toContain(tag);

    const inline = html('**加粗** 与 *斜体* 与 `代码`');
    expect(inline).toContain('<strong');
    expect(inline).toContain('<em>斜体</em>');
    expect(inline).toContain('<code');
    expect(inline).not.toContain('**');

    const lists = html('- 甲\n- 乙\n\n1. 子\n2. 丑');
    expect(lists).toContain('<ul');
    expect(lists).toContain('<ol');
    expect((lists.match(/<li/g) ?? []).length).toBe(4);

    const hr = html('上\n***\n下\n---\n尾');
    expect((hr.match(/<hr/g) ?? []).length).toBe(2);
    expect(hr).not.toContain('<ul');

    const quote = html('> 引用的话\n正文一行');
    expect(quote).toContain('<blockquote');
    expect(quote).toContain('<p');

    const boldItem = html('*   **身份**: 见习骑士');
    expect(boldItem).toContain('<li');
    expect(boldItem).toContain('<strong');

    const xss = html('<script>alert(1)</script>');
    expect(xss).not.toContain('<script>');
    expect(xss).toContain('&lt;script&gt;');
  });
});

describe('review & character notes Markdown rendering', () => {
  let host: HTMLDivElement;
  let root: Root;
  const markdown = '## 相遇\n\n**重要线索**\n\n- 沿河寻找\n- 返回村庄';
  const character = { id: 'c', name: '旅人', card: { name: '旅人' }, tags: [], status: '未开始', notes: [{ id: 'n', body: markdown, at: 1 }], createdAt: 1, updatedAt: 1 } as ArchiveCharacter;
  const story = {
    id: 's', characterId: 'c', title: '森林',
    session: { id: 'session-s', title: '森林', character: { name: '旅人' }, user: { name: '玩家' }, messages: [], createdAt: 1 },
    markers: [], meta: { modelsUsed: [], playTimeMs: null }, createdAt: 1, updatedAt: 1,
  } as ArchiveStory;
  const summary = { id: 'r', bookId: 's', bookTitle: '森林', title: '第一卷', kind: 'volume', content: markdown, floorStart: 0, floorEnd: 1, createdAt: 1, updatedAt: 1 } as SummaryItem;

  const render = (node: React.ReactNode) => act(async () => root.render(node));
  function expectMarkdown(scope: ParentNode) {
    expect(scope.querySelector('h2')).toHaveTextContent('相遇');
    expect(scope.querySelector('strong')).toHaveTextContent('重要线索');
    expect(scope.querySelectorAll('li')).toHaveLength(2);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    api.summaries.mockResolvedValue([summary]);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it('renders detail/review notes as Markdown and keeps raw source in the editor', async () => {
    await render(<NotesSection notes={character.notes!} onChange={vi.fn()} />);
    expectMarkdown(host);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="编辑备注"]')!.click());
    expect(document.querySelector('textarea')).toHaveValue(markdown);
    await act(async () => root.unmount());
    document.body.innerHTML = '';
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);

    await render(<ReviewEdits character={character} notesVisible onCharacterChange={vi.fn()} />);
    expectMarkdown(host);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="编辑备注"]')!.click());
    expect(document.querySelector('textarea')).toHaveValue(markdown);
  });

  it.each(['volume', 'diary'] as const)('renders %s Markdown before and after expanding a detail record', async (kind) => {
    api.summaries.mockResolvedValue([{ ...summary, kind }]);
    await render(<StoryRecordsView stories={[story]} kind={kind} onGoGenerate={vi.fn()} />);
    expectMarkdown(host);
    await act(async () => host.querySelector<HTMLElement>('strong')!.click());
    expectMarkdown(host);
  });

  it('renders overview notes and summary excerpts as Markdown without discarding document tail', async () => {
    const tail = `\n\n${'沿途记录\n\n'.repeat(40)}**最后一段**`;
    await render(
      <ReviewCharacterContent
        character={{ ...character, notes: [{ ...character.notes![0], body: markdown + tail }] }}
        stories={[story as unknown as StoryIndexEntry]}
        summaries={[{ ...summary, content: markdown + tail }]}
        tab="overview"
        loading={false}
        error={null}
        onRetry={vi.fn()}
        onTabChange={vi.fn()}
        onStoryChange={vi.fn()}
        onCharacterChange={vi.fn()}
        onStoriesChange={vi.fn()}
        onOpenEditor={vi.fn()}
        readerRef={createRef()}
        onReaderReady={vi.fn()}
        restoreFloor
      />,
    );
    expect(host.querySelectorAll('h2')).toHaveLength(2);
    expect([...host.querySelectorAll('strong')].filter((node) => node.textContent === '最后一段')).toHaveLength(2);
  });
});
