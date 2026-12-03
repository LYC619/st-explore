import { act, StrictMode, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { ChatWorkbench } from '@/components/chat/ChatWorkbench';
import { getDefaultExportSettings } from '@/lib/session-storage';
import { clearToastsForModal, toast, useToast } from '@/hooks/use-toast';
import { Toaster } from '@/components/ui/toaster';
import { useChatUndoScope } from '@/hooks/use-chat-undo-scope';
import { setActiveVault, subscribeActiveVault } from '@/lib/vault/active';
import { createVault } from '@/lib/vault/vault-backend';
import { createMemFs } from '@/lib/vault/fs';

// Keep the actual action callback alive even after its workbench has unmounted.
// The workbench, dialogs, rows, regex sidebar and toast store/renderer remain real.
vi.mock('@/hooks/use-toast', async importOriginal => {
  const actual = await importOriginal<typeof import('@/hooks/use-toast')>();
  const toast = vi.fn(actual.toast);
  return { ...actual, toast, useToast: () => ({ ...actual.useToast(), toast }) };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Props = ComponentProps<typeof ChatWorkbench>;
type Data = Pick<Props, 'session' | 'markers' | 'favorites' | 'settings'>;
type Scope = { storyId?: string; branchId: string | null; readerMode: boolean; visible: boolean };
type Operation = 'edit' | 'delete' | 'marker' | 'regex';
const transitions = ['branch', 'story', 'session', 'unmount', 'readerMode', 'vault'] as const;
type Transition = typeof transitions[number];

function fixture(label = 'original'): Data {
  return {
    session: {
      id: 'shared-session-id', title: label, createdAt: 1,
      character: { name: '合成角色' }, user: { name: '合成玩家' },
      messages: [0, 1, 2].map(index => ({ id: `m${index}`, role: 'assistant', content: `${label} text ${index}` })),
    },
    markers: [{ messageId: 'm2', messageIndex: 2, title: `${label} chapter`, createdAt: 1 }],
    favorites: ['m2'],
    settings: {
      ...getDefaultExportSettings(),
      regexRules: [{ id: 'synthetic-rule', name: '合成替换', findRegex: 'text', replaceString: 'changed', placement: ['all'], disabled: false }],
    },
  };
}

let root: Root;
let host: HTMLDivElement;
let data: Data;
let scope: Scope;
let writes: Mock<(key: keyof Data, next: Data[keyof Data]) => void>;
let initialVault: ReturnType<typeof createVault>;
let toasts: ReturnType<typeof useToast>['toasts'];

function ToastObserver() {
  toasts = useToast().toasts;
  return <Toaster />;
}

function render() {
  const update = <K extends keyof Data>(key: K, next: Data[K]) => {
    writes(key, next);
    data = { ...data, [key]: next };
    render();
  };
  root.render(<StrictMode><ToastObserver />{scope.visible && <ChatWorkbench
    {...data}
    readerMode={scope.readerMode}
    recordContext={scope.storyId ? { storyId: scope.storyId, branchId: scope.branchId, flush: async () => {} } : undefined}
    onSessionChange={next => update('session', next)}
    onMarkersChange={next => update('markers', next)}
    onFavoritesChange={next => update('favorites', next)}
    onSettingsChange={next => update('settings', next)}
  />}</StrictMode>);
}

async function click(element: HTMLElement | null | undefined) {
  expect(element).toBeTruthy();
  await act(async () => element!.click());
}

async function clickButton(name: string) {
  await click([...document.querySelectorAll('button')].find(button => button.textContent?.trim() === name));
}

async function perform(operation: Operation) {
  if (operation === 'regex') {
    await clickButton('应用到原文');
    await clickButton('应用');
  } else if (operation === 'marker') {
    await clickButton('章节标记');
    await click(host.querySelector<HTMLElement>('[data-floor-row="2"]'));
    await clickButton('删除标记');
  } else {
    await click(host.querySelector<HTMLElement>('[aria-label="编辑第 2 楼"]'));
    if (operation === 'delete') {
      await clickButton('删除本楼');
      await clickButton('确认删除');
    } else {
      const textarea = document.querySelector<HTMLTextAreaElement>('#content')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, 'edited text 2');
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await clickButton('保存修改');
    }
  }
  const undo = (vi.mocked(toast).mock.lastCall?.[0].action?.props as { onClick?: () => void } | undefined)?.onClick;
  expect(undo).toBeTypeOf('function');
  expect(toasts.some(item => item.open && item.action)).toBe(true);
  return undo as () => void;
}

async function leaveScope(transition: Transition) {
  if (transition === 'branch') scope.branchId = null;
  if (transition === 'story') scope.storyId = 'story-b';
  if (transition === 'readerMode') scope.readerMode = true;
  if (transition === 'unmount') scope.visible = false;
  if (transition === 'session') data = { ...data, session: { ...data.session, id: 'target-session' } };
  if (transition === 'vault') {
    // No React render: the subscription must invalidate immediately with identical IDs.
    await act(async () => setActiveVault(createVault(createMemFs())));
  } else {
    await act(async () => render());
  }
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('ste-language', 'zh-CN');
  clearToastsForModal();
  initialVault = createVault(createMemFs());
  setActiveVault(initialVault);
  host = document.createElement('div');
  host.style.overflowY = 'auto';
  document.body.append(host);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const height = this === host ? 800 : this.hasAttribute('data-chat-toolbar') ? 48 : 200;
    return { top: 0, left: 0, width: 1000, height, right: 1000, bottom: height, x: 0, y: 0, toJSON: () => ({}) };
  });
  vi.stubGlobal('ResizeObserver', class {
    constructor(private callback: ResizeObserverCallback) {}
    observe(target: Element) {
      const rect = target.getBoundingClientRect();
      const size = [{ inlineSize: rect.width, blockSize: rect.height }];
      this.callback([{ target, contentRect: rect, borderBoxSize: size, contentBoxSize: size, devicePixelContentBoxSize: size }], this as unknown as ResizeObserver);
    }
    unobserve() {}
    disconnect() {}
  });
  root = createRoot(host);
  data = fixture();
  scope = { storyId: 'story-a', branchId: 'branch-a', readerMode: false, visible: true };
  writes = vi.fn();
  vi.mocked(toast).mockClear();
});

