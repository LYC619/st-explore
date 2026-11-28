import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { TooltipProvider } from '@/components/ui/tooltip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemFs } from '@/lib/vault/fs';
import { createVault } from '@/lib/vault/vault-backend';
import { setActiveVault } from '@/lib/vault/active';
import { saveCharacter } from '@/lib/archive-db';
import { CharacterPortraitCache, loadCharacterPortrait } from '@/lib/character-portrait-cache';
import { CharacterPortrait } from '@/components/library/CharacterPortrait';
import type { ArchiveCharacter } from '@/types/archive';
import { performanceFixture } from './performance-fixture';

vi.mock('@/components/AppLayout', () => ({ AppLayout: ({ children, titleBarContent }: {
  children?: React.ReactNode; titleBarContent?: React.ReactNode;
}) => <div>{titleBarContent}{children}</div> }));
import Library from '@/pages/Library';
import Home from '@/pages/Home';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
let root: Root, container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  Element.prototype.hasPointerCapture = () => false;
  Element.prototype.scrollIntoView = () => {};
  localStorage.clear(); sessionStorage.clear();
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  setActiveVault(null);
  vi.unstubAllGlobals();
});

async function settle(check: () => void) {
  await act(async () => { await vi.waitFor(check); });
}

async function renderPage(page: 'home' | 'library') {
  await act(async () => root.render(<MemoryRouter><TooltipProvider>{page === 'home' ? <Home /> : <Library />}</TooltipProvider></MemoryRouter>));
}

describe('library portrait lazy loading, cache, and recovery stability', () => {
  it.each(['home', 'library'] as const)('%s only reads PNGs for its displayed characters', async page => {
    const fixture = await performanceFixture(48, 0);
    setActiveVault(createVault(fixture.fs));
    await renderPage(page);
    const count = page === 'home' ? 12 : 24;
    await settle(() => expect(container.querySelectorAll('[data-character-id] img')).toHaveLength(count));
    expect(fixture.calls.binary).toHaveLength(count);
    const visibleIds = [...container.querySelectorAll('[data-character-id]')].map(card => card.getAttribute('data-character-id'));
    expect(fixture.calls.binary.map(path => `perf-c${/性能角色(\d+)/.exec(path)![1]}`).sort()).toEqual(visibleIds.sort());
    if (page === 'library') {
      fixture.reset();
      await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="下一页"]')!.click());
      await settle(() => expect(container.querySelectorAll('[data-character-id] img')).toHaveLength(24));
      expect(fixture.calls.binary).toHaveLength(24);
      expect(container.querySelector('[data-character-id="perf-c0"]')).not.toBeNull();
    }
  });

  it('Home drops its previous vault snapshot when the active vault changes', async () => {
    const old = await performanceFixture(2, 0);
    setActiveVault(createVault(old.fs));
    await renderPage('home');
    await settle(() => expect(container.querySelectorAll('[data-character-id] img')).toHaveLength(2));
    const next = await performanceFixture(0, 0);
    await act(async () => setActiveVault(createVault(next.fs)));
    await settle(() => expect(container.querySelectorAll('[data-character-id]')).toHaveLength(0));
  });

  it('does not continuously retry a persistent blocked portrait journal while displaying a card', async () => {
    const disk = createMemFs();
    const character: ArchiveCharacter = { id: 'c', name: 'C', card: { name: 'C' }, tags: [], status: '未开始', createdAt: 1, updatedAt: 1 };
    await disk.writeText('角色/C/档案.json', JSON.stringify(character));
    await disk.writeText('角色/C/.ste-control/portrait-journal/broken.json', '{}');
    let journalChecks = 0;
    const fs = { ...disk, async list(path: string) {
      if (path.endsWith('/portrait-journal')) {
        journalChecks++;
        if (journalChecks > 8) throw new Error('test I/O safety cutoff');
      }
      return disk.list(path);
    } };
    setActiveVault(createVault(fs));
    await act(async () => { root.render(<CharacterPortrait character={character} />); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });
    expect(journalChecks).toBe(1);
  });

  it('merges concurrent portrait cache reads, evicts LRU by bytes, ignores stale refills, and invalidates writes/switches', async () => {
    const cache = new CharacterPortraitCache({ maxEntries: 2, maxBytes: 12 });
    const read = vi.fn(async () => '123');
    expect(await Promise.all([cache.read('a', read), cache.read('a', read)])).toEqual(['123', '123']);
    expect(read).toHaveBeenCalledTimes(1);
    await cache.read('b', read); await cache.read('a', read); await cache.read('c', read);
    await cache.read('a', read); expect(read).toHaveBeenCalledTimes(3);
    await cache.read('b', read); expect(read).toHaveBeenCalledTimes(4);
    const oversized = vi.fn(async () => '1234567');
    await cache.read('large', oversized); await cache.read('large', oversized);
    expect(oversized).toHaveBeenCalledTimes(2);

    const raceCache = new CharacterPortraitCache();
    let finish!: (value: string) => void;
    const old = raceCache.read('a', () => new Promise<string>(resolve => { finish = resolve; }));
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    raceCache.clear();
    expect(await raceCache.read('a', async () => 'new')).toBe('new');
    finish('old'); await old;
    expect(await raceCache.read('a', async () => 'wrong')).toBe('new');

    const disk = createMemFs(); const binary = vi.fn(disk.readBinary);
    setActiveVault(createVault({ ...disk, readBinary: binary }));
    const character: ArchiveCharacter = { id: 'a', name: 'A', card: { name: 'A' }, tags: [], status: '未开始', createdAt: 1, updatedAt: 1, pngBase64: 'AQID' };
    await saveCharacter(character); binary.mockClear();
    expect(await loadCharacterPortrait(character.id, character.updatedAt)).toBe('AQID');
    expect(await loadCharacterPortrait(character.id, character.updatedAt)).toBe('AQID');
    expect(binary).toHaveBeenCalledTimes(1);
    await saveCharacter({ ...character, pngBase64: 'BAUG' }); binary.mockClear();
    expect(await loadCharacterPortrait(character.id, character.updatedAt)).toBe('BAUG');
    expect(binary).toHaveBeenCalledTimes(1);
    setActiveVault(createVault(createMemFs()));
    await saveCharacter({ ...character, pngBase64: 'BwgJ' });
    expect(await loadCharacterPortrait(character.id, character.updatedAt)).toBe('BwgJ');
  });
});
