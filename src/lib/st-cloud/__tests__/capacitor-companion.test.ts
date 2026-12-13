import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  canUseCloudCompanionWindow,
  canUseCloudDirectSync,
  getCloudCredentials,
  loadCloudConnections,
  openCloudCompanionWindow,
  removeCloudConnection,
  resetCloudConnectionsMemoryForTest,
  saveCloudConnection,
  setCloudTavernPluginForTest,
  type CloudTavernNativePlugin,
  type STCloudConnection,
  type STCloudCredentials,
} from '../index';

function setCapacitorMock(enabled: boolean) {
  const win = window as unknown as {
    Capacitor?: { isNativePlatform?: () => boolean };
    __TAURI_INTERNALS__?: unknown;
  };
  delete win.__TAURI_INTERNALS__;
  if (enabled) {
    win.Capacitor = { isNativePlatform: () => true };
  } else {
    delete win.Capacitor;
  }
}

describe('Android Capacitor cloud tavern companion', () => {
  afterEach(() => {
    setCapacitorMock(false);
    setCloudTavernPluginForTest(null);
    resetCloudConnectionsMemoryForTest();
  });

  it('distinguishes companion window capability from desktop direct sync', () => {
    setCapacitorMock(false);
    expect(canUseCloudCompanionWindow()).toBe(false);
    expect(canUseCloudDirectSync()).toBe(false);

    setCapacitorMock(true);
    expect(canUseCloudCompanionWindow()).toBe(true);
    expect(canUseCloudDirectSync()).toBe(false);
  });

  it('persists connections and credentials through native Capacitor plugin and opens companion', async () => {
    setCapacitorMock(true);
    let storedConnections: STCloudConnection[] = [];
    let storedActiveId: string | null = null;
    const storedCreds = new Map<string, STCloudCredentials>();

    const mockPlugin: CloudTavernNativePlugin = {
      openCompanion: vi.fn(async ({ baseUrl }) => ({
        opened: true,
        origin: new URL(baseUrl).origin,
      })),
      getCacheStats: vi.fn(async () => ({ fileCount: 12, totalBytes: 4096 })),
      clearSiteCache: vi.fn(async () => ({ cleared: true })),
      loadConnections: vi.fn(async () => ({
        connections: storedConnections,
        activeId: storedActiveId,
      })),
      saveConnections: vi.fn(async ({ connections, activeId }) => {
        storedConnections = connections;
        storedActiveId = activeId;
        return { saved: true };
      }),
      loadCredentials: vi.fn(async ({ connectionId }) => ({
        credentials: storedCreds.get(connectionId) ?? {},
      })),
      saveCredentials: vi.fn(async ({ connectionId, credentials }) => {
        storedCreds.set(connectionId, credentials);
        return { saved: true };
      }),
      deleteCredentials: vi.fn(async ({ connectionId }) => {
        storedCreds.delete(connectionId);
        return { deleted: true };
      }),
    };
    setCloudTavernPluginForTest(mockPlugin);

    const saved = await saveCloudConnection({
      name: '手机云酒馆',
      baseUrl: 'https://tavern.example.com/',
      credentials: {
        basicUsername: 'alice',
        basicPassword: 'secret',
      },
    });

    const loaded = await loadCloudConnections();
    expect(loaded.connections).toHaveLength(1);
    expect(loaded.connections[0].baseUrl).toBe('https://tavern.example.com');
    expect(loaded.activeId).toBe(saved.id);

    const creds = await getCloudCredentials(saved.id);
    expect(creds.basicUsername).toBe('alice');
    expect(creds.basicPassword).toBe('secret');

    const status = await openCloudCompanionWindow(saved);
    expect(status.open).toBe(true);
    expect(status.origin).toBe('https://tavern.example.com');
    expect(mockPlugin.openCompanion).toHaveBeenCalledTimes(1);

    await removeCloudConnection(saved.id);
    expect(mockPlugin.deleteCredentials).toHaveBeenCalledWith({ connectionId: saved.id });
    expect((await loadCloudConnections()).connections).toHaveLength(0);
  });

  it('surfaces native storage errors instead of swallowing them', async () => {
    setCapacitorMock(true);
    const failingPlugin: CloudTavernNativePlugin = {
      openCompanion: vi.fn(async () => ({ opened: true, origin: 'https://tavern.example.com' })),
      getCacheStats: vi.fn(async () => ({ fileCount: 0, totalBytes: 0 })),
      clearSiteCache: vi.fn(async () => ({ cleared: true })),
      loadConnections: vi.fn(async () => ({ connections: [], activeId: null })),
      saveConnections: vi.fn(async () => {
        throw new Error('EncryptedSharedPreferences write failed');
      }),
      loadCredentials: vi.fn(async () => ({ credentials: {} })),
      saveCredentials: vi.fn(async () => ({ saved: true })),
      deleteCredentials: vi.fn(async () => ({ deleted: true })),
    };
    setCloudTavernPluginForTest(failingPlugin);

    await expect(
      saveCloudConnection({
        name: '失败测试',
        baseUrl: 'https://tavern.example.com',
      }),
    ).rejects.toThrow('EncryptedSharedPreferences write failed');
  });
});
