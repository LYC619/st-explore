import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ArchiveCharacter } from '@/types/archive';
import type { PreparedCharacterMutation } from '@/lib/character-mutation';
import { createMemFs, type VaultFs } from '@/lib/vault/fs';
import { createVault } from '@/lib/vault/vault-backend';
import { getActiveVault, setActiveVault } from '@/lib/vault/active';
import { deleteCharacter, getCharacter, saveCharacter, updateCharacter } from '@/lib/archive-db';
import { endPortraitOperation, recoverCharacterJournals, type PortraitMutationJournal } from '@/lib/portrait-journal';
import { loadPortraitImage, loadPortraitViews, movePortraitItemsMutation, removePortraitItems, removePortraitRow, replacePortraitItemMutation } from '@/lib/portrait-store';
import { RECYCLE_RETENTION_MS, recycleExpiredFiles, scanVaultFiles } from '@/lib/vault/file-maintenance';

const oldBytes = btoa('old bytes'), newBytes = btoa('new bytes');
const replacement = () => new File(['new bytes'], 'new.png', { type: 'image/png' });
const profilePath = '角色/Fixture/档案.json', sourcePath = '角色/Fixture/立绘/Day/old.png', snapshotPath = '角色/Fixture/立绘/立绘.json';
type Fault = 'temporary' | 'second-rename' | 'profile-before' | 'profile-after' | 'snapshot' | 'cleanup' | 'none';

async function fixture() {
  const base = createMemFs();
  const control = { fault: 'none' as Fault, renames: 0 };
  const fs: VaultFs = {
    ...base,
    async writeText(path, content) {
      if (control.fault === 'snapshot' && path === snapshotPath) throw new Error('snapshot failure');
      if (control.fault === 'profile-before' && path === profilePath) throw new Error('profile failure');
      await base.writeText(path, content);
      if (control.fault === 'profile-after' && path === profilePath) throw new Error('post-write failure');
    },
    async writeBinary(path, content) {
      if (control.fault === 'temporary') throw new Error('temporary failure');
      await base.writeBinary(path, content);
    },
    async rename(from, to) {
      if (control.fault === 'second-rename' && ++control.renames === 2) throw new Error('rename failure');
      await base.rename(from, to);
    },
    async removeFile(path) {
      if (control.fault === 'cleanup' && path === sourcePath) throw new Error('cleanup failure');
      await base.removeFile(path);
    },
  };
  const c: ArchiveCharacter = {
    id: 'fixture', name: 'Fixture', card: { name: 'Fixture' }, tags: [], status: '未开始', createdAt: 1, updatedAt: 1,
    portraitRows: [{ id: 'day', title: 'Day', items: [
      { id: 'p1', source: 'manual', fileName: 'old.png', dataBase64: btoa('stale inline'), mime: 'image/png', addedAt: 1 },
      { id: 'p2', source: 'manual', fileName: 'other.png', mime: 'image/png', addedAt: 1 },
    ] }, { id: 'night', title: 'Night', items: [] }],
  };
  setActiveVault(createVault(fs));
  await saveCharacter(c);
  await base.writeBinary(sourcePath, oldBytes);
  await base.writeBinary('角色/Fixture/立绘/Day/other.png', btoa('other bytes'));
  await base.writeText(snapshotPath, 'old snapshot');
  return { base, fs, control, c, journals: () => Object.keys(base.dump()).filter(p => p.includes('/portrait-journal/')) };
}

afterEach(() => setActiveVault(null));

