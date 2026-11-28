import { describe, expect, it, vi } from 'vitest';
import { createMemFs, type VaultFs } from '@/lib/vault/fs';
import { createVault } from '@/lib/vault/vault-backend';
import { serializeFrontmatter } from '@/lib/vault/frontmatter';
import type { ArchiveStory } from '@/types/archive';

const story = (id: string, title = id): ArchiveStory => ({
  id, title, updatedAt: 1, createdAt: 1, markers: [], meta: { modelsUsed: [], playTimeMs: null },
  session: { id, title, createdAt: 1, character: { name: '角色' }, user: { name: '用户' }, messages: [{ id: 'm', role: 'assistant', content: '正文'.repeat(1000) }] },
});
const file = (id: string) => `临时/${id}/故事.json`;

async function storyIndexFixture() {
  const disk = createMemFs(), stamps = new Map<string, number>(); let clock = 0;
  const fs: VaultFs = {
    ...disk,
    async writeText(path, text) { await disk.writeText(path, text); stamps.set(path, ++clock); },
    async stat(path) { const result = await disk.stat(path); return { ...result, size: disk.dump()[path]?.length, modifiedAt: stamps.get(path) }; },
    readText: vi.fn(path => disk.readText(path)),
  };
  for (const id of ['s1', 's2']) await fs.writeText(file(id), JSON.stringify(story(id)));
  const reads = () => vi.mocked(fs.readText).mock.calls.filter(([path]) => path.endsWith('/故事.json')).length;
  const clear = () => vi.mocked(fs.readText).mockClear();
  return { fs, disk, reads, clear };
}

describe('rebuildable story summary index', () => {
  it('reuses validated summaries across vault sessions without reading story bodies, and rebuilds only changed files', async () => {
    const { fs, reads, clear } = await storyIndexFixture();
    const first = await createVault(fs).repo<ArchiveStory>('archiveStories').listLight(); expect(reads()).toBe(2); clear();
    const repo = createVault(fs).repo<ArchiveStory>('archiveStories');
    expect(await repo.listLight()).toEqual(first); expect(reads()).toBe(0);
    expect(await repo.get('s1')).toHaveProperty('session.messages'); expect(reads()).toBe(1);

    await fs.writeText(file('s1'), JSON.stringify(story('s1', 'changed'))); await fs.removeFile(file('s2'));
    await fs.writeText(file('s3'), JSON.stringify(story('s3'))); clear();
    expect((await createVault(fs).repo<ArchiveStory>('archiveStories').listLight()).map(s => s.title).sort()).toEqual(['changed', 's3']);
    expect(reads()).toBe(2);
  });

  it('invalidates cached stories on external edit/deletion/identity change and never serves stale summaries after save', async () => {
    const { fs } = await storyIndexFixture();
    const repo = createVault(fs).repo<ArchiveStory>('archiveStories');
    await repo.listLight(); await repo.get('s1');
    await fs.writeText(file('s1'), JSON.stringify(story('s1', 'external')));
    expect((await repo.get('s1'))?.title).toBe('external');
    expect((await repo.listLight()).find(s => s.id === 's1')?.title).toBe('external');

    await fs.writeText(file('s1'), JSON.stringify(story('replacement')));
    expect(await repo.get('s1')).toBeUndefined();
    await fs.removeFile(file('s1'));
    expect(await repo.get('s1')).toBeUndefined();
    expect(await repo.listLight()).toHaveLength(1);

    await repo.put(story('s2', 'saved'), { derivedUnchanged: true });
    expect((await createVault(fs).repo<ArchiveStory>('archiveStories').listLight()).find(s => s.id === 's2')?.title).toBe('saved');
  });

  it('handles broken/corrupted/read-only/unstamped indexes without losing records or rewriting unchanged caches', async () => {
    const { fs, disk, reads, clear } = await storyIndexFixture();
    await createVault(fs).repo<ArchiveStory>('archiveStories').listLight();
    const write = vi.spyOn(fs, 'writeText');
    await createVault(fs).repo<ArchiveStory>('archiveStories').listLight();
    expect(write).not.toHaveBeenCalled();
    write.mockRestore();

    const cache = Object.keys(disk.dump()).find(p => p.startsWith('.ste-control/index/'))!;
    const data = JSON.parse(await fs.readText(cache)); data.entries[0][1].summary.title = 'corrupted';
    await fs.writeText(cache, JSON.stringify(data)); clear();
    expect((await createVault(fs).repo<ArchiveStory>('archiveStories').listLight()).map(s => s.title).sort()).toEqual(['s1', 's2']);
    expect(reads()).toBe(1);

    await fs.writeText(cache, '{broken'); clear();
    const readOnly = { ...fs, writeText: async () => { throw new Error('readonly'); } };
    expect(await createVault(readOnly).repo<ArchiveStory>('archiveStories').listLight()).toHaveLength(2);
    expect(reads()).toBe(2);

    const unstamped = { ...disk, readText: vi.fn(path => disk.readText(path)) };
    await createVault(unstamped).repo<ArchiveStory>('archiveStories').listLight();
    unstamped.readText.mockClear();
    expect(await createVault(unstamped).repo<ArchiveStory>('archiveStories').listLight()).toHaveLength(2);
    expect(unstamped.readText.mock.calls.filter(([p]) => p.endsWith('/故事.json'))).toHaveLength(2);
  });
});

