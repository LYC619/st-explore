/**
 * 立绘分行存取（10.3c，反馈 2.4#4）。
 *
 * 真源：ArchiveCharacter.portraitRows / portraitCurrentId（随 档案.json 或 IDB 记录整对象往返）。
 * - 网页版：图片存条目 dataBase64（IDB 同构，无文件系统）；
 * - 客户端：图片存 `角色/<名>/立绘/<行标题>/<文件名>`，条目只记 fileName；
 *   另派生 `立绘/立绘.json` 结构快照（只写不读，给用户看/手工迁移用）；
 *   用户手放的图（立绘/ 根目录或行文件夹里未记录的）扫描成「散图」只读展示，永不删改。
 * 设为卡面：立绘转 PNG（非 PNG 走 canvas）+ embedCharaInPng 嵌回卡数据 → 替换 pngBase64；
 * 旧卡面若不在立绘库里（portraitCurrentId 悬空）自动归档进固定「卡面」行。
 *
 * 所有变更函数返回 Partial<ArchiveCharacter> patch，由页面统一 patchCharacter 落库。
 */
import type { ArchiveCharacter, PortraitItem, PortraitRow } from '@/types/archive';
import { getActiveVault } from '@/lib/vault/active';
import type { VaultBackend } from '@/lib/vault/vault-backend';
import { safeName, ensureUnique } from '@/lib/vault/naming';
import { abToBase64 } from '@/lib/archive-db';
import { embedCharaInPng } from '@/lib/png-writer';
import { buildPortraitSnapshot } from '@/lib/portrait-snapshot';
import { sniffImageBytes, imageExtension } from '@/lib/image-signature';
import { portraitContentHash, hasPortraitSource } from '@/lib/portrait-import-identity';
import type { PortraitImportSource } from '@/types/archive';
export { buildPortraitSnapshot } from '@/lib/portrait-snapshot';
import type { PreparedCharacterMutation } from '@/lib/character-mutation';
import { joinPath } from '@/lib/vault/fs';
import {
  beginPortraitOperation,
  endPortraitOperation,
  portraitMediaPath,
  portraitRowsEqual,
  recoverPortraitJournal,
  writePortraitJournal,
  type PortraitMutationJournal,
} from '@/lib/portrait-journal';

export const CARD_ROW_TITLE = '卡面';
export const DEFAULT_ROW_TITLE = '未分行';
export const STRAY_ROW_ID = '__stray__';
const PORTRAIT_DIR = '立绘';
const SNAPSHOT_FILE = '立绘.json';

const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
};

/** 文件名 → mime；非图片扩展返回 undefined */
export function mimeOfName(name: string): string | undefined {
  return IMAGE_MIME[name.split('.').pop()?.toLowerCase() ?? ''];
}

// ---------- 纯逻辑（单测覆盖） ----------

/** 行标题 → 客户端文件夹名 */
export function rowDirOf(title: string): string {
  return safeName(title, '未命名行');
}

/** 行标题冲突检查（标题重复或 safeName 后文件夹撞名）；返回冲突行，无冲突 undefined */
export function rowTitleConflict(rows: PortraitRow[], title: string, selfId?: string): PortraitRow | undefined {
  const dir = rowDirOf(title).toLowerCase();
  return rows.find((r) => r.id !== selfId && rowDirOf(r.title).toLowerCase() === dir);
}

/** 生成不冲突的行标题（新建分行用）：base、base·2、…（按客户端文件夹名比较） */
export function ensureRowTitle(rows: PortraitRow[], base: string): string {
  const taken = new Set(rows.map((r) => rowDirOf(r.title).toLowerCase()));
  let cand = base;
  for (let i = 2; taken.has(rowDirOf(cand).toLowerCase()); i++) cand = `${base}·${i}`;
  return cand;
}

/** 旧卡面归档（纯）：塞进「卡面」行（不存在则建），返回新数组，不改入参 */
export function archiveOldCard(
  rows: PortraitRow[],
  old: { name: string; fileName?: string; dataBase64?: string },
): PortraitRow[] {
  const item: PortraitItem = {
    id: crypto.randomUUID(),
    source: 'replaced',
    name: old.name,
    fileName: old.fileName,
    dataBase64: old.dataBase64,
    mime: 'image/png',
    addedAt: Date.now(),
  };
  const idx = rows.findIndex((r) => r.title === CARD_ROW_TITLE);
  if (idx < 0) return [...rows, { id: crypto.randomUUID(), title: CARD_ROW_TITLE, items: [item] }];
  const next = rows.slice();
  next[idx] = { ...next[idx], items: [...next[idx].items, item] };
  return next;
}

