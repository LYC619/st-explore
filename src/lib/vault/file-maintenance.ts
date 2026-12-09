import { sha256 } from 'js-sha256';
import type { StoreName } from '@/lib/idb';
import type { BaseRecord, RemoveOptions } from '@/lib/repo/idb-repo';
import type { ArchiveCharacter, ArchiveStory } from '@/types/archive';
import { ALL_SUMMARY_FILE_PREFIXES } from '@/types/summary';
import type { VaultBackend } from './vault-backend';
import type { VaultEntry, VaultFs } from './fs';
import { baseName, joinPath, parentDir } from './fs';
import { safeName, ensureUnique } from './naming';
import { isSafeFileSegment, resolveAttachmentRelativePath } from './character-relative-path';
import { parseFrontmatter } from './frontmatter';
import { isRuntimePath, branchKey } from '@/lib/roleplay/paths';
import { getActiveVault, getVaultEpoch } from './active';
import { mutationCoordinator, withVaultMutation } from './mutation-coordinator';
import { validWorldMedia } from '@/play/media/asset';
import { validCommit } from '@/play/storage/world-commit';

export interface ManagedFile { path: string; size: number; version: string }
export interface FileRemovalPreview {
  store: StoreName; id: string; files: Omit<ManagedFile, 'version'>[]; count: number; bytes: number; usesTrash: boolean;
  records?: { store: StoreName; id: string }[];
}
export type MaintenanceCategory = 'retained' | 'unreferenced' | 'unknown' | 'empty-directory';
export interface FileMaintenanceEntry extends ManagedFile {
  category: MaintenanceCategory; reason: string; selectable: boolean;
  recycleAfter?: number;
}
export interface FileMaintenanceScan {
  vault: VaultBackend; epoch: number; createdAt: number; entries: FileMaintenanceEntry[];
  complete: boolean; errors: string[]; bytes: number; usesTrash: boolean;
}
export interface FileCleanupResult {
  removed: string[]; skipped: { path: string; reason: string }[]; failed: { path: string; reason: string }[];
  bytes: number; usesTrash: boolean;
}
interface DiskRecord { store: StoreName; path: string; record: BaseRecord & Record<string, unknown> }
interface Inventory {
  files: Map<string, VaultEntry>; directories: Set<string>; records: DiskRecord[];
  errors: string[]; known: Set<string>; references: Map<string, Set<string>>;
}
interface Manifest {
  schema: 1; operationId: string; store: StoreName; id: string; createdAt: number;
  deleteFiles: boolean; files: ManagedFile[];
  /** Only new, explicitly deleted files receive a deadline; legacy/retained files stay manual. */
  recycleAfter?: number;
}
const RETAINED = '.ste/retained';
// Only fully recycled operations move here, atomically, with metadata alone.
// Older readers ignore this directory instead of mistaking cleanup for rollback.
const FINISHED_RETENTIONS = '.ste/finished-retentions';
export const RECYCLE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const operationIdPattern = /^[a-f0-9-]{36}$/i;
const activeOpsOf = (fs: VaultFs) => mutationCoordinator(fs).activeFileOperations;
const isWritebackBackupPath = (p: string) => /^\.ste\/写回备份\/[^/]+\/[^/]+\.jsonl$/.test(p);
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const pathKey = (path: string) => path.toLocaleLowerCase();
/** Existing imports can end in dots/spaces. Validate the segment without renaming it:
 * VaultFs preserves exact spellings (native paths use a canonical, verbatim root).
 * New filenames still use the stricter isSafeFileSegment/safeName rules. Traversal,
 * separators, controls, device names and empty/dot-only segments remain rejected.
 */
const safeExistingSegment = (segment: string): boolean => isSafeFileSegment(segment.replace(/[. ]+$/g, ''));
const safePath = (path: unknown): path is string => typeof path === 'string' && path.split('/').every(safeExistingSegment);
const recordKey = (record: DiskRecord) => `${record.store}:${record.record.id}`;
const stagedPath = (manifest: Manifest, path: string) => `${RETAINED}/${manifest.operationId}/files/${path}`;
const manifestPath = (operationId: string) => `${RETAINED}/${operationId}/manifest.json`;

/** Check every ancestor, not just the final file: stat follows links on some platforms. */
export async function assertSafePath(fs: VaultFs, path: string, allowMissing = false): Promise<void> {
  if (!safePath(path)) throw new Error(`不安全的库内路径：${path}`);
  let parent = '';
  const parts = path.split('/');
  for (let index = 0; index < parts.length; index++) {
    const entry = (await fs.list(parent)).find(item => item.name === parts[index]);
    if (entry?.isSymlink || entry && index < parts.length - 1 && !entry.isDir) throw new Error(`路径含链接或非目录：${path}`);
    if (!entry) {
      if (!allowMissing) throw new Error(`文件已不存在：${path}`);
      // A missing ancestor has no children to inspect; validate the whole spelling above.
      return;
    }
    parent = joinPath(parent, parts[index]);
  }
}

async function fileVersion(fs: VaultFs, path: string, expected?: string): Promise<string> {
  await assertSafePath(fs, path);
  if (fs.fingerprint && (!expected || expected.startsWith('raw:'))) {
    const hash = await fs.fingerprint(path);
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('文件校验结果无效');
    return `raw:${hash}`;
  }
  if (expected?.startsWith('raw:')) {
    // Alternate backends can reopen native manifests without weakening verification.
    try { return 'raw:' + sha256(Uint8Array.from(atob(await fs.readBinary(path)), c => c.charCodeAt(0))); }
    catch { return 'raw:' + sha256(await fs.readText(path)); }
  }
  try { return sha256('binary:' + await fs.readBinary(path)); }
  catch { return sha256('text:' + await fs.readText(path)); }
}

function recordStore(path: string): StoreName | undefined {
  if (/^角色\/[^/]+\/档案\.json$/.test(path)) return 'characters';
  if (/^(?:角色\/[^/]+\/故事\/[^/]+|临时\/(?!记录\/|卡片\/)[^/]+)\/故事\.json$/.test(path)) return 'archiveStories';
  if (/^临时\/卡片\/[^/]+\.json$/.test(path)) return 'cards';
  if (/^资产\/世界书\/[^/]+\.json$/.test(path)) return 'worldbooks';
  if (/^资产\/预设\/(?:[^/]+\/)*[^/]+\.json$/.test(path)) return 'presets';
  if (/^资产\/正则\/[^/]+\.json$/.test(path)) return 'regexes';
  if (/^资产\/模板\/总结模板·[^/]+\.md$/.test(path)) return 'summaryTemplates';
  if (/^资产\/模板\/评分模板·[^/]+\.json$/.test(path)) return 'ratingTemplates';
  if (path === '库信息.json') return 'archiveMeta';
  if (/^(?:临时\/记录|临时\/(?!卡片\/)[^/]+|角色\/[^/]+\/故事\/[^/]+)\/[^/]+$/.test(path)) {
    if (baseName(path).startsWith('故事树·') && path.endsWith('.json')) return 'stories';
    if (path.endsWith('.md') && ALL_SUMMARY_FILE_PREFIXES.some(label => baseName(path).startsWith(label + '·'))) return 'summaries';
  }
}

function runtimeOwned(relative: string, story: ArchiveStory): boolean {
  if (!isRuntimePath(relative)) return false;
  const branches = new Set(['main', ...(story.branches ?? []).map(branch => branchKey(branch.id))]);
  if (relative.startsWith('memory/')) return branches.has(relative.split('/')[1]) && relative.endsWith('.md');
  const [, , branch, ...parts] = relative.split('/');
  if (!branches.has(branch)) return false;
  const rest = parts.join('/');
  return /^(?:settings|context|draft|helpers|inheritance)\.json$/.test(rest)
    || /^(?:turns|memory-journal|memory-updates|maintenance|receipts|inputs)\/[a-f0-9]{64}\.json$/.test(rest)
    || /^worldbook-versions\/[a-f0-9]{64}\/[a-f0-9]{64}\.json$/.test(rest);
}