describe('disposable summary and story-tree record identities', () => {
  function recordIndexFixture() {
    const base = createMemFs(), stamps = new Map<string, number>(), reads: string[] = [];
    let clock = 0;
    const fs: VaultFs = {
      ...base,
      writeText: async (path, text) => { await base.writeText(path, text); stamps.set(path, ++clock); },
      readText: async path => { reads.push(path); return base.readText(path); },
      list: async path => (await base.list(path)).map(entry => ({ ...entry, modifiedAt: stamps.get(`${path}/${entry.name}`) ?? 0 })),
      stat: async path => {
        const stat = await base.stat(path); const i = path.lastIndexOf('/');
        const entry = (await base.list(i < 0 ? '' : path.slice(0, i))).find(e => e.name === path.slice(i + 1));
        return { ...stat, size: entry?.size, modifiedAt: stamps.get(path) ?? 0 };
      },
    };
    return { fs, reads, bodies: () => reads.filter(path => path.endsWith('.md') || path.includes('/故事树·')) };
  }
  const summaryDoc = (id: string, body = 'Synthetic '.repeat(1000)) => serializeFrontmatter({ id, title: id, updatedAt: 1 }, body);

  it('avoids unchanged bodies on reopen and refreshes edits, moves, deletions, corrupt caches, and unstamped FS', async () => {
    const { fs, reads, bodies } = recordIndexFixture();
    const md = '临时/遗留故事/分卷总结·one.md', tree = '临时/记录/故事树·two.json';
    await fs.writeText(md, summaryDoc('one')); await fs.writeText(tree, JSON.stringify({ id: 'two', updatedAt: 1, content: 'x'.repeat(20000) }));
    const first = createVault(fs);
    expect(await first.pathOf('summaries', 'one')).toBe(md);
    expect(await first.pathOf('stories', 'two')).toBe(tree);
    expect(bodies()).toHaveLength(2);

    reads.length = 0;
    const warm = createVault(fs);
    expect(await warm.pathOf('summaries', 'one')).toBe(md);
    expect(await warm.pathOf('stories', 'two')).toBe(tree);
    expect(bodies()).toEqual([]);

    await fs.writeText(md, summaryDoc('changed')); reads.length = 0;
    const changed = createVault(fs);
    expect(await changed.pathOf('summaries', 'one')).toBeUndefined();
    expect(await changed.pathOf('summaries', 'changed')).toBe(md);
    expect(bodies()).toEqual([md]);

    await fs.rename(md, '临时/记录/分卷总结·moved.md'); await fs.removeFile(tree); reads.length = 0;
    const moved = createVault(fs);
    expect(await moved.pathOf('summaries', 'changed')).toBe('临时/记录/分卷总结·moved.md');
    expect(await moved.pathOf('stories', 'two')).toBeUndefined();

    await fs.writeText('.ste-control/index/record-identities-v2.json', '{broken'); reads.length = 0;
    expect(await createVault(fs).pathOf('summaries', 'changed')).toBe('临时/记录/分卷总结·moved.md');
    expect(bodies()).toEqual(['临时/记录/分卷总结·moved.md']);

    const unstamped = createMemFs(); await unstamped.writeText(md, summaryDoc('one'));
    expect(await createVault(unstamped).pathOf('summaries', 'one')).toBe(md);
  });
});
