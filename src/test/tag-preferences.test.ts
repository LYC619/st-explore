import { afterEach, describe, expect, it } from 'vitest';
import type { ArchiveCharacter } from '@/types/archive';
import type { STCharacterCard } from '@/lib/png-parser';
import {
  parseTag, makeTag, tagOptionsByCategory, BUILTIN_TAGS,
  syncNsfwTag, NSFW_TAG, SFW_TAG,
  ratingTier, RATING_TIER_PREFILL, applyRatingTierTag,
  migrateLegacyTag, migrateLegacyTags,
} from '@/lib/tag-taxonomy';
import { applyCharacterTagPatch, applyCharacterTypePatch } from '@/lib/character-tag-domain';
import {
  DEFAULT_LIBRARY_TAG_PREFERENCES,
  addCustomTagDefinition,
  addCustomCategory,
  buildLibraryFilterSections,
  buildManagedTagOptions,
  getChatTagOptions,
  getTagCategories,
  moveTag,
  normalizeLibraryTagPreferences,
  removeCustomTagDefinition,
  removeTagCategory,
  setTagChatVisibility,
  setTagVisibility,
} from '@/lib/library-tag-preferences';
import { getLibraryTagPreferences, saveLibraryTagPreferences } from '@/lib/archive-db';
import { roleplayLibraryTags } from '@/lib/roleplay/library-tags';
import { avatarKey } from '@/lib/roleplay/catalog';
import { createMemFs } from '@/lib/vault/fs';
import { createVault } from '@/lib/vault/vault-backend';
import { setActiveVault } from '@/lib/vault/active';

afterEach(() => setActiveVault(null));

describe('tag taxonomy (v2)', () => {
  it('parses category/label, falls back to 未分类, and handles empty subtag', () => {
    expect(parseTag('人物/少女')).toEqual({ category: '人物', label: '少女', raw: '人物/少女' });
    expect(parseTag('世界观/古风')).toEqual({ category: '世界观', label: '古风', raw: '世界观/古风' });
    expect(parseTag('女性')).toEqual({ category: '未分类', label: '女性', raw: '女性' });
    expect(parseTag('未知类/xx')).toEqual({ category: '未分类', label: '未知类/xx', raw: '未知类/xx' });
    expect(parseTag('玩法/').label).toBe('玩法/');
  });

  it('formats makeTag and aggregates tagOptionsByCategory without duplicates', () => {
    expect(makeTag('玩法', '养成')).toBe('玩法/养成');
    expect(makeTag('未分类', '自留')).toBe('自留');

    const opts = tagOptionsByCategory(['人物/少女', '人物/魔女', 'MyTag']);
    expect(opts['人物'].map((o) => o.label)).toEqual(expect.arrayContaining([...BUILTIN_TAGS['人物'], '魔女']));
    expect(opts['人物'].filter((o) => o.raw === '人物/少女')).toHaveLength(1);
    expect(opts['未分类'].map((o) => o.raw)).toEqual(['MyTag']);
  });

  it('syncs NSFW idempotently and links rating tiers with prefill values', () => {
    expect(syncNsfwTag(['人物/少女', SFW_TAG], true)).toEqual(['人物/少女', NSFW_TAG]);
    expect(syncNsfwTag(['人物/少女', NSFW_TAG], false)).toEqual(['人物/少女']);
    expect(syncNsfwTag(syncNsfwTag([], true), true)).toEqual([NSFW_TAG]);

    expect(ratingTier(5.5)).toBe('6分以下');
    expect(ratingTier(6)).toBe('及格');
    expect(ratingTier(7.5)).toBe('精品');
    expect(ratingTier(9)).toBe('神作');
    expect(ratingTier(10)).toBe('神作');
    expect(RATING_TIER_PREFILL).toMatchObject({ '6分以下': 3, 及格: 7, 精品: 8.5, 神作: 9.5 });

    const tags = ['评价/低创', '评价/我的备注', '人物/少女'];
    expect(applyRatingTierTag(tags, 9.5)).toEqual(['评价/我的备注', '人物/少女', '评价/神作']);
    expect(applyRatingTierTag(tags, undefined)).toEqual(['评价/我的备注', '人物/少女']);
  });

  it('migrates v1→v2 legacy tags idempotently and preserves conflicting/custom tags', () => {
    expect(migrateLegacyTag('评价/优秀')).toBe('评价/精品');
    expect(migrateLegacyTag('评价/踩雷')).toBe('评价/低创');
    expect(migrateLegacyTag('玩法/恋爱')).toBe('剧情/恋爱');
    expect(migrateLegacyTag('评价/神作')).toBe('评价/神作');
    expect(migrateLegacyTag('人物/男性')).toBe('人物/男性');
    expect(migrateLegacyTag('玩法/日常')).toBe('玩法/日常');
    expect(migrateLegacyTag('其他/自留')).toBe('其他/自留');
    expect(migrateLegacyTag('作者/A')).toBe('作者/A');
    expect(migrateLegacyTag('人物/自定义')).toBe('人物/自定义');
    expect(migrateLegacyTag('https://example.com/a')).toBe('https://example.com/a');
    expect(migrateLegacyTag('自留')).toBe('自留');

    const r = migrateLegacyTags(['评价/优秀', '玩法/恋爱', '人物/男性']);
    expect(r).toEqual({ tags: ['评价/精品', '剧情/恋爱', '人物/男性'], changed: true });
    expect(migrateLegacyTags(r.tags)).toEqual({ tags: r.tags, changed: false });
    expect(migrateLegacyTags(['评价/优秀', '评价/精品'])).toEqual({ tags: ['评价/优秀', '评价/精品'], changed: false });
    expect(migrateLegacyTags(['评价/不错', '评价/一般'])).toEqual({ tags: ['评价/不错', '评价/一般'], changed: false });
  });
});