/** Recovery records belong to STE control directories below real story-layout roots.
 * A user attachment may itself be a source tree containing maintenance/, turns/, etc.
 * Those names alone never make its contents STE journals, even if they end in .json.
 */
function storyRecoveryPath(path: string): string | undefined {
  const match = /^(?:角色\/[^/]+\/故事\/[^/]+|临时\/(?!记录\/|卡片\/)[^/]+)\/(\.ste-control\/roleplay\/.+)$/.exec(path);
  const relative = match?.[1];
  if (!relative || !isRuntimePath(relative)) return undefined;
  return /^\.ste-control\/roleplay\/[^/]+\/(?:inheritance\.json|(?:memory-journal|memory-updates|maintenance|turns)\/[^/]+\.json)$/.test(relative) ? relative : undefined;
}

interface StoryFileIndex {
  runtimeByStoryDir: Map<string, string[]>;
  writebackByStoryId: Map<string, string[]>;
}

function buildStoryFileIndex(files: Map<string, VaultEntry>): StoryFileIndex {
  const runtimeByStoryDir = new Map<string, string[]>();
  const writebackByStoryId = new Map<string, string[]>();
  for (const path of files.keys()) {
    const wb = /^\.ste\/写回备份\/([^/]+)\/[^/]+\.jsonl$/.exec(path);
    if (wb) {
      const list = writebackByStoryId.get(wb[1]);
      if (list) list.push(path); else writebackByStoryId.set(wb[1], [path]);
      continue;
    }
    const storyMatch = /^(角色\/[^/]+\/故事\/[^/]+|临时\/(?!记录\/|卡片\/)[^/]+)\/(\.ste-(?:runtime|control)\/.+)$/.exec(path);
    if (storyMatch) {
      const list = runtimeByStoryDir.get(storyMatch[1]);
      if (list) list.push(path); else runtimeByStoryDir.set(storyMatch[1], [path]);
    }
  }
  return { runtimeByStoryDir, writebackByStoryId };
}

function ownedPaths(item: DiskRecord, files: Map<string, VaultEntry>, storyIndex?: StoryFileIndex): Set<string> {
  const paths = new Set([item.path]);
  const dir = parentDir(item.path);
  if (item.store === 'characters') {
    const character = item.record as unknown as ArchiveCharacter;
    paths.add(`${dir}/卡片.png`);
    paths.add(`${dir}/立绘/立绘.json`);
    for (const row of character.portraitRows ?? []) for (const image of row.items) {
      if (image.fileName && isSafeFileSegment(image.fileName)) paths.add(`${dir}/立绘/${safeName(row.title, '未命名行')}/${image.fileName}`);
    }
    for (const attachment of character.attachments ?? []) {
      const relative = resolveAttachmentRelativePath(attachment);
      if (relative) paths.add(`${dir}/${relative}`);
    }
  } else if (item.store === 'archiveStories') {
    const story = item.record as unknown as ArchiveStory;
    paths.add(`${dir}/聊天.jsonl`);
    const stems: string[] = [];
    for (const branch of story.branches ?? []) {
      const stem = ensureUnique('分支·' + safeName(branch.name, '未命名分支'), stems);
      stems.push(stem); paths.add(`${dir}/${stem}.jsonl`);
    }
    if (storyIndex) {
      for (const path of storyIndex.runtimeByStoryDir.get(dir) ?? []) {
        if (runtimeOwned(path.slice(dir.length + 1), story)) paths.add(path);
      }
      for (const path of storyIndex.writebackByStoryId.get(story.id) ?? []) {
        paths.add(path);
      }
    } else {
      for (const path of files.keys()) {
        if (path.startsWith(dir + '/') && runtimeOwned(path.slice(dir.length + 1), story)) paths.add(path);
        if (path.startsWith(`.ste/写回备份/${story.id}/`) && path.endsWith('.jsonl')) paths.add(path);
      }
    }
  } else if (item.store === 'cards') paths.add(item.path.replace(/\.json$/, '.png'));
  return new Set([...paths].filter(path => files.has(path)));
}

function collectStringReferences(value: unknown, add: (path: string) => void): void {
  if (typeof value === 'string') { if (safePath(value)) add(value); return; }
  if (Array.isArray(value)) { value.forEach(child => collectStringReferences(child, add)); return; }
  if (value && typeof value === 'object') for (const [key, child] of Object.entries(value)) {
    // Import provenance does not grant ownership or permission to delete its source.
    if (key !== 'sourcePath') collectStringReferences(child, add);
  }
}

/** 53-bit string hash (cyrb53). A collision can only add an owner, which keeps a file. */
function pathHash(path: string): number {
  const key = pathKey(path);
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < key.length; i++) {
    const ch = key.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/** ownedPaths reads only these fields, so cached records never hold story bodies. */
function ownershipFields(record: BaseRecord & Record<string, unknown>): DiskRecord['record'] {
  const { id, updatedAt, characterId, bookId, portraitRows, attachments, branches } = record;
  return { id, updatedAt, characterId, bookId, portraitRows, attachments, branches: Array.isArray(branches)
    ? branches.map(branch => branch && typeof branch === 'object' ? { id: branch.id, name: branch.name } : branch) : branches };
}

/** What one file contributes to an inventory; depends only on its path and bytes. */
type FileFacts =
  | { kind: 'none' } | { kind: 'known' } | { kind: 'error'; error: string }
  | { kind: 'record'; item: DiskRecord; references: Float64Array };
/**
 * Facts by size and modification time, like the story cache. Every scan still lists the
 * whole vault, but a deletion no longer re-reads hundreds of MB of unchanged records.
 * References are kept as path hashes: callers only ask about files present in the listing.
 */
const factCache = new WeakMap<VaultFs, Map<string, { stamp: string; facts: FileFacts }>>();

async function readFacts(fs: VaultFs, path: string, entry: VaultEntry): Promise<FileFacts> {
  const mediaFile = /^世界素材\/([a-f0-9]{64})\.json$/.exec(path);
  if (mediaFile) {
    try { if (entry.size <= 7_000_000) { const asset = JSON.parse(await fs.readText(path)); if (validWorldMedia(asset) && asset.id === mediaFile[1]) return { kind: 'known' }; } } catch { /* Unknown/damaged resources stay protected. */ }
    return { kind: 'none' };
  }
  const worldFile = /^世界\/([a-f0-9-]{36})\/(\d{6})\.json$/.exec(path);
  if (worldFile) {
    try {
      const commit = JSON.parse(await fs.readText(path));
      if (validCommit(commit) && commit.worldId === worldFile[1] && commit.revision === Number(worldFile[2])) return { kind: 'known' };
    } catch { /* Damaged commits remain protected unknown files; recover in World Console. */ }
    return { kind: 'none' };
  }
  const store = recordStore(path);
  if (store) {
    try {
      const raw = path.endsWith('.md') ? parseFrontmatter(await fs.readText(path)).fields : JSON.parse(await fs.readText(path));
      const record = ['worldbooks', 'presets', 'regexes'].includes(store) ? raw.__ste : raw;
      if (!record || typeof record.id !== 'string') {
        // Valid ST files with no STE identity are user files, never cleanup candidates.
        if (['worldbooks', 'presets', 'regexes'].includes(store)) return { kind: 'none' };
        throw new Error('缺少记录身份');
      }
      const references = new Set<number>();
      // Include raw asset payload references as well as its STE metadata.
      collectStringReferences(raw, reference => {
        references.add(pathHash(reference)); references.add(pathHash(joinPath(parentDir(path), reference)));
      });
      return { kind: 'record', item: { store, path, record: ownershipFields(record) }, references: Float64Array.from(references) };
    } catch (error) { return { kind: 'error', error: errorText(error) }; }
  }
  const recovery = storyRecoveryPath(path);
  if (recovery) {
    try {
      const value = JSON.parse(await fs.readText(path));
      if (value?.schema !== 1 || !['committed', 'rolled-back', 'resolved', 'complete', 'succeeded', 'failed', 'cancelled', 'adopted'].includes(value.status)) throw new Error('存在未完成或无效的恢复记录');
      if (recovery.includes('/memory-journal/') && (typeof value.operationId !== 'string'
        || !/^[a-f0-9]{64}$/.test(value.proposalDigest) || typeof value.manual !== 'boolean'
        || !Array.isArray(value.sourceRefs) || !Array.isArray(value.changes) || !value.changes.length
        || value.changes.some((change: { path?: unknown; before?: unknown; after?: unknown }) => !change
          || !safePath(change.path) || !change.path.endsWith('.md') || typeof change.after !== 'string'
          || change.before !== null && typeof change.before !== 'string'))) throw new Error('记忆恢复记录格式无效');
    } catch (error) { return { kind: 'error', error: errorText(error) }; }
  }
  return { kind: 'none' };
}

const SCAN_IO_LIMIT = 8;

async function mapScanLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i], i);
    }),
  );
  return out;
}

