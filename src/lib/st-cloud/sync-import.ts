import { tr } from '@/lib/i18n';
import { parseJsonl } from '@/lib/adapters/st/chat-jsonl';
import { extractCharacterFromPngBuffer } from '@/lib/png-parser';
import { createMemFs, type VaultFs } from '@/lib/vault/fs';
import { getVaultEpoch } from '@/lib/vault/active';
import {
  importSelected,
  scanSTUserDir,
  type STImportSummary,
  type STScanCharacter,
  type STScanPreset,
  type STScanRelationships,
  type STScanResult,
  type STScanWorldbook,
} from '@/lib/vault/st-import';
import type { STImportPicks } from '@/lib/vault/st-import-presentation';
import { throwIfAborted, type STImportControls } from '@/lib/vault/st-import-progress';
import { compareSTText, type STUpdateStatus } from '@/lib/vault/st-update';
import type { AbsIO } from '@/lib/vault/st-writeback';
import type { ArchiveStory } from '@/types/archive';
import type { STCloudClient } from './protocol';
import { buildCloudRoot, parseCloudSourcePath } from './source-path';
import { describeCloudErrorCode, isSTCloudException, STCloudException, type STCloudOverview } from './types';

export const CLOUD_PULL_CONCURRENCY = 4;

export async function mapCloudLimit<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const count = Math.min(Math.max(1, limit), items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (cursor < items.length) {
        throwIfAborted(signal);
        const index = cursor++;
        results[index] = await worker(items[index], index);
      }
    }),
  );
  return results;
}

function normalizeWorldRefName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().replace(/\.json$/i, '');
  return clean.length > 0 ? clean : null;
}