describe('character tag domain', () => {
  const card = {} as STCharacterCard;
  const character = (extra: Partial<ArchiveCharacter> = {}): ArchiveCharacter => ({
    id: 'c1', name: '测试', card, tags: [], status: '未开始', createdAt: 1, updatedAt: 1, ...extra,
  });

  it('keeps legacy low ratings numeric, syncs NSFW, derives exclusive rating tiers, and stores exclusive Type', () => {
    expect(applyCharacterTagPatch(character({ rating: 3, tags: ['评价/低创'] }), { tags: ['评价/低创', '人物/少女'] }))
      .toMatchObject({ tags: ['人物/少女', '评价/6分以下'] });
    expect(applyCharacterTagPatch(character({ tags: ['评价/未评分'] }), { rating: 0 }))
      .toMatchObject({ rating: 0, tags: ['评价/6分以下'] });

    expect(applyCharacterTagPatch(character(), { tags: ['卡面/NSFW'] })).toMatchObject({ tags: ['卡面/NSFW'], nsfw: true });
    expect(applyCharacterTagPatch(character({ tags: ['卡面/NSFW'], nsfw: true }), { nsfw: false })).toMatchObject({ tags: [], nsfw: false });

    expect(applyCharacterTagPatch(character({ tags: ['评价/低创', '人物/少女'] }), { rating: 8 })).toMatchObject({
      tags: ['人物/少女', '评价/精品'], rating: 8,
    });
    expect(() => applyCharacterTagPatch(character({ tags: ['评价/精品'], rating: 8 }), { tags: ['评价/神作'] })).toThrow('评价档位');
    expect(() => applyCharacterTagPatch(character(), { tags: ['评价/神作'] })).toThrow('评价档位');

    expect(applyCharacterTypePatch(character({ tags: ['类型/剧情', '人物/少女'], type: '剧情' }), '人物'))
      .toEqual({ type: '人物', tags: ['人物/少女'] });
  });
});

