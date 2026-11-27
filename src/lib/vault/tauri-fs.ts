/**
 * VaultFs 的 Tauri 实现 + 客户端环境探测 + 库根/应用配置读写。
 * 仅此文件 import @tauri-apps/*；网页版打包也会带上这些模块但永不调用（isTauri 短路）。
 */
import { tr } from '@/lib/i18n';
import { invoke } from '@tauri-apps/api/core';
import { Channel } from '@tauri-apps/api/core';
import type { VaultEntry, VaultFs, VaultStat, VaultTextBatchItem } from './fs';
import type { STImportControls } from './st-import-progress';
import { createFsMutationError, throwFsMutationError } from './fs-mutation-error';

/**
 * 是否运行在 Tauri 客户端里（网页版、Android 客户端均为 false）。
 *
 * 实现搬到了 @/lib/runtime（那里还有 isCapacitor / detectRuntime）。这里保留转发：
 * 二十多个文件从本模块导入它，为了换个导入路径去动那些文件不值得。
 */
export { isTauri } from '@/lib/runtime';
import { isTauri } from '@/lib/runtime';

interface RawEntry {
  name: string;
  is_dir: boolean;
  is_symlink: boolean;
  size: number;
  modified_at: number | null;
}

interface RawStat {
  exists: boolean;
  is_dir: boolean;
  size?: number;
  modified_at?: number | null;
}

function safeRelativePath(path: string): string {
  if (path.includes('\\') || path.includes(':') || path.startsWith('/')
    || Array.from(path).some(char => char.charCodeAt(0) < 32)) {
    throwFsMutationError(createFsMutationError('unsafe-path', path, `不安全的相对路径: ${path}`));
  }
  const parts = path.split('/').filter(Boolean);
  if (parts.some((part) => part === '.' || part === '..')) {
    throwFsMutationError(createFsMutationError('unsafe-path', path, `不安全的相对路径: ${path}`));
  }
  return parts.join('/');
}

interface RawBatchText {
  ok?: string;
  error?: string;
}

const META_BATCH_CHUNK = 128;
const TEXT_BATCH_CHUNK = 64;
const STORY_SKELETON_BATCH_CHUNK = 16;

function mapRawEntry(e: RawEntry): VaultEntry {
  return {
    name: e.name,
    isDir: e.is_dir,
    isSymlink: e.is_symlink,
    size: e.size,
    ...(e.modified_at == null ? {} : { modifiedAt: e.modified_at }),
  };
}

function mapRawStat(value: RawStat): VaultStat {
  return {
    exists: value.exists,
    isDir: value.is_dir,
    ...(value.size === undefined ? {} : { size: value.size }),
    ...(value.modified_at == null ? {} : { modifiedAt: value.modified_at }),
  };
}

function isUnimplementedBatchError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('Unimplemented synthetic platform command:') || msg.includes('Command vault_');
}

