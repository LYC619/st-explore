import { act, forwardRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ArchiveStory } from '@/types/archive';
import type { ChatMessage, ChatSession } from '@/types/chat';

const mocks = vi.hoisted(() => ({
  getArchiveStory: vi.fn(),
  getAllArchiveStories: vi.fn().mockResolvedValue([]),
  updateArchiveStory: vi.fn().mockResolvedValue(undefined),
  toast: vi.fn(() => ({ id: 'synthetic-toast', dismiss: vi.fn(), update: vi.fn() })),
  stubWorkbench: false,
  edit: undefined as undefined | ((next: ChatSession) => void),
}));

vi.mock('@/hooks/use-toast', () => ({ useToast: () => ({ toast: mocks.toast }), toast: mocks.toast }));
vi.mock('@/components/AppLayout', () => ({
  AppLayout: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('@/components/GuidedTour', () => ({ GuidedTour: () => null }));
vi.mock('@/lib/archive-db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/archive-db')>()),
  getArchiveStory: mocks.getArchiveStory,
  getAllArchiveStories: mocks.getAllArchiveStories,
  updateArchiveStory: mocks.updateArchiveStory,
  saveArchiveStory: vi.fn().mockResolvedValue(undefined),
  deleteArchiveStory: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/archive-index', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/archive-index')>()),
  listStoryIndex: async () => (await mocks.getAllArchiveStories()).map(({ session, branches, ...rest }: ArchiveStory) => ({
    ...rest,
    floorCount: session.messages.length,
    branchIndex: branches?.map(({ id, name }) => ({ id, name })),
  })),
}));
vi.mock('@/components/chat/ChatWorkbench', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/chat/ChatWorkbench')>();
  return {
    ...actual,
    ChatWorkbench: forwardRef<import('@/components/chat/ChatWorkbench').ChatWorkbenchHandle, React.ComponentProps<typeof actual.ChatWorkbench>>(function WrappedWorkbench(props, ref) {
      if (mocks.stubWorkbench) {
        mocks.edit = props.onSessionChange;
        return null;
      }
      return <actual.ChatWorkbench {...props} ref={ref} />;
    }),
  };
});

import Index from '@/pages/Index';
import { setEditorStoryId } from '@/lib/editor-story-context';
import { setTourCompleted } from '@/lib/tour-steps';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class ResizeObserverStub {
  constructor(private readonly callback: ResizeObserverCallback) {}
  observe(target: Element) {
    this.callback(
      [{ target, contentRect: target.getBoundingClientRect() } as unknown as ResizeObserverEntry],
      this as unknown as ResizeObserver,
    );
  }
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal('ResizeObserver', ResizeObserverStub);
Element.prototype.hasPointerCapture = () => false;
Element.prototype.setPointerCapture = () => {};
Element.prototype.releasePointerCapture = () => {};
Element.prototype.scrollIntoView = () => {};

let container: HTMLDivElement;
let root: Root;

function mkMessages(count: number): ChatMessage[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `m${i}`,
    role: i % 2 === 0 ? 'assistant' : 'user',
    content: `第 ${i + 1} 楼`,
  })) as ChatMessage[];
}

function mkStory(id: string, messageCount: number, over: Partial<ArchiveStory> = {}): ArchiveStory {
  return {
    id,
    title: `故事${id}`,
    session: {
      id: `sess_${id}`,
      title: `故事${id}`,
      messages: mkMessages(messageCount),
      character: { name: '角色' },
      user: { name: '用户' },
      createdAt: 1000,
    },
    markers: [],
    favorites: [],
    meta: { modelsUsed: [], playTimeMs: null },
    createdAt: 1000,
    updatedAt: 2000,
    ...over,
  } as unknown as ArchiveStory;
}

function LocationProbe() {
  const location = useLocation();
  return <span data-testid="loc">{location.pathname}{location.search}</span>;
}

async function renderChat(entry = '/chat') {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/chat" element={<><Index /><LocationProbe /></>} />
        </Routes>
      </MemoryRouter>,
    );
  });
  await act(async () => { await Promise.resolve(); });
}

