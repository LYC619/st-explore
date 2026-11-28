import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createMemoryRouter, MemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setActiveVault } from '@/lib/vault/active';
import {
  closeDetachedTavernWindow, getRoleplaySessionSnapshot, launchRoleplayTarget,
  preopenDetachedTavernWindow, setRoleplayOpenChat,
} from '@/lib/roleplay/detached-window';
import { usePlayLifecycle } from '@/play/use-play-lifecycle';
import { openExternalUrl } from '@/lib/roleplay/external-url';

const host = vi.hoisted(() => {
  const records: never[] = [];
  return { close: vi.fn(), setForeground: vi.fn(), flush: vi.fn().mockResolvedValue(undefined), processLog: { snapshot: () => records, subscribe: () => () => {} } };
});
const createHost = vi.hoisted(() => vi.fn());
const runtimeMock = vi.hoisted(() => ({ isTauri: vi.fn(() => false), isCapacitor: vi.fn(() => false) }));
const bridge = vi.hoisted(() => ({ handlers: new Map<string, (event: { isActive: boolean }) => void>(), removed: vi.fn() }));
const invoke = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock('@/lib/roleplay/tavern-host', () => ({ createTavernHost: createHost }));
vi.mock('@/components/roleplay/RoleplayGuide', () => ({ RoleplayGuide: () => null }));
vi.mock('@/lib/runtime', () => runtimeMock);
vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn(async (type: string, handler: (event: { isActive: boolean }) => void) => {
      bridge.handlers.set(type, handler);
      return { remove: async () => { bridge.handlers.delete(type); bridge.removed(type); } };
    }),
    minimizeApp: vi.fn(),
  },
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

