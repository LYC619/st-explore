import { describe, expect, it } from 'vitest';
import type { ArchiveStory } from '@/types/archive';
import type { ChatMessage, ChatSession, ExportSettings } from '@/types/chat';
import { swipeCount, currentSwipeId, selectSwipe, syncEditedMessage, isOOCMessage, unhideMessage } from '@/lib/chat-edit';
import { buildChatExportSession } from '@/lib/chat-export-policy';
import { buildStoryFileExport } from '@/lib/story-file-export';
import { parseJson, parseJsonl, serializeChatJsonl } from '@/lib/adapters/st/chat-jsonl';

const swipeMsg = (): ChatMessage => ({
  id: 'm1',
  role: 'assistant',
  content: '候选B',
  rawData: {
    mes: '候选B',
    swipe_id: 1,
    swipes: ['候选A', '候选B', '候选C'],
    swipe_info: [
      { send_date: 1700000000000 },
      { send_date: 1700000100000 },
      { send_date: '2024-11-14 @06h 18m 30s' },
    ],
  },
});

describe('swipe 读取与切换', () => {
  it('swipeCount/currentSwipeId：无 rawData 或无 swipes 时安全缺省', () => {
    expect(swipeCount({ id: 'x', role: 'user', content: 'hi' })).toBe(0);
    expect(currentSwipeId({ id: 'x', role: 'user', content: 'hi' })).toBe(0);
    expect(swipeCount(swipeMsg())).toBe(3);
    expect(currentSwipeId(swipeMsg())).toBe(1);
  });

  it('selectSwipe 同步 content/mes/swipe_id 与 swipe_info 时间戳，缺失/越界安全且不改入参', () => {
    const next = selectSwipe(swipeMsg(), 2);
    expect(next.content).toBe('候选C');
    expect(next.rawData!.mes).toBe('候选C');
    expect(next.rawData!.swipe_id).toBe(2);
    expect(next.timestamp).toBe(new Date(2024, 10, 14, 6, 18, 30).getTime());

    const noInfo = swipeMsg();
    noInfo.timestamp = 123;
    delete noInfo.rawData!.swipe_info;
    expect(selectSwipe(noInfo, 0).timestamp).toBe(123);

    const msg = swipeMsg();
    expect(selectSwipe(msg, 3)).toBe(msg);
    expect(selectSwipe(msg, -1)).toBe(msg);
    const plain: ChatMessage = { id: 'p', role: 'assistant', content: 'x', rawData: { mes: 'x' } };
    expect(selectSwipe(plain, 0)).toBe(plain);

    selectSwipe(msg, 0);
    expect(msg.content).toBe('候选B');
    expect(msg.rawData!.swipes![1]).toBe('候选B');
  });
});

describe('syncEditedMessage / unhideMessage / isOOCMessage', () => {
  it('syncEditedMessage 同步 mes + swipes[swipe_id]，兼容无 swipes / 无 rawData / 越界 swipe_id', () => {
    const edited = syncEditedMessage({ ...swipeMsg(), content: '改过的B' });
    expect(edited.rawData!.mes).toBe('改过的B');
    expect(edited.rawData!.swipes).toEqual(['候选A', '改过的B', '候选C']);

    const plain: ChatMessage = { id: 'p', role: 'user', content: '新文本', rawData: { mes: '旧文本' } };
    expect(syncEditedMessage(plain).rawData!.mes).toBe('新文本');
    const bare: ChatMessage = { id: 'b', role: 'user', content: 'x' };
    expect(syncEditedMessage(bare)).toBe(bare);

    const outOfRange = syncEditedMessage({
      id: 'm', role: 'assistant', content: '新', rawData: { mes: '旧', swipe_id: 5, swipes: ['a'] },
    });
    expect(outOfRange.rawData!.mes).toBe('新');
    expect(outOfRange.rawData!.swipes).toEqual(['a']);
  });

  it('unhideMessage 解除隐藏并同步 is_system；isOOCMessage 识别 comment', () => {
    const next = unhideMessage({ id: 'hidden', role: 'assistant', content: '正文', hidden: true, rawData: { mes: '正文', is_system: true } });
    expect(next.hidden).toBe(false);
    expect(next.rawData?.is_system).toBe(false);
    expect(next.content).toBe('正文');

    expect(isOOCMessage({ id: 'a', role: 'system', content: 'x', rawData: { extra: { type: 'comment' } } })).toBe(true);
    expect(isOOCMessage({ id: 'b', role: 'assistant', content: 'x', rawData: { extra: {} } })).toBe(false);
    expect(isOOCMessage({ id: 'c', role: 'assistant', content: 'x' })).toBe(false);
  });
});

