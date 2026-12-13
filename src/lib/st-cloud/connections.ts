import { invoke } from '@tauri-apps/api/core';
import { isCapacitor } from '@/lib/runtime';
import { getAppConfig, isTauri, setAppConfig, setAppConfigBatch } from '@/lib/vault/tauri-fs';
import {
  deleteAndroidCloudCredentials,
  loadAndroidCloudConnections,
  loadAndroidCloudCredentials,
  saveAndroidCloudConnections,
  saveAndroidCloudCredentials,
} from './capacitor-plugin';
import { validateCloudBaseUrl } from './source-path';
import type { STCloudConnection, STCloudCredentials, STCloudCustomHeader } from './types';

export const ST_CLOUD_CONNECTIONS_KEY = 'stCloudConnections';
export const ST_CLOUD_ACTIVE_ID_KEY = 'stActiveCloudId';
export const ST_CLOUD_CREDENTIALS_KEY = 'stCloudCredentials';
export const ST_CLOUD_CHANGED_EVENT = 'ste-st-cloud-connections-changed';

interface MemoryStore {
  connections: STCloudConnection[];
  activeId: string | null;
  credentials: Record<string, STCloudCredentials>;
}

const memoryStore: MemoryStore = {
  connections: [],
  activeId: null,
  credentials: {},
};

let cachedConnections: STCloudConnection[] = [];
let cachedActiveId: string | null;
cachedActiveId = null;
let hydrated = false;
let writeChain = Promise.resolve();

function emitChanged(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(ST_CLOUD_CHANGED_EVENT));
  }
}

function sanitizeConnection(raw: unknown): STCloudConnection | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? obj.id.trim() : '';
  const name = typeof obj.name === 'string' ? obj.name.trim() : '';
  const baseUrlRaw = typeof obj.baseUrl === 'string' ? obj.baseUrl.trim() : '';
  const checked = validateCloudBaseUrl(baseUrlRaw);
  if (!id || !name || !checked.ok) return null;
  const accountHandle = typeof obj.accountHandle === 'string' && obj.accountHandle.trim()
    ? obj.accountHandle.trim()
    : undefined;
  const createdAt = typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt) ? obj.createdAt : Date.now();
  const updatedAt = typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : createdAt;
  return {
    id,
    name,
    baseUrl: checked.baseUrl,
    ...(accountHandle ? { accountHandle } : {}),
    keepAlive: obj.keepAlive !== false,
    createdAt,
    updatedAt,
  };
}

function sanitizeCustomHeaders(raw: unknown): STCloudCustomHeader[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const cleaned: STCloudCustomHeader[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const name = typeof (item as { name?: unknown }).name === 'string' ? (item as { name: string }).name.trim() : '';
    const value = typeof (item as { value?: unknown }).value === 'string' ? (item as { value: string }).value.trim() : '';
    if (!name || !value || /[\r\n:]/.test(name) || /[\r\n]/.test(value)) continue;
    cleaned.push({ name, value });
  }
  return cleaned.length > 0 ? cleaned : undefined;
}

function sanitizeCredentials(raw: unknown): STCloudCredentials {
  if (!raw || typeof raw !== 'object') return {};
  const obj = raw as Record<string, unknown>;
  const basicUsername = typeof obj.basicUsername === 'string' && obj.basicUsername.trim() ? obj.basicUsername.trim() : undefined;
  const basicPassword = typeof obj.basicPassword === 'string' && obj.basicPassword ? obj.basicPassword : undefined;
  const accountPassword = typeof obj.accountPassword === 'string' && obj.accountPassword ? obj.accountPassword : undefined;
  const customHeaders = sanitizeCustomHeaders(obj.customHeaders);
  return {
    ...(basicUsername ? { basicUsername } : {}),
    ...(basicPassword ? { basicPassword } : {}),
    ...(accountPassword ? { accountPassword } : {}),
    ...(customHeaders ? { customHeaders } : {}),
  };
}

function canUseNativeConfig(): boolean {
  try {
    return isTauri() && typeof getAppConfig === 'function' && typeof setAppConfig === 'function';
  } catch {
    return false;
  }
}

async function resetNativeHttpSessionIfTauri(connectionId: string): Promise<void> {
  if (!isTauri()) return;
  try {
    await invoke('cloud_tavern_reset_http_session', { connectionId });
  } catch {
    // 测试环境未挂载 Tauri IPC 时安全忽略
  }
}

