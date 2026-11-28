import { afterEach, describe, expect, it } from 'vitest';
import { createVault } from '@/lib/vault/vault-backend';
import { createMemFs } from '@/lib/vault/fs';
import { setActiveVault } from '@/lib/vault/active';
import { getCurrentRepo } from '@/lib/repo';
import { parseWorldBook, type WorldBookItem } from '@/types/worldbook';
import type { PresetItem } from '@/types/preset';
import type { RegexCollectionItem } from '@/types/regex';
import type { AssetRef } from '@/types/archive';
import { createRoleplayAssets } from '@/lib/roleplay/assets';
import { createRoleplayRegexAssets } from '@/lib/roleplay/regex-assets';
import { parsePreset } from '@/lib/preset-parser';
import { ruleToSTScript, stScriptToRule, type STRegexScript } from '@/lib/st-regex-interop';
import { getRoleplayPreferences, saveLibraryTagPreferences, saveRoleplayPreferences, setArchiveSchemaVersion } from '@/lib/archive-db';
import { normalizeLibraryTagPreferences } from '@/lib/library-tag-preferences';

afterEach(() => setActiveVault(null));

async function worldPresetFixture() {
  setActiveVault(createVault(createMemFs()));
  const worldbooks = getCurrentRepo<WorldBookItem>('worldbooks');
  const presets = getCurrentRepo<PresetItem>('presets');
  await worldbooks.put({ id: 'north', title: '北门', createdAt: 1, updatedAt: 1,
    worldbook: parseWorldBook({ entries: { 1: { uid: 1, key: ['门'], content: '向北开', position: 4, depth: 2, unknown: 7 } } }) });
  const assets = await createRoleplayAssets({ worldbooks, presets, isCurrent: () => true });
  return { assets, worldbooks, presets };
}