async function inventory(fs: VaultFs, ignoredJournal?: string, includeRetained = true): Promise<Inventory> {
  const result: Inventory = { files: new Map(), directories: new Set(), records: [], errors: [], known: new Set(), references: new Map() };
  let visited = 0;
  let abortedByLimit = false;
  let currentLevel: Array<{ dir: string; depth: number }> = [{ dir: '', depth: 0 }];

  while (currentLevel.length > 0 && !abortedByLimit) {
    const validBatch: Array<{ dir: string; depth: number }> = [];
    for (const node of currentLevel) {
      if (node.depth > 40 || ++visited > 100000) {
        result.errors.push('目录过深或文件过多，扫描未完成');
        abortedByLimit = true;
        break;
      }
      validBatch.push(node);
    }
    if (abortedByLimit || validBatch.length === 0) break;

    let listedBatch: Array<{ entries?: VaultEntry[]; error?: unknown }>;
    if (fs.listMany && validBatch.length > 1) {
      try {
        const lists = await fs.listMany(validBatch.map((n) => n.dir));
        listedBatch = lists.map((entries) => ({ entries }));
      } catch {
        listedBatch = await mapScanLimit(validBatch, SCAN_IO_LIMIT, async (n) => {
          try { return { entries: await fs.list(n.dir) }; }
          catch (error) { return { error }; }
        });
      }
    } else {
      listedBatch = await mapScanLimit(validBatch, SCAN_IO_LIMIT, async (n) => {
        try { return { entries: await fs.list(n.dir) }; }
        catch (error) { return { error }; }
      });
    }

    const nextLevel: Array<{ dir: string; depth: number }> = [];
    for (let i = 0; i < validBatch.length; i++) {
      const { dir, depth } = validBatch[i];
      const outcome = listedBatch[i];
      if (outcome.error !== undefined || !outcome.entries) {
        result.errors.push(`${dir}: ${errorText(outcome.error)}`);
        continue;
      }
      for (const entry of outcome.entries) {
        if (!safeExistingSegment(entry.name) || entry.isSymlink) {
          result.errors.push(`${joinPath(dir, entry.name)}: 已跳过链接或非法路径`);
          continue;
        }
        const path = joinPath(dir, entry.name);
        if (!includeRetained && path === RETAINED) continue;
        if (entry.isDir) {
          result.directories.add(path);
          nextLevel.push({ dir: path, depth: depth + 1 });
        } else {
          result.files.set(path, entry);
        }
      }
    }
    currentLevel = nextLevel;
  }

  let cache = factCache.get(fs);
  if (!cache) { cache = new Map(); factCache.set(fs, cache); }
  for (const path of cache.keys()) if (!result.files.has(path)) cache.delete(path);
  const facts = new Map<string, FileFacts>();
  const uncachedFactTargets: Array<{ path: string; entry: VaultEntry; stamp?: string }> = [];
  for (const [path, entry] of result.files) {
    if (!/^世界素材\/[a-f0-9]{64}\.json$|^世界\/[a-f0-9-]{36}\/\d{6}\.json$/.test(path) && !recordStore(path) && !storyRecoveryPath(path)) continue;
    const stamp = Number.isFinite(entry.modifiedAt) ? `${entry.size}:${entry.modifiedAt}` : undefined;
    const hit = cache.get(path);
    const fact = stamp && hit?.stamp === stamp ? hit.facts : undefined;
    if (fact) {
      facts.set(path, fact);
    } else {
      uncachedFactTargets.push({ path, entry, stamp });
    }
  }
  if (uncachedFactTargets.length > 0) {
    const computed = await mapScanLimit(uncachedFactTargets, SCAN_IO_LIMIT, async ({ path, entry, stamp }) => {
      const fact = await readFacts(fs, path, entry);
      return { path, stamp, fact };
    });
    for (const { path, stamp, fact } of computed) {
      if (stamp) cache.set(path, { stamp, facts: fact }); else cache.delete(path);
      facts.set(path, fact);
    }
  }
  const filesByHash = new Map<number, string[]>();
  for (const path of result.files.keys()) {
    const hash = pathHash(path), same = filesByHash.get(hash);
    if (same) same.push(path); else filesByHash.set(hash, [path]);
  }
  const addOwner = (path: string, item: DiskRecord) => {
    const owners = result.references.get(pathKey(path)) ?? new Set<string>();
    owners.add(recordKey(item)); result.references.set(pathKey(path), owners);
  };
  const seen = new Set<string>();
  for (const [path, fact] of facts) {
    if (fact.kind === 'known') result.known.add(path);
    if (fact.kind === 'error' && !storyRecoveryPath(path)) result.errors.push(`${path}: ${fact.error}`);
    if (fact.kind !== 'record') continue;
    if (seen.has(recordKey(fact.item))) result.errors.push(`${path}: 记录身份重复，需先确认原件`);
    seen.add(recordKey(fact.item));
    result.records.push(fact.item);
    for (const hash of fact.references) for (const file of filesByHash.get(hash) ?? []) addOwner(file, fact.item);
  }
  const storyIndex = buildStoryFileIndex(result.files);
  for (const item of result.records) {
    try {
      for (const path of ownedPaths(item, result.files, storyIndex)) { result.known.add(path); addOwner(path, item); }
    } catch (error) { result.errors.push(`${item.path}: ${errorText(error)}`); }
  }
  // Journals can refer to files absent from the latest record; unresolved ones block cleanup.
  for (const path of result.files.keys()) {
    if (path.startsWith(RETAINED + '/')) continue;
    if (path === ignoredJournal) continue;
    if (path.startsWith('.ste/moves/') && path.endsWith('/manifest.json')) { result.errors.push(`${path}: 记录移动需要先完成恢复`); continue; }
    if (/^角色\/[^/]+\/\.ste-control\/portrait-journal\/[^/]+\.json$/.test(path)) { result.errors.push(`${path}: 立绘操作需要先完成恢复`); continue; }
    const fact = facts.get(path);
    if (storyRecoveryPath(path) && fact?.kind === 'error') result.errors.push(`${path}: ${fact.error}`);
  }
  return result;
}

export async function prepareFileRemoval(vault: VaultBackend, store: StoreName, id: string): Promise<FileRemovalPreview> {
  return (await prepareFileRemovals(vault, [{ store, id }]))[0];
}

/** Confirmation is advisory: read only selected records and their own files, never hash their bodies. */
export async function prepareFileRemovals(vault: VaultBackend, targets: { store: StoreName; id: string }[]): Promise<FileRemovalPreview[]> {
  const previews: FileRemovalPreview[] = [];
  for (const { store, id } of targets) previews.push(await targetRemovalPreview(vault, store, id));
  return previews;
}