/** 当前卡面是否还在立绘库里（在 = 换卡面时旧图无需归档） */
export function currentStillInRows(c: Pick<ArchiveCharacter, 'portraitRows' | 'portraitCurrentId'>): boolean {
  const id = c.portraitCurrentId;
  return !!id && (c.portraitRows ?? []).some((r) => r.items.some((i) => i.id === id));
}

/** 散图设卡前提升为受管条目，使 portraitCurrentId 始终能指向真实 item。 */
export function promotePortraitItem(
  rows: PortraitRow[],
  item: PortraitViewItem,
  dataBase64?: string,
  fileName?: string,
): { rows: PortraitRow[]; itemId: string } {
  if (item.itemId) return { rows, itemId: item.itemId };
  const itemId = crypto.randomUUID();
  const managed: PortraitItem = {
    id: itemId,
    source: 'manual',
    name: item.name,
    mime: item.mime,
    dataBase64,
    fileName,
    addedAt: Date.now(),
  };
  const targetIndex = rows.findIndex((row) => row.id === item.rowId);
  if (targetIndex >= 0) {
    const next = rows.slice();
    next[targetIndex] = { ...next[targetIndex], items: [...next[targetIndex].items, managed] };
    return { rows: next, itemId };
  }
  const defaultIndex = rows.findIndex((row) => row.title === DEFAULT_ROW_TITLE);
  if (defaultIndex >= 0) {
    const next = rows.slice();
    next[defaultIndex] = { ...next[defaultIndex], items: [...next[defaultIndex].items, managed] };
    return { rows: next, itemId };
  }
  return {
    rows: [...rows, { id: crypto.randomUUID(), title: DEFAULT_ROW_TITLE, items: [managed] }],
    itemId,
  };
}

/** 扫描到的文件里筛出未被记录的（散图） */
export function strayOf(recorded: (string | undefined)[], found: string[]): string[] {
  const known = new Set(recorded.filter((f): f is string => !!f));
  return found.filter((f) => !known.has(f));
}

/** 撞名文件名唯一化：stem·2.ext */
export function uniqueFileName(taken: Iterable<string>, name: string): string {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  const takenStems = [...taken]
    .filter((t) => t.toLowerCase().endsWith(ext.toLowerCase()))
    .map((t) => t.slice(0, t.length - ext.length));
  return ensureUnique(safeName(stem, '图片'), takenStems) + ext;
}

// ---------- IO（双后端） ----------

interface VaultCtx {
  vault: VaultBackend;
  /** 角色文件夹相对路径 */
  dir: string;
}

/** 客户端且角色已入库 → vault 上下文；否则 null（网页版走 IDB 分支） */
async function vaultCtx(characterId: string, vault: VaultBackend | null = getActiveVault()): Promise<VaultCtx | null> {
  if (!vault) return null;
  const dir = await vault.pathOf('characters', characterId);
  return dir ? { vault, dir } : null;
}

const rowDirPath = (ctx: VaultCtx, title: string) => `${ctx.dir}/${PORTRAIT_DIR}/${rowDirOf(title)}`;

/** 客户端派生快照落盘（只写不读；网页版无操作） */
async function writeSnapshot(characterId: string, rows: PortraitRow[], currentId?: string, vault: VaultBackend | null = getActiveVault()): Promise<void> {
  const ctx = await vaultCtx(characterId, vault);
  if (!ctx) return;
  await ctx.vault.fs.writeText(
    `${ctx.dir}/${PORTRAIT_DIR}/${SNAPSHOT_FILE}`,
    JSON.stringify(buildPortraitSnapshot(rows, currentId), null, 2),
  );
}

interface PortraitCopyJob {
  sourcePath?: string;
  dataBase64?: string;
  temporaryPath: string;
  finalPath: string;
}

function portraitFiles(rows: PortraitRow[]): Set<string> {
  return new Set(rows.flatMap((row) => row.items.flatMap((item) => item.fileName
    ? [portraitMediaPath(rowDirOf(row.title), item.fileName)]
    : [])));
}

