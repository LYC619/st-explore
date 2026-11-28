import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useWorldBookDraftState } from '@/hooks/use-worldbook-draft-state';
import { loadWbSession, useRestoredWbSession, useWorldbookSession } from '@/hooks/use-worldbook-session';
import { useWorldbookAutosave } from '@/hooks/use-worldbook-autosave';
import { setActiveVault } from '@/lib/vault/active';
import { DEFAULT_ENTRY, type WorldBook } from '@/types/worldbook';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('useWorldBookDraftState', () => {
  let container: HTMLDivElement;
  let root: Root;
  let current: ReturnType<typeof useWorldBookDraftState>;

  function HookHarness({ initial }: { initial: WorldBook | null }) {
    current = useWorldBookDraftState(initial);
    return null;
  }
  const renderDraftState = (initial: WorldBook | null) => {
    act(() => root.render(<HookHarness initial={initial} />));
  };
  const makeWorldBook = (title: string): WorldBook => ({ entries: {}, originalData: { title } });

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('keeps an asynchronous hydration clean and marks an immutable user edit dirty', () => {
    const hydrated = makeWorldBook('异步恢复');
    renderDraftState(null);
    expect(current.isDirty).toBe(false);
    act(() => current.hydrateWorldbook(hydrated));
    expect(current.worldbook).toBe(hydrated);
    expect(current.isDirty).toBe(false);

    act(() => {
      current.setWorldbook((wb) => (wb ? { ...wb, originalData: { title: '用户修改' } } : wb));
    });
    expect(current.worldbook?.originalData).toEqual({ title: '用户修改' });
    expect(current.isDirty).toBe(true);
  });

  it('resets clean baseline after switching assets and saving, without marking in-flight edits clean', () => {
    const first = makeWorldBook('第一本');
    const second = makeWorldBook('第二本');
    renderDraftState(first);
    act(() => { current.setWorldbook((wb) => (wb ? { ...wb, originalData: { title: '未保存修改' } } : wb)); });
    expect(current.isDirty).toBe(true);

    act(() => current.hydrateWorldbook(second));
    expect(current.worldbook).toBe(second);
    expect(current.isDirty).toBe(false);

    act(() => { current.setWorldbook((wb) => (wb ? { ...wb, originalData: { title: '开始保存的版本' } } : wb)); });
    const savedSnapshot = current.worldbook;
    act(() => { current.setWorldbook((wb) => (wb ? { ...wb, originalData: { title: '保存期间的新修改' } } : wb)); });
    act(() => current.markWorldbookClean(savedSnapshot));
    expect(current.worldbook?.originalData).toEqual({ title: '保存期间的新修改' });
    expect(current.isDirty).toBe(true);

    const latest = current.worldbook;
    act(() => current.markWorldbookClean(latest));
    expect(current.isDirty).toBe(false);
  });
});

