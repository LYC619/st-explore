import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemFs, type VaultFs, type VaultStat, type VaultTextBatchItem } from '@/lib/vault/fs';
import { createVault } from '@/lib/vault/vault-backend';
import { setActiveVault } from '@/lib/vault/active';
import { buildCharacterFromCard } from '@/lib/archive-db';
import { listCharacterIndex, listStoryIndex } from '@/lib/archive-index';
import * as maintenance from '@/lib/vault/file-maintenance';
import type { ArchiveCharacter, ArchiveStory } from '@/types/archive';

const DAY_MS = 24 * 60 * 60 * 1000;
const BASE_TIME = new Date('2026-10-01T08:00:00Z').getTime();

function makeStory(id: string, characterId: string, updatedAt: number): ArchiveStory {
  return {
    id,
    characterId,
    title: `故事-${id}`,
    createdAt: updatedAt,
    updatedAt,
    markers: [],
    meta: { modelsUsed: [], playTimeMs: null },
    session: {
      id: `sess-${id}`,
      title: `故事-${id}`,
      createdAt: updatedAt,
      character: { name: `角色-${characterId}` },
      user: { name: '玩家' },
      messages: [
        { id: 'm1', role: 'assistant', content: '开场楼层正文'.repeat(20) },
        { id: 'm2', role: 'user', content: '推进剧情' },
      ],
    },
  };
}

function createBatchedInstrumentedFs() {
  const mem = createMemFs();
  const stamps = new Map<string, number>();
  let clock = 1;
  const counts = {
    listSingle: 0,
    listBatch: 0,
    statSingle: 0,
    statBatch: 0,
    readTextSingle: 0,
    readTextBatch: 0,
    profileReadsTotal: 0,
    storyReadsTotal: 0,
  };

  const statOne = async (path: string): Promise<VaultStat> => {
    const raw = await mem.stat(path);
    const dump = mem.dump();
    const text = dump[path];
    return {
      ...raw,
      ...(raw.exists && !raw.isDir ? { size: text?.length ?? 0, modifiedAt: stamps.get(path) ?? 1 } : {}),
    };
  };

  const fs: VaultFs = {
    ...mem,
    trashFile: vi.fn(async (path: string) => mem.removeFile(path)),
    async writeText(path, content) {
      await mem.writeText(path, content);
      stamps.set(path, ++clock);
    },
    async list(dir) {
      counts.listSingle++;
      const entries = await mem.list(dir);
      const prefix = dir ? `${dir}/` : '';
      return entries.map((e) => ({
        ...e,
        ...(e.isDir ? {} : { modifiedAt: stamps.get(`${prefix}${e.name}`) ?? 1 }),
      }));
    },
    async listMany(dirs) {
      if (dirs.length === 0) return [];
      counts.listBatch += Math.ceil(dirs.length / 128);
      return Promise.all(
        dirs.map(async (dir) => {
          const entries = await mem.list(dir);
          const prefix = dir ? `${dir}/` : '';
          return entries.map((e) => ({
            ...e,
            ...(e.isDir ? {} : { modifiedAt: stamps.get(`${prefix}${e.name}`) ?? 1 }),
          }));
        }),
      );
    },
    async stat(path) {
      counts.statSingle++;
      return statOne(path);
    },
    async statMany(paths) {
      if (paths.length === 0) return [];
      counts.statBatch += Math.ceil(paths.length / 128);
      return Promise.all(paths.map(statOne));
    },
    async readText(path) {
      counts.readTextSingle++;
      if (path.endsWith('/档案.json')) counts.profileReadsTotal++;
      if (path.endsWith('/故事.json')) counts.storyReadsTotal++;
      return mem.readText(path);
    },
    async readTextMany(paths) {
      if (paths.length === 0) return [];
      counts.readTextBatch += Math.ceil(paths.length / 64);
      const out: VaultTextBatchItem[] = [];
      for (const path of paths) {
        try {
          if (path.endsWith('/档案.json')) counts.profileReadsTotal++;
          if (path.endsWith('/故事.json')) counts.storyReadsTotal++;
          out.push({ ok: await mem.readText(path) });
        } catch (err) {
          out.push({ error: err instanceof Error ? err.message : String(err) });
        }
      }
      return out;
    },
  };

  const resetCounts = () => {
    counts.listSingle = 0;
    counts.listBatch = 0;
    counts.statSingle = 0;
    counts.statBatch = 0;
    counts.readTextSingle = 0;
    counts.readTextBatch = 0;
    counts.profileReadsTotal = 0;
    counts.storyReadsTotal = 0;
  };

  return { mem, fs, counts, resetCounts };
}

