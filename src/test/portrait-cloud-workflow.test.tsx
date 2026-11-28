import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import type { ArchiveCharacter } from '@/types/archive';

const api = vi.hoisted(() => ({ download: vi.fn() }));
vi.mock('@/lib/portrait-cloud', async importOriginal => ({ ...await importOriginal<object>(), downloadPortrait: api.download }));

import { processPortraitImport, type PortraitImportRequest } from '@/lib/portrait-import-parser';
import { tinyPngBytes } from './fixtures/images';
import { PortraitCloudImport } from '@/components/character/PortraitCloudImport';
import { PortraitCloudTasks } from '@/components/character/PortraitCloudTasks';
import { portraitCloudTasks, PortraitCloudTaskStore } from '@/lib/portrait-cloud-task';
import { portraitPreviewCache, PortraitPreviewCache } from '@/lib/portrait-preview-cache';
import { setPortraitAsCard, type PortraitViewItem } from '@/lib/portrait-store';
import { closeDB } from '@/lib/idb';
import { buildCharacterFromCard, getCharacter, saveCharacter } from '@/lib/archive-db';
import { createMemFs } from '@/lib/vault/fs';
import { createVault } from '@/lib/vault/vault-backend';
import { setActiveVault } from '@/lib/vault/active';
import { savePortraitImportPreferences } from '@/lib/portrait-import-preferences';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

