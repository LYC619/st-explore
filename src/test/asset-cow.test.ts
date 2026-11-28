import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  planCowSave,
  buildDerivedMeta,
  switchAssetRef,
  addAssetRef,
  removeAssetRef,
  type CowAssetLike,
} from '@/lib/asset-cow';
import { buildPresetSaveItem, buildWorldBookSaveItem } from '@/lib/asset-save-record';
import { buildAssetLibraryRows } from '@/lib/asset-library-rows';
import type { AssetRef, DerivedAssetMeta } from '@/types/archive';
import type { PresetItem } from '@/types/preset';
import type { WorldBookItem } from '@/types/worldbook';

const updateCharacterAssetReference = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('@/lib/character-asset-ref', () => ({ updateCharacterAssetReference }));

import { saveAssetWithCow } from '@/lib/asset-cow-save';

const sharedAsset: CowAssetLike = { id: 'wb_1', title: '霍格沃茨通用设定' };

describe('planCowSave 写时复制决策', () => {
  it('无角色上下文：原地更新', () => {
    expect(planCowSave(sharedAsset, undefined, '', [sharedAsset])).toEqual({ action: 'update', targetId: 'wb_1' });
  });

  it('首次在角色上下文修改共享资产：派生副本，命名 原资产名_角色卡名', () => {
    const plan = planCowSave(sharedAsset, 'char_h', '赫敏', [sharedAsset]);
    expect(plan).toEqual({ action: 'copy', copyTitle: '霍格沃茨通用设定_赫敏', derivedFrom: 'wb_1' });
  });

  it('资产本就是该角色的派生副本：继续更新同一副本，不重复新建', () => {
    const copy: CowAssetLike = {
      id: 'wb_2',
      title: '霍格沃茨通用设定_赫敏',
      derived: { derivedFrom: 'wb_1', characterId: 'char_h', createdAt: 1, updatedAt: 1 },
    };
    expect(planCowSave(copy, 'char_h', '赫敏', [sharedAsset, copy])).toEqual({ action: 'update', targetId: 'wb_2' });
  });

  it('该角色已有此原资产的副本、却再次从原资产保存：改写既有副本（redirect）', () => {
    const copy: CowAssetLike = {
      id: 'wb_2',
      title: '霍格沃茨通用设定_赫敏',
      derived: { derivedFrom: 'wb_1', characterId: 'char_h', createdAt: 1, updatedAt: 1 },
    };
    const plan = planCowSave(sharedAsset, 'char_h', '赫敏', [sharedAsset, copy]);
    expect(plan).toEqual({ action: 'redirect', targetId: 'wb_2', targetTitle: '霍格沃茨通用设定_赫敏' });
  });

  it('别的角色的副本不影响本角色的决策（各自派生）', () => {
    const othersCopy: CowAssetLike = {
      id: 'wb_3',
      title: '霍格沃茨通用设定_哈利',
      derived: { derivedFrom: 'wb_1', characterId: 'char_p', createdAt: 1, updatedAt: 1 },
    };
    const plan = planCowSave(sharedAsset, 'char_h', '赫敏', [sharedAsset, othersCopy]);
    expect(plan.action).toBe('copy');
  });

  it('在角色上下文里编辑「别人的派生副本」：视为共享资产再派生（不动别人的副本）', () => {
    const othersCopy: CowAssetLike = {
      id: 'wb_3',
      title: '霍格沃茨通用设定_哈利',
      derived: { derivedFrom: 'wb_1', characterId: 'char_p', createdAt: 1, updatedAt: 1 },
    };
    const plan = planCowSave(othersCopy, 'char_h', '赫敏', [sharedAsset, othersCopy]);
    expect(plan).toEqual({ action: 'copy', copyTitle: '霍格沃茨通用设定_哈利_赫敏', derivedFrom: 'wb_3' });
  });
});

describe('buildDerivedMeta', () => {
  it('记录 derivedFrom / characterId / diverged / 时间', () => {
    const meta = buildDerivedMeta('wb_1', 'char_h');
    expect(meta.derivedFrom).toBe('wb_1');
    expect(meta.characterId).toBe('char_h');
    expect(meta.diverged).toBe(true);
    expect(meta.createdAt).toBe(meta.updatedAt);
  });
});

