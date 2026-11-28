import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { ALL_STORES, closeDB, DB_NAME, DB_VERSION, openDB } from '@/lib/idb';
import { createIdbRepo } from '@/lib/repo/idb-repo';

beforeEach(() => {
  closeDB();
  vi.stubGlobal('indexedDB', new IDBFactory());
});

afterEach(() => {
  closeDB();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function createPartialDB(version: number, stores: readonly string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, version);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const name of stores) {
        const s = db.createObjectStore(name, { keyPath: 'id' });
        s.createIndex('updatedAt', 'updatedAt', { unique: false });
        s.createIndex('title', 'title', { unique: false });
      }
    };
    req.onsuccess = () => { req.result.close(); resolve(); };
    req.onerror = () => reject(req.error);
  });
}

describe('idb 公共连接层与事务提交边界', () => {
  it('全新环境建齐全部 store 并对重复调用返回同一连接单例', async () => {
    const db = await openDB();
    expect(db.version).toBe(DB_VERSION);
    for (const name of ALL_STORES) expect(db.objectStoreNames.contains(name)).toBe(true);
    expect(await openDB()).toBe(db);
  });

  it('自愈：版本已到位或高于代码常量但缺 store 时，以实际版本+1 补建', async () => {
    await createPartialDB(DB_VERSION, ['books', 'worldbooks']);
    const db = await openDB();
    expect(db.version).toBe(DB_VERSION + 1);
    for (const name of ALL_STORES) expect(db.objectStoreNames.contains(name)).toBe(true);
    expect(db.transaction('summaries', 'readonly').objectStore('summaries')).toBeTruthy();

    closeDB();
    vi.stubGlobal('indexedDB', new IDBFactory());
    await createPartialDB(DB_VERSION + 3, ['books']);
    const higher = await openDB();
    expect(higher.version).toBe(DB_VERSION + 4);
    for (const name of ALL_STORES) expect(higher.objectStoreNames.contains(name)).toBe(true);
  });

  it('本地版本高于代码常量且 store 齐全：原样打开，不额外升级', async () => {
    await createPartialDB(DB_VERSION + 3, ALL_STORES);
    const db = await openDB();
    expect(db.version).toBe(DB_VERSION + 3);
    for (const name of ALL_STORES) expect(db.objectStoreNames.contains(name)).toBe(true);
  });

  it('does not acknowledge a write when its transaction aborts after the request succeeds', async () => {
    const repo = createIdbRepo('archiveStories');
    const original = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
      const request = original.apply(this, args);
      request.addEventListener('success', () => this.transaction.abort());
      return request;
    });
    await expect(repo.put({ id: 'cancelled-story', updatedAt: 1 })).rejects.toThrow();
    expect(await repo.get('cancelled-story')).toBeUndefined();
  });

  it('returns only after a successful write is committed', async () => {
    const repo = createIdbRepo('archiveStories');
    let complete = false;
    const original = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
      this.transaction.addEventListener('complete', () => { complete = true; });
      return original.apply(this, args);
    });
    await repo.put({ id: 'saved-story', updatedAt: 1 });
    expect(complete).toBe(true);
  });
});
