import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PresetEmbeddedResources } from '@/components/preset/PresetEmbeddedResources';
import { embedPresetAttachment } from '@/lib/preset-attachments';
import { classifyPresetAttachment } from '@/lib/preset-package';
import { exportPreset, parsePreset } from '@/lib/preset-parser';
import { getPreset } from '@/lib/preset-db';
import {
  listPresetEmbeddedScripts,
  readPresetEmbeddedRegex,
  removePresetEmbeddedScript,
  updatePresetEmbeddedScript,
} from '@/lib/preset-resources';
import { createMemFs } from '@/lib/vault/fs';
import { createVault } from '@/lib/vault/vault-backend';
import { setActiveVault } from '@/lib/vault/active';
import type { PresetItem } from '@/types/preset';
import type { RegexCollectionItem } from '@/types/regex';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  setActiveVault(null);
  document.body.innerHTML = '';
});

describe('preset attachments embedding', () => {
  const base = () => parsePreset({ prompts: [], prompt_order: [], extensions: { keep: { unknown: true } } });
  const regex = { id: 'r', scriptName: 'cleanup', findRegex: 'a', replaceString: 'b', placement: [2], future: { keep: true } };
  const script = { type: 'script', id: 's', name: 'helper', content: 'throw new Error("never execute")', enabled: true, future: ['keep'] };
  const folder = { type: 'folder', id: 'folder', name: 'author folder', folded: true, scripts: [script], future: 42 };

  it.each([regex, [regex], { scripts: [regex] }, { regex_scripts: [regex] }, { extensions: { regex_scripts: [regex] } }])(
    'embeds common regex exports idempotently and keeps original attachment data',
    (value) => {
      const before = base();
      const file = { id: 'file', kind: 'regex' as const, name: 'regex.json', text: JSON.stringify(value) };
      expect(classifyPresetAttachment(file.name, file.text)).toBe('regex');
      const embedded = embedPresetAttachment(before, file);
      expect(() => embedPresetAttachment(embedded, file)).not.toThrow();
      const out = JSON.parse(exportPreset(embedPresetAttachment(embedded, file)));
      expect(out.extensions.regex_scripts).toHaveLength(1);
      expect(out.extensions.regex_scripts[0]).toMatchObject(regex);
      expect(out.extensions.keep).toEqual({ unknown: true });
      expect(before).toEqual(base());
      expect(JSON.parse(file.text)).toEqual(value);
    },
  );

  it.each([script, [script], folder, { scripts: [folder] }, { tavern_helper: { scripts: [folder] } }, { extensions: { tavern_helper: { scripts: [folder] } } }])(
    'embeds common helper exports and preserves folders and unknown fields',
    (value) => {
      const file = { id: 'file', kind: 'script' as const, name: 'helper.json', text: JSON.stringify(value) };
      expect(classifyPresetAttachment(file.name, file.text)).toBe('script');
      const embedded = embedPresetAttachment(base(), file);
      const out = JSON.parse(exportPreset(embedPresetAttachment(embedded, file)));
      expect(out.extensions.tavern_helper.scripts).toEqual([value === script || Array.isArray(value) ? script : folder]);
    },
  );

  it('rejects conflicting IDs inside existing script folders and preserves unsafe extension shapes', () => {
    const embedded = embedPresetAttachment(base(), { id: 'f', kind: 'script', name: 'folder.json', text: JSON.stringify(folder) });
    const before = structuredClone(embedded);
    expect(() => embedPresetAttachment(embedded, { id: 's', kind: 'script', name: 'conflict.json', text: JSON.stringify({ ...script, content: 'different' }) })).toThrow('ID 冲突');
    expect(embedded).toEqual(before);
    const unusual = parsePreset({ prompts: [], prompt_order: [], extensions: { tavern_helper: ['must retain'] } });
    expect(() => embedPresetAttachment(unusual, { id: 's', kind: 'script', name: 'script.json', text: JSON.stringify(script) })).toThrow('格式');
    expect(unusual.originalData.extensions).toEqual({ tavern_helper: ['must retain'] });
  });

  it('wraps raw JavaScript as disabled data without running it', () => {
    const embedded = embedPresetAttachment(base(), { id: 's', kind: 'script', name: 'script.mjs', text: 'throw new Error("never execute")' });
    expect(JSON.parse(exportPreset(embedded)).extensions.tavern_helper.scripts).toMatchObject([
      { type: 'script', name: 'script', enabled: false, content: 'throw new Error("never execute")' },
    ]);
  });
});

