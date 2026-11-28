import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sha256 } from 'js-sha256';
import { createMemFs, type VaultFs } from '@/lib/vault/fs';
import { createVault } from '@/lib/vault/vault-backend';
import { setActiveVault } from '@/lib/vault/active';
import { buildCharacterFromCard, buildStoryFromSession } from '@/lib/archive-db';
import type { ArchiveCharacter } from '@/types/archive';
import { VaultRecycleMaintenance } from '@/components/vault/VaultRecycleMaintenance';
import * as maintenance from '@/lib/vault/file-maintenance';

const day = 24 * 60 * 60 * 1000;
const time = new Date('2026-10-23T08:00:00Z').getTime();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined; document.body.innerHTML = '';
  vi.useRealTimers(); vi.restoreAllMocks(); setActiveVault(null);
});

async function setup(trash = true) {
  const mem = createMemFs();
  const trashFile = vi.fn(async (path: string) => mem.removeFile(path));
  const fs: VaultFs = { ...mem, trashFile: trash ? trashFile : undefined };
  const vault = createVault(fs); setActiveVault(vault);
  vi.spyOn(Date, 'now').mockReturnValue(time);
  await vault.repo('characters').put({ ...buildCharacterFromCard({ name: 'c' }), id: 'c' });
  return { fs, mem, vault, trashFile };
}

