import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PresetSelect } from '@/components/preset/PresetSelect';
import { createMemFs } from '@/lib/vault/fs';
import { createVault } from '@/lib/vault/vault-backend';
import { setActiveVault } from '@/lib/vault/active';
import { parsePreset } from '@/lib/preset-parser';
import { presetOptionLabel, suggestPresetModels } from '@/lib/preset-catalog';
import { getPresetPresentation, inferPresetIdentity } from '@/lib/preset-presentation';
import { toAssetIndex } from '@/lib/asset-index-entry';
import { applyPresetBulkPatch } from '@/lib/preset-bulk-patch';
import type { PresetItem } from '@/types/preset';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('preset identity hints from real filename patterns', () => {
  it('keeps an explicitly cleared model empty across the list summary', () => {
    const item = { title: '星海-Claude-v1', catalog: applyPresetBulkPatch({ models: ['Claude'] }, { models: { Claude: false }, tags: {} }) };
    expect(getPresetPresentation(item).models).toEqual([]);
  });

  it('extracts series, versions, bracketed models, date releases, and prefix versions cleanly', () => {
    expect(inferPresetIdentity('斯拉预设 Gemini 3.1 B.json')).toMatchObject({
      displayName: '斯拉预设', series: '斯拉预设', version: 'Gemini 3.1 B', models: ['Gemini'],
    });
    expect(inferPresetIdentity('[哈基米2.5]World_Builder_1.4.json')).toMatchObject({
      displayName: 'World Builder', series: 'World Builder', version: '1.4', models: ['Gemini'],
    });
    for (const name of ['【小猫之神】3.10 (1).json', '【小猫之神】3.11.json']) {
      expect(inferPresetIdentity(name).series).toBe('小猫之神');
    }
    expect(inferPresetIdentity('3.Klaude dramatron 1.23 (1)')).toMatchObject({ version: '1.23', displayName: 'Klaude dramatron' });
    expect(inferPresetIdentity('[Claude]MUR 鹿鹿 API 4月29日')).toMatchObject({
      version: '4月29日', models: ['Claude'], displayName: 'MUR 鹿鹿 API',
    });
    expect(inferPresetIdentity('【gemini】kemini 4o 0706超级版 (1)')).toMatchObject({ version: '0706', models: ['Gemini'] });
    expect(inferPresetIdentity('[Claude]斯拉4.22神牢 用于V3')).toMatchObject({ series: '斯拉', version: '4.22', models: ['Claude'] });
  });

  it('does not invent series, versions, unsupported model claims, or unstated uses', () => {
    expect(inferPresetIdentity('Default.json')).toMatchObject({ displayName: 'Default', models: [] });
    expect(inferPresetIdentity('Default.json').series).toBeUndefined();
    expect(inferPresetIdentity('Default (1).json').version).toBeUndefined();
    expect(inferPresetIdentity('Claude 3.5 preset.json').version).toBeUndefined();
    expect(inferPresetIdentity('3.2 角色卡整理流程.json').version).toBeUndefined();

    expect(inferPresetIdentity('星海-Claude-v1')).toMatchObject({ series: '星海', version: 'v1', models: ['Claude'] });
    expect(inferPresetIdentity('星海-Gemini-ver1.2')).toMatchObject({ series: '星海', version: 'ver1.2', models: ['Gemini'] });
    expect(inferPresetIdentity('星海-Claude-3.5').version).toBeUndefined();
    expect(inferPresetIdentity('星海-Gemini-2.5').version).toBeUndefined();

    expect(inferPresetIdentity('Klaude dramatron 1.23').models).toEqual([]);
    expect(inferPresetIdentity('Kemini Aether-fr-3.3').models).toEqual([]);

    expect(inferPresetIdentity('A.U.T.O写卡预设 v1.3').purposes).toEqual(['写卡']);
    expect(inferPresetIdentity('[工具-总结]kemini_4o_0709_快速版').purposes).toEqual(['总结']);
    expect(inferPresetIdentity('【小猫之神】3.10').purposes).toEqual([]);
  });
});

