import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAllCharacters, getAllArchiveStories } from '@/lib/archive-db';
import { embedCharaInPng } from '@/lib/png-writer';
import { bytesToBase64 } from '@/lib/utils';
import { setActiveVault } from '@/lib/vault/active';
import { createAllImportPicks } from '@/lib/vault/st-import-presentation';
import { createMemFs } from '@/lib/vault/fs';
import { createVault } from '@/lib/vault/vault-backend';
import { performWriteback, restoreBackup } from '@/lib/vault/st-writeback';
import { getCurrentRepo } from '@/lib/repo';
import type { WorldBookItem } from '@/types/worldbook';
import type { PresetItem } from '@/types/preset';
import {
  getCloudCredentials,
  loadCloudConnections,
  removeCloudConnection,
  resetCloudConnectionsMemoryForTest,
  saveCloudConnection,
} from '@/lib/st-cloud/connections';
import { createSTCloudClient } from '@/lib/st-cloud/protocol';
import {
  buildCloudSourcePath,
  formatSTSourcePath,
  parseCloudSourcePath,
  validateCloudBaseUrl,
} from '@/lib/st-cloud/source-path';
import {
  buildInitialScanFromOverview,
  checkCloudStoryUpdate,
  createCloudWritebackIO,
  pullAndImportFromCloud,
} from '@/lib/st-cloud/sync-import';
import type { STCloudRawRequest, STCloudRawResponse, STCloudTransport } from '@/lib/st-cloud/types';

// 1x1 透明 PNG
const TINY_PNG_BYTES = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='),
  c => c.charCodeAt(0),
);

function makeCardPngBase64(name: string, primaryWorld?: string): string {
  const card = {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data: {
      name,
      description: `${name} 的人设描述`,
      personality: '冷静聪慧',
      scenario: '图书馆夜晚',
      first_mes: '你好，这么晚还在看书？',
      mes_example: '',
      alternate_greetings: ['备选开场白一'],
      extensions: primaryWorld ? { world: primaryWorld } : {},
    },
  };
  return bytesToBase64(embedCharaInPng(TINY_PNG_BYTES.buffer.slice(0) as ArrayBuffer, card));
}

