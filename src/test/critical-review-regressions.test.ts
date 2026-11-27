import { afterEach, describe, expect, it, vi } from 'vitest';
import { setLocale } from '@/lib/i18n';
import { createMemFs } from '@/lib/vault/fs';
import { createVault } from '@/lib/vault/vault-backend';
import { getVaultEpoch } from '@/lib/vault/active';
import { buildCloudSourcePath, parseCloudSourcePath } from '@/lib/st-cloud/source-path';
import { createSTCloudClient } from '@/lib/st-cloud/protocol';
import type { STCloudRawRequest, STCloudRawResponse, STCloudTransport } from '@/lib/st-cloud/types';
import { hideMessage, syncEditedMessage } from '@/lib/chat-edit';
import { parseJsonl, serializeChatJsonl } from '@/lib/adapters/st/chat-jsonl';
import { parseWorldBook } from '@/types/worldbook';
import { exportPreset, parsePreset } from '@/lib/preset-parser';
import { resolveProviderAdapter } from '@/lib/llm/providers';
import { buildSummaryMessages } from '@/lib/summary-engine';
import { floorsToText } from '@/lib/story-tree-ai';
import { parseStoryTreeJSON } from '@/lib/story-tree-io';
import { buildOutline } from '@/lib/story-tree-model';
import {
  closeDetachedTavernWindow,
  getRoleplaySessionSnapshot,
  isStoryOpenInRoleplay,
  launchRoleplayTarget,
  preopenDetachedTavernWindow,
  registerDetachedCloseFlushHandler,
  setRoleplayOpenChat,
} from '@/lib/roleplay/detached-window';
import type { ChatSession } from '@/types/chat';
import type { SummaryItem } from '@/types/summary';
import { buildStoryFromSession } from '@/lib/archive-db';
import type { ArchiveStory } from '@/types/archive';

afterEach(() => {
  setLocale('zh-CN', false);
  closeDetachedTavernWindow();
  registerDetachedCloseFlushHandler(null);
  setRoleplayOpenChat(null);
  vi.restoreAllMocks();
});

describe('Cloud ST subdirectory preset paths, Record<name, idx> lookup & secret scrubbing', () => {
  it('round-trips %2F-encoded subdirectory preset source paths without losing folder structure', () => {
    const encodedName = encodeURIComponent('author/pack-v2');
    const sourcePath = buildCloudSourcePath('conn-1', `OpenAI Settings/${encodedName}.json`);
    const parsed = parseCloudSourcePath(sourcePath);
    expect(parsed).toMatchObject({
      connectionId: 'conn-1',
      kind: 'preset',
      presetName: 'author/pack-v2',
    });
  });

  it('supports SillyTavern Record<presetName, index> openai_setting_names and scrubs secret keys in settings', async () => {
    const transport: STCloudTransport = {
      mode: 'companion-window',
      async request(req: STCloudRawRequest): Promise<STCloudRawResponse> {
        if (req.path === '/csrf-token') {
          return { status: 200, headers: {}, data: { token: 'csrf-1' } };
        }
        if (req.path === '/version') {
          return { status: 200, headers: {}, data: { pkgVersion: '1.14.0' } };
        }
        if (req.path === '/api/characters/all') {
          return { status: 200, headers: {}, data: [] };
        }
        if (req.path === '/api/settings/get') {
          return {
            status: 200,
            headers: {},
            data: {
              settings: JSON.stringify({
                api_key_openai: 'sk-should-never-persist',
                custom_include_headers: 'Authorization: Bearer secret-token',
                reverse_proxy: 'https://proxy.example.com/v1',
                world_info: { globalSelect: ['LoreA'] },
              }),
              world_names: ['LoreA'],
              openai_setting_names: { 'author/pack-v2': 1, Default: 0 },
              openai_settings: [
                JSON.stringify({ temperature: 0.8, prompts: [] }),
                JSON.stringify({ temperature: 1.05, prompts: [{ identifier: 'main', name: 'Main', content: 'Hi' }] }),
              ],
            },
          };
        }
        return { status: 404, headers: {}, data: null, text: 'Not Found' };
      },
    };

    const client = createSTCloudClient({ connectionId: 'conn-1', transport });
    const overview = await client.fetchOverview();

    expect(overview.presets.map(p => p.name)).toEqual(['author/pack-v2', 'Default']);
    const packPreset = JSON.parse(overview.presets.find(p => p.name === 'author/pack-v2')!.rawText) as { temperature: number };
    expect(packPreset.temperature).toBe(1.05);

    const sanitized = JSON.parse(overview.sanitizedSettingsText ?? '{}') as Record<string, unknown>;
    expect(sanitized.api_key_openai).toBeUndefined();
    expect(sanitized.custom_include_headers).toBeUndefined();
    expect(sanitized.reverse_proxy).toBe('https://proxy.example.com/v1');
  });
});