const stores: PortraitCloudTaskStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.dispose();
  portraitCloudTasks.dismiss();
  portraitPreviewCache.clearUnused();
  setActiveVault(null);
  closeDB();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('background portrait task store and preview cache', () => {
  const links = Array.from({ length: 9 }, (_, i) => ({ name: `图片${i}`, url: `https://x.test/${i}.png` }));
  const target = { characterId: 'original', characterName: '原角色', rowId: 'row-a', rowTitle: '表情' };
  const file = new File(['png'], '立绘.png');

  function setupTask(overrides: Partial<ConstructorParameters<typeof PortraitCloudTaskStore>[0]> = {}) {
    let epoch = 1, changed = () => {};
    const saved: string[] = [];
    const store = new PortraitCloudTaskStore({
      download: async () => file,
      save: async destination => { saved.push(`${destination.characterId}/${destination.rowId}`); return { id: destination.characterId } as ArchiveCharacter; },
      getEpoch: () => epoch,
      subscribeEpoch: listener => { changed = listener; return () => {}; },
      ...overrides,
    });
    stores.push(store);
    return { store, saved, switchVault: () => { epoch++; changed(); } };
  }

  it('uses captured item rows, skips existing items, bounds 4 workers, and retries single or unfinished items', async () => {
    let fail = true; const calls: string[] = [];
    const { store, saved } = setupTask({
      download: async link => { calls.push(link.url); if (fail) throw new Error('offline'); return file; },
      checkExisting: async (_target, link) => link.url.endsWith('0.png'),
    });
    store.start(target, links.slice(0, 3).map((link, index) => ({ ...link, rowId: `row-${index}`, rowTitle: `分行${index}` })));
    await vi.waitFor(() => expect(store.getSnapshot()?.status).toBe('completed'));
    expect(store.getSnapshot()?.items.map(i => i.status)).toEqual(['skipped', 'failed', 'failed']);
    fail = false; store.retry(1);
    await vi.waitFor(() => expect(store.getSnapshot()?.status).toBe('completed'));
    expect(store.getSnapshot()?.items.map(i => i.status)).toEqual(['skipped', 'saved', 'failed']);
    expect(saved).toEqual(['original/row-1']); expect(calls).toHaveLength(3);

    const gate = deferred<void>();
    let downloads = 0;
    const bounded = setupTask({ download: async () => { downloads++; return file; }, save: async () => { await gate.promise; return { id: 'original' } as ArchiveCharacter; } });
    bounded.store.start(target, links);
    await vi.waitFor(() => expect(downloads).toBe(4));
    expect(bounded.store.getSnapshot()?.items.filter(i => i.status === 'saving')).toHaveLength(4);
    gate.resolve();
    await vi.waitFor(() => expect(bounded.store.getSnapshot()?.status).toBe('completed'));
    expect(downloads).toBe(9);
  });

  it('survives observer unmount, cancels on vault switch or manual stop, and retains saved items for retry', async () => {
    const unmountGate = deferred<File>();
    const unmounted = setupTask({ download: () => unmountGate.promise });
    const unsub = unmounted.store.subscribe(() => {});
    const mutableTarget = { ...target };
    unmounted.store.start(mutableTarget, links.slice(0, 2));
    mutableTarget.characterId = 'other'; mutableTarget.rowId = 'other-row';
    unsub();
    unmountGate.resolve(file);
    await vi.waitFor(() => expect(unmounted.store.getSnapshot()?.status).toBe('completed'));
    expect(unmounted.saved).toEqual(['original/row-a', 'original/row-a']);

    const switchGate = deferred<File>();
    const signals: AbortSignal[] = [];
    const switched = setupTask({ download: (_link, signal) => { signals.push(signal); return switchGate.promise; } });
    switched.store.start(target, links);
    switched.switchVault();
    expect(signals.every(s => s.aborted)).toBe(true);
    switchGate.resolve(file);
    await vi.waitFor(() => expect(switched.store.getSnapshot()?.status).toBe('cancelled'));
    expect(() => switched.store.retry()).toThrow(/资料库/);

    const stopGate = deferred<File>();
    let retrying = false;
    const stopped = setupTask({ download: async link => link.url === links[0].url || retrying ? file : stopGate.promise });
    stopped.store.start(target, links.slice(0, 3));
    await vi.waitFor(() => expect(stopped.store.getSnapshot()?.items[0].status).toBe('saved'));
    stopped.store.cancel();
    stopGate.resolve(file);
    await vi.waitFor(() => expect(stopped.store.getSnapshot()?.status).toBe('cancelled'));
    expect(stopped.store.getSnapshot()?.items.map(i => i.status)).toEqual(['saved', 'cancelled', 'cancelled']);
    retrying = true; stopped.store.retry();
    await vi.waitFor(() => expect(stopped.store.getSnapshot()?.status).toBe('completed'));
    expect(stopped.saved).toHaveLength(3);
  });

  it('limits thumbnail requests, reuses bytes for import, and releases object URLs', async () => {
    let active = 0, max = 0; const gates: Array<() => void> = [];
    const download = vi.fn(async (_link, signal: AbortSignal) => {
      active++; max = Math.max(max, active);
      await new Promise<void>(resolve => gates.push(resolve)); active--; signal.throwIfAborted();
      return new File(['fixture'], 'a.png', { type: 'image/png' });
    });
    const origCreate = URL.createObjectURL, origRevoke = URL.revokeObjectURL;
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn(() => 'blob:fixture') });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
    try {
      const cache = new PortraitPreviewCache(download);
      const entries = [0, 1, 2].map(index => cache.acquire({ name: 'a', url: `https://x.test/${index}.png` }));
      await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(2));
      gates.shift()!(); await entries[0].promise;
      const reused = await cache.reuse({ name: '修改名字', url: 'https://x.test/0.png' }, new AbortController().signal);
      expect(reused?.name).toBe('修改名字.png'); expect(max).toBe(2);
      entries.forEach(entry => entry.release());
      const settled = Promise.allSettled(entries.map(entry => entry.promise));
      for (const resolve of gates) resolve(); await settled;
      cache.clearUnused(); expect(URL.revokeObjectURL).toHaveBeenCalled();
      expect(cache.take({ name: 'a', url: 'https://x.test/0.png' })).toBeUndefined();
    } finally {
      Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: origCreate });
      Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: origRevoke });
    }
  });
});

