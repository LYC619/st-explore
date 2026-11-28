import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppLayout } from '@/components/AppLayout';
import RegexTool from '@/pages/RegexTool';
import { TooltipProvider } from '@/components/ui/tooltip';
import { RegexSidebar } from '@/components/chat/RegexSidebar';
import { RegexQuickAdd } from '@/components/chat/RegexQuickAdd';
import { ChatPreview } from '@/components/chat/ChatPreview';
import { ExportButton } from '@/components/chat/ExportButton';
import { getDefaultExportSettings } from '@/lib/session-storage';
import { createVault } from '@/lib/vault/vault-backend';
import { createMemFs } from '@/lib/vault/fs';
import { setActiveVault } from '@/lib/vault/active';
import { setEditorOpenState } from '@/lib/editor-open-state';
import { NAV_AREAS } from '@/lib/navigation-model';
import type { ChatSession, RegexRule } from '@/types/chat';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('RegexSidebar & RegexQuickAdd depth editing', () => {
  let host: HTMLDivElement;
  let root: Root;
  const changed = vi.fn();
  const rule: RegexRule = {
    id: 'r', name: '范围规则', findRegex: 'foo', replaceString: 'bar',
    disabled: false, placement: ['all'], _raw: { minDepth: 2, maxDepth: 4 },
  };

  function Fixture() {
    const [rules, setRules] = useState([rule]);
    return <RegexSidebar rules={rules} onRulesChange={(next) => { changed(next); setRules(next); }} isOpen />;
  }

  beforeEach(async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    changed.mockClear();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root.render(<Fixture />));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it('sizes the sidebar inside its own scroll viewport and remeasures when it shrinks', async () => {
    host.style.overflowY = 'auto';
    let bottom = 600;
    const rectangle = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const top = this === host ? 200 : 280;
      return { top, bottom: this === host ? bottom : 650, left: 0, right: 320, width: 320, height: this === host ? bottom - top : 370, x: 0, y: top, toJSON() {} };
    });
    try {
      await act(async () => root.render(<RegexSidebar rules={[rule]} onRulesChange={changed} isOpen stickyTop={60} />));
      const sidebar = host.querySelector('aside')!;
      expect(Number.parseFloat(sidebar.style.height)).toBe(312);
      bottom = 500;
      await act(async () => window.dispatchEvent(new Event('resize')));
      expect(Number.parseFloat(sidebar.style.height)).toBe(212);
      expect(sidebar.querySelector('[data-regex-scroll]')?.textContent).toContain('导出正则');
    } finally {
      rectangle.mockRestore();
    }
  });

  it('edits recent/excluded ranges and explicitly clears imported bounds', async () => {
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="展开编辑"]')!.click());
    const select = host.querySelector<HTMLSelectElement>('[aria-label="楼层范围"]')!;
    expect(select.value).toBe('custom');
    await act(async () => { select.value = 'recent'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    const count = host.querySelector<HTMLInputElement>('[aria-label="最近楼层数"]')!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(count, '3'); count.dispatchEvent(new Event('input', { bubbles: true })); });
    expect(changed.mock.calls.at(-1)![0][0]).toMatchObject({ minDepth: null, maxDepth: 2 });
    await act(async () => { select.value = 'older'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(changed.mock.calls.at(-1)![0][0]).toMatchObject({ minDepth: 3, maxDepth: null });
    await act(async () => { select.value = 'all'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(changed.mock.calls.at(-1)![0][0]).toMatchObject({ minDepth: null, maxDepth: null });
  });

  it('lets user clear recent count before entering 50, restores empty draft on blur, and supports quick-add range', async () => {
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="展开编辑"]')!.click());
    const select = host.querySelector<HTMLSelectElement>('[aria-label="楼层范围"]')!;
    await act(async () => { select.value = 'older'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    const count = host.querySelector<HTMLInputElement>('[aria-label="最近楼层数"]')!;
    const input = async (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(count, value);
      count.dispatchEvent(new Event('input', { bubbles: true }));
    });
    changed.mockClear();
    await input('');
    expect(count.value).toBe('');
    expect(changed).not.toHaveBeenCalled();
    await input('50');
    expect(changed.mock.calls.at(-1)![0][0]).toMatchObject({ minDepth: 50, maxDepth: null });
    await input('');
    await act(async () => count.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
    expect(count.value).toBe('50');

    const added = vi.fn();
    await act(async () => root.render(<RegexQuickAdd onAddRule={added} />));
    await act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === '快速添加')!.click());
    const typeField = async (selector: string, text: string) => act(async () => {
      const el = document.querySelector<HTMLInputElement>(selector)!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await typeField('#start-tag', '<note>');
    await typeField('#end-tag', '</note>');
    const range = document.querySelector<HTMLSelectElement>('[aria-label="楼层范围"]')!;
    await act(async () => { range.value = 'older'; range.dispatchEvent(new Event('change', { bubbles: true })); });
    await typeField('[aria-label="最近楼层数"]', '50');
    await act(async () => [...document.querySelectorAll('button')].find((b) => b.textContent === '生成规则')!.click());
    expect(added).toHaveBeenCalledWith(expect.objectContaining({ minDepth: 50, maxDepth: null }));
  });
});

describe('ChatPreview & ExportButton depth integration', () => {
  const rule: RegexRule = { id: 'recent', name: '最近两楼', findRegex: '/foo/g', replaceString: 'bar', placement: ['all'], disabled: false, maxDepth: 1 };
  const session: ChatSession = {
    id: 'depth', title: '范围测试', character: { name: 'c' }, user: { name: 'u' }, createdAt: 1,
    messages: Array.from({ length: 5 }, (_, i) => ({ id: `m${i}`, role: i % 2 ? 'user' : 'assistant', content: `foo${i}`, rawData: { mes: `foo${i}` } })),
  };
  let host: HTMLDivElement;
  let root: Root;
  let blobs: Blob[];

  class Observer {
    constructor(private callback: ResizeObserverCallback) {}
    observe(target: Element) {
      const box = target.getBoundingClientRect();
      this.callback([{ target, contentRect: box, borderBoxSize: [{ inlineSize: box.width, blockSize: box.height }] } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver);
    }
    unobserve() {}
    disconnect() {}
  }

  beforeEach(() => {
    blobs = [];
    host = document.createElement('div');
    host.style.overflowY = 'auto';
    document.body.append(host);
    root = createRoot(host);
    vi.stubGlobal('ResizeObserver', Observer);
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const top = Number((this as HTMLElement).dataset.index ?? 0) * 90;
      const height = this === host ? 600 : 90;
      return { top, left: 0, right: 700, bottom: top + height, width: 700, height, x: 0, y: top, toJSON() {} };
    });
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn((blob: Blob) => { blobs.push(blob); return 'blob:test'; }) });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('processes preview floors relative to full conversation and highlights only eligible recent floors', async () => {
    const onMap = vi.fn();
    const input = { ...session, messages: session.messages.map((message, index) => ({ ...message, hidden: index === 3 })) };
    await act(async () => root.render(
      <ChatPreview session={input} theme="minimal" showTimestamp={false} showAvatar={false} fontSize={16} showHidden={false} regexRules={[{ ...rule, findRegex: '/foo[0-9]/g', replaceString: '' }]} onFloorMapChange={onMap} />,
    ));
    expect([...onMap.mock.calls.at(-1)![0].keys()]).toEqual(['m0', 'm1', 'm2']);

    await act(async () => root.render(
      <ChatPreview session={session} theme="minimal" showTimestamp={false} showAvatar={false} fontSize={16} regexRules={[rule]} previewRule={rule} />,
    ));
    const highlighted = [...host.querySelectorAll('.line-through')];
    expect(highlighted).toHaveLength(2);
    expect(highlighted.map((node) => node.closest('[data-index]')?.getAttribute('data-index'))).toEqual(['3', '4']);
  });

  it.each(['TXT', 'Markdown', 'JSONL'])('exports %s using full conversation depths even for a selected middle range', async (format) => {
    const settings = { ...getDefaultExportSettings(), regexRules: [rule], prefixMode: 'none' as const, exportRange: 'custom' as const, customStart: 1, customEnd: 3 };
    await act(async () => root.render(<ExportButton session={session} settings={settings} onSettingsChange={vi.fn()} />));
    const click = async (label: string) => {
      const btn = [...document.querySelectorAll('button')].find((node) => node.textContent?.trim() === label)!;
      expect(btn).toBeTruthy();
      await act(async () => btn.click());
    };
    await click('导出');
    await click(format);
    await vi.waitFor(() => expect(blobs).toHaveLength(1));
    const text = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = reject;
      reader.readAsText(blobs[0]);
    });
    if (format === 'JSONL') expect(text.split('\n').slice(1).map((line) => JSON.parse(line).mes)).toEqual(['foo1', 'foo2', 'bar3']);
    else expect(text).toContain('foo1\n\nfoo2\n\nbar3');
    expect(text).not.toContain('bar1');
    expect(text).not.toContain('bar2');
  });
});

