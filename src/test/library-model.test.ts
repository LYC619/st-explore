import { describe, expect, it } from 'vitest';
import type { ArchiveCharacter } from '@/types/archive';
import {
  filterCharacters,
  reconcileSelection,
  sortCharacters,
  toggleTagFilter,
  type LibraryFilterState,
} from '@/lib/library-query';
import {
  buildLibraryGroups,
  collapseLibraryGroups,
  LIBRARY_GROUP_BY_OPTIONS,
} from '@/lib/library-grouping';
import {
  buildLibraryFilterSections,
  buildManagedTagOptions,
  normalizeLibraryTagPreferences,
  scopeLibraryTagOptions,
} from '@/lib/library-tag-preferences';
import { readLibraryReturnState, writeLibraryReturnState } from '@/lib/library-return-state';
import { setCurrentVaultId } from '@/lib/vault/vault-scope';

function character(id: string, extra: Partial<ArchiveCharacter> = {}): ArchiveCharacter {
  return {
    id,
    name: id,
    card: {},
    tags: [],
    status: '未开始',
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  } as ArchiveCharacter;
}

const baseFilters: LibraryFilterState = { search: '', type: 'all', tags: {} };

describe('library query rules', () => {
  it('finds truly unscored imports from the rating field, even with legacy or stale tags', () => {
    const chars = [
      character('new import'),
      character('legacy unrated', { tags: ['评价/低创'] }),
      character('zero', { rating: 0, tags: ['评价/未评分'] }),
      character('rated', { rating: 8, tags: ['评价/未评分', '评价/低创'] }),
    ];
    expect(filterCharacters(chars, { ...baseFilters, tags: { 评价: ['评价/未评分'] } }).map((c) => c.id))
      .toEqual(['new import', 'legacy unrated']);
    expect(filterCharacters(chars, { ...baseFilters, tags: { 评价: ['评价/低创'] } }).map((c) => c.id))
      .toEqual(['zero']);
    expect(filterCharacters(chars, { ...baseFilters, tags: { 评价: ['评价/精品'] } }).map((c) => c.id))
      .toEqual(['rated']);
  });

  it('supports OR within a tag category and AND across categories', () => {
    const chars = [
      character('恋爱悬疑', { tags: ['剧情/恋爱', '剧情/悬疑', '玩法/RPG'] }),
      character('只有恋爱', { tags: ['剧情/恋爱', '玩法/模拟'] }),
      character('只有悬疑', { tags: ['剧情/悬疑', '玩法/RPG'] }),
    ];
    expect(filterCharacters(chars, {
      ...baseFilters,
      tags: { 剧情: ['剧情/恋爱', '剧情/悬疑'], 玩法: ['玩法/RPG'] },
    }).map((c) => c.id)).toEqual(['恋爱悬疑', '只有悬疑']);
  });

  it('matches original name, local display name, and local tags', () => {
    const named = [character('原始名', { displayMeta: { name: '展示名' } })];
    expect(filterCharacters(named, { ...baseFilters, search: '展示' })).toHaveLength(1);
    expect(filterCharacters(named, { ...baseFilters, search: '原始' })).toHaveLength(1);

    const tagged = [
      character('历史角色', { tags: ['历史/三国'] }),
      character('现代角色', { tags: ['世界观/现代'] }),
    ];
    expect(filterCharacters(tagged, { ...baseFilters, search: '三国' }).map((c) => c.id)).toEqual(['历史角色']);
  });

  it('keeps missing numeric values at the end in both directions', () => {
    const chars = [
      character('未评分'),
      character('低分', { rating: 2 }),
      character('高分', { rating: 9 }),
    ];
    expect(sortCharacters(chars, 'rating', true).map((c) => c.id)).toEqual(['低分', '高分', '未评分']);
    expect(sortCharacters(chars, 'rating', false).map((c) => c.id)).toEqual(['高分', '低分', '未评分']);
  });

  it('keeps type single-select, toggles multi-select groups, clears legacy evaluation alias, and reconciles selection', () => {
    expect(toggleTagFilter({}, '剧情', '剧情/恋爱')).toEqual({ 剧情: ['剧情/恋爱'] });
    expect(toggleTagFilter({ 剧情: ['剧情/恋爱'] }, '剧情', '剧情/悬疑')).toEqual({
      剧情: ['剧情/恋爱', '剧情/悬疑'],
    });
    expect(toggleTagFilter({ 剧情: ['剧情/恋爱', '剧情/悬疑'] }, '剧情', '剧情/恋爱')).toEqual({
      剧情: ['剧情/悬疑'],
    });
    expect(toggleTagFilter({ 剧情: ['剧情/恋爱'] }, '类型', '人物')).toEqual({
      剧情: ['剧情/恋爱'],
      类型: ['人物'],
    });
    expect(toggleTagFilter({ 剧情: ['剧情/恋爱'], 类型: ['人物'] }, '类型', '剧情')).toEqual({
      剧情: ['剧情/恋爱'],
      类型: ['剧情'],
    });
    expect(toggleTagFilter({ 评价: ['评价/低创'] }, '评价', '评价/6分以下')).toEqual({});
    expect(reconcileSelection(new Set(['a', 'b', 'hidden']), ['b', 'c'])).toEqual(new Set(['b']));
  });
});

