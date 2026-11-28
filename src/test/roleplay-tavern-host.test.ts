import { afterEach, describe, expect, it, vi } from 'vitest';
import { Blob as NodeBlob } from 'node:buffer';
import {
  buildBranchFromSession, buildCharacterFromCard, buildStoryFromSession, getArchiveStory, getCharacter,
  getRoleplayPreferences, saveArchiveStory, saveCharacter, saveLibraryTagPreferences, saveRoleplayPreferences,
  updateArchiveStory, updateCharacter,
} from '@/lib/archive-db';
import { createTavernHost } from '@/lib/roleplay/tavern-host';
import { createMemFs } from '@/lib/vault/fs';
import { createVault } from '@/lib/vault/vault-backend';
import { getActiveVault, setActiveVault } from '@/lib/vault/active';
import { persistProfiles } from '@/components/ai-tools/api-profiles';
import { getCurrentRepo } from '@/lib/repo';
import { parseWorldBook, type WorldBookItem } from '@/types/worldbook';
import { parsePreset } from '@/lib/preset-parser';
import type { PresetItem } from '@/types/preset';
import type { ArchiveCharacter, ArchiveStory } from '@/types/archive';
import type { RegexCollectionItem } from '@/types/regex';
import { extractCharacterFromPngBuffer } from '@/lib/png-parser';
import { base64ToBytes } from '@/lib/utils';
import { createWorldbookVersions } from '@/lib/roleplay/worldbook-versions';
import { createRuntimeStore } from '@/lib/roleplay/runtime-store';
import { sourceRefs } from '@/lib/roleplay/fingerprint';
import * as liveChat from '@/lib/roleplay/live-chat';
import { avatarKey, chatKey } from '@/lib/roleplay/catalog';
import { assertStoryIdle } from '@/lib/story-activity';
import { importEmbeddedAssets } from '@/lib/card-embedded-assets';
import { stScriptToRule } from '@/lib/st-regex-interop';
import { filterEmbeddedRegexScripts } from '@/tavern/regex-assets';
import { normalizeLibraryTagPreferences } from '@/lib/library-tag-preferences';

