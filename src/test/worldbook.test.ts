import { describe, expect, it } from 'vitest';
import {
  parseKeys,
  normalizeEntry,
  parseWorldBook,
  exportWorldBook,
  DEFAULT_ENTRY,
  type WorldBook,
} from '@/types/worldbook';
import { changeWorldbookUid } from '@/lib/worldbook-uid';
import { appendEntries } from '@/lib/worldbook-entry-copy';
import { applyEntryFilters, type EntryFilterCriteria } from '@/hooks/use-entry-filters';

describe('parseKeys', () => {
  it('splits comma-separated strings, trims arrays, filters nulls, and preserves regex slashes', () => {
    expect(parseKeys('alpha, beta ,  gamma')).toEqual(['alpha', 'beta', 'gamma']);
    expect(parseKeys(['  a ', '', 'b'])).toEqual(['a', 'b']);
    expect(parseKeys('')).toEqual([]);
    expect(parseKeys(['a', null, undefined, 'b'] as unknown)).toEqual(['a', 'b']);
    expect(parseKeys(['/dark.*night/i'])).toEqual(['/dark.*night/i']);
  });
});

describe('normalizeEntry', () => {
  it('fills missing fields from DEFAULT_ENTRY, parses keys, preserves explicit false/0, and keeps unknown fields', () => {
    const entry = normalizeEntry({}, 7);
    expect(entry.uid).toBe(7);
    expect(entry.position).toBe(DEFAULT_ENTRY.position);
    expect(entry.order).toBe(DEFAULT_ENTRY.order);
    expect(entry.enabled).toBe(true);
    expect(entry.key).toEqual([]);

    const withKeys = normalizeEntry({ key: 'sword, shield', keysecondary: 'metal' }, 1);
    expect(withKeys.key).toEqual(['sword', 'shield']);
    expect(withKeys.keysecondary).toEqual(['metal']);

    const falsy = normalizeEntry({ enabled: false, selective: false, order: 0 }, 2);
    expect(falsy.enabled).toBe(false);
    expect(falsy.selective).toBe(false);
    expect(falsy.order).toBe(0);

    expect(normalizeEntry({ someFutureField: 'keep-me' }, 3).someFutureField).toBe('keep-me');
  });

  it('handles ST disable inversion and legacy snake_case / string position / selectiveLogic / name fields', () => {
    expect(normalizeEntry({ disable: true }, 0).enabled).toBe(false);
    expect(normalizeEntry({ disable: false }, 0).enabled).toBe(true);
    expect(normalizeEntry({ enabled: false }, 0).enabled).toBe(false);
    expect(normalizeEntry({}, 0).enabled).toBe(true);

    const legacy = normalizeEntry({
      keys: ['a'], secondary_keys: ['b'], insertion_order: 50, case_sensitive: true,
      scan_depth: 10, exclude_recursion: true, group_weight: 30, automation_id: 'auto',
    }, 0);
    expect(legacy).toMatchObject({
      key: ['a'], keysecondary: ['b'], order: 50, caseSensitive: true,
      scanDepth: 10, excludeRecursion: true, groupWeight: 30, automationId: 'auto',
    });
    expect((legacy as Record<string, unknown>).keys).toBeUndefined();
    expect((legacy as Record<string, unknown>).insertion_order).toBeUndefined();

    expect(normalizeEntry({ position: 'before_char' }, 0).position).toBe(0);
    expect(normalizeEntry({ position: 'after_char' }, 0).position).toBe(1);
    expect(normalizeEntry({ position: 'at_depth' }, 0).position).toBe(6);
    expect(normalizeEntry({ position: -1 }, 0).enabled).toBe(false);
    expect(normalizeEntry({ selectiveLogic: 4 }, 0).selectiveLogic).toBe(0);
    expect(normalizeEntry({ name: 'My Memo' }, 0).comment).toBe('My Memo');
    expect(normalizeEntry({ name: 'n', comment: 'c' }, 0).comment).toBe('c');
  });
});