describe('library grouped card wall & collapse', () => {
  it('keeps the current order and every card once when grouping is disabled', () => {
    const cards = [character('c'), character('a'), character('b')];
    const groups = buildLibraryGroups(cards, 'none');
    expect(groups).toHaveLength(1);
    expect(groups[0].items.map((card) => card.id)).toEqual(['c', 'a', 'b']);
  });

  it('groups by fixed type order and rating tiers, keeping missing/unrated last', () => {
    const byType = buildLibraryGroups([
      character('none'),
      character('fan', { type: '同人' }),
      character('plot', { type: '剧情' }),
      character('person', { type: '人物' }),
    ], 'type');
    expect(byType.map((group) => group.label)).toEqual(['人物', '剧情', '同人', '未分类']);
    expect(byType.flatMap((group) => group.items.map((card) => card.id))).toEqual(['person', 'plot', 'fan', 'none']);

    const byRating = buildLibraryGroups([
      character('pass', { rating: 6 }),
      character('unrated'),
      character('great', { rating: 9 }),
      character('low', { rating: 5.5 }),
      character('fine', { rating: 8 }),
    ], 'rating');
    expect(byRating.map((group) => group.label)).toEqual(['神作', '精品', '及格', '6分以下', '未评分']);
  });

  it('groups evaluation tags from current scores without exposing legacy low-tier labels', () => {
    const groups = buildLibraryGroups([
      character('legacy', { tags: ['评价/低创'] }),
      character('low', { rating: 3, tags: ['评价/低创'] }),
      character('high', { rating: 9, tags: ['评价/低创'] }),
    ], 'tag', { tagCategory: '评价' });
    expect(groups.find((group) => group.label === '未评分')?.items.map((item) => item.id)).toEqual(['legacy']);
    expect(groups.find((group) => group.label === '6分以下')?.items.map((item) => item.id)).toEqual(['low']);
    expect(groups.find((group) => group.label === '神作')?.items.map((item) => item.id)).toEqual(['high']);
    expect(groups.some((group) => group.label === '低创')).toBe(false);
  });

  it('groups recent updates by calendar date instead of collapsing one import week', () => {
    const day = 24 * 60 * 60 * 1000;
    const now = new Date('2026-08-11T12:00:00+08:00').getTime();
    const groups = buildLibraryGroups([
      character('today', { updatedAt: now - 2 * 60 * 60 * 1000 }),
      character('yesterday', { updatedAt: now - day }),
      character('same-week-a', { updatedAt: now - 3 * day }),
      character('same-week-b', { updatedAt: now - 3 * day - 60 * 60 * 1000 }),
      character('older', { updatedAt: now - 15 * day }),
    ], 'updated', { now });

    expect(groups.map((group) => group.label)).toEqual(['今天', '昨天', '8月8日', '7月27日']);
    expect(groups[2].items.map((card) => card.id)).toEqual(['same-week-a', 'same-week-b']);
  });

  it('replaces author grouping with a selectable first-level tag category', () => {
    const groups = buildLibraryGroups([
      character('unknown'),
      character('first', { tags: ['作者/甲'] }),
      character('second', { tags: ['作者/乙'] }),
      character('multiple', { tags: ['作者/甲', '作者/乙'] }),
    ], 'tag', { tagCategory: '作者' });

    expect(LIBRARY_GROUP_BY_OPTIONS.map((option) => String(option.value))).not.toContain('creator');
    expect(LIBRARY_GROUP_BY_OPTIONS.some((option) => option.value === 'tag')).toBe(true);
    expect(groups.map((group) => group.label)).toEqual(['甲', '乙', '未设置']);
    expect(groups[0].items.map((card) => card.id)).toEqual(['first', 'multiple']);
    expect(groups[1].items.map((card) => card.id)).toEqual(['second', 'multiple']);
    expect(groups[2].items.map((card) => card.id)).toEqual(['unknown']);
  });

  it('collapses each group to 2 rows, respects expanded/unmeasured/small groups, and scales with columns', () => {
    const cards = (n: number) => Array.from({ length: n }, (_, i) => character(`c${i}`));
    const [collapsed] = collapseLibraryGroups([{ key: 'g', label: '甲', items: cards(20) }], 4, new Set());
    expect(collapsed.visible).toHaveLength(8);
    expect(collapsed.hiddenCount).toBe(12);

    const [fits] = collapseLibraryGroups([{ key: 'g', label: '甲', items: cards(6) }], 4, new Set());
    expect(fits.visible).toHaveLength(6);
    expect(fits.hiddenCount).toBe(0);

    const [expanded] = collapseLibraryGroups([{ key: 'g', label: '甲', items: cards(20) }], 4, new Set(['g']));
    expect(expanded.visible).toHaveLength(20);
    expect(expanded.hiddenCount).toBe(0);

    const [unmeasured] = collapseLibraryGroups([{ key: 'g', label: '甲', items: cards(20) }], 0, new Set());
    expect(unmeasured.visible).toHaveLength(20);
    expect(unmeasured.hiddenCount).toBe(0);

    const sample = [{ key: 'g', label: '甲', items: cards(20) }];
    expect(collapseLibraryGroups(sample, 2, new Set())[0].visible).toHaveLength(4);
    expect(collapseLibraryGroups(sample, 6, new Set())[0].visible).toHaveLength(12);
  });
});