describe('preset embedded resources persistence & UI', () => {
  const authorScript = {
    type: 'script', id: 'original-script', name: '作者脚本', content: 'throw new Error("never run")',
    enabled: true, info: '作者说明', custom: { retain: true }, button: { enabled: true, buttons: [{ name: '按钮', visible: true }] },
  };

  async function fixture() {
    const fs = createMemFs();
    const vault = createVault(fs);
    setActiveVault(vault);
    const preset: PresetItem = {
      id: 'preset',
      title: '资源预设',
      createdAt: 1,
      updatedAt: 1,
      preset: parsePreset({
        prompts: [],
        prompt_order: [],
        extensions: {
          unknown: { keep: true },
          regex_scripts: [{ id: 'original-regex', scriptName: '作者正则', findRegex: 'hello', replaceString: 'world', placement: [2], custom: 'keep' }],
          tavern_helper: { other: 'keep', scripts: [{ type: 'folder', id: 'folder', name: '分组', custom: 'keep', scripts: [authorScript] }] },
        },
      }),
    };
    await vault.repo('presets').put(preset);
    return { fs, vault, preset };
  }

  it('reads embedded regex once and reuses an edited library copy instead of overwriting it', async () => {
    const { fs, vault, preset } = await fixture();
    const before = JSON.stringify(await getPreset(preset.id));
    const first = await readPresetEmbeddedRegex(preset.id);
    expect(first.rules[0].id).toBe('original-regex');
    expect(first.rules[0]._raw?.custom).toBe('keep');
    await vault.repo<RegexCollectionItem>('regexes').put({
      ...first, title: '我的规则副本', rules: first.rules.map((rule) => ({ ...rule, replaceString: 'edited' })),
    });
    const again = await readPresetEmbeddedRegex(preset.id);
    expect(again.id).toBe(first.id);
    expect(again.rules[0].replaceString).toBe('edited');
    expect(await vault.repo('regexes').list()).toHaveLength(1);
    expect(JSON.stringify(await getPreset(preset.id))).toBe(before);
    expect((await createVault(fs).repo<RegexCollectionItem>('regexes').get(first.id))?.rules[0].replaceString).toBe('edited');
  });

  it('edits only the chosen embedded script while preserving its identity, unknown fields and sibling extension data', async () => {
    const { preset } = await fixture();
    const [resource] = listPresetEmbeddedScripts(preset.preset);
    const saved = await updatePresetEmbeddedScript(preset, resource.key, { name: '我的脚本', content: 'export const safe = true;', info: '新说明' });
    const raw = JSON.parse(exportPreset(saved.preset));
    expect(raw.extensions.tavern_helper.scripts[0]).toMatchObject({
      id: 'folder', custom: 'keep', scripts: [{ ...authorScript, name: '我的脚本', content: 'export const safe = true;', info: '新说明' }],
    });
    expect(raw.extensions.unknown).toEqual({ keep: true });
    expect(raw.extensions.regex_scripts[0].id).toBe('original-regex');
    expect(JSON.parse(exportPreset(preset.preset)).extensions.tavern_helper.scripts[0].scripts[0]).toEqual(authorScript);
    await expect(updatePresetEmbeddedScript(preset, resource.key, { name: '旧快照', content: 'overwrite', info: '' })).rejects.toThrow(/变化|修改/);
    const removed = await removePresetEmbeddedScript(saved, resource.key);
    expect(listPresetEmbeddedScripts(removed.preset)).toEqual([]);
    expect(JSON.parse(exportPreset(removed.preset)).extensions.tavern_helper.scripts[0]).toMatchObject({ id: 'folder', custom: 'keep', scripts: [] });
  });

  it('reads the library copy and manages a script through real persistence and discard protection', async () => {
    const fs = createMemFs();
    const vault = createVault(fs);
    setActiveVault(vault);
    const item: PresetItem = {
      id: 'p',
      title: '预设资源',
      createdAt: 1,
      updatedAt: 1,
      preset: parsePreset({
        prompts: [],
        prompt_order: [],
        extensions: {
          regex_scripts: [{ id: 'r', scriptName: '内嵌正则', findRegex: 'a', replaceString: 'b', placement: [2] }],
          tavern_helper: { scripts: [{ type: 'script', id: 'script', name: '脚本A', info: '说明', content: 'throw new Error("never run")', custom: { keep: true }, enabled: false }] },
        },
      }),
    };
    await vault.repo('presets').put(item);
    const opened = vi.fn();
    const dirty = vi.fn();
    function Fixture() {
      const [preset, setPreset] = useState(item);
      return <PresetEmbeddedResources preset={preset} onChanged={setPreset} onOpenRegex={opened} onDirty={dirty} />;
    }
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(<Fixture />));

    const click = async (text: string) => {
      const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)!;
      await act(async () => btn.click());
    };
    const setField = async (label: string, value: string) => {
      const node = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[aria-label="${label}"]`)!;
      await act(async () => {
        const proto = node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(node, value);
        node.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };

    await click('读取到正则库并管理');
    expect(opened).toHaveBeenCalledTimes(1);
    expect(await vault.repo('regexes').get(opened.mock.calls[0][0])).toMatchObject({ rules: [{ id: 'r' }] });

    await click('管理脚本 · 脚本A');
    await setField('内嵌脚本源码', 'new script content');
    expect(dirty).toHaveBeenLastCalledWith(true);
    await click('关闭');
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('放弃未保存的修改');
    await click('返回继续整理');
    expect(document.querySelector<HTMLTextAreaElement>('[aria-label="内嵌脚本源码"]')?.value).toBe('new script content');
    await click('保存内嵌脚本');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(dirty).toHaveBeenLastCalledWith(false);
    const saved = await getPreset('p');
    expect(JSON.parse(exportPreset(saved!.preset)).extensions.tavern_helper.scripts[0]).toMatchObject({
      id: 'script', content: 'new script content', custom: { keep: true }, enabled: false,
    });
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="移除内嵌脚本 脚本A"]')!.click());
    await click('确认删除');
    expect(JSON.parse(exportPreset((await getPreset('p'))!.preset)).extensions.tavern_helper.scripts).toEqual([]);
  });
});