describe('roleplay worldbook and preset assets', () => {
  it('refreshes imported, removed and renamed worldbooks while rejecting stale editor writes', async () => {
    const { assets, worldbooks } = await worldPresetFixture();
    const old = await assets.readWorld('北门');
    await worldbooks.put({ id: 'south', title: '南门', createdAt: 2, updatedAt: 2, worldbook: parseWorldBook({ entries: {} }) });
    const current = (await worldbooks.get('north'))!;
    current.worldbook.entries['1'].content = '新版';
    await worldbooks.put(current);
    await assets.refreshWorlds();
    expect(assets.worldNames()).toEqual(expect.arrayContaining(['北门', '南门']));
    expect((await assets.readWorld('北门')).entries['1'].content).toBe('新版');
    await expect(assets.saveWorld('北门', old)).rejects.toThrow(/修改/);
    await worldbooks.remove('north');
    await assets.refreshWorlds();
    expect(assets.worldNames()).toEqual(['南门']);
    await expect(assets.saveWorld('北门', old)).rejects.toThrow();
    await worldbooks.put({ ...current, id: 'replacement' });
    await assets.refreshWorlds();
    await expect(assets.saveWorld('北门', old)).rejects.toThrow();
    const replacement = await assets.readWorld('北门');
    replacement.entries['1'].content = '编辑替换资产';
    await assets.saveWorld('北门', replacement);
    expect((await worldbooks.get('replacement'))!.worldbook.entries['1'].content).toBe('编辑替换资产');
    expect(JSON.stringify((await worldbooks.get('replacement'))!.worldbook)).not.toContain('_ste_owner');
  });

  it('round trips worldbook fields, advances revisions cleanly, and protects stale/legacy baselines', async () => {
    const { assets, worldbooks, presets } = await worldPresetFixture();
    const data = await assets.readWorld('北门');
    data.entries['1'].content = '第一次编辑';
    Object.assign(data, await assets.saveWorld('北门', data));
    data.entries['1'].content = '第二次编辑';
    Object.assign(data, await assets.saveWorld('北门', data));
    expect((await worldbooks.get('north'))!.worldbook.entries['1']).toMatchObject({ content: '第二次编辑', position: 4, unknown: 7 });
    expect(JSON.stringify((await worldbooks.get('north'))!.worldbook)).not.toContain('_ste_revision');

    const staleEditor = await assets.readWorld('北门');
    const legacyEditor = await assets.readWorld('北门'); delete legacyEditor._ste_revision;
    const external = (await worldbooks.get('north'))!;
    external.worldbook.entries['1'].content = '外部变更';
    await worldbooks.put(external);
    await assets.readWorld('北门');
    await expect(assets.saveWorld('北门', staleEditor)).rejects.toThrow(/修改/);
    await expect(assets.saveWorld('北门', legacyEditor)).rejects.toThrow(/修改/);

    await worldbooks.put({ ...(await worldbooks.get('north'))!, id: 'south' });
    const dupAssets = await createRoleplayAssets({ worldbooks, presets });
    expect(new Set(dupAssets.worldNames()).size).toBe(2);
    expect(dupAssets.worldName('north')).not.toBe(dupAssets.worldName('south'));
    expect(dupAssets.worldName('missing')).toBeUndefined();
  });

  it('handles preset re-import after delete, unknown prompt fields, aliases, expiry, and stale revision guards', async () => {
    const f = await worldPresetFixture();
    const simpleData = { temperature: 0.7, prompts: [], prompt_order: [] };
    await f.assets.savePreset('合成预设', simpleData);
    const oldId = (await f.presets.list())[0].id;
    await f.assets.deletePreset('合成预设');
    await f.assets.refreshPresets();
    await f.assets.savePreset('合成预设', simpleData);
    expect((await f.presets.list())[0].id).not.toBe(oldId);

    await f.assets.savePreset('叙述', { temperature: 0.9, foreign: { keep: 1 }, prompts: [
      { identifier: 'voice', name: '文风', content: '简洁', role: 'system', foreign: true },
    ], prompt_order: [] });
    expect(f.assets.presetData().get('叙述')).toMatchObject({ foreign: { keep: 1 }, prompts: [{ foreign: true }] });

    const preset = { id: 'preset-1', title: '原始文件名', catalog: { name: '自用名', version: 'v1' },
      preset: parsePreset({ prompts: [], prompt_order: [], temperature: 0.5 }), createdAt: 1, updatedAt: 1 };
    await f.presets.put(preset);
    await f.assets.refreshPresets();
    expect(f.assets.presetName(preset.id)).toBe('自用名 · v1');
    const stale = f.assets.presetData().get('自用名 · v1');
    const oldRevision = f.assets.presetRevisions()['自用名 · v1'];
    await f.presets.put({ ...preset, preset: parsePreset({ prompts: [], prompt_order: [], temperature: 0.8 }) });
    await f.assets.refreshPresets();
    await expect(f.assets.savePreset('自用名 · v1', stale)).rejects.toThrow('其他编辑修改');
    expect(() => f.assets.selectPreset('自用名 · v1', oldRevision)).toThrow('列表已变化');
    const fresh = f.assets.presetData().get('自用名 · v1');
    f.assets.selectPreset('自用名 · v1', f.assets.presetRevisions()['自用名 · v1']);
    await expect(f.assets.savePreset('自用名 · v1', fresh)).resolves.toBeUndefined();
    await f.presets.put({ ...preset, catalog: { name: '改名', version: 'v1' } });
    expect(await f.assets.refreshPresets()).toEqual({ '自用名 · v1': '改名 · v1' });
    await expect(f.assets.savePreset('自用名 · v1', stale)).rejects.toThrow('名称已变化');
    await f.presets.put({ ...preset, catalog: { ...preset.catalog, tags: ['状态/过期'] } });
    await f.assets.refreshPresets();
    expect(f.assets.presetData().has('改名 · v1')).toBe(false);
    expect(await f.presets.get(preset.id)).toBeDefined();
  });
});

const script = (overrides: Partial<STRegexScript> = {}): STRegexScript => ({ id: 'same-rule-id', scriptName: '规则',
  findRegex: '/old/g', replaceString: 'new', placement: [4, 5], disabled: false,
  trimStrings: ['prefix'], promptOnly: true, runOnEdit: false, minDepth: 2, maxDepth: 7,
  foreign: { retained: ['原始字段'] }, ...overrides });
const ref = (assetId: string): AssetRef => ({ kind: 'regex', assetId });

async function regexFixture(storyAssets = [ref('story-regex')], characterAssets = [ref('character-regex')]) {
  setActiveVault(createVault(createMemFs()));
  const regexes = getCurrentRepo<RegexCollectionItem>('regexes');
  for (const id of ['story-regex', 'character-regex', 'unrelated']) {
    await regexes.put({ id, title: '同名正则集', createdAt: 1, updatedAt: 1, sourcePath: '/original/' + id,
      rules: [stScriptToRule(script({ replaceString: id }))] });
  }
  const options = { regexes, storyAssets, characterAssets };
  return { regexes, options, assets: createRoleplayRegexAssets(options) };
}

