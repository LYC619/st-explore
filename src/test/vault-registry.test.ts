import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { VaultProfile, VaultRegistry } from '@/lib/vault/vault-registry';

const mocks = vi.hoisted(() => ({
  createTauriFs: vi.fn(),
  createVault: vi.fn((fs: unknown) => ({ fs })),
  getAppConfig: vi.fn(),
  getVaultRoot: vi.fn(),
  hydrateApiProfilesFromSystem: vi.fn(),
  isTauri: vi.fn(() => true),
  pickDirectory: vi.fn(),
  setActiveVault: vi.fn(),
  setAppConfig: vi.fn(),
  setVaultRoot: vi.fn(),
  stat: vi.fn(),
}));

vi.mock('@/lib/vault/sensitive-config', () => ({ hydrateApiProfilesFromSystem: mocks.hydrateApiProfilesFromSystem }));
vi.mock('@/lib/vault/tauri-fs', () => ({
  createTauriFs: mocks.createTauriFs,
  getAppConfig: mocks.getAppConfig,
  getVaultRoot: mocks.getVaultRoot,
  isTauri: mocks.isTauri,
  pickDirectory: mocks.pickDirectory,
  setAppConfig: mocks.setAppConfig,
  setVaultRoot: mocks.setVaultRoot,
}));
vi.mock('@/lib/vault/vault-backend', () => ({ createVault: mocks.createVault }));
vi.mock('@/lib/vault/active', () => ({ setActiveVault: mocks.setActiveVault }));

import { loadVaultRegistry } from '@/lib/vault/vault-registry-store';
import * as runtime from '@/lib/vault/vault-registry-runtime';

const oldVault: VaultProfile = { id: 'old', name: '私人库', path: 'D:/vaults/private', createdAt: 1, lastUsedAt: 1 };
const demoVault: VaultProfile = { id: 'demo', name: '演示库', path: 'D:/vaults/demo', createdAt: 2, lastUsedAt: 2 };

function makeRegistry(vaults = [oldVault, demoVault], activeId: string | null = oldVault.id): VaultRegistry {
  return { version: 1, activeId, vaults };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.setVaultRoot.mockResolvedValue(undefined);
  mocks.setAppConfig.mockResolvedValue(undefined);
  mocks.getVaultRoot.mockResolvedValue(null);
  mocks.getAppConfig.mockResolvedValue(makeRegistry());
  mocks.stat.mockResolvedValue({ exists: true, isDir: true });
  mocks.createTauriFs.mockImplementation((path: string) => ({ path, stat: mocks.stat, readText: async () => '{"schemaVersion":2}' }));
});

describe('文件库注册表兼容迁移（store）', () => {
  it('已有有效注册表时以 activeId 为准，不被陈旧 vaultRoot 回滚', async () => {
    mocks.getAppConfig.mockResolvedValue(makeRegistry([oldVault, demoVault], demoVault.id));
    mocks.getVaultRoot.mockResolvedValue(oldVault.path);
    const loaded = await loadVaultRegistry();
    expect(loaded.activeId).toBe(demoVault.id);
    expect(loaded.vaults).toHaveLength(2);
    expect(mocks.setVaultRoot).toHaveBeenCalledWith(demoVault.path);
    expect(mocks.setAppConfig).not.toHaveBeenCalled();
  });

  it('没有可用注册表时才迁移旧版字符串 vaultRoot，非字符串则重建空注册表', async () => {
    mocks.getAppConfig.mockResolvedValue(null);
    mocks.getVaultRoot.mockResolvedValue(oldVault.path);
    const migrated = await loadVaultRegistry();
    expect(migrated.vaults).toHaveLength(1);
    expect(migrated.activeId).toBe(migrated.vaults[0].id);
    expect(migrated.vaults[0].path).toBe(oldVault.path);
    expect(mocks.setAppConfig).toHaveBeenCalledWith('vaultRegistry', migrated);

    vi.clearAllMocks();
    mocks.getAppConfig.mockResolvedValue(null);
    mocks.getVaultRoot.mockResolvedValue(123);
    await expect(loadVaultRegistry()).resolves.toMatchObject({ activeId: null, vaults: [] });
    expect(mocks.setAppConfig).toHaveBeenCalledWith('vaultRegistry', expect.objectContaining({ activeId: null, vaults: [] }));
  });
});

describe('运行中切换与首次激活文件库（runtime）', () => {
  it('运行中切换只持久化下一次启动目标，不改变当前后端', async () => {
    mocks.setVaultRoot.mockClear();
    const selected = await runtime.selectRegisteredVaultForNextBoot(demoVault.id);
    expect(selected).toMatchObject({ id: demoVault.id, path: demoVault.path });
    expect(mocks.createTauriFs).toHaveBeenCalledWith(demoVault.path);
    expect(mocks.stat).toHaveBeenCalledWith('');
    expect(mocks.setAppConfig).toHaveBeenCalledWith('vaultRegistry', expect.objectContaining({ activeId: demoVault.id }));
    expect(mocks.setVaultRoot.mock.calls.at(-1)?.[0]).toBe(demoVault.path);
    expect(mocks.setActiveVault).not.toHaveBeenCalled();
    expect(mocks.createVault).not.toHaveBeenCalled();
  });

  it.each([
    ['不存在', { exists: false, isDir: false }],
    ['不是文件夹', { exists: true, isDir: false }],
  ])('在已注册路径%s时拒绝切换且不修改注册表配置', async (_label, statResult) => {
    mocks.stat.mockResolvedValue(statResult);
    await expect(runtime.selectRegisteredVaultForNextBoot(demoVault.id)).rejects.toThrow(/文件库|文件夹/);
    expect(mocks.setAppConfig).not.toHaveBeenCalled();
    expect(mocks.setActiveVault).not.toHaveBeenCalled();
  });

  it('新增文件库时只准备下一次启动，首次选择则先恢复敏感配置再立即激活后端', async () => {
    mocks.getAppConfig.mockResolvedValue(makeRegistry([oldVault], oldVault.id));
    mocks.pickDirectory.mockResolvedValue(demoVault.path);
    const chosen = await runtime.chooseVaultForNextBoot();
    expect(chosen?.path).toBe(demoVault.path);
    expect(mocks.pickDirectory).toHaveBeenCalledWith('选择 STE 库文件夹（可新增演示库或打开已有库）', { persistAuthorization: true });
    expect(mocks.setAppConfig).toHaveBeenCalledWith('vaultRegistry', expect.objectContaining({ activeId: chosen?.id }));
    expect(mocks.setActiveVault).not.toHaveBeenCalled();

    vi.clearAllMocks();
    mocks.getAppConfig.mockResolvedValue(makeRegistry([], null));
    mocks.stat.mockResolvedValue({ exists: true, isDir: true });
    mocks.createTauriFs.mockImplementation((path: string) => ({ path, stat: mocks.stat, readText: async () => '{"schemaVersion":2}' }));
    const first = await runtime.registerAndActivateVault(demoVault.path, demoVault.name);
    expect(first.path).toBe(demoVault.path);
    expect(mocks.createVault).toHaveBeenCalled();
    expect(mocks.setActiveVault).toHaveBeenCalled();
    expect(mocks.hydrateApiProfilesFromSystem.mock.invocationCallOrder[0]).toBeLessThan(mocks.setActiveVault.mock.invocationCallOrder[0]);
  });
});
