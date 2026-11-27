import { tr } from '@/lib/i18n';
import { parseJsonl } from '@/lib/adapters/st/chat-jsonl';
import {
  buildStoryFromSession,
  getAllArchiveStories,
  getAllCharacters,
  saveArchiveStory,
  updateArchiveStory,
} from '@/lib/archive-db';
import { KeyedSerialQueue } from '@/lib/keyed-serial-queue';
import { getRoleplaySessionSnapshot } from '@/lib/roleplay/detached-window';
import { assertStoryIdle } from '@/lib/story-activity';
import { getVaultEpoch } from '@/lib/vault/active';
import { createEmptyImportPicks } from '@/lib/vault/st-import-presentation';
import { mergeSTText } from '@/lib/vault/st-update';
import { buildCloudSourcePath, ensureJsonlExtension, stripJsonlExtension } from './source-path';
import { resolveCloudClient } from './runtime';
import { pullAndImportFromCloud } from './sync-import';
import type { STCloudCapsuleEvent } from './types';

export interface CapsuleHandleOutcome {
  title: string;
  description: string;
}

const capsuleQueue = new KeyedSerialQueue();

function normalizeSourceKey(value?: string | null): string {
  return (value ?? '').trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/\/+$/, '').toLowerCase();
}

function ensureVaultUnchanged(startEpoch: number): void {
  if (getVaultEpoch() !== startEpoch) {
    throw new Error(tr("资料库已在同步途中切换，本次云端收录已停止"));
  }
}

function assertStoryNotOpenInRoleplay(storyId: string): void {
  const snap = getRoleplaySessionSnapshot();
  try {
    assertStoryIdle(storyId);
  } catch {
    throw new Error(tr("这篇故事正在生成回复或执行维护中，请稍候完成后再收回新楼层"));
  }
  const occupied = (snap.openChat?.id === storyId && snap.openChat.epoch === getVaultEpoch())
    || (snap.closing && snap.openChat?.id === storyId);
  if (occupied) {
    throw new Error(tr("这篇故事正在内置酒馆打开中，请先关闭或退出内置酒馆当前对话后再收回新楼层"));
  }
}

async function ensureCharacterImportedFromCloud(
  connectionId: string,
  connectionName: string,
  avatar: string,
  startEpoch: number,
): Promise<string | undefined> {
  const expectedKey = normalizeSourceKey(buildCloudSourcePath(connectionId, `characters/${avatar}`));
  const existingChars = await getAllCharacters();
  const matched = existingChars.find(c => normalizeSourceKey(c.sourcePath) === expectedKey);
  if (matched) return matched.id;

  const { client } = await resolveCloudClient(connectionId);
  const overview = await client.fetchOverview();
  ensureVaultUnchanged(startEpoch);
  const picks = createEmptyImportPicks();
  picks.chars.add(`characters/${avatar}`);
  picks.settingsRelations = true;
  await pullAndImportFromCloud(client, overview, picks, { sourceLabel: connectionName });

  const afterChars = await getAllCharacters();
  return afterChars.find(c => normalizeSourceKey(c.sourcePath) === expectedKey)?.id;
}

