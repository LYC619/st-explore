import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemFs, type VaultFs } from '@/lib/vault/fs';
import { createVault } from '@/lib/vault/vault-backend';
import { setActiveVault } from '@/lib/vault/active';
import { cleanupVaultFiles, recoverFileMaintenance, scanVaultFiles } from '@/lib/vault/file-maintenance';
import type { SummaryItem } from '@/types/summary';

const summary = (id = 'synthetic-summary'): SummaryItem => ({
  id, title: 'Before', kind: 'volume', bookId: null, bookTitle: '',
  content: 'Synthetic first version', floorStart: 0, floorEnd: 0, createdAt: 1, updatedAt: 1,
});

afterEach(() => setActiveVault(null));

describe('maintenance cleanup interruption recovery', () => {
  it('keeps later edits readable after a committed rename has one transient cleanup failure', async () => {
    const disk = createMemFs();
    let fail = true;
    const fs: VaultFs = { ...disk, async removeFile(path) {
      if (fail && path.startsWith('.ste/moves/') && path.endsWith('/before')) {
        fail = false;
        throw new Error('Synthetic transient cleanup failure');
      }
      return disk.removeFile(path);
    } };
    const vault = createVault(fs), first = summary();
    await vault.repo<SummaryItem>('summaries').put(first);
    await vault.repo<SummaryItem>('summaries').put({ ...first, title: 'After', updatedAt: 2 });
    const edited = { ...first, title: 'After', content: 'Synthetic later edit', updatedAt: 3 };
    await vault.repo<SummaryItem>('summaries').put(edited);
    expect(await createVault(disk).repo<SummaryItem>('summaries').get(first.id)).toEqual(edited);
  });

  it('reopens after recycling the final retained file and failing manifest cleanup', async () => {
    const disk = createMemFs();
    let fail = true;
    const fs: VaultFs = { ...disk, async removeFile(path) {
      if (fail && path.startsWith('.ste/') && path.endsWith('/manifest.json')) {
        fail = false;
        throw new Error('Synthetic transient manifest cleanup failure');
      }
      return disk.removeFile(path);
    } };
    const vault = createVault(fs), record = summary();
    await vault.repo<SummaryItem>('summaries').put(record);
    await vault.repo('summaries').remove(record.id, { deleteFiles: true });
    const scan = await scanVaultFiles(vault);
    const retained = scan.entries.filter(entry => entry.category === 'retained').map(entry => entry.path);
    expect(retained).toHaveLength(1);
    expect((await cleanupVaultFiles(scan, retained)).removed).toEqual(retained);
    expect(await createVault(disk).repo('summaries').list()).toEqual([]);
  });

  it('blocks later edits while committed move cleanup is still unavailable, then permits a safe retry', async () => {
    const disk = createMemFs();
    let fail = true;
    const fs: VaultFs = { ...disk, async removeFile(path) {
      if (fail && path.startsWith('.ste/moves/') && path.endsWith('/before')) throw new Error('Synthetic cleanup still unavailable');
      return disk.removeFile(path);
    } };
    const vault = createVault(fs), first = summary();
    await vault.repo<SummaryItem>('summaries').put(first);
    const renamed = { ...first, title: 'After', updatedAt: 2 };
    await vault.repo<SummaryItem>('summaries').put(renamed);
    const path = (await vault.pathOf('summaries', first.id))!;
    const committed = await disk.readText(path);
    const edited = { ...renamed, content: 'Synthetic later edit', updatedAt: 3 };
    await expect(vault.repo<SummaryItem>('summaries').put(edited)).rejects.toThrow('Synthetic cleanup still unavailable');
    expect(await disk.readText(path)).toBe(committed);
    fail = false;
    await vault.repo<SummaryItem>('summaries').put(edited);
    expect(await createVault(disk).repo<SummaryItem>('summaries').get(first.id)).toEqual(edited);
  });

  it('continues to reject changed committed targets and preserves all conflict evidence', async () => {
    const disk = createMemFs();
    let fail = true;
    const fs: VaultFs = { ...disk, async removeFile(path) {
      if (fail && path.startsWith('.ste/moves/') && path.endsWith('/before')) {
        fail = false;
        throw new Error('Synthetic cleanup failure');
      }
      return disk.removeFile(path);
    } };
    const vault = createVault(fs), first = summary();
    await vault.repo<SummaryItem>('summaries').put(first);
    const renamed = { ...first, title: 'After', updatedAt: 2 };
    await vault.repo<SummaryItem>('summaries').put(renamed);
    const path = (await vault.pathOf('summaries', first.id))!;
    await disk.writeText(path, 'Synthetic independent file change');
    const evidence = disk.dump();
    await expect(vault.repo<SummaryItem>('summaries').put({ ...renamed, updatedAt: 3 })).rejects.toThrow('已提交移动的文件状态冲突');
    await expect(createVault(disk).repo('summaries').list()).rejects.toThrow('已提交移动的文件状态冲突');
    expect(disk.dump()).toEqual(evidence);
  });

  it.each(['before', 'after'] as const)('keeps subsequent saves safe when interrupted %s each committed move cleanup step', async timing => {
    for (const stage of ['before', 'manifest.json', 'committed.json', 'directory'] as const) {
      const disk = createMemFs();
      let triggered = false;
      const fault = async (selected: boolean, operation: () => Promise<unknown>) => {
        if (!selected || triggered) return operation();
        triggered = true;
        if (timing === 'after') await operation();
        throw new Error(`Synthetic interruption ${timing} ${stage}`);
      };
      const fs: VaultFs = { ...disk,
        async removeFile(path) {
          await fault(stage !== 'directory' && path.startsWith('.ste/moves/') && path.endsWith(`/${stage}`), () => disk.removeFile(path));
        },
        async removeEmptyDir(path) {
          return await fault(stage === 'directory' && /^\.ste\/moves\/[^/]+$/.test(path), () => disk.removeEmptyDir(path)) as boolean;
        },
      };
      const vault = createVault(fs), record = summary(stage);
      await vault.repo<SummaryItem>('summaries').put(record);
      await vault.repo<SummaryItem>('summaries').put({ ...record, title: 'After', updatedAt: 2 });
      expect(triggered, stage).toBe(true);
      const edited = { ...record, title: 'After', content: 'Synthetic subsequent edit', updatedAt: 3 };
      await vault.repo<SummaryItem>('summaries').put(edited);
      expect(await createVault(disk).repo('summaries').get(record.id), stage).toEqual(edited);
      await recoverFileMaintenance(disk);
      await recoverFileMaintenance(disk);
      expect(Object.keys(disk.dump()).filter(path => path.startsWith('.ste/moves/') && path.endsWith('/manifest.json')), stage).toEqual([]);
    }
  });

  it.each(['before', 'after'] as const)('survives every recycle cleanup interruption %s its file operation', async timing => {
    for (const stage of ['retirement', 'manifest', 'commit', 'directory'] as const) {
      const disk = createMemFs();
      let triggered = false;
      const fault = async (selected: boolean, operation: () => Promise<unknown>) => {
        if (!selected || triggered) return operation();
        triggered = true;
        if (timing === 'after') await operation();
        throw new Error(`Synthetic interruption ${timing} ${stage}`);
      };
      const fs: VaultFs = { ...disk,
        async rename(from, to) {
          await fault(stage === 'retirement' && from.startsWith('.ste/retained/'), () => disk.rename(from, to));
        },
        async removeFile(path) {
          await fault(path.startsWith('.ste/finished-retentions/') && (
            stage === 'manifest' && path.endsWith('/manifest.json') || stage === 'commit' && path.endsWith('/committed.json')
          ), () => disk.removeFile(path));
        },
        async removeEmptyDir(path) {
          return await fault(stage === 'directory' && /^\.ste\/finished-retentions\/[^/]+$/.test(path), () => disk.removeEmptyDir(path)) as boolean;
        },
      };
      const vault = createVault(fs), record = summary(stage);
      await vault.repo<SummaryItem>('summaries').put(record);
      await vault.repo('summaries').remove(record.id, { deleteFiles: true });
      const scan = await scanVaultFiles(vault);
      const retained = scan.entries.filter(entry => entry.category === 'retained').map(entry => entry.path);
      const result = await cleanupVaultFiles(scan, retained);
      expect(triggered, stage).toBe(true);
      expect(result.removed, stage).toEqual(retained);
      expect(result.failed, stage).toHaveLength(1);
      // The running handle and a reopened handle both remain usable.
      expect(await vault.repo('summaries').list(), stage).toEqual([]);
      expect(await createVault(disk).repo('summaries').list(), stage).toEqual([]);
      await recoverFileMaintenance(disk);
      await recoverFileMaintenance(disk);
      expect(await disk.list('.ste/retained'), stage).toEqual([]);
      expect(await disk.list('.ste/finished-retentions'), stage).toEqual([]);
    }
  });

  it('keeps unknown retired files and damaged markers out of automatic and manual cleanup', async () => {
    const disk = createMemFs();
    const finished = '.ste/finished-retentions/11111111-2222-3333-4444-555555555555';
    await disk.writeText(`${finished}/committed.json`, JSON.stringify({ digest: 'a'.repeat(64) }));
    await disk.writeText(`${finished}/synthetic-user-note.txt`, 'Synthetic unknown file');
    await recoverFileMaintenance(disk);
    const vault = createVault(disk);
    const scan = await scanVaultFiles(vault);
    for (const path of [`${finished}/committed.json`, `${finished}/synthetic-user-note.txt`]) {
      expect(scan.entries.find(entry => entry.path === path)).toMatchObject({ category: 'unknown', selectable: false });
    }
    const before = disk.dump();
    const result = await cleanupVaultFiles(scan, Object.keys(before));
    expect(result.removed).toEqual([]);
    expect(disk.dump()).toEqual(before);
    await disk.removeFile(`${finished}/synthetic-user-note.txt`);
    await disk.writeText(`${finished}/committed.json`, JSON.stringify({ digest: 'invalid' }));
    await recoverFileMaintenance(disk);
    expect(await disk.readText(`${finished}/committed.json`)).toContain('invalid');
  });

  it('serializes retirement recovery when two library handles reopen together', async () => {
    const disk = createMemFs();
    const fs: VaultFs = { ...disk, async rename(from, to) {
      if (from.startsWith('.ste/retained/')) throw new Error('Synthetic retirement unavailable');
      return disk.rename(from, to);
    } };
    const initial = createVault(fs), record = summary();
    await initial.repo<SummaryItem>('summaries').put(record);
    await initial.repo('summaries').remove(record.id, { deleteFiles: true });
    const scan = await scanVaultFiles(initial);
    await cleanupVaultFiles(scan, scan.entries.filter(entry => entry.category === 'retained').map(entry => entry.path));
    let release!: () => void, entered = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const recovering: VaultFs = { ...disk, async rename(from, to) {
      await disk.rename(from, to);
      if (from.startsWith('.ste/retained/')) { entered = true; await gate; }
    } };
    const first = createVault(recovering).repo('summaries').list();
    await vi.waitFor(() => expect(entered).toBe(true));
    const second = createVault(disk).repo('summaries').list();
    release();
    expect(await Promise.all([first, second])).toEqual([[], []]);
    expect(await disk.list('.ste/retained')).toEqual([]);
    expect(await disk.list('.ste/finished-retentions')).toEqual([]);
  });
});