describe('roleplay regex assets', () => {
  it('projects references once with stable collection identities and story priority', async () => {
    const f = await regexFixture([ref('story-regex'), ref('story-regex'), { kind: 'worldbook', assetId: 'unrelated' }, ref('missing')],
      [ref('story-regex'), ref('character-regex')]);
    const first = await f.assets.read();
    expect(first.globalScripts).toHaveLength(1);
    expect(first.embeddedScripts).toHaveLength(1);
    expect(first.globalScripts[0].id).not.toBe(first.embeddedScripts[0].id);
    expect(first.globalScripts[0]).toMatchObject({ scriptName: '规则', placement: [4, 5], foreign: { retained: ['原始字段'] } });
    expect(first.missingAssetIds).toEqual(['missing']);
    expect(first.assets.map(asset => [asset.assetId, asset.lane])).toEqual([
      ['story-regex', 'globalScripts'], ['character-regex', 'embeddedScripts'],
    ]);
    const renamed = (await f.regexes.get('story-regex'))!;
    await f.regexes.put({ ...renamed, title: '新标题' });
    expect((await createRoleplayRegexAssets(f.options).read()).globalScripts[0].id).toBe(first.globalScripts[0].id);
  });

  it('saves global/embedded lanes cleanly while retaining foreign fields and separating ordinary scripts', async () => {
    const f = await regexFixture();
    const loaded = await f.assets.read();
    const originalCharacter = await f.regexes.get('character-regex');
    const ordinary = script({ id: 'ordinary-global', foreign: { ordinary: true } });
    const edited = { id: loaded.globalScripts[0].id, scriptName: '新名称', findRegex: '/changed/g', replaceString: 'edited',
      placement: [3, 5], disabled: true, trimStrings: [], markdownOnly: false, promptOnly: false, runOnEdit: true,
      substituteRegex: 2, minDepth: null, maxDepth: 8 };
    const result = await f.assets.save({ globalScripts: [ordinary, edited], revisions: loaded.revisions });
    expect(result.globalScripts).toEqual([ordinary]);
    expect(result.embeddedScripts).toBeUndefined();
    const saved = (await f.regexes.get('story-regex'))!;
    expect(ruleToSTScript(saved.rules[0])).toMatchObject({ ...edited, id: 'same-rule-id', foreign: { retained: ['原始字段'] } });
    expect(await f.regexes.get('character-regex')).toEqual(originalCharacter);
    expect(JSON.stringify(saved)).not.toContain(edited.id);

    const ordinaryEmbed = script({ id: 'card-inline', replaceString: 'ordinary embedded' });
    const embedResult = await f.assets.save({
      embeddedScripts: [{ ...loaded.embeddedScripts[0], replaceString: 'edited embedded asset' }, ordinaryEmbed],
      revisions: result.revisions,
    });
    expect(embedResult.embeddedScripts).toEqual([ordinaryEmbed]);
    expect((await f.regexes.get('character-regex'))!.rules[0].replaceString).toBe('edited embedded asset');

    await f.assets.save({ globalScripts: [], revisions: embedResult.revisions });
    expect(await f.regexes.get('story-regex')).toMatchObject({ id: 'story-regex', rules: [] });
  });

  it('protects against external edits, multi-collection conflicts, competing adapters, and delayed snapshots', async () => {
    const f = await regexFixture();
    const stale = await f.assets.read();
    const external = (await f.regexes.get('story-regex'))!;
    external.rules[0].replaceString = 'external edit';
    await f.regexes.put(external);
    await f.assets.read();
    await expect(f.assets.save({ globalScripts: [{ ...stale.globalScripts[0], replaceString: 'stale overwrite' }],
      revisions: stale.revisions })).rejects.toThrow(/修改|版本/);

    const multi = await regexFixture([ref('story-regex'), ref('character-regex')], []);
    const multiLoaded = await multi.assets.read();
    const multiFirst = await multi.regexes.get('story-regex');
    const multiSecond = (await multi.regexes.get('character-regex'))!;
    multiSecond.rules[0].replaceString = 'external second'; await multi.regexes.put(multiSecond);
    await expect(multi.assets.save({ globalScripts: multiLoaded.globalScripts.map(item => ({ ...item, replaceString: 'editor change' })),
      revisions: multiLoaded.revisions })).rejects.toThrow(/修改|版本/);
    expect(await multi.regexes.get('story-regex')).toEqual(multiFirst);

    const race = await regexFixture();
    const other = createRoleplayRegexAssets(race.options);
    const one = await race.assets.read(), two = await other.read();
    const results = await Promise.allSettled([
      race.assets.save({ globalScripts: [{ ...one.globalScripts[0], replaceString: 'first' }], revisions: one.revisions }),
      other.save({ globalScripts: [{ ...two.globalScripts[0], replaceString: 'second' }], revisions: two.revisions }),
    ]);
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'rejected']);
    const nextRev = (results[0] as PromiseFulfilledResult<{ revisions: Record<string, string> }>).value.revisions;
    await race.assets.save({ globalScripts: [{ ...one.globalScripts[0], replaceString: 'third' }], revisions: nextRev });
    await expect(race.assets.save({ globalScripts: [{ ...one.globalScripts[0], replaceString: 'delayed' }], revisions: one.revisions })).rejects.toThrow(/修改|版本/);
  });

  it('avoids rewriting unchanged scripts, isolates output mutations, and rejects invalid/deleted/switched states', async () => {
    const f = await regexFixture();
    const loaded = await f.assets.read();
    const before = await f.regexes.get('story-regex');
    await f.assets.save({ globalScripts: loaded.globalScripts, revisions: loaded.revisions });
    expect(await f.regexes.get('story-regex')).toEqual(before);
    (loaded.globalScripts[0].foreign as { retained: string[] }).retained.push('mutated output');
    expect((await f.assets.read()).globalScripts[0].foreign).toEqual({ retained: ['原始字段'] });

    await expect(f.assets.save({ globalScripts: [loaded.globalScripts[0], loaded.globalScripts[0]], revisions: loaded.revisions })).rejects.toThrow(/重复/);
    await expect(f.assets.save({ globalScripts: loaded.embeddedScripts, revisions: loaded.revisions })).rejects.toThrow(/作用域|关联/);
    await expect(f.assets.save({ globalScripts: [], revisions: {} })).rejects.toThrow(/版本|读取/);

    await f.regexes.remove('story-regex');
    await expect(f.assets.save({ globalScripts: [], revisions: loaded.revisions })).rejects.toThrow(/不存在|删除|修改/);

    setActiveVault(createVault(createMemFs()));
    await expect(f.assets.read()).rejects.toThrow(/切换/);
    await expect(f.assets.save({ globalScripts: [], revisions: loaded.revisions })).rejects.toThrow(/切换/);
  });
});