describe('Lossless chat, worldbook & smart preset round-trips', () => {
  it('preserves speaker/role edits and rawData-less hidden floors across serializeChatJsonl -> parseJsonl', () => {
    const initialJsonl = [
      JSON.stringify({ user_name: 'Alice', character_name: 'Bob', chat_metadata: {} }),
      JSON.stringify({ name: 'Bob', is_user: false, send_date: 1700000000000, mes: 'Original', swipes: ['Original'], swipe_id: 0 }),
    ].join('\n');

    const parsedInitial = parseJsonl(initialJsonl);
    const edited = syncEditedMessage({
      ...parsedInitial.messages[0],
      role: 'user',
      name: 'Alice',
      content: 'Rewritten as Alice',
    });

    // Also append a TXT-imported floor without rawData and hide it
    const hiddenTxtFloor = hideMessage({
      id: 'txt-floor-2',
      role: 'assistant',
      name: 'Bob',
      content: 'Hidden aside from TXT import',
      timestamp: 1700000005000,
    });

    const nextSession: ChatSession = {
      id: 'chat-roundtrip',
      title: 'Chat Roundtrip',
      character: { name: 'Bob' },
      user: { name: 'Alice' },
      createdAt: 1700000000000,
      messages: [edited, hiddenTxtFloor],
    };

    const exported = serializeChatJsonl(nextSession);
    const reparsed = parseJsonl(exported);

    expect(reparsed.messages).toHaveLength(2);
    expect(reparsed.messages[0].role).toBe('user');
    expect(reparsed.messages[0].name).toBe('Alice');
    expect(reparsed.messages[0].content).toBe('Rewritten as Alice');
    expect(reparsed.messages[1].hidden).toBe(true);
    expect(reparsed.messages[1].content).toBe('Hidden aside from TXT import');
  });

  it('deduplicates colliding numeric uids in parseWorldBook without dropping entries', () => {
    const wb = parseWorldBook({
      name: 'Collision Lore',
      entries: {
        first_slot: { uid: 0, key: ['dragon'], comment: 'Dragon', content: 'Entry A' },
        second_slot: { uid: 0, key: ['castle'], comment: 'Castle', content: 'Entry B' },
      },
    });
    const list = Object.values(wb.entries);
    expect(list).toHaveLength(2);
    expect(new Set(list.map(e => e.uid)).size).toBe(2);
    expect(list.map(e => e.content)).toEqual(['Entry A', 'Entry B']);
  });

  it('keeps disabled markers in their original prompt_order positions during smart preset export', () => {
    const rawPreset = {
      temperature: 0.9,
      prompts: [
        { identifier: 'main', name: 'Main', role: 'system', content: 'System prompt' },
        { identifier: 'worldInfoBefore', name: 'World Info (before)', marker: true },
        { identifier: 'chatHistory', name: 'Chat History', marker: true },
      ],
      prompt_order: [
        {
          character_id: 100001,
          order: [
            { identifier: 'main', enabled: true },
            { identifier: 'worldInfoBefore', enabled: false },
            { identifier: 'chatHistory', enabled: true },
          ],
        },
      ],
    };
    const parsed = parsePreset(rawPreset);
    const exported = JSON.parse(exportPreset(parsed, { mode: 'smart' })) as {
      prompt_order: Array<{ character_id: number; order: Array<{ identifier: string; enabled: boolean }> }>;
    };
    const group = exported.prompt_order.find(g => g.character_id === 100001)!;
    const ids = group.order.map(o => o.identifier);
    expect(ids.slice(0, 3)).toEqual(['main', 'worldInfoBefore', 'chatHistory']);
    expect(group.order[1]).toEqual({ identifier: 'worldInfoBefore', enabled: false });
  });
});