describe('portrait import identity and AVIF card guard', () => {
  const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jY1kAAAAASUVORK5CYII='), c => c.charCodeAt(0));
  beforeEach(() => {
    portraitCloudTasks.dismiss();
    api.download.mockReset().mockResolvedValue(new File([bytes], '同名.png', { type: 'image/png' }));
  });

  it('persists source identity, skips duplicates across reopen, and downloads fresh bytes on forced reimport', async () => {
    const fs = createMemFs(); setActiveVault(createVault(fs));
    const card = buildCharacterFromCard({ name: '去重角色' });
    card.portraitRows = [{ id: 'one', title: '乔伊', items: [] }, { id: 'two', title: 'Andrea', items: [] }];
    await saveCharacter(card);
    const target = { characterId: card.id, characterName: card.name, rowId: 'one', rowTitle: '乔伊' };
    const link = { name: '同名', url: 'https://files.catbox.moe/abcd.png', rowId: 'two', rowTitle: 'Andrea' };
    vi.stubGlobal('URL', class extends URL { static createObjectURL() { return 'blob:preview'; } static revokeObjectURL() {} });
    const preview = portraitPreviewCache.acquire(link);
    try {
      await preview.promise;
      portraitCloudTasks.start(target, [link]);
      await vi.waitFor(() => expect(portraitCloudTasks.getSnapshot()?.status).toBe('completed'));
      const saved = (await getCharacter(card.id))!;
      const originalSha = saved.portraitRows![1].items[0].importSource!.sha256;
      expect(saved.portraitRows?.[1].items[0]).toMatchObject({ importSource: { url: link.url, file: 'abcd.png' } });
      expect(api.download).toHaveBeenCalledTimes(1);

      setActiveVault(createVault(fs));
      portraitCloudTasks.start(target, [link]);
      await vi.waitFor(() => expect(portraitCloudTasks.getSnapshot()?.status).toBe('completed'));
      expect(portraitCloudTasks.getSnapshot()?.items[0].status).toBe('skipped');
      expect(api.download).toHaveBeenCalledTimes(1);

      api.download.mockResolvedValue(new File([bytes, new Uint8Array([0])], '更新.png', { type: 'image/png' }));
      portraitCloudTasks.start(target, [{ ...link, force: true }]);
      await vi.waitFor(() => expect(portraitCloudTasks.getSnapshot()?.status).toBe('completed'));
      const items = (await getCharacter(card.id))!.portraitRows![1].items;
      expect(items).toHaveLength(2);
      expect(items[1].importSource!.sha256).not.toBe(originalSha);
      expect(api.download).toHaveBeenCalledTimes(2);
    } finally { preview.release(); }
  });

  it('explains an AVIF decoder limitation without pretending the bytes are PNG', async () => {
    setActiveVault(null);
    const card = buildCharacterFromCard({ name: '格式回归' });
    vi.stubGlobal('Image', class { src = ''; decode() { return Promise.reject(new Error('unsupported decoder')); } });
    await expect(setPortraitAsCard(card, { dataBase64: 'AAAAFGZ0eXBhdmlmAAAAAG1pZjE=', mime: 'image/avif' } as PortraitViewItem)).rejects.toThrow(/AVIF.*解码|解码.*AVIF/);
  });
});