describe('vault 30-day staging and recycling lifecycle', () => {
  it('stages deletion immediately, recycles only after 30 days, and skips retained-by-choice or legacy commits', async () => {
    const { vault, fs, trashFile } = await setup();
    await vault.repo('characters').remove('c', { deleteFiles: true });
    expect(trashFile).not.toHaveBeenCalled();
    expect(await createVault(fs).repo('characters').list()).toEqual([]);
    const file = (await maintenance.scanVaultFiles(vault)).entries.find(e => e.category === 'retained')!;
    expect(file).toMatchObject({ recycleAfter: time + 30 * day });
    await maintenance.recycleExpiredFiles(vault, time + 30 * day - 1);
    expect(trashFile).not.toHaveBeenCalled();
    expect((await maintenance.recycleExpiredFiles(vault, time + 30 * day)).removed).toEqual([file.path]);
    expect(trashFile).toHaveBeenCalledTimes(1);

    const chosen = await setup();
    await chosen.vault.repo('characters').remove('c', { deleteFiles: false });
    await maintenance.recycleExpiredFiles(chosen.vault, time + 365 * day);
    expect(chosen.trashFile).not.toHaveBeenCalled();

    const legacySetup = await setup();
    await legacySetup.vault.repo('characters').remove('c', { deleteFiles: true });
    const manifestPath = Object.keys(legacySetup.mem.dump()).find(p => p.endsWith('/manifest.json'))!;
    const legacy = JSON.parse(await legacySetup.fs.readText(manifestPath)); delete legacy.recycleAfter;
    await legacySetup.fs.writeText(manifestPath, JSON.stringify(legacy));
    await legacySetup.fs.writeText(manifestPath.replace('manifest.json', 'committed.json'), JSON.stringify({ digest: sha256(JSON.stringify(legacy)) }));
    await maintenance.recycleExpiredFiles(legacySetup.vault, time + 365 * day);
    expect(legacySetup.trashFile).not.toHaveBeenCalled();
  });

  it('expires earlier deletions independently, runs timer on VaultRecycleMaintenance, and stops on vault switch', async () => {
    const { vault, trashFile } = await setup();
    await vault.repo('characters').remove('c', { deleteFiles: true });
    vi.mocked(Date.now).mockReturnValue(time + 10 * day);
    await vault.repo('characters').put({ ...buildCharacterFromCard({ name: 'later' }), id: 'later' });
    await vault.repo('characters').remove('later', { deleteFiles: true });
    const result = await maintenance.recycleExpiredFiles(vault, time + 31 * day);
    expect(result.removed).toHaveLength(1);
    expect(trashFile.mock.calls[0][0]).toContain('/角色/c/');

    vi.mocked(Date.now).mockRestore();
    vi.useFakeTimers(); vi.setSystemTime(time + 45 * day);
    const host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    await act(async () => root!.render(createElement(VaultRecycleMaintenance)));
    expect(trashFile).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(trashFile).toHaveBeenCalledTimes(2);
    await act(async () => setActiveVault(null));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('aborts on vault switch or symlinked staging, retries partial/offline trash, and skips changed/referenced files', async () => {
    const { vault, fs, mem, trashFile } = await setup();
    await vault.repo('characters').remove('c', { deleteFiles: true });
    await vault.repo('characters').put({ ...buildCharacterFromCard({ name: 'live' }), id: 'live' });
    const switched = createVault({ ...fs, readText: async p => {
      const content = await mem.readText(p); if (p === '角色/live/档案.json') setActiveVault(null); return content;
    } });
    setActiveVault(switched);
    await expect(maintenance.recycleExpiredFiles(switched, time + 31 * day)).rejects.toThrow('切换');

    const linked = createVault({ ...fs, list: async p => (await mem.list(p)).map(e => p === '.ste/retained' ? { ...e, isSymlink: true } : e) });
    setActiveVault(linked);
    await expect(maintenance.recycleExpiredFiles(linked, time + 31 * day)).rejects.toThrow('无法确认');
    expect(trashFile).not.toHaveBeenCalled();

    const partial = await setup();
    await partial.vault.repo<ArchiveCharacter>('characters').put({ ...buildCharacterFromCard({ name: 'c' }), id: 'c', pngBase64: 'YQ==' });
    await partial.vault.repo('characters').remove('c', { deleteFiles: true });
    partial.trashFile.mockImplementationOnce(p => partial.mem.removeFile(p)).mockRejectedValueOnce(new Error('second unavailable'));
    const first = await maintenance.recycleExpiredFiles(partial.vault, time + 31 * day);
    expect(first.removed).toHaveLength(1); expect(first.failed).toHaveLength(1);
    expect((await maintenance.recycleExpiredFiles(partial.vault, time + 32 * day)).removed).toEqual(first.failed.map(i => i.path));

    const skipped = await setup();
    await skipped.vault.repo('characters').remove('c', { deleteFiles: true });
    const stagedFile = (await maintenance.scanVaultFiles(skipped.vault)).entries.find(e => e.category === 'retained')!;
    await skipped.vault.repo<ArchiveCharacter & { customPath: string }>('characters').put({ ...buildCharacterFromCard({ name: 'other' }), id: 'other', customPath: stagedFile.path });
    await maintenance.recycleExpiredFiles(skipped.vault, time + 40 * day);
    expect(skipped.trashFile).not.toHaveBeenCalled();
    await skipped.vault.repo('characters').put({ ...buildCharacterFromCard({ name: 'other' }), id: 'other' });
    await skipped.fs.writeText(stagedFile.path, 'changed');
    await maintenance.recycleExpiredFiles(skipped.vault, time + 40 * day);
    expect(skipped.trashFile).not.toHaveBeenCalled();
  });

  it('previews selected targets selectively, prunes empty retained folders, and recovers failed rollback before retry', async () => {
    const mem = createMemFs(), readText = vi.fn((p: string) => mem.readText(p)), vault = createVault({ ...mem, readText });
    for (const id of ['a', 'b', 'c']) await vault.repo('characters').put({ ...buildCharacterFromCard({ name: id }), id });
    readText.mockClear();
    const previews = await maintenance.prepareFileRemovals(vault, ['a', 'b'].map(id => ({ store: 'characters', id })));
    expect(previews.map(p => p.count)).toEqual([1, 1]);
    expect(readText.mock.calls.filter(([p]) => p === '角色/c/档案.json')).toHaveLength(0);

    const { vault: pVault, mem: pMem } = await setup();
    await pVault.repo('characters').remove('c', { deleteFiles: true });
    await maintenance.recycleExpiredFiles(pVault, time + 31 * day);
    expect(await pMem.list('.ste/retained')).toEqual([]);
    await pMem.mkdir('.ste/retained/11111111-2222-3333-4444-555555555555/files/角色/旧角色/故事/旧故事');
    await maintenance.recoverFileMaintenance(pMem);
    expect(await pMem.list('.ste/retained')).toEqual([]);
    await pMem.writeText('.ste/retained/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/files/角色/孤儿/档案.json', '{}');
    await expect(maintenance.recoverFileMaintenance(pMem)).rejects.toThrow('保留区缺少恢复清单');

    const rDisk = createMemFs(); let broken = false, moves = 0;
    const rFs: VaultFs = { ...rDisk, rename: async (from, to) => {
      if (broken && (to.includes('/files/') && ++moves === 2 || from.includes('/files/'))) throw new Error('device offline');
      await rDisk.rename(from, to);
    } };
    const rVault = createVault(rFs); setActiveVault(rVault);
    const story = { ...buildStoryFromSession({ id: 'session', title: '重试', messages: [], character: { name: 'c' }, user: { name: 'u' }, createdAt: 1 }), id: 'retry' };
    await rVault.repo('archiveStories').put(story);
    broken = true;
    await expect(rVault.repo('archiveStories').remove(story.id, { deleteFiles: false })).rejects.toThrow('恢复未完成');
    broken = false;
    await rVault.repo('archiveStories').remove(story.id, { deleteFiles: false });
    expect(await createVault(rDisk).repo('archiveStories').get(story.id)).toBeUndefined();
  });
});

describe('legacy attachment directory names and recycle restore', () => {
  const card = (id: string): ArchiveCharacter => ({ id, name: id, tags: [], status: '未开始', createdAt: 1, updatedAt: 1, card: { data: { name: id } } as ArchiveCharacter['card'] });

  it.each(['.', ' .'])('deletes and restores exact legacy names with suffix %j while keeping cross-record refs', async suffix => {
    const fs = createMemFs(), vault = createVault(fs);
    await vault.repo<ArchiveCharacter>('characters').put(card('legacy'));
    await vault.repo<ArchiveCharacter>('characters').put(card('ordinary'));
    const dir = (await vault.pathOf('characters', 'legacy'))!;
    const legacy = `${dir}/附件/下载${suffix}/记录.txt${suffix}`, sibling = `${dir}/附件/下载/记录.txt`;
    await fs.writeText(legacy, 'legacy-exact'); await fs.writeText(sibling, 'ordinary-distinct');
    await vault.repo('characters').remove('ordinary', { deleteFiles: true });
    expect((await maintenance.prepareFileRemoval(vault, 'characters', 'legacy')).files.map(f => f.path)).toContain(legacy);
    await vault.repo('characters').remove('legacy', { deleteFiles: true });
    const retained = (await maintenance.listRetainedOperations(vault)).find(i => i.title === 'legacy')!;
    await maintenance.restoreRetainedOperation(vault, retained.operationId);
    expect(await fs.readText(legacy)).toBe('legacy-exact');
    expect(await fs.readText(sibling)).toBe('ordinary-distinct');

    if (suffix === '.') {
      const shared = `${dir}/附件/资料./图片.png`;
      await fs.writeText(shared, 'shared');
      await vault.repo<ArchiveCharacter & { media: string }>('characters').put({ ...card('other'), media: shared });
      await vault.repo('characters').remove('legacy', { deleteFiles: false });
      expect(await fs.readText(shared)).toBe('shared');
    }
  });

  it.each(['..', '../escape', 'bad\\path', 'bad:stream', 'CON ', 'bad\u0000name'])('blocks unsafe entry %j and symlinked legacy names before moving files', async name => {
    const mem = createMemFs(); let armed = false, moves = 0;
    const fs: VaultFs = {
      ...mem,
      list: async dir => [...await mem.list(dir), ...(armed && dir === '' ? [{ name, isDir: true, size: 0 }] : [])],
      rename: async (from, to) => { moves++; return mem.rename(from, to); },
    };
    const vault = createVault(fs);
    await vault.repo<ArchiveCharacter>('characters').put(card('safe'));
    armed = true;
    expect((await maintenance.scanVaultFiles(vault)).complete).toBe(false);
    await expect(vault.repo('characters').remove('safe', { deleteFiles: true })).rejects.toThrow('文件检查未完成');
    expect(moves).toBe(0);

    if (name === '..') {
      const symFs: VaultFs = { ...mem, list: async dir => [...await mem.list(dir), ...(dir === '' ? [{ name: 'link.', isDir: true, isSymlink: true, size: 0 }] : [])] };
      expect((await maintenance.scanVaultFiles(createVault(symFs))).complete).toBe(false);
    }
  });

  it('restores retained operations without binary reads, checks destination collisions/interrupted restores, and honors legacy digests', async () => {
    const mem = createMemFs();
    const fs = {
      ...mem, readBinary: vi.fn(mem.readBinary),
      fingerprint: vi.fn(async (path: string) => {
        try { return sha256(Uint8Array.from(atob(await mem.readBinary(path)), c => c.charCodeAt(0))); }
        catch { return sha256(await mem.readText(path)); }
      }),
    };
    const vault = createVault(fs); setActiveVault(vault);
    await vault.repo<ArchiveCharacter>('characters').put({ ...buildCharacterFromCard({ name: '合成角色' }), id: 'fixture', pngBase64: 'YQ==' });
    const before = await mem.readText('角色/合成角色/档案.json');
    fs.readBinary.mockClear();
    await vault.repo('characters').remove('fixture', { deleteFiles: true });
    expect(fs.readBinary).not.toHaveBeenCalled();

    fs.fingerprint.mockClear();
    const [entry] = await maintenance.listRetainedOperations(vault);
    expect(entry).toMatchObject({ store: 'characters', title: '合成角色' });
    expect(fs.fingerprint).not.toHaveBeenCalled();
    expect(maintenance.recycleExpiryLabel(entry.recycleAfter, entry.createdAt + 3 * day))
      .toBe(`27 天后（${new Date(entry.recycleAfter!).toLocaleDateString('zh-CN')}）移入系统回收站`);
    expect(maintenance.recycleExpiryLabel(undefined)).toBe('长期保留');

    await mem.writeBinary('角色/合成角色/卡片.png', 'Yg==');
    await expect(maintenance.restoreRetainedOperation(vault, entry.operationId)).rejects.toThrow('原位置');
    await mem.removeFile('角色/合成角色/卡片.png');

    const rename = vi.spyOn(fs, 'rename').mockImplementationOnce(mem.rename).mockRejectedValueOnce(Error('synthetic interruption'));
    await expect(maintenance.restoreRetainedOperation(vault, entry.operationId)).rejects.toThrow('synthetic interruption');
    rename.mockRestore();
    await maintenance.recoverFileMaintenance(fs);
    expect(await mem.readText('角色/合成角色/档案.json')).toBe(before);
    expect(await mem.readBinary('角色/合成角色/卡片.png')).toBe('YQ==');

    const legacyFs = createMemFs(), legacyVault = createVault(legacyFs); setActiveVault(legacyVault);
    await legacyVault.repo<ArchiveCharacter>('characters').put({ ...buildCharacterFromCard({ name: 'Legacy' }), id: 'legacy', pngBase64: 'YQ==' });
    await legacyVault.repo('characters').remove('legacy', { deleteFiles: false });
    const [legacyEntry] = await maintenance.listRetainedOperations(legacyVault);
    legacyFs.fingerprint = vi.fn(async () => { throw Error('must use original digest format'); });
    await maintenance.restoreRetainedOperation(legacyVault, legacyEntry.operationId);
    expect(legacyFs.fingerprint).not.toHaveBeenCalled();
  });
});