describe('library scoped facet counts & zero-count active facets', () => {
  const preferences = normalizeLibraryTagPreferences({
    version: 1,
    customCategories: ['作者'],
    customTags: ['作者/未使用'],
    categoryOrder: ['剧情', '评价', '作者'],
    order: ['剧情/悬疑', '作者/某人', '评价/精品'],
    hidden: ['人物/少女'],
  });

  function plotLibrary() {
    const characters = [
      ...Array.from({ length: 18 }, (_, index) => character(`plot-${index}`, {
        name: index < 3 ? `Sun ${index}` : `Moon ${index}`,
        type: '剧情',
        rating: index < 6 ? 8 : 6.5,
        tags: ['剧情/悬疑', '作者/某人'],
      })),
      ...Array.from({ length: 6 }, (_, index) => character(`other-${index}`, {
        name: `Sun other ${index}`,
        type: '人物',
        rating: 8,
        tags: ['剧情/悬疑', '其他类型专属'],
      })),
      character('unclassified', { rating: 9, tags: ['无类型专属'] }),
    ];
    const options = buildManagedTagOptions(characters.flatMap((item) => item.tags), preferences, characters);
    return { characters, options };
  }

  it('counts six premium cards among eighteen plot cards without narrowing by selected tags', () => {
    const { characters, options } = plotLibrary();
    const filters: LibraryFilterState = { search: '', type: '剧情', tags: { 评价: ['评价/精品'] } };
    const scoped = scopeLibraryTagOptions(options, characters, filters);

    expect(scoped.find((item) => item.raw === '评价/精品')?.count).toBe(6);
    expect(scoped.find((item) => item.raw === '剧情/悬疑')?.count).toBe(18);
    expect(scoped.find((item) => item.raw === '其他类型专属')?.count).toBe(0);
    expect(filterCharacters(characters, filters)).toHaveLength(6);
    const otherFilters: LibraryFilterState = { ...filters, tags: { 评价: ['评价/神作'] } };
    expect(scopeLibraryTagOptions(options, characters, otherFilters)).toEqual(scoped);
    expect(options.find((item) => item.raw === '评价/精品')?.count).toBe(12);
  });

  it('combines type with search rules, supports unclassified/all types, and preserves metadata on empty match', () => {
    const { characters, options } = plotLibrary();
    const scoped = scopeLibraryTagOptions(options, characters, { search: '  sUn  ', type: '剧情' });
    expect(scoped.find((item) => item.raw === '评价/精品')?.count).toBe(3);
    expect(scoped.find((item) => item.raw === '剧情/悬疑')?.count).toBe(3);
    expect(scoped.find((item) => item.raw === '其他类型专属')?.count).toBe(0);

    const byTag = scopeLibraryTagOptions(options, characters, { search: '作者/某人', type: 'all' });
    expect(byTag.find((item) => item.raw === '剧情/悬疑')?.count).toBe(18);

    const none = scopeLibraryTagOptions(options, characters, { search: '', type: 'none' });
    expect(none.find((item) => item.raw === '无类型专属')?.count).toBe(1);
    expect(none.find((item) => item.raw === '评价/神作')?.count).toBe(1);
    expect(none.find((item) => item.raw === '剧情/悬疑')?.count).toBe(0);
    expect(scopeLibraryTagOptions(options, characters, { search: '', type: 'all' })).toEqual(options);

    const original = structuredClone(options);
    const empty = scopeLibraryTagOptions(options, characters, { search: 'missing', type: '剧情' });
    expect(empty).toEqual(options.map((item) => ({ ...item, count: 0 })));
    expect(empty.find((item) => item.raw === '作者/未使用')).toMatchObject({ category: '作者', count: 0 });
    expect(empty.find((item) => item.raw === '人物/少女')?.visible).toBe(false);
    expect(options).toEqual(original);
  });

  it('counts each character once per normalized label and derives rating tiers from actual ratings', () => {
    const characters = [
      character('low', { rating: 0, tags: ['评价/低创', '评价/6分以下', '剧情/悬疑', '剧情/悬疑', ' 剧情/悬疑 ', '作者/某人', '作者/某人'] }),
      character('premium', { rating: 8, tags: ['评价/低创', '评价/精品', '评价/精品', '剧情/悬疑'] }),
      character('unrated', { tags: ['评价/低创', '评价/6分以下', '评价/未评分', '旧标签', '旧标签'] }),
    ];
    const options = buildManagedTagOptions(characters.flatMap((item) => item.tags), preferences, characters);
    const scoped = scopeLibraryTagOptions(options, characters, { search: '', type: 'all' });

    expect(scoped.find((item) => item.raw === '剧情/悬疑')?.count).toBe(2);
    expect(scoped.find((item) => item.raw === '作者/某人')?.count).toBe(1);
    expect(scoped.find((item) => item.raw === '旧标签')?.count).toBe(1);
    expect(scoped.find((item) => item.raw === '评价/6分以下')?.count).toBe(1);
    expect(scoped.find((item) => item.raw === '评价/精品')?.count).toBe(1);
    expect(scoped.find((item) => item.raw === '评价/未评分')?.count).toBe(1);
    expect(scoped.some((item) => item.raw === '评价/低创')).toBe(false);
  });

  it('keeps selected zero-count built-in, custom, rating-alias, and beyond-fold uncategorized labels visible', () => {
    const { characters, options } = plotLibrary();
    const scoped = scopeLibraryTagOptions(options, characters, { search: 'missing', type: '剧情' });
    const active = { 评价: ['评价/精品'], 作者: ['作者/某人'], 未分类: ['其他类型专属'] };
    const sections = buildLibraryFilterSections(scoped, false, preferences, true, Object.values(active).flat());

    expect(sections.categories.flatMap((section) => section.options).map((item) => [item.raw, item.count]))
      .toEqual([['评价/精品', 0], ['作者/某人', 0]]);
    expect(sections.uncategorized.options.map((item) => [item.raw, item.count])).toEqual([['其他类型专属', 0]]);
    expect(toggleTagFilter(active, '评价', '评价/精品')).toEqual({ 作者: ['作者/某人'], 未分类: ['其他类型专属'] });
    const cleared = buildLibraryFilterSections(scoped, false, preferences, true, []);
    expect(cleared.categories).toEqual([]);
    expect(cleared.uncategorized.total).toBe(0);

    const aliasOpts = buildManagedTagOptions(['评价/低创'], preferences).map((item) => ({ ...item, count: 0 }));
    const aliasSections = buildLibraryFilterSections(aliasOpts, false, preferences, true, ['评价/低创', '人物/少女']);
    expect(aliasSections.categories.flatMap((section) => section.options).map((item) => item.raw)).toEqual(['评价/6分以下']);

    const uncatOpts = buildManagedTagOptions(['标签1', '标签2', '标签3', '标签4', '标签5', '标签6', '标签7', '标签8'], preferences)
      .map((item) => (item.raw === '标签8' ? { ...item, count: 0 } : item));
    const uncatSections = buildLibraryFilterSections(uncatOpts, false, preferences, true, ['标签8']);
    expect(uncatSections.uncategorized.options.map((item) => item.raw)).toEqual(['标签1', '标签2', '标签3', '标签4', '标签5', '标签6', '标签8']);
    expect(uncatSections.uncategorized.total).toBe(8);
    expect(uncatSections.uncategorized.hasMore).toBe(true);
  });
});

describe('library return state', () => {
  it.each(['grid', 'list', 'review'])('restores sorting and filters after opening a character from %s', (mode) => {
    localStorage.setItem('ste-library-view', mode);
    const state = { searchQuery: '旅人', tagFilters: {}, typeFilter: 'all' as const, sortKey: 'added' as const, sortAsc: true };
    writeLibraryReturnState(state);
    expect(readLibraryReturnState()).toEqual(state);
  });

  it('keeps page, scroll and expanded groups scoped to the selected vault', () => {
    const state = {
      searchQuery: '',
      tagFilters: {},
      typeFilter: 'all' as const,
      sortKey: 'recent' as const,
      sortAsc: false,
      browse: { page: 3, scrollTop: 480, expandedGroups: ['人物'], layout: 'grid' },
    };
    try {
      setCurrentVaultId('browse-a');
      writeLibraryReturnState(state);
      setCurrentVaultId('browse-b');
      expect(readLibraryReturnState()).toBeUndefined();
      setCurrentVaultId('browse-a');
      expect(readLibraryReturnState()).toEqual(state);
    } finally {
      setCurrentVaultId(null);
    }
  });
});