async function targetRemovalPreview(vault: VaultBackend, store: StoreName, id: string): Promise<FileRemovalPreview> {
  const preview: FileRemovalPreview = { store, id, files: [], count: 0, bytes: 0, usesTrash: !!vault.fs.trashFile };
  const indexed = await vault.pathOf(store, id);
  if (!indexed) return preview;
  const path = store === 'characters' ? `${indexed}/档案.json` : store === 'archiveStories' ? `${indexed}/故事.json` : indexed;
  const fs = vault.fs;
  await assertSafePath(fs, path, true);
  if (!(await fs.stat(path)).exists) return preview;
  const raw = path.endsWith('.md') ? parseFrontmatter(await fs.readText(path)).fields : JSON.parse(await fs.readText(path));
  const record = ['worldbooks', 'presets', 'regexes'].includes(store) ? raw.__ste : raw;
  if (record?.id !== id) throw new Error('记录已改变，请重新打开删除目标');
  const item: DiskRecord = { store, path, record };
  const files = new Map<string, VaultEntry>();
  const dir = parentDir(path);
  // A record's immediate neighbors contain its profile, JSONL working copies and card PNG.
  for (const entry of await fs.list(dir)) {
    if (!entry.isDir && !entry.isSymlink) files.set(joinPath(dir, entry.name), entry);
  }
  if (store === 'characters') {
    const character = record as ArchiveCharacter;
    const directories = new Set([`${dir}/立绘`]);
    for (const row of character.portraitRows ?? []) directories.add(`${dir}/立绘/${safeName(row.title, '未命名行')}`);
    if (character.attachments?.length) directories.add(`${dir}/附件`);
    for (const directory of directories) {
      await assertSafePath(fs, directory, true);
      for (const entry of await fs.list(directory)) if (!entry.isDir && !entry.isSymlink) files.set(joinPath(directory, entry.name), entry);
    }
    const walkChildren = async (directory: string): Promise<void> => {
      for (const entry of await fs.list(directory)) {
        if (entry.isSymlink || !safeExistingSegment(entry.name)) throw new Error('角色目录含链接或异常路径，已停止删除');
        const child = joinPath(directory, entry.name);
        if (entry.isDir) await walkChildren(child);
        else files.set(child, entry);
      }
    };
    await walkChildren(dir);
  } else if (store === 'archiveStories') {
    const story = record as ArchiveStory;
    const branches = ['main', ...(story.branches ?? []).map(branch => branchKey(branch.id))];
    const walkRuntime = async (directory: string, depth = 0): Promise<void> => {
      if (depth > 8) return; // Leave unexpected deep user directories in place.
      for (const entry of await fs.list(directory)) {
        if (!isSafeFileSegment(entry.name) || entry.isSymlink) continue;
        const child = joinPath(directory, entry.name);
        if (entry.isDir) await walkRuntime(child, depth + 1);
        else if (runtimeOwned(child.slice(dir.length + 1), story)) files.set(child, entry);
      }
    };
    for (const branch of branches) for (const root of [`${dir}/memory/${branch}`, `${dir}/.ste-control/roleplay/${branch}`]) {
      await assertSafePath(fs, root, true);
      await walkRuntime(root);
    }
    {
      const wbRoot = `.ste/写回备份/${story.id}`;
      await assertSafePath(fs, wbRoot, true);
      for (const entry of await fs.list(wbRoot)) {
        if (!entry.isDir && !entry.isSymlink && isSafeFileSegment(entry.name) && entry.name.endsWith('.jsonl')) {
          files.set(joinPath(wbRoot, entry.name), entry);
        }
      }
    }
  }
  for (const file of store === 'characters' ? files.keys() : ownedPaths(item, files)) {
    const entry = files.get(file)!;
    preview.files.push({ path: file, size: entry.size });
  }
  preview.count = preview.files.length;
  preview.bytes = preview.files.reduce((total, file) => total + file.size, 0);
  return preview;
}

/** Shared character media can be referenced by other records; retain that protection at execution. */
async function characterRemovalPreview(vault: VaultBackend, id: string): Promise<FileRemovalPreview> {
  if (!await vault.pathOf('characters', id)) return { store: 'characters', id, files: [], count: 0, bytes: 0, usesTrash: !!vault.fs.trashFile };
  const disk = await inventory(vault.fs, undefined, false);
  if (disk.errors.length) throw new Error(`文件检查未完成，已停止删除：${disk.errors.join('；')}`);
  const item = disk.records.find(record => record.store === 'characters' && record.record.id === id);
  if (!item) throw new Error('记录已改变或无法读取，请重新检查');
  const stories = disk.records.filter(record => record.store === 'archiveStories' && record.record.characterId === id);
  const storyIds = new Set(stories.map(record => record.record.id));
  const records = [item, ...stories, ...disk.records.filter(record =>
    (record.store === 'summaries' || record.store === 'stories') && storyIds.has(String(record.record.bookId)))];
  const owners = new Set(records.map(recordKey));
  const candidates = new Set(records.flatMap(record => [...ownedPaths(record, disk.files)]));
  // User-imported TXT/HTML and other local files belong to this character directory too.
  const root = parentDir(item.path) + '/';
  for (const file of disk.files.keys()) if (file.startsWith(root)) candidates.add(file);
  const files = [...candidates]
    .filter(file => ![...(disk.references.get(pathKey(file)) ?? [])].some(owner => !owners.has(owner)))
    .map(path => ({ path, size: disk.files.get(path)!.size }));
  if (records.some(record => !files.some(file => file.path === record.path))) throw new Error('记录文件仍被其他条目引用，已停止删除');
  return { store: 'characters', id, records: records.map(record => ({ store: record.store, id: record.record.id })), files, count: files.length, bytes: files.reduce((total, file) => total + file.size, 0), usesTrash: !!vault.fs.trashFile };
}

async function readManifest(fs: VaultFs, operationId: string, parent = RETAINED): Promise<Manifest> {
  const path = `${parent}/${operationId}/manifest.json`;
  await assertSafePath(fs, path);
  const value = JSON.parse(await fs.readText(path)) as Manifest;
  if (value?.schema !== 1 || value.operationId !== operationId || !operationIdPattern.test(operationId)
    || typeof value.id !== 'string' || typeof value.store !== 'string' || typeof value.deleteFiles !== 'boolean'
    || value.recycleAfter !== undefined && (!value.deleteFiles || !Number.isSafeInteger(value.createdAt)
      || !Number.isSafeInteger(value.recycleAfter) || value.recycleAfter !== value.createdAt + RECYCLE_RETENTION_MS)
    || !Array.isArray(value.files) || new Set(value.files.map(file => pathKey(file.path))).size !== value.files.length
    || value.files.some(file => !safePath(file.path) || (file.path.startsWith('.ste/') && !isWritebackBackupPath(file.path))
      || typeof file.size !== 'number' || !Number.isFinite(file.size) || file.size < 0 || !/^(?:raw:)?[a-f0-9]{64}$/.test(file.version))) {
    throw new Error(`保留区恢复清单损坏：${path}`);
  }
  return value;
}

async function isCommitted(fs: VaultFs, manifest: Manifest, parent = RETAINED): Promise<boolean> {
  const path = `${parent}/${manifest.operationId}/committed.json`;
  if (!(await fs.stat(path)).exists) return false;
  await assertSafePath(fs, path);
  const marker = JSON.parse(await fs.readText(path));
  if (marker.digest !== sha256(JSON.stringify(manifest))) throw new Error(`保留区提交记录损坏：${path}`);
  return true;
}

async function rollback(fs: VaultFs, manifest: Manifest): Promise<void> {
  for (const file of [...manifest.files].reverse()) {
    const staged = stagedPath(manifest, file.path);
    const atSource = (await fs.stat(file.path)).exists, atTarget = (await fs.stat(staged)).exists;
    if (atSource === atTarget) throw new Error(`无法自动还原，原文件与保留文件状态冲突：${file.path}`);
    const present = atTarget ? staged : file.path;
    if (await fileVersion(fs, present, file.version) !== file.version) throw new Error(`文件已更改，需手动恢复：${present}`);
    if (atTarget) {
      await assertSafePath(fs, file.path, true);
      await fs.mkdir(parentDir(file.path));
      await fs.rename(staged, file.path);
    }
  }
  await fs.removeFile(manifestPath(manifest.operationId));
}

async function hasAnyRetainedFileOrUnsafeEntry(fs: VaultFs, dir: string, depth = 0): Promise<boolean> {
  if (depth > 40) return true;
  let entries: VaultEntry[];
  try { entries = await fs.list(dir); } catch { return true; }
  for (const entry of entries) {
    if (!safeExistingSegment(entry.name) || entry.isSymlink || !entry.isDir) return true;
    if (await hasAnyRetainedFileOrUnsafeEntry(fs, joinPath(dir, entry.name), depth + 1)) return true;
  }
  return false;
}