async function readStoredConnections(): Promise<STCloudConnection[]> {
  if (isCapacitor()) {
    const res = await loadAndroidCloudConnections();
    const raw = res?.connections;
    if (!Array.isArray(raw)) return [];
    return raw.map(sanitizeConnection).filter((item): item is STCloudConnection => item !== null);
  }
  if (!canUseNativeConfig()) return memoryStore.connections.map(item => ({ ...item }));
  const raw = await getAppConfig<unknown>(ST_CLOUD_CONNECTIONS_KEY);
  if (!Array.isArray(raw)) return [];
  return raw.map(sanitizeConnection).filter((item): item is STCloudConnection => item !== null);
}

async function readStoredActiveId(): Promise<string | null> {
  if (isCapacitor()) {
    const res = await loadAndroidCloudConnections();
    const raw = res?.activeId;
    return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  }
  if (!canUseNativeConfig()) return memoryStore.activeId;
  const raw = await getAppConfig<unknown>(ST_CLOUD_ACTIVE_ID_KEY);
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

async function readStoredCredentialsMap(): Promise<Record<string, STCloudCredentials>> {
  if (isCapacitor()) {
    return {};
  }
  if (!canUseNativeConfig()) {
    return Object.fromEntries(
      Object.entries(memoryStore.credentials).map(([id, cred]) => [id, sanitizeCredentials(cred)]),
    );
  }
  const raw = await getAppConfig<unknown>(ST_CLOUD_CREDENTIALS_KEY);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, STCloudCredentials> = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    const clean = sanitizeCredentials(value);
    if (Object.keys(clean).length > 0) out[id] = clean;
  }
  return out;
}

async function persistCloudBundle(
  list: STCloudConnection[],
  activeId: string | null,
  nextCredentialsMap?: Record<string, STCloudCredentials>,
): Promise<void> {
  if (isCapacitor()) {
    await saveAndroidCloudConnections(list, activeId);
  } else if (!canUseNativeConfig()) {
    memoryStore.connections = list.map(item => ({ ...item }));
    memoryStore.activeId = activeId;
    if (nextCredentialsMap !== undefined) {
      memoryStore.credentials = { ...nextCredentialsMap };
    }
  } else if (typeof setAppConfigBatch === 'function') {
    const entries: Record<string, unknown> = {
      [ST_CLOUD_CONNECTIONS_KEY]: list,
      [ST_CLOUD_ACTIVE_ID_KEY]: activeId,
    };
    if (nextCredentialsMap !== undefined) {
      entries[ST_CLOUD_CREDENTIALS_KEY] = nextCredentialsMap;
    }
    await setAppConfigBatch(entries);
  } else {
    await setAppConfig(ST_CLOUD_CONNECTIONS_KEY, list);
    await setAppConfig(ST_CLOUD_ACTIVE_ID_KEY, activeId);
    if (nextCredentialsMap !== undefined) {
      await setAppConfig(ST_CLOUD_CREDENTIALS_KEY, nextCredentialsMap);
    }
  }
  cachedConnections = list.map(item => ({ ...item }));
  cachedActiveId = activeId;
  hydrated = true;
}

function enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
  const next = writeChain.then(task, task);
  writeChain = next.then(() => undefined, () => undefined);
  return next;
}

export function getCachedCloudConnections(): readonly STCloudConnection[] {
  return cachedConnections;
}

export function getCachedActiveCloudId(): string | null {
  return cachedActiveId;
}

export async function loadCloudConnections(): Promise<{
  connections: STCloudConnection[];
  activeId: string | null;
}> {
  await writeChain;
  const [connections, storedActive] = await Promise.all([
    readStoredConnections(),
    readStoredActiveId(),
  ]);
  const activeId = storedActive && connections.some(item => item.id === storedActive)
    ? storedActive
    : (connections[0]?.id ?? null);
  cachedConnections = connections.map(item => ({ ...item }));
  cachedActiveId = activeId;
  hydrated = true;
  return { connections, activeId };
}

export async function ensureCloudConnectionsHydrated(): Promise<readonly STCloudConnection[]> {
  if (hydrated) return cachedConnections;
  const { connections } = await loadCloudConnections();
  return connections;
}