describe('portrait cloud import UI workflow', () => {
  class PreviewWorker {
    onmessage?: (message: { data: { result: ReturnType<typeof processPortraitImport> } }) => void;
    postMessage(request: PortraitImportRequest) {
      queueMicrotask(() => this.onmessage?.({ data: { result: processPortraitImport(request) } }));
    }
    terminate() {}
  }
  let root: Root, host: HTMLDivElement;
  const character = { id: 'cloud-ui', name: '奏枝', tags: [], card: { name: '奏枝' }, status: '未开始', createdAt: 1, updatedAt: 1, portraitRows: [{ id: 'expressions', title: '表情', items: [] }] } as ArchiveCharacter;
  async function click(label: string) {
    const button = [...document.querySelectorAll('button')].find(item => item.textContent?.trim() === label || item.getAttribute('aria-label') === label)!;
    expect(button, label).toBeTruthy();
    await act(async () => button.click());
  }

  beforeEach(async () => {
    closeDB(); globalThis.indexedDB = new IDBFactory(); setActiveVault(null); portraitCloudTasks.dismiss();
    localStorage.clear();
    vi.stubGlobal('Worker', PreviewWorker);
    host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    await saveCharacter(character);
  });
  afterEach(async () => {
    await act(async () => { root.unmount(); });
    host.remove();
  });

  it('keeps target row and download alive after closing popup and navigating away, and rejects deleted target rows', async () => {
    let finish!: (file: File) => void;
    api.download.mockImplementation((_link, signal: AbortSignal) => {
      expect(signal.aborted).toBe(false);
      return new Promise<File>(resolve => { finish = resolve; });
    });
    await act(async () => root.render(<MemoryRouter><PortraitCloudImport character={character} /><PortraitCloudTasks /></MemoryRouter>));
    await click('从图床导入');
    const source = document.querySelector<HTMLTextAreaElement>('[aria-label="名称或世界书片段"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(source, '奏枝 开心：立绘abc123.png');
      source.dispatchEvent(new Event('input', { bubbles: true }));
      const row = document.querySelector<HTMLSelectElement>('[aria-label="保存到分行"]')!;
      row.value = 'expressions'; row.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)); });
    await click('导入所选（1）');
    await click('Close');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => root.render(<MemoryRouter><p>其他模块</p><PortraitCloudTasks /></MemoryRouter>));
    expect(document.querySelector('[aria-label="立绘下载任务"]')).toHaveTextContent('表情');
    await act(async () => finish(new File([tinyPngBytes()], '奏枝 开心.png', { type: 'image/png' })));
    await act(async () => { await vi.waitFor(() => expect(portraitCloudTasks.getSnapshot()?.status).toBe('completed')); });
    expect((await getCharacter(character.id))?.portraitRows?.[0].items.map(i => i.name)).toEqual(['奏枝 开心.png']);

    api.download.mockResolvedValue(new File(['png'], 'image.png', { type: 'image/png' }));
    portraitCloudTasks.start({ characterId: character.id, characterName: character.name, rowId: 'deleted-row', rowTitle: '已删分行' }, [{ name: 'image', url: 'https://x.test/a.png' }]);
    await vi.waitFor(() => expect(portraitCloudTasks.getSnapshot()?.status).toBe('completed'));
    expect(portraitCloudTasks.getSnapshot()?.items[0]).toMatchObject({ status: 'failed', error: '图片保存失败或目标分行已删除' });
  });

  it('advanced endpoint URLs remain selectable after correcting URL and import real image bytes', async () => {
    const original = await vi.importActual<typeof import('@/lib/portrait-cloud')>('@/lib/portrait-cloud');
    api.download.mockImplementation(original.downloadPortrait);
    const fetcher = vi.fn(async () => new Response(tinyPngBytes(), { headers: { 'content-type': 'image/png' } }));
    vi.stubGlobal('fetch', fetcher);
    savePortraitImportPreferences({ version: 1, mode: 'advanced', pattern: '^([^:]+): (.+)$', template: 'https://image.example/render?id=$2', host: 'https://image.example/', encode: true });
    await act(async () => root.render(<MemoryRouter><PortraitCloudImport character={character} /></MemoryRouter>));
    await click('从图床导入');
    const source = document.querySelector<HTMLTextAreaElement>('[aria-label="名称或世界书片段"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(source, 'Alice: first');
      source.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)); });
    const input = document.querySelector<HTMLInputElement>('[aria-label="第 1 行链接或文件码"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'https://image.example/render?id=corrected');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => input.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
    expect(document.querySelector('[aria-label="选择第 1 行"]')).toBeChecked();
    await click('导入所选（1）');
    await act(async () => { await vi.waitFor(() => expect(portraitCloudTasks.getSnapshot()?.status).toBe('completed')); });
    expect(portraitCloudTasks.getSnapshot()?.items[0].status).toBe('saved');
    expect(fetcher).toHaveBeenCalledWith('https://image.example/render?id=corrected', expect.objectContaining({ credentials: 'omit' }));
  });
});
