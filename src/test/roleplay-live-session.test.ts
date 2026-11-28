import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Repo } from '@/lib/repo';
import type { ArchiveStory } from '@/types/archive';
import type { ChatSession, STRawMessage } from '@/types/chat';
import { buildStoryFromSession, updateArchiveStory } from '@/lib/archive-db';
import { decodeLiveChat, encodeLiveChat } from '@/lib/roleplay/live-chat';
import { refsAreCurrent, sourceRefs } from '@/lib/roleplay/fingerprint';
import { openStorySession } from '@/lib/roleplay/story-session';
import { checkpointDraft, recoverDraft } from '@/lib/roleplay/draft';
import { prepareStoryPlay } from '@/lib/roleplay/open-story';
import { captureRecoveryFile } from '@/tavern/recovery-export.ts';
import { createMemFs } from '@/lib/vault/fs';
import { createVault, type VaultBackend } from '@/lib/vault/vault-backend';
import { setActiveVault } from '@/lib/vault/active';

afterEach(() => {
  setActiveVault(null);
  vi.clearAllMocks();
});

const session = (): ChatSession => ({
  id: 'session-1', title: '雨夜', createdAt: 12,
  character: { name: '林', avatar: 'portrait.png' }, user: { name: '旅人' },
  rawMetadata: { create_date: 'old date', foreign_header: { keep: true }, chat_metadata: { plugin: { count: 2 } } },
  messages: [
    { id: 'user-1', role: 'user', content: '开门', name: '旅人', timestamp: 100,
      rawData: { is_user: true, mes: '过期正文', foreign_message: ['keep'] } },
    { id: 'reply-1', role: 'assistant', content: '门开了', name: '林', timestamp: 200,
      rawData: { mes: '过期候选', swipes: ['另一条', '过期候选'], swipe_id: 1,
        swipe_info: [{ extra: { model: 'A' } }, { extra: { model: 'B', plugin: 3 } }],
        extra: { plugin: { ledger: [1, 2] } } } },
    { id: 'hidden-1', role: 'assistant', content: '隐藏楼', hidden: true, rawData: { is_system: true, mes: '隐藏楼' } },
    { id: 'system-1', role: 'system', content: '', rawData: { is_system: true, extra: { type: 'system' } } },
  ],
});