afterEach(async () => {
  await act(async () => root.unmount());
  clearToastsForModal();
  setActiveVault(null);
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe.each<Operation>(['edit', 'delete', 'marker', 'regex'])('%s undo scope', operation => {
  it('restores the original change in the same editable branch', async () => {
    const before = structuredClone(data);
    await act(async () => render());
    const undo = await perform(operation);
    expect(data).not.toEqual(before);
    if (operation === 'delete') {
      expect(data.session.messages.map(message => message.id)).toEqual(['m0', 'm1']);
      expect(data.markers).toEqual([]);
      expect(data.favorites).toEqual([]);
    }
    await act(async () => undo());
    // Message editing also synchronizes rawData; the visible content and linked data must be restored.
    expect(data.session.messages).toEqual(before.session.messages);
    expect(data.markers).toEqual(before.markers);
    expect(data.favorites).toEqual(before.favorites);
    expect(data.settings.regexRules).toEqual(before.settings.regexRules);
  });

  it.each(transitions)(
    'rejects the retained callback after %s changes, including after returning', async transition => {
      if (transition === 'session') scope.storyId = undefined;
      const originalScope = { ...scope };
      await act(async () => render());
      const undo = await perform(operation);
      const edited = structuredClone(data);
      writes.mockClear();
      await leaveScope(transition);
      expect(toasts.filter(item => item.open)).toEqual([]);
      await act(async () => undo());
      expect(writes).not.toHaveBeenCalled();
      data = fixture('target');
      if (transition === 'session') data.session.id = 'target-session';
      await act(async () => render());
      const target = structuredClone(data);
      const storedSettings = localStorage.getItem('st-beautifier-settings');
      writes.mockClear();
      await act(async () => undo());
      expect(writes).not.toHaveBeenCalled();
      expect(data).toEqual(target);
      expect(localStorage.getItem('st-beautifier-settings')).toBe(storedSettings);

      // Returning to the old identity / unlocking editing must never revive an old undo.
      scope = originalScope;
      data = edited;
      if (transition === 'vault') await act(async () => setActiveVault(initialVault));
      await act(async () => render());
      await act(async () => undo());
      expect(writes).not.toHaveBeenCalled();
      expect(data).toEqual(edited);
    },
  );
});

describe('undo toast ownership', () => {
  it.each(transitions)('keeps an unrelated toast open when the old scope leaves via %s', async transition => {
    await act(async () => render());
    const undo = await perform('delete');
    let unrelatedId: string;
    await act(async () => { unrelatedId = toast({ title: '合成其他组件提示' }).id; });
    await leaveScope(transition);
    expect(toasts).toEqual([expect.objectContaining({ id: unrelatedId!, open: true })]);
    const before = structuredClone(data);
    writes.mockClear();
    await act(async () => undo());
    expect(writes).not.toHaveBeenCalled();
    expect(data).toEqual(before);
    expect(toasts[0].open).toBe(true);
  });

  it('allows a new undo after a vault round trip without reviving the old callback', async () => {
    await act(async () => render());
    const oldUndo = await perform('edit');
    await leaveScope('vault');
    await act(async () => setActiveVault(initialVault));
    data = fixture('returned');
    await act(async () => render());
    const newUndo = await perform('delete');
    const newToastId = toasts[0].id;
    const before = structuredClone(data);
    writes.mockClear();
    await act(async () => oldUndo());
    expect(writes).not.toHaveBeenCalled();
    expect(data).toEqual(before);
    expect(toasts).toEqual([expect.objectContaining({ id: newToastId, open: true })]);
    await act(async () => newUndo());
    expect(data.session.messages).toEqual(fixture('returned').session.messages);
    expect(data.markers).toEqual(fixture('returned').markers);
    expect(data.favorites).toEqual(fixture('returned').favorites);
  });

  it('checks the epoch even before its own vault listener runs', async () => {
    let undo = () => {};
    const unsubscribe = subscribeActiveVault(() => undo());
    try {
      await act(async () => render());
      undo = await perform('regex');
      const before = structuredClone(data);
      const storedSettings = localStorage.getItem('st-beautifier-settings');
      writes.mockClear();
      await leaveScope('vault');
      expect(writes).not.toHaveBeenCalled();
      expect(data).toEqual(before);
      expect(localStorage.getItem('st-beautifier-settings')).toBe(storedSettings);
    } finally {
      unsubscribe();
    }
  });

  it('closes only the old toast if its factory switches vault and creates a new scope toast', async () => {
    let showUndoToast!: ReturnType<typeof useChatUndoScope>;
    function Harness() {
      showUndoToast = useChatUndoScope({ sessionId: 'shared-session-id' });
      return null;
    }
    await act(async () => root.render(<StrictMode><ToastObserver /><Harness /></StrictMode>));
    const oldWrite = vi.fn();
    const newWrite = vi.fn();
    let oldUndo!: () => void;
    let newUndo!: () => void;
    let newToastId!: string;
    await act(async () => {
      showUndoToast(guard => {
        oldUndo = guard(oldWrite);
        const oldToast = toast({ title: '合成旧撤销' });
        setActiveVault(createVault(createMemFs()));
        showUndoToast(nextGuard => {
          newUndo = nextGuard(newWrite);
          const next = toast({ title: '合成新撤销' });
          newToastId = next.id;
          return next;
        });
        return oldToast;
      });
    });
    expect(toasts).toEqual([expect.objectContaining({ id: newToastId, open: true })]);
    oldUndo();
    newUndo();
    expect(oldWrite).not.toHaveBeenCalled();
    expect(newWrite).toHaveBeenCalledOnce();
    await act(async () => root.render(<StrictMode><ToastObserver /></StrictMode>));
    // The factory path must register the new toast for its own later invalidation.
    expect(toasts.filter(item => item.open)).toEqual([]);
    newUndo();
    expect(newWrite).toHaveBeenCalledOnce();
  });
});
