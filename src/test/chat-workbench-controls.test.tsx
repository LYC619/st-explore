import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setManualHiddenRange } from '@/lib/chat-edit';
import { ChatWorkbench } from '@/components/chat/ChatWorkbench';
import { MessageNavBar, type FavoriteItem } from '@/components/chat/MessageNavBar';
import { ChatMarkdown } from '@/components/chat/ChatMarkdown';
import { getDefaultExportSettings } from '@/lib/session-storage';
import type { ChatSession } from '@/types/chat';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('manual hidden range & workbench batch unhide', () => {
  const session: ChatSession = {
    id: 'batch',
    title: '批量隐藏',
    character: { name: 'c' },
    user: { name: 'u' },
    createdAt: 1,
    messages: Array.from({ length: 6 }, (_, index) => ({
      id: `m${index}`,
      role: index === 4 ? 'system' : 'assistant',
      hidden: true,
      content: `正文${index}`,
      rawData: { mes: `正文${index}`, is_system: true, extra: index === 2 ? { bbs_hidden: true } : index === 3 ? { type: 'comment' } : {} },
    })),
  };

  it('changes only inclusive manual range, preserves plugin/system/OOC hiding, and handles 496-floor branches', () => {
    const next = setManualHiddenRange(session, 1, 4, false);
    expect(next.messages.map((message) => message.hidden)).toEqual([true, false, true, true, true, true]);
    expect(next.messages[1].rawData?.is_system).toBe(false);
    expect(session.messages.every((message) => message.hidden)).toBe(true);
    expect(() => setManualHiddenRange(session, -1, 99, false)).toThrow(/范围/);

    const main: ChatSession = { ...session, messages: Array.from({ length: 496 }, (_, index) => ({ id: `long-${index}`, role: 'assistant', content: `第${index}楼` })) };
    const branch = structuredClone(main);
    const hiddenRange = setManualHiddenRange(branch, 20, 475, true);
    expect(hiddenRange.messages[19].hidden).not.toBe(true);
    expect(hiddenRange.messages[20].hidden).toBe(true);
    expect(hiddenRange.messages[475].hidden).toBe(true);
    expect(hiddenRange.messages[476].hidden).not.toBe(true);
    expect(hiddenRange.messages.filter((message) => message.hidden)).toHaveLength(456);
    expect(main.messages.some((message) => message.hidden)).toBe(false);
    expect(branch.messages.some((message) => message.hidden)).toBe(false);
  });

  it('clears all manual hiding in one workbench update', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    const changed = vi.fn();
    function Fixture() {
      const [value, setValue] = useState(session);
      return (
        <ChatWorkbench
          session={value}
          markers={[]}
          favorites={[]}
          settings={getDefaultExportSettings()}
          onSessionChange={(next) => { changed(next); setValue(next); }}
          onFavoritesChange={() => {}}
          onSettingsChange={() => {}}
        />
      );
    }
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(<Fixture />));
    const menu = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('楼层处理'))!;
    await act(async () => menu.click());
    const button = [...document.querySelectorAll('button')].find((b) => b.textContent === '取消全部手动隐藏')!;
    expect(button).toBeTruthy();
    await act(async () => button.click());
    expect(changed).toHaveBeenCalledTimes(1);
    expect(changed.mock.calls[0][0].messages.map((message: { hidden: boolean }) => message.hidden)).toEqual([false, false, true, true, true, false]);
  });
});

