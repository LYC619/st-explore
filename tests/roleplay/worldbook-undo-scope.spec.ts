import { test, expect, type Page } from '@playwright/test';

// Promoted from organizer/reproduce.cjs. The historical defect assertions stay
// untouched; these use fresh browser repositories and assert the repaired UI.
const title = (name: string) => `整理世界书${name}`;
const row = (page: Page, key: string) => page.locator(`[data-entry-key="${key}"]`);
const undoButton = (page: Page) => page.getByRole('button', { name: '撤销', exact: true });

async function seed(page: Page, firstEnabled = true) {
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    return ['127.0.0.1', 'localhost'].includes(url.hostname) || ['data:', 'blob:'].includes(url.protocol)
      ? route.continue() : route.abort();
  });
  await page.goto('/');
  await page.evaluate(async enabled => {
    const tours = await import('/src/lib/tour-steps.ts'); tours.TOUR_MODULES.forEach(tours.setTourCompleted);
    const db = await import('/src/lib/worldbook-db.ts');
    const { DEFAULT_ENTRY } = await import('/src/types/worldbook.ts');
    for (const name of ['甲', '乙']) {
      await db.saveWorldBook({ id: `undo-scope-${name}`, title: `整理世界书${name}`, createdAt: 1, updatedAt: 1,
        worldbook: { entries: Object.fromEntries(['城', '河', '山'].map((place, uid) => [String(uid), {
          ...DEFAULT_ENTRY, uid, comment: name + place, content: `${name}${place}原文`, key: [name + place],
          enabled: name === '甲' && uid === 0 ? enabled : true,
        }])) } });
    }
  }, firstEnabled);
  await page.goto('/assets?tab=worldbook');
  await page.getByText(title('甲'), { exact: true }).click();
  await expect(page.getByRole('textbox', { name: '世界书名称' })).toHaveValue(title('甲'));
}

async function readBooks(page: Page) {
  return page.evaluate(async () => {
    const db = await import('/src/lib/worldbook-db.ts');
    return Promise.all(['甲', '乙'].map(async name => (await db.getWorldBook(`undo-scope-${name}`))!.worldbook));
  });
}

async function select(page: Page, key: string, shift = false) {
  await row(page, key).locator('span').filter({ has: page.getByRole('checkbox') }).click({ modifiers: shift ? ['Shift'] : [] });
}

async function beginBatch(page: Page) {
  await page.getByRole('button', { name: '批量', exact: true }).click();
  await select(page, '0');
  await expect(page.getByText('已选 1 项', { exact: true })).toBeVisible();
}

async function switchBook(page: Page, name: string, via: 'search' | 'recent' = 'search') {
  if (via === 'search') {
    await page.getByRole('textbox', { name: '全局搜索', exact: true }).fill(title(name));
    await page.getByRole('button', { name: title(name), exact: true }).click();
  } else {
    await page.getByRole('button', { name: '最近打开', exact: true }).click();
    await page.getByRole('dialog').getByText(title(name), { exact: true }).click();
  }
  await expect(page.getByRole('textbox', { name: '世界书名称' })).toHaveValue(title(name));
  await expect(row(page, '0')).toContainText(`${name}城原文`);
}

async function save(page: Page) {
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByRole('main').getByRole('status').filter({ hasText: /^已保存$/ })).toBeVisible();
}

async function reopen(page: Page, name: string) {
  await page.getByRole('button', { name: '附属库', exact: true }).click();
  await page.getByText(title(name), { exact: true }).click();
  await expect(page.getByRole('textbox', { name: '世界书名称' })).toHaveValue(title(name));
}

test('an old batch undo after global search cannot overwrite the next book or its saved content', async ({ page }) => {
  await seed(page, false);
  const [initialA, initialB] = await readBooks(page);
  await beginBatch(page);
  await page.getByRole('button', { name: '全部启用', exact: true }).click();
  await expect.poll(async () => (await readBooks(page))[0].entries['0'].enabled).toBe(true);
  await switchBook(page, '乙');
  await expect(page.getByRole('button', { name: '批量', exact: true })).toBeVisible();
  // Navigation removes the obsolete action; retained callbacks are also checked in Vitest.
  await expect(undoButton(page)).toHaveCount(0);
  await expect(row(page, '0')).toContainText('乙城原文');
  await save(page);
  expect(await readBooks(page)).toEqual([
    { ...initialA, entries: { ...initialA.entries, '0': { ...initialA.entries['0'], enabled: true } } }, initialB,
  ]);
  await reopen(page, '乙');
  await expect(row(page, '0')).toContainText('乙城原文');
  await page.reload();
  await expect(row(page, '0')).toContainText('乙城原文');
  expect((await readBooks(page))[1]).toEqual(initialB);
});

test('returning A → B → A cannot revive an old batch undo', async ({ page }) => {
  await seed(page, false);
  await beginBatch(page);
  await page.getByRole('button', { name: '全部启用', exact: true }).click();
  await expect.poll(async () => (await readBooks(page))[0].entries['0'].enabled).toBe(true);
  await switchBook(page, '乙');
  await switchBook(page, '甲');
  await expect(undoButton(page)).toHaveCount(0);
  await expect(row(page, '0').getByRole('switch')).toBeChecked();
  await save(page);
  expect((await readBooks(page))[0].entries['0'].enabled).toBe(true);
});