describe('世界书会话暂存的写入时机', () => {
  let container: HTMLDivElement;
  let root: Root;
  let setBook: (wb: WorldBook | null) => void;
  const mkBook = (comment: string): WorldBook => ({ entries: { '0': { ...DEFAULT_ENTRY, uid: 0, comment } } });

  function Harness({ initial }: { initial: WorldBook | null }) {
    const [wb, setWb] = useState<WorldBook | null>(initial);
    setBook = setWb;
    useWorldbookSession(wb, '测试世界书', 'wb_1');
    return null;
  }
  function RestoreProbe() {
    const restored = useRestoredWbSession();
    return <span data-restored={restored?.filename ?? ''} />;
  }

  const render = async (node: React.ReactNode) => { await act(async () => { root.render(node); }); };
  const advance = async (ms: number) => { await act(async () => { vi.advanceTimersByTime(ms); }); };

  beforeEach(() => {
    vi.useFakeTimers();
    sessionStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  it('连续编辑不逐次写盘，安静下来后只落最后一版', async () => {
    await render(<Harness initial={mkBook('第一版')} />);
    expect(loadWbSession()).toBeNull();
    await act(async () => { setBook(mkBook('第二版')); });
    await advance(200);
    await act(async () => { setBook(mkBook('第三版')); });
    expect(loadWbSession()).toBeNull();
    await advance(500);
    expect(loadWbSession()?.worldbook.entries['0'].comment).toBe('第三版');
    expect(loadWbSession()?.filename).toBe('测试世界书');
    expect(loadWbSession()?.currentItemId).toBe('wb_1');
  });

  it('卸载时把未落盘的改动写出，切走再切回不丢草稿；清空时删除暂存', async () => {
    await render(<Harness initial={mkBook('草稿')} />);
    expect(loadWbSession()).toBeNull();
    await act(async () => { root.unmount(); });
    expect(loadWbSession()?.worldbook.entries['0'].comment).toBe('草稿');

    root = createRoot(container);
    await render(<RestoreProbe />);
    expect(container.querySelector('span')?.getAttribute('data-restored')).toBe('测试世界书');

    await render(<Harness initial={mkBook('有内容')} />);
    await advance(500);
    expect(loadWbSession()).not.toBeNull();
    await act(async () => { setBook(null); });
    await advance(500);
    expect(loadWbSession()).toBeNull();
  });
});

describe('useWorldbookAutosave', () => {
  let root: Root;
  let container: HTMLDivElement;
  let api: ReturnType<typeof useWorldbookAutosave<string>>;
  let value: string;
  let dirty: boolean;
  let scope: string;
  let save: ReturnType<typeof vi.fn<(value: string) => Promise<void>>>;

  function Harness() {
    api = useWorldbookAutosave({ value, dirty, enabled: true, scope, save });
    return <output>{api.status}</output>;
  }
  async function render(next = value) {
    value = next;
    await act(async () => root.render(<Harness />));
  }

  beforeEach(() => {
    vi.useFakeTimers();
    value = 'A';
    dirty = false;
    scope = 'book';
    save = vi.fn().mockResolvedValue(undefined);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  it('does not save restored content; debounces three edits into the latest snapshot', async () => {
    await render();
    await act(async () => vi.advanceTimersByTimeAsync(700));
    expect(save).not.toHaveBeenCalled();
    dirty = true;
    for (const next of ['B', 'C', 'D']) {
      await render(next);
      await act(async () => vi.advanceTimersByTimeAsync(200));
    }
    expect(save).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(600));
    expect(save.mock.calls).toEqual([['D']]);
    expect(api.status).toBe('saved');
  });

  it('serializes in-flight edits and flush waits for the newest snapshot', async () => {
    let finish!: () => void;
    save.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    dirty = true;
    await render('B');
    let pending!: Promise<void>;
    await act(async () => { pending = api.flush(); });
    await render('C');
    expect(save).toHaveBeenCalledTimes(1);
    await act(async () => { finish(); await pending; });
    expect(save.mock.calls).toEqual([['B'], ['C']]);
  });

  it('keeps draft pending on failed save for retry, and cancels queued debounce on library switch', async () => {
    save.mockRejectedValueOnce(new Error('只读'));
    dirty = true;
    await render('B');
    await act(async () => vi.advanceTimersByTimeAsync(600));
    expect(api.status).toBe('error');
    expect(api.error?.message).toBe('只读');
    await act(async () => api.flush());
    expect(save).toHaveBeenCalledTimes(2);
    expect(api.status).toBe('saved');

    save.mockClear();
    await render('E');
    setActiveVault(null);
    await act(async () => vi.advanceTimersByTimeAsync(700));
    expect(save).not.toHaveBeenCalled();
    expect(api.status).toBe('error');
  });

  it('replacement flush waits for new asset write after previous asset finishes', async () => {
    let finishOld!: () => void;
    let finishNew!: () => void;
    save.mockImplementationOnce(() => new Promise<void>((resolve) => { finishOld = resolve; }))
      .mockImplementationOnce(() => new Promise<void>((resolve) => { finishNew = resolve; }));
    dirty = true;
    await render('old');
    await act(async () => { void api.flush(); });
    scope = 'imported';
    await render('new');
    let completed = false;
    let pending!: Promise<void>;
    await act(async () => { pending = api.flush(true).then(() => { completed = true; }); });
    expect(save).toHaveBeenCalledTimes(1);
    await act(async () => finishOld());
    expect(save.mock.calls).toEqual([['old'], ['new']]);
    expect(completed).toBe(false);
    await act(async () => { finishNew(); await pending; });
    expect(completed).toBe(true);
  });
});