describe('ChatWorkbench toolbar layout & MessageNavBar bookmarks', () => {
  it('keeps appearance, search, floor menu, centered title in order and retains extra actions on compact screens', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    const originalWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    try {
      await act(async () => root!.render(
        <ChatWorkbench
          session={{ id: 'toolbar', title: '非常长的故事名'.repeat(20), messages: [], character: { name: '角色' }, user: { name: '我' }, createdAt: 1 }}
          markers={[]}
          favorites={[]}
          settings={getDefaultExportSettings()}
          onFavoritesChange={() => {}}
          onSettingsChange={() => {}}
          toolbarExtras={<button>小说视图</button>}
        />,
      ));
      const toolbar = host.querySelector('[data-chat-toolbar]')!;
      const appearance = [...toolbar.querySelectorAll('button')].find((n) => n.textContent === '外观')!;
      const title = toolbar.querySelector('[data-chat-story-name]')!;
      const floor = [...toolbar.querySelectorAll('button')].find((n) => n.textContent === '楼层处理')!;
      const search = toolbar.querySelector('[aria-label="搜索消息正文"]')!;
      for (const [a, b] of [[appearance, search], [search, floor], [floor, title]]) {
        expect(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      }
      expect(toolbar.textContent).toContain('小说视图');
      expect(toolbar.textContent).toContain('导出');
      await act(async () => floor.click());
      expect(document.querySelector('label')?.textContent).toContain('显示已隐藏楼层');
      expect(document.querySelectorAll('input[type=checkbox]')).toHaveLength(2);
    } finally {
      Object.defineProperty(window, 'innerWidth', { value: originalWidth, configurable: true });
    }
  });

  it('removes any bookmark directly without navigating, including a missing message', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    const jump = vi.fn();
    const toggle = vi.fn();
    const items: FavoriteItem[] = [{ messageId: 'a', floor: 3, snippet: '第三楼' }, { messageId: 'gone', floor: null, snippet: '已删除的楼层' }];
    function Fixture() {
      const [favorites, setFavorites] = useState(items);
      return (
        <MessageNavBar
          floorCount={10}
          currentFloor={0}
          currentMessageId="current"
          favorites={favorites}
          onJumpToFloor={jump}
          onPrev={jump}
          onNext={jump}
          onJumpToMessageId={jump}
          onToggleFavorite={(id) => {
            toggle(id);
            setFavorites((current) => current.filter((item) => item.messageId !== id));
          }}
        />
      );
    }
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(<Fixture />));

    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!.click());
    const remove = document.querySelector<HTMLButtonElement>('[aria-label="删除第 3 楼书签"]')!;
    expect(remove).not.toBeNull();
    await act(async () => remove.click());
    expect(toggle).toHaveBeenCalledWith('a');
    expect(jump).not.toHaveBeenCalled();
    expect(document.querySelector('[aria-label="删除第 3 楼书签"]')).toBeNull();
    const orphan = document.querySelector<HTMLButtonElement>('[aria-label="删除失效书签"]')!;
    await act(async () => orphan.click());
    expect(toggle).toHaveBeenLastCalledWith('gone');
    expect(document.body).toHaveTextContent('还没有收藏的楼层');
  });
});

describe('chat Markdown display', () => {
  it('restores individual reading paragraphs for single newlines without breaking inline Markdown', () => {
    const el = document.createElement('div');
    el.innerHTML = renderToStaticMarkup(<ChatMarkdown text={'第一段\n**第二段\n第三段**\n\n第四段\n\n- 列表\n  续行\n\n```text\n代码一\n代码二\n```'} />);
    const paragraphs = [...el.querySelectorAll('.chat-markdown > .reading-paragraph')];
    expect(paragraphs.map((p) => p.textContent)).toEqual(['第一段', '第二段', '第三段', '第四段']);
    expect(paragraphs[1].querySelector('strong')?.textContent).toBe('第二段');
    expect(paragraphs[2].querySelector('strong')?.textContent).toBe('第三段');
    expect(el.querySelector('li .reading-paragraph')).toBeNull();
    expect(el.querySelector('pre')?.textContent).toContain('代码一\n代码二');
  });

  it('renders Markdown and spoken dialogue with search highlights while stripping active HTML', () => {
    const html = renderToStaticMarkup(<ChatMarkdown text={'**她说**：“你好。”\n\n*动作*\n\n- 第一项\n- 第二项'} search="你好" />);
    expect(html).toContain('<strong>她说</strong>');
    expect(html).toContain('<em>动作</em>');
    expect(html).toContain('<ul>');
    expect(html).toContain('chat-dialogue');
    expect(html).toContain('<mark class="chat-search-hit" data-search-match="true">你好</mark>');

    const sanitized = renderToStaticMarkup(<ChatMarkdown text={'```js\n"quoted"\n```\n<script>alert(1)</script><img src="x" onerror="bad()"><a href="javascript:bad()">link</a>'} />);
    expect(sanitized).toContain('<pre><code');
    expect(sanitized).not.toContain('chat-dialogue');
    expect(sanitized).not.toContain('<script');
    expect(sanitized).not.toContain('onerror');
    expect(sanitized).not.toContain('javascript:');
  });
});