describe('switchAssetRef 引用切换', () => {
  const refs: AssetRef[] = [
    { kind: 'worldbook', assetId: 'wb_1' },
    { kind: 'preset', assetId: 'p_1' },
  ];

  it('把匹配的引用换成副本 id，其他引用不动', () => {
    const next = switchAssetRef(refs, 'worldbook', 'wb_1', 'wb_2');
    expect(next).toEqual([
      { kind: 'worldbook', assetId: 'wb_2' },
      { kind: 'preset', assetId: 'p_1' },
    ]);
  });

  it('原引用不存在时追加副本引用（第一次通过工具处理）', () => {
    const next = switchAssetRef(refs, 'regex', 'rx_0', 'rx_1');
    expect(next).toHaveLength(3);
    expect(next[2]).toEqual({ kind: 'regex', assetId: 'rx_1' });
  });

  it('已指向副本时幂等（且清掉残留的原引用）', () => {
    const withBoth: AssetRef[] = [
      { kind: 'worldbook', assetId: 'wb_1' },
      { kind: 'worldbook', assetId: 'wb_2' },
    ];
    expect(switchAssetRef(withBoth, 'worldbook', 'wb_1', 'wb_2')).toEqual([{ kind: 'worldbook', assetId: 'wb_2' }]);
  });

  it('切到写时复制副本时保留 ST 关系标签', () => {
    const withRel: AssetRef[] = [
      { kind: 'worldbook', assetId: 'wb_1', relations: ['primary', 'extra'] },
    ];
    expect(switchAssetRef(withRel, 'worldbook', 'wb_1', 'wb_2')).toEqual([
      { kind: 'worldbook', assetId: 'wb_2', relations: ['primary', 'extra'] },
    ]);
  });

  it('refs 为 undefined 时从空开始', () => {
    expect(switchAssetRef(undefined, 'worldbook', 'a', 'b')).toEqual([{ kind: 'worldbook', assetId: 'b' }]);
  });
});

describe('addAssetRef / removeAssetRef', () => {
  it('添加去重；删除只删匹配项', () => {
    const a = addAssetRef(undefined, 'worldbook', 'wb_1');
    expect(a).toEqual([{ kind: 'worldbook', assetId: 'wb_1' }]);
    expect(addAssetRef(a, 'worldbook', 'wb_1')).toBe(a);
    const b = addAssetRef(a, 'preset', 'p_1');
    expect(removeAssetRef(b, 'worldbook', 'wb_1')).toEqual([{ kind: 'preset', assetId: 'p_1' }]);
  });
});

interface FakeAsset {
  id: string;
  title: string;
  rules: string[];
  derived?: DerivedAssetMeta;
  sourcePath?: string;
  sourceModifiedAt?: number;
  autoSaved?: boolean;
  createdAt: number;
  updatedAt: number;
}

function mkAsset(over: Partial<FakeAsset> & { id: string; title: string }): FakeAsset {
  return { rules: ['旧'], createdAt: 100, updatedAt: 200, ...over };
}

const NOW = 9_000;
let saved: FakeAsset[];
const save = async (item: FakeAsset) => { saved.push(item); };

function runCow(baseId: string, inVault: FakeAsset[], title = '编辑器里的名字') {
  return saveAssetWithCow<FakeAsset>({
    kind: 'worldbook',
    baseId,
    reload: async () => inVault,
    characterId: 'char_h',
    characterName: '赫敏',
    title,
    content: { rules: ['新'], autoSaved: false },
    newId: () => 'new_id',
    save,
    now: NOW,
  });
}

