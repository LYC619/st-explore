import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { closeDB } from '@/lib/idb';
import { setActiveVault } from '@/lib/vault/active';
import { saveArchiveStory } from '@/lib/archive-db';
import { loadBeautify, saveBeautify } from '@/lib/beautify-store';
import { applyMvuPatch, buildStatusPreview, mergeBeautifySettings, DEFAULT_BEAUTIFY } from '@/lib/beautify';
import { normalizeHelperSettings } from '@/lib/roleplay/helper-settings';
import type { ArchiveStory } from '@/types/archive';

describe('beautification templates', () => {
  it('applies MVU JSON Patch atomically without modifying the original', () => {
    const data = { trust: 3, bag: ['a'], nested: { health: 10 } };
    expect(applyMvuPatch(data, [
      { op: 'replace', path: '/trust', value: 6 },
      { op: 'add', path: '/bag/-', value: 'b' },
      { op: 'remove', path: '/nested/health' },
    ])).toEqual({ trust: 6, bag: ['a', 'b'], nested: {} });
    expect(data.trust).toBe(3);
    expect(() => applyMvuPatch(data, [
      { op: 'replace', path: '/trust', value: 9 },
      { op: 'replace', path: '/missing', value: 1 },
    ])).toThrow();
    expect(data.trust).toBe(3);
  });

  it('rejects prototype paths and unsupported operations rather than executing source strings', () => {
    expect(() => applyMvuPatch({}, [{ op: 'add', path: '/__proto__/bad', value: 1 }])).toThrow();
    expect(() => applyMvuPatch({}, [{ op: 'eval', path: '/', value: 'alert(1)' }])).toThrow();
    expect(({} as Record<string, unknown>).bad).toBeUndefined();
  });

  it('renders user values and titles as inert text in the preview', () => {
    const html = buildStatusPreview(
      { ...DEFAULT_BEAUTIFY, title: '<script>oops</script>', fields: [{ label: '<img>', path: 'name' }] },
      { name: '<svg onload=alert(1)>' },
    );
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('<svg');
    expect(html).toContain('&lt;svg');
  });

  it('updates only its own scripts and preserves existing script settings', () => {
    const existing = normalizeHelperSettings({
      scripts: [{ type: 'script', id: 'user', name: '原有脚本', content: '1', enabled: true, grants: ['read'], data: { keep: 1 } }],
    });
    const changed = mergeBeautifySettings(existing, { ...DEFAULT_BEAUTIFY, statusEnabled: true, mvuEnabled: true });
    expect(changed.scripts[0]).toEqual(existing.scripts[0]);
    expect(changed.scripts.find((s) => s.id === 'ste-beautify-status')).toMatchObject({
      enabled: true, grants: ['read'], data: { ste_widget: { mode: 'inline' } },
    });
    expect(changed.scripts.find((s) => s.id === 'ste-beautify-mvu')).toMatchObject({
      enabled: true, grants: ['read', 'write'],
    });
    expect(mergeBeautifySettings(changed, DEFAULT_BEAUTIFY).scripts).toHaveLength(3);
  });

  it('runs generated MVU source and does not reapply a patch to the same candidate', async () => {
    const settings = mergeBeautifySettings(normalizeHelperSettings({}), { ...DEFAULT_BEAUTIFY, mvuEnabled: true });
    const source = settings.scripts.find((s) => s.id === 'ste-beautify-mvu')!.content;
    const latest = { message_id: 1, role: 'assistant', message: '<JSONPatch>[{"op":"replace","path":"/trust","value":9}]</JSONPatch>', data: {} };
    const messages = [{ message_id: 0, role: 'assistant', data: { stat_data: { trust: 3 } } }, latest];
    let current: Record<string, unknown> = {};
    const write = vi.fn((value: Record<string, unknown>) => { current = value; });
    const listeners = new Map<string, () => Promise<void>>();
    const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
    await new AsyncFunction('getChatMessages', 'getVariables', 'replaceVariables', 'flushHelperWrites', 'eventOn', 'tavern_events', source)(
      () => structuredClone(messages), () => structuredClone(current), write, async () => {},
      (event: string, listener: () => Promise<void>) => listeners.set(event, listener), { GENERATION_ENDED: 'ended', MESSAGE_SWIPED: 'swiped' },
    );
    expect(current.stat_data).toEqual({ trust: 9 });
    expect(write).toHaveBeenCalledTimes(1);
    await listeners.get('ended')!();
    expect(write).toHaveBeenCalledTimes(1);
    latest.message = '<JSONPatch>[{"op":"replace","path":"/trust","value":4}]</JSONPatch>';
    await listeners.get('swiped')!();
    expect(current.stat_data).toEqual({ trust: 4 });
  });
});

describe('beautify persistence', () => {
  beforeEach(async () => {
    closeDB();
    setActiveVault(null);
    globalThis.indexedDB = new IDBFactory();
    const session = { id: 'session', title: '故事', user: { name: '我' }, character: { name: '角色' }, messages: [], createdAt: 1 };
    const story: ArchiveStory = {
      id: 's',
      title: '故事',
      session,
      markers: [],
      createdAt: 1,
      updatedAt: 1,
      meta: { modelsUsed: [], playTimeMs: null },
      branches: [{ id: 'b', name: '支线', session: { ...session, id: 'branch' }, markers: [], createdAt: 1, updatedAt: 1 }],
    };
    await saveArchiveStory(story);
  });

  it('saves to only the selected branch and rejects stale concurrent edits', async () => {
    const loaded = await loadBeautify('s', 'b');
    const config = { ...DEFAULT_BEAUTIFY, statusEnabled: true, mode: 'floating' as const };
    const saved = await saveBeautify('s', 'b', config, loaded.text);
    expect((await loadBeautify('s', 'b')).config).toEqual(config);
    expect((await loadBeautify('s', null)).config.statusEnabled).toBe(false);
    await expect(saveBeautify('s', 'b', DEFAULT_BEAUTIFY, loaded.text)).rejects.toThrow('已变化');
    expect((await loadBeautify('s', 'b')).text).toBe(saved);
  });

  it('refuses a deleted branch or story', async () => {
    await expect(loadBeautify('s', 'missing')).rejects.toThrow('不存在');
    await expect(saveBeautify('missing', null, DEFAULT_BEAUTIFY, null)).rejects.toThrow('不存在');
  });
});
