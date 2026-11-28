import { expect, it } from 'vitest';
import { button, click, db, dialog, editInput, fixture, go, mount, navigationTests, save, tab } from './asset-navigation-test-support';

navigationTests('preset');

it('includes originalData fields in the dirty and saved baselines', async () => {
  await mount('preset');
  await tab('衔接与包裹格式');
  const input = document.querySelector<HTMLTextAreaElement>('textarea')!;
  await editInput(input, 'changed field');
  await go('?assetId=B');
  expect(dialog()).not.toBeNull();
  await click(button('继续编辑', dialog()!));
  await save('preset');
  expect(db.preset.save.mock.calls.at(-1)![0].preset.originalData.impersonation_prompt).toBe('changed field');
  await go('?assetId=B');
  expect(dialog()).toBeNull();
});

it('includes embedded regex rules in the dirty and saved baselines', async () => {
  await mount('preset');
  await tab('正则（1）');
  await click(document.querySelector('[role="tabpanel"][data-state="active"] [role="switch"]'));
  await go('?assetId=B');
  expect(dialog()).not.toBeNull();
  await click(button('继续编辑', dialog()!));
  await save('preset');
  expect(db.preset.save.mock.calls.at(-1)![0].preset.regexRules[0].disabled).toBe(true);
  await go('?assetId=B');
  expect(dialog()).toBeNull();
});

it('renaming a preset through the character editor persists the entered name in its new private copy', async () => {
  await mount('preset', '?assetId=A&characterId=char1');
  await editInput(document.querySelector('input[aria-label="预设名称"]')!, 'Synthetic renamed preset');
  await save('preset');
  expect(db.preset.save).toHaveBeenCalledTimes(1);
  expect(db.preset.save.mock.calls[0][0].title).toBe('Synthetic renamed preset');
});

it('renaming also reaches an existing character-specific copy', async () => {
  const base = fixture('preset', 'A');
  db.preset.all.mockResolvedValue([
    base,
    {
      ...base,
      id: 'private',
      title: 'Old private name',
      derived: { derivedFrom: 'A', characterId: 'char1', diverged: true, createdAt: 1, updatedAt: 1 },
    },
  ]);
  await mount('preset', '?assetId=A&characterId=char1');
  await editInput(document.querySelector('input[aria-label="预设名称"]')!, 'Synthetic renamed private');
  await save('preset');
  expect(db.preset.save.mock.calls[0][0]).toMatchObject({ id: 'private', title: 'Synthetic renamed private' });
});