function inlinePortraitMutation(c: ArchiveCharacter, rows: PortraitRow[]): PreparedCharacterMutation {
  const beforeRows = structuredClone(c.portraitRows ?? []);
  return {
    patch: { portraitRows: rows },
    async commitAfterPersist() { return { warnings: [] }; },
    async recoverAfterPersistFailure(readPersisted) {
      try {
        const saved = await readPersisted();
        if (saved?.id === c.id) {
          if (portraitRowsEqual(saved.portraitRows ?? [], beforeRows)) return { action: 'rolled-back', warnings: [] };
          if (portraitRowsEqual(saved.portraitRows ?? [], rows)) return { action: 'finalized', warnings: [] };
        }
        return { action: 'blocked', warnings: ['portrait-recovery-required: 无法确认实际保存的立绘状态'] };
      } catch {
        return { action: 'blocked', warnings: ['portrait-recovery-required: 无法读取实际保存的立绘状态'] };
      }
    },
  };
}

async function preparePortraitCopies(
  c: ArchiveCharacter,
  ctx: VaultCtx,
  rows: PortraitRow[],
  jobs: PortraitCopyJob[],
  operationId: string,
  deletion?: { deleteFiles: boolean },
): Promise<PreparedCharacterMutation> {
  await ctx.vault.assertCharacterWritable(c.id);
  const fs = ctx.vault.fs;
  const beforeRows = structuredClone(c.portraitRows ?? []);
  const beforeFiles = portraitFiles(beforeRows);
  const afterFiles = portraitFiles(rows);
  const beforeKeys = new Set([...beforeFiles].map(path => path.toLowerCase()));
  const afterKeys = new Set([...afterFiles].map(path => path.toLowerCase()));
  const createdFiles = jobs.flatMap((job) => [job.temporaryPath, job.finalPath]);
  for (const path of createdFiles) {
    if (beforeKeys.has(path.toLowerCase()) || (await fs.stat(joinPath(ctx.dir, path))).exists) {
      throw new Error(`立绘目标已存在，拒绝覆盖：${path}`);
    }
  }
  const journal: PortraitMutationJournal = {
    version: 1,
    operationId,
    characterId: c.id,
    status: 'prepared',
    beforeRows,
    afterRows: structuredClone(rows),
    createdFiles,
    cleanupFiles: [...beforeFiles].filter((path) => !afterKeys.has(path.toLowerCase())),
    createdAt: Date.now(),
    ...(deletion ? { deletion } : {}),
  };
  beginPortraitOperation(fs, c.id, operationId);
  try {
    await writePortraitJournal(ctx.dir, fs, journal);
    for (const job of jobs) {
      const base64 = job.dataBase64 ?? await fs.readBinary(joinPath(ctx.dir, job.sourcePath!));
      await fs.writeBinary(joinPath(ctx.dir, job.temporaryPath), base64);
    }
    for (const job of jobs) {
      await fs.rename(joinPath(ctx.dir, job.temporaryPath), joinPath(ctx.dir, job.finalPath));
    }
  } catch (error) {
    try {
      const report = await recoverPortraitJournal(ctx.dir, c.id, fs, journal);
      if (report.action === 'blocked' || report.warnings.length > 0) {
        const recoveryError = new Error(report.warnings.join('；') || '立绘准备失败，需要恢复');
        Object.assign(recoveryError, { code: 'portrait-recovery-required', characterId: c.id, operationId, cause: error });
        throw recoveryError;
      }
    } finally {
      endPortraitOperation(fs, c.id, operationId);
    }
    throw error;
  }

  return {
    patch: { portraitRows: rows },
    async commitAfterPersist() {
      try {
        const report = await recoverPortraitJournal(ctx.dir, c.id, fs, journal);
        return { warnings: report.warnings };
      } finally {
        endPortraitOperation(fs, c.id, operationId);
      }
    },
    async recoverAfterPersistFailure() {
      try {
        const report = await recoverPortraitJournal(ctx.dir, c.id, fs, journal);
        return report;
      } finally {
        endPortraitOperation(fs, c.id, operationId);
      }
    },
  };
}

