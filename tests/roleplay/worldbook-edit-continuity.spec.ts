import { test, expect, type Page } from '@playwright/test';

const row = (page: Page, key = '0') => page.locator(`[data-entry-key="${key}"]`);

async function seed(page: Page, recovery = false) {
  await page.route('**/*', route => ['127.0.0.1', 'localhost'].includes(new URL(route.request().url()).hostname)
    ? route.continue() : route.abort());
  await page.goto('/');
  return page.evaluate(async recover => {
    const db = await import('/src/lib/archive-db.ts');
    const wb = await import('/src/lib/worldbook-db.ts');
    const { DEFAULT_ENTRY } = await import('/src/types/worldbook.ts');
    const tours = await import('/src/lib/tour-steps.ts');
    tours.TOUR_MODULES.forEach(tours.setTourCompleted);
    const worldbook = { entries: Object.fromEntries([0, 1, 2].map(uid => [String(uid), {
      ...DEFAULT_ENTRY, uid, comment: `合成设定${uid}`, content: `合成来源正文${uid}`, enabled: false,
    }])) };
    const sourceId = 'continuity-source';
    await wb.saveWorldBook({ id: sourceId, title: '合成共享世界书', worldbook, createdAt: 1, updatedAt: 1 });
    const card = db.buildCharacterFromCard({ name: '合成连续编辑角色' });
    card.assets = [{ kind: 'worldbook', assetId: sourceId, relations: ['embedded'] }];
    await db.saveCharacter(card);
    if (recover) {
      const { worldbookRecoveryKey } = await import('/src/hooks/use-worldbook-session.ts');
      const draft = structuredClone(worldbook);
      draft.entries['0'].content = '合成失败草稿正文';
      localStorage.setItem(worldbookRecoveryKey(sourceId), JSON.stringify({
        worldbook: draft, filename: '合成失败草稿', currentItemId: sourceId,
      }));
    }
    return { characterId: card.id, sourceId, worldbook };
  }, recovery);
}

async function readCharacterBook(page: Page, characterId: string) {
  return page.evaluate(async id => {
    const card = await (await import('/src/lib/archive-db.ts')).getCharacter(id);
    const ref = card!.assets!.find(asset => asset.kind === 'worldbook')!;
    return (await (await import('/src/lib/worldbook-db.ts')).getWorldBook(ref.assetId))!;
  }, characterId);
}

async function beginBatch(page: Page) {
  await page.getByRole('button', { name: '批量', exact: true }).click();
  await row(page).locator('span').filter({ has: page.getByRole('checkbox') }).click();
  await expect(page.getByText('已选 1 项', { exact: true })).toBeVisible();
}

