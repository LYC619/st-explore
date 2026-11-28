import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { downloadCharacterFile, downloadCharacterJson } from '@/lib/character-file';
import { downloadCharactersInBatch, WEB_BATCH_DOWNLOAD_LIMIT } from '@/lib/character-web-download';
import { saveBinaryExport, saveTextExport } from '@/lib/vault/tauri-fs';
import type { ArchiveCharacter } from '@/types/archive';
import type { STCharacterCard } from '@/lib/png-parser';

vi.mock('@/lib/vault/tauri-fs', () => ({ saveTextExport: vi.fn(), saveBinaryExport: vi.fn() }));
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false } }));
vi.mock('@/lib/character-export-snapshot', () => ({ buildCharacterExportSnapshot: async () => character }));

const character = {
  id: 'c',
  tags: [],
  status: '未开始',
  createdAt: 1,
  updatedAt: 1,
  name: '角色/测试',
  card: { name: '原始卡名', extensions: { variables: { score: 8 } } },
  pngBase64: btoa('PNG bytes'),
} as ArchiveCharacter;

describe('character file saving', () => {
  beforeEach(() => {
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('waits for the native PNG selection and write, with a safe file name', async () => {
    vi.mocked(saveBinaryExport).mockResolvedValue(true);
    await expect(downloadCharacterFile(character)).resolves.toBe('saved');
    expect(saveBinaryExport).toHaveBeenCalledWith({ fileName: '角色_测试.png', extension: 'png', base64: character.pngBase64 });
  });

  it('reports cancellation and propagates a native write failure for retry', async () => {
    vi.mocked(saveBinaryExport)
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('磁盘空间不足'))
      .mockResolvedValueOnce(true);
    await expect(downloadCharacterFile(character)).resolves.toBe('cancelled');
    await expect(downloadCharacterFile(character)).rejects.toThrow('磁盘空间不足');
    await expect(downloadCharacterFile(character)).resolves.toBe('saved');
  });

  it('saves valid JSON for either original card format, preserving unknown data', async () => {
    vi.mocked(saveTextExport).mockResolvedValue(true);
    await expect(downloadCharacterJson(character)).resolves.toBe('saved');
    expect(JSON.parse(vi.mocked(saveTextExport).mock.calls[0][0].content)).toEqual(character.card);
    await expect(downloadCharacterFile({ ...character, pngBase64: undefined })).resolves.toBe('saved');
  });

  it('keeps a browser PNG URL alive until the download has had a chance to consume it', async () => {
    vi.unstubAllGlobals();
    vi.useFakeTimers();
    const create = vi.fn(() => 'blob:png');
    const revoke = vi.fn();
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    await expect(downloadCharacterFile(character)).resolves.toBe('downloaded');
    expect(click).toHaveBeenCalledOnce();
    expect(revoke).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    expect(revoke).toHaveBeenCalledWith('blob:png');
    expect(document.querySelector('a[download]')).toBeNull();
  });
});

describe('网页版批量下载', () => {
  const card = { spec: 'chara_card_v2', data: { name: '测试' } } as unknown as STCharacterCard;
  function makeChar(id: string, name: string, extra: Partial<ArchiveCharacter> = {}): ArchiveCharacter {
    return { id, name, card, tags: [], status: '未开始', createdAt: 1, updatedAt: 1, ...extra };
  }

  it('按顺序逐张发起，返回真正下成的清单', async () => {
    const seen: string[] = [];
    const targets = ['甲', '乙', '丙'].map((n, i) => makeChar(`c${i}`, n));
    const result = await downloadCharactersInBatch(targets, {
      gapMs: 0,
      download: (c) => { seen.push(c.name); },
    });

    expect(seen).toEqual(['甲', '乙', '丙']);
    expect(result.downloaded).toEqual(['甲', '乙', '丙']);
    expect(result.failed).toEqual([]);
  });

  it('单张失败不中断后面的，失败据实记下来', async () => {
    const targets = ['甲', '乙', '丙'].map((n, i) => makeChar(`c${i}`, n));
    const result = await downloadCharactersInBatch(targets, {
      gapMs: 0,
      download: (c) => { if (c.name === '乙') throw new Error('图片损坏'); },
    });

    expect(result.downloaded).toEqual(['甲', '丙']);
    expect(result.failed).toEqual([{ name: '乙', error: '图片损坏' }]);
  });

  it('用展示名而不是原始卡名报告结果', async () => {
    const targets = [makeChar('c1', '原名', { displayMeta: { name: '改过的名字' } })];
    const result = await downloadCharactersInBatch(targets, { gapMs: 0, download: () => {} });
    expect(result.downloaded).toEqual(['改过的名字']);
  });

  it('间隔只加在两张之间，最后一张后面不再等', async () => {
    vi.useFakeTimers();
    try {
      const targets = ['甲', '乙'].map((n, i) => makeChar(`c${i}`, n));
      const done = vi.fn();
      const pending = downloadCharactersInBatch(targets, { gapMs: 150, download: () => {} }).then(done);

      await vi.advanceTimersByTimeAsync(0);
      expect(done).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(150);
      await pending;
      expect(done).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('上限是个正数且小到浏览器不会拦截', () => {
    expect(WEB_BATCH_DOWNLOAD_LIMIT).toBeGreaterThan(0);
    expect(WEB_BATCH_DOWNLOAD_LIMIT).toBeLessThanOrEqual(50);
  });
});
