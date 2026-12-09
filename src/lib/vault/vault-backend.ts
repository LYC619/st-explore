/**
 * 文件库后端（2.0 阶段7.2b）：store → 明文文件 的映射策略层，实现 Repo 契约。
 *
 * 铁律（task_plan 阶段7.2 映射设计十条）：
 * - 永不删不认识的文件：remove/重写只碰规格内命名的文件，目录非空自动保留；
 * - 故事.json 是故事唯一真源；聊天.jsonl / 分支·X.jsonl 是随保存重生成的派生 ST 工作版（只写不读）；
 * - 档案.json 等 JSON 记录整对象往返，未知键（用户手加字段）原样保留；
 * - 重名标题 ensureUnique 语义加 ·N；改名/改绑定优先 rename（文件夹带着用户文件一起搬）。
 *
 * 目录布局（相对库根）：
 *   角色/<名>/档案.json + 卡片.png + 故事/<名>/(故事.json + 聊天.jsonl + 分支·X.jsonl + 记录文件)
 *   临时/<名>/（未绑定故事，同构） 临时/记录/（孤儿总结与故事树） 临时/卡片/（处理区暂存卡）
 *   资产/世界书|预设|正则/<title>.json（ST 兼容 + 顶层 __ste） 资产/模板/（总结·评分模板）
 *
 * 索引：id → 相对路径（角色/故事记文件夹，其余记文件），首次访问全量扫描惰性建立，
 * put/remove 就地维护。读走 id→记录缓存 + 并行 IO（阶段9.1）；put/remove 只失效缓存，
 * 下次读回盘，保证序列化往返真实。
 */
import type { StoreName } from '@/lib/idb';
import type { BaseRecord, PutOptions, Repo } from '@/lib/repo/idb-repo';
import type { ArchiveCharacter, ArchiveStory } from '@/types/archive';
import type { SummaryItem, SummaryTemplate } from '@/types/summary';
import { ALL_SUMMARY_FILE_PREFIXES, SUMMARY_STORAGE_PREFIXES } from '@/types/summary';
import type { StoryTree } from '@/types/story-tree';
import type { WorldBookItem, WorldBook } from '@/types/worldbook';
import type { PresetItem } from '@/types/preset';
import type { CardItem } from '@/types/character-card';
import type { RatingTemplateItem } from '@/types/rating';
import type { RegexCollectionItem } from '@/types/regex';
import { getPresetPresentation } from '@/lib/preset-presentation';
import { parsePreset, exportPreset } from '@/lib/preset-parser';
import { serializeChatJsonl } from '@/lib/adapters/st/chat-jsonl';
import type { VaultEntry, VaultFs, VaultStat } from './fs';
import { joinPath, parentDir, baseName } from './fs';
import { safeName, ensureUnique } from './naming';
import { serializeFrontmatter, parseFrontmatter } from './frontmatter';
import { recoverCharacterJournals } from '@/lib/portrait-journal';
import { mutationCoordinator } from './mutation-coordinator';
import { saveCharacterFiles, recoverCharacterSaves } from './character-save';
import { sha256 } from 'js-sha256';
import { executeFileRemoval, recoverFileMaintenance, moveRecordFile } from './file-maintenance';
import { BoundedRecordCache, type FullCacheOptions } from './bounded-record-cache';
import { toStoryIndex } from '@/lib/story-index';
import { notifyRecordChanged } from '@/lib/repo/changes';
import { toAssetIndex, type IndexedAsset } from '@/lib/asset-index-entry';
import { StorySummaryIndex, fileStamp } from './story-summary-index';

type PackageDependencyStore = 'characters' | 'worldbooks' | 'presets' | 'regexes';

export interface VaultBackend {
  repo<T extends BaseRecord>(store: StoreName): Repo<T>;
  /** 库文件系统（组件读记录外的旁路文件用，如角色 立绘/；只读为宜） */
  fs: VaultFs;
  /** 记录在库内的相对路径（角色/故事=文件夹，其余=文件）；未入索引返回 undefined */
  pathOf(store: StoreName, id: string): Promise<string | undefined>;
  /** Retry recovery and reject new mutations while any journal remains unresolved. */
  assertCharacterWritable(id: string): Promise<void>;
  /** Explicit refresh of just the asset subtree after external file changes. */
  refreshAssets?(store: 'presets'): Promise<void>;
  registerRestoredRecord?(store: StoreName, id: string, file: string): Promise<void>;
  /** Publish a complete staged story with one directory rename. Caller holds the story queue. */
  publishStoryDirectory?(storyId: string, stagedDirectory: string, isCurrent?: () => boolean): Promise<string>;
  /** A full, uncached read with no journal recovery; import previews must not mutate disk. */
  peekRecord?<T extends BaseRecord>(store: StoreName, id: string): Promise<T | undefined>;
  /** New dependencies are staged too, so a failed PNG write cannot strand a partial character. */
  publishPackageDependency?(store: PackageDependencyStore, item: BaseRecord, packageId: string, isCurrent?: () => boolean): Promise<void>;
}

/** 文件库承接的 store（'books' 已退役不进文件库） */
const VAULT_STORES = [
  'characters',
  'archiveStories',
  'summaries',
  'stories',
  'worldbooks',
  'presets',
  'regexes',
  'cards',
  'summaryTemplates',
  'ratingTemplates',
  'archiveMeta',
] as const;
type VaultStore = (typeof VAULT_STORES)[number];

const DIR_CHAR = '角色';
const DIR_TEMP = '临时';
const DIR_TEMP_RECORDS = '临时/记录';
const DIR_TEMP_CARDS = '临时/卡片';
const DIR_ASSET_WB = '资产/世界书';
const DIR_ASSET_PRESET = '资产/预设';
const DIR_ASSET_REGEX = '资产/正则';
const DIR_ASSET_TPL = '资产/模板';
const DIR_STORIES = '故事'; // 角色文件夹下的故事子目录名
const FILE_PROFILE = '档案.json';
const FILE_CARD_PNG = '卡片.png';
const FILE_STORY = '故事.json';
const FILE_CHAT = '聊天.jsonl';
const FILE_ARCHIVE_META = '库信息.json';
const BRANCH_PREFIX = '分支·';
const TREE_PREFIX = '故事树·';
const TPL_SUMMARY_PREFIX = '总结模板·';
const TPL_RATING_PREFIX = '评分模板·';
/** 临时/ 下这两个名字是布局保留目录，未绑定故事的文件夹不得占用 */
const TEMP_RESERVED = ['记录', '卡片'];

const toJson = (v: unknown) => JSON.stringify(v, null, 2);
const canonicalJson = (value: unknown) => JSON.stringify(value, (_key, child) => child && typeof child === 'object' && !Array.isArray(child)
  ? Object.fromEntries(Object.keys(child).sort().map(key => [key, child[key]])) : child);
const sameRecord = (left: unknown, right: unknown) => canonicalJson(left) === canonicalJson(right);
const REPRESENTATION_KEY = '__ste_normalized_v1';

/** A representation hint only: editing the native ST content invalidates it immediately. */
function losslessMeta(rec: BaseRecord, native: unknown, payload: unknown, decoded: unknown): Record<string, unknown> {
  const metadata = steMeta(rec);
  if (sameRecord(payload, decoded)) return metadata;
  if (Object.hasOwn(metadata, REPRESENTATION_KEY)) throw new Error('资产内部表示字段冲突，已停止写入');
  return { ...metadata, [REPRESENTATION_KEY]: { format: 'ste-normalized-v1', digest: sha256(canonicalJson(native)), payload } };
}
function restoreRepresentation(metadata: Record<string, unknown>, native: unknown, decoded: unknown) {
  const hint = metadata[REPRESENTATION_KEY] as { format?: unknown; digest?: unknown; payload?: unknown } | undefined;
  if (!hint || hint.format !== 'ste-normalized-v1') return { metadata, payload: decoded };
  const clean = { ...metadata }; delete clean[REPRESENTATION_KEY];
  return { metadata: clean, payload: hint.digest === sha256(canonicalJson(native)) ? hint.payload : decoded };
}

/** IO 并发上限：客户端每次读文件都是一趟 IPC，串行读几十张卡是加载慢的主因 */
const IO_LIMIT = 8;