describe('roleplay library preferences', () => {
  it('shares the existing metadata queue and record, preserving schema and tags across reopening', async () => {
    const fs = createMemFs();
    setActiveVault(createVault(fs));
    await Promise.all([
      saveRoleplayPreferences({ mainProfileId: 'main' }),
      setArchiveSchemaVersion(21),
      saveLibraryTagPreferences(normalizeLibraryTagPreferences({ version: 1, customTags: ['私人'] })),
      saveRoleplayPreferences({ toolProfileId: 'tool', tavern: { username: '旅人', extension_settings: { plugin: 1 } } }),
    ]);
    setActiveVault(createVault(fs));
    expect(await getRoleplayPreferences()).toMatchObject({ mainProfileId: 'main', toolProfileId: 'tool', tavern: { username: '旅人' } });
    const raw = JSON.parse(await fs.readText('库信息.json'));
    expect(raw).toMatchObject({ id: 'archive-schema', schemaVersion: 21, libraryTags: { customTags: ['私人'] } });
  });

  it('captures the originating vault before a queued save and returns independent settings objects', async () => {
    const firstFs = createMemFs(), secondFs = createMemFs();
    setActiveVault(createVault(firstFs));
    const pending = saveRoleplayPreferences({ tavern: { username: '旧库' } });
    setActiveVault(createVault(secondFs));
    await pending;
    expect(await getRoleplayPreferences()).toEqual({});
    setActiveVault(createVault(firstFs));
    const settings = await getRoleplayPreferences();
    settings.tavern!.username = '进程内修改';
    expect((await getRoleplayPreferences()).tavern?.username).toBe('旧库');
  });
});
