import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CharacterHeader } from '@/components/character/CharacterHeader';
import { CharacterCardEditSection } from '@/components/character/CharacterCardEditSection';
import { StoryListSection } from '@/components/character/StoryListSection';
import { editsFromNormalized } from '@/lib/card-export';
import { buildStoryFromSession } from '@/lib/archive-db';
import { normalizeCharacterCard } from '@/lib/adapters/st';
import { createMemFs } from '@/lib/vault/fs';
import { createVault, type VaultBackend } from '@/lib/vault/vault-backend';
import { setActiveVault } from '@/lib/vault/active';
import type { ArchiveCharacter } from '@/types/archive';
import type { WorldBookItem } from '@/types/worldbook';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('Batch 2 character detail & story row controls', () => {
  let host: HTMLDivElement | null = null;
  let root: Root | null = null;
  let vault: VaultBackend;

  beforeEach(() => {
    localStorage.clear();
    vault = createVault(createMemFs());
    setActiveVault(vault);
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    host?.remove();
    host = null;
    setActiveVault(null);
  });

  it('CharacterHeader shows inline equipment badges only when equipped and routes to assets tab', async () => {
    const bareChar: ArchiveCharacter = {
      id: 'char-bare',
      name: '七濑胡桃',
      card: { name: '七濑胡桃', creator: 'mirrorange', description: '日常陪伴' },
      tags: [],
      status: '未开始',
      createdAt: 1,
      updatedAt: 1,
    };
    const bareNorm = normalizeCharacterCard(bareChar.card);

    await act(async () => {
      root!.render(
        <MemoryRouter>
          <CharacterHeader character={bareChar} norm={bareNorm} onPatch={vi.fn()} />
        </MemoryRouter>,
      );
    });
    await act(async () => { await Promise.resolve(); });
    expect(host!.querySelector('[data-header-loadout]')).toBeNull();

    await vault.repo<WorldBookItem>('worldbooks').put({
      id: 'wb-daily',
      title: '日常系统',
      worldbook: { entries: {} },
      createdAt: 1,
      updatedAt: 1,
    });
    const equippedChar: ArchiveCharacter = {
      ...bareChar,
      id: 'char-equipped',
      assets: [{ kind: 'worldbook', assetId: 'wb-daily', relations: ['primary'] }],
    };
    const onSelectTab = vi.fn();

    await act(async () => {
      root!.render(
        <MemoryRouter>
          <CharacterHeader character={equippedChar} norm={bareNorm} onPatch={vi.fn()} onSelectTab={onSelectTab} />
        </MemoryRouter>,
      );
    });
    await act(async () => { await Promise.resolve(); });

    const loadout = host!.querySelector('[data-header-loadout]');
    expect(loadout).not.toBeNull();
    expect(loadout!.textContent).toContain('日常系统');
    await act(async () => { loadout!.querySelector('button')!.click(); });
    expect(onSelectTab).toHaveBeenCalledWith('assets');
  });

  it('CharacterCardEditSection defaults to comfortable read mode and supports preview return & discard', async () => {
    const norm = normalizeCharacterCard({
      name: '艾莉娅',
      description: '北方雪原的守林少女。',
      scenario: '暴风雪初晴的木屋。',
    });
    const edits = editsFromNormalized(norm);
    const onSave = vi.fn().mockResolvedValue(true);
    const onDiscard = vi.fn();

    await act(async () => {
      root!.render(
        <CharacterCardEditSection
          edits={edits}
          displayName=""
          dirty={false}
          onEditChange={vi.fn()}
          onDisplayNameChange={vi.fn()}
          onSave={onSave}
          onDiscard={onDiscard}
          saving={false}
        />,
      );
    });

    expect(host!.querySelectorAll('textarea')).toHaveLength(0);
    expect(host!.textContent).toContain('北方雪原的守林少女。');

    const editBtn = Array.from(host!.querySelectorAll('button')).find((b) => b.textContent?.includes('编辑设定'))!;
    await act(async () => { editBtn.click(); });
    expect(host!.querySelectorAll('textarea').length).toBeGreaterThan(0);

    await act(async () => {
      root!.render(
        <CharacterCardEditSection
          edits={{ ...edits, description: '误改草稿' }}
          displayName=""
          dirty
          onEditChange={vi.fn()}
          onDisplayNameChange={vi.fn()}
          onSave={onSave}
          onDiscard={onDiscard}
          saving={false}
        />,
      );
    });

    const discardBtn = Array.from(host!.querySelectorAll('button')).find((b) => b.textContent?.includes('放弃修改'))!;
    await act(async () => { discardBtn.click(); });
    expect(onDiscard).toHaveBeenCalledTimes(1);
    expect(host!.querySelectorAll('textarea')).toHaveLength(0);

    const reopenBtn = Array.from(host!.querySelectorAll('button')).find((b) => b.textContent?.includes('编辑设定'))!;
    await act(async () => { reopenBtn.click(); });
    const saveBtn = Array.from(host!.querySelectorAll('button')).find((b) => b.textContent?.includes('保存修改'))!;
    await act(async () => { saveBtn.click(); });
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(host!.querySelectorAll('textarea')).toHaveLength(0);
  });

  it('StoryListSection triggers inline Processing action for the story', async () => {
    const story = buildStoryFromSession({
      id: 'st-row-1',
      title: '初始故事名',
      character: { name: '胡桃' },
      user: { name: '你' },
      messages: [{ id: 'm1', role: 'assistant', content: '你好' }],
      createdAt: 1,
    }, 'char-1');
    const onProcess = vi.fn();

    await act(async () => {
      root!.render(
        <StoryListSection
          stories={[story]}
          onRead={vi.fn()}
          onProcess={onProcess}
          onExport={vi.fn()}
          onDelete={vi.fn()}
          onCopy={vi.fn()}
          onPatchStory={vi.fn()}
          onRenameStory={vi.fn().mockResolvedValue(undefined)}
        />,
      );
    });

    const processBtn = Array.from(host!.querySelectorAll('button')).find((b) => b.textContent?.includes('处理'))!;
    await act(async () => { processBtn.click(); });
    expect(onProcess).toHaveBeenCalledWith(story.id);
  });
});