/** Copy-on-write replacement. Only archive-db may finalize the prepared files. */
export async function replacePortraitItemMutation(
  c: ArchiveCharacter,
  itemId: string,
  file: File,
  vault: VaultBackend | null = getActiveVault(),
): Promise<PreparedCharacterMutation> {
  const mime = file.type || mimeOfName(file.name);
  if (!mime || !Object.values(IMAGE_MIME).includes(mime)) throw new Error('不支持的图片格式');
  const rows = structuredClone(c.portraitRows ?? []);
  const row = rows.find((entry) => entry.items.some((item) => item.id === itemId));
  const item = row?.items.find((entry) => entry.id === itemId);
  if (!row || !item) throw new Error('立绘不存在');
  const base64 = await blobToBase64(file);
  const ctx = await vaultCtx(c.id, vault);
  if (vault && !ctx) throw new Error('角色档案不存在');
  item.name = file.name;
  item.mime = mime;
  item.importSource = undefined; item.contentSha256 = undefined;
  if (!ctx) {
    item.dataBase64 = base64;
    item.fileName = undefined;
    return inlinePortraitMutation(c, rows);
  }
  const operationId = crypto.randomUUID();
  const rowDirectory = rowDirOf(row.title);
  const extension = Object.keys(IMAGE_MIME).find(ext => IMAGE_MIME[ext] === mime)!;
  const finalName = `.ste-portrait-${operationId}-0.${extension}`;
  const temporaryPath = portraitMediaPath(rowDirectory, `.ste-portrait-${operationId}-0.tmp`);
  const finalPath = portraitMediaPath(rowDirectory, finalName);
  item.fileName = finalName;
  item.dataBase64 = undefined;
  return preparePortraitCopies(c, ctx, rows, [{ dataBase64: base64, temporaryPath, finalPath }], operationId);
}

/** Copy-on-write batch move. No source file is removed during preparation. */
export async function movePortraitItemsMutation(
  c: ArchiveCharacter,
  itemIds: string[],
  targetRowId: string,
  vault: VaultBackend | null = getActiveVault(),
): Promise<PreparedCharacterMutation> {
  const rows = structuredClone(c.portraitRows ?? []);
  const target = rows.find((row) => row.id === targetRowId);
  if (!target) throw new Error('目标分行不存在');
  const targets = new Set(itemIds);
  const ctx = await vaultCtx(c.id, vault);
  if (vault && !ctx) throw new Error('角色档案不存在');
  const operationId = crypto.randomUUID();
  const jobs: PortraitCopyJob[] = [];
  for (const row of rows) {
    if (row.id === targetRowId) continue;
    const going = row.items.filter((item) => targets.has(item.id));
    row.items = row.items.filter((item) => !targets.has(item.id));
    for (const item of going) {
      if (ctx && item.fileName) {
        const sourcePath = portraitMediaPath(rowDirOf(row.title), item.fileName);
        const mime = item.mime ?? mimeOfName(item.fileName) ?? 'image/png';
        const extension = Object.keys(IMAGE_MIME).find(ext => IMAGE_MIME[ext] === mime) ?? 'png';
        const nextName = `.ste-portrait-${operationId}-${jobs.length}.${extension}`;
        const temporaryPath = portraitMediaPath(rowDirOf(target.title), `.ste-portrait-${operationId}-${jobs.length}.tmp`);
        const finalPath = portraitMediaPath(rowDirOf(target.title), nextName);
        jobs.push({ sourcePath, temporaryPath, finalPath });
        item.name ??= item.fileName;
        item.fileName = nextName;
        item.dataBase64 = undefined;
      }
      target.items.push(item);
    }
  }
  if (!ctx || jobs.length === 0) return inlinePortraitMutation(c, rows);
  return preparePortraitCopies(c, ctx, rows, jobs, operationId);
}

// ---------- 展示视图 ----------

export interface PortraitViewItem {
  /** 库内条目 id；散图无 */
  itemId?: string;
  name: string;
  source: PortraitItem['source'] | 'stray';
  /**
   * 已就绪的 data: URL，直接给 <img>。
   * 只有网页版内嵌图（dataBase64 已在记录里）开箱就有；客户端文件要
   * `loadPortraitImage()` 按需读，视图构建时**不读字节**。
   */
  url?: string;
  isCurrent: boolean;
  mime: string;
  /** 客户端文件相对路径（设为卡面时读字节）；网页版为空 */
  fsPath?: string;
  /** 网页版图片数据 */
  dataBase64?: string;
  /** 所在受管行；根目录散图用 STRAY_ROW_ID。 */
  rowId?: string;
}

export interface PortraitViewRow {
  rowId: string;
  title: string;
  items: PortraitViewItem[];
  /** 根目录散图虚拟行（不可改名/导入） */
  isStray?: boolean;
}

/**
 * 读出立绘展示视图：库内条目 + 客户端扫描散图。
 *
 * **不读图片字节**——客户端条目只记 `fsPath`，由 UI 滚进可视区再调 `loadPortraitImage()`。
 * 记录条目的文件在不在，改用行文件夹清单判断（散图扫描本来就要读这份清单，不多发 IO）；
 * 文件被用户挪走的条目照旧静默跳过，记录保留，放回即恢复。
 */
