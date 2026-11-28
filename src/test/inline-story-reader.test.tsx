import { act, createRef, forwardRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ArchiveStory } from '@/types/archive';
import { setActiveVault } from '@/lib/vault/active';

const state = vi.hoisted(() => ({
  story: null as ArchiveStory | null,
  stubChildren: false,
  floor: undefined as undefined | ((n: number) => void),
  initialFloors: [] as (number | undefined)[],
  toast: vi.fn(),
  read: vi.fn(),
  update: vi.fn(),
}));

vi.mock('@/lib/archive-db', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/archive-db')>()),
  getArchiveStory: state.read,
  updateArchiveStory: state.update,
}));
vi.mock('@/hooks/use-toast', () => ({ useToast: () => ({ toast: state.toast }) }));
vi.mock('@/components/chat/EditorToolbar', () => ({ EditorToolbar: () => null }));
vi.mock('@/components/chat/ChapterMarkerDialog', () => ({ ChapterMarkerDialog: () => null }));
vi.mock('@/components/chat/MessageEditDialog', () => ({ MessageEditDialog: () => null }));
vi.mock('@/components/chat/RegexSidebar', () => ({ RegexSidebar: () => null }));
vi.mock('@/components/chat/SettingsPanel', () => ({ SettingsPanel: () => null }));

vi.mock('@/components/chat/ChatWorkbench', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/chat/ChatWorkbench')>();
  return {
    ...actual,
    ChatWorkbench: forwardRef<import('@/components/chat/ChatWorkbench').ChatWorkbenchHandle, React.ComponentProps<typeof actual.ChatWorkbench>>(function WrappedChatWorkbench(props, ref) {
      useState(() => {
        if (state.stubChildren) state.initialFloors.push(props.initialFloor);
        return props.initialFloor;
      });
      if (state.stubChildren) {
        state.floor = props.onFloorChange;
        return <><p>阅读器正文</p>{props.toolbarExtras}</>;
      }
      return <actual.ChatWorkbench {...props} ref={ref} />;
    }),
  };
});

vi.mock('@/components/reader/NovelView', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/reader/NovelView')>();
  return {
    ...actual,
    default: function WrappedNovelView(props: React.ComponentProps<typeof actual.default>) {
      if (state.stubChildren) {
        return <button onClick={props.onClose}>关闭小说</button>;
      }
      return <actual.default {...props} />;
    },
  };
});

import { InlineStoryReader, type InlineStoryReaderHandle } from '@/components/character/InlineStoryReader';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HEADER_HEIGHT = 40;
const TOOLBAR_HEIGHT = 48;
const CHROME_GAP = 8;

const rect = (height: number): DOMRect => ({
  top: 0, height, bottom: height, left: 0, right: 800, width: 800, x: 0, y: 0, toJSON: () => ({}),
}) as DOMRect;

class ResizeObserverStub {
  constructor(private readonly callback: ResizeObserverCallback) {}
  observe(target: Element) {
    const box = target.getBoundingClientRect();
    this.callback(
      [{ target, contentRect: box, borderBoxSize: [{ inlineSize: box.width, blockSize: box.height }] } as unknown as ResizeObserverEntry],
      this as unknown as ResizeObserver,
    );
  }
  unobserve() {}
  disconnect() {}
}