/** 以 root 为库根的真实磁盘实现；root 为绝对路径（来自目录选择器） */
export function createTauriFs(root: string): VaultFs {
  const args = (path: string) => ({ root, path: safeRelativePath(path) });
  const mutate = async (command: string, path: string, extra: Record<string, unknown> = {}): Promise<void> => {
    try {
      if (!path) throwFsMutationError(createFsMutationError('unsafe-path', path, '普通文件路径不能为空'));
      await invoke(command, { ...args(path), ...extra });
    } catch (error) {
      throwFsMutationError(error, path);
    }
  };
  const listSingle = async (dir: string): Promise<VaultEntry[]> => {
    const entries = await invoke<RawEntry[]>('vault_list_dir', args(dir));
    return entries.map(mapRawEntry);
  };
  const statSingle = async (path: string): Promise<VaultStat> => {
    const value = await invoke<RawStat>('vault_stat', args(path));
    return mapRawStat(value);
  };
  const readTextSingle = (path: string) => invoke<string>('vault_read_text', args(path));
  return {
    mutationIdentity: `native:${root.replace(/^\\\\\?\\/, '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()}`,
    list: listSingle,
    async listMany(dirs): Promise<VaultEntry[][]> {
      if (dirs.length === 0) return [];
      const safeDirs = dirs.map(safeRelativePath);
      const out: VaultEntry[][] = [];
      try {
        for (let i = 0; i < safeDirs.length; i += META_BATCH_CHUNK) {
          const chunk = safeDirs.slice(i, i + META_BATCH_CHUNK);
          const batch = await invoke<RawEntry[][]>('vault_list_dirs_batch', { root, paths: chunk });
          for (const list of batch) out.push(list.map(mapRawEntry));
        }
        return out;
      } catch (err) {
        if (isUnimplementedBatchError(err)) return Promise.all(safeDirs.map(listSingle));
        throw err;
      }
    },
    readText: readTextSingle,
    async readTextMany(paths): Promise<VaultTextBatchItem[]> {
      if (paths.length === 0) return [];
      const safePaths = paths.map(safeRelativePath);
      const out: VaultTextBatchItem[] = [];
      try {
        for (let i = 0; i < safePaths.length; i += TEXT_BATCH_CHUNK) {
          const chunk = safePaths.slice(i, i + TEXT_BATCH_CHUNK);
          const batch = await invoke<RawBatchText[]>('vault_read_texts_batch', { root, paths: chunk });
          for (let j = 0; j < batch.length; j++) {
            const item = batch[j];
            if (typeof item.ok === 'string') {
              out.push({ ok: item.ok });
            } else if (item.error === 'STE_BATCH_OVERSIZE') {
              try {
                out.push({ ok: await readTextSingle(chunk[j]) });
              } catch (err) {
                out.push({ error: err instanceof Error ? err.message : String(err) });
              }
            } else {
              out.push({ error: item.error ?? '读取文件失败' });
            }
          }
        }
        return out;
      } catch (err) {
        if (isUnimplementedBatchError(err)) {
          return Promise.all(safePaths.map(async (p) => {
            try { return { ok: await readTextSingle(p) }; }
            catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
          }));
        }
        throw err;
      }
    },
    async readStoryLightMany(paths): Promise<VaultTextBatchItem[]> {
      if (paths.length === 0) return [];
      const safePaths = paths.map(safeRelativePath);
      const out: VaultTextBatchItem[] = [];
      try {
        for (let i = 0; i < safePaths.length; i += STORY_SKELETON_BATCH_CHUNK) {
          const chunk = safePaths.slice(i, i + STORY_SKELETON_BATCH_CHUNK);
          const batch = await invoke<RawBatchText[]>('vault_read_story_skeletons_batch', { root, paths: chunk });
          for (const item of batch) {
            if (typeof item.ok === 'string') out.push({ ok: item.ok });
            else out.push({ error: item.error ?? '读取故事摘要失败' });
          }
        }
        return out;
      } catch (err) {
        if (isUnimplementedBatchError(err)) {
          return Promise.all(safePaths.map(async (p) => {
            try { return { ok: await readTextSingle(p) }; }
            catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
          }));
        }
        throw err;
      }
    },
    writeText: (path, content) => invoke('vault_write_text', { ...args(path), content }),
    readBinary: (path) => invoke('vault_read_binary', args(path)),
    fingerprint: (path) => invoke('vault_fingerprint', args(path)),
    writeBinary: (path, base64) => invoke('vault_write_binary', { ...args(path), base64 }),
    removeFile: (path) => mutate('vault_remove_file', path),
    trashFile: (path) => mutate('vault_trash_file', path),
    openPath: (path, reveal = false) => invoke('vault_open_path', { ...args(path), reveal }),
    removeEmptyDir: (path) => invoke('vault_remove_empty_dir', args(path)),
    rename: (from, to) => invoke('vault_rename', { root, from: safeRelativePath(from), to: safeRelativePath(to) }),
    mkdir: (path) => invoke('vault_mkdir', args(path)),
    stat: statSingle,
    async statMany(paths): Promise<VaultStat[]> {
      if (paths.length === 0) return [];
      const safePaths = paths.map(safeRelativePath);
      const out: VaultStat[] = [];
      try {
        for (let i = 0; i < safePaths.length; i += META_BATCH_CHUNK) {
          const chunk = safePaths.slice(i, i + META_BATCH_CHUNK);
          const batch = await invoke<RawStat[]>('vault_stats_batch', { root, paths: chunk });
          for (const item of batch) out.push(mapRawStat(item));
        }
        return out;
      } catch (err) {
        if (isUnimplementedBatchError(err)) return Promise.all(safePaths.map(statSingle));
        throw err;
      }
    },
  };
}