export async function getCloudConnectionById(connectionId: string): Promise<STCloudConnection | null> {
  const { connections } = await loadCloudConnections();
  return connections.find(item => item.id === connectionId) ?? null;
}

export async function getCloudCredentials(connectionId: string): Promise<STCloudCredentials> {
  await writeChain;
  if (isCapacitor()) {
    const raw = await loadAndroidCloudCredentials(connectionId);
    return sanitizeCredentials(raw);
  }
  const map = await readStoredCredentialsMap();
  return sanitizeCredentials(map[connectionId]);
}

export interface UpsertCloudConnectionInput {
  id?: string;
  name: string;
  baseUrl: string;
  accountHandle?: string;
  keepAlive?: boolean;
  credentials?: STCloudCredentials;
}

export async function saveCloudConnection(input: UpsertCloudConnectionInput): Promise<STCloudConnection> {
  const checked = validateCloudBaseUrl(input.baseUrl);
  if (!checked.ok) throw new Error(checked.reason);
  const cleanName = input.name.trim() || new URL(checked.baseUrl).host;

  return enqueueWrite(async () => {
    const [connections, currentActive, credentialsMap] = await Promise.all([
      readStoredConnections(),
      readStoredActiveId(),
      input.credentials !== undefined ? readStoredCredentialsMap() : Promise.resolve(undefined),
    ]);
    const now = Date.now();
    const id = input.id?.trim() || `cloud_${now.toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const existing = connections.find(item => item.id === id);
    const record: STCloudConnection = {
      id,
      name: cleanName,
      baseUrl: checked.baseUrl,
      ...(input.accountHandle?.trim() ? { accountHandle: input.accountHandle.trim() } : {}),
      keepAlive: input.keepAlive ?? existing?.keepAlive ?? true,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    const nextList = existing
      ? connections.map(item => (item.id === id ? record : item))
      : [...connections, record];
    const nextActive = currentActive && nextList.some(item => item.id === currentActive)
      ? currentActive
      : record.id;

    let nextCreds: Record<string, STCloudCredentials> | undefined;
    if (input.credentials !== undefined && !isCapacitor() && credentialsMap) {
      const cleanCreds = sanitizeCredentials(input.credentials);
      nextCreds = { ...credentialsMap };
      if (Object.keys(cleanCreds).length > 0) nextCreds[id] = cleanCreds;
      else delete nextCreds[id];
    }

    await persistCloudBundle(nextList, nextActive, nextCreds);
    if (isCapacitor() && input.credentials !== undefined) {
      const cleanCreds = sanitizeCredentials(input.credentials);
      if (Object.keys(cleanCreds).length > 0) {
        await saveAndroidCloudCredentials(id, cleanCreds);
      } else {
        await deleteAndroidCloudCredentials(id);
      }
    }
    if (input.credentials !== undefined || (existing && existing.baseUrl !== record.baseUrl)) {
      await resetNativeHttpSessionIfTauri(id);
    }
    emitChanged();
    return record;
  });
}

export async function setActiveCloudConnection(connectionId: string | null): Promise<void> {
  await enqueueWrite(async () => {
    const connections = await readStoredConnections();
    const nextActive = connectionId && connections.some(item => item.id === connectionId)
      ? connectionId
      : (connections[0]?.id ?? null);
    await persistCloudBundle(connections, nextActive);
    emitChanged();
  });
}

export async function removeCloudConnection(connectionId: string): Promise<void> {
  await enqueueWrite(async () => {
    const [connections, currentActive, credentialsMap] = await Promise.all([
      readStoredConnections(),
      readStoredActiveId(),
      readStoredCredentialsMap(),
    ]);
    const nextList = connections.filter(item => item.id !== connectionId);
    const nextActive = currentActive === connectionId ? (nextList[0]?.id ?? null) : currentActive;
    const nextCreds = { ...credentialsMap };
    delete nextCreds[connectionId];
    await persistCloudBundle(nextList, nextActive, nextCreds);
    if (isCapacitor()) {
      await deleteAndroidCloudCredentials(connectionId);
    }
    await resetNativeHttpSessionIfTauri(connectionId);
    emitChanged();
  });
}

/** 仅供单测重置内存态缓存 */
export function resetCloudConnectionsMemoryForTest(): void {
  memoryStore.connections = [];
  memoryStore.activeId = null;
  memoryStore.credentials = {};
  cachedConnections = [];
  cachedActiveId = null;
  hydrated = false;
}
