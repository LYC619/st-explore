import { registerPlugin } from '@capacitor/core';
import { isCapacitor } from '@/lib/runtime';
import type { STCloudConnection, STCloudCredentials } from './types';

export interface CloudTavernCacheStats {
  fileCount: number;
  totalBytes: number;
}

export interface CloudTavernNativePlugin {
  openCompanion(options: {
    connectionId: string;
    title: string;
    baseUrl: string;
    keepAlive?: boolean;
  }): Promise<{ opened: boolean; origin: string }>;
  getCacheStats(options: { baseUrl: string }): Promise<CloudTavernCacheStats>;
  clearSiteCache(options: { baseUrl: string }): Promise<{ cleared: boolean }>;
  loadConnections(): Promise<{ connections: unknown[]; activeId: string | null }>;
  saveConnections(options: { connections: STCloudConnection[]; activeId: string | null }): Promise<{ saved: boolean }>;
  loadCredentials(options: { connectionId: string }): Promise<{ credentials: STCloudCredentials }>;
  saveCredentials(options: { connectionId: string; credentials: STCloudCredentials }): Promise<{ saved: boolean }>;
  deleteCredentials(options: { connectionId: string }): Promise<{ deleted: boolean }>;
}

const registeredPlugin = registerPlugin<CloudTavernNativePlugin>('CloudTavern');

let pluginOverrideForTest: CloudTavernNativePlugin | null = null;

export function setCloudTavernPluginForTest(plugin: CloudTavernNativePlugin | null): void {
  pluginOverrideForTest = plugin;
}

function getPlugin(): CloudTavernNativePlugin {
  if (pluginOverrideForTest) return pluginOverrideForTest;
  if (!isCapacitor()) {
    throw new Error('当前环境不支持 Android 原生云酒馆伴侣插件');
  }
  return registeredPlugin;
}

export async function openAndroidCloudCompanion(connection: STCloudConnection): Promise<{ opened: boolean; origin: string }> {
  return getPlugin().openCompanion({
    connectionId: connection.id,
    title: connection.name,
    baseUrl: connection.baseUrl,
    keepAlive: connection.keepAlive,
  });
}

export async function getAndroidCloudCacheStats(baseUrl: string): Promise<CloudTavernCacheStats> {
  return getPlugin().getCacheStats({ baseUrl });
}

export async function clearAndroidCloudSiteCache(baseUrl: string): Promise<void> {
  await getPlugin().clearSiteCache({ baseUrl });
}

export async function loadAndroidCloudConnections(): Promise<{ connections: unknown[]; activeId: string | null }> {
  return getPlugin().loadConnections();
}

export async function saveAndroidCloudConnections(
  connections: STCloudConnection[],
  activeId: string | null,
): Promise<void> {
  await getPlugin().saveConnections({ connections, activeId });
}

export async function loadAndroidCloudCredentials(connectionId: string): Promise<STCloudCredentials> {
  const res = await getPlugin().loadCredentials({ connectionId });
  return res?.credentials ?? {};
}

export async function saveAndroidCloudCredentials(
  connectionId: string,
  credentials: STCloudCredentials,
): Promise<void> {
  await getPlugin().saveCredentials({ connectionId, credentials });
}

export async function deleteAndroidCloudCredentials(connectionId: string): Promise<void> {
  await getPlugin().deleteCredentials({ connectionId });
}