function messageCountLabel(): string {
  const text = container.textContent ?? '';
  return text.match(/共\s*(\d+)\s*楼/)?.[1] ?? '';
}

const locationText = () => container.querySelector('[data-testid="loc"]')?.textContent ?? '';
const click = async (el: Element | null | undefined) => {
  await act(async () => { (el as HTMLElement | undefined)?.click(); });
};
function storyRow(title: string): HTMLElement | null {
  return Array.from(container.querySelectorAll('div'))
    .filter((el) => el.textContent?.includes(title) && el.querySelector('p'))
    .sort((a, b) => a.querySelectorAll('*').length - b.querySelectorAll('*').length)[0] as HTMLElement ?? null;
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  mocks.stubWorkbench = false;
  mocks.edit = undefined;
  mocks.getArchiveStory.mockReset();
  mocks.getAllArchiveStories.mockReset().mockResolvedValue([]);
  mocks.updateArchiveStory.mockReset().mockResolvedValue(undefined);
  mocks.toast.mockClear();
  setTourCompleted('home');
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('切换故事时的数据来源', () => {
  it('用库内最新数据 hydrate，而不是列表里的陈旧快照', async () => {
    const stale = mkStory('s1', 2);
    const fresh = mkStory('s1', 5);
    mocks.getAllArchiveStories.mockResolvedValue([stale]);
    mocks.getArchiveStory.mockResolvedValueOnce(null).mockResolvedValue(fresh);
    await renderChat('/chat?storyId=s1');
    expect(messageCountLabel()).toBe('');

    await click(storyRow('故事s1'));
    await act(async () => { await Promise.resolve(); });
    expect(mocks.getArchiveStory).toHaveBeenCalledWith('s1');
    expect(messageCountLabel()).toBe('5');
  });

  it('库内读不到时中止切换并明确报错，不拿陈旧快照顶替', async () => {
    mocks.getAllArchiveStories.mockResolvedValue([mkStory('s1', 2)]);
    mocks.getArchiveStory.mockResolvedValue(null);
    await renderChat();

    await click(storyRow('故事s1'));
    await act(async () => { await Promise.resolve(); });
    expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({ title: '故事读取失败，已取消切换', variant: 'destructive' }));
    expect(messageCountLabel()).toBe('');
  });

  it('库内读取抛错时同样中止，不把异常吞掉', async () => {
    mocks.getAllArchiveStories.mockResolvedValue([mkStory('s1', 2)]);
    mocks.getArchiveStory.mockRejectedValue(new Error('IndexedDB 挂了'));
    await renderChat();

    await click(storyRow('故事s1'));
    await act(async () => { await Promise.resolve(); });
    expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({ title: '故事读取失败，已取消切换', variant: 'destructive' }));
    expect(messageCountLabel()).toBe('');
  });
});