describe('parseWorldBook & exportWorldBook round-trip', () => {
  it('parses uid-keyed objects and arrays, preserving top-level originalData', () => {
    const fromObj = parseWorldBook({
      name: 'My Book', description: 'desc',
      entries: { '0': { uid: 0, key: 'a', content: 'A' }, '1': { uid: 1, key: 'b', content: 'B' } },
    });
    expect(Object.keys(fromObj.entries)).toHaveLength(2);
    expect(fromObj.entries['0'].content).toBe('A');
    expect(fromObj.entries['1'].key).toEqual(['b']);
    expect(fromObj.originalData).toMatchObject({ name: 'My Book', description: 'desc' });
    expect(fromObj.originalData?.entries).toBeUndefined();

    const fromArr = parseWorldBook({ entries: [{ uid: 5, key: 'x', content: 'X' }, { uid: 9, key: 'y', content: 'Y' }] });
    expect(fromArr.entries['5'].content).toBe('X');
    expect(fromArr.entries['9'].content).toBe('Y');
  });

  it('preserves metadata, enforces record-key === String(uid), and writes ST disable without leaking enabled', () => {
    const source = { name: 'RoundTrip', description: 'd', entries: { '0': { uid: 0, key: ['sword', 'shield'], content: 'c' } } };
    const out = JSON.parse(exportWorldBook(parseWorldBook(source)));
    expect(out).toMatchObject({ name: 'RoundTrip', description: 'd' });
    expect(out.entries['0'].key).toEqual(['sword', 'shield']);
    expect(out.entries['0'].content).toBe('c');

    const mismatched = JSON.parse(exportWorldBook(parseWorldBook({ entries: { '99': { uid: 5, content: 'c' } } })));
    expect(Object.keys(mismatched.entries)).toEqual(['5']);
    expect(mismatched.entries['5'].uid).toBe(5);

    const disabledWb = parseWorldBook({ entries: { '0': { uid: 0, disable: true, content: 'c' } } });
    expect(disabledWb.entries['0'].enabled).toBe(false);
    const disabledOut = JSON.parse(exportWorldBook(disabledWb));
    expect(disabledOut.entries['0'].disable).toBe(true);
    expect(disabledOut.entries['0'].enabled).toBeUndefined();
  });
});

describe('worldbook UID editing & sorting', () => {
  const mkUidBook = (): WorldBook => ({
    entries: {
      '10': { ...DEFAULT_ENTRY, uid: 10, content: '保留正文', extension: { enabled: true } },
      '2': { ...DEFAULT_ENTRY, uid: 2, content: '另一条' },
    },
  });

  it('preserves stable selection keys and exports the new UID without losing data', () => {
    const original = mkUidBook();
    const changed = changeWorldbookUid(original, '10', 0);
    expect(changed.entries['10'].uid).toBe(0);
    expect(original.entries['10'].uid).toBe(10);
    const parsed = parseWorldBook(JSON.parse(exportWorldBook(changed)));
    expect(Object.keys(parsed.entries)).toEqual(['0', '2']);
    expect(parsed.entries['0']).toMatchObject({ uid: 0, content: '保留正文', extension: { enabled: true } });
  });

  it.each([-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])('rejects invalid UID %s', (uid) => {
    expect(() => changeWorldbookUid(mkUidBook(), '10', uid)).toThrow('非负安全整数');
  });

  it('rejects duplicate UID and missing selection, and sorts UID numerically in both directions', () => {
    expect(() => changeWorldbookUid(mkUidBook(), '10', 2)).toThrow('已被占用');
    expect(() => changeWorldbookUid(mkUidBook(), 'missing', 9)).toThrow('不存在');

    const entries = Object.entries(changeWorldbookUid(mkUidBook(), '10', 1).entries);
    const criteria: EntryFilterCriteria = {
      searchQuery: '', searchScope: 'all', filterConstant: false, filterKeyword: false,
      filterVector: false, filterEnabled: false, filterDisabled: false, filterPosition: 'all', sortMode: 'uid',
    };
    expect(applyEntryFilters(entries, criteria).map(([, e]) => e.uid)).toEqual([1, 2]);
    expect(applyEntryFilters(entries, { ...criteria, sortMode: 'uid-desc' }).map(([, e]) => e.uid)).toEqual([2, 1]);
  });
});

describe('appendEntries cross-book copy', () => {
  const mkBook = (uids: number[]): WorldBook => ({
    entries: Object.fromEntries(uids.map((u) => [String(u), normalizeEntry({ uid: u, key: [`k${u}`], content: `c${u}` }, u)])),
    originalData: { name: '目标' },
  });

  it('assigns sequential UIDs past target max, deep-clones entries, and starts at 0 for empty target', () => {
    const target = mkBook([0, 5]);
    const src = mkBook([0, 1]);
    const out = appendEntries(target, Object.values(src.entries));
    expect(Object.keys(out.entries).sort()).toEqual(['0', '5', '6', '7'].sort());
    expect(out.entries['6']).toMatchObject({ uid: 6, content: 'c0' });
    expect(out.entries['7'].content).toBe('c1');
    expect(out.entries['5'].content).toBe('c5');
    expect(out.originalData).toEqual({ name: '目标' });

    const empty = mkBook([]);
    const srcEntry = normalizeEntry({ uid: 9, key: ['原'], content: '原文' }, 9);
    const cloned = appendEntries(empty, [srcEntry]);
    expect(Object.keys(cloned.entries)).toEqual(['0']);
    expect(Object.keys(empty.entries)).toEqual([]);
    cloned.entries['0'].content = '改过';
    cloned.entries['0'].key.push('新增');
    expect(srcEntry.content).toBe('原文');
    expect(srcEntry.key).toEqual(['原']);
  });
});