describe('live ST chat boundary and fingerprint', () => {
  it('uses an explicit active persona for new placeholder messages while preserving historical names', () => {
    const previous = session(); const payload = encodeLiveChat(previous);
    payload[1].name = '历史旅人';
    payload.push({ name: 'unused', is_user: true, mes: '新消息', extra: { ste_runtime: { messageId: 'new', role: 'user' } } });
    const next = decodeLiveChat(payload, previous, '当前 Persona');
    expect(next.messages[0].name).toBe('历史旅人'); expect(next.messages.at(-1)?.name).toBe('当前 Persona');
    expect(next.messages.at(-1)?.rawData?.name).toBe('当前 Persona'); expect(next.user.name).toBe('当前 Persona');
    expect(encodeLiveChat(next)[0].user_name).toBe('当前 Persona');
    expect(decodeLiveChat(payload, previous, 'unused').messages.at(-1)?.name).toBe('unused');
  });

  it.each(['门开了', '', '新的回复片段'])('materializes only the copied pending swipe for %j', content => {
    const previous = session();
    const payload = encodeLiveChat(previous);
    const raw = payload[2] as STRawMessage;
    const originalCandidates = structuredClone(raw.swipe_info);
    raw.swipe_id = raw.swipes!.length;
    raw.mes = content;
    const before = structuredClone(payload);
    const saved = decodeLiveChat(payload, previous);
    expect(payload).toEqual(before);
    expect(saved.messages[1].rawData).toMatchObject({ swipe_id: 2, swipes: ['另一条', '门开了', content] });
    expect(saved.messages[1].rawData!.swipe_info!.slice(0, 2)).toEqual(originalCandidates);
    expect(saved.messages[1].rawData!.extra!.ste_runtime.candidateId).not.toBe(originalCandidates![1].extra.ste_runtime.candidateId);
    expect(encodeLiveChat(saved)[2].swipes).toEqual(['另一条', '门开了', content]);
  });

  it.each([-1, 3, 0.5])('still rejects invalid swipe index %s', index => {
    const previous = session();
    const payload = encodeLiveChat(previous);
    payload[2].swipe_id = index;
    expect(() => decodeLiveChat(payload, previous)).toThrow('消息候选下标无效');
  });

  it('round trips stable identities, plugin data, empty/system/hidden records without mutating its input', () => {
    const original = session();
    const before = JSON.stringify(original);
    const decoded = decodeLiveChat(encodeLiveChat(original), original);
    expect(JSON.stringify(original)).toBe(before);
    expect(decoded).toMatchObject({ id: original.id, createdAt: 12, character: { avatar: 'portrait.png' } });
    expect(decoded.messages.map(m => [m.id, m.role, m.content])).toEqual(original.messages.map(m => [m.id, m.role, m.content]));
    expect(decoded.messages[2].hidden).toBe(true);
    expect(decoded.messages[3].role).toBe('system');
    expect(decoded.messages[0].rawData?.foreign_message).toEqual(['keep']);
    expect(decoded.messages[1].rawData?.extra?.plugin).toEqual({ ledger: [1, 2] });
    expect(decoded.messages[1].rawData?.swipe_info?.[1].extra.plugin).toBe(3);
    expect(decoded.rawMetadata?.foreign_header).toEqual({ keep: true });
  });

  it('exports current prose into both mes and the adopted swipe, including an intentionally empty edit', () => {
    const source = session();
    source.messages[1].content = '';
    const encoded = encodeLiveChat(source);
    expect(encoded[1].mes).toBe('开门');
    expect(encoded[2].mes).toBe('');
    expect(encoded[2].swipes).toEqual(['另一条', '']);
  });

  it.each([
    ['narrator', false], ['narrator', true],
    ['comment', false], ['comment', true],
  ] as const)('preserves %s visibility is_system=%s across repeated save/reopen cycles', (type, hidden) => {
    const source = session();
    const payload = encodeLiveChat(source);
    payload.push({ name: '旁白', mes: '雨停了', is_user: false, is_system: hidden,
      extra: { type, plugin: { keep: true }, ste_runtime: { messageId: 'narrative-1' } } });
    let current = decodeLiveChat(payload, source);
    for (let cycle = 0; cycle < 3; cycle++) {
      expect(current.messages.at(-1)).toMatchObject({ id: 'narrative-1', role: 'system', hidden });
      const saved = encodeLiveChat(current);
      expect(saved.at(-1)).toMatchObject({ is_system: hidden, extra: { type, plugin: { keep: true } } });
      current = decodeLiveChat(saved, current);
    }
  });

  it.each(['narrator', 'comment'])('honors explicit hide/unhide of %s over stale raw visibility', type => {
    const source = session();
    const payload = encodeLiveChat(source);
    payload.push({ mes: '雨停了', is_user: false, is_system: false, extra: { type, ste_runtime: { messageId: 'narrative-1' } } });
    const visible = decodeLiveChat(payload, source);
    visible.messages.at(-1)!.hidden = true;
    const hiddenPayload = encodeLiveChat(visible);
    expect(hiddenPayload.at(-1)?.is_system).toBe(true);
    const hidden = decodeLiveChat(hiddenPayload, visible);
    hidden.messages.at(-1)!.hidden = false;
    expect(hidden.messages.at(-1)?.rawData?.is_system).toBe(true);
    const visiblePayload = encodeLiveChat(hidden);
    expect(visiblePayload.at(-1)?.is_system).toBe(false);
    expect(decodeLiveChat(visiblePayload, hidden).messages.at(-1)?.hidden).toBe(false);
  });

  it('retains native STE system semantics without treating system role as a hidden story message', () => {
    const source = session();
    source.messages.push({ id: 'native-system', role: 'system', content: '遵循场景设定' });
    const saved = encodeLiveChat(source);
    expect(saved.at(-1)).toMatchObject({ is_system: true, extra: { ste_runtime: { role: 'system' } } });
    expect(decodeLiveChat(saved, source).messages.at(-1)).toMatchObject({
      id: 'native-system', role: 'system', hidden: false, content: '遵循场景设定',
    });
  });

  it('retains visible narrator candidate identities and metadata after adopting a swipe and reopening', () => {
    const source = session();
    const payload = encodeLiveChat(source);
    payload.push({ mes: '雨停了', is_user: false, is_system: false, swipe_id: 0, swipes: ['雨停了', '天亮了'],
      swipe_info: [
        { send_date: 400, extra: { type: 'narrator', plugin: 'first', ste_runtime: { candidateId: 'narrative-a' } } },
        { send_date: 500, extra: { type: 'narrator', plugin: 'second', ste_runtime: { candidateId: 'narrative-b' } } },
      ],
      extra: { type: 'narrator', ste_runtime: { messageId: 'narrative-1' } },
    });
    const decoded = decodeLiveChat(payload, source);
    const saved = encodeLiveChat(decoded);
    const narrative = saved.at(-1) as STRawMessage;
    narrative.swipe_id = 1; narrative.mes = '天亮了';
    narrative.extra = structuredClone(narrative.swipe_info![1].extra);
    const reopened = decodeLiveChat(saved, decoded);
    expect(reopened.messages.at(-1)).toMatchObject({ id: 'narrative-1', role: 'system', content: '天亮了', hidden: false, timestamp: 500 });
    const resaved = encodeLiveChat(reopened).at(-1) as STRawMessage;
    expect(resaved).toMatchObject({ is_system: false, swipe_id: 1, swipes: ['雨停了', '天亮了'],
      extra: { type: 'narrator', plugin: 'second', ste_runtime: { messageId: 'narrative-1', candidateId: 'narrative-b' } },
    });
    expect(resaved.swipe_info?.map(info => [info.extra.plugin, info.extra.ste_runtime.candidateId])).toEqual([
      ['first', 'narrative-a'], ['second', 'narrative-b'],
    ]);
  });

  it('accepts a new stamped message and a swipe change while retaining original message IDs', () => {
    const source = session();
    const payload = encodeLiveChat(source);
    payload[2].mes = '另一条'; payload[2].swipe_id = 0;
    payload[2].extra = structuredClone(payload[2].swipe_info![0].extra);
    payload.push({ mes: '继续', is_user: true, send_date: 300, extra: { ste_runtime: { messageId: 'new-user' } } });
    const decoded = decodeLiveChat(payload, source);
    expect(decoded.messages[1]).toMatchObject({ id: 'reply-1', content: '另一条' });
    expect(decoded.messages.at(-1)).toMatchObject({ id: 'new-user', role: 'user', content: '继续', timestamp: 300 });
  });

  it('preserves STE names and foreign header fields when ST saves its literal unused header', () => {
    const source = session();
    const payload = encodeLiveChat(source);
    payload[0] = { user_name: 'unused', character_name: 'unused', chat_metadata: { plugin: { count: 4 } } };
    const decoded = decodeLiveChat(payload, source);
    expect(decoded.user.name).toBe('旅人');
    expect(decoded.character.name).toBe('林');
    expect(decoded.rawMetadata).toMatchObject({ foreign_header: { keep: true }, create_date: 'old date', chat_metadata: { plugin: { count: 4 } } });
  });

  it('rejects unstamped/duplicate identities and malformed save payloads', () => {
    const source = session();
    const payload = encodeLiveChat(source);
    payload.push({ mes: '没有 ID', is_user: false });
    expect(() => decodeLiveChat(payload, source)).toThrow(/消息.*ID/);
    payload.pop();
    payload.push({ ...payload[1] } as STRawMessage);
    expect(() => decodeLiveChat(payload, source)).toThrow(/重复/);
    expect(() => decodeLiveChat({}, source)).toThrow(/聊天/);
    const broken = encodeLiveChat(source);
    broken[2].mes = 42 as unknown as string;
    expect(() => decodeLiveChat(broken, source)).toThrow(/正文/);
  });

  it('does not invalidate history when the original UI initializes the first swipe candidate', () => {
    const s: ChatSession = { id: 's', title: 's', createdAt: 1, user: { name: '我' }, character: { name: '林' },
      messages: [{ id: 'a', role: 'assistant', content: '原文' }] };
    const refs = sourceRefs(s);
    const payload = encodeLiveChat(s);
    payload[1].swipes = ['原文']; payload[1].swipe_id = 0;
    expect(refsAreCurrent(refs, decodeLiveChat(payload, s))).toBe(true);
    payload[1].swipes.push('另一个候选'); payload[1].swipe_id = 1; payload[1].mes = '另一个候选';
    expect(refsAreCurrent(refs, decodeLiveChat(payload, s))).toBe(false);
  });
});