/** 按绝对路径读文本（库外文件，如 ST 目录里的聊天；7.4 检查更新用） */
export function readAbsText(path: string): Promise<string> {
  return invoke('vault_read_abs_text', { path });
}

export interface PickedChatFile {
  name: string;
  base64: string;
}

/**
 * 客户端原生「选一个聊天文件」；网页版和 Android 客户端返回 null，
 * 由调用方回退到隐藏 <input type=file>。
 */
export async function pickChatFile(): Promise<PickedChatFile | null> {
  if (!isTauri()) return null;
  return (await invoke<{ name: string; base64: string } | null>('pick_chat_file')) ?? null;
}

/** 客户端原生文件选择器；网页版和 Android 客户端返回 null，由调用方回退隐藏 input。 */
export async function pickFile(filters: { name: string; extensions: string[] }[]): Promise<string | null> {
  if (!isTauri()) return null;
  const { open } = await import('@tauri-apps/plugin-dialog');
  const selected = await open({ multiple: false, directory: false, filters });
  return typeof selected === 'string' ? selected : null;
}

/** 按绝对路径写文本（7.5 写回 ST 用；Rust 侧临时文件+rename 原子写） */
export function writeAbsText(path: string, content: string): Promise<void> {
  return invoke('vault_write_abs_text', { path, content });
}

/** Select and write one export in Rust; an ordinary Save dialog does not authorize a vault root. */
export function saveTextExport(output: { fileName: string; extension: string; content: string }): Promise<boolean> {
  return invoke('save_text_export', output);
}

export function saveBinaryExport(output: { fileName: string; extension: string; base64: string }): Promise<boolean> {
  return invoke('save_binary_export', output);
}

/** 按绝对路径写二进制（阅读包导出用）。载荷走 base64——zip 塞不进 String。 */
export function writeAbsBytes(path: string, bytes: Uint8Array): Promise<void> {
  let bin = '';
  const CHUNK = 8192;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return invoke('vault_write_abs_binary', { path, base64: btoa(bin) });
}

// ---- 应用配置（系统配置目录 config.json，不进库；API Key 后续同通道）----

export async function getAppConfig<T>(key: string): Promise<T | null> {
  return (await invoke<T | null>('config_get', { key })) ?? null;
}

export async function setAppConfig(key: string, value: unknown): Promise<void> {
  await mutateAppConfig('config_set', { key, value });
}

export async function setAppConfigBatch(entries: Record<string, unknown>): Promise<void> {
  await mutateAppConfig('config_set_batch', { entries });
}

export async function cleanupOrphanSubwindows(): Promise<void> {
  if (!isTauri()) return;
  await invoke('cleanup_orphan_subwindows');
}

/** The mirror retains failed edits; surface lock contention even when its caller catches the rejection. */
async function mutateAppConfig<T>(
  command: 'config_set' | 'config_set_batch' | 'config_repair',
  args?: Record<string, unknown>,
): Promise<T> {
  try { return await invoke<T>(command, args); }
  catch (error) {
    if (String(error).includes('STE_CONFIG_LOCK_TIMEOUT:')) {
      const { toast } = await import('@/hooks/use-toast');
      toast({ title: tr("配置暂未保存"), description: tr("另一个 STE 窗口正在写配置，请稍后再试"), variant: 'destructive' });
    }
    throw error;
  }
}