export async function loadPortraitViews(c: ArchiveCharacter): Promise<PortraitViewRow[]> {
  const rows = c.portraitRows ?? [];
  const ctx = await vaultCtx(c.id);
  const views: PortraitViewRow[] = [];

  for (const r of rows) {
    const items: PortraitViewItem[] = [];
    const dir = ctx ? rowDirPath(ctx, r.title) : '';
    const found = ctx ? (await ctx.vault.fs.list(dir)).filter((e) => !e.isDir) : [];
    // 记录条目按原文件名核对（不过 mime 筛，免得历史上扩展名怪一点的条目被判成丢失）
    const present = new Set(found.map((e) => e.name));
    for (const it of r.items) {
      const mime = it.mime ?? (it.fileName ? mimeOfName(it.fileName) : undefined) ?? 'image/png';
      if (it.dataBase64) {
        items.push({
          itemId: it.id, name: it.name ?? '图片', source: it.source, mime,
          url: `data:${mime};base64,${it.dataBase64}`, isCurrent: c.portraitCurrentId === it.id,
          dataBase64: it.dataBase64, rowId: r.id,
        });
      } else if (it.fileName && present.has(it.fileName)) {
        items.push({
          itemId: it.id, name: it.name ?? it.fileName, source: it.source, mime,
          isCurrent: c.portraitCurrentId === it.id, fsPath: `${dir}/${it.fileName}`, rowId: r.id,
        });
      }
    }
    // 行文件夹里用户手放的图 → 并入该行（只读散图）
    const strays = strayOf(r.items.map((i) => i.fileName), found.filter((e) => mimeOfName(e.name)).map((e) => e.name));
    for (const name of strays) {
      items.push({ name, source: 'stray', mime: mimeOfName(name)!, isCurrent: false, fsPath: `${dir}/${name}`, rowId: r.id });
    }
    views.push({ rowId: r.id, title: r.title, items });
  }

  // 立绘/ 根目录的图（10.3c 前的旧提示让用户放这里）→ 散图虚拟行
  if (ctx) {
    const rootDir = `${ctx.dir}/${PORTRAIT_DIR}`;
    const items: PortraitViewItem[] = (await ctx.vault.fs.list(rootDir))
      .filter((e) => !e.isDir && mimeOfName(e.name))
      .map((e) => ({
        name: e.name, source: 'stray' as const, mime: mimeOfName(e.name)!,
        isCurrent: false, fsPath: `${rootDir}/${e.name}`, rowId: STRAY_ROW_ID,
      }));
    if (items.length > 0) views.push({ rowId: STRAY_ROW_ID, title: '散图（立绘文件夹根目录）', items, isStray: true });
  }
  return views;
}

/**
 * 按需读一张立绘（缩略图滚进可视区时调）。网页版内嵌图直接返回已有 url；
 * 读失败返回 null——文件可能刚被用户挪走，由调用方显示读不到，不抛给页面。
 */
export async function loadPortraitImage(item: PortraitViewItem): Promise<string | null> {
  if (item.url) return item.url;
  const vault = getActiveVault();
  if (!item.fsPath || !vault) return null;
  try {
    return `data:${item.mime};base64,${await vault.fs.readBinary(item.fsPath)}`;
  } catch {
    return null;
  }
}

// ---------- 变更 ----------

/** 新建分行（调用方先用 rowTitleConflict 校验） */
export async function createPortraitRow(c: ArchiveCharacter, title: string): Promise<Partial<ArchiveCharacter>> {
  const rows = [...(c.portraitRows ?? []), { id: crypto.randomUUID(), title, items: [] }];
  await writeSnapshot(c.id, rows, c.portraitCurrentId);
  return { portraitRows: rows };
}

/** 行改名（客户端连文件夹一起 rename；目标文件夹已被用户占用时抛错，由 UI 提示） */
export async function renamePortraitRow(c: ArchiveCharacter, rowId: string, title: string): Promise<Partial<ArchiveCharacter>> {
  const old = (c.portraitRows ?? []).find((r) => r.id === rowId);
  if (!old || old.title === title) return {};
  const ctx = await vaultCtx(c.id);
  if (ctx) {
    const from = rowDirPath(ctx, old.title);
    const to = rowDirPath(ctx, title);
    if (from !== to && (await ctx.vault.fs.stat(from)).exists) await ctx.vault.fs.rename(from, to);
  }
  const rows = (c.portraitRows ?? []).map((r) => (r.id === rowId ? { ...r, title } : r));
  await writeSnapshot(c.id, rows, c.portraitCurrentId);
  return { portraitRows: rows };
}