function storyFixture() {
  const initial = buildStoryFromSession({ id: 'session', title: '故事', createdAt: 1,
    character: { name: '林' }, user: { name: '旅人' },
    messages: [{ id: 'm1', role: 'user', content: '开门' }, { id: 'm2', role: 'assistant', content: '请进' }],
  });
  initial.id = 'story';
  initial.favorites = ['m2'];
  initial.markers = [{ messageId: 'm2', messageIndex: 1, title: '初见', createdAt: 1 }];
  initial.branches = [{ id: 'branch', name: '另一种发展', session: { ...structuredClone(initial.session), id: 'branch-session' }, markers: [], createdAt: 1, updatedAt: 1 }];
  let stored = structuredClone(initial);
  let fail = false;
  let writes = 0;
  const repo: Repo<ArchiveStory> = {
    list: async () => [structuredClone(stored)], listLight: async () => [structuredClone(stored)],
    get: async id => id === stored.id ? structuredClone(stored) : undefined,
    put: async item => { if (fail) throw new Error('磁盘写入失败'); stored = structuredClone(item); writes++; },
    remove: async () => {},
  };
  return { repo, get: () => stored, fail: (value: boolean) => { fail = value; }, writes: () => writes };
}

describe('captured roleplay story session and vault greeting overlap', () => {
  it('uses the existing story queue and retains concurrent rating, bookmarks, and other branch edits', async () => {
    const f = storyFixture();
    const live = await openStorySession('story', null, { repo: f.repo });
    const payload = live.payload();
    payload[2].mes = '请进，外面在下雨。';
    await updateArchiveStory('story', current => ({ rating: 9, lastFloor: 1, branches: current.branches?.map(b => ({ ...b, name: '新分支名' })) }), f.repo);
    await live.save(payload);
    expect(f.get().session.messages[1].content).toBe('请进，外面在下雨。');
    expect(f.get()).toMatchObject({ rating: 9, lastFloor: 1, favorites: ['m2'] });
    expect(f.get().markers[0].messageId).toBe('m2');
    expect(f.get().branches?.[0].name).toBe('新分支名');
    expect(f.get().branches?.[0].session.messages[1].content).toBe('请进');
  });

  it('rejects a stale writer after another editor changed the same branch', async () => {
    const f = storyFixture();
    const first = await openStorySession('story', null, { repo: f.repo });
    const second = await openStorySession('story', null, { repo: f.repo });
    const firstPayload = first.payload(); firstPayload[2].mes = '第一个窗口';
    const secondPayload = second.payload(); secondPayload[2].mes = '过期窗口';
    await first.save(firstPayload);
    await expect(second.save(secondPayload)).rejects.toThrow(/已被.*修改/);
    expect(f.get().session.messages[1].content).toBe('第一个窗口');
  });

  it('persists only the selected branch and fails explicitly for missing or concurrently deleted branches', async () => {
    const f = storyFixture();
    await expect(openStorySession('story', 'missing', { repo: f.repo })).rejects.toThrow(/分支不存在/);
    const live = await openStorySession('story', 'branch', { repo: f.repo });
    const payload = live.payload(); payload[2].mes = '分支回复';
    await live.save(payload);
    expect(f.get().session.messages[1].content).toBe('请进');
    expect(f.get().branches?.[0].session.messages[1].content).toBe('分支回复');
    expect(f.get().branches?.[0].session.id).toBe('branch-session');
    await updateArchiveStory('story', () => ({ branches: [] }), f.repo);
    await expect(live.save(live.payload())).rejects.toThrow(/分支不存在/);
  });

  it('does not acknowledge failed persistence; flush blocks transition until a successful retry', async () => {
    const f = storyFixture();
    const live = await openStorySession('story', null, { repo: f.repo });
    const payload = live.payload(); payload[2].mes = '待保存';
    f.fail(true);
    await expect(live.save(payload)).rejects.toThrow('磁盘写入失败');
    await expect(live.flush()).rejects.toThrow('磁盘写入失败');
    expect(f.get().session.messages[1].content).toBe('请进');
    f.fail(false);
    await live.save(payload);
    await live.flush();
    expect(f.get().session.messages[1].content).toBe('待保存');
  });

  it('serializes overlapping saves, rejects late writes after close/switch, and reindexes annotations by stable ID', async () => {
    const f = storyFixture();
    let current = true;
    const live = await openStorySession('story', null, { repo: f.repo, isCurrent: () => current });
    const payload = live.payload(); payload[2].mes = '第一次';
    const first = live.save(payload);
    payload[2].mes = '第二次';
    const second = live.save(payload);
    payload[2].mes = '调用后发生的变化';
    await Promise.all([first, second]);
    expect(f.get().session.messages[1].content).toBe('第二次');
    expect(f.writes()).toBe(2);

    const spliced = live.payload(); spliced.splice(1, 1);
    await live.save(spliced);
    expect(f.get().favorites).toEqual(['m2']);
    expect(f.get().markers[0]).toMatchObject({ messageId: 'm2', messageIndex: 0 });

    current = false;
    await expect(live.save(live.payload())).rejects.toThrow(/已切换/);
    current = true;
    live.close();
    await expect(live.save(live.payload())).rejects.toThrow(/已关闭/);
  });

  it('accepts the next save after a chat catalog read overlaps the first greeting write', async () => {
    const fs = createMemFs();
    let resolveReached!: () => void, resolveRelease!: () => void;
    const reached = new Promise<void>(d => { resolveReached = d; });
    const release = new Promise<void>(d => { resolveRelease = d; });
    let hold = false;
    const vault = createVault({ ...fs, async writeText(path, text) {
      if (hold && path.endsWith('/故事.json')) { resolveReached(); await release; }
      await fs.writeText(path, text);
    } });
    const repo = vault.repo<ArchiveStory>('archiveStories');
    const story = buildStoryFromSession({ id: 'session', title: '新聊天', createdAt: 1,
      user: { name: '旅人' }, character: { name: '林' }, messages: [],
      rawMetadata: { chat_metadata: { ste_pending_initial_greeting: true } },
    });
    await repo.put(story);
    const live = await openStorySession(story.id, null, { repo });
    const payload = live.payload();
    delete payload[0].chat_metadata!.ste_pending_initial_greeting;
    payload.push({ name: '林', is_user: false, mes: '请进。',
      extra: { ste_runtime: { messageId: 'greeting', role: 'assistant' } } });
    hold = true;
    const firstSave = live.save(payload);
    await reached;
    expect((await repo.list())[0].session.messages).toHaveLength(0);
    hold = false; resolveRelease();
    await firstSave;
    payload[1].mes = '请进，外面在下雨。';
    await expect(live.save(payload)).resolves.toMatchObject({ storyId: story.id });
    expect((await repo.get(story.id))?.session.messages[0].content).toBe('请进，外面在下雨。');
  });
});

