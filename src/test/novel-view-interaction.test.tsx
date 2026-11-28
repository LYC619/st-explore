import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import NovelView from '@/components/reader/NovelView';
import { backHandlerCount, handleBackPress, registerBackHandler, resetBackHandlers } from '@/lib/back-button';
import { useReaderBack } from '@/lib/immersive-mode';
import type { ChatSession } from '@/types/chat';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  localStorage.clear();
  resetBackHandlers();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  resetBackHandlers();
  vi.unstubAllGlobals();
});

const keyboardSession: ChatSession = {
  id: 'novel-keyboard-session',
  title: '方向键翻页测试',
  messages: [{ id: 'm0', role: 'assistant', content: '这是用于分页的完整句子。'.repeat(160), rawData: {} }],
  character: { name: '角色' },
  user: { name: '用户' },
  createdAt: 1,
};

describe('小说视图翻页交互与嵌入模式', () => {
  it('正文未取得焦点时方向键可翻页；跳过已处理事件/弹窗Esc/按钮空格，保留按钮焦点下方向键与Escape', async () => {
    const onClose = vi.fn();
    await act(async () => {
      root.render(<NovelView session={keyboardSession} markers={[]} regexRules={[]} onClose={onClose} readOnly embedded />);
    });
    expect(container.textContent).toMatch(/1–2 \/ \d+/);

    await act(async () => {
      const handled = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true });
      handled.preventDefault();
      window.dispatchEvent(handled);
    });
    expect(container.textContent).toMatch(/1–2 \/ \d+/);

    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    document.body.appendChild(dialog);
    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onClose).not.toHaveBeenCalled();
    dialog.remove();

    const button = document.createElement('button');
    document.body.appendChild(button);
    await act(async () => {
      button.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
    });
    expect(container.textContent).toMatch(/1–2 \/ \d+/);

    await act(async () => {
      button.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    });
    expect(container.textContent).toMatch(/3–4 \/ \d+/);
    await act(async () => {
      button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    button.remove();
  });

  it('小说正文段落连续排版，叙述和对白均使用首行缩进', async () => {
    await act(async () => {
      root.render(
        <NovelView
          session={{ ...keyboardSession, messages: [{ ...keyboardSession.messages[0], content: '清晨醒来。\n\n「早安。」' }] }}
          markers={[]}
          regexRules={[]}
          onClose={vi.fn()}
          readOnly
          embedded
        />,
      );
    });
    const paragraphs = [...container.querySelectorAll('[data-novel-page="left"] article > p:not(.pt-3)')];
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs.every((p) => p.className.includes('indent-[2em]') && !p.className.includes('mb-2'))).toBe(true);
  });

  it('嵌入时留在文档流且按自身面板中线判点击翻页，全屏时给外壳窗口栏让位', async () => {
    await act(async () => {
      root.render(<NovelView session={keyboardSession} markers={[]} regexRules={[]} onClose={vi.fn()} readOnly embedded />);
    });
    expect((container.firstElementChild as HTMLElement).className).not.toContain('fixed');

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    });
    expect(container.textContent).toMatch(/3–4 \/ \d+/);

    const panel = container.querySelector<HTMLElement>('[data-novel-surface]')!;
    panel.getBoundingClientRect = () => ({
      left: 600, right: 1000, width: 400, top: 0, bottom: 600, height: 600, x: 600, y: 0, toJSON: () => ({}),
    }) as DOMRect;
    await act(async () => { panel.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 700 })); });
    expect(container.textContent).toMatch(/1–2 \/ \d+/);
    await act(async () => { panel.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 900 })); });
    expect(container.textContent).toMatch(/3–4 \/ \d+/);

    await act(async () => {
      root.render(<NovelView session={keyboardSession} markers={[]} regexRules={[]} onClose={vi.fn()} readOnly embedded={false} />);
    });
    const fullscreenRoot = container.firstElementChild as HTMLElement;
    expect(fullscreenRoot.className).toContain('fixed');
    expect(fullscreenRoot.className).toContain('top-[var(--app-chrome-h,0px)]');
    expect(fullscreenRoot.className).not.toContain('top-0');
  });
});

