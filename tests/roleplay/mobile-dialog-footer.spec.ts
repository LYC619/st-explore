import { test, expect, type Page } from '@playwright/test';

async function seedNotes(page: Page) {
  await page.route('**/*', route => ['127.0.0.1', 'localhost'].includes(new URL(route.request().url()).hostname)
    ? route.continue() : route.abort());
  await page.goto('/');
  const id = await page.evaluate(async () => {
    const tours = await import('/src/lib/tour-steps.ts'); tours.TOUR_MODULES.forEach(tours.setTourCompleted);
    const db = await import('/src/lib/archive-db.ts');
    const card = db.buildCharacterFromCard({ name: '合成按钮间距角色' });
    await db.saveCharacter(card);
    return card.id;
  });
  await page.goto(`/character/${id}`);
  await page.getByRole('tab', { name: /^备注/ }).click();
  return id;
}

async function openNote(page: Page) {
  await page.getByRole('button', { name: '新建备注', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '新建备注', exact: true });
  await dialog.getByRole('textbox', { name: '备注正文', exact: true }).fill('合成按钮间距备注');
  await dialog.evaluate(async element => { await Promise.all(element.getAnimations().map(animation => animation.finished)); });
  return dialog;
}

async function readNotes(page: Page, id: string) {
  return page.evaluate(async id => (await (await import('/src/lib/archive-db.ts')).getCharacter(id))!.notes ?? [], id);
}

test.describe('touch dialog footers', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });

  test('default note footer cancels at the visible upper edge without saving', async ({ page }) => {
    const id = await seedNotes(page);
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    const dialog = await openNote(page);
    const cancel = (await dialog.getByRole('button', { name: '取消', exact: true }).boundingBox())!;
    await page.touchscreen.tap(cancel.x + cancel.width / 2, cancel.y + 2);
    await expect(dialog).toHaveCount(0);
    expect(await readNotes(page, id)).toEqual([]);
    await page.reload();
    expect(await readNotes(page, id)).toEqual([]);
  });

  test('note Save persists and alert-dialog Cancel at its upper edge keeps the note', async ({ page }) => {
    const id = await seedNotes(page);
    const dialog = await openNote(page);
    await dialog.getByRole('button', { name: '保存', exact: true }).tap();
    await expect(dialog).toHaveCount(0);
    await expect.poll(async () => (await readNotes(page, id)).map(note => note.body)).toEqual(['合成按钮间距备注']);
    await page.getByRole('button', { name: '删除备注', exact: true }).tap();
    const confirm = page.getByRole('alertdialog');
    await confirm.evaluate(async element => { await Promise.all(element.getAnimations().map(animation => animation.finished)); });
    const cancel = (await confirm.getByRole('button', { name: '取消', exact: true }).boundingBox())!;
    await page.touchscreen.tap(cancel.x + cancel.width / 2, cancel.y + 2);
    await expect(confirm).toHaveCount(0);
    await page.reload();
    expect((await readNotes(page, id)).map(note => note.body)).toEqual(['合成按钮间距备注']);
  });
});

test('desktop default and custom footers keep their horizontal button spacing', async ({ page }) => {
  await seedNotes(page);
  const dialog = await openNote(page);
  const cancel = (await dialog.getByRole('button', { name: '取消', exact: true }).boundingBox())!;
  const save = (await dialog.getByRole('button', { name: '保存', exact: true }).boundingBox())!;
  expect(Math.abs(save.y - cancel.y)).toBeLessThan(1);
  expect(save.x - cancel.x - cancel.width).toBeCloseTo(8, 0);
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await page.goto('/play');
  await page.getByRole('button', { name: '续聊使用帮助', exact: true }).click();
  const guide = page.getByRole('dialog', { name: '聊天与记忆指南' });
  await guide.evaluate(async element => { await Promise.all(element.getAnimations().map(animation => animation.finished)); });
  const know = (await guide.getByRole('button', { name: '知道了', exact: true }).boundingBox())!;
  const model = (await guide.getByRole('button', { name: '配置主模型', exact: true }).boundingBox())!;
  expect(Math.abs(know.y - model.y)).toBeLessThan(1);
  expect(model.x - know.x - know.width).toBeCloseTo(8, 0);
});