describe('draft checkpoints, recovery export, and existing story entry', () => {
  const base: ChatSession = { id: 's', title: '雨夜', createdAt: 1, user: { name: '我' }, character: { name: '林' },
    messages: [{ id: 'g', role: 'assistant', content: '请进。' }] };

  it('stores only changed messages, restores composer, and strips turnId from recovered prose', () => {
    const live = structuredClone(base);
    live.messages.push({ id: 'u', role: 'user', content: '开门' }, { id: 'a', role: 'assistant', content: '一段未完成',
      rawData: { extra: { ste_runtime: { turnId: 't', candidateId: 'a:main' } }, swipe_id: 0,
        swipes: ['一段未完成'], swipe_info: [{ extra: { ste_runtime: { turnId: 't', candidateId: 'a:main' } } }] } });
    const draft = checkpointDraft(base, live, '下一句');
    expect(draft.changes.map(change => change.id)).toEqual(['u', 'a']);
    expect(JSON.stringify(draft)).not.toContain('请进。');
    const result = recoverDraft(base, draft);
    expect(result).toMatchObject({ conflict: false, input: '下一句' });
    expect(result.session.messages.map(m => m.content)).toEqual(['请进。', '开门', '一段未完成']);
    expect(result.session.messages[2].rawData?.extra?.ste_runtime.turnId).toBeUndefined();
    expect(result.session.messages[2].rawData?.swipe_info?.[0].extra?.ste_runtime.turnId).toBeUndefined();
  });

  it('does not overwrite a changed branch, recognizes durably saved drafts, and preserves canonical metadata', () => {
    const live = structuredClone(base); live.messages[0].content = '正在编辑的新文字';
    const draft = checkpointDraft(base, live, '未发送');
    const changed = structuredClone(base); changed.messages[0].content = '其他窗口的新版本';
    const conflict = recoverDraft(changed, draft);
    expect(conflict.conflict).toBe(true);
    expect(conflict.session.messages[0].content).toBe('其他窗口的新版本');
    expect(recoverDraft(live, draft)).toMatchObject({ conflict: false, changed: false, input: '未发送' });

    const saved = { ...base, rawMetadata: { chat_metadata: { newer: 'keep' } } };
    const editorDraft = checkpointDraft(saved, saved, '', { index: 0, text: '尚未点完成' });
    expect(saved.messages[0].content).toBe('请进。');
    const restored = recoverDraft(saved, editorDraft);
    expect(restored.session.messages[0].content).toBe('尚未点完成');
    expect(restored.session.rawMetadata?.chat_metadata).toEqual({ newer: 'keep' });
  });

  it('exports a pending candidate edit and unsent input without changing live messages or dropping plugin data', () => {
    document.body.innerHTML = '<div id="chat"><div class="mes" mesid="0"><textarea class="edit_textarea"></textarea></div></div><textarea id="send_textarea"></textarea>';
    const st = { name1: '旅人', name2: '林', getCurrentChatId: () => '雨夜/分支', chat_metadata: { plugin: { keep: true } },
      chat: [{ mes: '候选二', swipe_id: 1, swipes: ['候选一', '候选二'],
        swipe_info: [{ extra: { candidate: 1 } }, { extra: { candidate: 2 } }], extra: { bbs: '保留' } }] };
    const original = structuredClone({ chat: st.chat, metadata: st.chat_metadata });
    try {
      document.querySelector<HTMLTextAreaElement>('.edit_textarea')!.value = '还没有点完成的编辑';
      document.querySelector<HTMLTextAreaElement>('#send_textarea')!.value = '还没有发送';
      const output = captureRecoveryFile(st);
      const rows = output.text.trim().split('\n').map((line: string) => JSON.parse(line));
      expect(rows[0]).toMatchObject({ chat_metadata: { plugin: { keep: true }, ste_recovery: { input: '还没有发送' } } });
      expect(rows[1]).toMatchObject({ mes: '还没有点完成的编辑', swipe_id: 1, swipes: ['候选一', '还没有点完成的编辑'],
        swipe_info: [{ extra: { candidate: 1 } }, { extra: { candidate: 2 } }], extra: { bbs: '保留' } });
      expect({ chat: st.chat, metadata: st.chat_metadata }).toEqual(original);
      expect(output.fileName).not.toMatch(/[<>:"/\\|?*]/);
    } finally { document.body.replaceChildren(); }
  });

  it('prepares existing story entry with branch restoration, missing checks, and vault-switch guard', async () => {
    const read = vi.fn();
    setActiveVault({ repo: () => ({ get: read }) } as unknown as VaultBackend);
    const story = { id: 'story /1', lastViewedBranchId: 'branch /1', branches: [{ id: 'branch /1', session: { messages: [] } }], session: { messages: [] } } as unknown as ArchiveStory;
    read.mockResolvedValue(story);
    expect(await prepareStoryPlay(story.id)).toEqual({ storyId: story.id, branchId: 'branch /1', path: '/play/story%20%2F1?branch=branch%20%2F1' });
    expect(await prepareStoryPlay(story.id, null)).toEqual({ storyId: story.id, branchId: null, path: '/play/story%20%2F1?branch=' });
    await expect(prepareStoryPlay(story.id, 'deleted')).rejects.toThrow('分支不存在');
    read.mockResolvedValue(undefined);
    await expect(prepareStoryPlay('deleted')).rejects.toThrow('故事不存在');
    read.mockImplementation(async () => { setActiveVault(null); return story; });
    await expect(prepareStoryPlay(story.id)).rejects.toThrow('文件库已切换');
  });
});