for (const via of ['recent', 'search'] as const) {
  test(`switching books through ${via} clears batch selection and Shift anchor before another edit`, async ({ page }) => {
    await seed(page);
    const [initialA, initialB] = await readBooks(page);
    await beginBatch(page);
    await switchBook(page, '乙', via);
    await expect(page.getByRole('button', { name: '批量', exact: true })).toBeVisible();
    await expect(page.locator('[data-batch-checked="true"]')).toHaveCount(0);
    await page.getByRole('button', { name: '批量', exact: true }).click();
    await expect(page.getByText('已选 0 项', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '全部停用', exact: true })).toBeDisabled();
    await select(page, '2', true);
    await expect(page.getByText('已选 1 项', { exact: true })).toBeVisible();
    await expect(page.locator('[data-batch-checked="true"]')).toHaveCount(1);
    await expect(row(page, '0')).not.toHaveAttribute('data-batch-checked', 'true');
    await page.getByRole('button', { name: '全部停用', exact: true }).click();
    await save(page);
    expect(await readBooks(page)).toEqual([initialA,
      { ...initialB, entries: { ...initialB.entries, '2': { ...initialB.entries['2'], enabled: false } } },
    ]);
    await reopen(page, '乙');
    await expect(row(page, '0').getByRole('switch')).toBeChecked();
    await expect(row(page, '2').getByRole('switch')).not.toBeChecked();
    await page.reload();
    await expect(row(page, '0').getByRole('switch')).toBeChecked();
    await expect(row(page, '2').getByRole('switch')).not.toBeChecked();
  });
}

test('same-book batch and single-delete undo still work after autosave and survive reopening', async ({ page }) => {
  await seed(page, false);
  const initial = await readBooks(page);
  await beginBatch(page);
  await page.getByRole('button', { name: '全部启用', exact: true }).click();
  await expect.poll(async () => (await readBooks(page))[0].entries['0'].enabled).toBe(true);
  await undoButton(page).click();
  await expect(row(page, '0').getByRole('switch')).not.toBeChecked();
  await save(page);
  await page.getByRole('button', { name: '完成', exact: true }).click();
  await row(page, '0').getByRole('button', { name: '删除此条目', exact: true }).click();
  await expect(row(page, '0')).toHaveCount(0);
  await expect(undoButton(page)).toBeVisible();
  await undoButton(page).click();
  await expect(row(page, '0')).toContainText('甲城原文');
  await save(page);
  expect(await readBooks(page)).toEqual(initial);
  await reopen(page, '甲');
  await expect(row(page, '0')).toContainText('甲城原文');
  await page.reload();
  await expect(row(page, '0').getByRole('switch')).not.toBeChecked();
});

test('single-delete undo cannot insert the deleted entry into another book', async ({ page }) => {
  await seed(page);
  const [, initialB] = await readBooks(page);
  await row(page, '0').getByRole('button', { name: '删除此条目', exact: true }).click();
  await expect.poll(async () => Object.keys((await readBooks(page))[0].entries)).toEqual(['1', '2']);
  await switchBook(page, '乙');
  await expect(undoButton(page)).toHaveCount(0);
  await expect(page.locator('[data-entry-key]')).toHaveCount(3);
  await save(page);
  expect((await readBooks(page))[1]).toEqual(initialB);
  await reopen(page, '乙');
  await expect(page.locator('[data-entry-key]')).toHaveCount(3);
  await page.reload();
  await expect(row(page, '0')).toContainText('乙城原文');
  expect((await readBooks(page))[1]).toEqual(initialB);
});

for (const replacement of ['blank', 'import'] as const) {
  test(`${replacement} starts a new book with an empty batch selection`, async ({ page }) => {
    await seed(page);
    const initial = await readBooks(page);
    await beginBatch(page);
    if (replacement === 'blank') {
      await page.getByRole('button', { name: '新建空白', exact: true }).click();
      await expect(page.getByRole('textbox', { name: '世界书名称' })).toHaveValue('新建世界书');
      await expect(page.locator('[data-entry-key]')).toHaveCount(0);
    } else {
      await page.locator('[data-tour="wb-import"] input[type="file"]').setInputFiles({
        name: '合成导入世界书.json', mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify({ entries: { '0': {
          uid: 0, comment: '导入条目', content: '合成导入正文', key: ['导入'], disable: false,
        } } })),
      });
      await page.getByRole('alertdialog').getByRole('button', { name: '替换当前', exact: true }).click();
      await expect(page.getByRole('textbox', { name: '世界书名称' })).toHaveValue('合成导入世界书');
      await expect(row(page, '0')).toContainText('合成导入正文');
    }
    await expect(page.getByRole('button', { name: '批量', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '批量', exact: true }).click();
    await expect(page.getByText('已选 0 项', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '全部停用', exact: true })).toBeDisabled();
    await expect(page.locator('[data-batch-checked="true"]')).toHaveCount(0);
    await save(page);
    expect(await readBooks(page)).toEqual(initial);
    await switchBook(page, '甲', 'recent');
    await expect(page.getByRole('button', { name: '批量', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '批量', exact: true }).click();
    await select(page, '2', true);
    await expect(page.getByText('已选 1 项', { exact: true })).toBeVisible();
  });
}