function makeFakeCloudServer() {
  let csrfGeneration = 1;
  let forceNextShield = false;
  let forceNextWake503 = false;
  const savedChats = new Map<string, string>();
  const mergedCards: Record<string, unknown>[] = [];
  const savedWorlds = new Map<string, unknown>();
  const savedPresets = new Map<string, unknown>();

  const hermioneChat = [
    JSON.stringify({ user_name: '旅行者', character_name: '赫敏', chat_metadata: { world_info: '霍格沃茨纪事' } }),
    JSON.stringify({ name: '赫敏', is_user: false, mes: '你好，这么晚还在看书？', send_date: 1700000001000 }),
    JSON.stringify({ name: '旅行者', is_user: true, mes: '在查一段古代魔纹。', send_date: 1700000005000 }),
  ].join('\n');
  savedChats.set('赫敏.png::2026-11-26@20h00m.jsonl', hermioneChat);

  const transport: STCloudTransport = {
    mode: 'direct-http',
    async request(req: STCloudRawRequest): Promise<STCloudRawResponse> {
      if (forceNextShield) {
        forceNextShield = false;
        return {
          status: 403,
          headers: { 'cf-mitigated': 'challenge' },
          data: '<html>Just a moment...</html>',
          text: '<html>Just a moment...</html>',
        };
      }
      if (forceNextWake503) {
        forceNextWake503 = false;
        return { status: 503, headers: {}, data: 'Container waking up' };
      }
      if (req.path === '/csrf-token') {
        return { status: 200, headers: {}, data: { token: `csrf-v${csrfGeneration}` } };
      }
      if (req.path === '/api/users/login') {
        return { status: 200, headers: {}, data: { handle: (req.body as { handle?: string })?.handle } };
      }

      const sentCsrf = req.headers?.['X-CSRF-Token'];
      if (sentCsrf !== `csrf-v${csrfGeneration}`) {
        return { status: 403, headers: {}, data: 'ForbiddenError: Invalid CSRF token' };
      }

      if (req.path === '/version') {
        return { status: 200, headers: {}, data: { pkgVersion: '1.18.0' } };
      }
      if (req.path === '/api/settings/get') {
        const settingsObj = {
          api_key_openai: 'sk-SUPER-SECRET-NEVER-KEEP',
          extension_settings: {
            regex: [{ id: 'r1', scriptName: '去思维链', findRegex: '<think>[\\s\\S]*?</think>', replaceString: '' }],
          },
          world_info_settings: {
            world_info: {
              globalSelect: ['魔法通识'],
              charLore: [{ name: '赫敏', extraBooks: ['霍格沃茨纪事'] }],
            },
          },
          main_api: 'openai',
          oai_settings: {
            chat_completion_source: 'custom',
            custom_url: 'https://llm.example.com/v1',
            custom_model: 'claude-3-7-sonnet',
            api_key_custom: 'sk-HIDDEN',
          },
        };
        return {
          status: 200,
          headers: {},
          data: {
            settings: JSON.stringify(settingsObj),
            world_names: ['魔法通识', '霍格沃茨纪事'],
            openai_setting_names: ['剧场文风预设'],
            openai_settings: [JSON.stringify({ prompts: [{ identifier: 'main', name: '主提示', role: 'system', content: '保持剧场感' }], prompt_order: [] })],
          },
        };
      }
      if (req.path === '/api/characters/all') {
        return {
          status: 200,
          headers: {},
          data: [
            { name: '赫敏', avatar: '赫敏.png', chat_size: 512, date_last_chat: 1700000005000, chat: '2026-11-26@20h00m' },
          ],
        };
      }
      if (req.path === '/api/characters/chats') {
        const avatar = (req.body as { avatar_url: string }).avatar_url;
        const entries: Record<string, unknown> = {};
        let idx = 0;
        for (const [key, content] of savedChats.entries()) {
          if (!key.startsWith(`${avatar}::`)) continue;
          const fileName = key.slice(`${avatar}::`.length);
          const floors = content.split('\n').filter(Boolean).length - 1;
          // 刻意模拟原版 ST 返回数字键对象字典而非数组
          entries[String(idx++)] = {
            file_name: fileName,
            file_size: `${(content.length / 1024).toFixed(1)} KB`,
            chat_items: floors,
            last_mes: 1700000005000,
          };
        }
        return { status: 200, headers: {}, data: entries };
      }
      if (req.path === '/api/characters/export') {
        const avatar = (req.body as { avatar_url: string }).avatar_url;
        return { status: 200, headers: {}, data: makeCardPngBase64(avatar.replace(/\.png$/i, ''), '魔法通识') };
      }
      if (req.path === '/api/chats/export') {
        const { avatar_url, file } = req.body as { avatar_url: string; file: string };
        const found = savedChats.get(`${avatar_url}::${file}`);
        if (!found) return { status: 404, headers: {}, data: { message: 'Not found' } };
        return { status: 200, headers: {}, data: { result: found } };
      }
      if (req.path === '/api/worldinfo/get') {
        const name = (req.body as { name: string }).name;
        return {
          status: 200,
          headers: {},
          data: {
            entries: {
              0: { uid: 0, key: [name], comment: `${name}词条`, content: `${name}的设定正文`, constant: true, enabled: true },
            },
          },
        };
      }
      if (req.path === '/api/chats/save') {
        const { avatar_url, file_name, chat } = req.body as { avatar_url: string; file_name: string; chat: unknown[] };
        savedChats.set(`${avatar_url}::${file_name}.jsonl`, chat.map(r => JSON.stringify(r)).join('\n'));
        return { status: 200, headers: {}, data: { result: 'ok' } };
      }
      if (req.path === '/api/characters/merge-attributes') {
        mergedCards.push(req.body as Record<string, unknown>);
        return { status: 200, headers: {}, data: { ok: true } };
      }
      if (req.path === '/api/worldinfo/edit') {
        const { name, data } = req.body as { name: string; data: unknown };
        savedWorlds.set(name, data);
        return { status: 200, headers: {}, data: { ok: true } };
      }
      if (req.path === '/api/presets/save') {
        const { name, preset } = req.body as { name: string; preset: unknown };
        savedPresets.set(name, preset);
        return { status: 200, headers: {}, data: { name } };
      }
      return { status: 404, headers: {}, data: {} };
    },
  };

  return {
    transport,
    bumpContainerRestart: () => { csrfGeneration += 1; },
    triggerShieldOnce: () => { forceNextShield = true; },
    triggerWake503Once: () => { forceNextWake503 = true; },
    appendRemoteFloor: (mes: string) => {
      const key = '赫敏.png::2026-11-26@20h00m.jsonl';
      const cur = savedChats.get(key)!;
      savedChats.set(key, `${cur}\n${JSON.stringify({ name: '赫敏', is_user: false, mes, send_date: 1700000010000 })}`);
    },
    getSavedChat: () => savedChats.get('赫敏.png::2026-11-26@20h00m.jsonl')!,
    mergedCards,
    savedWorlds,
    savedPresets,
  };
}