describe('portrait deletion persistence', () => {
  it('keeps image bytes when save fails, retains unchecked files for maintenance, and supports checked/post-write deletion', async () => {
    const { c, base, control, journals } = await fixture();
    control.fault = 'profile-before';
    await expect(updateCharacter(c.id, current => removePortraitItems(current, ['p1'], true))).rejects.toThrow('profile failure');
    expect(await base.readBinary(sourcePath)).toBe(oldBytes);
    expect(journals()).toHaveLength(0);

    control.fault = 'none';
    const retainedChar = await updateCharacter(c.id, current => removePortraitItems(current, ['p1'], false));
    expect((await base.stat(sourcePath)).exists).toBe(false);
    expect((await loadPortraitViews(retainedChar!)).flatMap(r => r.items).map(i => i.name)).not.toContain('old.png');
    const retained = (await scanVaultFiles(createVault(base))).entries.filter(e => e.category === 'retained');
    expect(retained).toHaveLength(1);
    expect(await base.readBinary(retained[0].path)).toBe(oldBytes);

    const postWrite = await fixture();
    postWrite.control.fault = 'profile-after';
    const saved = await updateCharacter(postWrite.c.id, current => removePortraitItems(current, ['p1'], true));
    expect(saved!.portraitRows![0].items.map(i => i.id)).toEqual(['p2']);
    expect((await postWrite.base.stat(sourcePath)).exists).toBe(false);
    expect(postWrite.journals()).toHaveLength(0);
  });

  it('keeps shared filenames across items/records and recycles row files without touching user/card files', async () => {
    const shared = await fixture();
    shared.c.portraitRows![0].items[1].fileName = 'OLD.PNG';
    await saveCharacter(shared.c);
    await updateCharacter(shared.c.id, current => removePortraitItems(current, ['p1'], true));
    expect(await shared.base.readBinary(sourcePath)).toBe(oldBytes);

    const crossRef = await fixture();
    await crossRef.base.writeText('资产/世界书/Shared.json', JSON.stringify({ __ste: { id: 'shared' }, image: sourcePath }));
    await updateCharacter(crossRef.c.id, current => removePortraitItems(current, ['p1'], true));
    expect(await crossRef.base.readBinary(sourcePath)).toBe(oldBytes);

    const { c, base, fs, journals } = await fixture();
    c.portraitCurrentId = 'p1'; await saveCharacter(c);
    const hand = '角色/Fixture/立绘/Day/hand.png', card = '角色/Fixture/卡片.png';
    await base.writeBinary(hand, btoa('user file')); await base.writeBinary(card, btoa('card'));
    let trashFail = true;
    fs.trashFile = vi.fn(async (p: string) => { if (trashFail) throw new Error('trash unavailable'); await base.removeFile(p); });
    const saved = await updateCharacter(c.id, current => removePortraitRow(current, 'day', true));
    expect(saved!.portraitCurrentId).toBeUndefined();
    const due = Date.now() + RECYCLE_RETENTION_MS;
    expect((await recycleExpiredFiles(getActiveVault()!, due)).failed).toHaveLength(2);
    trashFail = false; setActiveVault(createVault({ ...fs }));
    expect((await recycleExpiredFiles(getActiveVault()!, due)).removed).toHaveLength(2);
    expect(await base.readBinary(hand)).toBe(btoa('user file'));
    expect(await base.readBinary(card)).toBe(btoa('card'));
    expect(journals()).toHaveLength(0);
  });

  it.each(['before', 'after'] as const)('recovers an abandoned deletion with %s metadata', async checkpoint => {
    const { c, base, fs, journals } = await fixture();
    const mutation = await removePortraitItems(c, ['p1'], false);
    const journal = JSON.parse(await base.readText(journals()[0])) as PortraitMutationJournal;
    if (checkpoint === 'after') await base.writeText(profilePath, JSON.stringify({ ...c, ...mutation.patch }));
    endPortraitOperation(fs, c.id, journal.operationId);
    setActiveVault(createVault({ ...fs }));
    const saved = await getCharacter(c.id);
    expect(saved!.portraitRows).toEqual(checkpoint === 'before' ? c.portraitRows : mutation.patch.portraitRows);
    expect((await base.stat(sourcePath)).exists).toBe(checkpoint === 'before');
    expect(journals()).toHaveLength(0);
  });
});