describe('library tag preferences', () => {
  it('shows new tags and remembers deletion of default, legacy and custom tags after normalization', () => {
    const added = addCustomTagDefinition(normalizeLibraryTagPreferences(undefined), '人物', '机械生命');
    expect(buildManagedTagOptions([], added).some((tag) => tag.raw === '人物/机械生命')).toBe(true);
    const deleted = normalizeLibraryTagPreferences(removeCustomTagDefinition(added, '人物/少女'));
    expect(buildManagedTagOptions(['人物/少女'], deleted).some((tag) => tag.raw === '人物/少女')).toBe(false);
    const legacyDeleted = removeCustomTagDefinition(deleted, '评价/低创');
    expect(buildManagedTagOptions(['评价/低创'], legacyDeleted).some((tag) => tag.raw === '评价/6分以下')).toBe(false);
    const restored = addCustomTagDefinition(deleted, '人物', '少女');
    expect(buildManagedTagOptions([], restored).some((tag) => tag.raw === '人物/少女')).toBe(true);
  });

  it('does not reclassify deleted custom groups or revive deleted builtin groups from assigned tags', () => {
    const added = addCustomTagDefinition(addCustomCategory(normalizeLibraryTagPreferences(undefined), '历史'), '历史', '三国');
    const deleted = normalizeLibraryTagPreferences(removeTagCategory(added, '历史'));
    expect(buildManagedTagOptions(['历史/三国'], deleted).some((tag) => tag.raw === '历史/三国')).toBe(false);
    const noRating = removeTagCategory(deleted, '评价');
    expect(buildManagedTagOptions([], noRating, [{ tags: [], rating: 8 }] as unknown as ArchiveCharacter[]).some((tag) => tag.category === '评价')).toBe(false);
    expect(getTagCategories(noRating)).not.toContain('评价');
  });

  it('counts evaluation filters from actual ratings and reveals renamed legacy hidden filters', () => {
    const characters = [
      { tags: [] }, { tags: ['评价/低创'] },
      { rating: 0, tags: ['评价/未评分'] }, { rating: 8, tags: ['评价/低创'] },
    ] as ArchiveCharacter[];
    const options = buildManagedTagOptions(characters.flatMap((c) => c.tags), { ...DEFAULT_LIBRARY_TAG_PREFERENCES, hidden: [] }, characters);
    expect(options.find((o) => o.raw === '评价/未评分')?.count).toBe(2);
    expect(options.find((o) => o.raw === '评价/精品')?.count).toBe(1);
    expect(options.find((o) => o.raw === '评价/6分以下')).toMatchObject({ count: 1, builtIn: true });
    expect(options.some((o) => o.label === '低创' || o.raw === '评价/低创')).toBe(false);

    const shown = setTagVisibility({ ...DEFAULT_LIBRARY_TAG_PREFERENCES, hidden: ['评价/低创'] }, '评价/6分以下', true);
    expect(buildManagedTagOptions(['评价/低创'], shown).find((item) => item.raw === '评价/6分以下')?.visible).toBe(true);
  });

  it('preserves default hidden list on first use, respects explicit empty hidden list, and sanitizes corrupt data', () => {
    expect(DEFAULT_LIBRARY_TAG_PREFERENCES.hidden).toEqual([
      '卡面/SFW', '卡面/NSFW', '评价/未评分', '评价/及格', '评价/精品', '评价/神作', '评价/6分以下',
    ]);
    expect(normalizeLibraryTagPreferences(undefined).hidden).toEqual(DEFAULT_LIBRARY_TAG_PREFERENCES.hidden);
    expect(normalizeLibraryTagPreferences({ version: 1, customTags: [], order: [], hidden: [] }).hidden).toEqual([]);

    expect(normalizeLibraryTagPreferences({
      version: 1,
      customTags: [' 世界观/蒸汽朋克 ', '世界观/蒸汽朋克', '', 42],
      order: ['世界观/蒸汽朋克', '世界观/蒸汽朋克', null],
      hidden: ['人物/少女', '人物/少女', false],
    })).toEqual({
      version: 1,
      customCategories: [],
      customTags: ['世界观/蒸汽朋克'],
      categoryOrder: [],
      order: ['世界观/蒸汽朋克'],
      hidden: ['人物/少女'],
      chatVisible: DEFAULT_LIBRARY_TAG_PREFERENCES.chatVisible,
    });
  });

  it('rejects reserved/duplicate/blank categories & tags and strips persisted 类型 categories', () => {
    expect(() => addCustomCategory(DEFAULT_LIBRARY_TAG_PREFERENCES, '类型')).toThrow('内置分类');
    expect(() => addCustomCategory(DEFAULT_LIBRARY_TAG_PREFERENCES, '  ')).toThrow('标签组名称不能为空');
    expect(() => addCustomCategory(DEFAULT_LIBRARY_TAG_PREFERENCES, '人物')).toThrow('标签组已存在');
    expect(() => addCustomTagDefinition(DEFAULT_LIBRARY_TAG_PREFERENCES, '人物', '   ')).toThrow('标签名称不能为空');
    expect(() => addCustomTagDefinition(DEFAULT_LIBRARY_TAG_PREFERENCES, '人物', '少女')).toThrow('标签已存在');

    const cleaned = normalizeLibraryTagPreferences({
      version: 1,
      customCategories: ['类型', '作者'],
      customTags: ['类型/男性向', '剧情/双男主'],
      categoryOrder: ['类型', '作者'],
      order: [],
      hidden: [],
    });
    expect(cleaned.customCategories).toEqual(['作者']);
    expect(cleaned.customTags).toEqual(['剧情/双男主']);
    expect(cleaned.categoryOrder).toEqual(['作者']);
  });

  it('merges built-in/custom/assigned tags in user order, folds uncategorized, hides unused, and mutates immutably', () => {
    const preferences = normalizeLibraryTagPreferences({
      version: 1,
      customTags: ['世界观/蒸汽朋克', '我的收藏'],
      order: ['世界观/蒸汽朋克', '人物/少女'],
      hidden: ['人物/成女'],
    });
    const options = buildManagedTagOptions(['人物/少女', '人物/少女', '剧情/悬疑', '旧标签'], preferences);
    expect(options.slice(0, 2).map((option) => option.raw)).toEqual(['世界观/蒸汽朋克', '人物/少女']);
    expect(options.find((option) => option.raw === '世界观/蒸汽朋克')).toMatchObject({ builtIn: false, count: 0, visible: true });
    expect(options.find((option) => option.raw === '人物/成女')?.visible).toBe(false);
    expect(options.find((option) => option.raw === '旧标签')).toMatchObject({ category: '未分类', count: 1 });

    const assigned = ['人物/少女', '剧情/悬疑', '标签1', '标签2', '标签3', '标签4', '标签5', '标签6', '标签7'];
    const foldOpts = buildManagedTagOptions(assigned, normalizeLibraryTagPreferences(undefined));
    const collapsed = buildLibraryFilterSections(foldOpts, false);
    const expanded = buildLibraryFilterSections(foldOpts, true);
    expect(collapsed.categories.flatMap((s) => s.options).map((o) => o.raw)).toContain('人物/成女');
    expect(collapsed.uncategorized).toMatchObject({ hasMore: true });
    expect(collapsed.uncategorized.options).toHaveLength(6);
    expect(expanded.uncategorized).toMatchObject({ hasMore: false });
    expect(expanded.uncategorized.options).toHaveLength(7);

    const withCat = addCustomCategory(normalizeLibraryTagPreferences(undefined), '历史');
    expect(buildLibraryFilterSections(buildManagedTagOptions([], withCat), false, withCat).categories.map((s) => s.category)).toContain('历史');
    const usedOnly = buildLibraryFilterSections(buildManagedTagOptions(['人物/少女'], withCat), false, withCat, true);
    expect(usedOnly.categories.map((s) => s.category)).toEqual(['人物']);
    expect(usedOnly.categories[0].options.map((o) => o.raw)).toEqual(['人物/少女']);

    const withChildren = addCustomTagDefinition(addCustomTagDefinition(withCat, '历史', '三国'), '历史', '明朝');
    expect(withChildren.customTags).toEqual(['历史/三国', '历史/明朝']);
    expect(getTagCategories({ ...withChildren, categoryOrder: ['历史'] })[0]).toBe('历史');

    const base = normalizeLibraryTagPreferences(undefined);
    const added = addCustomTagDefinition(base, '世界观', '蒸汽朋克');
    const shownCardFace = setTagVisibility(added, '卡面/NSFW', true);
    const moved = moveTag(shownCardFace, ['人物/少女', '剧情/悬疑', '世界观/蒸汽朋克'], '世界观/蒸汽朋克', 0);
    const removed = removeCustomTagDefinition(moved, '世界观/蒸汽朋克');
    expect(base.customTags).toEqual([]);
    expect(shownCardFace.hidden).not.toContain('卡面/NSFW');
    expect(moved.order.slice(0, 3)).toEqual(['世界观/蒸汽朋克', '人物/少女', '剧情/悬疑']);
    expect(removed.customTags).not.toContain('世界观/蒸汽朋克');
    expect(removed.order).not.toContain('世界观/蒸汽朋克');
  });
});