/** 按并发上限跑 IO 任务，结果保持原序（fn 内部自行吞错时对应位置为其返回值） */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i]);
    }),
  );
  return out;
}

/** 资产文件的 __ste 元数据键（进 ST 兼容 JSON 顶层，ST 导入时会忽略） */
function steMeta(rec: BaseRecord): Record<string, unknown> {
  const src = rec as unknown as Record<string, unknown>;
  // The payload lives in ST's normal fields; all record metadata, including unknown
  // provenance from portable imports, must survive the __ste round trip.
  return Object.fromEntries(Object.entries(src).filter(([key]) => !['worldbook', 'preset', 'rules'].includes(key)));
}

/** frontmatter 文件：除 content 外全部字段进头部（JSON 值行），body=content */
function serializeMd(rec: BaseRecord): string {
  const { content, ...fields } = rec as BaseRecord & { content?: string };
  return serializeFrontmatter(fields, content ?? '');
}

/**
 * 故事列表投影：剥掉主线正文与分支，换成一个楼数。
 * 楼数必须在这里算——正文一旦剥掉，调用方就没法再数了（列表要显示「N 楼」）。
 */
function stripStoryBody(rec: BaseRecord | null): BaseRecord | null {
  return rec ? toStoryIndex(rec as ArchiveStory) : null;
}

export interface VaultOptions {
  /** Shared full-record LRU: defaults to 32 MiB estimated JS bytes / 128 records. */
  fullCache?: FullCacheOptions;
}