/** 重命名受管立绘条目；散图没有 itemId，不能通过此 API修改。 */
export async function renamePortraitItem(
  c: ArchiveCharacter,
  itemId: string,
  name: string,
): Promise<Partial<ArchiveCharacter>> {
  const next = name.trim();
  if (!next) throw new Error('立绘名称不能为空');
  const rows = (c.portraitRows ?? []).map((row) => ({ ...row, items: [...row.items] }));
  const hit = rows.flatMap((row) => row.items.map((item) => ({ row, item }))).find(({ item }) => item.id === itemId);
  if (!hit) throw new Error('立绘不存在');
  const { row, item } = hit;
  if (item.name === next) return {};
  if (item.fileName && item.fileName !== next) {
    const ctx = await vaultCtx(c.id);
    if (ctx) {
      const dir = rowDirPath(ctx, row.title);
      const target = uniqueFileName(new Set((await ctx.vault.fs.list(dir)).map((entry) => entry.name).filter((n) => n !== item.fileName)), next);
      await ctx.vault.fs.rename(`${dir}/${item.fileName}`, `${dir}/${target}`);
      item.fileName = target;
    }
  }
  item.name = next;
  await writeSnapshot(c.id, rows, c.portraitCurrentId);
  return { portraitRows: rows };
}

/** 删除受管立绘条目；当前卡面指针会被清空，但不会删除角色卡 PNG。 */
export async function removePortraitItem(
  c: ArchiveCharacter,
  itemId: string,
  deleteFiles = false,
  vault: VaultBackend | null = getActiveVault(),
): Promise<PreparedCharacterMutation> {
  return removePortraitItems(c, [itemId], deleteFiles, vault);
}

/**
 * 落库前只写恢复日志；确认落库后，图片进入保留区或系统回收站。
 * 散图没有 itemId，不受这个 API 影响——用户手放的文件永不删改。
 */
export async function removePortraitItems(
  c: ArchiveCharacter,
  itemIds: string[],
  deleteFiles: boolean,
  vault: VaultBackend | null = getActiveVault(),
): Promise<PreparedCharacterMutation> {
  const targets = new Set(itemIds);
  if (targets.size === 0) return inlinePortraitMutation(c, structuredClone(c.portraitRows ?? []));
  const rows = structuredClone(c.portraitRows ?? []);
  let removed = 0;
  for (const row of rows) {
    const kept = row.items.filter(item => !targets.has(item.id));
    removed += row.items.length - kept.length;
    row.items = kept;
  }
  if (removed === 0) throw new Error('立绘不存在');
  return preparePortraitDeletion(c, rows, deleteFiles, vault);
}

/** 删除整个分行；只处理受管且无剩余引用的图片，用户文件和非空文件夹保留。 */
export async function removePortraitRow(
  c: ArchiveCharacter,
  rowId: string,
  deleteFiles: boolean,
  vault: VaultBackend | null = getActiveVault(),
): Promise<PreparedCharacterMutation> {
  if (!(c.portraitRows ?? []).some(row => row.id === rowId)) throw new Error('分行不存在');
  const rows = structuredClone((c.portraitRows ?? []).filter(row => row.id !== rowId));
  return preparePortraitDeletion(c, rows, deleteFiles, vault);
}

async function preparePortraitDeletion(
  c: ArchiveCharacter,
  rows: PortraitRow[],
  deleteFiles: boolean,
  vault: VaultBackend | null,
): Promise<PreparedCharacterMutation> {
  const ctx = await vaultCtx(c.id, vault);
  if (vault && !ctx) throw new Error('角色档案不存在');
  const mutation = ctx
    ? await preparePortraitCopies(c, ctx, rows, [], crypto.randomUUID(), { deleteFiles })
    : inlinePortraitMutation(c, rows);
  if (c.portraitCurrentId && !rows.some(row => row.items.some(item => item.id === c.portraitCurrentId))) {
    mutation.patch.portraitCurrentId = undefined;
  }
  return mutation;
}

/** Blob → 纯 base64（FileReader.readAsDataURL：浏览器/ jsdom 都在，且免大文件手动拼 binary string） */
function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).replace(/^data:[^,]*,/, ''));
    r.onerror = () => rej(r.error);
    r.readAsDataURL(blob);
  });
}