describe('chat export policy & direct story file export', () => {
  const session: ChatSession = {
    id: 's',
    title: '故事',
    createdAt: 1,
    user: { name: '用户' },
    character: { name: '卡' },
    rawMetadata: { user_name: '用户', character_name: '卡', chat_metadata: { variables: { x: 1 }, cacheToRemove: 'large' } },
    messages: [{
      id: 'm', role: 'assistant', content: '编辑后的正文', hidden: true,
      rawData: { name: '卡', mes: '旧正文', swipes: ['候选', '旧正文'], swipe_id: 1, custom: { x: 2 } },
    }],
  };
  const settings = {
    regexRules: [{ id: 'r', name: '前缀', findRegex: '^', replaceString: '前缀', placement: ['all'], disabled: false }],
    cleanPluginCache: true,
    slimExport: true,
    exportRange: 'all',
  } as ExportSettings;

  it.each(['narrator', 'comment'])('keeps a visible %s visible and explicit hidden state in both export modes', (type) => {
    const source: ChatSession = { ...session, messages: [{ id: 'n', role: 'system', content: '旁白', hidden: false, rawData: { extra: { type }, is_system: true } }] };
    for (const full of [false, true]) {
      expect(buildChatExportSession(source, undefined, full).messages[0].rawData?.is_system).toBe(false);
      expect(buildChatExportSession({ ...source, messages: [{ ...source.messages[0], hidden: true }] }, undefined, full).messages[0].rawData?.is_system).toBe(true);
    }
  });

  it('uses selected swipe, hidden state, regex rules and metadata for slim & full export without mutation', () => {
    const before = JSON.stringify(session);
    const story = { id: 's', title: '故事', session, settings } as ArchiveStory;
    const direct = buildStoryFileExport(story, null, 'jsonl-slim');
    expect(direct.text).toBe(serializeChatJsonl(buildChatExportSession(session, settings)));
    expect(parseJsonl(direct.text).messages[0]).toMatchObject({ content: '前缀编辑后的正文', hidden: true, rawData: { swipes: [], swipe_id: 0, custom: { x: 2 } } });
    expect(JSON.stringify(session)).toBe(before);

    const fullOut = buildChatExportSession(session, settings, true);
    expect(fullOut.messages[0].rawData?.swipes).toEqual(['候选', '编辑后的正文']);
    expect(fullOut.rawMetadata?.chat_metadata?.cacheToRemove).toBe('large');
    expect(fullOut.messages[0].content).toBe('编辑后的正文');

    const disabledStory = { id: 's', title: '故事', session, settings: { ...settings, regexRules: settings.regexRules.map((r) => ({ ...r, disabled: true })) } } as ArchiveStory;
    expect(parseJsonl(buildStoryFileExport(disabledStory, null, 'jsonl-slim').text).messages[0].content).toBe('编辑后的正文');
    expect(parseJsonl(buildStoryFileExport({ ...disabledStory, settings: undefined }, null, 'jsonl-slim').text).messages[0].content).toBe('编辑后的正文');
  });

  const branchedStory = {
    id: 's',
    title: '故事/标题',
    session: {
      id: 'session', title: '故事', createdAt: 1, user: { name: '我' }, character: { name: '角色' },
      rawMetadata: { user_name: '我', character_name: '角色', chat_metadata: { variables: { score: 8 } } },
      messages: [{
        id: 'm', role: 'assistant', content: '修改后的正文', hidden: true, timestamp: 1000,
        rawData: { name: '角色', mes: '旧正文', swipes: ['候选1', '旧正文'], swipe_id: 1, extra: { model: 'm' } },
      }],
    },
    branches: [{
      id: 'b', name: '另一条线',
      session: { id: 'branch', title: '分支', createdAt: 1, user: { name: '我' }, character: { name: '角色' }, messages: [{ id: 'b1', role: 'user', content: '分支正文' }] },
      markers: [], createdAt: 1, updatedAt: 1,
    }],
    markers: [], createdAt: 1, updatedAt: 1, meta: { modelsUsed: [], playTimeMs: null },
  } as ArchiveStory;

  it.each(['json', 'jsonl'] as const)('direct %s export preserves edits, hidden state, candidates, metadata and original object', (format) => {
    const before = structuredClone(branchedStory);
    const file = buildStoryFileExport(branchedStory, null, format);
    const result = format === 'json' ? parseJson(file.text) : parseJsonl(file.text);
    expect(result.messages[0]).toMatchObject({
      content: '修改后的正文', hidden: true, rawData: { swipes: ['候选1', '修改后的正文'], swipe_id: 1, extra: { model: 'm' } },
    });
    expect(result.metadata?.chat_metadata).toEqual({ variables: { score: 8 } });
    expect(file.fileName).toBe(`故事_标题.${format}`);
    expect(branchedStory).toEqual(before);
  });

  it('exports the requested branch and rejects a missing branch instead of silently using main', () => {
    const file = buildStoryFileExport(branchedStory, 'b', 'json');
    expect(parseJson(file.text).messages.map((m) => m.content)).toEqual(['分支正文']);
    expect(file.fileName).toContain('另一条线');
    expect(() => buildStoryFileExport(branchedStory, 'deleted', 'json')).toThrow('分支不存在');
  });
});