describe('portrait prepared mutation persistence', () => {
  it('retains source during prepare, saves patch envelope, handles missing old source, and keeps shared casing', async () => {
    const { fs, base, c, journals } = await fixture();
    const saved = await updateCharacter(c.id, async current => {
      const prepared = await replacePortraitItemMutation(current, 'p1', replacement());
      expect(await fs.readBinary(sourcePath)).toBe(oldBytes);
      await getCharacter(c.id);
      return prepared;
    });
    expect(journals()).toHaveLength(0);
    expect((await fs.stat(sourcePath)).exists).toBe(false);
    expect(base.dump()[profilePath]).not.toContain('commitAfterPersist');
    const view = (await loadPortraitViews(saved!))[0].items.find(item => item.itemId === 'p1')!;
    expect(await loadPortraitImage(view)).toBe(`data:image/png;base64,${newBytes}`);

    const missing = await fixture();
    await missing.base.removeFile(sourcePath);
    const replacedMissing = await updateCharacter(missing.c.id, current => replacePortraitItemMutation(current, 'p1', replacement()));
    expect(await missing.base.readBinary(`角色/Fixture/立绘/Day/${replacedMissing!.portraitRows![0].items[0].fileName}`)).toBe(newBytes);

    const shared = await fixture();
    shared.c.portraitRows![0].items[1].fileName = 'OLD.PNG'; await saveCharacter(shared.c);
    await updateCharacter(shared.c.id, current => replacePortraitItemMutation(current, 'p1', replacement()));
    expect(await shared.base.readBinary(sourcePath)).toBe(oldBytes);
  });

  it.each(['temporary', 'profile-before'] as const)('keeps old content when pre-commit %s fails, and finalizes post-write', async fault => {
    const { c, fs, base, control, journals } = await fixture();
    control.fault = fault;
    await expect(updateCharacter(c.id, current => replacePortraitItemMutation(current, 'p1', replacement()))).rejects.toThrow();
    expect(await base.readBinary(sourcePath)).toBe(oldBytes);
    control.fault = 'none'; setActiveVault(createVault({ ...fs }));
    expect((await getCharacter(c.id))?.portraitRows).toEqual(c.portraitRows);
    expect(journals()).toHaveLength(0);
    if (fault === 'profile-before') {
      control.fault = 'profile-after';
      const saved = await updateCharacter(c.id, current => replacePortraitItemMutation(current, 'p1', replacement()));
      expect(saved?.portraitRows?.[0].items[0].fileName).not.toBe('old.png');
      expect(journals()).toHaveLength(0);
    }
  });

  it('retains committed journal on cleanup failure, gates follow-up mutations, and isolates warning errors', async () => {
    const { c, fs, base, control, journals } = await fixture();
    control.fault = 'cleanup';
    const onWarning = vi.fn(() => { throw new Error('observer failure'); });
    const saved = (await updateCharacter(c.id, current => replacePortraitItemMutation(current, 'p1', replacement()), { onWarning }))!;
    expect(onWarning).toHaveBeenCalled();
    const operationId = JSON.parse(await base.readText(journals()[0])).operationId;
    await expect(updateCharacter(c.id, current => replacePortraitItemMutation(current, 'p1', replacement())))
      .rejects.toMatchObject({ code: 'portrait-recovery-required', characterId: c.id, operationId });
    await expect(movePortraitItemsMutation(saved, ['p1'], 'night')).rejects.toMatchObject({ code: 'portrait-recovery-required' });
    await expect(deleteCharacter(c.id)).rejects.toMatchObject({ code: 'portrait-recovery-required' });
    expect(await base.readBinary(sourcePath)).toBe(oldBytes);

    control.fault = 'none'; setActiveVault(createVault({ ...fs }));
    expect((await getCharacter(c.id))?.portraitRows).toEqual(saved.portraitRows);
    expect(journals()).toHaveLength(0);
    expect((await base.stat(sourcePath)).exists).toBe(false);

    const warnOnly = vi.fn();
    const custom: PreparedCharacterMutation = { patch: { rating: 9 }, commitAfterPersist: async () => { throw new Error('cb fail'); }, recoverAfterPersistFailure: vi.fn() };
    await expect(updateCharacter(c.id, () => custom, { onWarning: warnOnly })).resolves.toHaveProperty('rating', 9);
    expect(warnOnly).toHaveBeenCalled();
  });

  it('moves neither source on mid-batch rename failure and captures originating vault across switches', async () => {
    const { c, base, fs, control, journals } = await fixture();
    control.fault = 'second-rename';
    await expect(updateCharacter(c.id, () => movePortraitItemsMutation(c, ['p1', 'p2'], 'night'))).rejects.toThrow();
    expect(await base.readBinary(sourcePath)).toBe(oldBytes);
    expect(await base.readBinary('角色/Fixture/立绘/Day/other.png')).toBe(btoa('other bytes'));
    control.fault = 'none'; setActiveVault(createVault({ ...fs }));
    expect((await getCharacter(c.id))?.portraitRows).toEqual(c.portraitRows);
    expect(journals()).toHaveLength(0);

    const a = await fixture(), b = await fixture();
    setActiveVault(createVault(a.fs));
    let release!: () => void;
    const barrier = new Promise<void>(r => { release = r; });
    const first = updateCharacter(a.c.id, async () => { await barrier; return { rating: 5 }; });
    const second = updateCharacter(a.c.id, (cur, ctx) => replacePortraitItemMutation(cur, 'p1', replacement(), ctx.vault));
    setActiveVault(createVault(b.fs)); release();
    const queuedSaved = await second; await first;
    expect(JSON.parse(await a.base.readText(profilePath)).portraitRows).toEqual(queuedSaved?.portraitRows);
    expect(await b.base.readBinary(sourcePath)).toBe(oldBytes);
  });

  it.each(['before', 'after', 'ambiguous'] as const)('evaluates inline metadata recovery action (%s) and exposes blocked operationId', async state => {
    const { c, fs, base, journals } = await fixture();
    const mutation = await replacePortraitItemMutation(c, 'p1', replacement(), null);
    const report = await mutation.recoverAfterPersistFailure(async () => (
      state === 'before' ? structuredClone(c) : state === 'after' ? { ...c, ...mutation.patch } : { ...c, portraitRows: [] }
    ));
    expect(report.action).toBe(state === 'before' ? 'rolled-back' : state === 'after' ? 'finalized' : 'blocked');
    if (state === 'ambiguous') {
      const writeText = fs.writeText;
      fs.writeText = async (path, content) => {
        if (path === profilePath) { await base.writeText(path, JSON.stringify({ ...JSON.parse(content), portraitRows: [] })); throw new Error('ambiguous'); }
        return writeText(path, content);
      };
      const err = await updateCharacter(c.id, cur => replacePortraitItemMutation(cur, 'p1', replacement())).catch(e => e);
      const { operationId } = JSON.parse(await base.readText(journals()[0])) as PortraitMutationJournal;
      expect(err).toMatchObject({ code: 'portrait-recovery-required', characterId: c.id, operationId, recovery: { action: 'blocked', operationId } });
    }
  });
});

