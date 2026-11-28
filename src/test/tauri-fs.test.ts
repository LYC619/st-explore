import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemFs } from '@/lib/vault/fs';
import { isFsMutationError, parseFsMutationError } from '@/lib/vault/fs-mutation-error';
import { isCharacterRelativeSafePath, resolveAttachmentRelativePath } from '@/lib/vault/character-relative-path';

const tauriMocks = vi.hoisted(() => ({ invoke: vi.fn() }));
const toastSpy = vi.hoisted(() => vi.fn());

vi.mock('@tauri-apps/api/core', async original => ({
  ...(await original<typeof import('@tauri-apps/api/core')>()),
  invoke: tauriMocks.invoke,
  Channel: class { onmessage?: (msg: unknown) => void; },
}));
vi.mock('@/hooks/use-toast', () => ({ toast: toastSpy }));

import {
  cleanupSTBackupImport, createTauriFs, pickDirectory, pickSTBackupImport, repairAppConfig, setAppConfig,
} from '@/lib/vault/tauri-fs';
import { exportTextFile } from '@/lib/text-file-export';
import { savePackBytes } from '@/lib/reading-pack/save';

beforeEach(() => {
  tauriMocks.invoke.mockReset();
  toastSpy.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe.each(['removeFile', 'trashFile'] as const)('Tauri %s boundary', method => {
  const path = 'characters/A/attachments/file.txt';

  it.each([
    { wire: { code: 'not-file', path: 'native/file', message: 'ordinary file required' }, code: 'not-file' },
    { wire: '{"code":"permission-denied","path":"native/file","message":"denied"}', code: 'permission-denied' },
    { wire: '{invalid JSON', code: 'io' },
    { wire: { code: 'made-up', path, message: 'invalid code' }, code: 'io' },
    { wire: '{"code":"unsafe-path","message":"missing path"}', code: 'io' },
    { wire: 'legacy native error', code: 'io' },
  ])('normalizes invoke rejection to $code: $wire', async ({ wire, code }) => {
    tauriMocks.invoke.mockRejectedValue(wire);
    await expect(createTauriFs('D:/synthetic')[method]!(path)).rejects.toMatchObject({
      code, path: code === 'io' ? path : 'native/file', message: expect.any(String),
    });
    expect(tauriMocks.invoke).toHaveBeenCalledWith(
      method === 'removeFile' ? 'vault_remove_file' : 'vault_trash_file',
      { root: 'D:/synthetic', path },
    );
  });

  it.each(['', '../file', 'a/./file', '/file', 'C:/file', 'a\\file', 'a\u0000file'])(
    'rejects unsafe input locally without invoking native code: %j', async invalid => {
      await expect(createTauriFs('D:/synthetic')[method]!(invalid)).rejects.toMatchObject({ code: 'unsafe-path', path: invalid });
      expect(tauriMocks.invoke).not.toHaveBeenCalled();
    },
  );

  it('resolves after a successful native operation', async () => {
    tauriMocks.invoke.mockResolvedValue(undefined);
    await expect(createTauriFs('D:/synthetic')[method]!(path)).resolves.toBeUndefined();
    expect(tauriMocks.invoke).toHaveBeenCalledOnce();
  });
});

describe('filesystem mutation errors and character-scoped attachment paths', () => {
  it('parses structured, JSON-string, and legacy errors and rejects directory removal in memory', async () => {
    expect(parseFsMutationError({ code: 'not-file', path: '角色/A', message: '目录' })).toMatchObject({ code: 'not-file' });
    expect(parseFsMutationError('{"code":"unsafe-path","path":"x","message":"越界"}')).toMatchObject({ code: 'unsafe-path' });
    expect(parseFsMutationError('旧版错误', 'x')).toMatchObject({ code: 'io', path: 'x' });
    expect(isFsMutationError({ code: 'unknown', path: 'x', message: 'x' })).toBe(false);

    const fs = createMemFs();
    await fs.mkdir('角色/A');
    await expect(fs.removeFile('角色/A')).rejects.toMatchObject({ code: 'not-file' });
    await expect(fs.trashFile?.('角色/A')).rejects.toMatchObject({ code: 'not-file' });
  });

  it('resolves character-relative attachment paths and blocks nested/traversal/reserved shapes', () => {
    expect(resolveAttachmentRelativePath({ id: 'a', title: '攻略', path: '附件/攻略.html', pathBase: 'character', size: 1, addedAt: 1 })).toBe('附件/攻略.html');
    expect(resolveAttachmentRelativePath({ id: 'a', title: '攻略', path: '角色/旧名/附件/攻略.html', size: 1, addedAt: 1 })).toBe('附件/攻略.html');
    const base = (path: string) => ({ id: 'a', title: 'x', path, size: 1, addedAt: 1 });
    expect(resolveAttachmentRelativePath(base('角色/A/附件/子/攻略.html'))).toBeUndefined();
    expect(resolveAttachmentRelativePath(base('../附件/攻略.html'))).toBeUndefined();
    expect(resolveAttachmentRelativePath(base('C:/secret.txt'))).toBeUndefined();
    expect(resolveAttachmentRelativePath(base('角色/A/附件/CON.txt'))).toBeUndefined();
    expect(isCharacterRelativeSafePath('立绘/日常/a.png', 'portrait')).toBe(true);
    expect(isCharacterRelativeSafePath('立绘/日常/../a.png', 'portrait')).toBe(false);
  });
});

describe('Tauri stat, picker, single-export, config lock, and ST backup temp cleanup', () => {
  it('maps Rust stat and list fields including size and modifiedAt', async () => {
    tauriMocks.invoke.mockResolvedValueOnce({ exists: true, is_dir: true });
    expect(await createTauriFs('D:/vault').stat('')).toEqual({ exists: true, isDir: true });

    tauriMocks.invoke.mockResolvedValueOnce({ exists: true, is_dir: false, size: 123, modified_at: 123456 });
    expect(await createTauriFs('D:/vault').stat('临时/故事/故事.json')).toEqual({ exists: true, isDir: false, size: 123, modifiedAt: 123456 });

    tauriMocks.invoke.mockResolvedValueOnce([{ name: '世界书.json', is_dir: false, is_symlink: false, size: 12, modified_at: 1_725_000_000_123 }]);
    expect(await createTauriFs('D:/ST').list('worlds')).toEqual([{ name: '世界书.json', isDir: false, isSymlink: false, size: 12, modifiedAt: 1_725_000_000_123 }]);
  });

  it('handles directory picker grants and single-file Markdown/reading-pack native exports', async () => {
    tauriMocks.invoke.mockResolvedValueOnce('D:/vaults/demo').mockResolvedValueOnce('D:/ST');
    await expect(pickDirectory('选择 STE 库')).resolves.toBe('D:/vaults/demo');
    expect(tauriMocks.invoke).toHaveBeenCalledWith('vault_pick_authorized_directory', { title: '选择 STE 库', persistent: false, purpose: 'export' });
    await pickDirectory('ST', { persistAuthorization: true, purpose: 'source' });
    expect(tauriMocks.invoke).toHaveBeenCalledWith('vault_pick_authorized_directory', { title: 'ST', persistent: true, purpose: 'source' });

    tauriMocks.invoke.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const input = { suggestedName: 'Synthetic', content: '# Synthetic' };
    expect(await exportTextFile(input, { tauri: true })).toBe('saved');
    expect(await exportTextFile(input, { tauri: true })).toBe('cancelled');
    expect(tauriMocks.invoke).toHaveBeenCalledWith('save_text_export', { fileName: 'Synthetic.md', extension: 'md', content: '# Synthetic' });

    Object.defineProperty(window, '__TAURI_INTERNALS__', { value: {}, configurable: true });
    try {
      tauriMocks.invoke.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      expect(await savePackBytes(new Uint8Array([1, 2, 3]), 'Synthetic.ste-reading')).toBe('saved');
      expect(await savePackBytes(new Uint8Array([1, 2, 3]), 'Synthetic.zip', { label: 'ZIP', extension: 'zip' })).toBe('cancelled');
      expect(tauriMocks.invoke).toHaveBeenCalledWith('save_binary_export', { fileName: 'Synthetic.ste-reading', extension: 'ste-reading', base64: 'AQID' });
    } finally { Reflect.deleteProperty(window, '__TAURI_INTERNALS__'); }
  });

  it('surfaces destructive toast on STE_CONFIG_LOCK_TIMEOUT for config_set and config_repair', async () => {
    tauriMocks.invoke.mockRejectedValueOnce('STE_CONFIG_LOCK_TIMEOUT:另一个窗口持有写锁');
    await expect(setAppConfig('vaultRoot', 'D:/synthetic')).rejects.toBe('STE_CONFIG_LOCK_TIMEOUT:另一个窗口持有写锁');
    expect(toastSpy).toHaveBeenCalledWith(expect.objectContaining({ title: '配置暂未保存', variant: 'destructive' }));

    toastSpy.mockClear();
    tauriMocks.invoke.mockRejectedValueOnce('STE_CONFIG_LOCK_TIMEOUT:timeout');
    await expect(repairAppConfig()).rejects.toBe('STE_CONFIG_LOCK_TIMEOUT:timeout');
    expect(toastSpy).toHaveBeenCalledOnce();
  });

  it('deduplicates in-flight ST backup cleanup and retries failed stale temp cleanup before next import', async () => {
    let releaseCleanup!: () => void;
    const wait = new Promise<void>(resolve => { releaseCleanup = resolve; });
    const tempRoot = `C:/Temp/ste-st-import-999-${Date.now()}`;

    tauriMocks.invoke.mockImplementationOnce(() => wait);
    const c1 = cleanupSTBackupImport(tempRoot);
    const c2 = cleanupSTBackupImport(tempRoot);
    expect(c1).toBe(c2);
    expect(tauriMocks.invoke).toHaveBeenCalledTimes(1);
    releaseCleanup();
    await c1;

    const failedRoot = `C:/Temp/ste-st-import-1000-${Date.now()}`;
    tauriMocks.invoke
      .mockRejectedValueOnce(new Error('temporarily locked'))
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ root: 'C:/Temp/ste-st-import-1001-1', display_name: 'backup.zip', skipped_secrets: 1 });

    await expect(cleanupSTBackupImport(failedRoot)).rejects.toThrow('temporarily locked');
    expect(await pickSTBackupImport()).toEqual({ root: 'C:/Temp/ste-st-import-1001-1', displayName: 'backup.zip', skippedSecrets: 1 });
    expect(tauriMocks.invoke).toHaveBeenNthCalledWith(3, 'cleanup_st_backup_import', { root: failedRoot });
    expect(tauriMocks.invoke).toHaveBeenNthCalledWith(4, 'prepare_st_backup_import', expect.any(Object));
  });
});