describe('saveAssetWithCow', () => {
  beforeEach(() => {
    saved = [];
    updateCharacterAssetReference.mockClear().mockResolvedValue({ id: 'char_h' });
  });

  it('serializes first-copy saves for the same character so concurrent callers reuse one copy', async () => {
    const all = [mkAsset({ id: 'shared', title: '共享' })];
    let sequence = 0;
    const concurrentRun = () => saveAssetWithCow<FakeAsset>({
      kind: 'worldbook',
      baseId: 'shared',
      reload: async () => all,
      characterId: 'char_h',
      characterName: '赫敏',
      title: '共享',
      content: { rules: ['新'] },
      newId: () => `copy-${++sequence}`,
      save: async (item) => {
        await Promise.resolve();
        const index = all.findIndex((existing) => existing.id === item.id);
        if (index < 0) all.push(item);
        else all[index] = item;
      },
    });
    const results = await Promise.all([concurrentRun(), concurrentRun()]);
    expect(results.map((result) => result.targetId)).toEqual(['copy-1', 'copy-1']);
    expect(all).toHaveLength(2);
  });

  it('首次改共享资产：原资产不被写，另存派生副本并把角色引用切过去', async () => {
    const shared = mkAsset({ id: 'a_shared', title: '共享' });
    const result = await runCow('a_shared', [shared]);

    expect(result).toEqual({ action: 'copy', targetId: 'new_id', title: '共享_赫敏' });
    expect(saved.map((s) => s.id)).toEqual(['new_id']);
    expect(saved[0]).toMatchObject({
      title: '共享_赫敏',
      rules: ['新'],
      autoSaved: false,
      createdAt: NOW,
      updatedAt: NOW,
      derived: { derivedFrom: 'a_shared', characterId: 'char_h', diverged: true },
    });
    expect(updateCharacterAssetReference).toHaveBeenCalledWith(
      'char_h', 'worldbook', 'a_shared', 'new_id', NOW,
    );
  });

  it('派生副本不继承原资产的来源字段', async () => {
    const imported = mkAsset({
      id: 'a_src', title: '从 ST 导入的', sourcePath: 'D:/ST/worlds/x.json', sourceModifiedAt: 42,
    });
    await runCow('a_src', [imported]);

    expect(saved[0].sourcePath).toBeUndefined();
    expect(saved[0].sourceModifiedAt).toBeUndefined();
  });

  it('同一角色再次保存：更新既有副本，不重复新建，标题沿用副本自己的', async () => {
    const shared = mkAsset({ id: 'a_shared', title: '共享' });
    const copy = mkAsset({
      id: 'a_copy',
      title: '共享_赫敏',
      derived: { derivedFrom: 'a_shared', characterId: 'char_h', diverged: true, createdAt: 1, updatedAt: 1 },
    });
    const result = await runCow('a_shared', [shared, copy], '编辑器里被改过的名字');

    expect(result).toEqual({ action: 'redirect', targetId: 'a_copy', title: '共享_赫敏' });
    expect(saved.map((s) => s.id)).toEqual(['a_copy']);
    expect(saved[0].title).toBe('共享_赫敏');
    expect(saved[0].derived).toMatchObject({ createdAt: 1, updatedAt: NOW });
    expect(updateCharacterAssetReference).toHaveBeenCalledWith(
      'char_h', 'worldbook', 'a_shared', 'a_copy', NOW,
    );
  });

  it('本就是该角色的副本：原地更新，标题跟编辑器走', async () => {
    const copy = mkAsset({
      id: 'a_copy',
      title: '共享_赫敏',
      sourcePath: 'D:/keep/me.json',
      derived: { derivedFrom: 'a_shared', characterId: 'char_h', diverged: true, createdAt: 1, updatedAt: 1 },
    });
    const result = await runCow('a_copy', [copy], '改过的名字');

    expect(result).toEqual({ action: 'update', targetId: 'a_copy', title: '改过的名字' });
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ id: 'a_copy', title: '改过的名字', updatedAt: NOW });
    expect(saved[0].sourcePath).toBe('D:/keep/me.json');
    expect(saved[0].derived).toMatchObject({ updatedAt: NOW });
  });

  it('别的角色的副本不算数，照样为当前角色新建', async () => {
    const shared = mkAsset({ id: 'a_shared', title: '共享' });
    const othersCopy = mkAsset({
      id: 'a_other', title: '共享_罗恩',
      derived: { derivedFrom: 'a_shared', characterId: 'char_r', diverged: true, createdAt: 1, updatedAt: 1 },
    });
    const result = await runCow('a_shared', [shared, othersCopy]);

    expect(result.action).toBe('copy');
    expect(saved.map((s) => s.id)).toEqual(['new_id']);
  });

  it('用重读到的记录展开，不是页面挂载时的那份', async () => {
    const fresh = mkAsset({ id: 'a_copy', title: '库里的名字', sourcePath: 'D:/别处刚写的.json' });
    fresh.derived = { derivedFrom: 'a_shared', characterId: 'char_h', diverged: true, createdAt: 1, updatedAt: 1 };
    await runCow('a_copy', [fresh], '编辑器里的名字');

    expect(saved[0].sourcePath).toBe('D:/别处刚写的.json');
  });

  it('挂载后别处才建的派生副本也能认出来，不重复新建', async () => {
    const shared = mkAsset({ id: 'a_shared', title: '共享' });
    const copyMadeLater = mkAsset({
      id: 'a_late', title: '共享_赫敏',
      derived: { derivedFrom: 'a_shared', characterId: 'char_h', diverged: true, createdAt: 1, updatedAt: 1 },
    });
    const result = await runCow('a_shared', [shared, copyMadeLater]);

    expect(result.action).toBe('redirect');
    expect(saved.map((s) => s.id)).toEqual(['a_late']);
  });

  it('重读失败：中止，不落库也不切引用', async () => {
    const boom = saveAssetWithCow<FakeAsset>({
      kind: 'worldbook',
      baseId: 'a_shared',
      reload: async () => { throw new Error('库读不出来'); },
      characterId: 'char_h',
      characterName: '赫敏',
      title: '名字',
      content: { rules: ['新'] },
      newId: () => 'new_id',
      save,
      now: NOW,
    });

    await expect(boom).rejects.toThrow('库读不出来');
    expect(saved).toEqual([]);
    expect(updateCharacterAssetReference).not.toHaveBeenCalled();
  });

  it('这条资产已经不在库里：中止，不落库也不切引用', async () => {
    const somethingElse = mkAsset({ id: 'a_other', title: '别的' });

    await expect(runCow('a_deleted', [somethingElse])).rejects.toThrow('已经不在库里');
    expect(saved).toEqual([]);
    expect(updateCharacterAssetReference).not.toHaveBeenCalled();
  });

  it('资产已写入但角色引用切换失败时抛出明确错误', async () => {
    updateCharacterAssetReference.mockRejectedValueOnce(new Error('角色写入失败'));

    await expect(runCow('a_shared', [mkAsset({ id: 'a_shared', title: '共享' })]))
      .rejects.toThrow('角色引用切换失败');
    expect(saved).toHaveLength(1);
  });

  it('角色已不存在时不把未切换引用报告为成功', async () => {
    updateCharacterAssetReference.mockResolvedValueOnce(undefined);

    await expect(runCow('a_shared', [mkAsset({ id: 'a_shared', title: '共享' })]))
      .rejects.toThrow('角色引用切换失败');
  });
});