describe('RegexTool page navigation entry', () => {
  let root: Root | undefined;
  let router: ReturnType<typeof createMemoryRouter> | undefined;

  afterEach(async () => {
    if (root) await act(async () => root!.unmount());
    root = undefined;
    router?.dispose();
    router = undefined;
    setActiveVault(null);
    localStorage.clear();
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
  });

  it('opens real regex editor without duplicate desktop editor rail and keeps library loading secondary', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    setActiveVault(createVault(createMemFs()));
    setEditorOpenState(true);
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    router = createMemoryRouter([
      {
        element: <AppLayout />,
        children: [
          { path: '/chat', element: <div>聊天入口</div> },
          { path: '/regex', element: <RegexTool /> },
          { path: '/assets', element: <div>不应进入的附属库</div> },
        ],
      },
    ], { initialEntries: ['/chat'] });
    await act(async () => root!.render(<TooltipProvider><RouterProvider router={router!} /></TooltipProvider>));
    expect(document.querySelector('[data-editor-rail]')).toBeNull();
    const nav = NAV_AREAS.find((area) => area.key === 'editor')!.children.find((item) => item.key === 'regex')!;
    const button = document.querySelector<HTMLButtonElement>(`button[title="${nav.description}"]`)!;
    expect(button).not.toBeNull();
    await act(async () => {
      button.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(router.state.location.pathname).toBe('/regex');
    expect(document.body.textContent).toContain('正则工具');
    expect(document.body.textContent).not.toContain('不应进入的附属库');
    expect(document.querySelector('[aria-label="正则编辑"] [data-regex-sidebar]')).not.toBeNull();
    expect(document.querySelector<HTMLDetailsElement>('[data-regex-library]')?.open).toBe(false);
    expect(document.querySelector(`button[title="${nav.description}"]`)?.getAttribute('aria-current')).toBe('page');
  });
});