describe('preset model evidence, manual precedence & lightweight index boundary', () => {
  const item: PresetItem = {
    id: 'preset-model-summary',
    title: 'My preset',
    createdAt: 1,
    updatedAt: 2,
    preset: {
      prompts: [{ identifier: 'main', name: 'Main', content: 'Private prompt body' }],
      promptOrder: [],
      regexRules: [],
      hasRegexExtension: false,
      originalData: {
        chat_completion_source: 'makersuite',
        google_model: 'gemini-2.5-pro',
        openai_model: 'gpt-4-turbo',
        extensions: { unrelated: 'Private configuration' },
      },
    },
  };

  it('prefers explicit filename evidence over stale provider fields and reads only active source model', () => {
    expect(inferPresetIdentity('【Claude】斯拉预设_4.03', {
      chat_completion_source: 'openai', openai_model: 'gemini-2.5-pro', claude_model: 'claude-3.5-sonnet',
    }).models).toEqual(['Claude']);

    const raw = { chat_completion_source: 'makersuite', openai_model: 'gpt-4-turbo', google_model: 'gemini-2.5-pro', claude_model: 'claude-3-opus' };
    expect(inferPresetIdentity('My preset', raw)).toMatchObject({
      models: ['Gemini'],
      evidence: expect.arrayContaining([expect.objectContaining({ field: 'models', source: 'configuration' })]),
    });
    expect(inferPresetIdentity('My preset', { ...raw, chat_completion_source: 'custom' }).models).toEqual([]);
    expect(inferPresetIdentity('My preset', { openai_model: 'gpt-4-turbo', google_model: 'gemini-pro' }).models).toEqual([]);
  });

  it('does not inspect prompt prose, preserves confirmed fields immutably, and marks individual fallback hints', () => {
    const prose = inferPresetIdentity('plain', {
      author: 'not confirmed', prompts: [{ content: 'Use Claude 4.5 by Author A' }], extensions: { script: 'Gemini' }, version: '1.2',
    });
    expect(prose.models).toEqual([]);
    expect(prose).not.toHaveProperty('author');
    expect(prose.version).toBeUndefined();

    const confirmed = { title: '【Claude】斯拉预设_4.03', catalog: { author: '作者甲', series: '私人收藏', version: '修订二', models: ['DeepSeek'], purposes: ['测试用途'] } };
    const before = structuredClone(confirmed);
    expect(getPresetPresentation(confirmed)).toMatchObject({
      author: '作者甲', series: '私人收藏', version: '修订二', models: ['DeepSeek'], purposes: ['测试用途'],
      inferred: { models: false, series: false, version: false, purposes: false },
    });
    expect(confirmed).toEqual(before);

    const fallback = getPresetPresentation({ title: '[哈基米2.5]World_Builder_1.4', catalog: { status: 'unreviewed', models: [], version: '', notes: undefined } });
    expect(fallback).toMatchObject({ models: ['Gemini'], version: '1.4', series: 'World Builder', inferred: { models: true, version: true, series: true, purposes: false } });
    expect(fallback.author).toBeUndefined();
  });

  it('retains active-source model evidence across lightweight summary while keeping manual corrections ahead', () => {
    const summary = toAssetIndex(item);
    expect(getPresetPresentation(summary)).toMatchObject({
      models: ['Gemini'],
      inferred: { models: true },
      evidence: expect.arrayContaining([expect.objectContaining({ field: 'models', source: 'configuration' })]),
    });
    expect(summary).not.toHaveProperty('preset');
    expect(JSON.stringify(summary)).not.toContain('Private');
    expect(getPresetPresentation(toAssetIndex(summary))).toEqual(getPresetPresentation(summary));

    const manualSummary = toAssetIndex({ ...item, catalog: { models: ['Claude'], modelBasis: 'manual' } });
    expect(getPresetPresentation(manualSummary)).toMatchObject({ models: ['Claude'], inferred: { models: false } });
    expect(item).not.toHaveProperty('presetIdentity');
  });
});

describe('shared preset identity at selection entrypoints', () => {
  const originalData = {
    prompts: [{ identifier: 'main', name: '主提示词', content: 'fixture content' }],
    prompt_order: [],
    chat_completion_source: 'makersuite',
    google_model: 'gemini-2.5-pro',
    claude_model: 'claude-3-opus',
    openai_model: 'gpt-4',
  };
  const oldPreset: PresetItem = { id: 'old-unorganized', title: '旧系列 v1', preset: parsePreset(originalData), createdAt: 1, updatedAt: 2 };
  let root: Root | undefined;

  afterEach(async () => {
    if (root) await act(async () => root!.unmount());
    root = undefined;
    document.body.innerHTML = '';
    setActiveVault(null);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('suggests active provider model and formats consistent full/light DIY option labels', () => {
    expect(suggestPresetModels(oldPreset.title, oldPreset.preset)).toEqual(['Gemini']);
    expect(suggestPresetModels('[Claude]新版 v2', oldPreset.preset)).toEqual(['Claude']);
    expect(suggestPresetModels(oldPreset.title, parsePreset({ ...originalData, chat_completion_source: 'custom' }))).toEqual([]);

    const diy: PresetItem = { ...oldPreset, title: '旧系列 v1 · DIY', catalog: { series: '旧系列', version: 'v1', variant: 'DIY', originId: oldPreset.id } };
    const label = presetOptionLabel(diy);
    expect(label.match(/DIY/g)).toHaveLength(1);
    expect(label.match(/v1/g)).toHaveLength(1);
    expect(label).toContain('Gemini');
    expect(label).not.toContain('Claude');
    expect(presetOptionLabel(toAssetIndex(diy))).toBe(label);
  });

  it('filters and selects an unorganized legacy preset using its projected active model', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    Element.prototype.scrollIntoView = () => {};
    Element.prototype.hasPointerCapture = () => false;
    Element.prototype.setPointerCapture = () => {};
    Element.prototype.releasePointerCapture = () => {};
    const vault = createVault(createMemFs());
    setActiveVault(vault);
    await vault.repo<PresetItem>('presets').put(oldPreset);
    await vault.repo<PresetItem>('presets').put({ ...oldPreset, id: 'manual-claude', title: '另一套 v2', catalog: { models: ['Claude'] } });
    const changed = vi.fn();
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(<PresetSelect value={null} onChange={changed} />));
    const filter = document.querySelector<HTMLSelectElement>('select[aria-label="按适配模型筛选预设"]')!;
    await vi.waitFor(() => expect([...filter.options].map((option) => option.value)).toContain('Gemini'));
    await act(async () => { filter.value = 'Gemini'; filter.dispatchEvent(new Event('change', { bubbles: true })); });
    const trigger = document.querySelector<HTMLButtonElement>('button[aria-label="挂载预设"]')!;
    await act(async () => { trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })); });
    await vi.waitFor(() => expect(document.querySelector('[role="option"]')).not.toBeNull());
    const options = [...document.querySelectorAll<HTMLElement>('[role="option"]')];
    const legacy = options.find((option) => option.textContent?.includes('旧系列'));
    expect(legacy?.textContent).toContain('Gemini');
    expect(options.some((option) => option.textContent?.includes('另一套'))).toBe(false);
    await act(async () => legacy!.click());
    expect(changed).toHaveBeenCalledWith('old-unorganized');
    expect((await vault.repo<PresetItem>('presets').get('old-unorganized'))?.catalog).toBeUndefined();
  });
});