async function pruneEmptyDirTree(fs: VaultFs, dir: string, depth = 0): Promise<void> {
  if (depth > 40) return;
  try {
    for (const entry of await fs.list(dir)) {
      if (!safeExistingSegment(entry.name) || entry.isSymlink || !entry.isDir) return;
      await pruneEmptyDirTree(fs, joinPath(dir, entry.name), depth + 1);
    }
    await fs.removeEmptyDir(dir);
  } catch { /* best-effort empty shell directory tidy */ }
}

/** Prepared operations have no committed deletion: recover all their source files first. */
export async function recoverFileMaintenance(fs: VaultFs): Promise<void> {
  await recoverRecordMoves(fs);
  await mutationCoordinator(fs).queue.enqueue('retention-recovery', () => recoverRetentions(fs));
}

async function recoverRetentions(fs: VaultFs): Promise<void> {
  await recoverFinishedRetentions(fs);
  await assertSafePath(fs, RETAINED, true);
  for (const entry of await fs.list(RETAINED)) {
    if (entry.isSymlink || !entry.isDir || !operationIdPattern.test(entry.name)) throw new Error('保留区存在无法确认的恢复内容，请先检查');
    if (activeOpsOf(fs).has(entry.name)) continue;
    if (!(await fs.stat(manifestPath(entry.name))).exists) {
      // Completed rollbacks or recycled operations leave empty directories, never unpublished files.
      // Check only this operation's subtree instead of scanning the entire vault on startup.
      const opRoot = `${RETAINED}/${entry.name}`;
      if (await hasAnyRetainedFileOrUnsafeEntry(fs, opRoot)) throw new Error('保留区缺少恢复清单');
      await pruneEmptyDirTree(fs, opRoot);
      continue;
    }
    const manifest = await readManifest(fs, entry.name);
    if (!await isCommitted(fs, manifest)) await rollback(fs, manifest);
    else {
      const pending = await tidyEmptyRetainedOperationsUnlocked(fs, new Set([entry.name]));
      if (pending.length) console.warn('[vault] 已回收记录清理待重试', pending.length);
    }
  }
}

export async function executeFileRemoval(vault: VaultBackend, store: StoreName, id: string, options: RemoveOptions): Promise<{ store: StoreName; id: string }[]> {
  const epoch = getVaultEpoch();
  const fs = vault.fs;
  // Startup/index recovery already restores interrupted operations. Daily deletion does not
  // reopen every historical manifest, and execution refreshes only the selected target.
  const preview = store === 'characters' ? await characterRemovalPreview(vault, id) : await targetRemovalPreview(vault, store, id);
  if (getVaultEpoch() !== epoch) throw new Error('文件库已切换，删除已停止');
  if (!preview.count) return [];
  const operationId = crypto.randomUUID();
  const files: ManagedFile[] = [];
  for (const file of preview.files) files.push({ ...file, version: await fileVersion(fs, file.path) });
  if (getVaultEpoch() !== epoch) throw new Error('文件库已切换，删除已停止');
  const manifest: Manifest = { schema: 1, operationId, store, id, createdAt: Date.now(), deleteFiles: options.deleteFiles, files };
  const records = preview.records ?? [{ store, id }];
  try { await movePreparedFiles(fs, manifest, true); }
  catch (error) {
    if (error && typeof error === 'object' && 'committed' in error && error.committed) Object.assign(error, { removedRecords: records });
    throw error;
  }
  return records;
}

export interface RetainedOperation {
  operationId: string; createdAt: number; store: string; paths: string[]; bytes: number;
  /** Record folder or file name; the first path may be an attachment. */
  title: string;
  recycleAfter?: number; restorable: boolean; issue?: string;
}

/** Profiles and stories are named by their folder; other records by their file. */
function retainedTitle(path: string): string {
  const name = baseName(path);
  return name === '档案.json' || name === '故事.json' ? baseName(parentDir(path)) : name.replace(/\.(?:json|md)$/i, '');
}

export function recycleExpiryLabel(recycleAfter: number | undefined, now = Date.now()): string {
  if (recycleAfter === undefined) return '长期保留';
  if (recycleAfter <= now) return '已到期，稍后自动移入系统回收站';
  const days = Math.ceil((recycleAfter - now) / (24 * 60 * 60 * 1000));
  return `${days} 天后（${new Date(recycleAfter).toLocaleDateString('zh-CN')}）移入系统回收站`;
}

/** Read manifests only: opening the recycle list never reads or encodes retained bodies. */
export async function listRetainedOperations(vault: VaultBackend): Promise<RetainedOperation[]> {
  const fs = vault.fs, results: RetainedOperation[] = [];
  await assertSafePath(fs, RETAINED, true);
  for (const entry of await fs.list(RETAINED)) {
    if (!entry.isDir || entry.isSymlink || !operationIdPattern.test(entry.name)) continue;
    if (!(await fs.stat(manifestPath(entry.name))).exists) continue;
    try {
      const m = await readManifest(fs, entry.name);
      const primary = m.files.find(file => recordStore(file.path) === m.store);
      results.push({ operationId: m.operationId, createdAt: m.createdAt, store: m.store, paths: m.files.map(f => f.path),
        title: primary ? retainedTitle(primary.path) : m.files[0] ? baseName(m.files[0].path) : '空回收记录',
        bytes: m.files.reduce((n, f) => n + f.size, 0), recycleAfter: m.recycleAfter,
        restorable: !!primary, ...(!primary ? { issue: '仅保留附件；请定位文件后手动恢复，避免覆盖当前档案。' } : {}) });
    } catch { results.push({ operationId: entry.name, createdAt: 0, store: '', paths: [], bytes: 0, title: '无法读取的回收记录', restorable: false, issue: '清单损坏，请定位文件检查。' }); }
  }
  return results.sort((a, b) => b.createdAt - a.createdAt);
}

/** Restore files with the same no-overwrite rename and restart recovery used by deletion. */
export async function restoreRetainedOperation(vault: VaultBackend, operationId: string): Promise<void> {
  const epoch = getVaultEpoch(), fs = vault.fs;
  return withVaultMutation(fs, async () => {
    const active = activeOpsOf(fs);
    /* shared via mutationCoordinator */
    if (active.has(operationId)) throw new Error('此项仍在处理中，请稍后重试');
    active.add(operationId);
    try {
    const check = () => { if (epoch !== getVaultEpoch() || getActiveVault() && getActiveVault() !== vault) throw new Error('文件库已切换，恢复已停止'); };
    check();
    const m = await readManifest(fs, operationId);
    const primary = m.files.find(file => recordStore(file.path) === m.store);
    if (!primary || !vault.registerRestoredRecord) throw new Error('此项仅保留附件，请定位文件后手动恢复');
    const committed = await isCommitted(fs, m);
    const records: { store: StoreName; id: string; path: string }[] = [];
    for (const file of m.files) {
      const store = recordStore(file.path); if (!store) continue;
      const present = (await fs.stat(stagedPath(m, file.path))).exists ? stagedPath(m, file.path) : file.path;
      const raw = file.path.endsWith('.md') ? parseFrontmatter(await fs.readText(present)).fields : JSON.parse(await fs.readText(present));
      const record = ['worldbooks', 'presets', 'regexes'].includes(store) ? raw.__ste : raw;
      if (typeof record?.id !== 'string') throw new Error('回收记录身份缺失，已停止恢复');
      if (committed && await vault.pathOf(store, record.id)) throw new Error('已有同身份记录，已停止恢复');
      records.push({ store, id: record.id, path: file.path });
    }
    if (committed && await vault.pathOf(m.store, m.id)) throw new Error('已有同身份记录，已停止恢复');
    // Preflight every source before any move; partial expiry never restores a half record.
    for (const file of m.files) {
      const staged = stagedPath(m, file.path);
      await assertSafePath(fs, file.path, true);
      const original = (await fs.stat(file.path)).exists;
      const retained = (await fs.stat(staged)).exists;
      if (original === retained || committed && original) throw new Error('原位置有文件或回收文件不完整，已停止恢复');
      if (await fileVersion(fs, retained ? staged : file.path, file.version) !== file.version) throw new Error('保留文件已改变，已停止恢复');
    }
    check();
    // Removing the commit marker publishes restoration intent. Restart recovery then
    // completes rollback, including files already renamed before an interruption.
    if (committed) await fs.removeFile(`${RETAINED}/${operationId}/committed.json`);
    await rollback(fs, m);
    for (const record of records) await vault.registerRestoredRecord(record.store, record.id, record.path);
    } finally { active.delete(operationId); }
  });
}