describe('Vault summary storage prefixes remain locale-invariant under English UI', () => {
  it('writes canonical Chinese summary filenames in English mode and indexes them on reopen', async () => {
    setLocale('en', false);
    const fs = createMemFs();
    const vault1 = createVault(fs);

    const story: ArchiveStory = {
      ...buildStoryFromSession({
        id: 'sess-1',
        title: 'Moonlight Manor',
        character: { name: 'Evelyn' },
        user: { name: 'Player' },
        createdAt: 1700000000000,
        messages: [{ id: 'm0', role: 'assistant', name: 'Evelyn', content: 'Welcome home.' }],
      }),
      id: 'story-en-1',
    };
    await vault1.repo<ArchiveStory>('archiveStories').put(story);

    const summary: SummaryItem = {
      id: 'sum-en-1',
      bookId: 'story-en-1',
      bookTitle: 'Moonlight Manor',
      kind: 'volume',
      volumeNumber: 1,
      floorStart: 0,
      floorEnd: 0,
      title: 'Volume 1 Recap',
      content: 'Evelyn greeted the protagonist at Moonlight Manor.',
      genParams: { model: 'gpt-4o', templateSnapshot: 'Prompt' },
      createdAt: 1700000001000,
      updatedAt: 1700000001000,
    };
    await vault1.repo<SummaryItem>('summaries').put(summary);

    const savedPath = await vault1.pathOf('summaries', 'sum-en-1');
    expect(savedPath).toContain('/分卷总结·');

    // Reopen a brand-new vault instance over the same fs while still in English locale
    const vault2 = createVault(fs);
    const listed = await vault2.repo<SummaryItem>('summaries').list();
    expect(listed.map(s => s.id)).toEqual(['sum-en-1']);
    expect(listed[0].content).toBe('Evelyn greeted the protagonist at Moonlight Manor.');
  });
});