describe('st-cloud 连接管理、原版协议直连与增量追更/推回', () => {
  beforeEach(() => {
    resetCloudConnectionsMemoryForTest();
    setActiveVault(createVault(createMemFs()));
  });

  afterEach(() => {
    setActiveVault(null);
  });

  it('校验网址安全边界并解耦连接 ID 与域名变更', async () => {
    expect(validateCloudBaseUrl('ftp://bad.example.com').ok).toBe(false);
    expect(validateCloudBaseUrl('https://user:secret@st.example.com').ok).toBe(false);
    const valid = validateCloudBaseUrl('https://my-st.zeabur.app///');
    expect(valid).toEqual({ ok: true, baseUrl: 'https://my-st.zeabur.app', origin: 'https://my-st.zeabur.app' });

    const conn = await saveCloudConnection({
      id: 'conn_zeabur',
      name: '我的云酒馆',
      baseUrl: 'https://old-domain.zeabur.app/',
      accountHandle: 'alice',
      credentials: { basicUsername: 'admin', basicPassword: 'pw1', accountPassword: 'pw2' },
    });
    expect(conn.baseUrl).toBe('https://old-domain.zeabur.app');
    expect((await getCloudCredentials(conn.id)).basicPassword).toBe('pw1');

    const sourcePath = buildCloudSourcePath(conn.id, 'chats/赫敏/2026-11-26@20h00m.jsonl');
    expect(parseCloudSourcePath(sourcePath)).toMatchObject({
      connectionId: 'conn_zeabur',
      kind: 'chat',
      avatar: '赫敏.png',
      chatFile: '2026-11-26@20h00m.jsonl',
    });
    expect(formatSTSourcePath(sourcePath, [conn])).toContain('我的云酒馆');

    // 换域名后原 sourcePath 依然定位到同一连接
    await saveCloudConnection({ id: 'conn_zeabur', name: '我的云酒馆', baseUrl: 'https://new-domain.example.com' });
    const loaded = await loadCloudConnections();
    expect(loaded.connections[0].baseUrl).toBe('https://new-domain.example.com');
    expect(parseCloudSourcePath(sourcePath)?.connectionId).toBe(loaded.connections[0].id);

    await removeCloudConnection('conn_zeabur');
    expect((await getCloudCredentials('conn_zeabur')).basicPassword).toBeUndefined();
  });

  it('容器休眠重置 CSRF 令牌后自动透明重握手，并把真人盾与唤醒中转成玩家人话提示', async () => {
    const server = makeFakeCloudServer();
    const client = createSTCloudClient({
      connectionId: 'conn_1',
      transport: server.transport,
      accountHandle: 'player',
      accountPassword: 'secret',
    });

    expect(await client.probe()).toEqual({ version: '1.18.0' });

    // 模拟容器休眠重启导致旧 CSRF 令牌失效（返回 403），客户端应静默重登重试成功
    server.bumpContainerRestart();
    const overview = await client.fetchOverview();
    expect(overview.characters).toHaveLength(1);
    // 确保密钥已被彻底剥离，不落入快照
    expect(overview.sanitizedSettingsText).not.toContain('sk-SUPER-SECRET');
    expect(overview.sanitizedSettingsText).not.toContain('sk-HIDDEN');

    server.triggerShieldOnce();
    await expect(client.probe()).rejects.toMatchObject({
      code: 'cloudflare-shield',
      needsCompanionWindow: true,
    });

    server.triggerWake503Once();
    await expect(client.probe()).rejects.toMatchObject({
      code: 'container-waking',
      needsCompanionWindow: true,
    });
  });

  it('打通两阶段限流入库、五类世界书关系恢复、轻量追更与带冲突保护的备份推回', async () => {
    const server = makeFakeCloudServer();
    const client = createSTCloudClient({ connectionId: 'conn_cloud', transport: server.transport });

    const overview = await client.fetchOverview();
    const initialScan = buildInitialScanFromOverview(overview);
    const picks = createAllImportPicks(initialScan);

    const summary = await pullAndImportFromCloud(client, overview, picks);
    expect(summary.characters).toBe(1);
    expect(summary.stories).toBe(1);
    expect(summary.worldbooks).toBe(2);
    expect(summary.presets).toBe(1);
    expect(summary.regexes).toBe(1);

    const chars = await getAllCharacters();
    const stories = await getAllArchiveStories();
    expect(chars[0].sourcePath).toBe('st-cloud://conn_cloud/characters/赫敏.png');
    expect(chars[0].assets?.some(a => a.relations?.includes('primary'))).toBe(true);
    expect(chars[0].assets?.some(a => a.relations?.includes('extra'))).toBe(true);

    const story = stories[0];
    expect(story.sourcePath).toBe('st-cloud://conn_cloud/chats/赫敏/2026-11-26@20h00m.jsonl');
    expect(story.session.messages).toHaveLength(2);
    expect(story.assets?.some(a => a.relations?.includes('chat'))).toBe(true);

    const wbs = await getCurrentRepo<WorldBookItem>('worldbooks').list();
    expect(wbs.find(w => w.title === '魔法通识')?.stGlobal).toBe(true);
    const presets = await getCurrentRepo<PresetItem>('presets').list();
    expect(presets[0].sourcePath).toBe('st-cloud://conn_cloud/OpenAI Settings/剧场文风预设.json');

    // 云端新增一楼后，轻量检测（读对象字典的 chat_items）立即发现多了 1 楼
    expect((await checkCloudStoryUpdate(client, story))?.hasUpdate).toBe(false);
    server.appendRemoteFloor('你看，这行卢恩字母会发光！');
    const updateStatus = await checkCloudStoryUpdate(client, story);
    expect(updateStatus).toEqual({ stFloors: 3, steFloors: 2, extraFloors: 1, hasUpdate: true });

    // 尚未拉取合并云端第 3 楼时直接推回，应触发防冲掉拦截
    const vaultFs = createMemFs();
    const guardedIO = createCloudWritebackIO(client, {
      characterName: '赫敏',
      localKnownFloors: story.session.messages.length,
    });
    await expect(performWriteback(vaultFs, guardedIO, story)).rejects.toMatchObject({
      code: 'remote-ahead',
      remoteFloors: 3,
      localFloors: 2,
    });

    // 用户确认覆盖（或已同步最新楼层）后推回，自动将云端原版存入 .ste/写回备份/ 并支持后悔药恢复
    let reloaded = '';
    const confirmedIO = createCloudWritebackIO(client, {
      characterName: '赫敏',
      localKnownFloors: story.session.messages.length,
      allowOverwriteRemoteAhead: true,
      onAfterWrite: async (avatar, chatFile) => { reloaded = `${avatar}:${chatFile}`; },
    });
    const editedStory = {
      ...story,
      session: {
        ...story.session,
        messages: story.session.messages.map((m, i) => (
          i === 1
            ? { ...m, content: '精修后的第二楼台词', rawData: { ...m.rawData, mes: '精修后的第二楼台词' } }
            : m
        )),
      },
    };
    const outcome = await performWriteback(vaultFs, confirmedIO, editedStory);
    expect(outcome.backedUp).toBe(true);
    expect(reloaded).toBe('赫敏.png:2026-11-26@20h00m.jsonl');
    expect(server.getSavedChat()).toContain('精修后的第二楼台词');

    // 从本地备份恢复到云端
    const backupFile = outcome.story.writebacks![0].backupFile!;
    await restoreBackup(vaultFs, confirmedIO, outcome.story, backupFile);
    expect(server.getSavedChat()).toContain('你看，这行卢恩字母会发光！');

    const push = vi.spyOn(client, 'pushChatJsonl');
    const closedWindow = createCloudWritebackIO(client, { characterName: '赫敏', localKnownFloors: 2, allowOverwriteRemoteAhead: true,
      onAfterWrite: async () => { throw new Error('window closed'); } });
    const pushed = await performWriteback(vaultFs, closedWindow, editedStory);
    expect(push).toHaveBeenCalledTimes(1);
    expect(pushed.warning).toContain('刷新失败');
    expect(await vaultFs.readText(pushed.story.writebacks![0].backupFile!)).toContain('卢恩字母');
    const recovered = await restoreBackup(vaultFs, closedWindow, pushed.story, pushed.story.writebacks![0].backupFile!);
    expect(push).toHaveBeenCalledTimes(2);
    expect(recovered.warning).toContain('刷新失败');
    expect(await vaultFs.readText(recovered.protection!.backupFile!)).toContain('精修后的第二楼台词');
    expect(server.getSavedChat()).toContain('卢恩字母');

    // 角色人设、世界书与预设推回
    await client.pushCharacterCard('赫敏.png', chars[0].card);
    expect(server.mergedCards).toHaveLength(1);
    await client.pushWorldbook('魔法通识', wbs[0].worldbook);
    expect(server.savedWorlds.has('魔法通识')).toBe(true);
    await client.pushPreset('剧场文风预设', presets[0].preset);
    expect(server.savedPresets.has('剧场文风预设')).toBe(true);
  });

  it('classifies redirect scope and bound scope errors instead of collapsing them to offline', async () => {
    const redirectClient = createSTCloudClient({
      connectionId: 'conn_redirect',
      transport: {
        mode: 'direct-http',
        async request() {
          throw new Error('STE_CLOUD_REDIRECT_SCOPE:云酒馆重定向超出允许范围或次数过多: https://sso.example.com/login');
        },
      },
    });
    await expect(redirectClient.probe()).rejects.toMatchObject({
      code: 'auth-required',
      needsCompanionWindow: true,
    });

    const scopeClient = createSTCloudClient({
      connectionId: 'conn_scope',
      transport: {
        mode: 'direct-http',
        async request() {
          throw new Error('STE_CLOUD_SCOPE:该连接已绑定另一个云酒馆地址，请先重置连接会话');
        },
      },
    });
    await expect(scopeClient.probe()).rejects.toMatchObject({
      code: 'invalid-url',
      needsCompanionWindow: false,
    });
  });
});