export function handleCloudCapsuleAction(event: STCloudCapsuleEvent): Promise<CapsuleHandleOutcome> {
  return capsuleQueue.enqueue(event.connectionId, async () => {
    const startEpoch = getVaultEpoch();
    const { connection, client } = await resolveCloudClient(event.connectionId);

    if (event.action === 'pull-current-character') {
      const avatar = event.avatar?.trim();
      if (!avatar) {
        throw new Error(tr("云酒馆当前还没有选中角色卡"));
      }
      const charDir = avatar.replace(/\.png$/i, '');
      const prefixKey = normalizeSourceKey(buildCloudSourcePath(connection.id, `chats/${charDir}`)) + '/';
      const existingStories = await getAllArchiveStories();
      for (const st of existingStories) {
        if (normalizeSourceKey(st.sourcePath).startsWith(prefixKey)) {
          assertStoryNotOpenInRoleplay(st.id);
        }
      }

      const overview = await client.fetchOverview();
      ensureVaultUnchanged(startEpoch);
      const picks = createEmptyImportPicks();
      picks.chars.add(`characters/${avatar}`);
      picks.settingsRelations = true;
      const summary = await pullAndImportFromCloud(client, overview, picks, { sourceLabel: connection.name });
      return {
        title: tr("已从云酒馆收录角色"),
        description: tr("角色 {{v0}} · 故事 {{v1}} · 世界书 {{v2}}（已存在项自动跳过 {{v3}}）", {
          v0: summary.characters,
          v1: summary.stories,
          v2: summary.worldbooks,
          v3: summary.skipped,
        }),
      };
    }

    if (event.action === 'pull-current-chat') {
      const avatar = event.avatar?.trim();
      const rawChat = event.chatFile?.trim();
      if (!avatar || !rawChat) {
        throw new Error(tr("云酒馆当前还没有打开的单人对话"));
      }
      const chatFile = ensureJsonlExtension(rawChat);
      const charDir = avatar.replace(/\.png$/i, '');
      const expectedStorySource = buildCloudSourcePath(connection.id, `chats/${charDir}/${chatFile}`);
      const expectedKey = normalizeSourceKey(expectedStorySource);

      const stories = await getAllArchiveStories();
      const existingStory = stories.find(s => normalizeSourceKey(s.sourcePath) === expectedKey);
      if (existingStory) {
        assertStoryNotOpenInRoleplay(existingStory.id);
        const jsonl = await client.fetchChatJsonl(avatar, chatFile);
        ensureVaultUnchanged(startEpoch);
        assertStoryNotOpenInRoleplay(existingStory.id);
        let summaryText = tr("当前已是最新楼层，无需重复合并");
        await updateArchiveStory(existingStory.id, (current) => {
          const merged = mergeSTText(jsonl, current);
          summaryText = merged.result.summary;
          return merged.result.changed ? merged.story : current;
        });
        return {
          title: tr("已同步云酒馆当前对话"),
          description: summaryText,
        };
      }

      const characterId = await ensureCharacterImportedFromCloud(connection.id, connection.name, avatar, startEpoch);
      ensureVaultUnchanged(startEpoch);
      const refreshedStories = await getAllArchiveStories();
      const justImported = refreshedStories.find(s => normalizeSourceKey(s.sourcePath) === expectedKey);
      if (justImported) {
        return {
          title: tr("已将角色与当前对话收进拾忆"),
          description: tr("已收录「{{title}}」，可在角色页或聊天工作台直接回味与总结", { title: justImported.title }),
        };
      }

      const jsonl = await client.fetchChatJsonl(avatar, chatFile);
      ensureVaultUnchanged(startEpoch);
      const parsed = parseJsonl(jsonl);
      const title = stripJsonlExtension(chatFile);
      const session = {
        id: crypto.randomUUID(),
        title,
        character: { name: event.characterName || charDir },
        user: { name: parsed.metadata?.user_name || 'User' },
        messages: parsed.messages,
        rawMetadata: parsed.metadata,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      const story = {
        ...buildStoryFromSession(session, characterId),
        title,
        sourcePath: expectedStorySource,
      };
      await saveArchiveStory(story);
      return {
        title: tr("已将当前对话收进拾忆"),
        description: tr("共收录 {{floors}} 楼对话", { floors: parsed.messages.length }),
      };
    }

    const liveJsonl = event.liveJsonl?.trim();
    if (!liveJsonl) {
      throw new Error(tr("云酒馆网页内存里没有可抢救的对话内容"));
    }
    const parsed = parseJsonl(liveJsonl);
    const avatar = event.avatar?.trim();
    let characterId: string | undefined;
    if (avatar) {
      const expectedCharKey = normalizeSourceKey(buildCloudSourcePath(connection.id, `characters/${avatar}`));
      characterId = (await getAllCharacters()).find(c => normalizeSourceKey(c.sourcePath) === expectedCharKey)?.id;
    }
    ensureVaultUnchanged(startEpoch);
    const timeTag = new Date().toISOString().slice(0, 19).replace('T', ' ').replace(/:/g, '-');
    const titleBase = event.chatFile ? stripJsonlExtension(event.chatFile) : (event.characterName || tr("云酒馆对话"));
    const rescueTitle = tr("{{base}}（抢救备份 {{time}}）", { base: titleBase, time: timeTag });
    const session = {
      id: crypto.randomUUID(),
      title: rescueTitle,
      character: { name: event.characterName || avatar?.replace(/\.png$/i, '') || 'Character' },
      user: { name: parsed.metadata?.user_name || 'User' },
      messages: parsed.messages,
      rawMetadata: parsed.metadata,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const rescuedStory = {
      ...buildStoryFromSession(session, characterId),
      title: rescueTitle,
    };
    await saveArchiveStory(rescuedStory);
    return {
      title: tr("已成功抢救云酒馆内存对话"),
      description: tr("已另存为本地故事「{{title}}」（共 {{floors}} 楼）", {
        title: rescueTitle,
        floors: parsed.messages.length,
      }),
    };
  });
}