describe('portrait journal recovery after an abandoned operation', () => {
  it('blocks corrupt profiles, forged cleanup paths, and missing committed targets without deleting media', async () => {
    const corrupt = await fixture();
    await replacePortraitItemMutation(corrupt.c, 'p1', replacement());
    await corrupt.base.writeText(profilePath, '{broken profile');
    const mutate = vi.fn(async () => { throw new Error('unexpected mutation'); });
    const reopened = createVault({ ...corrupt.fs, writeText: mutate, writeBinary: mutate, removeFile: mutate, trashFile: mutate, rename: mutate });
    expect(await reopened.repo<ArchiveCharacter>('characters').list().catch(e => e)).toMatchObject({ code: 'portrait-recovery-required', path: profilePath });
    expect(mutate).not.toHaveBeenCalled();

    const forged = await fixture();
    await replacePortraitItemMutation(forged.c, 'p1', replacement());
    const jPath = forged.journals()[0], journal = JSON.parse(await forged.base.readText(jPath)) as PortraitMutationJournal;
    await forged.base.writeBinary('角色/Fixture/立绘/Day/unrelated.png', btoa('user file'));
    journal.cleanupFiles.push('立绘/Day/unrelated.png');
    await forged.base.writeText(profilePath, JSON.stringify({ ...forged.c, portraitRows: journal.afterRows }));
    await forged.base.writeText(jPath, JSON.stringify(journal));
    endPortraitOperation(forged.fs, forged.c.id, journal.operationId);
    setActiveVault(createVault({ ...forged.fs }));
    await expect(getCharacter(forged.c.id)).rejects.toMatchObject({ code: 'portrait-recovery-required' });
    expect(await forged.base.readBinary('角色/Fixture/立绘/Day/unrelated.png')).toBe(btoa('user file'));

    const missingNew = await fixture();
    const prep = await replacePortraitItemMutation(missingNew.c, 'p1', replacement());
    const mJournal = JSON.parse(await missingNew.base.readText(missingNew.journals()[0])) as PortraitMutationJournal;
    await missingNew.base.writeText(profilePath, JSON.stringify({ ...missingNew.c, ...prep.patch }));
    await missingNew.base.removeFile(`角色/Fixture/立绘/Day/${prep.patch.portraitRows![0].items[0].fileName}`);
    endPortraitOperation(missingNew.fs, missingNew.c.id, mJournal.operationId);
    setActiveVault(createVault({ ...missingNew.fs }));
    await expect(getCharacter(missingNew.c.id)).rejects.toMatchObject({ code: 'portrait-recovery-required' });
    expect(await missingNew.base.readBinary(sourcePath)).toBe(oldBytes);
  });

  it.each(['temporary-1', 'final-1', 'metadata'] as const)('recovers a batch-move crash at %s without further deletion', async checkpoint => {
    const { c, base, fs } = await fixture();
    const strayPath = '角色/Fixture/立绘/Night/user.png';
    await base.writeBinary(strayPath, btoa('unmanaged'));
    let disk: ReturnType<typeof createMemFs> | undefined;
    const capture = async (point: string) => {
      if (point !== checkpoint) return;
      disk = createMemFs();
      for (const [path, text] of Object.entries(base.dump())) {
        if (text === '<binary>') await disk.writeBinary(path, await base.readBinary(path));
        else await disk.writeText(path, text);
      }
    };
    let writes = 0, renames = 0;
    const liveFs: VaultFs = {
      ...fs,
      async writeBinary(path, content) { await fs.writeBinary(path, content); await capture(`temporary-${++writes}`); },
      async rename(from, to) { await fs.rename(from, to); await capture(`final-${++renames}`); },
    };
    setActiveVault(createVault(liveFs));
    const prepared = await movePortraitItemsMutation(c, ['p1', 'p2'], 'night');
    await base.writeText(profilePath, JSON.stringify({ ...c, ...prepared.patch }));
    await capture('metadata');
    const journalPath = Object.keys(base.dump()).find(p => p.includes('/portrait-journal/'))!;
    const restartedDisk = disk!, removeFile = vi.fn(restartedDisk.removeFile), restartedFs = { ...restartedDisk, removeFile };
    setActiveVault(createVault(restartedFs));
    const saved = await getCharacter(c.id), committed = checkpoint === 'metadata';
    expect(saved?.portraitRows).toEqual(committed ? prepared.patch.portraitRows : c.portraitRows);
    expect((await restartedDisk.stat(sourcePath)).exists).toBe(!committed);
    expect(await restartedDisk.readBinary(strayPath)).toBe(btoa('unmanaged'));
    expect((await restartedDisk.stat(journalPath)).exists).toBe(false);
    removeFile.mockClear();
    expect(await recoverCharacterJournals('角色/Fixture', c.id, restartedFs)).toEqual([]);
    expect(removeFile).not.toHaveBeenCalled();
  });

  it.each(['schema', 'outside-path', 'ambiguous'] as const)('blocks %s without deleting any media on repeated recovery', async corruption => {
    const { c, base, fs, journals } = await fixture();
    await replacePortraitItemMutation(c, 'p1', replacement());
    const journalPath = journals()[0], journal = JSON.parse(await base.readText(journalPath)) as PortraitMutationJournal;
    if (corruption === 'schema') await base.writeText(journalPath, '{broken');
    if (corruption === 'outside-path') await base.writeText(journalPath, JSON.stringify({ ...journal, cleanupFiles: ['../outside.png'] }));
    if (corruption === 'ambiguous') await base.writeText(profilePath, JSON.stringify({ ...c, portraitRows: [] }));
    const removeFile = vi.fn(base.removeFile), restartedFs = { ...fs, removeFile }, before = base.dump();
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await recoverCharacterJournals('角色/Fixture', c.id, restartedFs))
        .toEqual([expect.objectContaining({ action: 'blocked', warnings: [expect.stringContaining('portrait-recovery-required')] })]);
    }
    expect(removeFile).not.toHaveBeenCalled();
    expect(base.dump()).toEqual(before);
    expect(await base.readBinary(sourcePath)).toBe(oldBytes);
  });
});
