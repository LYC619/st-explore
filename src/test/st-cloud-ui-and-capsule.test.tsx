import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deleteArchiveStory, getAllArchiveStories, getAllCharacters } from '@/lib/archive-db';
import { embedCharaInPng } from '@/lib/png-writer';
import { bytesToBase64 } from '@/lib/utils';
import { setActiveVault } from '@/lib/vault/active';
import { createMemFs } from '@/lib/vault/fs';
import { createVault } from '@/lib/vault/vault-backend';
import {
  handleCloudCapsuleAction,
  resetCloudConnectionsMemoryForTest,
  saveCloudConnection,
  createSTCloudClient,
  STE_LIBRARY_UPDATED_EVENT,
  type STCloudRawRequest,
  type STCloudRawResponse,
  type STCloudTransport,
} from '@/lib/st-cloud';
import * as cloudRuntime from '@/lib/st-cloud/runtime';
import * as appRuntime from '@/lib/runtime';
import { STUpdateHint } from '@/components/workspace/STUpdateHint';
import { WritebackSection } from '@/components/workspace/WritebackSection';
import { CloudCharacterActions, CloudBoundAssetPushButton } from '@/components/tools/CloudAssetActions';
import { parsePreset } from '@/lib/preset-parser';
import * as toastHook from '@/hooks/use-toast';
import * as cloudConnections from '@/lib/st-cloud/connections';
import type { ArchiveStory } from '@/types/archive';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TINY_PNG = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='),
  c => c.charCodeAt(0),
);

function makePng(name: string): string {
  const card = {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data: { name, description: 'desc', first_mes: '开场白' },
  };
  return bytesToBase64(embedCharaInPng(TINY_PNG.buffer.slice(0) as ArrayBuffer, card));
}

