// Regression coverage through the public save entry points; synthetic data only.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemFs, type VaultFs } from '@/lib/vault/fs';
import { createVault } from '@/lib/vault/vault-backend';
import { setActiveVault } from '@/lib/vault/active';
import {
  saveArchiveStory, saveCharacter, saveLibraryTagPreferences, saveRoleplayPreferences,
  setArchiveSchemaVersion, updateCharacter, writePresetTagPreferences,
} from '@/lib/archive-db';
import { normalizeLibraryTagPreferences } from '@/lib/library-tag-preferences';
import type { ArchiveCharacter, ArchiveStory } from '@/types/archive';
import type { STCharacterCard } from '@/lib/png-parser';
import { ARCHIVE_SCHEMA_VERSION } from '@/lib/archive-schema';
import { needsArchiveMigration } from '@/lib/archive-migrate';
import { recoverCharacterSaves, saveCharacterFiles } from '@/lib/vault/character-save';
import { mutationCoordinator, withVaultMutation } from '@/lib/vault/mutation-coordinator';

const character = (id: string): ArchiveCharacter => ({
  id, name: 'Synthetic same-name character', card: { name: 'Synthetic' } as STCharacterCard,
  status: '未开始', tags: [], createdAt: 1, updatedAt: 1,
});
const story = (id: string): ArchiveStory => ({
  id, title: 'Synthetic same-title story',
  session: { id: 'synthetic-session', title: 'Synthetic', messages: [],
    character: { name: 'Synthetic' }, user: { name: 'Synthetic user' }, createdAt: 1 },
  markers: [], meta: { modelsUsed: [], playTimeMs: null }, createdAt: 1, updatedAt: 1,
});

afterEach(() => setActiveVault(null));