describe('LLM adapters, hidden/OOC floor filtering & story tree cycle defense', () => {
  it('skips Gemini thought parts in both JSON and SSE stream responses', () => {
    const gemini = resolveProviderAdapter({ apiUrl: 'https://generativelanguage.googleapis.com/v1beta', protocol: 'gemini' });

    const jsonRes = gemini.parseJsonResponse({
      candidates: [{
        finishReason: 'STOP',
        content: {
          parts: [
            { thought: true, text: 'Internal chain-of-thought reasoning...' },
            { text: 'Visible reply to player.' },
          ],
        },
      }],
    });
    expect(jsonRes.text).toBe('Visible reply to player.');

    const sseRes = gemini.parseStreamEvent({
      data: JSON.stringify({
        candidates: [{
          content: {
            parts: [
              { thought: true, text: 'Secret thinking delta' },
              { text: 'Streamed visible delta' },
            ],
          },
        }],
      }),
    });
    expect(sseRes.delta).toBe('Streamed visible delta');
  });

  it('keeps mid-conversation @depth system blocks in-place and prepends [对话开始] when Anthropic starts with assistant', () => {
    const anthropic = resolveProviderAdapter({ apiUrl: 'https://api.anthropic.com/v1/messages', protocol: 'anthropic' });
    const built = anthropic.buildRequest({
      config: { apiUrl: 'https://api.anthropic.com/v1/messages', apiKey: 'sk-ant', model: 'claude-3-7-sonnet', protocol: 'anthropic' },
      stream: false,
      messages: [
        { role: 'system', content: 'Leading character persona' },
        { role: 'assistant', content: 'First greeting on floor #0' },
        { role: 'system', content: '@depth 1 lore reminder' },
        { role: 'user', content: 'Player action' },
      ],
    });

    expect(built.body.system).toBe('Leading character persona');
    const msgs = built.body.messages as Array<{ role: string; content: string }>;
    expect(msgs[0]).toEqual({ role: 'user', content: '[对话开始]' });
    expect(msgs[1]).toEqual({ role: 'assistant', content: 'First greeting on floor #0' });
    const combinedTail = msgs.slice(2).map(m => m.content).join('\n');
    expect(combinedTail).toContain('@depth 1 lore reminder');
    expect(combinedTail).toContain('Player action');
  });

  it('excludes hidden and OOC (/comment) floors from both buildSummaryMessages and floorsToText', () => {
    const session: ChatSession = {
      id: 's-filter',
      title: 'Filter Check',
      character: { name: 'Lyra' },
      user: { name: 'Kai' },
      createdAt: 1700000000000,
      messages: [
        { id: '1', role: 'assistant', name: 'Lyra', content: 'Visible opening scene.' },
        { id: '2', role: 'user', name: 'Kai', content: 'Hidden scratchpad.', hidden: true },
        {
          id: '3',
          role: 'user',
          name: 'Kai',
          content: 'pause the scene and summarize inventory',
          rawData: { mes: 'pause the scene and summarize inventory', extra: { type: 'comment' } },
        },
        { id: '4', role: 'assistant', name: 'Lyra', content: 'Visible continuation.' },
      ],
    };

    const summaryBuilt = buildSummaryMessages({
      session,
      floorStart: 0,
      floorEnd: 3,
      template: 'Summarize {{char}} and {{user}}.',
    });
    const joinedSummary = summaryBuilt.messages.map(m => m.content).join('\n');
    expect(joinedSummary).toContain('Visible opening scene.');
    expect(joinedSummary).toContain('Visible continuation.');
    expect(joinedSummary).not.toContain('Hidden scratchpad.');
    expect(joinedSummary).not.toContain('pause the scene');

    const treeText = floorsToText(session, 0, 3);
    expect(treeText).toContain('Visible opening scene.');
    expect(treeText).toContain('Visible continuation.');
    expect(treeText).not.toContain('Hidden scratchpad.');
    expect(treeText).not.toContain('pause the scene');
  });

  it('breaks a -> b -> a parentId cycles in parseStoryTreeJSON so buildOutline terminates cleanly', () => {
    const cyclicJson = JSON.stringify({
      title: 'Cyclic Tree',
      nodes: [
        { id: 'a', parentId: 'b', title: 'Node A', content: 'Fact A', order: 0 },
        { id: 'b', parentId: 'a', title: 'Node B', content: 'Fact B', order: 1 },
      ],
    });
    const parsed = parseStoryTreeJSON(cyclicJson);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const outline = buildOutline(parsed.nodes);
    expect(outline).toContain('Node A');
    expect(outline).toContain('Node B');
  });
});

describe('Roleplay session lock & detached window close flush error recovery', () => {
  it('treats parked inline roleplay sessions as open in isStoryOpenInRoleplay', () => {
    setRoleplayOpenChat(
      { id: 'story-parked', branchId: null, fromChats: false, epoch: getVaultEpoch() },
      { detached: false, container: null },
    );
    const snap = getRoleplaySessionSnapshot();
    expect(snap.detached).toBe(false);
    expect(isStoryOpenInRoleplay(snap, 'story-parked')).toBe(true);
    expect(isStoryOpenInRoleplay(snap, 'other-story')).toBe(false);
  });

  it('resets closing to false while retaining openChat when detached close flush rejects', async () => {
    let pagehideListener: (() => void) | null = null;
    let isClosed = false;
    const doc = document.implementation.createHTMLDocument('Detached Tavern');
    const child = {
      get closed() { return isClosed; },
      close() { isClosed = true; },
      document: doc,
      focus() {},
      addEventListener(type: string, cb: () => void) {
        if (type === 'pagehide') pagehideListener = cb;
      },
      removeEventListener() {},
    } as unknown as Window;

    vi.spyOn(window, 'open').mockReturnValue(child);
    launchRoleplayTarget({
      storyId: 'story-flush-fail',
      navigate: vi.fn(),
      reservation: preopenDetachedTavernWindow(true),
    });

    registerDetachedCloseFlushHandler(async () => {
      throw new Error('disk full during close save');
    });

    expect(pagehideListener).not.toBeNull();
    pagehideListener!();

    // Wait for rejected flush promise microtask to settle
    await new Promise(resolve => setTimeout(resolve, 10));

    const after = getRoleplaySessionSnapshot();
    expect(after.closing).toBe(false);
    expect(after.openChat?.id).toBe('story-flush-fail');
  });
});