describe('chat tag preferences & vault isolation', () => {
  it('uses library choices for arbitrary labels independently of sidebar visibility', () => {
    const preferences = normalizeLibraryTagPreferences({
      version: 1, hidden: ['待重读'], chatVisible: ['待重读', '我的分组/待续'], customCategories: ['我的分组'],
    });
    const cards = [{ id: 'a', tags: ['待重读'] }, { id: 'b', tags: ['缺总结', '我的分组/待续'] }];
    const projected = roleplayLibraryTags(cards, preferences, {});
    expect(getChatTagOptions(preferences).map((option) => option.raw)).toEqual(['待重读', '我的分组/待续']);
    expect(projected.tags.map((tag) => tag.name)).toEqual(['待重读', '待续']);
    expect(projected.tag_map[avatarKey('a')]).toEqual([projected.tags[0].id]);
    expect(projected.tag_map[avatarKey('b')]).toEqual([projected.tags[1].id]);
  });

  it('migrates former default selection, keeps explicit empty selection, and cleans up deleted tags/categories', () => {
    const old = normalizeLibraryTagPreferences({ version: 1 });
    expect(old.chatVisible).toHaveLength(8);
    expect(normalizeLibraryTagPreferences({ version: 1, chatVisible: [] }).chatVisible).toEqual([]);
    expect(normalizeLibraryTagPreferences({ version: 1, chatVisible: [' 待重读 ', '待重读', '', 42] }).chatVisible).toEqual(['待重读']);
    expect(getChatTagOptions({ ...old, chatVisible: [] })).toEqual([]);

    let preferences = normalizeLibraryTagPreferences({ version: 1, customCategories: ['归档'], chatVisible: ['类型/人物', '缺总结', '归档/待查'] });
    preferences = setTagChatVisibility(preferences, '类型/人物', false);
    preferences = removeCustomTagDefinition(preferences, '缺总结');
    preferences = removeTagCategory(preferences, '归档');
    expect(getChatTagOptions(preferences)).toEqual([]);
    expect(preferences.chatVisible).toEqual([]);
  });

  it('stores selection in 库信息.json and keeps two vaults separate after reopen', async () => {
    const first = createMemFs();
    const second = createMemFs();
    setActiveVault(createVault(first));
    const saved = setTagChatVisibility(normalizeLibraryTagPreferences({ version: 1, chatVisible: [] }), '待重读', true);
    await saveLibraryTagPreferences(saved);
    expect(JSON.parse(await first.readText('库信息.json')).libraryTags.chatVisible).toEqual(['待重读']);
    setActiveVault(createVault(second));
    await saveLibraryTagPreferences({ ...saved, chatVisible: ['待补录'] });
    setActiveVault(createVault(first));
    expect((await getLibraryTagPreferences()).chatVisible).toEqual(['待重读']);
    setActiveVault(createVault(second));
    expect((await getLibraryTagPreferences()).chatVisible).toEqual(['待补录']);
  });
});