/** 导入图片到行（rowId 为空 → 复用/新建「未分行」行）；客户端写行文件夹，网页版存 dataBase64 */
export async function addPortraitFiles(
  c: ArchiveCharacter,
  rowId: string | null,
  files: File[],
  vault: VaultBackend | null = getActiveVault(),
): Promise<{ patch: Partial<ArchiveCharacter>; ok: number; fail: number }> {
  let rows = (c.portraitRows ?? []).map((r) => ({ ...r, items: [...r.items] }));
  let row = rowId ? rows.find((r) => r.id === rowId) : rows.find((r) => r.title === DEFAULT_ROW_TITLE);
  if (!row) {
    if (rowId) return { patch: {}, ok: 0, fail: files.length }; // 行不存在（并发被删），不硬造
    row = { id: crypto.randomUUID(), title: DEFAULT_ROW_TITLE, items: [] };
    rows = [...rows, row];
  }
  const ctx = await vaultCtx(c.id, vault);
  const dir = ctx ? rowDirPath(ctx, row.title) : '';
  const taken = ctx
    ? new Set((await ctx.vault.fs.list(dir)).map((e) => e.name))
    : new Set<string>();
  let ok = 0;
  let fail = 0;
  for (const file of files) {
    const mime = file.type || mimeOfName(file.name);
    if (!mime || !Object.values(IMAGE_MIME).includes(mime)) {
      fail++;
      continue;
    }
    try {
      const b64 = await blobToBase64(file);
      const item: PortraitItem = {
        id: crypto.randomUUID(), source: 'manual', name: file.name, mime, addedAt: Date.now(),
      };
      if (ctx) {
        const fileName = uniqueFileName(taken, file.name);
        await ctx.vault.fs.writeBinary(`${dir}/${fileName}`, b64);
        taken.add(fileName);
        item.fileName = fileName;
      } else {
        item.dataBase64 = b64;
      }
      row.items.push(item);
      ok++;
    } catch {
      fail++;
    }
  }
  await writeSnapshot(c.id, rows, c.portraitCurrentId, vault);
  return { patch: { portraitRows: rows }, ok, fail };
}

/** base64 → ArrayBuffer（embedCharaInPng 入参用） */
function base64ToAb(b64: string): ArrayBuffer {
  const bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
  return bytes.buffer;
}

/**
 * 按字节认图片格式。文件名和 mime 都不可信——用户把 JPG 改名成 .png 很常见，
 * 之前直接把这种图当 PNG 送去嵌卡数据，embedCharaInPng 就抛「不是有效的 PNG 文件」
 * （0826 反馈 3）。只解前 16 字节，不整图解码。
 */
export function sniffImageMime(b64: string): string | undefined {
  let head: string;
  try {
    head = atob(b64.slice(0, 1368));
  } catch {
    return undefined;
  }
  return sniffImageBytes(Uint8Array.from(head, char => char.charCodeAt(0)));
}

/** Called inside the character queue; source and image bytes commit in one recoverable mutation. */
export async function prepareImportedPortraitFile(c: ArchiveCharacter, rowId: string | null, file: File, source: PortraitImportSource,
  force = false, vault: VaultBackend | null = getActiveVault()): Promise<{ skipped: boolean; mutation?: PreparedCharacterMutation }> {
  const rows = structuredClone(c.portraitRows ?? []);
  let row = rowId ? rows.find(row => row.id === rowId) : rows.find(row => row.title === DEFAULT_ROW_TITLE);
  if (rowId && !row) throw new Error('图片保存失败或目标分行已删除');
  if (!force && hasPortraitSource(c, source)) return { skipped: true };
  const ctx = await vaultCtx(c.id, vault); if (vault && !ctx) throw new Error('角色档案不存在');
  const base64 = await blobToBase64(file), hash = portraitContentHash(base64), mime = sniffImageMime(base64);
  if (!mime) throw new Error('图片内容格式无效');
  if (!force) for (const oldRow of rows) for (const item of oldRow.items) {
    let oldHash = item.contentSha256 ?? item.importSource?.sha256;
    if (!oldHash) try {
      const bytes = item.dataBase64 ?? (ctx && item.fileName ? await ctx.vault.fs.readBinary(joinPath(ctx.dir, portraitMediaPath(rowDirOf(oldRow.title), item.fileName))) : undefined);
      if (bytes) { oldHash = portraitContentHash(bytes); item.contentSha256 = oldHash; }
    } catch { /* A missing old file is never evidence that a new image is a duplicate. */ }
    if (oldHash === hash) return { skipped: true, mutation: inlinePortraitMutation(c, rows) };
  }
  if (!row) { row = { id: crypto.randomUUID(), title: DEFAULT_ROW_TITLE, items: [] }; rows.push(row); }
  const operationId = crypto.randomUUID();
  const item: PortraitItem = { id: crypto.randomUUID(), source: 'manual', name: file.name, mime, addedAt: Date.now(), contentSha256: hash,
    importSource: { ...source, sha256: hash } };
  row.items.push(item);
  if (!ctx) { item.dataBase64 = base64; return { skipped: false, mutation: inlinePortraitMutation(c, rows) }; }
  const finalName = `.ste-portrait-${operationId}-0.${imageExtension(mime)}`, directory = rowDirOf(row.title);
  item.fileName = finalName;
  return { skipped: false, mutation: await preparePortraitCopies(c, ctx, rows, [{ dataBase64: base64,
    temporaryPath: portraitMediaPath(directory, `.ste-portrait-${operationId}-0.tmp`), finalPath: portraitMediaPath(directory, finalName) }], operationId) };
}