const INVALID_APP_CONFIG_PREFIX = 'STE_CONFIG_INVALID:';

export function isInvalidAppConfigError(error: unknown): boolean {
  return String(error).includes(INVALID_APP_CONFIG_PREFIX);
}

/** 仅在配置无法解析时调用：Rust 侧先生成同目录备份，再把 config.json 重置为空对象。 */
export async function repairAppConfig(): Promise<string | null> {
  return (await mutateAppConfig<string | null>('config_repair')) ?? null;
}

const VAULT_ROOT_KEY = 'vaultRoot';

export function getVaultRoot(): Promise<string | null> {
  return getAppConfig<string>(VAULT_ROOT_KEY);
}

export async function setVaultRoot(path: string): Promise<void> {
  await setAppConfig(VAULT_ROOT_KEY, path);
}

export interface PreparedSTBackup {
  root: string;
  displayName: string;
  /** 解压时跳过的 secrets.json 数量；>0 时界面上要如实说明「这个没读」。 */
  skippedSecrets: number;
}

/** Rust 侧 ExtractProgress 的镜像；stage 与 STImportPhase 的前两档同名。 */
interface RawExtractProgress {
  stage: 'validate' | 'extract';
  done: number;
  total: number;
  label: string;
}

let backupPreparation: Promise<unknown> = Promise.resolve();
const pendingBackupCleanup = new Set<string>();
const backupCleanupInFlight = new Map<string, Promise<void>>();

export function pickSTBackupImport(
  controls: STImportControls = {},
): Promise<PreparedSTBackup | null> {
  const run = backupPreparation.then(async () => {
    if (controls.signal?.aborted) return null;
    for (const root of pendingBackupCleanup) await cleanupSTBackupImport(root);
    if (controls.signal?.aborted) return null;
    return prepareSTBackupImport(controls);
  });
  // The native cancellation flag belongs to one preparation at a time, including after unmount.
  backupPreparation = run.catch(() => {});
  return run;
}

async function prepareSTBackupImport(controls: STImportControls): Promise<PreparedSTBackup | null> {
  const { onProgress, signal } = controls;
  const onProgressChannel = new Channel<RawExtractProgress>();
  if (onProgress) {
    onProgressChannel.onmessage = (message) => {
      onProgress({
        phase: message.stage,
        done: message.done,
        total: message.total,
        label: message.label,
      });
    };
  }
  let cancellation: Promise<unknown> | undefined;
  const abort = () => {
    cancellation ??= invoke('cancel_st_backup_import').catch(() => {});
  };
  signal?.addEventListener('abort', abort);
  try {
    const value = await invoke<{ root: string; display_name: string; skipped_secrets: number } | null>(
      'prepare_st_backup_import',
      { onProgress: onProgressChannel },
    );
    return value
      ? { root: value.root, displayName: value.display_name, skippedSecrets: value.skipped_secrets ?? 0 }
      : null;
  } finally {
    signal?.removeEventListener('abort', abort);
    await cancellation;
  }
}

/** 清理 pickSTBackupImport 创建的一次性临时根目录。 */
export function cleanupSTBackupImport(root: string): Promise<void> {
  const pending = backupCleanupInFlight.get(root);
  if (pending) return pending;
  pendingBackupCleanup.add(root);
  const cleanup = invoke<void>('cleanup_st_backup_import', { root })
    .then(() => { pendingBackupCleanup.delete(root); })
    .finally(() => { backupCleanupInFlight.delete(root); });
  backupCleanupInFlight.set(root, cleanup);
  return cleanup;
}

/** 弹系统目录选择器；用户取消返回 null */
export async function pickDirectory(
  title: string,
  options: { persistAuthorization?: boolean; purpose?: 'vault' | 'source' | 'export' } = {},
): Promise<string | null> {
  return (await invoke<string | null>('vault_pick_authorized_directory', {
    title,
    persistent: options.persistAuthorization ?? false,
    purpose: options.purpose ?? (options.persistAuthorization ? 'vault' : 'export'),
  })) ?? null;
}
