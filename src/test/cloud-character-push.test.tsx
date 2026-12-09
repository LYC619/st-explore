import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { CloudCharacterActions } from '@/components/tools/CloudAssetActions';
import { saveCharacter } from '@/lib/archive-db';
import { buildCharacterExportSnapshot } from '@/lib/character-export-snapshot';
import { saveWorldBook } from '@/lib/worldbook-db';
import { DEFAULT_ENTRY } from '@/types/worldbook';
import { createMemFs } from '@/lib/vault/fs';
import { createVault } from '@/lib/vault/vault-backend';
import { setActiveVault } from '@/lib/vault/active';
import { createSTCloudClient } from '@/lib/st-cloud/protocol';
import * as cloudRuntime from '@/lib/st-cloud/runtime';
import * as runtime from '@/lib/runtime';
import * as toasts from '@/hooks/use-toast';
import type { ArchiveCharacter } from '@/types/archive';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => { setActiveVault(null); vi.restoreAllMocks(); });

it.each(['missing', 'unreadable', 'choose', 'cancel', 'removed-after-choice'] as const)('prepares live bindings before cloud writes: %s', async scenario => {
  const fs = createMemFs();
  setActiveVault(createVault(fs));
  const character: ArchiveCharacter = {
    id: 'review-synthetic-character', name: 'Synthetic review card', tags: [], status: '未开始', createdAt: 1, updatedAt: 1,
    sourcePath: 'st-cloud://review-synthetic/characters/synthetic.png',
    card: { spec: 'chara_card_v2', data: { name: 'Synthetic review card', description: 'synthetic only',
      character_book: { entries: [{ keys: [], content: 'SYNTHETIC_STALE_BOOK', enabled: true }] } } },
    assets: [{ kind: 'worldbook', assetId: 'synthetic-missing-book', relations: ['embedded'] }],
  };
  if (scenario !== 'missing') {
    character.assets = (scenario === 'unreadable' ? ['book-a'] : ['book-a', 'book-b']).map(assetId => ({ kind: 'worldbook', assetId, relations: ['embedded'] }));
    for (const id of ['book-a', 'book-b']) await saveWorldBook({ id, title: id, createdAt: 1, updatedAt: 1,
      worldbook: { entries: { '0': { ...DEFAULT_ENTRY, uid: 0, content: `SYNTHETIC_LIVE_${id}` } } } });
  }
  await saveCharacter(character);
  if (scenario === 'missing') await expect(buildCharacterExportSnapshot(character.id)).rejects.toThrow('当前绑定世界书不存在');
  if (scenario === 'unreadable') {
    // Reopen to avoid the legitimate read cache populated while saving the bindings.
    setActiveVault(createVault(fs));
    const read = fs.readText.bind(fs);
    vi.spyOn(fs, 'readText').mockImplementation(path => path.startsWith('资产/世界书/')
      ? Promise.reject(new Error('Synthetic read rejected')) : read(path));
  }
  const writes: unknown[] = [];
  const client = createSTCloudClient({ connectionId: 'review-synthetic', transport: {
    mode: 'companion-window', async request(req) {
      if (req.path !== '/api/characters/merge-attributes') throw Error('Unexpected synthetic route');
      writes.push(req.body);
      return { status: 200, headers: {}, data: {} };
    },
  } });
  vi.spyOn(runtime, 'isTauri').mockReturnValue(true);
  vi.spyOn(cloudRuntime, 'resolveCloudClient').mockResolvedValue({
    connection: { id: 'review-synthetic', name: 'Synthetic cloud', baseUrl: 'https://example.invalid', keepAlive: false, createdAt: 1, updatedAt: 1 },
    client, companion: { open: false, connectionId: null, origin: null, ready: false, generating: false,
      currentAvatar: null, currentCharacterName: null, currentChat: null, currentFloors: 0 },
  });
  vi.spyOn(cloudRuntime, 'reloadCloudCompanionIfOpen').mockResolvedValue(false);
  const toast = vi.fn();
  vi.spyOn(toasts, 'useToast').mockReturnValue({ toast, toasts: [], dismiss: vi.fn() });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<CloudCharacterActions character={character} />));
    const button = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('推回云端实测'));
    expect(button).toBeTruthy();
    await act(async () => { button!.click(); });
    expect(writes).toHaveLength(0);
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: '已推回云酒馆「Synthetic cloud」' }));
    if (['choose', 'cancel', 'removed-after-choice'].includes(scenario)) {
      expect(document.querySelector('[role="dialog"]')).toHaveTextContent('选择本次推回的世界书');
      if (scenario === 'cancel') {
        const close = document.querySelector<HTMLButtonElement>('[role="dialog"] button:last-child')!;
        await act(async () => close.click());
        expect(document.querySelector('[role="dialog"]')).toBeNull();
        expect(writes).toHaveLength(0);
        return;
      }
      if (scenario === 'removed-after-choice') await saveCharacter({ ...character, assets: [] });
      const choice = [...document.querySelectorAll('button')].find(b => b.textContent === 'book-b')!;
      await act(async () => choice.click());
      if (scenario === 'choose') {
        expect(writes).toHaveLength(1);
        expect(writes[0]).toMatchObject({ data: { character_book: { entries: [{ content: 'SYNTHETIC_LIVE_book-b' }] } } });
        expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: '已推回云酒馆「Synthetic cloud」' }));
        return;
      }
    }
    expect(writes).toHaveLength(0);
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: '推回角色卡到云酒馆失败', variant: 'destructive' }));
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