async function assertFreshSelection(page: Page) {
  await expect(page.getByRole('button', { name: '批量', exact: true })).toBeVisible();
  await expect(page.locator('[data-batch-checked="true"]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '撤销', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '批量', exact: true }).click();
  await row(page, '2').locator('span').filter({ has: page.getByRole('checkbox') }).click({ modifiers: ['Shift'] });
  await expect(page.getByText('已选 1 项', { exact: true })).toBeVisible();
  await expect(row(page)).not.toHaveAttribute('data-batch-checked', 'true');
}

test('first character copy autosave keeps batch selection and undo attached to the copy', async ({ page }) => {
  const fixture = await seed(page);
  await page.goto(`/character/${fixture.characterId}`);
  await page.getByRole('tab', { name: /关联资产/ }).click();
  await page.getByRole('button', { name: '处理', exact: true }).click();
  await expect(row(page)).toContainText('合成来源正文0');
  await beginBatch(page);
  await page.getByRole('button', { name: '全部启用', exact: true }).click();
  await expect.poll(async () => (await readCharacterBook(page, fixture.characterId)).id).not.toBe(fixture.sourceId);
  const copyId = (await readCharacterBook(page, fixture.characterId)).id;
  await expect(page).toHaveURL(new RegExp(`assetId=${copyId}`));
  await expect(page.getByText('已选 1 项', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '撤销', exact: true }).click();
  await expect.poll(async () => (await readCharacterBook(page, fixture.characterId)).worldbook).toEqual(fixture.worldbook);
  expect(await page.evaluate(async id => (await (await import('/src/lib/worldbook-db.ts')).getWorldBook(id))!.worldbook, fixture.sourceId)).toEqual(fixture.worldbook);
  expect((await readCharacterBook(page, fixture.characterId)).id).toBe(copyId);
  await page.reload();
  await expect(row(page).getByRole('switch')).not.toBeChecked();
  expect((await readCharacterBook(page, fixture.characterId)).worldbook).toEqual(fixture.worldbook);
});

test('first save of an unsaved worldbook preserves the current batch action and undo', async ({ page }) => {
  const fixture = await seed(page);
  await page.evaluate(book => {
    sessionStorage.removeItem('wb-active-session');
    sessionStorage.setItem('ai-worldbook-import', JSON.stringify(book));
  }, fixture.worldbook);
  await page.goto('/worldbook');
  await expect(page.getByRole('textbox', { name: '世界书名称' })).toHaveValue('AI 提取的世界书');
  await beginBatch(page);
  await page.getByRole('button', { name: '全部启用', exact: true }).click();
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByRole('main').getByRole('status').filter({ hasText: /^已保存$/ })).toBeVisible();
  await expect(page.getByText('已选 1 项', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '撤销', exact: true }).click();
  await expect(row(page).getByRole('switch')).not.toBeChecked();
  await expect.poll(() => page.evaluate(async () => (await (await import('/src/lib/worldbook-db.ts')).getAllWorldBooks())
    .find(item => item.title === 'AI 提取的世界书')!.worldbook)).toEqual(fixture.worldbook);
});

test('restoring source content clears batch selection and its obsolete undo', async ({ page }) => {
  const fixture = await seed(page);
  const copyId = await page.evaluate(async ({ sourceId, characterId, worldbook }) => {
    const wb = await import('/src/lib/worldbook-db.ts');
    const id = 'continuity-existing-copy';
    const copy = structuredClone(worldbook);
    copy.entries['0'].content = '合成副本正文';
    await wb.saveWorldBook({ id, title: '合成角色副本', worldbook: copy, createdAt: 1, updatedAt: 1,
      derived: { derivedFrom: sourceId, characterId, diverged: true, createdAt: 1, updatedAt: 1 } });
    return id;
  }, fixture);
  await page.goto(`/worldbook?assetId=${copyId}`);
  await beginBatch(page);
  await page.getByRole('button', { name: '全部启用', exact: true }).click();
  await page.getByRole('button', { name: '恢复来源内容', exact: true }).click();
  await expect(row(page)).toContainText('合成来源正文0');
  await assertFreshSelection(page);
  await expect.poll(() => page.evaluate(async id => (await (await import('/src/lib/worldbook-db.ts')).getWorldBook(id))!.worldbook, copyId)).toEqual(fixture.worldbook);
  await page.reload();
  await expect(row(page)).toContainText('合成来源正文0');
});

test('restoring a failed draft clears selection and its obsolete undo before saving', async ({ page }) => {
  const fixture = await seed(page, true);
  await page.goto(`/worldbook?assetId=${fixture.sourceId}`);
  await expect(page.getByRole('button', { name: '恢复草稿并重试保存', exact: true })).toBeVisible();
  await beginBatch(page);
  await page.getByRole('button', { name: '全部启用', exact: true }).click();
  await page.getByRole('button', { name: '恢复草稿并重试保存', exact: true }).click();
  await expect(row(page)).toContainText('合成失败草稿正文');
  await assertFreshSelection(page);
  await expect.poll(() => page.evaluate(async id => (await (await import('/src/lib/worldbook-db.ts')).getWorldBook(id))!.worldbook.entries['0'].content, fixture.sourceId)).toBe('合成失败草稿正文');
  await page.reload();
  await expect(row(page)).toContainText('合成失败草稿正文');
});