function extractWorldFromPngBase64(pngBase64: string): string | null {
  try {
    const bin = atob(pngBase64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const card = extractCharacterFromPngBuffer(bytes.buffer);
    if (!card) return null;
    const dataExt = (card.data as { extensions?: { world?: unknown } } | undefined)?.extensions?.world;
    const topExt = (card as unknown as { extensions?: { world?: unknown } }).extensions?.world;
    return normalizeWorldRefName(dataExt ?? topExt);
  } catch {
    return null;
  }
}

export function requireCloudChat(jsonl: string) {
  const parsed = parseJsonl(jsonl);
  if (parsed.diagnostics.invalidLines || !parsed.messages.some(message => typeof message.content === 'string' && message.content.trim())) {
    throw new Error(tr("没能读到完整的对话楼层，请在云酒馆打开对话，等保存完成后重试。"));
  }
  return parsed;
}

function extractWorldsFromChatJsonl(jsonlText: string): string[] {
  try {
    const firstLine = jsonlText.split(/\r?\n/).find(line => line.trim().length > 0);
    if (!firstLine) return [];
    const header = JSON.parse(firstLine) as { chat_metadata?: { world_info?: unknown } } | null;
    const refs = header?.chat_metadata?.world_info;
    return (Array.isArray(refs) ? refs : [refs]).map(normalizeWorldRefName).filter((name): name is string => !!name);
  } catch {
    return [];
  }
}

function parsePreviewRelationships(sanitizedSettingsText: string | null): STScanRelationships {
  if (!sanitizedSettingsText) {
    return { status: 'missing', globalWorldbooks: [], characterWorldbooks: [] };
  }
  try {
    const parsed = JSON.parse(sanitizedSettingsText) as Record<string, unknown>;
    const wiRoot = (parsed.world_info_settings as Record<string, unknown> | undefined)?.world_info
      ?? parsed.world_info;
    const globalWorldbooks: string[] = [];
    const characterWorldbooks: Array<{ characterFile: string; worldbooks: string[] }> = [];
    if (wiRoot && typeof wiRoot === 'object') {
      const wi = wiRoot as Record<string, unknown>;
      if (Array.isArray(wi.globalSelect)) {
        for (const name of wi.globalSelect) {
          const clean = normalizeWorldRefName(name);
          if (clean) globalWorldbooks.push(clean);
        }
      }
      if (Array.isArray(wi.charLore)) {
        for (const item of wi.charLore) {
          const entry = item as { name?: unknown; extraBooks?: unknown } | null;
          if (!entry || typeof entry.name !== 'string' || !Array.isArray(entry.extraBooks)) continue;
          const books = entry.extraBooks
            .map(normalizeWorldRefName)
            .filter((b): b is string => b !== null);
          if (books.length > 0) {
            characterWorldbooks.push({ characterFile: entry.name.trim(), worldbooks: books });
          }
        }
      }
    }
    return {
      status: 'parsed',
      settingsPath: 'settings.json',
      globalWorldbooks,
      characterWorldbooks,
    };
  } catch {
    return { status: 'invalid', settingsPath: 'settings.json', globalWorldbooks: [], characterWorldbooks: [] };
  }
}

/**
 * 将阶段一的两请求总览投影为与本地 STImportSelectionDialog 兼容的 STScanResult，
 * 首屏无需逐角色拉取聊天文件即可弹出勾选框。
 */
export function buildInitialScanFromOverview(overview: STCloudOverview): STScanResult {
  const characters: STScanCharacter[] = overview.characters.map((char) => ({
    name: char.avatar.replace(/\.png$/i, ''),
    pngPath: `characters/${char.avatar}`,
    pngSize: 0,
    chats: [],
    chatBytes: char.chatSize,
  }));

  const worldbooks: STScanWorldbook[] = overview.worldNames.map((name) => ({
    name,
    path: `worlds/${name}.json`,
    size: 0,
  }));

  const presets: STScanPreset[] = overview.presets.map((preset) => ({
    name: preset.name,
    path: `OpenAI Settings/${preset.name.replace(/%/g, '%25').replace(/\//g, '%2F')}.json`,
    size: preset.size,
  }));

  return {
    userDir: '',
    characters,
    strayChats: [],
    worldbooks,
    presets,
    regex: overview.regexCount > 0 ? { path: 'settings.json', count: overview.regexCount } : null,
    archives: [],
    relationships: parsePreviewRelationships(overview.sanitizedSettingsText),
    warnings: [],
  };
}

export interface MaterializedCloudImport {
  fs: VaultFs;
  scan: STScanResult;
  expandedPicks: STImportPicks;
}

/**
 * 阶段二：仅按用户勾选拉取角色 PNG、名下聊天 JSONL 与勾选/实际被引用的世界书，
 * 绝不无视用户取消勾选而强拉未引用的世界书，同时确保 >24 本世界书时主绑定与对话级世界书不漏拉。
 */
export async function materializeCloudSelection(
  client: STCloudClient,
  overview: STCloudOverview,
  picks: STImportPicks,
  controls?: STImportControls,
  options?: { onlyChatFiles?: readonly string[]; bindChatsToExistingId?: string },
): Promise<MaterializedCloudImport> {
  const signal = controls?.signal;
  throwIfAborted(signal);
  const memFs = createMemFs();

  if (!options?.bindChatsToExistingId && overview.sanitizedSettingsText) {
    await memFs.writeText('settings.json', overview.sanitizedSettingsText);
  }

  for (const preset of overview.presets) {
    const relPath = `OpenAI Settings/${preset.name.replace(/%/g, '%25').replace(/\//g, '%2F')}.json`;
    if (picks.presets.has(relPath)) {
      await memFs.writeText(relPath, preset.rawText);
    }
  }

  const selectedChars = overview.characters.filter((char) =>
    picks.chars.has(`characters/${char.avatar}`),
  );
  const selectedAvatarLower = new Set(selectedChars.map(c => c.avatar.toLowerCase()));
  const selectedStemLower = new Set(selectedChars.map(c => c.avatar.replace(/\.png$/i, '').toLowerCase()));

  const previewRelations = parsePreviewRelationships(overview.sanitizedSettingsText);
  const referencedWorldsLower = new Set<string>();
  if (picks.settingsRelations && !options?.bindChatsToExistingId) {
    for (const wb of previewRelations.globalWorldbooks) {
      referencedWorldsLower.add(wb.toLowerCase());
    }
    for (const binding of previewRelations.characterWorldbooks) {
      const key = binding.characterFile.toLowerCase();
      if (selectedAvatarLower.has(key) || selectedStemLower.has(key.replace(/\.png$/i, ''))) {
        for (const wb of binding.worldbooks) referencedWorldsLower.add(wb.toLowerCase());
      }
    }
  }

  let doneSteps = 0;
  let totalSteps = Math.max(1, selectedChars.length + picks.wbs.size);
  const report = (itemLabel: string) => {
    doneSteps = Math.min(totalSteps, doneSteps + 1);
    controls?.onProgress?.({
      phase: 'scan',
      done: doneSteps,
      total: totalSteps,
      label: itemLabel,
    });
  };

  await mapCloudLimit(
    selectedChars,
    CLOUD_PULL_CONCURRENCY,
    async (char) => {
      throwIfAborted(signal);
      const targeted = options?.onlyChatFiles;
      const [pngBase64, chatsToPull] = await Promise.all([
        options?.bindChatsToExistingId ? null : client.fetchCharacterPngBase64(char.avatar, char.name, signal),
        targeted ? targeted.map(fileName => ({ fileName })) : client.fetchCharacterChats(char.avatar, signal),
      ]);
      if (pngBase64 !== null) {
        await memFs.writeBinary(`characters/${char.avatar}`, pngBase64);
        if (picks.settingsRelations) {
          const primaryWb = extractWorldFromPngBase64(pngBase64);
          if (primaryWb) referencedWorldsLower.add(primaryWb.toLowerCase());
        }
      }
      const charDir = char.avatar.replace(/\.png$/i, '');
      await mapCloudLimit(
        chatsToPull,
        CLOUD_PULL_CONCURRENCY,
        async (chat) => {
          throwIfAborted(signal);
          const jsonl = await client.fetchChatJsonl(char.avatar, chat.fileName, signal);
          if (targeted) requireCloudChat(jsonl);
          await memFs.writeText(`chats/${charDir}/${chat.fileName}`, jsonl);
          if (picks.settingsRelations) {
            for (const name of extractWorldsFromChatJsonl(jsonl)) referencedWorldsLower.add(name.toLowerCase());
          }
        },
        signal,
      );
      report(char.name);
    },
    signal,
  );

  const worldNamesToPull = overview.worldNames.filter(
    (name) => picks.wbs.has(`worlds/${name}.json`) || (picks.settingsRelations && referencedWorldsLower.has(name.toLowerCase())),
  );
  totalSteps = Math.max(doneSteps + worldNamesToPull.length, 1);

  await mapCloudLimit(
    worldNamesToPull,
    CLOUD_PULL_CONCURRENCY,
    async (worldName) => {
      throwIfAborted(signal);
      const text = await client.fetchWorldbookText(worldName, signal);
      await memFs.writeText(`worlds/${worldName}.json`, text);
      report(worldName);
    },
    signal,
  );

  const finalScan = await scanSTUserDir(memFs, controls);
  const expandedWbs = new Set(picks.wbs);
  if (picks.settingsRelations) {
    for (const wb of finalScan.worldbooks) {
      if (referencedWorldsLower.has(wb.name.toLowerCase())) {
        expandedWbs.add(wb.path);
      }
    }
  }

  return {
    fs: memFs,
    scan: finalScan,
    expandedPicks: {
      ...picks,
      wbs: expandedWbs,
    },
  };
}

export async function pullAndImportFromCloud(
  client: STCloudClient,
  overview: STCloudOverview,
  picks: STImportPicks,
  options?: { sourceLabel?: string; controls?: STImportControls; onlyChatFiles?: readonly string[]; bindChatsToExistingId?: string },
): Promise<STImportSummary> {
  const epoch = getVaultEpoch();
  const controls = options?.controls;
  const { fs, scan, expandedPicks } = await materializeCloudSelection(
    client,
    overview,
    picks,
    controls,
    options,
  );
  if (getVaultEpoch() !== epoch) {
    throw new Error(tr("资料库已在同步途中切换，本次云端收录已停止"));
  }
  const characters = options?.bindChatsToExistingId
    ? overview.characters.filter(char => picks.chars.has(`characters/${char.avatar}`)).map(char => {
      const name = char.avatar.replace(/\.png$/i, '');
      return {
        name,
        pngPath: `characters/${char.avatar}`,
        chats: scan.strayChats.filter(chat => chat.characterDir === name),
        bindChatsToExistingId: options.bindChatsToExistingId,
      };
    })
    : scan.characters.filter(char => expandedPicks.chars.has(char.pngPath));
  return importSelected(
    fs,
    {
      stRoot: buildCloudRoot(client.connectionId),
      sourceLabel: options?.sourceLabel,
      characters,
      strayChats: scan.strayChats.filter(chat => expandedPicks.strays.has(chat.path)),
      worldbooks: scan.worldbooks.filter(wb => expandedPicks.wbs.has(wb.path)),
      presets: scan.presets.filter(preset => expandedPicks.presets.has(preset.path)),
      regex: expandedPicks.regex ? scan.regex : null,
      archives: [],
      relationships: expandedPicks.settingsRelations && !options?.bindChatsToExistingId ? scan.relationships : undefined,
      scanWarnings: scan.warnings,
    },
    controls,
  );
}

/**
 * 轻量检查云端故事是否多出了新楼层：
 * 先读 /api/characters/chats 的 chat_items，若 <= 本地楼数直接跳过下载；
 * 若 > 本地楼数，再拉取 JSONL 用 compareSTText 精确剔除 /sys 等系统注释行，杜绝假更新循环报警。
 */
export async function checkCloudStoryUpdate(
  client: STCloudClient,
  story: ArchiveStory,
  signal?: AbortSignal,
): Promise<STUpdateStatus | null> {
  const locator = parseCloudSourcePath(story.sourcePath);
  if (!locator || locator.kind !== 'chat' || !locator.avatar || !locator.chatFile) return null;

  const chats = await client.fetchCharacterChats(locator.avatar, signal);
  const matched = chats.find(item => item.fileName.toLowerCase() === locator.chatFile!.toLowerCase());
  if (!matched) return null;

  const steFloors = story.session.messages.length;
  if (matched.floors > 0 && matched.floors <= steFloors) {
    return {
      stFloors: matched.floors,
      steFloors,
      extraFloors: 0,
      hasUpdate: false,
    };
  }
  const jsonl = await client.fetchChatJsonl(locator.avatar, matched.fileName, signal);
  return compareSTText(jsonl, story);
}

export interface CloudWritebackGuardOptions {
  characterName: string;
  /** 允许用户明确确认覆盖，默认 false 时若远端楼层多于本地主线则拦截 */
  allowOverwriteRemoteAhead?: boolean;
  localKnownFloors: number;
  isCompanionGenerating?: () => Promise<boolean>;
  onAfterWrite?: (avatar: string, chatFile: string) => Promise<void>;
}

/**
 * 将云端聊天读写适配为 st-writeback.ts 的 AbsIO，无缝复用 .ste/写回备份/ 与历史恢复。
 */
export function createCloudWritebackIO(
  client: STCloudClient,
  guard: CloudWritebackGuardOptions,
): AbsIO {
  return {
    async readText(sourcePath: string): Promise<string> {
      const locator = parseCloudSourcePath(sourcePath);
      if (!locator || locator.kind !== 'chat' || !locator.avatar || !locator.chatFile) {
        throw new Error(tr("云酒馆聊天定位路径不完整，请重新绑定来源后再试"));
      }
      if (guard.isCompanionGenerating && await guard.isCompanionGenerating()) {
        throw new STCloudException({
          code: 'generating',
          message: describeCloudErrorCode('generating'),
          connectionId: client.connectionId,
        });
      }

      let remoteJsonl: string;
      try {
        remoteJsonl = await client.fetchChatJsonl(locator.avatar, locator.chatFile);
      } catch (error) {
        if (isSTCloudException(error) && error.code === 'not-found') {
          // 必须向角色聊天列表确认该角色确实存在且目标聊天文件尚未创建，才放行首写无备份写出
          const chats = await client.fetchCharacterChats(locator.avatar);
          const existsInList = chats.some(c => c.fileName.toLowerCase() === locator.chatFile!.toLowerCase());
          if (!existsInList) {
            throw Object.assign(new Error(`ENOENT: ${locator.chatFile}`), { code: 'ENOENT' });
          }
        }
        throw error;
      }

      if (!guard.allowOverwriteRemoteAhead) {
        const remoteFloors = parseJsonl(remoteJsonl).messages.length;
        if (remoteFloors > guard.localKnownFloors) {
          throw new STCloudException({
            code: 'remote-ahead',
            message: describeCloudErrorCode('remote-ahead'),
            connectionId: client.connectionId,
            remoteFloors,
            localFloors: guard.localKnownFloors,
          });
        }
      }
      return remoteJsonl;
    },

    async writeText(sourcePath: string, content: string) {
      const locator = parseCloudSourcePath(sourcePath);
      if (!locator || locator.kind !== 'chat' || !locator.avatar || !locator.chatFile) {
        throw new Error(tr("云酒馆聊天定位路径不完整，请重新绑定来源后再试"));
      }
      await client.pushChatJsonl(locator.avatar, guard.characterName, locator.chatFile, content);
      try {
        await guard.onAfterWrite?.(locator.avatar, locator.chatFile);
      } catch {
        return { warning: tr("云酒馆已保存，实机窗口刷新失败。请在窗口里重新打开这篇对话。") };
      }
    },
  };
}