afterEach(() => { setActiveVault(null); localStorage.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function fixture() {
  const fs = createMemFs();
  setActiveVault(createVault(fs));
  persistProfiles([{ id: 'profile', name: '主模型', apiUrl: 'https://example.invalid/completion', apiKey: 'do-not-return-this-key', model: 'story-model' }], 'profile');
  const character = buildCharacterFromCard({ spec: 'chara_card_v3', data: {
    name: '林', description: '守着雨夜的书店', first_mes: '请进', extensions: { foreign: { preserve: true } },
  } });
  await saveCharacter(character);
  const story = buildStoryFromSession({ id: 'session', title: '雨夜来客', createdAt: 1, character: { name: '林' }, user: { name: '旅人' },
    messages: [{ id: 'm1', role: 'assistant', content: '请进' }],
  }, character.id);
  await saveArchiveStory(story);
  await getCurrentRepo<WorldBookItem>('worldbooks').put({ id: 'wb', title: '书店',
    worldbook: parseWorldBook({ entries: { 1: { uid: 1, key: ['书店'], content: '门向北开', position: 4, depth: 2, disable: false, foreign: 7 } } }), createdAt: 1, updatedAt: 1 });
  const commits = vi.fn();
  const host = await createTavernHost({ storyId: story.id, defaults: { settings: { username: 'User', oai_settings: { prompts: [] } } }, onCommit: commits });
  return { host, story, character, fs, commits };
}

describe('real Tavern host contracts', () => {
  it('blocks generation on blank or missing connections until an explicit valid profile is chosen', async () => {
    const f = await fixture(); f.host.close();
    persistProfiles([
      { id: 'placeholder', name: '默认', apiKey: '', apiUrl: 'https://api.openai.com/v1/chat/completions', model: 'gpt-4o-mini' },
      { id: 'profile', name: '主模型', apiUrl: 'https://example.invalid/completion', apiKey: 'secret-key', model: 'story-model' },
    ], 'placeholder');
    await saveRoleplayPreferences({ mainProfileId: 'placeholder' });
    const blankHost = await createTavernHost({ storyId: f.story.id, defaults: { settings: {} } });
    const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
    expect((await blankHost.request('/api/bootstrap')).ok).toBe(true);
    expect(await (await blankHost.request('/ste/configuration')).json()).toMatchObject({ profiles: expect.arrayContaining([expect.objectContaining({ id: 'placeholder', configured: false })]) });
    expect((await blankHost.request('/ste/configuration', { mainProfileId: 'placeholder' })).ok).toBe(false);
    expect((await blankHost.request('/api/backends/chat-completions/generate', { messages: [], stream: false })).ok).toBe(false);
    blankHost.close();

    await saveRoleplayPreferences({ mainProfileId: 'missing', toolProfileId: 'missing-tool' });
    const host = await createTavernHost({ storyId: f.story.id, defaults: { settings: {} } });
    try {
      const data = await (await host.request('/api/bootstrap')).json();
      expect(JSON.parse(data.settings.settings)).toMatchObject({ power_user: { auto_connect: false }, oai_settings: { custom_url: '', custom_model: '' } });
      const blocked = await host.request('/api/backends/chat-completions/generate', { messages: [], stream: false });
      expect((await blocked.json()).error.message).toContain('未找到所选主模型连接');
      expect(fetcher).not.toHaveBeenCalled();
      expect((await host.request('/ste/configuration', { mainProfileId: 'profile', toolProfileId: 'profile' })).ok).toBe(true);
      fetcher.mockResolvedValue(Response.json({ choices: [{ message: { content: '恢复后的回复' }, finish_reason: 'stop' }] }));
      const generated = await host.request('/api/backends/chat-completions/generate', { messages: [], stream: false });
      expect(generated.ok).toBe(true); await generated.text();
      expect(fetcher).toHaveBeenCalledOnce();
    } finally { host.close(); }
  });

  it('observes process logs, auxiliary/failed/cancelled turns, and suppresses false save diagnostics on conflict', async () => {
    const f = await fixture();
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: '模型原文' }, finish_reason: 'stop' }], usage: { total_tokens: 12 } }))
      .mockResolvedValueOnce(Response.json({ error: { message: 'unavailable' } }, { status: 503 }))
      .mockResolvedValueOnce(new Response(new ReadableStream(), { headers: { 'Content-Type': 'text/event-stream' } })));
    try {
      const card = (await (await f.host.request('/api/bootstrap')).json()).characters[0];
      const chat = await (await f.host.request('/api/chats/get', { avatar_url: card.avatar, file_name: card.chat })).json();
      const id = f.host.processEvent('start', { type: 'normal' })!;
      const response = await f.host.request('/api/backends/chat-completions/generate', {
        messages: [{ role: 'user', content: 'do-not-return-this-key' }], model: 'wrong', stream: false, ste_context: { processId: id, type: 'normal', chat },
      });
      expect(response.headers.get('x-ste-process-id')).toBe(id);
      await response.json();
      expect(f.host.processLog.get(id)).toMatchObject({ status: 'succeeded', storyId: f.story.id });
      expect(JSON.stringify(f.host.processLog.snapshot())).not.toContain('do-not-return-this-key');
      chat.push({ name: '林', is_user: false, mes: '处理后的正文', extra: { ste_runtime: { messageId: 'reply', candidateId: 'candidate' } }, variables: [{ stat_data: { trust: 1 } }] });
      f.host.processEvent('bind', { id, messageId: 'reply', candidateId: 'candidate', floor: 2 });
      const save = () => f.host.request('/api/chats/save', { avatar_url: card.avatar, file_name: card.chat, chat });
      expect((await save()).ok).toBe(true);
      expect(f.host.processLog.get(id)!.events.find(e => e.stage === 'saved')!.detail).toContain('处理后的正文');

      const continuation = f.host.processEvent('start', { type: 'continue' })!;
      f.host.processEvent('bind', { id: continuation, messageId: 'reply', candidateId: 'candidate', floor: 2 });
      chat.at(-1).mes += '续写'; chat.at(-1).variables[0].stat_data.trust = 2; chat[0].chat_metadata.variables = { weather: 'rain' };
      expect((await save()).ok).toBe(true);
      expect(f.host.processLog.get(continuation)!.events.filter(e => e.stage === 'variables')).toHaveLength(2);
      await updateArchiveStory(f.story.id, current => ({ session: { ...current.session, messages: current.session.messages.slice(0, 1) } }));
      chat.at(-1).mes += '未保存'; expect((await save()).ok).toBe(false);
      expect(f.host.processLog.get(continuation)!.events.at(-1)!.label).toBe('故事保存失败');

      const failedTurn = f.host.processEvent('start', { type: 'normal' })!;
      await (await f.host.request('/api/backends/chat-completions/generate', { messages: [], stream: false, ste_context: { processId: failedTurn, type: 'normal' } })).text();
      expect(f.host.processLog.get(failedTurn)!.status).toBe('failed');
      const quiet = await f.host.request('/api/backends/chat-completions/generate', { messages: [], stream: true, ste_context: { type: 'quiet' } });
      const quietId = quiet.headers.get('x-ste-process-id')!;
      await quiet.body!.cancel();
      expect(f.host.processLog.get(quietId)).toMatchObject({ type: 'quiet', status: 'cancelled' });
      setActiveVault(null); expect(f.host.processLog.snapshot()).toEqual([]);
    } finally { f.host.close(); }
  });

  it('starts with linked preset without leaking stale assistant_prefill, and retains explicit saved selection', async () => {
    const f = await fixture(); f.host.close();
    await getCurrentRepo<PresetItem>('presets').put({ id: 'linked', title: 'Reborn2.3',
      preset: parsePreset({ prompts: [{ identifier: 'main', content: 'LINKED_PRESET_CONTENT' }], prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }] }), createdAt: 1, updatedAt: 1 });
    await saveRoleplayPreferences({ tavern: { oai_settings: { preset_settings_openai: 'Old', assistant_prefill: 'STALE_PREFILL' } } });
    await updateArchiveStory(f.story.id, () => ({ assets: [{ kind: 'preset', assetId: 'linked' }] }));
    const defaults = { settings: { oai_settings: { preset_settings_openai: 'Default', prompts: [{ identifier: 'main', content: 'FACTORY_DEFAULT' }] } } };
    const host = await createTavernHost({ storyId: f.story.id, defaults });
    try {
      const settings = JSON.parse((await (await host.request('/api/settings/get')).json()).settings).oai_settings;
      expect(settings.preset_settings_openai).toContain('Reborn');
      expect(settings.prompts).toEqual([{ identifier: 'main', content: 'LINKED_PRESET_CONTENT' }]);
      expect(settings.assistant_prefill).toBeUndefined();
      expect((await host.request('/api/settings/save', { oai_settings: { preset_settings_openai: 'Default', prompts: [{ identifier: 'main', content: 'EXPLICIT_USER_DRAFT' }] } })).ok).toBe(true);
    } finally { host.close(); }
    const reopened = await createTavernHost({ storyId: f.story.id, defaults });
    try {
      const settings = JSON.parse((await (await reopened.request('/api/settings/get')).json()).settings).oai_settings;
      expect(settings).toMatchObject({ preset_settings_openai: 'Default', prompts: [{ content: 'EXPLICIT_USER_DRAFT' }] });
    } finally { reopened.close(); }
  });

  it('projects library/organizing tags, exposes newly imported worldbooks/presets on refresh, and keeps character edits writable', async () => {
    const f = await fixture();
    try {
      const preferences = normalizeLibraryTagPreferences({ version: 1, chatVisible: ['缺总结', '总结完', '日记完'] });
      await saveLibraryTagPreferences(preferences);
      await updateCharacter(f.character.id, () => ({ tags: ['题材/悬疑', '缺总结', '日记完', '保留标签'], type: '人物', rating: 9 }));
      await getCurrentRepo<WorldBookItem>('worldbooks').put({ id: 'new-world', title: '新导入世界书', createdAt: 2, updatedAt: 2, worldbook: parseWorldBook({ entries: { 0: { uid: 0, content: '合成设定' } } }) });
      const presets = getCurrentRepo<PresetItem>('presets');
      await presets.put({ id: 'refresh-preset', title: '旧文件名', catalog: { name: '自用名', version: 'v2' }, preset: parsePreset({ prompts: [], prompt_order: [] }), createdAt: 1, updatedAt: 1 });

      const firstRefresh = await (await f.host.request('/ste/library/refresh')).json();
      expect((await (await f.host.request('/api/settings/get')).json()).world_names).toContain('新导入世界书');
      expect(firstRefresh.openai_setting_names).toContain('自用名 · v2');
      const avatar = avatarKey(f.character.id);
      const missingTag = firstRefresh.tags.find((t: { name: string }) => t.name === '缺总结');
      expect(missingTag).toBeDefined();
      expect(firstRefresh.tag_map[avatar]).toContain(missingTag.id);
      expect(firstRefresh.tags).not.toEqual(expect.arrayContaining([expect.objectContaining({ name: '题材/悬疑' })]));

      const bootstrapSettings = JSON.parse((await (await f.host.request('/api/bootstrap')).json()).settings.settings);
      expect((await f.host.request('/api/settings/save', bootstrapSettings)).ok).toBe(true);
      expect((await getCharacter(f.character.id))!.tags).toEqual(['题材/悬疑', '缺总结', '日记完', '保留标签']);

      await updateCharacter(f.character.id, () => ({ tags: ['总结完', '日记完', '保留标签'], rating: 6 }));
      await saveLibraryTagPreferences({ ...preferences, chatVisible: ['总结完', '日记完'] });
      await presets.put({ ...(await presets.get('refresh-preset'))!, catalog: { name: '自用名', version: 'v2', tags: ['状态/过期'] } });

      let release!: () => void;
      const characters = getCurrentRepo<ArchiveCharacter>('characters');
      const originalList = characters.list.bind(characters);
      const gate = new Promise<void>(resolve => { release = resolve; });
      const listSpy = vi.spyOn(characters, 'list').mockImplementationOnce(async () => { await gate; return originalList(); });
      const refreshing = f.host.request('/ste/library/refresh');
      await vi.waitFor(() => expect(listSpy).toHaveBeenCalled());
      expect((await f.host.request('/api/characters/edit', { avatar_url: avatar, chat: '实测聊天', description: '刷新期间保存' })).ok).toBe(true);
      expect((await getCharacter(f.character.id))!.card.data!.description).toBe('刷新期间保存');
      release();
      const refreshed = await (await refreshing).json();
      listSpy.mockRestore();

      expect(refreshed.openai_setting_names).not.toContain('自用名 · v2');
      expect(refreshed.tag_map[avatar]).not.toContain(missingTag.id);
      expect(refreshed.tags.map((t: { name: string }) => t.name)).toContain('总结完');
    } finally { f.host.close(); }
  });

  it('persists unfavoriting, prefers primary bound worldbook over embedded, updates PNG metadata, and guards card revisions', async () => {
    const f = await fixture(); f.host.close();
    await getCurrentRepo<WorldBookItem>('worldbooks').put({ id: 'embedded', title: '旧卡内世界书', createdAt: 1, updatedAt: 1, worldbook: parseWorldBook({ entries: {} }) });
    await updateCharacter(f.character.id, current => ({
      pngBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGIAAQAABQABo6FV5QAAAABJRU5ErkJggg==',
      assets: [{ kind: 'worldbook', assetId: 'embedded', relations: ['embedded'] }, { kind: 'worldbook', assetId: 'wb', relations: ['primary'] }],
      card: { ...current.card, fav: true, data: { ...current.card.data!, extensions: { ...current.card.data!.extensions, fav: true } } },
    }));
    const host = await createTavernHost({ storyId: f.story.id, defaults: { settings: {} } });
    try {
      const card = (await (await host.request('/api/bootstrap')).json()).characters[0];
      expect(card).toMatchObject({ fav: true, data: { extensions: { world: '书店' } } });
      expect((await host.request('/api/characters/edit', { avatar_url: card.avatar, world: '书店', fav: 'false', ch_name: '林', description: '已编辑的角色描述' })).ok).toBe(true);
      expect((await (await host.request('/api/characters/get', { avatar_url: card.avatar })).json())).toMatchObject({ fav: false, data: { extensions: { fav: false, world: '书店' } } });
      const savedPng = (await getCharacter(f.character.id))!;
      expect(extractCharacterFromPngBuffer(base64ToBytes(savedPng.pngBase64!).buffer as ArrayBuffer)?.data?.description).toBe('已编辑的角色描述');
      expect(host.thumbnail('avatar', card.avatar)).toBe(`data:image/png;base64,${savedPng.pngBase64}`);

      expect((await host.request('/api/characters/edit', { avatar_url: card.avatar, world: '' })).ok).toBe(true);
      expect((await getCharacter(f.character.id))!.assets).toEqual([{ kind: 'worldbook', assetId: 'embedded', relations: ['embedded'] }]);

      await updateCharacter(f.character.id, current => ({ card: { ...current.card, data: { ...current.card.data, description: '外部已更新' } } }));
      expect((await host.request('/api/characters/edit', { avatar_url: card.avatar, description: '旧字段' })).ok).toBe(false);
      expect((await host.request('/api/characters/merge-attributes', { avatar: card.avatar, fav: false, data: { extensions: { fav: false, localVariables: { trust: 2 } } } })).ok).toBe(true);
      expect((await getCharacter(f.character.id))!.card.data).toMatchObject({ description: '外部已更新', extensions: { foreign: { preserve: true }, localVariables: { trust: 2 } } });
      const freshCard = await (await host.request('/api/characters/get', { avatar_url: card.avatar })).json();
      expect((await host.request('/api/characters/edit', { avatar_url: card.avatar, _ste_revision: freshCard._ste_revision, description: '重新打开后的编辑' })).ok).toBe(true);
    } finally { host.close(); }
  });

  it('refreshes model catalog with fallback warning and shares startup character reads without scanning story bodies', async () => {
    const f = await fixture(); f.host.close();
    const characters = getCurrentRepo<ArchiveCharacter>('characters');
    const stories = getCurrentRepo<ArchiveStory>('archiveStories');
    for (let index = 0; index < 4; index++) await saveCharacter(buildCharacterFromCard({ name: `无关角色${index}` }));
    const characterLists = vi.spyOn(characters, 'list');
    const characterGets = vi.spyOn(characters, 'get');
    const storyBodies = vi.spyOn(stories, 'list');
    const host = await createTavernHost({ storyId: f.story.id, defaults: { settings: {} } });
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ id: 'M1' }, { id: 'M2' }] })))
      .mockRejectedValueOnce(new Error('断网'));
    vi.stubGlobal('fetch', fetcher);
    try {
      expect(characterLists).toHaveBeenCalledTimes(1);
      characterGets.mockClear();
      const bootstrap = await (await host.request('/api/bootstrap')).json();
      expect(bootstrap.characters).toHaveLength(5);
      expect(characterGets).not.toHaveBeenCalled();
      const card = bootstrap.characters.find((c: { name: string }) => c.name === '林');
      await (await host.request('/api/characters/get', { avatar_url: card.avatar })).json();
      expect(characterGets).toHaveBeenCalledTimes(1);
      expect(storyBodies).not.toHaveBeenCalled();

      const statusOk = await (await host.request('/api/backends/chat-completions/status', {})).json();
      expect(statusOk.data.map((item: { id: string }) => item.id)).toEqual(expect.arrayContaining(['M1', 'M2']));
      const failed = await (await host.request('/api/backends/chat-completions/status', {})).json();
      expect(failed.data.map((item: { id: string }) => item.id)).toContain('M2');
      expect(failed.ste_warning).toContain('连接模型服务失败');
      expect(failed.ste_warning).not.toContain('断网');
    } finally { host.close(); }
  });

  it('checkpoints and generates native overswipes without mutating live arrays or creating branches', async () => {
    const f = await fixture();
    const card = (await (await f.host.request('/api/bootstrap')).json()).characters[0];
    const chat = await (await f.host.request('/api/chats/get', { avatar_url: card.avatar, file_name: card.chat })).json();
    chat[1].swipes = ['请进']; chat[1].swipe_id = 1; chat[1].mes = '未完成的回复';
    const pending = structuredClone(chat);
    let complete!: (response: Response) => void;
    let requestSignal: AbortSignal | undefined;
    const fetcher = vi.fn((_url, options) => { requestSignal = options.signal; return new Promise<Response>(resolve => { complete = resolve; }); });
    vi.stubGlobal('fetch', fetcher);
    const generation = f.host.request('/api/backends/chat-completions/generate', {
      messages: [{ role: 'user', content: '继续' }], stream: false, ste_context: { chat, type: 'swipe' },
    });
    try {
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
      expect((await f.host.request('/ste/draft/capture', { chat, input: '' })).ok).toBe(true);
      expect((await (await f.host.request('/ste/draft/restore')).json()).chat[1]).toMatchObject({ swipe_id: 1, swipes: ['请进', '未完成的回复'] });
      expect((await f.host.request('/api/chats/save', { avatar_url: card.avatar, file_name: card.chat, chat })).ok).toBe(true);
      expect(chat).toEqual(pending);
      expect(requestSignal?.aborted).toBe(false);
      complete(new Response(JSON.stringify({ choices: [{ message: { content: '完整回复' } }] }), { headers: { 'Content-Type': 'application/json' } }));
      expect(await (await generation).json()).toMatchObject({ choices: [{ message: { content: '完整回复' } }] });
      chat[1].swipes.push('完整回复'); chat[1].mes = '完整回复';
      expect((await f.host.request('/api/chats/save', { avatar_url: card.avatar, file_name: card.chat, chat })).ok).toBe(true);
      const saved = (await getArchiveStory(f.story.id))!;
      expect(saved.branches ?? []).toHaveLength(0);
      expect(saved.session.messages[0].rawData).toMatchObject({ swipes: ['请进', '完整回复'], swipe_id: 1 });
    } finally { f.host.close(); }
  });

  it.each([true, false])('suppresses only imported embedded regex counterparts including legacy refs (source id=%s)', async hasId => {
    const f = await fixture(); f.host.close();
    const script = { ...(hasId ? { id: 'source-rule' } : {}), scriptName: '规则', findRegex: '/门/g', replaceString: '窗', placement: [2] };
    await updateCharacter(f.character.id, current => ({ card: { ...current.card, data: { ...current.card.data, extensions: { regex_scripts: [script] } } } }));
    const character = (await getCharacter(f.character.id))!;
    const imported = await importEmbeddedAssets(character);
    await updateCharacter(character.id, () => ({ assets: imported.map(({ relations: _relations, ...ref }) => ref) }));
    const regexes = getCurrentRepo<RegexCollectionItem>('regexes');
    const importedRegex = (await regexes.get(imported.find(ref => ref.kind === 'regex')!.assetId))!;
    await regexes.put({ ...importedRegex, rules: importedRegex.rules.map(rule => ({ ...rule, replaceString: '修改后的窗' })) });
    await regexes.put({ id: 'independent', title: '有意重复', createdAt: 1, updatedAt: 1, rules: [stScriptToRule({ ...script, id: 'independent-rule' })] });
    await updateArchiveStory(f.story.id, current => ({ assets: [...current.assets ?? [], { kind: 'regex', assetId: 'independent' }] }));
    const host = await createTavernHost({ storyId: f.story.id, defaults: { settings: {} } });
    try {
      const snapshot = await (await host.request('/ste/regex-assets')).json();
      expect(snapshot.suppressedEmbeddedScripts).toEqual([script]);
      const renderedSource = { ...script, id: hasId ? 'source-rule' : 'upstream-assigned-id' };
      const independent = { ...script, id: 'ordinary-independent' };
      expect(filterEmbeddedRegexScripts([renderedSource, independent], snapshot)).toEqual([independent]);
      const card = (await (await host.request('/api/bootstrap')).json()).characters[0];
      expect((await host.request('/api/characters/merge-attributes', { avatar: card.avatar, data: { extensions: { regex_scripts: [renderedSource, independent] } } })).ok).toBe(true);
      const saved = (await getCharacter(character.id))!.card.data!.extensions!.regex_scripts;
      expect(saved).toContainEqual(independent);
      expect(saved).not.toContainEqual(renderedSource);
    } finally { host.close(); }
  });

  it('handles persona avatars, branch restoration/switching, JSONL export, worldbook versions, settings, and routes', async () => {
    const f = await fixture();
    const avatar = new NodeBlob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0])], { type: 'image/png' });
    expect((await Promise.all(['旅人.png', '朋友.png'].map(overwrite_name => f.host.request('/api/avatars/upload', { avatar, overwrite_name })))).every(r => r.ok)).toBe(true);
    expect((await f.host.request('/api/avatars/upload', { avatar, overwrite_name: '../escape.png' })).ok).toBe(false);
    expect((await f.host.request('/api/avatars/upload', { avatar: new NodeBlob(['<svg/>']) })).ok).toBe(false);

    expect(await (await f.host.request('/csrf-token')).json()).toMatchObject({ token: expect.any(String) });
    expect((await (await f.host.request('/api/worldinfo/get', { name: '书店' })).json()).entries['1']).toMatchObject({ position: 4, depth: 2, foreign: 7 });
    expect((await f.host.request('/api/settings/save', { power_user: { font_scale: 1.25 }, oai_settings: { custom_model: 'old', proxy_password: 'secret' } })).ok).toBe(true);
    expect(JSON.stringify(await getRoleplayPreferences())).not.toContain('secret');

    const versions = createWorldbookVersions({ storyId: f.story.id, branchId: null, store: createRuntimeStore(f.story.id),
      stories: getCurrentRepo<ArchiveStory>('archiveStories'), worldbooks: getCurrentRepo<WorldBookItem>('worldbooks') });
    const version = await versions.propose({ operationId: 'v1', worldId: 'wb', entryId: 1, content: '改走侧门', reason: '剧情变化', sourceRefs: sourceRefs(f.story.session) });
    expect((await f.host.request('/ste/worldbook-versions/accept', { id: version.id })).ok).toBe(true);
    expect(await (await f.host.request('/ste/worldbook-versions/effective')).json()).toEqual([{ world: '书店', uid: '1', content: '改走侧门', version: 2 }]);
    const staleVer = await versions.propose({ operationId: 'v2', worldId: 'wb', entryId: 1, content: '侧门锁了', reason: '下一段', sourceRefs: sourceRefs(f.story.session) });
    expect((await f.host.request('/ste/worldbook-versions/reject', { id: version.id })).ok).toBe(true);
    expect((await f.host.request('/ste/worldbook-versions/accept', { id: staleVer.id })).ok).toBe(false);

    const branch = buildBranchFromSession({ ...structuredClone(f.story.session), id: 'branch-session', title: '不同结局', user: { name: '分支旅人' } }, '另一个结局');
    await updateArchiveStory(f.story.id, () => ({ branches: [branch], lastViewedBranchId: branch.id }));
    const card = (await (await f.host.request('/api/bootstrap')).json()).characters[0];
    const decoded = vi.spyOn(liveChat, 'decodeLiveChat');
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ choices: [{ message: { role: 'assistant', content: '本地模拟回复' }, finish_reason: 'stop' }] })));
    for (const [branchId, expectedSessionId] of [[null, f.story.session.id], [branch.id, branch.session.id], [null, f.story.session.id]] as const) {
      const file = chatKey(f.story.id, branchId);
      const chat = await (await f.host.request('/api/chats/get', { avatar_url: card.avatar, file_name: file })).json();
      decoded.mockClear();
      await (await f.host.request('/api/backends/chat-completions/generate', { messages: [{ role: 'user', content: '继续' }], stream: false, ste_context: { chat, type: 'normal' } })).text();
      expect(decoded.mock.calls[0][1].id).toBe(expectedSessionId);
      chat.push({ name: '林', is_user: false, mes: `回复 ${branchId ?? '主线'}`, extra: { ste_runtime: { messageId: crypto.randomUUID() } } });
      expect((await f.host.request('/api/chats/save', { avatar_url: card.avatar, file_name: file, chat })).ok).toBe(true);
    }
    const exported = await f.host.request('/api/chats/export', { avatar_url: card.avatar, file: card.chat + '.jsonl', format: 'jsonl' });
    expect(exported.ok).toBe(true);
    expect((await f.host.request('/api/chats/export', { avatar_url: card.avatar, file: '../missing', format: 'jsonl' })).ok).toBe(false);

    const locator = { kind: 'character', characterId: card.avatar.replace(/\.png$/, ''), fileName: card.chat };
    expect((await f.host.request('/ste/invoke', { command: 'chat_history_generation_started', args: { locator } })).ok).toBe(true);
    expect(() => assertStoryIdle(f.story.id)).toThrow(/生成/);
    expect((await f.host.request('/ste/invoke', { command: 'chat_history_generation_finished', args: { locator } })).ok).toBe(true);
    expect((await f.host.request('/api/not-a-real-endpoint', {})).status).toBe(501);
    f.host.close();

    const restored = await createTavernHost({ storyId: f.story.id, defaults: { settings: {} } });
    expect((await (await restored.request('/ste/branches')).json()).current.branchId).toBe(branch.id);
    expect(restored.userAvatar('旅人.png')).toMatch(/^data:image\/png;base64,/);
    expect((await restored.request('/api/avatars/delete', { avatar: '旅人.png' })).ok).toBe(true);
    const vault = getActiveVault(); setActiveVault(null); setActiveVault(vault);
    expect((await restored.request('/api/bootstrap')).status).toBe(409);
    restored.close();
  });

  it.each(['edit', 'candidate'] as const)('aborts a completion when a save changes its captured history: %s', async change => {
    const f = await fixture();
    const card = (await (await f.host.request('/api/bootstrap')).json()).characters[0];
    const chat = await (await f.host.request('/api/chats/get', { avatar_url: card.avatar, file_name: card.chat })).json();
    chat.push({ name: '旅人', is_user: true, mes: '有人吗？', extra: { ste_runtime: { messageId: 'm2' } } });
    let requestSignal: AbortSignal | undefined;
    const cancelled = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      requestSignal = init.signal as AbortSignal;
      return new Response(new ReadableStream({ cancel: cancelled }), { headers: { 'Content-Type': 'text/event-stream' } });
    }));
    const response = await f.host.request('/api/backends/chat-completions/generate', {
      messages: [{ role: 'user', content: '有人吗？' }], stream: true, ste_context: { type: 'normal', chat: structuredClone(chat) },
    });
    const received = response.text().catch(error => error);
    if (change === 'edit') chat[1].mes = '已修改开场';
    if (change === 'candidate') chat[1].extra.ste_runtime.candidateId = 'different-candidate';
    expect((await f.host.request('/api/chats/save', { avatar_url: card.avatar, file_name: card.chat, chat })).ok).toBe(true);
    expect(requestSignal?.aborted).toBe(true);
    expect(cancelled).toHaveBeenCalledOnce();
    expect(await received).toMatchObject({ name: 'AbortError' });
    f.host.close();
  });

  it('keeps completions alive for metadata/append/swipe/continue saves, isolates per-completion inputs, and aborts on close', async () => {
    const f = await fixture();
    const card = (await (await f.host.request('/api/bootstrap')).json()).characters[0];
    const chat = await (await f.host.request('/api/chats/get', { avatar_url: card.avatar, file_name: card.chat })).json();
    const signals: AbortSignal[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      signals.push(init.signal as AbortSignal);
      return new Response(new ReadableStream(), { headers: { 'Content-Type': 'text/event-stream' } });
    }));
    await f.host.request('/api/backends/chat-completions/generate', {
      messages: [{ role: 'assistant', content: '请进' }], stream: true, ste_context: { type: 'normal', chat: structuredClone(chat) },
    });
    await f.host.request('/api/backends/chat-completions/generate', {
      messages: [], stream: true, ste_context: { type: 'quiet', chat: [...chat, { name: '旅人', is_user: true, mes: '未保存输入', extra: { ste_runtime: { messageId: 'm-unsaved' } } }] },
    });
    chat[0].chat_metadata.note = '界面状态';
    chat.push({ name: '林', is_user: false, mes: '新的回复', extra: { ste_runtime: { messageId: 'm2' } } });
    expect((await f.host.request('/api/chats/save', { avatar_url: card.avatar, file_name: card.chat, chat })).ok).toBe(true);
    expect(signals.map(s => s.aborted)).toEqual([false, true]);

    await f.host.request('/api/backends/chat-completions/generate', {
      messages: [{ role: 'assistant', content: '请进' }], stream: true, ste_context: { type: 'continue', chat: structuredClone(chat) },
    });
    chat[2].mes = '生成中的新正文'; chat[2].extra.ste_runtime.candidateId = 'new-candidate';
    expect((await f.host.request('/api/chats/save', { avatar_url: card.avatar, file_name: card.chat, chat })).ok).toBe(true);
    expect(signals[2].aborted).toBe(false);
    f.host.close();
    expect(signals[0].aborted).toBe(true);
    expect(signals[2].aborted).toBe(true);
  });

  it.each(['preparing', 'streaming'] as const)('rejects late Agent output after history changes while %s, and retains preceding assistant on regenerate', async phase => {
    const f = await fixture();
    const card = (await (await f.host.request('/api/bootstrap')).json()).characters[0];
    const chat = await (await f.host.request('/api/chats/get', { avatar_url: card.avatar, file_name: card.chat })).json();
    expect((await f.host.request('/ste/runtime', { mode: 'agent', memoryOwner: 'native-agent' })).ok).toBe(true);
    let resolveTool!: (response: Response) => void;
    const toolResponse = () => new Response(JSON.stringify({ choices: [{ message: { tool_calls: [{ id: 'context', type: 'function',
      function: { name: 'submit_context', arguments: JSON.stringify({ references: [], reminders: [] }) },
    }] }, finish_reason: 'tool_calls' }] }));
    const signals: AbortSignal[] = [];
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
      signals.push(init.signal as AbortSignal);
      if (JSON.parse(String(init.body)).tools) return phase === 'preparing' ? new Promise<Response>(resolve => { resolveTool = resolve; }) : toolResponse();
      return new Response(new ReadableStream(), { headers: { 'Content-Type': 'text/event-stream' } });
    });
    vi.stubGlobal('fetch', fetcher);
    const pending = f.host.request('/api/backends/chat-completions/generate', {
      messages: [{ role: 'assistant', content: '请进' }], stream: true, ste_context: { type: 'normal', worldHandled: true, chat: structuredClone(chat) },
    });
    let response: Response | undefined;
    if (phase === 'preparing') await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    else response = await pending;
    const received = response?.text().catch(error => error);
    chat[1].mes = '历史已经修改';
    expect((await f.host.request('/api/chats/save', { avatar_url: card.avatar, file_name: card.chat, chat })).ok).toBe(true);
    expect(signals.at(-1)?.aborted).toBe(true);
    if (phase === 'preparing') {
      resolveTool(toolResponse());
      expect((await pending).ok).toBe(false);
    } else {
      expect(await received).toMatchObject({ name: 'AbortError' });
      expect((await f.host.request('/ste/runtime/confirm-candidate', {
        turnId: response!.headers.get('x-ste-turn-id'), messageId: 'late', candidateId: 'late:main', content: '迟到的回复',
      })).ok).toBe(false);

      const regenFetcher = vi.fn(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body));
        return new Response(JSON.stringify({ choices: [{ message: body.tools
          ? { tool_calls: [{ id: 'context', type: 'function', function: { name: 'submit_context', arguments: JSON.stringify({ references: [], reminders: [] }) } }] }
          : { content: '重新生成完成' }, finish_reason: body.tools ? 'tool_calls' : 'stop' }] }), { headers: { 'Content-Type': 'application/json' } });
      });
      vi.stubGlobal('fetch', regenFetcher);
      const removed = { name: '林', is_user: false, mes: '第二条助手回复', extra: { ste_runtime: { messageId: 'm2' } } };
      expect((await f.host.request('/api/chats/save', { avatar_url: card.avatar, file_name: card.chat, chat: [...chat, removed] })).ok).toBe(true);
      await (await f.host.request('/api/backends/chat-completions/generate', {
        messages: [{ role: 'assistant', content: '历史已经修改' }], stream: false, ste_context: { type: 'regenerate', worldHandled: true, chat },
      })).text();
      expect(JSON.parse(JSON.parse(String(regenFetcher.mock.calls[0][1].body)).messages[1].content).recentMessages)
        .toEqual([{ id: 'm1', role: 'assistant', content: '历史已经修改' }]);
    }
    f.host.close();
  });
});