describe('小说视图书签跳页与删除', () => {
  const bookmarkSession: ChatSession = {
    id: 'novel-bookmark-session',
    title: '书签跳页测试',
    messages: Array.from({ length: 10 }, (_, i) => ({
      id: `m${i}`,
      role: (i % 2 === 0 ? 'assistant' : 'user') as 'assistant' | 'user',
      content: `这是第${i}段用于分页的完整句子。`.repeat(40),
      rawData: {},
    })),
    character: { name: '角色' },
    user: { name: '用户' },
    createdAt: 1,
  };
  const favorites = bookmarkSession.messages.map((m) => m.id);

  function leftPageNumber(): number {
    const text = container.querySelector('[data-novel-progress]')?.textContent ?? '';
    const match = text.match(/^\s*(\d+)/);
    if (!match) throw new Error(`页脚没渲染出页码：${text}`);
    return Number(match[1]);
  }

  async function openBookmarkList(): Promise<HTMLButtonElement[]> {
    const trigger = container.querySelector<HTMLButtonElement>('[aria-label="书签列表"]')!;
    await act(async () => { trigger.click(); });
    return [...document.querySelectorAll<HTMLButtonElement>('button')].filter((node) => /^#\d+/.test(node.textContent ?? ''));
  }

  it('书签删除不改当前页，每条书签与目录均归一化跳到奇数左页跨页起点', async () => {
    const onFavoritesChange = vi.fn();
    await act(async () => {
      root.render(
        <NovelView session={bookmarkSession} markers={[]} regexRules={[]} favorites={favorites} onFavoritesChange={onFavoritesChange} onClose={vi.fn()} readOnly embedded />,
      );
    });
    const rows = await openBookmarkList();
    expect(rows.length).toBeGreaterThan(3);

    const startPage = leftPageNumber();
    const remove = document.querySelector<HTMLButtonElement>('[aria-label="删除第 5 楼书签"]')!;
    expect(remove).not.toBeNull();
    await act(async () => remove.click());
    expect(onFavoritesChange).toHaveBeenCalledWith(favorites.filter((id) => id !== 'm5'));
    expect(leftPageNumber()).toBe(startPage);

    const landings: number[] = [];
    for (const row of rows) {
      await act(async () => { row.click(); });
      const left = leftPageNumber();
      expect(left % 2).toBe(1);
      landings.push(left);
    }
    expect(new Set(landings).size).toBeGreaterThan(1);

    await act(async () => { rows[rows.length - 1].click(); });
    const last = leftPageNumber();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
    });
    expect(leftPageNumber()).toBe(last - 2);
  });
});

describe('reader back ownership', () => {
  const shortSession: ChatSession = {
    id: 'back', title: 'Back', character: { name: 'C' }, user: { name: 'U' }, createdAt: 1,
    messages: [{ id: 'm', role: 'assistant', content: 'Text', rawData: {} }],
  };

  it('registers fullscreen reader only, updates callback in place below later overlays, and yields to open Radix dialogs', async () => {
    const close = vi.fn();
    const render = (embedded: boolean) => act(async () => root.render(
      <NovelView session={shortSession} markers={[]} regexRules={[]} onClose={close} readOnly embedded={embedded} />,
    ));
    await render(false);
    expect(backHandlerCount()).toBe(1);
    await act(async () => { expect(handleBackPress()).toBe('handled'); });
    expect(close).toHaveBeenCalledOnce();
    await render(true);
    expect(backHandlerCount()).toBe(0);
    expect(handleBackPress()).toBe('unhandled');

    const first = vi.fn();
    const second = vi.fn();
    await act(async () => root.render(<NovelView session={shortSession} markers={[]} regexRules={[]} onClose={first} readOnly />));
    const overlay = vi.fn(() => true);
    const remove = registerBackHandler(overlay);
    await act(async () => root.render(<NovelView session={shortSession} markers={[]} regexRules={[]} onClose={second} readOnly />));
    expect(backHandlerCount()).toBe(2);
    expect(handleBackPress()).toBe('handled');
    expect(overlay).toHaveBeenCalledOnce();
    expect(second).not.toHaveBeenCalled();
    remove();
    expect(handleBackPress()).toBe('handled');
    expect(second).toHaveBeenCalledOnce();
    expect(first).not.toHaveBeenCalled();

    const hookClose = vi.fn();
    function Layer({ enabled }: { enabled: boolean }) { useReaderBack(enabled, hookClose); return null; }
    await act(async () => root.render(<Layer enabled />));
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.dataset.state = 'open';
    document.body.appendChild(dialog);
    expect(handleBackPress()).toBe('closed-layer');
    expect(hookClose).not.toHaveBeenCalled();
    dialog.remove();
    await act(async () => root.render(<Layer enabled={false} />));
    expect(backHandlerCount()).toBe(0);
  });
});