/** 非 PNG 图 → PNG base64（canvas 光栅化；透明度保留，动图取首帧） */
async function rasterToPngBase64(b64: string, mime: string): Promise<string> {
  const img = new Image();
  img.src = `data:${mime};base64,${b64}`;
  try { await img.decode(); }
  catch { throw new Error(mime === 'image/avif' ? '当前环境无法解码 AVIF，原始立绘已保留；转换为 PNG 后可再设为卡面' : '图片无法解码，可能已损坏或当前环境不支持'); }
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  canvas.getContext('2d')!.drawImage(img, 0, 0);
  const blob = await new Promise<Blob>((res, rej) =>
    canvas.toBlob((b) => (b ? res(b) : rej(new Error('canvas 转 PNG 失败'))), 'image/png'),
  );
  return blobToBase64(blob);
}

/**
 * 设为当前卡面：立绘 PNG 化 + 卡数据嵌回（chara chunk）→ 替换 pngBase64；
 * 旧卡面不在立绘库里时自动归档进「卡面」行（客户端写成文件，网页版存 dataBase64）。
 * 散图（itemId 为空）会先提升为受管条目，再记录 portraitCurrentId。
 */
export async function setPortraitAsCard(c: ArchiveCharacter, item: PortraitViewItem): Promise<Partial<ArchiveCharacter>> {
  const ctx = await vaultCtx(c.id);
  const srcB64 = item.dataBase64 ?? (item.fsPath ? await ctx!.vault.fs.readBinary(item.fsPath) : null);
  if (!srcB64) throw new Error('读不到立绘图片数据');
  // 认字节不认扩展名：只有真 PNG 能直接嵌卡数据，其余（含改名成 .png 的 JPG）走 canvas 转 PNG
  const realMime = sniffImageMime(srcB64);
  const pngB64 = realMime === 'image/png' ? srcB64 : await rasterToPngBase64(srcB64, realMime ?? item.mime);
  const embedded = embedCharaInPng(base64ToAb(pngB64), c.card);
  const newPng = abToBase64(embedded.buffer as ArrayBuffer);

  let rows = c.portraitRows ?? [];
  let currentId = item.itemId;
  if (!currentId) {
    const targetRow = rows.find((row) => row.id === item.rowId)
      ?? rows.find((row) => row.title === DEFAULT_ROW_TITLE);
    let fileName: string | undefined;
    if (ctx) {
      const dir = rowDirPath(ctx, targetRow?.title ?? DEFAULT_ROW_TITLE);
      const taken = new Set((await ctx.vault.fs.list(dir)).map((entry) => entry.name));
      if (item.fsPath === `${dir}/${item.name}`) {
        fileName = item.name;
      } else {
        fileName = uniqueFileName(taken, item.name);
        await ctx.vault.fs.writeBinary(`${dir}/${fileName}`, srcB64);
      }


    }
    const promoted = promotePortraitItem(
      rows,
      { ...item, rowId: targetRow?.id },
      ctx ? undefined : srcB64,
      fileName,
    );
    rows = promoted.rows;
    currentId = promoted.itemId;
  }
  if (c.pngBase64 && !currentStillInRows(c)) {
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const name = `原卡面·${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.png`;
    if (ctx) {
      const dir = rowDirPath(ctx, CARD_ROW_TITLE);
      const taken = new Set((await ctx.vault.fs.list(dir)).map((e) => e.name));
      const fileName = uniqueFileName(taken, name);
      await ctx.vault.fs.writeBinary(`${dir}/${fileName}`, c.pngBase64);
      rows = archiveOldCard(rows, { name: fileName, fileName });
    } else {
      rows = archiveOldCard(rows, { name, dataBase64: c.pngBase64 });
    }
  }
  await writeSnapshot(c.id, rows, currentId);
  return { pngBase64: newPng, portraitRows: rows, portraitCurrentId: currentId };
}