describe('云酒馆胶囊桥接与故事页追更/推回真实交互', () => {
  let container: HTMLDivElement;
  let root: Root;
  let remoteChatLines: string[];
  let pushPaths: string[];
  let rejectPush: boolean;
  const toast = vi.fn<typeof toastHook.toast>();

  beforeEach(async () => {
    pushPaths = [];
    rejectPush = false;
    toast.mockClear();
    vi.spyOn(toastHook, 'useToast').mockReturnValue({ toast, toasts: [], dismiss: vi.fn() });
    resetCloudConnectionsMemoryForTest();
    setActiveVault(createVault(createMemFs()));
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    remoteChatLines = [
      JSON.stringify({ user_name: '玩家', character_name: '菲伦', chat_metadata: {} }),
      JSON.stringify({ name: '菲伦', is_user: false, mes: '早安，芙莉莲大人。', send_date: 1700000001000 }),
      JSON.stringify({ name: '玩家', is_user: true, mes: '再让我睡五分钟。', send_date: 1700000002000 }),
    ];

    const conn = await saveCloudConnection({
      id: 'conn_ui',
      name: '测试云酒馆',
      baseUrl: 'https://tavern.example.com',
    });

    const fakeTransport: STCloudTransport = {
      mode: 'companion-window',
      async request(req: STCloudRawRequest): Promise<STCloudRawResponse> {
        if (['/api/characters/merge-attributes', '/api/worldinfo/edit', '/api/presets/save'].includes(req.path)) {
          pushPaths.push(req.path);
          return { status: rejectPush ? 500 : 200, headers: {}, data: {} };
        }
        if (req.path === '/api/settings/get') {
          return {
            status: 200,
            headers: {},
            data: { settings: '{}', world_names: [], openai_setting_names: [], openai_settings: [] },
          };
        }
        if (req.path === '/api/characters/all') {
          return {
            status: 200,
            headers: {},
            data: [{ name: '菲伦', avatar: '菲伦.png', chat_size: 256, date_last_chat: 1700000002000, chat: '旅途日记' }],
          };
        }
        if (req.path === '/api/characters/export') {
          return { status: 200, headers: {}, data: makePng('菲伦') };
        }
        if (req.path === '/api/characters/chats') {
          return {
            status: 200,
            headers: {},
            data: {
              0: { file_name: '旅途日记.jsonl', file_size: 256, chat_items: remoteChatLines.length - 1 },
            },
          };
        }
        if (req.path === '/api/chats/export') {
          return { status: 200, headers: {}, data: { result: remoteChatLines.join('\n') } };
        }
        if (req.path === '/api/chats/save') {
          const body = req.body as { chat: unknown[] };
          remoteChatLines = body.chat.map(row => JSON.stringify(row));
          return { status: 200, headers: {}, data: { result: 'ok' } };
        }
        return { status: 404, headers: {}, data: {} };
      },
    };

    vi.spyOn(cloudRuntime, 'resolveCloudClient').mockImplementation(async () => ({
      connection: conn,
      client: createSTCloudClient({ connectionId: conn.id, transport: fakeTransport }),
      companion: {
        open: true,
        connectionId: conn.id,
        origin: 'https://tavern.example.com',
        ready: true,
        generating: false,
        currentAvatar: '菲伦.png',
        currentCharacterName: '菲伦',
        currentChat: '旅途日记',
        currentFloors: remoteChatLines.length - 1,
      },
    }));
    vi.spyOn(cloudRuntime, 'getCloudCompanionStatus').mockResolvedValue({
      open: true,
      connectionId: conn.id,
      origin: 'https://tavern.example.com',
      ready: true,
      generating: false,
      currentAvatar: '菲伦.png',
      currentCharacterName: '菲伦',
      currentChat: '旅途日记',
      currentFloors: 2,
    });
    vi.spyOn(appRuntime, 'detectRuntime').mockReturnValue('tauri');
    vi.spyOn(appRuntime, 'isTauri').mockReturnValue(true);
    vi.spyOn(cloudRuntime, 'reloadCloudCompanionIfOpen').mockResolvedValue(true);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setActiveVault(null);
  });

  it.each(['character', 'worldbook', 'preset'] as const)('%s push succeeds even if companion refresh rejects', async kind => {
    vi.mocked(cloudRuntime.reloadCloudCompanionIfOpen).mockRejectedValue(new Error('window closed'));
    const { connection } = await cloudRuntime.resolveCloudClient('conn_ui');
    vi.spyOn(cloudConnections, 'getCloudConnectionById').mockResolvedValue(connection);
    const invoke = vi.fn(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'cloud_tavern_status') return { open: true, connectionId: 'conn_ui', origin: 'https://tavern.example.com' };
      if (typeof args === 'object' && args && 'action' in args && args.action === 'status') return { ready: true };
      throw new Error('window closed');
    });
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke });
    if (kind === 'character') {
      await handleCloudCapsuleAction({ connectionId: 'conn_ui', action: 'pull-current-chat', avatar: '菲伦.png', characterName: '菲伦', chatFile: '旅途日记' });
      const character = (await getAllCharacters())[0];
      await act(async () => root.render(<CloudCharacterActions character={character} />));
    } else {
      const sourcePath = `st-cloud://conn_ui/${kind === 'worldbook' ? 'worlds' : 'OpenAI Settings'}/synthetic.json`;
      await act(async () => root.render(<CloudBoundAssetPushButton sourcePath={sourcePath} kind={kind}
        worldbook={{ entries: {} }} preset={parsePreset({ prompts: [], prompt_order: [] })} fallbackName="synthetic" />));
    }
    const push = Array.from(container.querySelectorAll('button')).find(button => button.textContent?.includes('推回云端'))!;
    await act(async () => push.click());
    expect(pushPaths).toHaveLength(1);
    expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({ title: expect.stringContaining('已推回'), description: expect.stringContaining('刷新失败') }));
    expect(toast.mock.lastCall?.[0].variant).not.toBe('destructive');
    expect(push).not.toBeDisabled();
    if (kind !== 'character') expect(invoke).toHaveBeenCalledWith('cloud_tavern_command', expect.objectContaining({ action: 'refresh-assets' }), undefined);

    rejectPush = true;
    await act(async () => push.click());
    expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({ title: expect.stringContaining('失败'), variant: 'destructive' }));
  });

  it('keeps chat backup history and shows only the refresh-failure guidance after a successful push', async () => {
    await handleCloudCapsuleAction({ connectionId: 'conn_ui', action: 'pull-current-chat', avatar: '菲伦.png', characterName: '菲伦', chatFile: '旅途日记' });
    let story = (await getAllArchiveStories())[0];
    vi.mocked(cloudRuntime.reloadCloudCompanionIfOpen).mockRejectedValue(new Error('window closed'));
    await act(async () => root.render(<WritebackSection story={story} onStoryUpdate={update => { story = update(story); }} />));
    const button = (label: string) => Array.from(document.querySelectorAll('button')).find(item => item.textContent === label)!;
    await act(async () => button('推回云端并实测').click());
    await act(async () => button('确认写回').click());
    expect(story.writebacks?.[0].backupFile).toBeTruthy();
    const notification = toast.mock.lastCall?.[0];
    expect(notification?.title).toBe('已推回云酒馆');
    expect(notification?.description).toContain('刷新失败');
    expect(notification?.description).not.toContain('若实机窗口');
  });

  const chatEvent = { connectionId: 'conn_ui', action: 'pull-current-chat', avatar: '菲伦.png', chatFile: '旅途日记' } as const;

  async function shareClient() {
    const context = await cloudRuntime.resolveCloudClient(chatEvent.connectionId);
    vi.mocked(cloudRuntime.resolveCloudClient).mockResolvedValue(context);
    return context.client;
  }

  it('空对话、仅有开头的抢救内容和不完整的追更都不能写入故事', async () => {
    const valid = [...remoteChatLines];
    remoteChatLines = [];
    await expect(handleCloudCapsuleAction(chatEvent)).rejects.toThrow('楼层');
    await expect(handleCloudCapsuleAction({ ...chatEvent, action: 'rescue-live-chat', liveJsonl: valid[0] })).rejects.toThrow('楼层');
    expect(await getAllArchiveStories()).toHaveLength(0);
    expect(await getAllCharacters()).toHaveLength(0);
    remoteChatLines = valid;
    await handleCloudCapsuleAction(chatEvent);
    remoteChatLines = [valid[0], '{', valid[2]];
    await expect(handleCloudCapsuleAction(chatEvent)).rejects.toThrow('楼层');
    expect((await getAllArchiveStories())[0].session.messages).toHaveLength(2);
  });

  it.each(['pull-current-chat', 'pull-current-character'] as const)('%s 遇到无法解析的卡片时保留对话并明确提示未绑定', async action => {
    const client = await shareClient();
    vi.spyOn(client, 'fetchCharacterPngBase64').mockResolvedValue(bytesToBase64(TINY_PNG));
    const outcome = await handleCloudCapsuleAction({ ...chatEvent, action });
    expect(outcome.partial).toBe(true);
    expect(outcome.description).toContain('未绑定的暂存记录');
    expect(await getAllCharacters()).toHaveLength(0);
    const stories = await getAllArchiveStories();
    expect(stories).toHaveLength(1);
    expect(stories[0].characterId).toBeFalsy();
    expect(stories[0].session.messages).toHaveLength(2);
  });

  it('已有角色的新对话即使还不在列表中也保留多本世界书和待补关联', async () => {
    const client = await shareClient();
    await handleCloudCapsuleAction(chatEvent);
    const overview = await client.fetchOverview();
    vi.spyOn(client, 'fetchOverview').mockResolvedValue({ ...overview, worldNames: ['WB', 'WB2'] });
    vi.spyOn(client, 'fetchWorldbookText').mockResolvedValue(JSON.stringify({ entries: {} }));
    const png = vi.spyOn(client, 'fetchCharacterPngBase64');
    remoteChatLines[0] = JSON.stringify({ chat_metadata: { world_info: ['WB', 'WB2', 'missing'] } });
    const outcome = await handleCloudCapsuleAction({ ...chatEvent, chatFile: 'second.jsonl' });
    expect(png).not.toHaveBeenCalled();
    expect(outcome.partial).toBe(true);
    expect(outcome.title).toContain('对话已保存');
    expect(outcome.description).toContain('1 处世界书');
    expect(outcome.description).not.toContain('0 项');
    expect(outcome.description).toContain('收录当前角色与世界书');
    const stories = await getAllArchiveStories();
    expect(stories).toHaveLength(2);
    const second = stories.find(story => story.sourcePath?.endsWith('/second.jsonl'))!;
    expect(second.characterId).toBe((await getAllCharacters())[0].id);
    expect(second.assets?.filter(ref => ref.relations?.includes('chat'))).toHaveLength(2);
    expect(second.unresolvedAssets).toMatchObject([{ name: 'missing', relation: 'chat' }]);
  });

  it('收录角色时只有一篇对话读不到，不提示缺少世界书', async () => {
    remoteChatLines = [remoteChatLines[0]];
    const outcome = await handleCloudCapsuleAction({ ...chatEvent, action: 'pull-current-character' });
    expect(outcome.partial).toBe(true);
    expect(outcome.description).toContain('1 项');
    expect(outcome.description).not.toContain('0 处');
    expect(await getAllCharacters()).toHaveLength(1);
    expect(await getAllArchiveStories()).toHaveLength(0);
  });

  it('重复收录没有改动时不触发刷新，合并新楼层后只通知一次对应故事', async () => {
    await handleCloudCapsuleAction(chatEvent);
    const [story] = await getAllArchiveStories();
    const updated = vi.fn();
    window.addEventListener(STE_LIBRARY_UPDATED_EVENT, updated);
    try {
      await handleCloudCapsuleAction(chatEvent);
      expect(updated).not.toHaveBeenCalled();
      remoteChatLines.push(JSON.stringify({ name: 'User', is_user: true, mes: 'New', send_date: 1700000003000 }));
      await handleCloudCapsuleAction(chatEvent);
      expect(updated).toHaveBeenCalledTimes(1);
      expect(updated.mock.calls[0][0].detail.storyId).toBe(story.id);
      await handleCloudCapsuleAction(chatEvent);
      expect(updated).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener(STE_LIBRARY_UPDATED_EVENT, updated);
    }
  });

  it('拉取中移入回收站的故事不报成功，也不重建副本', async () => {
    const client = await shareClient();
    await handleCloudCapsuleAction(chatEvent);
    const [story] = await getAllArchiveStories();
    const fetchChat = client.fetchChatJsonl.bind(client);
    vi.spyOn(client, 'fetchChatJsonl').mockImplementationOnce(async (...args) => {
      await deleteArchiveStory(story.id, { deleteFiles: false });
      remoteChatLines.push(JSON.stringify({ is_user: true, mes: 'extra' }));
      return fetchChat(...args);
    });
    await expect(handleCloudCapsuleAction(chatEvent)).rejects.toThrow('回收站');
    expect(await getAllArchiveStories()).toHaveLength(0);
  });

  it('拉取中切换库不会把收录写入新的库', async () => {
    const client = await shareClient();
    vi.spyOn(client, 'fetchChatJsonl').mockImplementationOnce(async () => {
      setActiveVault(createVault(createMemFs()));
      return remoteChatLines.join('\n');
    });
    await expect(handleCloudCapsuleAction(chatEvent)).rejects.toThrow('切换');
    expect(await getAllArchiveStories()).toHaveLength(0);
    expect(await getAllCharacters()).toHaveLength(0);
  });

  it('胶囊动作可一键收录当前对话并在断网时将网页内存对话抢救入库', async () => {
    const pullRes = await handleCloudCapsuleAction({
      connectionId: 'conn_ui',
      action: 'pull-current-chat',
      avatar: '菲伦.png',
      characterName: '菲伦',
      chatFile: '旅途日记',
    });
    expect(pullRes.title).toContain('收进拾忆');
    expect(await getAllCharacters()).toHaveLength(1);
    const stories = await getAllArchiveStories();
    expect(stories).toHaveLength(1);
    expect(stories[0].sourcePath).toBe('st-cloud://conn_ui/chats/菲伦/旅途日记.jsonl');

    // 云端多聊一楼后再次点胶囊「收进拾忆」，增量合入原故事而不产生重复副本
    remoteChatLines.push(JSON.stringify({ name: '菲伦', is_user: false, mes: '已经中午了哦。', send_date: 1700000009000 }));
    await handleCloudCapsuleAction({
      connectionId: 'conn_ui',
      action: 'pull-current-chat',
      avatar: '菲伦.png',
      characterName: '菲伦',
      chatFile: '旅途日记',
    });
    const afterMerge = await getAllArchiveStories();
    expect(afterMerge).toHaveLength(1);
    expect(afterMerge[0].session.messages).toHaveLength(3);

    // 模拟断网抢救内存对话：另存为独立抢救故事
    const liveJsonl = [
      JSON.stringify({ user_name: '玩家', character_name: '菲伦', chat_metadata: {} }),
      JSON.stringify({ name: '菲伦', is_user: false, mes: '这段还没来得及存上云端！', send_date: 1700000020000 }),
    ].join('\n');
    const rescueRes = await handleCloudCapsuleAction({
      connectionId: 'conn_ui',
      action: 'rescue-live-chat',
      avatar: '菲伦.png',
      characterName: '菲伦',
      chatFile: '旅途日记',
      liveJsonl,
    });
    expect(rescueRes.title).toContain('抢救');
    expect(await getAllArchiveStories()).toHaveLength(2);
  });

  it('STUpdateHint 与 WritebackSection 在真实 DOM 下完成云端追更与新楼层防冲掉合并', async () => {
    await handleCloudCapsuleAction({
      connectionId: 'conn_ui',
      action: 'pull-current-chat',
      avatar: '菲伦.png',
      characterName: '菲伦',
      chatFile: '旅途日记',
    });
    const { getArchiveStory } = await import('@/lib/archive-db');
    const list = await getAllArchiveStories();
    let currentStory: ArchiveStory = (await getArchiveStory(list[0].id))!;

    // 云端新增第 3 楼
    remoteChatLines.push(JSON.stringify({ name: '菲伦', is_user: false, mes: '新冒出来的第三楼剧情', send_date: 1700000015000 }));

    const applyUpdate = (fn: (cur: ArchiveStory) => ArchiveStory) => {
      currentStory = fn(currentStory);
    };

    await act(async () => {
      root.render(
        <div>
          <STUpdateHint story={currentStory} onStoryUpdate={applyUpdate} />
          <WritebackSection story={currentStory} onStoryUpdate={applyUpdate} />
        </div>,
      );
    });
    await act(async () => { await new Promise(r => setTimeout(r, 40)); });

    expect(container.textContent).toContain('云酒馆有更新');
    const buttons = [...container.querySelectorAll('button')];
    const importUpdateBtn = buttons.find(b => b.textContent?.includes('导入更新'));
    expect(importUpdateBtn).toBeTruthy();

    await act(async () => { importUpdateBtn!.click(); });
    await act(async () => { await new Promise(r => setTimeout(r, 40)); });
    expect(currentStory.session.messages).toHaveLength(3);
    expect(currentStory.session.messages[2].content).toBe('新冒出来的第三楼剧情');
  });

  it('胶囊收录当前对话只拉目标对话、触发列表刷新事件，且桌面打开伴侣窗会带上已存账密', async () => {
    const exportedFiles: string[] = [];
    const conn = {
      id: 'conn_fast',
      name: '带账密云酒馆',
      baseUrl: 'https://fast.example.com',
      accountHandle: 'frieren',
      keepAlive: true,
      createdAt: 1,
      updatedAt: 1,
    };
    vi.spyOn(cloudConnections, 'getCloudCredentials').mockResolvedValue({
      basicUsername: 'proxyUser',
      basicPassword: 'proxyPass',
      accountPassword: 'stPassword',
    });
    const fastClient = createSTCloudClient({
      connectionId: conn.id,
      transport: {
        mode: 'companion-window',
        async request(req) {
          if (req.path === '/api/settings/get') {
            return { status: 200, headers: {}, data: { settings: '{}', world_names: [], openai_setting_names: [], openai_settings: [] } };
          }
          if (req.path === '/api/characters/all') {
            return { status: 200, headers: {}, data: [{ name: '菲伦', avatar: '菲伦.png', chat_size: 256, date_last_chat: 1700000002000 }] };
          }
          if (req.path === '/api/characters/export') {
            return { status: 200, headers: {}, data: makePng('菲伦') };
          }
          if (req.path === '/api/characters/chats') {
            return {
              status: 200,
              headers: {},
              data: [
                { file_name: '旅途日记.jsonl', file_size: 256, chat_items: 2 },
                { file_name: '无关旧聊天.jsonl', file_size: 512, chat_items: 20 },
              ],
            };
          }
          if (req.path === '/api/chats/export') {
            const body = req.body as { file?: string };
            if (body?.file) exportedFiles.push(body.file);
            return { status: 200, headers: {}, data: { result: remoteChatLines.join('\n') } };
          }
          return { status: 404, headers: {}, data: {} };
        },
      },
    });
    vi.spyOn(cloudRuntime, 'resolveCloudClient').mockResolvedValue({
      connection: conn,
      client: fastClient,
      companion: {
        open: true,
        connectionId: conn.id,
        origin: 'https://fast.example.com',
        ready: true,
        generating: false,
        currentAvatar: '菲伦.png',
        currentCharacterName: '菲伦',
        currentChat: '旅途日记',
        currentFloors: 2,
      },
    });

    let updatedEvents = 0;
    const onUpdated = () => { updatedEvents += 1; };
    window.addEventListener(STE_LIBRARY_UPDATED_EVENT, onUpdated);
    try {
      await handleCloudCapsuleAction({
        connectionId: conn.id,
        action: 'pull-current-chat',
        avatar: '菲伦.png',
        characterName: '菲伦',
        chatFile: '旅途日记',
      });
    } finally {
      window.removeEventListener(STE_LIBRARY_UPDATED_EVENT, onUpdated);
    }

    expect(exportedFiles).toEqual(['旅途日记.jsonl']);
    expect(updatedEvents).toBe(1);
    expect(await getAllArchiveStories()).toHaveLength(1);

    // 验证桌面端打开伴侣窗时传入已保存的 Basic Auth 与酒馆账密
    vi.spyOn(appRuntime, 'isTauri').mockReturnValue(true);
    vi.spyOn(appRuntime, 'isCapacitor').mockReturnValue(false);
    const invokeSpy = vi.fn(async (cmd: string) => {
      if (cmd === 'cloud_tavern_open' || cmd === 'cloud_tavern_status') {
        return { open: true, connectionId: conn.id, origin: 'https://fast.example.com' };
      }
      if (cmd === 'cloud_tavern_command') return { ready: true };
      return null;
    });
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke: invokeSpy });
    await cloudRuntime.openCloudCompanionWindow(conn);
    expect(invokeSpy).toHaveBeenCalledWith(
      'cloud_tavern_open',
      expect.objectContaining({
        options: expect.objectContaining({
          connectionId: conn.id,
          basicUsername: 'proxyUser',
          basicPassword: 'proxyPass',
          accountHandle: 'frieren',
          accountPassword: 'stPassword',
        }),
      }),
      undefined,
    );
  });
});