describe('内嵌阅读器的置顶层叠与内嵌小说视图', () => {
  let container: HTMLDivElement;
  let root: Root;

  const makeStory = (): ArchiveStory => ({
    id: 'story-1',
    title: '内嵌阅读的故事',
    session: {
      id: 's1', title: '内嵌阅读的故事', createdAt: 1,
      character: { name: '角色' }, user: { name: '用户' },
      messages: Array.from({ length: 4 }, (_, i) => ({ id: `m${i}`, role: i % 2 ? 'user' : 'assistant', content: `第 ${i} 楼正文` })),
    },
    markers: [],
    favorites: [],
    meta: { modelsUsed: [], playTimeMs: null },
    createdAt: 1,
    updatedAt: 1,
  } as unknown as ArchiveStory);

  async function renderReal() {
    await act(async () => {
      root.render(
        <InlineStoryReader
          storyId="story-1"
          stories={[state.story!]}
          onSwitchStory={vi.fn()}
          onBack={vi.fn()}
          onOpenEditor={vi.fn()}
        />,
      );
    });
    await act(async () => { await Promise.resolve(); });
  }

  const navBar = () => container.querySelector<HTMLElement>('[aria-label="上一楼"]')?.closest<HTMLElement>('div[style]');
  const button = (label: string) => {
    const found = Array.from(container.querySelectorAll('button')).find((el) => el.textContent?.includes(label));
    if (!found) throw new Error(`找不到「${label}」`);
    return found;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    state.stubChildren = false;
    state.story = makeStory();
    state.read.mockImplementation(async () => state.story);
    state.update.mockImplementation(async () => state.story);
    vi.stubGlobal('ResizeObserver', ResizeObserverStub);
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const el = this as HTMLElement;
      if (el.hasAttribute('data-reader-header')) return rect(HEADER_HEIGHT);
      if (el.hasAttribute('data-chat-toolbar')) return rect(TOOLBAR_HEIGHT);
      return rect(0);
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('shows readable story while view stamp awaits disk, and flushes before leaving', async () => {
    let finish!: (value: ArchiveStory) => void;
    state.update.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const back = vi.fn();
    try {
      await act(async () => {
        root.render(<InlineStoryReader storyId="story-1" stories={[state.story!]} onSwitchStory={vi.fn()} onBack={back} onOpenEditor={vi.fn()} />);
      });
      expect(container.querySelector('[data-chat-preview-shell]')).not.toBeNull();
      await act(async () => { container.querySelector<HTMLButtonElement>('[aria-label="返回故事列表"]')!.click(); });
      expect(back).not.toHaveBeenCalled();
      await act(async () => { finish(state.story!); });
      expect(back).toHaveBeenCalledOnce();
    } finally {
      await act(async () => { finish?.(state.story!); });
    }
  });

  it('跳转条落在阅读顶栏与工具栏之下，用的都是实测高度', async () => {
    await renderReal();
    expect(container.querySelector('[data-reader-header]')).not.toBeNull();
    expect(navBar()!.style.top).toBe(`${HEADER_HEIGHT + TOOLBAR_HEIGHT + CHROME_GAP}px`);
  });

  it('小说视图就地替换正文、保留阅读顶栏且不 fixed 铺满视口，退出回到聊天正文', async () => {
    await renderReal();
    expect(container.querySelector('[data-chat-preview-shell]')).not.toBeNull();

    await act(async () => { button('小说视图').click(); });
    expect(container.querySelector('[data-novel-spread="true"]')).not.toBeNull();
    expect(container.querySelector('[data-chat-preview-shell]')).toBeNull();

    const novelRoot = container.querySelector('[data-novel-surface]')!.parentElement!;
    expect(novelRoot.className).not.toContain('fixed');
    expect(container.textContent).toContain('在编辑器中打开');

    const close = container.querySelector<HTMLElement>('[aria-label="退出小说视图"]');
    await act(async () => { close?.click(); });
    expect(container.querySelector('[data-chat-preview-shell]')).not.toBeNull();
    expect(container.querySelector('[data-novel-spread="true"]')).toBeNull();
  });
});

describe('InlineStoryReader progress save, retry & continue-chat guards', () => {
  let host: HTMLDivElement;
  let root: Root;
  const story = {
    id: 'reader-s',
    title: '故事',
    session: { messages: [], character: { name: 'a' }, user: { name: 'u' } },
    markers: [],
    meta: { modelsUsed: [], playTimeMs: null },
    createdAt: 1,
    updatedAt: 1,
  } as unknown as ArchiveStory;
  const ref = createRef<InlineStoryReaderHandle>();

  async function renderReader(restoreFloor = true, onOpenChat?: (id: string, branchId: string | null) => void, initialBranchId?: string) {
    await act(async () => root.render(
      <InlineStoryReader
        ref={ref}
        storyId={story.id}
        stories={[story]}
        onBack={() => {}}
        onSwitchStory={() => {}}
        onOpenEditor={() => {}}
        onOpenChat={onOpenChat}
        initialBranchId={initialBranchId}
        restoreFloor={restoreFloor}
      />,
    ));
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    state.stubChildren = true;
    state.initialFloors = [];
    state.read.mockResolvedValue(story);
    state.update.mockImplementation(async (_id: string, updater: (s: ArchiveStory) => ArchiveStory | Promise<ArchiveStory>) => ({
      ...story,
      ...await updater(story),
    }));
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it('exposes pending progress save and rejects rather than approving a failed transition', async () => {
    await renderReader();
    await act(async () => state.floor!(7));
    state.update.mockRejectedValueOnce(new Error('只读目录'));
    await expect(ref.current!.flushPendingSave()).rejects.toThrow('只读目录');
    await ref.current!.flushPendingSave();
    expect(state.update).toHaveBeenLastCalledWith(story.id, expect.any(Function));
    expect(await state.update.mock.calls.at(-1)![1](story)).toMatchObject({ lastFloor: 7 });
  });

  it('distinguishes a failed body read from a missing story and permits retry', async () => {
    state.read.mockRejectedValueOnce(new Error('读取失败'));
    await renderReader();
    expect(host).toHaveTextContent('读取故事失败');
    expect(host).not.toHaveTextContent('找不到该故事');
    const retry = [...host.querySelectorAll('button')].find((b) => b.textContent === '重试读取故事');
    expect(retry).toBeTruthy();
    await act(async () => retry!.click());
    expect(host).toHaveTextContent('阅读器正文');
  });

  it('does not flush old progress into a newly active vault', async () => {
    await renderReader();
    await act(async () => state.floor!(5));
    state.update.mockClear();
    setActiveVault(null);
    await expect(ref.current!.flushPendingSave()).rejects.toThrow('文件库已切换');
    expect(state.update).not.toHaveBeenCalled();
  });

  it('suppresses floor restoration only for the initial pixel-restored mount', async () => {
    const saved = { ...story, lastFloor: 7 };
    state.read.mockResolvedValue(saved);
    state.update.mockImplementation(async (_id: string, updater: (s: ArchiveStory) => ArchiveStory | Promise<ArchiveStory>) => ({
      ...saved,
      ...await updater(saved),
    }));
    await renderReader(false);
    expect(state.initialFloors).toEqual([undefined]);
    await act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === '小说视图')!.click());
    await act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent === '关闭小说')!.click());
    expect(state.initialFloors).toEqual([undefined, 7]);
  });

  it.each([null, 'alt'])('continues the current %s line only after pending reading changes save successfully', async (branchId) => {
    const saved = {
      ...story,
      branches: [{ id: 'alt', name: '另一条路', session: story.session, markers: [], createdAt: 1, updatedAt: 1 }],
    } as ArchiveStory;
    state.read.mockResolvedValue(saved);
    state.update.mockImplementation(async (_id: string, updater: (s: ArchiveStory) => ArchiveStory | Promise<ArchiveStory>) => ({
      ...saved,
      ...await updater(saved),
    }));
    const openChat = vi.fn();
    await renderReader(true, openChat, branchId ?? undefined);
    await act(async () => state.floor!(5));
    const continueButton = host.querySelector<HTMLButtonElement>('[aria-label="继续聊天"]');
    expect(continueButton).not.toBeNull();
    state.update.mockRejectedValueOnce(new Error('只读目录'));
    await act(async () => continueButton!.click());
    expect(openChat).not.toHaveBeenCalled();
    expect(state.toast).toHaveBeenCalledWith(expect.objectContaining({ title: '故事尚未保存，已取消离开' }));

    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    state.update.mockImplementationOnce(async (_id: string, updater: (s: ArchiveStory) => ArchiveStory | Promise<ArchiveStory>) => {
      await gate;
      return { ...saved, ...await updater(saved) };
    });
    await act(async () => continueButton!.click());
    expect(openChat).not.toHaveBeenCalled();
    await act(async () => finish());
    expect(openChat).toHaveBeenCalledExactlyOnceWith(story.id, branchId);
  });
});