import { RoleplayWorkspace } from '@/components/roleplay/RoleplayWorkspace';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root, container: HTMLDivElement;
let router: ReturnType<typeof createMemoryRouter>;
beforeEach(() => {
  vi.clearAllMocks();
  runtimeMock.isTauri.mockReturnValue(false);
  runtimeMock.isCapacitor.mockReturnValue(false);
  createHost.mockImplementation(async (options: { onGeneration?: (active: boolean) => void }) => { options.onGeneration?.(true); return host; });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }));
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
  router = createMemoryRouter([{ element: <RoleplayWorkspace />, children: [
    { path: '/play/:id', element: null }, { path: '/library', element: <p>角色库</p> },
    { path: '/chat', element: <p>聊天处理</p> },
    { path: '/play', element: <p>聊天列表</p> },
    { path: '/worlds', element: <p>独立世界入口</p> },
  ] }], { initialEntries: ['/play/one?branch='] });
});
afterEach(async () => {
  await act(async () => root.unmount());
  router.dispose();
  container.remove();
  closeDetachedTavernWindow();
  setRoleplayOpenChat(null);
  bridge.handlers.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function render() {
  await import('@/pages/Roleplay');
  await act(async () => root.render(<RouterProvider router={router} />));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
}
async function go(path: string) { await act(async () => { await router.navigate(path); }); }

describe('roleplay workspace and detached/external lifecycle', () => {
  it('keeps the same live iframe when navigating away and returning without stopping generation', async () => {
    await render();
    const frame = container.querySelector('iframe'); expect(frame).not.toBeNull();
    await go('/library');
    expect(container.textContent).toContain('返回聊天');
    expect(container.querySelector('iframe')).toBe(frame);
    expect(frame?.closest('[aria-hidden="true"]')).not.toBeNull();
    expect(host.setForeground).toHaveBeenLastCalledWith(false);
    expect(host.flush).not.toHaveBeenCalled(); expect(host.close).not.toHaveBeenCalled();
    await go('/play/one?branch=');
    expect(container.querySelector('iframe')).toBe(frame);
    expect(frame?.closest('[aria-hidden="true"]')).toBeNull(); expect(createHost).toHaveBeenCalledTimes(1);
    expect(host.setForeground).toHaveBeenLastCalledWith(true);
  });

  it('saves before replacing a background chat and keeps it recoverable when saving fails', async () => {
    await render(); await go('/library');
    const frame = container.querySelector('iframe');
    host.flush.mockRejectedValueOnce(new Error('disk full'));
    await go('/play/two?branch=');
    expect(router.state.location.pathname).toBe('/play/one');
    expect(container.querySelector('iframe')).toBe(frame);
    expect(host.close).not.toHaveBeenCalled();
    await go('/play/two?branch=');
    expect(router.state.location.pathname).toBe('/play/two');
    expect(host.close).toHaveBeenCalledTimes(1); expect(createHost).toHaveBeenCalledTimes(2);
  });

  it('resumes the existing selected branch from a chat-list URL that omits branch', async () => {
    await render();
    const frame = container.querySelector('iframe');
    await go('/library'); await go('/play/one?from=chats');
    expect(container.querySelector('iframe')).toBe(frame);
    expect(host.flush).not.toHaveBeenCalled(); expect(host.close).not.toHaveBeenCalled();
    expect(createHost).toHaveBeenCalledTimes(1);
  });

  it('returns to the current chat processing page instead of the retired story editor', async () => {
    await render();
    const back = [...container.querySelectorAll('button')].find(button => button.textContent?.includes('返回聊天处理'));
    expect(back).toBeDefined(); await act(async () => back!.click());
    expect(router.state.location.pathname).toBe('/chat');
    expect(new URLSearchParams(router.state.location.search).get('storyId')).toBe('one');
  });

  it('releases background iframe on vault change and ignores late default fetches after vault switch', async () => {
    await render(); await go('/library');
    await act(async () => setActiveVault(null));
    expect(container.querySelector('iframe')).toBeNull(); expect(host.close).toHaveBeenCalledTimes(1);

    createHost.mockClear();
    let finish!: (value: Response) => void;
    vi.mocked(fetch).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await go('/play/two?branch=');
    await act(async () => setActiveVault(null));
    await act(async () => finish(new Response('{}', { headers: { 'Content-Type': 'application/json' } })));
    expect(createHost).not.toHaveBeenCalled();
  });

  it('closing in the background uses the live location after a delayed save', async () => {
    await render(); await go('/library');
    let finish!: () => void;
    host.flush.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="关闭后台聊天"]')!.click());
    await go('/play/one?branch=');
    await act(async () => finish());
    expect(container.querySelector('iframe')).toBeNull();
    expect(router.state.location.pathname).toBe('/play');
    expect(container.textContent).toContain('聊天列表');
  });

  it('world entry waits for the running chat, then flushes and releases it', async () => {
    let options!: { onReady: () => void; onGeneration: (active: boolean) => void };
    createHost.mockImplementation(async value => { options = value; return host; });
    await render();
    await act(async () => { options.onReady(); options.onGeneration(true); });
    await go('/worlds');
    expect(container.textContent).toContain('正在收好当前故事');
    expect(host.close).not.toHaveBeenCalled();
    await act(async () => options.onGeneration(false));
    expect(host.flush).toHaveBeenCalled(); expect(host.close).toHaveBeenCalledTimes(1);
    expect(container.querySelector('iframe')).toBeNull();
    expect(container.textContent).toContain('独立世界入口');
  });

  it('world entry keeps the chat recoverable if its flush fails', async () => {
    let options!: { onReady: () => void; onGeneration: (active: boolean) => void };
    createHost.mockImplementation(async value => { options = value; return host; });
    await render();
    await act(async () => { options.onReady(); options.onGeneration(true); });
    await go('/worlds'); host.flush.mockRejectedValueOnce(new Error('world-entry disk full'));
    await act(async () => options.onGeneration(false));
    expect(host.close).not.toHaveBeenCalled();
    expect(container.querySelector('iframe')).not.toBeNull();
    expect(container.textContent).not.toContain('独立世界入口');
    expect(container.textContent).toContain('world-entry disk full');
  });

  it('world entry during iframe initialization waits for onReady before flushing', async () => {
    let options!: { onReady: () => void };
    createHost.mockImplementation(async value => { options = value; return host; });
    await render(); await go('/worlds');
    expect(host.flush).not.toHaveBeenCalled();
    await act(async () => options.onReady());
    expect(host.flush).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('独立世界入口');
  });

  it('shows startup failures, retries with a fresh host and ignores callbacks from the closed attempt', async () => {
    const attempts: Array<{ onStartup: (message: string, failed: boolean) => void; onReady: () => void }> = [];
    createHost.mockImplementation(async options => { attempts.push(options); return host; });
    await render();
    const first = container.querySelector('iframe');
    await act(async () => attempts[0].onStartup('主模型连接配置已删除，请重新选择', true));
    expect(container.textContent).toContain('酒馆加载失败');
    const retry = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('重新加载酒馆'))!;
    await act(async () => retry.click());
    expect(host.close).toHaveBeenCalledTimes(1);
    expect(container.querySelector('iframe')).not.toBe(first);
    await act(async () => attempts[0].onStartup('过期错误', true));
    expect(container.textContent).not.toContain('过期错误');
    await act(async () => attempts[1].onReady());
    expect(container.textContent).not.toContain('重新加载酒馆');
  });

  it('does not reload an unready chat when saving the existing edits fails', async () => {
    let options!: { onStartup: (message: string, failed: boolean) => void };
    createHost.mockImplementation(async value => { options = value; return host; });
    await render();
    const frame = container.querySelector('iframe')!;
    Object.assign(frame.contentWindow!, { __STE_TAVERN_DIRTY__: () => true, __STE_TAVERN_FLUSH__: async () => { throw Error('draft save failed'); } });
    await act(async () => options.onStartup('扩展未能启动', true));
    const retry = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('重新加载酒馆'))!;
    await act(async () => retry.click());
    expect(container.querySelector('iframe')).toBe(frame);
    expect(host.close).not.toHaveBeenCalled();
    expect(container.textContent).toContain('draft save failed');
  });

  it('keeps detached portal and listeners when OS refuses closing, then docks after successful close', () => {
    let closed = false, cancelled = true;
    const doc = document.implementation.createHTMLDocument('Synthetic child');
    const remove = vi.fn();
    const child = { get closed() { return closed; }, close() { if (!cancelled) closed = true; }, document: doc,
      focus() {}, addEventListener() {}, removeEventListener: remove } as unknown as Window;
    vi.spyOn(window, 'open').mockReturnValue(child);
    const navigate = vi.fn();
    launchRoleplayTarget({ storyId: 'synthetic', navigate, reservation: preopenDetachedTavernWindow(true) });
    const before = getRoleplaySessionSnapshot();
    try {
      expect(closeDetachedTavernWindow()).toBe(false);
      expect(getRoleplaySessionSnapshot()).toBe(before);
      expect(remove).not.toHaveBeenCalled();
      expect(launchRoleplayTarget({ storyId: 'synthetic', navigate, forceMode: 'inline' })).toBe('detached');
      expect(navigate).not.toHaveBeenCalled();
      cancelled = false;
      expect(launchRoleplayTarget({ storyId: 'synthetic', navigate, forceMode: 'inline' })).toBe('inline');
      expect(closed).toBe(true);
      expect(getRoleplaySessionSnapshot().detached).toBe(false);
      expect(remove).toHaveBeenCalled();
    } finally { cancelled = false; }
  });

  it('suspends standalone play on native Capacitor backgrounding and cleans up listeners on unmount', async () => {
    runtimeMock.isCapacitor.mockReturnValue(true);
    const suspend = vi.fn();
    function Play() { usePlayLifecycle(suspend); return null; }
    const node = document.createElement('div'); document.body.append(node); const mounted = createRoot(node);
    await act(async () => { mounted.render(<MemoryRouter initialEntries={['/worlds/test']}><Play /></MemoryRouter>); });
    expect(bridge.handlers.size).toBe(2);
    act(() => bridge.handlers.get('appStateChange')!({ isActive: false })); expect(suspend).toHaveBeenCalledTimes(1);
    act(() => bridge.handlers.get('appStateChange')!({ isActive: true })); expect(suspend).toHaveBeenCalledTimes(1);
    await act(async () => { mounted.unmount(); }); node.remove();
    expect(bridge.handlers.size).toBe(0); expect(bridge.removed).toHaveBeenCalledTimes(2);
  });

  it('opens external extension links via desktop opener or noopener browser tab and rejects non-web URLs', async () => {
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    await openExternalUrl('https://github.com/N0VI028/JS-Slash-Runner');
    expect(invoke).toHaveBeenCalledWith('plugin:opener|open_url', { url: 'https://github.com/N0VI028/JS-Slash-Runner' });
    vi.unstubAllGlobals();

    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    await openExternalUrl('https://codeload.github.com/N0VI028/JS-Slash-Runner/zip/pinned');
    expect(open).toHaveBeenCalledWith('https://codeload.github.com/N0VI028/JS-Slash-Runner/zip/pinned', '_blank', 'noopener,noreferrer');

    for (const url of ['file:///C:/secret', 'javascript:alert(1)', 'not a URL']) {
      await expect(openExternalUrl(url)).rejects.toThrow();
    }
  });
});
