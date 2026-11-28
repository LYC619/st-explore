import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ChatHubStoryRow } from '@/components/roleplay/ChatHubStoryRow';
import {
  closeDetachedTavernWindow,
  getPreferredTavernWindowMode,
  getRoleplaySessionSnapshot,
  launchRoleplayTarget,
  preopenDetachedTavernWindow,
  registerDetachedCloseFlushHandler,
  reserveDetachedWindowForAsyncAction,
  setPreferredTavernWindowMode,
  setRoleplayOpenChat,
} from '@/lib/roleplay/detached-window';

describe('Batch 4 detached Tavern split-screen window & ChatHubStoryRow', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    closeDetachedTavernWindow();
    setRoleplayOpenChat(null);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove();
    closeDetachedTavernWindow();
    setRoleplayOpenChat(null);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('opens same-origin detached Tavern window sharing __STE_TAVERN_HOSTS__ without navigating main window, and falls back to inline on narrow screens', () => {
    const childDoc = document.implementation.createHTMLDocument('child');
    let closed = false;
    const fakeChildWin = {
      get closed() { return closed; },
      close: vi.fn(() => { closed = true; }),
      focus: vi.fn(),
      document: childDoc,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as Window;

    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 });
    expect(getPreferredTavernWindowMode()).toBe('detached');

    const openSpy = vi.spyOn(window, 'open').mockReturnValue(fakeChildWin);
    const navigate = vi.fn();

    preopenDetachedTavernWindow();
    expect(openSpy).toHaveBeenCalledTimes(1);

    const mode = launchRoleplayTarget({
      storyId: 'story-alpha',
      branchId: null,
      fromChats: true,
      navigate,
    });

    expect(mode).toBe('detached');
    expect(navigate).not.toHaveBeenCalled();
    expect((fakeChildWin as unknown as Record<string, unknown>).__STE_TAVERN_HOSTS__).toBe(
      (window as unknown as Record<string, unknown>).__STE_TAVERN_HOSTS__,
    );
    expect(getRoleplaySessionSnapshot().detached).toBe(true);
    expect(getRoleplaySessionSnapshot().openChat?.id).toBe('story-alpha');

    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const mobileNavigate = vi.fn();
    const mobileMode = launchRoleplayTarget({
      storyId: 'story-mobile',
      branchId: 'b-1',
      fromChats: true,
      navigate: mobileNavigate,
    });
    expect(mobileMode).toBe('inline');
    expect(mobileNavigate).toHaveBeenCalledWith('/play/story-mobile?branch=b-1&from=chats');
  });

  it('defers window.open until launchRoleplayTarget in Tauri so async preparation never races NewWindowRequested', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 });
    setPreferredTavernWindowMode('detached');
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    try {
      const openSpy = vi.spyOn(window, 'open');
      reserveDetachedWindowForAsyncAction();
      expect(openSpy).not.toHaveBeenCalled();
    } finally {
      delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    }
  });

  it('keeps openChat alive until closeFlushHandler resolves when OS child window closes', async () => {
    const childDoc = document.implementation.createHTMLDocument('child');
    const listeners = new Map<string, () => void>();
    const fakeChildWin = {
      closed: false,
      close: vi.fn(),
      focus: vi.fn(),
      document: childDoc,
      addEventListener: vi.fn((event: string, cb: () => void) => { listeners.set(event, cb); }),
      removeEventListener: vi.fn(),
    } as unknown as Window;

    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 });
    setPreferredTavernWindowMode('detached');
    vi.spyOn(window, 'open').mockReturnValue(fakeChildWin);

    let resolveFlush!: () => void;
    let openChatDuringFlush: string | undefined;
    const unregister = registerDetachedCloseFlushHandler(() => new Promise<void>((resolve) => {
      openChatDuringFlush = getRoleplaySessionSnapshot().openChat?.id;
      resolveFlush = resolve;
    }));

    launchRoleplayTarget({
      storyId: 'story-flush-guard',
      branchId: null,
      fromChats: true,
      navigate: vi.fn(),
    });
    expect(childDoc.documentElement.style.getPropertyValue('--app-chrome-h')).toBe('0px');

    listeners.get('pagehide')?.();
    expect(openChatDuringFlush).toBe('story-flush-guard');
    expect(getRoleplaySessionSnapshot().openChat?.id).toBe('story-flush-guard');
    expect(getRoleplaySessionSnapshot().detached).toBe(false);

    await act(async () => {
      resolveFlush();
      await Promise.resolve();
    });
    expect(getRoleplaySessionSnapshot().openChat).toBeNull();
    unregister();
  });

  it('ChatHubStoryRow Escape cancels inline rename without firing onRenameStory on blur', async () => {
    const onRenameStory = vi.fn().mockResolvedValue(undefined);
    await act(async () => {
      root.render(
        <ChatHubStoryRow
          story={{
            id: 's1',
            title: '原始标题',
            characterId: 'c1',
            floorCount: 5,
            createdAt: 1,
            updatedAt: 2,
            markers: [],
            favorites: [],
            meta: { modelsUsed: [], playTimeMs: 0 },
          }}
          charName="测试角色"
          presets={[]}
          isLiveDetached={false}
          isMobile={false}
          onOpenChat={vi.fn()}
          onOpenDetached={vi.fn()}
          onOpenReader={vi.fn()}
          onChangeStoryPreset={vi.fn()}
          onRenameStory={onRenameStory}
          onRequestDelete={vi.fn()}
        />,
      );
    });

    const menuTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="原始标题 更多操作"]')!;
    await act(async () => {
      menuTrigger.focus();
      menuTrigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    const renameItem = Array.from(document.body.querySelectorAll('[role="menuitem"]')).find((el) => el.textContent?.includes('重命名对话')) as HTMLElement;
    await act(async () => { renameItem.click(); });

    const input = container.querySelector<HTMLInputElement>('input[aria-label="对话名称"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, '误改的新标题');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });

    expect(onRenameStory).not.toHaveBeenCalled();
    expect(container.querySelector('input[aria-label="对话名称"]')).toBeNull();
    expect(container.textContent).toContain('原始标题');
  });
});