/** Finish a portrait deletion after its own metadata journal has committed. */
export async function finalizeRetainedFiles(fs: VaultFs, options: {
  operationId: string; store: StoreName; id: string; paths: string[]; deleteFiles: boolean;
}): Promise<void> {
  if (!options.paths.length) return;
  const epoch = getVaultEpoch();
  if (!operationIdPattern.test(options.operationId) || options.paths.some(path => !safePath(path) || path.startsWith('.ste/'))) throw new Error('文件保留操作路径无效');
  const existing = (await fs.stat(manifestPath(options.operationId))).exists;
  if (existing) {
    const manifest = await readManifest(fs, options.operationId);
    if (manifest.store !== options.store || manifest.id !== options.id || manifest.deleteFiles !== options.deleteFiles
      || manifest.files.some(file => !options.paths.includes(file.path))) throw new Error('文件保留操作身份冲突');
    if (await isCommitted(fs, manifest)) {
      return;
    }
    await rollback(fs, manifest);
  }
  const characterDirectory = options.paths[0].split('/').slice(0, 2).join('/');
  const disk = await inventory(fs, `${characterDirectory}/.ste-control/portrait-journal/${options.operationId}.json`);
  if (disk.errors.length) throw new Error(`文件检查未完成：${disk.errors.join('；')}`);
  const files: ManagedFile[] = [];
  for (const path of new Set(options.paths)) {
    if (disk.references.has(pathKey(path))) continue;
    const entry = disk.files.get(path);
    if (entry) files.push({ path, size: entry.size, version: await fileVersion(fs, path) });
  }
  if (!files.length) return;
  if (getVaultEpoch() !== epoch) throw new Error('文件库已切换，文件保留已停止');
  await movePreparedFiles(fs, { schema: 1, operationId: options.operationId, store: options.store, id: options.id, createdAt: Date.now(), deleteFiles: options.deleteFiles, files });
}

async function movePreparedFiles(fs: VaultFs, manifest: Manifest, versionsFresh = false): Promise<void> {
  if (manifest.deleteFiles) manifest = { ...manifest, recycleAfter: manifest.createdAt + RECYCLE_RETENTION_MS };
  const { operationId } = manifest;
  const epoch = getVaultEpoch();
  const check = () => { if (getVaultEpoch() !== epoch) throw new Error('文件库已切换，文件操作已停止'); };
  const root = `${RETAINED}/${operationId}`;
  const active = activeOpsOf(fs);
  /* shared via mutationCoordinator */
  active.add(operationId);
  let committed = false;
  try {
    await assertSafePath(fs, root, true);
    await fs.mkdir(root);
    await fs.writeText(manifestPath(operationId), JSON.stringify(manifest));
    // Read back durable intent before touching the first source file.
    await readManifest(fs, operationId);
    for (const file of manifest.files) {
      check();
      if (versionsFresh) await assertSafePath(fs, file.path);
      else if (await fileVersion(fs, file.path, file.version) !== file.version) throw new Error(`文件已改变，请重新确认：${file.path}`);
      const target = stagedPath(manifest, file.path);
      await assertSafePath(fs, target, true);
      await fs.mkdir(parentDir(target));
      check();
      await fs.rename(file.path, target);
    }
    check();
    await fs.writeText(`${root}/committed.json`, JSON.stringify({ digest: sha256(JSON.stringify(manifest)) }));
    committed = await isCommitted(fs, manifest);
    const directories = new Set<string>();
    for (const file of manifest.files) {
      let dir = parentDir(file.path);
      while (dir && dir.includes('/')) { directories.add(dir); dir = parentDir(dir); }
    }
    for (const dir of [...directories].sort((a, b) => b.length - a.length)) { check(); await fs.removeEmptyDir(dir); }
  } catch (error) {
    if (!committed) {
      // Lost write responses can still have committed successfully.
      try { committed = await isCommitted(fs, manifest); } catch { /* Leave corrupt marker blocked for inspection. */ }
    }
    if (committed) throw Object.assign(new Error(`条目已移除，部分文件仍保留在 ${root}，请在文件检查中重试：${errorText(error)}`), { committed: true, operationId });
    try { await rollback(fs, manifest); }
    catch (recoveryError) { throw new Error(`${errorText(error)}；恢复未完成：${errorText(recoveryError)}。保留区：${root}`); }
    throw error;
  } finally { active.delete(operationId); }
}

export async function scanVaultFiles(vault: VaultBackend): Promise<FileMaintenanceScan> {
  const epoch = getVaultEpoch(), fs = vault.fs;
  const disk = await inventory(fs);
  const entries: FileMaintenanceEntry[] = [];
  const retained = new Map<string, ManagedFile & { recycleAfter?: number }>();
  for (const entry of await fs.list(RETAINED).catch(error => { disk.errors.push(errorText(error)); return []; })) {
    if (!entry.isDir || entry.isSymlink || !operationIdPattern.test(entry.name)) { disk.errors.push('保留区含未知恢复内容'); continue; }
    if (!(await fs.stat(manifestPath(entry.name))).exists) continue;
    try {
      const manifest = await readManifest(fs, entry.name);
      disk.known.add(manifestPath(entry.name));
      if (!await isCommitted(fs, manifest)) throw new Error('删除操作未完成，请重新打开库以恢复');
      disk.known.add(`${RETAINED}/${entry.name}/committed.json`);
      for (const file of manifest.files) retained.set(stagedPath(manifest, file.path), { ...file, recycleAfter: manifest.recycleAfter });
    } catch (error) { disk.errors.push(`${entry.name}: ${errorText(error)}`); }
  }
  for (const [path, entry] of disk.files) {
    if (disk.known.has(path)) continue;
    let category: MaintenanceCategory = 'unknown', reason = '无法确认归属，仅供查看', version = '';
    if (retained.has(path)) {
      if (disk.references.has(pathKey(path))) reason = '保留文件正在被有效记录引用，仅供查看';
      else {
        category = 'retained';
        const file = retained.get(path)!;
        reason = file.recycleAfter === undefined ? `长期保留；原路径：${file.path}`
          : `库内回收站；${new Date(file.recycleAfter).toLocaleString('zh-CN')}后尝试移入系统回收站；原路径：${file.path}`;
      }
    }
    else if (/^角色\/[^/]+\/立绘\/[^/]+\/\.ste-portrait-[a-f0-9-]{36}-\d+\.(?:png|jpe?g|webp|gif|avif|tmp)$/i.test(path)
      && !disk.references.has(pathKey(path))) { category = 'unreferenced'; reason = 'STE 创建的立绘文件，当前档案与恢复记录均无引用'; }
    else if (isWritebackBackupPath(path) && !disk.references.has(pathKey(path))) {
      category = 'unreferenced'; reason = '已移除故事遗留的写回备份文件，当前库内无引用';
    }
    if (category !== 'unknown') {
      try {
        version = await fileVersion(fs, path, retained.get(path)?.version);
        if (category === 'retained' && version !== retained.get(path)!.version) { category = 'unknown'; reason = '保留文件已改变，需手动检查'; }
      } catch (error) { disk.errors.push(`${path}: ${errorText(error)}`); category = 'unknown'; }
    }
    entries.push({ path, size: entry.size, version, category, reason, selectable: category !== 'unknown', recycleAfter: retained.get(path)?.recycleAfter });
  }
  const nonEmptyDirs = new Set<string>();
  for (const path of disk.files.keys()) {
    const parent = parentDir(path);
    if (parent) nonEmptyDirs.add(parent);
  }
  for (const path of disk.directories) {
    const parent = parentDir(path);
    if (parent) nonEmptyDirs.add(parent);
  }
  for (const path of disk.directories) {
    if (!nonEmptyDirs.has(path)) {
      entries.push({ path, size: 0, version: '', category: 'empty-directory', reason: '目录为空，清理前将再次检查', selectable: true });
    }
  }
  if (disk.errors.length) for (const entry of entries) entry.selectable = false;
  return { vault, epoch, createdAt: Date.now(), entries, complete: disk.errors.length === 0, errors: disk.errors,
    bytes: entries.reduce((sum, entry) => sum + entry.size, 0), usesTrash: !!fs.trashFile };
}