afterEach(() => {
  vi.restoreAllMocks();
  setActiveVault(null);
});

describe('large vault responsiveness under batch IPC and concurrent auto-recycle', () => {
  it('collapses cold-start and page-switch IPC calls and avoids double-reading character profiles', async () => {
    const { fs, counts, resetCounts } = createBatchedInstrumentedFs();
    // Seed 160 characters and 320 stories directly via a writer vault to build realistic disk layout + summary index
    const seedVault = createVault(fs);
    for (let i = 0; i < 160; i++) {
      const cid = `char-${i}`;
      await fs.writeText(
        `角色/角色_${i}/档案.json`,
        JSON.stringify({ ...buildCharacterFromCard({ name: `角色_${i}` }), id: cid, updatedAt: BASE_TIME + i }),
      );
      for (let s = 0; s < 2; s++) {
        const sid = `story-${i}-${s}`;
        await fs.writeText(
          `角色/角色_${i}/故事/故事_${s}/故事.json`,
          JSON.stringify(makeStory(sid, cid, BASE_TIME + i * 10 + s)),
        );
      }
    }
    // Warm persistent story-summaries-v2.json once (simulating an existing user library)
    await seedVault.repo('archiveStories').listLight();

    // Reopen fresh vault session (cold in-memory caches, warm disk summary index)
    resetCounts();
    const liveVault = createVault(fs);
    setActiveVault(liveVault);

    const [chars, stories] = await Promise.all([listCharacterIndex(), listStoryIndex()]);
    expect(chars).toHaveLength(160);
    expect(stories).toHaveLength(320);

    // Every character profile must be read ONCE during buildIndex (pre-warming lightCache), never twice!
    expect(counts.profileReadsTotal).toBe(160);
    // Warm summary index means 0 story body reads on startup!
    expect(counts.storyReadsTotal).toBe(0);
    // Total batch + single IPC calls across 160 chars & 320 stories stays tiny (< 40 total vs ~2,500 previously)
    const startupIpcTotal =
      counts.listSingle + counts.listBatch + counts.statSingle + counts.statBatch + counts.readTextSingle + counts.readTextBatch;
    expect(startupIpcTotal).toBeLessThan(40);

    // Simulate switching pages (Home -> ChatHub -> Library)
    resetCounts();
    const [pageChars, pageStories] = await Promise.all([listCharacterIndex(), listStoryIndex()]);
    expect(pageChars).toHaveLength(160);
    expect(pageStories).toHaveLength(320);
    expect(counts.profileReadsTotal).toBe(0);
    expect(counts.storyReadsTotal).toBe(0);
    const switchIpcTotal =
      counts.listSingle + counts.listBatch + counts.statSingle + counts.statBatch + counts.readTextSingle + counts.readTextBatch;
    // 160 journal dir checks (2 chunks) + 320 story stats (3 chunks) = 5 batch IPC calls!
    expect(switchIpcTotal).toBeLessThanOrEqual(8);
  });

  it('never blocks listCharacterIndex/listStoryIndex while recycleExpiredFiles scans the vault, and never wipes the built index afterwards', async () => {
    const { mem, fs, counts, resetCounts } = createBatchedInstrumentedFs();
    vi.spyOn(Date, 'now').mockReturnValue(BASE_TIME);
    const vault = createVault(fs);
    setActiveVault(vault);

    await vault.repo('characters').put({ ...buildCharacterFromCard({ name: '将过期角色' }), id: 'to-expire' });
    await vault.repo('characters').remove('to-expire', { deleteFiles: true });
    for (let i = 0; i < 40; i++) {
      await fs.writeText(
        `角色/常驻_${i}/档案.json`,
        JSON.stringify({ ...buildCharacterFromCard({ name: `常驻_${i}` }), id: `live-${i}`, updatedAt: BASE_TIME + i }),
      );
      await fs.writeText(
        `角色/常驻_${i}/故事/主线/故事.json`,
        JSON.stringify(makeStory(`live-story-${i}`, `live-${i}`, BASE_TIME + i)),
      );
    }
    // Also populate nested archived extension directories to verify O(N) scanVaultFiles
    for (let e = 0; e < 25; e++) {
      await fs.writeText(`SillyTavern 归档/extensions/ext_${e}/manifest.json`, JSON.stringify({ display_name: `Ext ${e}` }));
    }

    // Reopen fresh session at +31 days so .ste/retained has a due expired operation
    let pauseWorldScan = false;
    let enteredScan!: () => void;
    const scanEntered = new Promise<void>((r) => { enteredScan = r; });
    let releaseScan!: () => void;
    const scanBarrier = new Promise<void>((r) => { releaseScan = r; });

    await fs.writeText('世界/00000000-0000-0000-0000-000000000001/000001.json', '{"worldId":"w"}');
    const gatedFs: VaultFs = {
      ...fs,
      async readText(path) {
        if (pauseWorldScan && path.startsWith('世界/')) {
          enteredScan();
          await scanBarrier;
        }
        return fs.readText(path);
      },
    };

    const sessionVault = createVault(gatedFs);
    setActiveVault(sessionVault);

    // Warm the index as Home does
    expect(await listCharacterIndex()).toHaveLength(40);
    expect(await listStoryIndex()).toHaveLength(40);

    // Start background recycleExpiredFiles and pause it mid-inventory
    pauseWorldScan = true;
    const recycling = maintenance.recycleExpiredFiles(sessionVault, BASE_TIME + 31 * DAY_MS);
    await scanEntered;

    // Crucial assertion #1: While recycleExpiredFiles is mid-scan, switching to Library / ChatHub MUST NOT hang!
    resetCounts();
    const [charsDuringScan, storiesDuringScan] = await Promise.all([listCharacterIndex(), listStoryIndex()]);
    expect(charsDuringScan).toHaveLength(40);
    expect(storiesDuringScan).toHaveLength(40);

    // Crucial assertion #2: Once recycleExpiredFiles finishes trashing the expired file,
    // the live vault index MUST remain intact (0 profile re-reads on the next page switch)!
    releaseScan();
    const recycleRes = await recycling;
    expect(recycleRes.removed).toHaveLength(1);
    expect(await mem.list('.ste/retained')).toEqual([]);

    resetCounts();
    const [charsAfterRecycle, storiesAfterRecycle] = await Promise.all([listCharacterIndex(), listStoryIndex()]);
    expect(charsAfterRecycle).toHaveLength(40);
    expect(storiesAfterRecycle).toHaveLength(40);
    expect(counts.profileReadsTotal).toBe(0);
    expect(counts.storyReadsTotal).toBe(0);
  });

  it('re-verifies references if a record mutation occurs concurrently during the unlocked recycle scan', async () => {
    const { fs } = createBatchedInstrumentedFs();
    vi.spyOn(Date, 'now').mockReturnValue(BASE_TIME);
    const vault = createVault(fs);
    setActiveVault(vault);

    await vault.repo('characters').put({ ...buildCharacterFromCard({ name: '待回收' }), id: 'victim' });
    await vault.repo('characters').remove('victim', { deleteFiles: true });
    const retainedFile = (await maintenance.scanVaultFiles(vault)).entries.find((e) => e.category === 'retained')!;

    await fs.writeText('世界/00000000-0000-0000-0000-000000000002/000001.json', '{"worldId":"w"}');
    let mutated = false;
    const racingFs: VaultFs = {
      ...fs,
      async readText(path) {
        const text = await fs.readText(path);
        if (!mutated && path.startsWith('世界/')) {
          mutated = true;
          // Concurrent user save attaches a reference to the retained file while unlocked scan is running
          await vault.repo<ArchiveCharacter & { refPath: string }>('characters').put({
            ...buildCharacterFromCard({ name: '并发引用者' }),
            id: 'holder',
            refPath: retainedFile.path,
          });
        }
        return text;
      },
    };
    const racingVault = createVault(racingFs);
    setActiveVault(racingVault);

    const res = await maintenance.recycleExpiredFiles(racingVault, BASE_TIME + 35 * DAY_MS);
    expect(res.removed).toEqual([]);
    expect((await fs.stat(retainedFile.path)).exists).toBe(true);
  });

  it('builds identical StoryIndexEntry projections via readStoryLightMany on a cold vault while keeping full story reads intact', async () => {
    const { mem, fs, counts, resetCounts } = createBatchedInstrumentedFs();
    let skeletonCalls = 0;
    const desktopFs: VaultFs = {
      ...fs,
      async readStoryLightMany(paths) {
        skeletonCalls += Math.ceil(paths.length / 16);
        return paths.map((p) => {
          const raw = JSON.parse(mem.dump()[p]);
          if (raw.session?.messages) {
            raw.session.messages = raw.session.messages.map((m: Record<string, unknown>) => ({
              ...(m.timestamp !== undefined ? { timestamp: m.timestamp } : {}),
              ...(m.rawData ? { rawData: m.rawData } : {}),
            }));
          }
          if (Array.isArray(raw.branches)) {
            raw.branches = raw.branches.map((b: Record<string, unknown>) => ({
              ...b,
              session: b.session && typeof b.session === 'object' ? { ...(b.session as object), messages: undefined } : b.session,
            }));
          }
          return { ok: JSON.stringify(raw) };
        });
      },
    };

    for (let i = 0; i < 20; i++) {
      const story: ArchiveStory = {
        ...makeStory(`cold-${i}`, 'char-0', BASE_TIME + i),
        session: {
          ...makeStory(`cold-${i}`, 'char-0', BASE_TIME + i).session,
          rawMetadata: { ste_catalog: { avatar: 'hero.png', fileName: `chat-${i}.jsonl`, aliases: ['主线'] } },
          messages: [
            { id: 'm1', role: 'assistant', content: '超长正文'.repeat(500), timestamp: 1700000000000 + i },
            { id: 'm2', role: 'user', content: '回复'.repeat(200), timestamp: 1700000060000 + i },
          ],
        },
        branches: [
          {
            id: `b-${i}`,
            name: 'IF支线',
            createdAt: BASE_TIME,
            updatedAt: BASE_TIME + 5,
            markers: [],
            session: {
              id: `bs-${i}`,
              title: 'IF支线',
              createdAt: BASE_TIME,
              character: { name: '角色' },
              user: { name: '玩家' },
              rawMetadata: { ste_catalog: { fileName: `branch-${i}.jsonl`, aliases: ['支线'] } },
              messages: [{ id: 'bm1', role: 'assistant', content: '支线大段正文'.repeat(500) }],
            },
          },
        ],
      };
      await desktopFs.writeText(`临时/冷故事_${i}/故事.json`, JSON.stringify(story));
    }

    // Reference baseline using unbatched full read
    const baselineVault = createVault(createMemFs());
    for (const [k, v] of Object.entries(mem.dump())) await baselineVault.fs.writeText(k, v);
    setActiveVault(baselineVault);
    const expectedIndex = await listStoryIndex();

    // Now test cold buildIndex via readStoryLightMany
    resetCounts();
    const fastVault = createVault(desktopFs);
    setActiveVault(fastVault);
    const actualIndex = await listStoryIndex();

    expect(actualIndex).toEqual(expectedIndex);
    expect(skeletonCalls).toBe(2); // 20 stories / 16 per chunk = 2 IPC calls
    expect(counts.storyReadsTotal).toBe(0); // 0 full story JSONs transferred over IPC during index build!

    // Explicit full get() still reads the untouched full story body + branch messages from disk
    const full = await fastVault.repo<ArchiveStory>('archiveStories').get('cold-0');
    expect(full?.session.messages[0].content).toContain('超长正文');
    expect(full?.branches?.[0].session.messages[0].content).toContain('支线大段正文');
  });
});