describe('当前故事的解析优先级与重置', () => {
  it('从聊天返回时按 branch 载入分支，并且仅打开页面不会重写快照', async () => {
    const story = mkStory('s1', 2);
    story.branches = [{ id: 'b1', name: '分支', session: { ...story.session, messages: mkMessages(5) }, markers: [], favorites: [], createdAt: 1000, updatedAt: 2000 }];
    mocks.getArchiveStory.mockResolvedValue(story);
    await renderChat('/chat?storyId=s1&branch=b1');
    expect(messageCountLabel()).toBe('5');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 850)); });
    expect(mocks.updateArchiveStory).not.toHaveBeenCalled();
  });

  it('显式 storyId 优先于记忆里的当前故事', async () => {
    setEditorStoryId('remembered');
    mocks.getArchiveStory.mockImplementation(async (id: string) => (id === 'explicit' ? mkStory('explicit', 4) : mkStory('remembered', 9)));
    await renderChat('/chat?storyId=explicit');
    expect(mocks.getArchiveStory).toHaveBeenCalledWith('explicit');
    expect(messageCountLabel()).toBe('4');
  });

  it('没有显式 storyId 时用记忆里的当前故事', async () => {
    setEditorStoryId('remembered');
    mocks.getArchiveStory.mockImplementation(async (id: string) => (id === 'remembered' ? mkStory('remembered', 9) : null));
    await renderChat('/chat');
    expect(mocks.getArchiveStory).toHaveBeenCalledWith('remembered');
    expect(messageCountLabel()).toBe('9');
  });

  it('记忆指向的故事已被删除时清掉指针，回到空态', async () => {
    setEditorStoryId('gone');
    mocks.getArchiveStory.mockResolvedValue(null);
    await renderChat('/chat');
    expect(messageCountLabel()).toBe('');
    expect(localStorage.getItem('ste-current-editor-story-id')).toBeNull();
  });

  it('最近故事栏只在空态出现，打开故事后让位给工作台', async () => {
    const story = mkStory('s1', 3);
    mocks.getAllArchiveStories.mockResolvedValue([story]);
    mocks.getArchiveStory.mockResolvedValue(story);

    await renderChat();
    expect(container.querySelector('[aria-label="最近故事"]')).not.toBeNull();
    await click(storyRow('故事s1'));
    await act(async () => { await Promise.resolve(); });
    expect(messageCountLabel()).toBe('3');
    expect(container.querySelector('[aria-label="最近故事"]')).toBeNull();
  });

  it('重置会话把显式 storyId 从路由上清掉，刷新不会复活', async () => {
    const story = mkStory('s1', 3);
    mocks.getAllArchiveStories.mockResolvedValue([story]);
    mocks.getArchiveStory.mockResolvedValue(story);
    await renderChat('/chat?storyId=s1');
    expect(messageCountLabel()).toBe('3');

    await click(Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === '导入'));
    await click(Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.trim() === '确认'));
    expect(locationText()).toBe('/chat');
    expect(messageCountLabel()).toBe('');
    expect(localStorage.getItem('ste-current-editor-story-id')).toBeNull();
  });
});

describe('聊天处理页自动保存队列与并发保护', () => {
  it('serializes delayed autosaves and rejects a genuine concurrent reply without overwriting it', async () => {
    vi.useFakeTimers();
    mocks.stubWorkbench = true;
    const initial: ChatSession = {
      id: 's', title: 'test', messages: [{ id: 'm', role: 'assistant', content: 'initial' }],
      user: { name: 'u' }, character: { name: 'c' }, createdAt: 1,
    };
    let story = { id: 'story', title: 'test', session: initial, markers: [], favorites: [], createdAt: 1, updatedAt: 1 } as unknown as ArchiveStory;
    mocks.getArchiveStory.mockImplementation(async () => story);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let first = true;
    mocks.updateArchiveStory.mockImplementation(async (_id: string, update: (s: ArchiveStory) => Partial<ArchiveStory>) => {
      if (first) {
        first = false;
        await gate;
      }
      story = { ...story, ...update(story) };
      return story;
    });
    const edited = (text: string) => ({ ...initial, messages: [{ ...initial.messages[0], content: text }] });

    await act(async () => root.render(<MemoryRouter initialEntries={['/chat?storyId=story']}><Index /></MemoryRouter>));
    await act(async () => mocks.edit!(edited('first')));
    await act(async () => { await vi.advanceTimersByTimeAsync(850); });
    await act(async () => mocks.edit!(edited('second')));
    await act(async () => { await vi.advanceTimersByTimeAsync(850); });
    expect(mocks.updateArchiveStory).toHaveBeenCalledTimes(1);
    await act(async () => release());
    expect(mocks.updateArchiveStory).toHaveBeenCalledTimes(2);
    expect(story.session.messages[0].content).toBe('second');
    expect(mocks.toast).not.toHaveBeenCalled();

    story = { ...story, session: edited('background reply') };
    await act(async () => mocks.edit!(edited('stale editor')));
    await act(async () => { await vi.advanceTimersByTimeAsync(850); });
    expect(story.session.messages[0].content).toBe('background reply');
    expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({ title: '聊天处理内容尚未保存' }));
  });
});