describe('普通资产保存记录与附属库日期语义', () => {
  const sampleWorldbook = { entries: { '1': { uid: 1, content: '旧' } } } as unknown as WorldBookItem['worldbook'];
  const samplePreset = {
    prompts: [], promptOrder: [], regexRules: [], hasRegexExtension: false, originalData: {},
  } as PresetItem['preset'];

  it('世界书更新时保留完整来源与内嵌关系元数据', () => {
    const base = {
      id: 'wb-1', title: '旧名', worldbook: sampleWorldbook, createdAt: 10, updatedAt: 20,
      sourcePath: 'D:/st/world.json', sourceModifiedAt: 30,
      embedded: { characterId: 'char-1', contentHash: 'hash', importedAt: 40 },
      stGlobal: true, stGlobalSources: ['D:/st/settings.json'],
    } satisfies WorldBookItem;

    const next = buildWorldBookSaveItem({ base, id: base.id, title: '新名', worldbook: sampleWorldbook, now: 50 });

    expect(next).toMatchObject({
      id: 'wb-1', title: '新名', sourcePath: 'D:/st/world.json', sourceModifiedAt: 30,
      embedded: base.embedded, stGlobal: true, stGlobalSources: ['D:/st/settings.json'],
      createdAt: 10, updatedAt: 50, autoSaved: false,
    });
  });

  it('预设更新时保留来源路径与源文件修改时间', () => {
    const base = {
      id: 'preset-1', title: '旧名', preset: samplePreset, createdAt: 10, updatedAt: 20,
      sourcePath: 'D:/st/preset.json', sourceModifiedAt: 30,
    } satisfies PresetItem;

    const next = buildPresetSaveItem({ base, id: base.id, title: '新名', preset: samplePreset, now: 50 });

    expect(next).toMatchObject({
      id: 'preset-1', title: '新名', sourcePath: 'D:/st/preset.json', sourceModifiedAt: 30,
      createdAt: 10, updatedAt: 50, autoSaved: false,
    });
  });

  it('按 STE updatedAt 排序，并把源文件时间保留为独立溯源字段', () => {
    const mkWb = (id: string, updatedAt: number, sourceModifiedAt: number): WorldBookItem => ({
      id, title: id, worldbook: { entries: {} }, sourcePath: `D:/${id}.json`, sourceModifiedAt, createdAt: 1, updatedAt,
    });
    const mkPreset = (id: string, updatedAt: number, sourceModifiedAt: number): PresetItem => ({
      id, title: id, preset: samplePreset, sourcePath: `D:/${id}.json`, sourceModifiedAt, createdAt: 1, updatedAt,
    });
    const rows = buildAssetLibraryRows({
      worldbooks: [mkWb('new-ste', 300, 10), mkWb('old-ste', 200, 999)],
      presets: [mkPreset('preset-1', 250, 20)],
      regexes: [],
    });

    expect(rows.worldbook.map((row) => row.id)).toEqual(['new-ste', 'old-ste']);
    expect(rows.worldbook[0]).toMatchObject({ updatedAt: 300, sourceModifiedAt: 10 });
    expect(rows.worldbook[1]).toMatchObject({ updatedAt: 200, sourceModifiedAt: 999 });
    expect(rows.preset[0]).toMatchObject({ updatedAt: 250, sourceModifiedAt: 20 });
  });
});