export async function cleanupVaultFiles(scan: FileMaintenanceScan, selectedPaths: string[]): Promise<FileCleanupResult> {
  return queueCleanup(scan, selectedPaths);
}

function queueCleanup(scan: FileMaintenanceScan, selectedPaths: string[], expiredBefore?: number, freshScan?: FileMaintenanceScan): Promise<FileCleanupResult> {
  return withVaultMutation(scan.vault.fs, async () => {
    const res = await cleanupFiles(scan, selectedPaths, expiredBefore, freshScan);
    const ops = new Set(
      res.removed
        .map(p => /^\.ste\/retained\/([a-f0-9-]{36})\/files\//i.exec(p)?.[1])
        .filter((x): x is string => Boolean(x)),
    );
    res.failed.push(...await tidyEmptyRetainedOperations(scan.vault.fs, ops));
    return res;
  });
}

/** Once retired, only the two known metadata files may be removed; never a payload or unknown entry. */
async function cleanFinishedRetention(fs: VaultFs, operationId: string): Promise<void> {
  const root = `${FINISHED_RETENTIONS}/${operationId}`;
  await assertSafePath(fs, root);
  const entries = await fs.list(root);
  if (entries.some(entry => entry.isDir || entry.isSymlink || !['manifest.json', 'committed.json'].includes(entry.name))) {
    throw new Error('已回收记录目录含其他文件，已保留，请在文件检查中查看');
  }
  const hasManifest = entries.some(entry => entry.name === 'manifest.json');
  if (hasManifest) {
    const manifest = await readManifest(fs, operationId, FINISHED_RETENTIONS);
    if (!await isCommitted(fs, manifest, FINISHED_RETENTIONS)) throw new Error('已回收记录缺少完成标记，已保留');
  } else if (entries.some(entry => entry.name === 'committed.json')) {
    const marker = JSON.parse(await fs.readText(`${root}/committed.json`));
    if (!marker || Object.keys(marker).length !== 1 || !/^[a-f0-9]{64}$/.test(marker.digest)) {
      throw new Error('已回收记录完成标记损坏，已保留');
    }
  }
  // An interruption after either removal stays outside the rollback namespace.
  for (const name of ['manifest.json', 'committed.json']) {
    if (entries.some(entry => entry.name === name)) await fs.removeFile(`${root}/${name}`);
  }
  await fs.removeEmptyDir(root);
}

async function recoverFinishedRetentions(fs: VaultFs): Promise<void> {
  try {
    await assertSafePath(fs, FINISHED_RETENTIONS, true);
    for (const entry of await fs.list(FINISHED_RETENTIONS)) {
      if (!entry.isDir || entry.isSymlink || !operationIdPattern.test(entry.name)) {
        console.warn('[vault] 已回收记录目录含未知内容，继续保留');
        continue;
      }
      try { await cleanFinishedRetention(fs, entry.name); }
      catch (error) { console.warn('[vault] 已回收记录清理待重试', error instanceof Error ? error.name : 'UnknownError'); }
    }
  } catch (error) { console.warn('[vault] 已回收记录清理待重试', error instanceof Error ? error.name : 'UnknownError'); }
}

function tidyEmptyRetainedOperations(fs: VaultFs, opIds: Set<string>): Promise<FileCleanupResult['failed']> {
  return mutationCoordinator(fs).queue.enqueue('retention-recovery', () => tidyEmptyRetainedOperationsUnlocked(fs, opIds));
}

async function tidyEmptyRetainedOperationsUnlocked(fs: VaultFs, opIds: Set<string>): Promise<FileCleanupResult['failed']> {
  const failed: FileCleanupResult['failed'] = [];
  for (const opId of opIds) {
    if (activeOpsOf(fs).has(opId)) continue;
    activeOpsOf(fs).add(opId);
    try {
      const m = await readManifest(fs, opId);
      if (!await isCommitted(fs, m)) throw new Error('删除尚未完成，已保留恢复记录');
      const root = `${RETAINED}/${opId}`, filesRoot = `${root}/files`;
      if ((await fs.stat(filesRoot)).exists) {
        if (await hasAnyRetainedFileOrUnsafeEntry(fs, filesRoot)) continue;
        await pruneEmptyDirTree(fs, filesRoot);
        if ((await fs.stat(filesRoot)).exists) continue;
      }
      const entries = await fs.list(root);
      if (entries.some(entry => entry.isDir || entry.isSymlink || !['manifest.json', 'committed.json'].includes(entry.name))) {
        throw new Error('回收记录目录含其他文件，已保留，请在文件检查中查看');
      }
      await assertSafePath(fs, FINISHED_RETENTIONS, true);
      await fs.mkdir(FINISHED_RETENTIONS);
      // Keep manifest and commit together until the entire operation is no longer recoverable.
      await fs.rename(root, `${FINISHED_RETENTIONS}/${opId}`);
      await cleanFinishedRetention(fs, opId);
    } catch (error) { failed.push({ path: `${RETAINED}/${opId}`, reason: errorText(error) }); }
    finally { activeOpsOf(fs).delete(opId); }
  }
  return failed;
}

async function cleanupFiles(scan: FileMaintenanceScan, selectedPaths: string[], expiredBefore?: number, precomputedFresh?: FileMaintenanceScan): Promise<FileCleanupResult> {
  const { vault, epoch } = scan, fs = vault.fs;
  const check = () => { if (getVaultEpoch() !== epoch || getActiveVault() && getActiveVault() !== vault) throw new Error('文件库已切换，请重新检查'); };
  check();
  if (!scan.complete) throw new Error('检查未完成，不能安全清理');
  const result: FileCleanupResult = { removed: [], skipped: [], failed: [], bytes: 0, usesTrash: !!fs.trashFile };
  const fresh = precomputedFresh ?? await scanVaultFiles(vault);
  check();
  for (const path of new Set(selectedPaths)) {
    check();
    const original = scan.entries.find(entry => entry.path === path);
    if (!original?.selectable) { result.skipped.push({ path, reason: '不属于可清理的检查结果' }); continue; }
    try {
      // Re-read references between files; a previous await may allow another operation to attach one.
      /* single scan hoisted outside loop under exclusive mutation lock */
      check();
      const current = fresh.entries.find(entry => entry.path === path);
      if (!fresh.complete || !current?.selectable || current.category !== original.category || current.version !== original.version) {
        result.skipped.push({ path, reason: '文件、引用或恢复状态已改变，请重新检查' }); continue;
      }
      if (expiredBefore !== undefined && (!fs.trashFile || current.category !== 'retained' || current.recycleAfter === undefined
        || current.recycleAfter > expiredBefore || current.recycleAfter !== original.recycleAfter)) {
        result.skipped.push({ path, reason: '尚未到期或无法移入系统回收站，继续保留' }); continue;
      }
      await assertSafePath(fs, path);
      check();
      if (current.category === 'empty-directory') {
        if (!await fs.removeEmptyDir(path)) { result.skipped.push({ path, reason: '目录已不为空' }); continue; }
      } else {
        if (await fileVersion(fs, path, original.version) !== original.version) { result.skipped.push({ path, reason: '文件已改变' }); continue; }
        check();
        if (expiredBefore !== undefined) await fs.trashFile!(path);
        else await (fs.trashFile ? fs.trashFile(path) : fs.removeFile(path));
      }
      result.removed.push(path); result.bytes += current.size;
    } catch (error) { result.failed.push({ path, reason: errorText(error) }); }
  }
  return result;
}

/** No full-library scan until a committed, explicitly expiring operation is due. */
export async function recycleExpiredFiles(vault: VaultBackend, now = Date.now()): Promise<FileCleanupResult> {
  const fs = vault.fs, epoch = getVaultEpoch();
  const result: FileCleanupResult = { removed: [], skipped: [], failed: [], bytes: 0, usesTrash: !!fs.trashFile };
  const check = () => { if (getVaultEpoch() !== epoch || getActiveVault() !== vault) throw new Error('文件库已切换，自动回收已停止'); };
  check();
  if (!fs.trashFile) return result;
  await assertSafePath(fs, RETAINED, true);
  let due = false;
  for (const entry of await fs.list(RETAINED)) {
    check();
    if (!entry.isDir || entry.isSymlink || !operationIdPattern.test(entry.name)) throw new Error('回收区存在无法确认的内容，请在文件检查中查看');
    if (activeOpsOf(fs).has(entry.name) || !(await fs.stat(manifestPath(entry.name))).exists) continue;
    const manifest = await readManifest(fs, entry.name);
    if (manifest.recycleAfter !== undefined && manifest.recycleAfter <= now && await isCommitted(fs, manifest)) {
      for (const file of manifest.files) if ((await fs.stat(stagedPath(manifest, file.path))).exists) { due = true; break; }
    }
    if (due) break;
  }
  check();
  if (!due) return result;
  // Run the read-only inventory outside the exclusive 'records' writer queue so character/story
  // listing on Home/ChatHub/Library is never blocked behind background recycling.
  const revBefore = mutationCoordinator(fs).revision;
  const scan = await scanVaultFiles(vault);
  check();
  if (!scan.complete) return result;
  const expired = scan.entries.filter(
    entry => entry.selectable && entry.category === 'retained' && entry.recycleAfter !== undefined && entry.recycleAfter <= now,
  );
  if (expired.length === 0) return result;
  return withVaultMutation(fs, async () => {
    check();
    // Only re-scan if a record mutation occurred while our unlocked scan was running.
    const fresh = mutationCoordinator(fs).revision === revBefore ? scan : await scanVaultFiles(vault);
    check();
    if (!fresh.complete) return result;
    const res = await cleanupFiles(scan, expired.map(entry => entry.path), now, fresh);
    const ops = new Set(
      res.removed
        .map(p => /^\.ste\/retained\/([a-f0-9-]{36})\/files\//i.exec(p)?.[1])
        .filter((x): x is string => Boolean(x)),
    );
    res.failed.push(...await tidyEmptyRetainedOperations(fs, ops));
    return res;
  }, { invalidateIndex: false });
}

interface RecordMove {
  schema: 1; operationId: string; from: string; to: string; before: string; after: string;
}
const MOVE_ROOT = '.ste/moves';
const activeMovesOf = (fs: VaultFs) => mutationCoordinator(fs).activeRecordMoves;
async function finishRecordMove(fs: VaultFs, move: RecordMove, committed: boolean): Promise<void> {
  const root = `${MOVE_ROOT}/${move.operationId}`, backup = `${root}/before`, staged = `${root}/after`;
  if (committed) {
    if (!(await fs.stat(move.to)).exists || await fileVersion(fs, move.to, move.after) !== move.after || (await fs.stat(move.from)).exists) throw new Error('已提交移动的文件状态冲突，请检查恢复记录');
  } else {
    if ((await fs.stat(move.to)).exists) {
      if (await fileVersion(fs, move.to, move.after) !== move.after || (await fs.stat(staged)).exists) throw new Error('移动目标已改变，请手动恢复');
      await fs.rename(move.to, staged);
    }
    const original = (await fs.stat(move.from)).exists, saved = (await fs.stat(backup)).exists;
    if (original === saved) throw new Error('移动原文件状态冲突，请手动恢复');
    if (await fileVersion(fs, original ? move.from : backup, move.before) !== move.before) throw new Error('移动原文件已改变');
    if (saved) { await assertSafePath(fs, move.from, true); await fs.mkdir(parentDir(move.from)); await fs.rename(backup, move.from); }
  }
  // Sources are safe now. A failed metadata cleanup can be retried on reopen.
  for (const path of [backup, staged]) if ((await fs.stat(path)).exists) await fs.removeFile(path);
  await fs.removeFile(`${root}/manifest.json`);
  if ((await fs.stat(`${root}/committed.json`)).exists) await fs.removeFile(`${root}/committed.json`);
  await fs.removeEmptyDir(root);
}

async function recoverRecordMoves(fs: VaultFs): Promise<void> {
  await assertSafePath(fs, MOVE_ROOT, true);
  for (const entry of await fs.list(MOVE_ROOT)) {
    if (activeMovesOf(fs).has(entry.name)) continue;
    if (!entry.isDir || entry.isSymlink || !operationIdPattern.test(entry.name)) throw new Error('移动恢复目录含未知内容');
    const root = `${MOVE_ROOT}/${entry.name}`, path = `${root}/manifest.json`;
    if (!(await fs.stat(path)).exists) continue;
    await assertSafePath(fs, path);
    const move = JSON.parse(await fs.readText(path)) as RecordMove;
    if (move?.schema !== 1 || move.operationId !== entry.name || !safePath(move.from) || !safePath(move.to)
      || move.from.startsWith('.ste/') || move.to.startsWith('.ste/') || !/^(?:raw:)?[a-f0-9]{64}$/.test(move.before) || !/^(?:raw:)?[a-f0-9]{64}$/.test(move.after)) throw new Error('移动恢复记录损坏');
    let committed = false;
    if ((await fs.stat(`${root}/committed.json`)).exists) {
      const marker = JSON.parse(await fs.readText(`${root}/committed.json`));
      if (marker.digest !== sha256(JSON.stringify(move))) throw new Error('移动提交记录损坏');
      committed = true;
    }
    await finishRecordMove(fs, move, committed);
  }
}

/** Preserve one record identity through a cross-directory save, including process restarts. */
export async function moveRecordFile(fs: VaultFs, from: string, to: string, content: string): Promise<{ recoveryPending: boolean }> {
  const epoch = getVaultEpoch();
  await recoverRecordMoves(fs);
  await assertSafePath(fs, from);
  await assertSafePath(fs, to, true);
  if ((await fs.stat(to)).exists) throw new Error('记录移动目标已存在');
  const operationId = crypto.randomUUID(), root = `${MOVE_ROOT}/${operationId}`;
  const active = activeMovesOf(fs);
  /* shared via mutationCoordinator */
  active.add(operationId);
  const check = () => { if (getVaultEpoch() !== epoch) throw new Error('文件库已切换，记录移动已停止'); };
  try {
  check();
  await fs.mkdir(root);
  await fs.writeText(`${root}/after`, content);
  const move: RecordMove = { schema: 1, operationId, from, to, before: await fileVersion(fs, from), after: await fileVersion(fs, `${root}/after`) };
  await fs.writeText(`${root}/manifest.json`, JSON.stringify(move));
  if (await fs.readText(`${root}/manifest.json`) !== JSON.stringify(move)) throw new Error('移动恢复记录写入失败');
  let committed = false;
  try {
    check(); await fs.rename(from, `${root}/before`);
    check(); await fs.mkdir(parentDir(to));
    check(); await fs.rename(`${root}/after`, to);
    check(); await fs.writeText(`${root}/committed.json`, JSON.stringify({ digest: sha256(JSON.stringify(move)) }));
    committed = true;
  } catch (error) {
    if ((await fs.stat(`${root}/committed.json`)).exists) {
      try { committed = JSON.parse(await fs.readText(`${root}/committed.json`)).digest === sha256(JSON.stringify(move)); } catch { /* Recovery remains blocked. */ }
    }
    if (!committed) {
      try { await finishRecordMove(fs, move, false); }
      catch (restoreError) { throw new Error(`${errorText(error)}；恢复未完成：${errorText(restoreError)}`); }
      throw error;
    }
  }
  // Once the target is committed, cleanup errors must not make callers retry the logical move.
  try { await finishRecordMove(fs, move, true); return { recoveryPending: false }; }
  catch (error) {
    console.warn('[vault] 移动已提交，恢复记录待清理', error instanceof Error ? error.name : 'UnknownError');
    return { recoveryPending: true };
  }
  } finally { active.delete(operationId); }
}
