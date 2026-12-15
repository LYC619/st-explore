import { tr } from '@/lib/i18n';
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
import type { STImportSummary } from '@/lib/vault/st-import';
import { createEmptyImportPicks } from '@/lib/vault/st-import-presentation';
import { mergeSTText } from '@/lib/vault/st-update';
import { buildCloudSourcePath, ensureJsonlExtension, stripJsonlExtension } from './source-path';
import { resolveCloudClient } from './runtime';
import { pullAndImportFromCloud, requireCloudChat } from './sync-import';
import type { STCloudCapsuleEvent } from './types';

export interface CapsuleHandleOutcome {
  title: string;
  description: string;
  partial?: boolean;
}

export const STE_LIBRARY_UPDATED_EVENT = 'ste-library-updated';

export function emitLibraryUpdated(storyId?: string): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(STE_LIBRARY_UPDATED_EVENT, { detail: { storyId } }));
  }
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

function unboundOutcome(): CapsuleHandleOutcome {
  return {
    partial: true,
    title: tr("对话已保存，但没能关联角色卡"),
    description: tr("请在「聊天处理 → 未绑定的暂存记录」打开对话，点「绑定到角色」。"),
  };
}

function incompleteImport(summary: STImportSummary): CapsuleHandleOutcome | undefined {
  const missing = summary.unresolvedRelationships.length;
  if (!summary.failed && !missing && !summary.aborted) return;
  const details: string[] = [];
  if (summary.aborted) details.push(tr("收录已中断，已保存的内容仍在库中。"));
  if (summary.failed) details.push(tr("有 {{failed}} 项没能收进来。", { failed: summary.failed }));
  if (missing) details.push(tr("还有 {{missing}} 处世界书关联待补。", { missing }));
  details.push(missing
    ? tr("请在云酒馆检查世界书，再点「收录当前角色与世界书」。")
    : tr("请在云酒馆检查角色和对话，再点「收录当前角色与世界书」。"));
  return {
    partial: true,
    title: summary.stories && !summary.failed && !summary.aborted
      ? tr("对话已保存，还有世界书待关联")
      : tr("这次收录还没完成"),
    description: details.join(' '),
  };
}

export function handleCloudCapsuleAction(event: STCloudCapsuleEvent): Promise<CapsuleHandleOutcome> {
  const startEpoch = getVaultEpoch();
  return capsuleQueue.enqueue(event.connectionId, async () => {
    ensureVaultUnchanged(startEpoch);
    const { connection, client } = await resolveCloudClient(event.connectionId);
    ensureVaultUnchanged(startEpoch);

    const importSelection = async (avatar: string, chatFile?: string) => {
      const expectedKey = normalizeSourceKey(buildCloudSourcePath(connection.id, `characters/${avatar}`));
      const findCharacter = async () => (await getAllCharacters()).find(char => normalizeSourceKey(char.sourcePath) === expectedKey);
      const existing = chatFile ? await findCharacter() : undefined;
      const overview = await client.fetchOverview();
      ensureVaultUnchanged(startEpoch);
      if (!overview.characters.some(char => char.avatar === avatar)) {
        throw new Error(tr("云酒馆里没找到当前角色卡，请重新打开角色后再试。"));
      }
      const picks = createEmptyImportPicks();
      picks.chars.add(`characters/${avatar}`);
      picks.settingsRelations = true;
      const summary = await pullAndImportFromCloud(client, overview, picks, {
        sourceLabel: connection.name,
        onlyChatFiles: chatFile ? [chatFile] : undefined,
        bindChatsToExistingId: existing?.id,
      });
      ensureVaultUnchanged(startEpoch);
      emitLibraryUpdated();
      const character = await findCharacter();
      ensureVaultUnchanged(startEpoch);
      return { summary, character };
    };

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

      const { summary, character } = await importSelection(avatar);
      if (!character && !summary.stories) {
        throw new Error(tr("没能收录角色卡，请在云酒馆确认卡片能正常打开后重试。"));
      }
      if (!character) return unboundOutcome();
      return incompleteImport(summary) ?? {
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
        const parsed = requireCloudChat(await client.fetchChatJsonl(avatar, chatFile));
        ensureVaultUnchanged(startEpoch);
        assertStoryNotOpenInRoleplay(existingStory.id);
        let summaryText = tr("当前已是最新楼层，无需重复合并");
        let changed = false;
        const saved = await updateArchiveStory(existingStory.id, (current) => {
          ensureVaultUnchanged(startEpoch);
          assertStoryNotOpenInRoleplay(current.id);
          const merged = mergeSTText(parsed, current);
          summaryText = merged.result.summary;
          changed = merged.result.changed;
          return changed ? merged.story : undefined;
        });
        ensureVaultUnchanged(startEpoch);
        if (!saved) throw new Error(tr("原故事已不在库中，请先到回收站确认，再重新收录。"));
        if (changed) emitLibraryUpdated(saved.id);
        return {
          title: tr("已同步云酒馆当前对话"),
          description: summaryText,
        };
      }

      const { summary, character } = await importSelection(avatar, chatFile);
      const refreshedStories = await getAllArchiveStories();
      ensureVaultUnchanged(startEpoch);
      const justImported = refreshedStories.find(s => normalizeSourceKey(s.sourcePath) === expectedKey);
      if (!summary.stories || !justImported?.session.messages.length) {
        throw new Error(tr("当前对话没有收进库中，请检查文件库和云酒馆里的对话后重试。"));
      }
      if (!character || justImported.characterId !== character.id) return unboundOutcome();
      return incompleteImport(summary) ?? {
        title: summary.characters ? tr("已将角色与当前对话收进拾忆") : tr("已将当前对话收进拾忆"),
        description: tr("已收录「{{title}}」，可在角色页或聊天工作台直接回味与总结", { title: justImported.title }),
      };
    }

    const liveJsonl = event.liveJsonl?.trim();
    if (!liveJsonl) {
      throw new Error(tr("云酒馆网页内存里没有可抢救的对话内容"));
    }
    const parsed = requireCloudChat(liveJsonl);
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
    ensureVaultUnchanged(startEpoch);
    emitLibraryUpdated();
    return {
      title: tr("已成功抢救云酒馆内存对话"),
      description: tr("已另存为本地故事「{{title}}」（共 {{floors}} 楼）", {
        title: rescueTitle,
        floors: parsed.messages.length,
      }),
    };
  });
}