describe('file vault write consistency', () => {
  it('can resume legacy migration after a journal advances only the compatibility gate', async () => {
    const base = createMemFs(), vault = createVault(base);
    setActiveVault(vault);
    await vault.repo('characters').put(character('legacy-gate'));
    expect(JSON.parse(await base.readText('库信息.json')).schemaVersion).toBe(ARCHIVE_SCHEMA_VERSION);
    await vault.repo('archiveMeta').put({ id: 'archive-schema', updatedAt: 2 });
    expect(await needsArchiveMigration()).toBe(true);
    await setArchiveSchemaVersion(ARCHIVE_SCHEMA_VERSION);
    expect(await needsArchiveMigration()).toBe(false);
  });

  it('gates old builds before journal publication and never downgrades the gate through stale settings', async () => {
    const base = createMemFs();
    await base.writeText('库信息.json', JSON.stringify({ id: 'archive-schema', updatedAt: 1, schemaVersion: 2, custom: 'kept' }));
    const fs = { ...base, async writeText(path: string, text: string) {
      if (path.endsWith('/manifest.json')) {
        expect(JSON.parse(await base.readText('库信息.json')).schemaVersion).toBe(ARCHIVE_SCHEMA_VERSION);
        throw new Error('synthetic interruption');
      }
      await base.writeText(path, text);
    } };
    const vault = createVault(fs);
    await expect(vault.repo('characters').put(character('gate'))).rejects.toThrow('synthetic interruption');
    expect(JSON.parse(await base.readText('库信息.json')).custom).toBe('kept');
    await vault.repo<{ id: string; updatedAt: number; schemaVersion: number }>('archiveMeta').put({ id: 'archive-schema', updatedAt: 2, schemaVersion: 2 });
    expect(JSON.parse(await base.readText('库信息.json')).schemaVersion).toBe(ARCHIVE_SCHEMA_VERSION);
  });

  it('keeps both same-name characters and same-title stories after concurrent saves and reopen', async () => {
    const fs = createMemFs(), vault = createVault(fs);
    setActiveVault(vault);
    await vault.repo('characters').list();
    await Promise.all([saveCharacter(character('synthetic-c1')), saveCharacter(character('synthetic-c2'))]);
    expect(Object.keys(fs.dump()).filter(path => path.endsWith('/档案.json'))).toHaveLength(2);
    expect(await createVault(fs).repo('characters').list()).toHaveLength(2);

    await vault.repo('archiveStories').list();
    await Promise.all([saveArchiveStory(story('synthetic-s1')), saveArchiveStory(story('synthetic-s2'))]);
    expect(Object.keys(fs.dump()).filter(path => path.endsWith('/故事.json'))).toHaveLength(2);
    expect(await createVault(fs).repo('archiveStories').list()).toHaveLength(2);
  });

  it('rolls back character profile/PNG on PNG staging, replacement, or removal failures', async () => {
    const stageBase = createMemFs();
    const stageVault = createVault({ ...stageBase, async writeBinary() { throw new Error('synthetic PNG failure'); } });
    await expect(stageVault.repo<ArchiveCharacter>('characters').put({ ...character('synthetic-c1'), pngBase64: 'bmV3' })).rejects.toThrow('synthetic PNG failure');
    expect(await createVault(stageBase).repo<ArchiveCharacter>('characters').get('synthetic-c1')).toBeUndefined();

    const base = createMemFs();
    let failBin = false, failRemove = false;
    const fs = {
      ...base,
      async writeBinary(path: string, value: string) { if (failBin) throw new Error('synthetic PNG failure'); await base.writeBinary(path, value); },
      async removeFile(path: string) { if (failRemove && path.endsWith('/卡片.png')) throw new Error('synthetic remove failure'); await base.removeFile(path); },
    };
    const vault = createVault(fs); setActiveVault(vault);
    const old = { ...character('synthetic-c1'), pngBase64: 'b2xk' };
    await saveCharacter(old);
    failBin = true;
    await expect(updateCharacter(old.id, () => ({ subtitle: 'new', pngBase64: 'bmV3', updatedAt: 2 }))).rejects.toThrow('synthetic PNG failure');
    expect(await createVault(base).repo<ArchiveCharacter>('characters').get('synthetic-c1')).toEqual(old);

    failBin = false; failRemove = true;
    await expect(vault.repo<ArchiveCharacter>('characters').put({ ...old, pngBase64: undefined, updatedAt: 2 })).rejects.toThrow('synthetic remove failure');
    expect(await createVault(base).repo<ArchiveCharacter>('characters').get('synthetic-c1')).toEqual(old);
  });

  it('serializes character renames with child story creation', async () => {
    const base = createMemFs();
    let hold = false, unblock!: () => void, reached!: () => void;
    const gate = new Promise<void>(resolve => { unblock = resolve; });
    const started = new Promise<void>(resolve => { reached = resolve; });
    const oldParent = '角色/Synthetic same-name character/故事';
    const fs = { ...base, async list(path: string) {
      const entries = await base.list(path);
      if (hold && path === oldParent) { hold = false; reached(); await gate; }
      return entries;
    } };
    const vault = createVault(fs); setActiveVault(vault);
    await saveCharacter(character('synthetic-c1'));
    hold = true;
    const pending = saveArchiveStory({ ...story('synthetic-s1'), characterId: 'synthetic-c1' });
    await started;
    const rename = updateCharacter('synthetic-c1', () => ({ name: 'Synthetic renamed character' }));
    let finished = false;
    void rename.then(() => { finished = true; });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(finished).toBe(false);
    unblock();
    await Promise.all([pending, rename]);
    expect((await base.stat(`${oldParent}/Synthetic same-title story/故事.json`)).exists).toBe(false);
    expect((await createVault(base).repo('archiveStories').get('synthetic-s1'))?.id).toBe('synthetic-s1');
  });

  it('preserves concurrently updated settings families and coordinates separate handles with shared mutationIdentity', async () => {
    const fs = createMemFs();
    setActiveVault(createVault(fs));
    await Promise.all([
      setArchiveSchemaVersion(42),
      saveLibraryTagPreferences(normalizeLibraryTagPreferences({ version: 1, customTags: ['Synthetic tag'] })),
      saveRoleplayPreferences({ mainProfileId: 'synthetic-main' }),
      writePresetTagPreferences({ id: 'preset-tags', updatedAt: 1, categories: [], tags: ['Synthetic preset tag'], hidden: [] }, 0),
    ]);
    const current = JSON.parse(await fs.readText('库信息.json'));
    expect(current).toMatchObject({
      schemaVersion: 42, libraryTags: { customTags: ['Synthetic tag'] },
      roleplay: { mainProfileId: 'synthetic-main' }, presetTags: { tags: ['Synthetic preset tag'] },
    });

    const coordFs = createMemFs(), first = createVault({ ...coordFs }), second = createVault({ ...coordFs });
    await Promise.all([first.repo('characters').list(), second.repo('characters').list()]);
    await Promise.all([first.repo<ArchiveCharacter>('characters').put(character('a')), second.repo<ArchiveCharacter>('characters').put(character('b'))]);
    expect((await first.repo('characters').list()).map(item => item.id).sort()).toEqual(['a', 'b']);
    await first.repo<ArchiveCharacter>('characters').put({ ...character('a'), name: 'Moved' });
    await second.repo<ArchiveStory>('archiveStories').put({ ...story('s'), characterId: 'a' });
    expect(await createVault(coordFs).pathOf('archiveStories', 's')).toContain('角色/Moved/故事/');

    const sharedIdentity = `native:d:/synthetic-dual-window-${crypto.randomUUID()}`;
    const handleA: VaultFs = { ...createMemFs(), mutationIdentity: sharedIdentity };
    const handleB: VaultFs = { ...createMemFs(), mutationIdentity: sharedIdentity };
    expect(mutationCoordinator(handleA)).toBe(mutationCoordinator(handleB));
    const events: string[] = [];
    let releaseFirst!: () => void;
    const lockGate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const m1 = withVaultMutation(handleA, async () => { events.push('A-start'); await lockGate; events.push('A-end'); return 'A'; });
    const m2 = withVaultMutation(handleB, async () => { events.push('B-start', 'B-end'); return 'B'; });
    await vi.waitFor(() => expect(events).toEqual(['A-start']));
    releaseFirst();
    await expect(Promise.all([m1, m2])).resolves.toEqual(['A', 'B']);
    expect(events).toEqual(['A-start', 'A-end', 'B-start', 'B-end']);
    expect(mutationCoordinator(handleA).revision).toBe(2);
  });

  async function interruptedRename() {
    const base = createMemFs();
    const old = { ...character('c'), pngBase64: 'b2xk' };
    await createVault(base).repo<ArchiveCharacter>('characters').put(old);
    const oldDir = '角色/Synthetic same-name character';
    await base.writeText(`${oldDir}/user-note.txt`, 'synthetic user file');
    let interrupted = false;
    const broken = {
      ...base,
      async writeBinary(path: string, data: string) {
        if (path === '角色/Renamed/卡片.png') { interrupted = true; throw new Error('synthetic interruption'); }
        await base.writeBinary(path, data);
      },
      async writeText(path: string, data: string) {
        if (interrupted && path.endsWith('/档案.json')) throw new Error('synthetic offline disk');
        await base.writeText(path, data);
      },
    };
    await expect(createVault(broken).repo<ArchiveCharacter>('characters').put({ ...old, name: 'Renamed', pngBase64: 'bmV3', updatedAt: 2 })).rejects.toThrow();
    return { base, old, oldDir };
  }

  it('recovers interrupted renames across single/dual handles, rolls back pre-commit saveCharacterFiles, and blocks tampered snapshots', async () => {
    const { base, old, oldDir } = await interruptedRename();
    const first = createVault({ ...base }), second = createVault({ ...base });
    expect(await Promise.all([first.repo('characters').get('c'), second.repo('characters').get('c')])).toEqual([old, old]);
    expect(await base.readText(`${oldDir}/user-note.txt`)).toBe('synthetic user file');
    expect((await base.stat('角色/Renamed')).exists).toBe(false);
    expect(Object.keys(base.dump()).filter(p => p.includes('/character-saves/'))).toEqual([]);

    const { base: extBase } = await interruptedRename();
    const changed = JSON.stringify({ ...character('c'), name: 'External change' });
    await extBase.writeText('角色/Renamed/档案.json', changed);
    await expect(createVault(extBase).repo('characters').list()).rejects.toThrow('恢复记录与文件不一致');
    expect(await extBase.readText('角色/Renamed/档案.json')).toBe(changed);

    const { base: corruptBase } = await interruptedRename();
    const backup = Object.keys(corruptBase.dump()).find(p => p.endsWith('/before-profile'))!;
    await corruptBase.writeText(backup, '{}');
    await expect(createVault(corruptBase).repo('characters').list()).rejects.toThrow('恢复记录与文件不一致');

    const rawBase = createMemFs();
    const pJson = (id: string, name: string, rev: number) => JSON.stringify({ id, name, rev });
    await rawBase.writeText('角色/旧名/档案.json', pJson('c-1', '旧名', 1));
    await rawBase.writeBinary('角色/旧名/卡片.png', 'b2xkLXBuZw==');
    let kill = false;
    const killedFs: VaultFs = {
      ...rawBase,
      async writeText(path, content) {
        if (path.endsWith('/committed.json')) { kill = true; throw new Error('SIGKILL'); }
        if (kill) throw new Error('process dead');
        await rawBase.writeText(path, content);
      },
      async rename(from, to) { if (kill) throw new Error('process dead'); await rawBase.rename(from, to); },
    };
    await expect(saveCharacterFiles(killedFs, { id: 'c-1', from: '角色/旧名', to: '角色/新名', profile: pJson('c-1', '新名', 2), png: 'bmV3LXBuZw==', derivedUnchanged: false })).rejects.toThrow('process dead');
    await recoverCharacterSaves(rawBase);
    expect(await rawBase.readText('角色/旧名/档案.json')).toBe(pJson('c-1', '旧名', 1));
    expect((await rawBase.stat('角色/新名')).exists).toBe(false);
    expect((await rawBase.stat('.ste-control')).exists).toBe(false);
  });

  it.each(['cleanup', 'acknowledgement'] as const)('keeps a committed save successful after lost %s', async fault => {
    const base = createMemFs();
    const fs = {
      ...base,
      async writeText(path: string, content: string) {
        await base.writeText(path, content);
        if (fault === 'acknowledgement' && path.endsWith('/committed.json')) throw new Error('synthetic lost response');
      },
      async removeFile(path: string) {
        if (fault === 'cleanup' && path.endsWith('/manifest.json')) throw new Error('synthetic cleanup failure');
        await base.removeFile(path);
      },
    };
    const saved = { ...character('c'), pngBase64: 'bmV3' };
    await expect(createVault(fs).repo<ArchiveCharacter>('characters').put(saved)).resolves.toBeUndefined();
    expect(await createVault(base).repo('characters').get('c')).toEqual(saved);
    expect(Object.keys(base.dump()).filter(path => path.includes('/character-saves/'))).toEqual([]);
  });
});