export function createVault(fs: VaultFs, options: VaultOptions = {}): VaultBackend {
  const coordinator = mutationCoordinator(fs);
  let observedRevision = coordinator.revision;
  const mutate = <T>(task: () => Promise<T>): Promise<T> => coordinator.queue.enqueue('records', async () => {
    try { await ensureIndex(); await recoverMaintenance(); return await task(); }
    catch (error) { resetIndex(); maintenanceRecovered = false; throw error; }
    finally { observedRevision = ++coordinator.revision; }
  });
  // ---- 索引：id → 相对路径 ----
  const idx = new Map<VaultStore, Map<string, string>>(VAULT_STORES.map((s) => [s, new Map()]));
  const of = (s: VaultStore) => idx.get(s)!;
  let indexReady: Promise<void> | null = null;
  function resetIndex() {
    for (const [store, entries] of idx) {
      for (const id of entries.keys()) invalidate(store, id, false);
      entries.clear();
    }
    indexReady = null;
  }
  const ensureIndex = async () => {
    if (observedRevision !== coordinator.revision) {
      if (indexReady) await indexReady;
      resetIndex();
      maintenanceRecovered = false;
      observedRevision = coordinator.revision;
    }
    return indexReady ??= buildIndex();
  };
  let maintenanceRecovery: Promise<void> | null = null;
  let maintenanceRecovered = false;
  let presetRevision = 0;
  let presetRefresh: Promise<void> | null = null;

  async function recoverMaintenance(): Promise<void> {
    // Recover once per vault session; failed mutations reopen this gate.
    if (maintenanceRecovered) return;
    const pending = maintenanceRecovery ??= (async () => { await recoverCharacterSaves(fs); await recoverFileMaintenance(fs); })();
    try { await pending; maintenanceRecovered = true; }
    finally { if (maintenanceRecovery === pending) maintenanceRecovery = null; }
  }

  // ---- 记录读缓存（阶段9.1 性能）：id → 记录本体 ----
  // 读时填充；put/remove 只失效不回填（下次读回盘，序列化往返保持真实，测试不被缓存遮蔽）。
  // 故事在读取前校验磁盘大小与修改时间；其他类型仍沿用各自刷新／恢复入口。
  //
  // 两池分开（阶段 D1）：light 池装的是剥掉大字段的投影，绝不能回填 full 池——
  // 否则后续 get() 会拿到缺 pngBase64 / session 的记录，保存时把卡面与正文一起写没。
  const recCache = new BoundedRecordCache<BaseRecord>(options.fullCache);
  const lightCache = new Map<VaultStore, Map<string, BaseRecord>>(VAULT_STORES.map((s) => [s, new Map()]));
  const cacheVersions = new Map<VaultStore, Map<string, number>>(VAULT_STORES.map((s) => [s, new Map()]));
  const pendingReads = new Map<string, { version: number; promise: Promise<BaseRecord | null> }>();
  const cacheKey = (store: VaultStore, id: string) => `${store}:${id}`;
  const storyStamps = new Map<string, string>();

  async function recoverCharacter(id: string, dir: string, requireClean = false): Promise<void> {
    const reports = await recoverCharacterJournals(dir, id, fs);
    // A journal can appear after an earlier cache hit. Recovery reads the current
    // profile; neither a cached snapshot nor an older in-flight read can outlive it.
    // Persistent blocked/cleanup-warning journals must evict stale snapshots,
    // but must not broadcast another retry to the portrait currently reading.
    if (reports.length) invalidate('characters', id, reports.every(report => report.action !== 'blocked' && report.warnings.length === 0));
    const blocked = reports.find((report) => report.action === 'blocked' || requireClean && report.warnings.length > 0);
    if (blocked) {
      const error = new Error(blocked.warnings.join('；'));
      Object.assign(error, { code: 'portrait-recovery-required', characterId: id, operationId: blocked.operationId });
      throw error;
    }
  }

  async function batchList(dirs: string[]): Promise<VaultEntry[][]> {
    if (dirs.length === 0) return [];
    if (fs.listMany) return fs.listMany(dirs);
    return mapLimit(dirs, IO_LIMIT, (dir) => fs.list(dir));
  }

  async function batchStat(paths: string[]): Promise<VaultStat[]> {
    if (paths.length === 0) return [];
    if (fs.statMany) return fs.statMany(paths);
    return mapLimit(paths, IO_LIMIT, (p) => fs.stat(p));
  }

  async function batchReadText(paths: string[]): Promise<Array<{ ok: string } | { error: string }>> {
    if (paths.length === 0) return [];
    if (fs.readTextMany) return fs.readTextMany(paths);
    return mapLimit(paths, IO_LIMIT, async (p) => {
      try { return { ok: await fs.readText(p) }; }
      catch (err) { return { error: err instanceof Error ? err.message : String(err) }; }
    });
  }

  interface PrecheckedMeta {
    skipCleanPortraitCheck?: boolean;
    storyStat?: VaultStat;
    presetStat?: VaultStat;
  }

  async function readRecordCached(
    store: VaultStore,
    id: string,
    path: string,
    light = false,
    prechecked?: PrecheckedMeta,
  ): Promise<BaseRecord | null> {
    // Only these stores have projections. Other listLight calls still return
    // full payloads and must share the bounded pool instead of bypassing its cap.
    light = light && (store === 'characters' || store === 'archiveStories' || store === 'worldbooks' || store === 'presets' || store === 'regexes');
    if (store === 'characters' && !prechecked?.skipCleanPortraitCheck) await recoverCharacter(id, path);
    if (store === 'archiveStories') {
      const stat = prechecked?.storyStat ?? await fs.stat(joinPath(path, FILE_STORY));
      if (!stat.exists) { invalidate(store, id, false); return null; }
      const stamp = fileStamp(stat);
      if (stamp) {
        if (storyStamps.get(id) !== stamp) invalidate(store, id, false);
        storyStamps.set(id, stamp);
      }
    }
    if (store === 'presets' && !(prechecked?.presetStat ? prechecked.presetStat.exists : (await fs.stat(path)).exists)) {
      if (of(store).get(id) === path) { of(store).delete(id); invalidate(store, id, false); }
      return null;
    }
    const key = cacheKey(store, id);
    const hit = light ? lightCache.get(store)!.get(id) : recCache.get(key);
    if (hit) return light ? structuredClone(hit) : hit;
    const version = cacheVersions.get(store)!.get(id) ?? 0;
    const pendingKey = `${light ? 'light' : 'full'}:${key}`;
    let pending = pendingReads.get(pendingKey);
    if (!pending || pending.version !== version) {
      const promise = (async () => {
        const rec = light ? await readRecordLight(store, path) : await readRecord(store, path);
        if (store === 'archiveStories' && rec?.id !== id) return null;
        // An old read may finish after a mutation; its callers keep that snapshot,
        // but it cannot repopulate either cache or be joined by a newer version.
        if (rec && version === (cacheVersions.get(store)!.get(id) ?? 0)) {
          if (light) lightCache.get(store)!.set(id, rec);
          else recCache.retain(key, rec);
        }
        return rec;
      })();
      pending = { version, promise };
      pendingReads.set(pendingKey, pending);
    }
    try {
      const rec = await pending.promise;
      // The disk result belongs to the cache/in-flight operation. Every caller
      // receives a separate object, including callers of oversized uncached reads.
      return rec ? structuredClone(rec) : null;
    } finally {
      if (pendingReads.get(pendingKey) === pending) pendingReads.delete(pendingKey);
    }
  }

  /** 记录变更后两池一起失效，避免 light 池留着旧标题/旧楼数 */
  function invalidate(store: VaultStore, id: string, notify = true): void {
    if (store === 'presets') presetRevision++;
    const versions = cacheVersions.get(store)!;
    versions.set(id, (versions.get(id) ?? 0) + 1);
    recCache.delete(cacheKey(store, id));
    lightCache.get(store)!.delete(id);
    if (notify) notifyRecordChanged(store, id);
  }

  const warnSkip = (_path: string, err: unknown) => console.warn('[vault] 跳过无法读取的文件:', err instanceof Error ? err.name : 'UnknownError');

  /** 目录整体改名后，把所有 store 里位于旧前缀下的索引路径同步搬过去 */
  function fixupPrefixes(from: string, to: string): void {
    for (const [store, m] of idx) {
      for (const [id, p] of m) {
        if (p === from || p.startsWith(from + '/')) {
          m.set(id, to + p.slice(from.length));
          // Reads that captured the old path must not be joined after a move.
          invalidate(store, id, false);
        }
      }
    }
  }

  async function readJson(path: string): Promise<Record<string, unknown> | null> {
    try {
      return JSON.parse(await fs.readText(path)) as Record<string, unknown>;
    } catch (err) {
      warnSkip(path, err);
      return null;
    }
  }

  /**
   * 在 parent 下找不撞名的 stem：对每个 ext（目录传 ['']）拼出的名字都不占用才算空闲。
   * selfNames=本记录当前占用的名字（改名时先让位给自己，避免 ·N 无谓递增）；
   * reserve=布局保留名（如 临时/ 下的 记录、卡片），即使目录还不存在也视为占用。
   */
  async function uniqueStem(parent: string, stem: string, exts: string[], selfNames: string[] = [], reserve: string[] = []): Promise<string> {
    const taken = new Set((await fs.list(parent)).map((e) => e.name.toLowerCase()));
    for (const r of reserve) taken.add(r.toLowerCase());
    for (const s of selfNames) taken.delete(s.toLowerCase());
    const free = (s: string) => exts.every((e) => !taken.has((s + e).toLowerCase()));
    if (free(stem)) return stem;
    for (let i = 2; ; i++) {
      const cand = `${stem}·${i}`;
      if (free(cand)) return cand;
    }
  }

  // ---- 全量扫描（惰性建索引） ----

  async function scanSteJsonDir(dir: string, store: VaultStore, depth = 0, m = of(store), cache = lightCache.get(store)!): Promise<void> {
    if (depth > 12) throw new Error('预设目录过深，请整理后重新读取');
    const entries = (await fs.list(dir)).filter(entry => !entry.isSymlink);
    if (store === 'presets') for (const entry of entries) if (entry.isDir) await scanSteJsonDir(joinPath(dir, entry.name), store, depth + 1, m, cache);
    const files = entries.filter((e) => !e.isDir && e.name.endsWith('.json'));
    const paths = files.map((e) => joinPath(dir, e.name));
    const rawItems = fs.readTextMany ? await batchReadText(paths) : null;
    await mapLimit(paths.map((path, idx) => ({ path, rawItem: rawItems ? rawItems[idx] : null })), IO_LIMIT, async ({ path, rawItem }) => {
      let rec: Record<string, unknown> | null = null;
      if (rawItem) {
        if ('ok' in rawItem) {
          try { rec = JSON.parse(rawItem.ok) as Record<string, unknown>; }
          catch (err) { warnSkip(path, err); }
        } else {
          warnSkip(path, new Error(rawItem.error));
        }
      } else {
        rec = await readJson(path);
      }
      const ste = rec?.__ste as Record<string, unknown> | undefined;
      // 无 __ste = 用户自己放进来的 ST 文件，不认领（也永不删改）
      if (ste && typeof ste.id === 'string') {
        m.set(ste.id, path);
        try {
          const item = store === 'worldbooks' ? decodeWorldbook(rec!)
            : store === 'presets' ? decodePreset(rec!, path) : decodeRegexes(rec!);
          if (item) cache.set(ste.id, toAssetIndex(item as IndexedAsset));
        } catch (error) { warnSkip(path, error); }
      }
    });
  }

  async function scanMdFile(path: string, m: Map<string, string>): Promise<void> {
    try {
      const { fields } = parseFrontmatter(await fs.readText(path));
      if (typeof fields.id === 'string') m.set(fields.id, path);
    } catch (err) {
      warnSkip(path, err);
    }
  }

  async function buildIndex(): Promise<void> {
    try { await recoverMaintenance(); }
    catch (error) {
      // No scanning has started yet; repairing a blocked journal must let this
      // same vault retry, including after a successful fixed-path schema read.
      indexReady = null;
      throw error;
    }
    // 1. 角色：角色/*/档案.json（同步预热 lightCache，避免首屏紧接着二次重读全部档案.json）
    const chars = of('characters');
    const charLight = lightCache.get('characters')!;
    const charDirs = (await fs.list(DIR_CHAR)).filter((e) => e.isDir).map((e) => joinPath(DIR_CHAR, e.name));
    if (fs.statMany && fs.readTextMany && charDirs.length > 0) {
      const profilePaths = charDirs.map((dir) => joinPath(dir, FILE_PROFILE));
      const profileStats = await batchStat(profilePaths);
      const existingIndices: number[] = [];
      const existingPaths: string[] = [];
      for (let i = 0; i < charDirs.length; i++) {
        if (profileStats[i]?.exists) {
          existingIndices.push(i);
          existingPaths.push(profilePaths[i]);
        }
      }
      const profileTexts = await batchReadText(existingPaths);
      const textByIndex = new Map<number, { ok: string } | { error: string }>();
      for (let k = 0; k < existingIndices.length; k++) textByIndex.set(existingIndices[k], profileTexts[k]);

      const missingOrCorruptDirs: Array<{ dir: string; profilePath: string; readError?: unknown }> = [];
      for (let i = 0; i < charDirs.length; i++) {
        const dir = charDirs[i];
        const profilePath = profilePaths[i];
        let rec: Record<string, unknown> | null = null;
        let readError: unknown;
        const item = textByIndex.get(i);
        if (item) {
          if ('ok' in item) {
            try { rec = JSON.parse(item.ok) as Record<string, unknown>; }
            catch (error) { readError = error; }
          } else {
            readError = new Error(item.error);
          }
        }
        if (rec && typeof rec.id === 'string') {
          chars.set(rec.id, dir);
          charLight.set(rec.id, rec as unknown as BaseRecord);
        } else {
          missingOrCorruptDirs.push({ dir, profilePath, readError });
        }
      }
      if (missingOrCorruptDirs.length > 0) {
        const journalLists = await batchList(missingOrCorruptDirs.map((m) => joinPath(m.dir, '.ste-control', 'portrait-journal')));
        for (let i = 0; i < missingOrCorruptDirs.length; i++) {
          const { profilePath, readError } = missingOrCorruptDirs[i];
          if (journalLists[i]?.some((entry) => !entry.isDir && entry.name.endsWith('.json'))) {
            throw Object.assign(new Error(`角色档案缺失或无效，需要恢复：${profilePath}`), {
              code: 'portrait-recovery-required', path: profilePath,
            });
          }
          if (readError) warnSkip(profilePath, readError);
        }
      }
    } else {
      await mapLimit(charDirs, IO_LIMIT, async (dir) => {
        const profilePath = joinPath(dir, FILE_PROFILE);
        let rec: Record<string, unknown> | null = null;
        let readError: unknown;
        try {
          if ((await fs.stat(profilePath)).exists) rec = JSON.parse(await fs.readText(profilePath));
        } catch (error) {
          readError = error;
        }
        if (rec && typeof rec.id === 'string') {
          chars.set(rec.id, dir);
          charLight.set(rec.id, rec as unknown as BaseRecord);
          return;
        }
        const journals = await fs.list(joinPath(dir, '.ste-control', 'portrait-journal'));
        if (journals.some(entry => !entry.isDir && entry.name.endsWith('.json'))) {
          throw Object.assign(new Error(`角色档案缺失或无效，需要恢复：${profilePath}`), {
            code: 'portrait-recovery-required', path: profilePath,
          });
        }
        if (readError) warnSkip(profilePath, readError);
      });
    }
    // 2. 故事候选目录：角色/*/故事/* + 临时/*（除保留目录）
    const storyDirs: string[] = [];
    const indexedCharDirs = [...chars.values()];
    const charStoryLists = await batchList(indexedCharDirs.map((dir) => joinPath(dir, DIR_STORIES)));
    for (let i = 0; i < indexedCharDirs.length; i++) {
      const dir = indexedCharDirs[i];
      for (const e of charStoryLists[i] ?? []) {
        if (e.isDir) storyDirs.push(joinPath(dir, DIR_STORIES, e.name));
      }
    }
    for (const e of await fs.list(DIR_TEMP)) {
      if (e.isDir && !TEMP_RESERVED.includes(e.name)) storyDirs.push(joinPath(DIR_TEMP, e.name));
    }
    const storyIdx = of('archiveStories');
    const summaries = new StorySummaryIndex(fs);
    await summaries.load();
    const preStats = fs.statMany ? await batchStat(storyDirs.map((dir) => joinPath(dir, FILE_STORY))) : null;
    if (fs.readStoryLightMany && preStats) {
      const uncachedIndices: number[] = [];
      const uncachedPaths: string[] = [];
      const cachedEntries = new Map<number, { stamp?: string; summary: BaseRecord }>();
      for (let i = 0; i < storyDirs.length; i++) {
        const stat = preStats[i];
        if (!stat?.exists) continue;
        const path = joinPath(storyDirs[i], FILE_STORY);
        const stamp = fileStamp(stat);
        const cached = summaries.get(path, stamp);
        if (cached) {
          cachedEntries.set(i, { stamp, summary: cached });
        } else {
          uncachedIndices.push(i);
          uncachedPaths.push(path);
        }
      }
      for (const [i, { stamp, summary }] of cachedEntries) {
        if (typeof summary.id === 'string') {
          storyIdx.set(summary.id, storyDirs[i]);
          if (stamp) storyStamps.set(summary.id, stamp);
          lightCache.get('archiveStories')!.set(summary.id, summary);
        }
      }
      if (uncachedPaths.length > 0) {
        const CHUNK = 16;
        for (let offset = 0; offset < uncachedPaths.length; offset += CHUNK) {
          const slicePaths = uncachedPaths.slice(offset, offset + CHUNK);
          const sliceIdx = uncachedIndices.slice(offset, offset + CHUNK);
          const slimResults = await fs.readStoryLightMany(slicePaths);
          const verifyStats = await batchStat(slicePaths);
          for (let k = 0; k < slicePaths.length; k++) {
            const dir = storyDirs[sliceIdx[k]];
            const path = slicePaths[k];
            const initialStamp = fileStamp(preStats[sliceIdx[k]]);
            const resItem = slimResults[k];
            if (!resItem || 'error' in resItem) {
              if (resItem) warnSkip(path, new Error(resItem.error));
              continue;
            }
            let rec: Record<string, unknown> | null = null;
            try { rec = JSON.parse(resItem.ok) as Record<string, unknown>; }
            catch (err) { warnSkip(path, err); continue; }
            if (rec && typeof rec.id === 'string') {
              storyIdx.set(rec.id, dir);
              if (initialStamp) storyStamps.set(rec.id, initialStamp);
              try {
                const summary = stripStoryBody(rec as unknown as BaseRecord)!;
                lightCache.get('archiveStories')!.set(rec.id, summary);
                if (initialStamp && fileStamp(verifyStats[k]) === initialStamp) {
                  summaries.retain(path, initialStamp, summary);
                }
              } catch (error) {
                warnSkip(path, error);
              }
            }
          }
        }
      }
    } else {
      await mapLimit(storyDirs.map((dir, i) => ({ dir, preStat: preStats ? preStats[i] : undefined })), IO_LIMIT, async ({ dir, preStat }) => {
        const path = joinPath(dir, FILE_STORY);
        const stat = preStat ?? await fs.stat(path);
        if (!stat.exists) return;
        const stamp = fileStamp(stat);
        const cached = summaries.get(path, stamp);
        const rec = cached ?? await readJson(path);
        if (rec && typeof rec.id === 'string') {
          storyIdx.set(rec.id, dir);
          if (stamp) storyStamps.set(rec.id, stamp);
          // The scan already paid for parsing the body. Retain only its projection;
          // full reads still go to disk when explicitly requested.
          try {
            const summary = cached ?? stripStoryBody(rec as unknown as BaseRecord)!;
            lightCache.get('archiveStories')!.set(rec.id, summary);
            if (!cached && stamp && fileStamp(await fs.stat(path)) === stamp) summaries.retain(path, stamp, summary);
          }
          catch (error) {
            // A malformed optional field must not make an otherwise readable JSON
            // record disappear or block every other store's index.
            warnSkip(joinPath(dir, FILE_STORY), error);
          }
        }
      });
    }
    await summaries.save();
    // 3. 记录文件（总结 md + 故事树 json）：全部故事候选目录 + 临时/记录
    //    故事被删后遗留在原文件夹里的记录也要扫到，所以扫候选目录而非仅已索引的故事目录
    const summaryLabels = ALL_SUMMARY_FILE_PREFIXES;
    const identities = new StorySummaryIndex(fs, '.ste-control/index/record-identities-v2.json');
    await identities.load();
    const recordDirs = [...storyDirs, DIR_TEMP_RECORDS];
    const preRecordListings = fs.listMany ? await batchList(recordDirs) : null;
    await mapLimit(recordDirs.map((dir, i) => ({ dir, preEntries: preRecordListings ? preRecordListings[i] : undefined })), IO_LIMIT, async ({ dir, preEntries }) => {
      for (const e of preEntries ?? await fs.list(dir)) {
        if (e.isDir || e.isSymlink) continue;
        const path = joinPath(dir, e.name);
        const store = e.name.endsWith('.md') && summaryLabels.some((l) => e.name.startsWith(l + '·')) ? 'summaries'
          : e.name.startsWith(TREE_PREFIX) && e.name.endsWith('.json') ? 'stories' : undefined;
        if (!store) continue;
        const stamp = fileStamp({ ...e, exists: true });
        let identity = identities.get(path, stamp);
        if (!identity) {
          try {
            const record = store === 'summaries' ? parseFrontmatter(await fs.readText(path)).fields : await readJson(path);
            if (record && typeof record.id === 'string') {
              identity = { id: record.id, updatedAt: 0 };
              if (stamp && fileStamp(await fs.stat(path)) === stamp) identities.retain(path, stamp, identity);
            }
          } catch (error) { warnSkip(path, error); }
        }
        if (identity) of(store).set(identity.id, path);
      }
    });
    await identities.save();
    // 4. 资产
    await scanSteJsonDir(DIR_ASSET_WB, 'worldbooks');
    await scanSteJsonDir(DIR_ASSET_PRESET, 'presets');
    await scanSteJsonDir(DIR_ASSET_REGEX, 'regexes');
    // 5. 处理区暂存卡
    for (const e of await fs.list(DIR_TEMP_CARDS)) {
      if (e.isDir || !e.name.endsWith('.json')) continue;
      const path = joinPath(DIR_TEMP_CARDS, e.name);
      const rec = await readJson(path);
      if (rec && typeof rec.id === 'string') of('cards').set(rec.id, path);
    }
    // 6. 模板
    for (const e of await fs.list(DIR_ASSET_TPL)) {
      if (e.isDir) continue;
      const path = joinPath(DIR_ASSET_TPL, e.name);
      if (e.name.startsWith(TPL_SUMMARY_PREFIX) && e.name.endsWith('.md')) {
        await scanMdFile(path, of('summaryTemplates'));
      } else if (e.name.startsWith(TPL_RATING_PREFIX) && e.name.endsWith('.json')) {
        const rec = await readJson(path);
        if (rec && typeof rec.id === 'string') of('ratingTemplates').set(rec.id, path);
      }
    }
    // 7. 归档库内部元数据（schema 版本）
    if ((await fs.stat(FILE_ARCHIVE_META)).exists) {
      const rec = await readJson(FILE_ARCHIVE_META);
      if (rec && typeof rec.id === 'string') of('archiveMeta').set(rec.id, FILE_ARCHIVE_META);
    }
  }

  // ---- 读取（路径 → 记录）：JSON 整对象往返，未知键原样保留 ----

  async function readJsonRecord(path: string): Promise<BaseRecord | null> {
    const rec = await readJson(path);
    return rec && typeof rec.id === 'string' ? (rec as unknown as BaseRecord) : null;
  }

  async function readMdRecord(path: string): Promise<BaseRecord | null> {
    try {
      const { fields, body } = parseFrontmatter(await fs.readText(path));
      if (typeof fields.id !== 'string') return null;
      return { ...fields, content: body } as unknown as BaseRecord;
    } catch (err) {
      warnSkip(path, err);
      return null;
    }
  }

  async function readCharacter(dir: string): Promise<BaseRecord | null> {
    const rec = await readJson(joinPath(dir, FILE_PROFILE));
    if (!rec || typeof rec.id !== 'string') return null;
    const png = joinPath(dir, FILE_CARD_PNG);
    if ((await fs.stat(png)).exists) rec.pngBase64 = await fs.readBinary(png);
    return rec as unknown as BaseRecord;
  }

  async function readWorldbook(path: string): Promise<BaseRecord | null> {
    const rec = await readJson(path);
    if (!rec) return null;
    return decodeWorldbook(rec);
  }

  function decodeWorldbook(rec: Record<string, unknown>): BaseRecord | null {
    const { __ste, entries, ...rest } = rec;
    const ste = __ste as Record<string, unknown> | undefined;
    if (!ste || typeof ste.id !== 'string') return null;
    const restored = restoreRepresentation(ste, { ...rest, entries }, { entries: (entries ?? {}) as WorldBook['entries'], originalData: rest });
    return {
      ...restored.metadata,
      worldbook: restored.payload,
    } as unknown as BaseRecord;
  }

  async function readPreset(path: string): Promise<BaseRecord | null> {
    const rec = await readJson(path);
    return rec ? decodePreset(rec, path) : null;
  }

  function decodePreset(rec: Record<string, unknown>, path: string): BaseRecord | null {
    const ste = rec?.__ste as Record<string, unknown> | undefined;
    if (!rec || !ste || typeof ste.id !== 'string') return null;
    const stJson = { ...rec };
    delete stJson.__ste;
    try {
      const restored = restoreRepresentation(ste, stJson, parsePreset(stJson));
      return { ...restored.metadata, preset: restored.payload } as unknown as BaseRecord;
    } catch (err) {
      warnSkip(path, err);
      return null;
    }
  }

  async function readRegexes(path: string): Promise<BaseRecord | null> {
    const rec = await readJson(path);
    return rec ? decodeRegexes(rec) : null;
  }

  function decodeRegexes(rec: Record<string, unknown>): BaseRecord | null {
    const ste = rec?.__ste as Record<string, unknown> | undefined;
    if (!rec || !ste || typeof ste.id !== 'string') return null;
    return { ...ste, rules: rec.rules ?? [] } as unknown as BaseRecord;
  }

  async function readCard(path: string): Promise<BaseRecord | null> {
    const rec = await readJson(path);
    if (!rec || typeof rec.id !== 'string') return null;
    const png = path.replace(/\.json$/, '.png');
    if ((await fs.stat(png)).exists) rec.pngBase64 = await fs.readBinary(png);
    return rec as unknown as BaseRecord;
  }

  function readRecord(store: VaultStore, path: string): Promise<BaseRecord | null> {
    switch (store) {
      case 'characters': return readCharacter(path);
      case 'archiveStories': return readJsonRecord(joinPath(path, FILE_STORY));
      case 'summaries':
      case 'summaryTemplates': return readMdRecord(path);
      case 'stories':
      case 'ratingTemplates':
      case 'archiveMeta': return readJsonRecord(path);
      case 'worldbooks': return readWorldbook(path);
      case 'presets': return readPreset(path);
      case 'regexes': return readRegexes(path);
      case 'cards': return readCard(path);
    }
  }

  /**
   * 列表投影读（阶段 D1）：只给 listLight 用，返回的记录**缺少大字段**。
   * - 角色：跳过 卡片.png 的 stat + readBinary。上百张卡的库里这是列表加载最贵的一段
   *   （每张卡一趟 IPC 把整张 PNG 读成 base64），而列表元信息只需要 档案.json。
   * - 故事：故事.json 仍要整读（正文与元信息同文件，省不掉 IO），但读完就剥掉正文，
   *   省下缓存占用与每次 list 的 structuredClone——那才是反复翻页时的大头。
   * - 世界书/预设/正则：只缓存标题、条目数与时间；完整读取仍保留原始表示。
   * - 其余 store 与完整读一致，计入完整缓存预算。
   */
  function readRecordLight(store: VaultStore, path: string): Promise<BaseRecord | null> {
    switch (store) {
      case 'characters': return readJsonRecord(joinPath(path, FILE_PROFILE));
      case 'archiveStories': return readJsonRecord(joinPath(path, FILE_STORY)).then(stripStoryBody);
      case 'worldbooks':
      case 'presets':
      case 'regexes': return readRecord(store, path).then(rec => rec ? toAssetIndex(rec as IndexedAsset) : null);
      default: return readRecord(store, path);
    }
  }

  // ---- 写入 ----

  /**
   * 单文件记录通用落盘：定位（标题/归属变化 → 换名换目录，等效 rename，内容反正整写）+ 写入 + 维护索引。
   * 搬出后的旧目录若空则收走（非空 = 还有别的记录或用户文件，保留）。
   */
  async function putSingleFile(store: VaultStore, id: string, parent: string, stem: string, ext: string, content: string): Promise<void> {
    const m = of(store);
    if (store === 'presets') await packageDirectories(parent, false);
    let cur = m.get(id);
    if (store === 'presets' && cur && !(await fs.stat(cur)).exists) { m.delete(id); cur = undefined; }
    const sameParent = cur !== undefined && parentDir(cur) === parent;
    const name = await uniqueStem(parent, stem, [ext], sameParent && cur ? [baseName(cur)] : []);
    const target = joinPath(parent, name + ext);
    if (cur && cur !== target) {
      const moved = await moveRecordFile(fs, cur, target, content);
      // A committed rename can still have a live journal. Retire it before any
      // later mutation changes the target bytes or their containing directory.
      if (moved.recoveryPending) maintenanceRecovered = false;
      if (!sameParent) await fs.removeEmptyDir(parentDir(cur)).catch(() => false);
    } else {
      await fs.mkdir(parent);
      await fs.writeText(target, content);
    }
    m.set(id, target);
  }

  async function putCharacter(rec: ArchiveCharacter, derivedUnchanged = false): Promise<void> {
    const m = of('characters'), cur = m.get(rec.id);
    const stem = safeName(rec.name, '未命名角色');
    const dir = joinPath(DIR_CHAR, await uniqueStem(DIR_CHAR, stem, [''], cur ? [baseName(cur)] : []));
    const { pngBase64, ...profile } = rec;
    await saveCharacterFiles(fs, { id: rec.id, from: cur, to: dir, profile: toJson(profile), png: pngBase64, derivedUnchanged });
    if (cur && dir !== cur) fixupPrefixes(cur, dir);
    m.set(rec.id, dir);
  }

  async function putStory(rec: ArchiveStory, derivedUnchanged = false): Promise<void> {
    const m = of('archiveStories');
    const charDir = rec.characterId ? of('characters').get(rec.characterId) : undefined;
    // 绑定且角色在库 → 角色文件夹下；否则进 临时/（characterId 悬空同样按未绑定落位）
    const parent = charDir ? joinPath(charDir, DIR_STORIES) : DIR_TEMP;
    const reserve = parent === DIR_TEMP ? TEMP_RESERVED : [];
    const stem = safeName(rec.title, '未命名故事');
    const cur = m.get(rec.id);
    let dir: string;
    if (!cur) {
      dir = joinPath(parent, await uniqueStem(parent, stem, [''], [], reserve));
      await fs.mkdir(dir);
    } else {
      const sameParent = parentDir(cur) === parent;
      dir = joinPath(parent, await uniqueStem(parent, stem, [''], sameParent && cur ? [baseName(cur)] : [], reserve));
      if (dir !== cur) {
        await fs.mkdir(parent);
        await fs.rename(cur, dir);
        fixupPrefixes(cur, dir);
        if (!sameParent) await fs.removeEmptyDir(parentDir(cur));
      }
    }
    m.set(rec.id, dir);
    // 故事.json = 唯一真源（全记录，含 session/branches，messageId 锚点不破），永远重写
    await fs.writeText(joinPath(dir, FILE_STORY), toJson(rec));
    // 派生 ST 工作版：只写不读，随保存整体重生成。正文没动就不重生成——
    // 「打开故事盖个 lastViewedAt」不该把主线加每条分支全部重新序列化一遍。
    if (derivedUnchanged) return;
    await fs.writeText(joinPath(dir, FILE_CHAT), serializeChatJsonl(rec.session));
    const branchFiles = new Set<string>();
    const stems: string[] = [];
    for (const b of rec.branches ?? []) {
      const bStem = ensureUnique(BRANCH_PREFIX + safeName(b.name, '未命名分支'), stems);
      stems.push(bStem);
      branchFiles.add(bStem + '.jsonl');
      await fs.writeText(joinPath(dir, bStem + '.jsonl'), serializeChatJsonl(b.session));
    }
    await removeStaleBranchFiles(dir, branchFiles);
  }

  /** 清掉上一版派生的 分支·*.jsonl（规格内命名才动；用户自己的文件不碰） */
  async function removeStaleBranchFiles(dir: string, keep: Set<string>): Promise<void> {
    for (const e of await fs.list(dir)) {
      if (!e.isDir && e.name.startsWith(BRANCH_PREFIX) && e.name.endsWith('.jsonl') && !keep.has(e.name)) {
        await fs.removeFile(joinPath(dir, e.name));
      }
    }
  }

  async function putCard(rec: CardItem): Promise<void> {
    const m = of('cards');
    const cur = m.get(rec.id);
    const curStem = cur ? baseName(cur).replace(/\.json$/, '') : undefined;
    const stem = safeName(rec.title, '未命名卡片');
    const name = await uniqueStem(DIR_TEMP_CARDS, stem, ['.json', '.png'], curStem !== undefined ? [curStem + '.json', curStem + '.png'] : []);
    const target = joinPath(DIR_TEMP_CARDS, name + '.json');
    const pngPath = joinPath(DIR_TEMP_CARDS, name + '.png');
    const sameTarget = cur === target;
    let oldJson: string | undefined;
    let oldPng: string | undefined;
    if (sameTarget) {
      oldJson = await fs.readText(target);
      const oldPngPath = target.replace(/\.json$/, '.png');
      if ((await fs.stat(oldPngPath)).exists) oldPng = await fs.readBinary(oldPngPath);
    }
    const { pngBase64, ...rest } = rec;
    try {
      await fs.writeText(target, toJson(rest));
      if (pngBase64) {
        await fs.writeBinary(pngPath, pngBase64);
      } else if ((await fs.stat(pngPath)).exists) {
        await fs.removeFile(pngPath);
      }
    } catch (error) {
      if (sameTarget) {
        if (oldJson !== undefined) {
          try { await fs.writeText(target, oldJson); } catch { /* 保留原始错误 */ }
        }
        try {
          if (oldPng !== undefined) await fs.writeBinary(pngPath, oldPng);
          else await removeIfExists(pngPath);
        } catch { /* 保留原始错误 */ }
      } else {
        await removeIfExists(target).catch(() => {});
        await removeIfExists(pngPath).catch(() => {});
      }
      throw error;
    }
    if (cur && cur !== target) {
      for (const p of [cur, cur.replace(/\.json$/, '.png')]) {
        if ((await fs.stat(p)).exists) await fs.removeFile(p);
      }
      await fs.removeEmptyDir(parentDir(cur));
    }
    m.set(rec.id, target);
  }

  /** 总结/故事树的落位目录：bookId（归档故事 id）能解析到 → 故事文件夹；否则孤儿进 临时/记录/ */
  function recordParent(bookId: string | null | undefined): string {
    return (bookId && of('archiveStories').get(bookId)) || DIR_TEMP_RECORDS;
  }

  function serializeWorldbook(rec: WorldBookItem): string {
    // ST 可直接导入的形状：原顶层键 + entries；__ste 收 STE 自有元数据，回读时剥离
    const native: Record<string, unknown> = { ...(rec.worldbook.originalData ?? {}), entries: rec.worldbook.entries }; delete native.__ste;
    const { entries, ...originalData } = native;
    return toJson({ ...native, __ste: losslessMeta(rec, native, rec.worldbook, { entries, originalData }) });
  }

  function serializePresetFile(rec: PresetItem): string {
    // exportPreset 产出 ST 兼容全量 JSON（originalData+prompts+prompt_order+extensions），再挂 __ste
    const st = JSON.parse(exportPreset(rec.preset)) as Record<string, unknown>;
    delete st.__ste;
    st.__ste = losslessMeta(rec, st, rec.preset, parsePreset(st));
    return toJson(st);
  }

  async function putRecord(store: VaultStore, rec: BaseRecord, opts?: PutOptions): Promise<void> {
    switch (store) {
      case 'characters':
        return putCharacter(rec as ArchiveCharacter, opts?.derivedUnchanged);
      case 'archiveStories':
        return putStory(rec as ArchiveStory, opts?.derivedUnchanged);
      case 'cards':
        return putCard(rec as CardItem);
      case 'summaries': {
        const r = rec as SummaryItem;
        const stem = `${SUMMARY_STORAGE_PREFIXES[r.kind]}·${safeName(r.title)}`;
        return putSingleFile(store, r.id, recordParent(r.bookId), stem, '.md', serializeMd(rec));
      }
      case 'stories': {
        const r = rec as StoryTree;
        return putSingleFile(store, r.id, recordParent(r.bookId), TREE_PREFIX + safeName(r.title), '.json', toJson(r));
      }
      case 'worldbooks': {
        const r = rec as WorldBookItem;
        return putSingleFile(store, r.id, DIR_ASSET_WB, safeName(r.title), '.json', serializeWorldbook(r));
      }
      case 'presets': {
        const r = rec as PresetItem;
        const series = getPresetPresentation(r).series || r.catalog?.author || '未分系列';
        return putSingleFile(store, r.id, joinPath(DIR_ASSET_PRESET, safeName(series, '未分系列')), safeName(r.title), '.json', serializePresetFile(r));
      }
      case 'regexes': {
        const r = rec as RegexCollectionItem;
        return putSingleFile(store, r.id, DIR_ASSET_REGEX, safeName(r.title), '.json', toJson({ __ste: steMeta(r), rules: r.rules }));
      }
      case 'summaryTemplates': {
        const r = rec as SummaryTemplate;
        return putSingleFile(store, r.id, DIR_ASSET_TPL, TPL_SUMMARY_PREFIX + safeName(r.title), '.md', serializeMd(rec));
      }
      case 'ratingTemplates': {
        const r = rec as RatingTemplateItem;
        return putSingleFile(store, r.id, DIR_ASSET_TPL, TPL_RATING_PREFIX + safeName(r.title), '.json', toJson(r));
      }
      case 'archiveMeta': {
        // A stale settings snapshot must not remove a newer storage-format gate.
        const previous = (await fs.stat(FILE_ARCHIVE_META)).exists ? JSON.parse(await fs.readText(FILE_ARCHIVE_META)) : null;
        const value = { ...rec } as BaseRecord & { schemaVersion?: number; tagMigrationVersion?: unknown };
        if (value.tagMigrationVersion === undefined && previous?.tagMigrationVersion !== undefined) value.tagMigrationVersion = previous.tagMigrationVersion;
        if (typeof previous?.schemaVersion === 'number' && previous.schemaVersion > (value.schemaVersion ?? 0)) {
          value.schemaVersion = previous.schemaVersion;
        }
        return fs.writeText(FILE_ARCHIVE_META, toJson(value)).then(() => {
          of('archiveMeta').set(rec.id, FILE_ARCHIVE_META);
        });
      }
    }
  }

  // ---- 删除：只删规格内文件，然后 removeEmptyDir（用户文件在场 = 目录保留） ----

  async function removeIfExists(path: string): Promise<void> {
    if ((await fs.stat(path)).exists) await fs.removeFile(path);
  }

  async function removeRecord(store: VaultStore, id: string): Promise<void> {
    const m = of(store);
    const path = m.get(id);
    if (!path) return;
    switch (store) {
      case 'characters':
        await removeIfExists(joinPath(path, FILE_PROFILE));
        await removeIfExists(joinPath(path, FILE_CARD_PNG));
        await fs.removeEmptyDir(joinPath(path, DIR_STORIES));
        await fs.removeEmptyDir(path);
        break;
      case 'archiveStories':
        await removeIfExists(joinPath(path, FILE_STORY));
        await removeIfExists(joinPath(path, FILE_CHAT));
        await removeStaleBranchFiles(path, new Set());
        await fs.removeEmptyDir(path);
        break;
      case 'cards':
        await removeIfExists(path);
        await removeIfExists(path.replace(/\.json$/, '.png'));
        await fs.removeEmptyDir(parentDir(path));
        break;
      case 'archiveMeta':
        await removeIfExists(path);
        break;
      default:
        await removeIfExists(path);
        await fs.removeEmptyDir(parentDir(path));
    }
    m.delete(id);
  }

  // ---- Repo 契约 ----

  function buildRepo(store: VaultStore): Repo<BaseRecord> {
    const listWith = async (light: boolean) => {
      await ensureIndex();
      const entries = [...of(store).entries()];
      let precheckedList: PrecheckedMeta[] | null = null;
      if (entries.length > 0) {
        if (store === 'characters' && fs.listMany) {
          const journalLists = await batchList(entries.map(([, dir]) => joinPath(dir, '.ste-control', 'portrait-journal')));
          precheckedList = journalLists.map((list) => ({
            skipCleanPortraitCheck: !list.some((e) => !e.isDir && e.name.endsWith('.json')),
          }));
        } else if (store === 'archiveStories' && fs.statMany) {
          const storyStats = await batchStat(entries.map(([, dir]) => joinPath(dir, FILE_STORY)));
          precheckedList = storyStats.map((storyStat) => ({ storyStat }));
        } else if (store === 'presets' && fs.statMany) {
          const presetStats = await batchStat(entries.map(([, path]) => path));
          precheckedList = presetStats.map((presetStat) => ({ presetStat }));
        }
      }
      // 并行读 + 缓存命中直接返回；坏文件已在 readRecord 里 warn + null
      const recs = await mapLimit(entries.map(([id, path], idx) => ({ id, path, prechecked: precheckedList ? precheckedList[idx] : undefined })), IO_LIMIT, ({ id, path, prechecked }) =>
        readRecordCached(store, id, path, light, prechecked),
      );
      return recs
        .filter((r): r is BaseRecord => r !== null)
        .sort((a, b) => b.updatedAt - a.updatedAt);
    };
    const getWith = async (id: string) => {
        if (store === 'archiveMeta') {
          // Metadata lives at a fixed path. Session recovery is retried after failures.
          await recoverMaintenance();
          if (!(await fs.stat(FILE_ARCHIVE_META)).exists) return undefined;
          const rec = await readRecord('archiveMeta', FILE_ARCHIVE_META);
          return rec?.id === id ? rec : undefined;
        }
        await ensureIndex();
        const path = of(store).get(id);
        if (!path) return undefined;
        return (await readRecordCached(store, id, path)) ?? undefined;
    };
    return {
      list: () => store === 'characters' ? coordinator.queue.read('records', () => listWith(false)) : listWith(false),
      listLight: () => store === 'characters' ? coordinator.queue.read('records', () => listWith(true)) : listWith(true),
      get: id => store === 'characters' ? coordinator.queue.read('records', () => getWith(id)) : getWith(id),
      put(item, opts) { return mutate(async () => {
        await recoverMaintenance();
        await ensureIndex();
        if (store === 'characters') {
          const path = of(store).get(item.id);
          if (path) await recoverCharacter(item.id, path, true);
        }
        invalidate(store, item.id, false);
        try { await putRecord(store, item, opts); }
        catch (error) { maintenanceRecovered = false; throw error; }
        finally {
          // Catalog reads can overlap the asynchronous write and observe the old
          // file. The next get after put resolves must read the committed record.
          invalidate(store, item.id, true);
        }
      }); },
      remove(id, options) { return mutate(async () => {
        await recoverMaintenance();
        await ensureIndex();
        if (store === 'characters') {
          const path = of(store).get(id);
          if (path) await recoverCharacter(id, path, true);
        }
        if (store === 'presets') {
          const path = of(store).get(id);
          if (path && !(await fs.stat(path)).exists) of(store).delete(id);
        }
        invalidate(store, id, false);
        try {
          if (options) {
            const removed = await executeFileRemoval(backend, store, id, options);
            for (const target of removed) { of(target.store as VaultStore).delete(target.id); invalidate(target.store as VaultStore, target.id); }
          } else await removeRecord(store, id);
        }
        catch (error) {
          maintenanceRecovered = false;
          if (error && typeof error === 'object' && 'committed' in error && error.committed) {
            of(store).delete(id);
            const removed = 'removedRecords' in error ? error.removedRecords as { store: VaultStore; id: string }[] : [];
            for (const target of removed) { of(target.store).delete(target.id); invalidate(target.store, target.id); }
          }
          throw error;
        }
        finally { invalidate(store, id, true); }
      }); },
    };
  }

  async function packageDirectories(path: string, required: boolean) {
    let parent = '';
    for (const part of path.split('/')) {
      const entry = (await fs.list(parent)).find(item => item.name === part);
      if (entry?.isSymlink || entry && !entry.isDir) throw new Error('故事包发布路径含链接或非目录');
      if (!entry && required) throw new Error('故事包暂存目录不存在');
      parent = joinPath(parent, part);
    }
  }
  async function publishPreparedRecord(store: VaultStore, item: BaseRecord, source: string, parent: string, stem: string,
    extension: string, isCurrent?: () => boolean): Promise<string> {
    const check = () => { if (isCurrent?.() === false) throw new Error('文件库已切换，故事包发布已停止'); };
    await ensureIndex();
    if (of(store).has(item.id)) throw new Error('故事包记录已存在，不能覆盖发布');
    await packageDirectories(parent, false);
    const name = await uniqueStem(parent, stem, [extension], [], parent === DIR_TEMP ? TEMP_RESERVED : []);
    const target = joinPath(parent, name + extension);
    check(); await fs.mkdir(parent); await packageDirectories(parent, true); check();
    try { await fs.rename(source, target); }
    catch (error) {
      // An IPC response can be lost after the atomic rename already succeeded.
      if ((await fs.stat(source)).exists || !sameRecord(await readRecord(store, target), item)) throw error;
    }
    of(store).set(item.id, target); invalidate(store, item.id); return target;
  }

  const repos = new Map<VaultStore, Repo<BaseRecord>>();
  const backend: VaultBackend = {
    repo<T extends BaseRecord>(store: StoreName): Repo<T> {
      if (!(VAULT_STORES as readonly string[]).includes(store)) {
        throw new Error(`文件库不支持 store：${store}`);
      }
      const s = store as VaultStore;
      let r = repos.get(s);
      if (!r) {
        r = buildRepo(s);
        repos.set(s, r);
      }
      return r as Repo<T>;
    },
    fs,
    async peekRecord<T extends BaseRecord>(store: StoreName, id: string): Promise<T | undefined> {
      if (!(VAULT_STORES as readonly string[]).includes(store)) return undefined;
      await ensureIndex(); const path = of(store as VaultStore).get(id);
      return path ? (await readRecord(store as VaultStore, path)) as T | null ?? undefined : undefined;
    },
    publishPackageDependency(store, item, packageId, isCurrent) {
      return mutate( async () => {
        const check = () => { if (isCurrent?.() === false) throw new Error('文件库已切换，故事包导入已停止'); };
        check();
        if (!['characters', 'worldbooks', 'presets', 'regexes'].includes(store) || !/^[a-f0-9]{64}$/.test(packageId)
          || typeof item.id !== 'string' || !item.id) throw new Error('故事包依赖身份无效');
        await ensureIndex(); if (of(store).has(item.id)) throw new Error('故事包依赖已存在，不能覆盖');
        const prefix = `.ste-control/story-packages/${packageId}/dependencies/${store}/${sha256(item.id)}`;
        const texts = new Map<string, string>(), binaries = new Map<string, string>();
        let source: string, parent: string, stem: string, extension: string;
        if (store === 'characters') {
          const { pngBase64, ...character } = item as ArchiveCharacter;
          source = prefix; parent = DIR_CHAR; stem = safeName(character.name, '未命名角色'); extension = '';
          texts.set(source + '/' + FILE_PROFILE, toJson(character));
          if (pngBase64) binaries.set(source + '/' + FILE_CARD_PNG, pngBase64);
        } else {
          source = prefix + '.json'; extension = '.json'; stem = safeName((item as WorldBookItem).title);
          parent = store === 'worldbooks' ? DIR_ASSET_WB : store === 'presets' ? joinPath(DIR_ASSET_PRESET, safeName(getPresetPresentation(item as PresetItem).series || (item as PresetItem).catalog?.author || '未分系列')) : DIR_ASSET_REGEX;
          texts.set(source, store === 'worldbooks' ? serializeWorldbook(item as WorldBookItem)
            : store === 'presets' ? serializePresetFile(item as PresetItem) : toJson({ __ste: steMeta(item), rules: (item as RegexCollectionItem).rules }));
        }
        for (const [path, content] of [...texts, ...binaries]) {
          await packageDirectories(parentDir(path), false);
          const entry = (await fs.list(parentDir(path))).find(entry => entry.name === baseName(path));
          if (entry?.isSymlink || entry?.isDir) throw new Error('故事包依赖暂存路径含链接或非文件');
          const read = () => binaries.has(path) ? fs.readBinary(path) : fs.readText(path);
          if (entry && await read() !== content) throw new Error('故事包依赖暂存文件已有不同内容');
          if (!entry) { check(); if (binaries.has(path)) await fs.writeBinary(path, content); else await fs.writeText(path, content); }
          if (await read() !== content) throw new Error('故事包依赖暂存写入不完整');
        }
        if (store === 'characters') for (const entry of await fs.list(source)) {
          if (entry.isSymlink || entry.isDir || !texts.has(source + '/' + entry.name) && !binaries.has(source + '/' + entry.name)) {
            throw new Error('故事包角色暂存目录包含未知文件或链接');
          }
        }
        if (!sameRecord(await readRecord(store, source), item)) throw new Error('文件库未能无损保存故事资产，故事尚未发布');
        check(); await publishPreparedRecord(store, item, source, parent, stem, extension, isCurrent);
      });
    },
    publishStoryDirectory(storyId, stagedDirectory, isCurrent) {
      return mutate( async () => {
        const check = () => { if (isCurrent?.() === false) throw new Error('文件库已切换，故事发布已停止'); };
        check();
        if (!/^\.ste-control\/story-packages\/[a-f0-9]{64}\/story$/.test(stagedDirectory)) {
          throw new Error('故事暂存路径无效');
        }
        await packageDirectories(stagedDirectory, true);
        let count = 0;
        async function noLinks(path: string, depth = 0) {
          if (depth > 64) throw new Error('故事暂存目录层数过多');
          for (const entry of await fs.list(path)) {
            if (++count > 10_000) throw new Error('故事暂存文件过多');
            // eslint-disable-next-line no-control-regex -- Staged filesystem names are untrusted.
            if (entry.isSymlink || !entry.name || /[\\/:\x00-\x1f]/.test(entry.name) || ['.', '..'].includes(entry.name)) {
              throw new Error('故事暂存路径含链接或非法文件名');
            }
            if (entry.isDir) await noLinks(joinPath(path, entry.name), depth + 1);
          }
        }
        await noLinks(stagedDirectory);
        const text = await fs.readText(joinPath(stagedDirectory, FILE_STORY));
        const story = JSON.parse(text) as ArchiveStory;
        if (!story || story.id !== storyId || typeof story.title !== 'string'
          || story.characterId !== undefined && typeof story.characterId !== 'string') throw new Error('暂存故事身份不匹配');
        await ensureIndex();
        if (of('archiveStories').has(storyId)) throw new Error('故事已存在，不能覆盖发布');
        const characterDirectory = story.characterId ? of('characters').get(story.characterId) : undefined;
        if (story.characterId && !characterDirectory) throw new Error('故事角色尚未入库');
        const parent = characterDirectory ? joinPath(characterDirectory, DIR_STORIES) : DIR_TEMP;
        const children: { store: 'summaries' | 'stories'; id: string; name: string }[] = [];
        for (const entry of await fs.list(stagedDirectory)) {
          if (entry.isDir) continue;
          let store: 'summaries' | 'stories' | undefined;
          if (entry.name.endsWith('.md') && ALL_SUMMARY_FILE_PREFIXES.some(label => entry.name.startsWith(label + '·'))) store = 'summaries';
          else if (entry.name.startsWith(TREE_PREFIX) && entry.name.endsWith('.json')) store = 'stories';
          if (!store) continue;
          const content = await fs.readText(joinPath(stagedDirectory, entry.name));
          const record = store === 'summaries' ? parseFrontmatter(content).fields : JSON.parse(content);
          if (typeof record.id !== 'string' || of(store).has(record.id) || children.some(child => child.store === store && child.id === record.id)) throw new Error('故事下属记录身份无效或已存在');
          children.push({ store, id: record.id, name: entry.name });
        }
        check();
        const published = await publishPreparedRecord('archiveStories', story, stagedDirectory, parent, safeName(story.title, '未命名故事'), '', isCurrent);
        for (const child of children) { of(child.store).set(child.id, joinPath(published, child.name)); invalidate(child.store, child.id); }
        return published;
      });
    },
    async assertCharacterWritable(id: string): Promise<void> {
      await ensureIndex();
      const path = of('characters').get(id);
      if (path) await recoverCharacter(id, path, true);
    },
    async refreshAssets(store: 'presets'): Promise<void> {
      await ensureIndex();
      if (presetRefresh) return presetRefresh;
      const run = async () => {
        const revision = presetRevision, scanned = new Map<string, string>(), cache = new Map<string, BaseRecord>();
        await scanSteJsonDir(DIR_ASSET_PRESET, store, 0, scanned, cache);
        // Do not overwrite an index/cache updated by a concurrent user save.
        if (revision !== presetRevision) return;
        for (const id of new Set([...of(store).keys(), ...scanned.keys()])) invalidate(store, id, false);
        idx.set(store, scanned); lightCache.set(store, cache);
      };
      const pending = presetRefresh = run();
      try { await pending; } finally { if (presetRefresh === pending) presetRefresh = null; }
    },
    async pathOf(store: StoreName, id: string): Promise<string | undefined> {
      if (!(VAULT_STORES as readonly string[]).includes(store)) return undefined;
      await ensureIndex();
      const path = of(store as VaultStore).get(id);
      if (store === 'presets' && path && !(await fs.stat(path)).exists) { of('presets').delete(id); invalidate('presets', id, false); return undefined; }
      if (store === 'characters' && path) await recoverCharacter(id, path);
      return path;
    },
    async registerRestoredRecord(store: StoreName, id: string, file: string): Promise<void> {
      if (!(VAULT_STORES as readonly string[]).includes(store)) throw new Error('不支持恢复该记录');
      await ensureIndex();
      const typedStore = store as VaultStore;
      const path = store === 'characters' || store === 'archiveStories' ? parentDir(file) : file;
      const existing = of(typedStore).get(id);
      if (existing && existing !== path) throw new Error('已有同身份记录，不能覆盖索引');
      const record = await readRecordLight(typedStore, path);
      if (record?.id !== id) throw new Error('恢复记录身份不匹配');
      of(typedStore).set(id, path); invalidate(typedStore, id);
    },
  };
  return backend;
}
