import { test, expect, type Page } from '@playwright/test';

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });

test.beforeEach(async ({ page, baseURL }) => {
  await page.route('**/*', route => new URL(route.request().url()).origin === new URL(baseURL!).origin
    ? route.continue() : route.abort('blockedbyclient'));
  await page.goto('/');
  await page.getByRole('button', { name: '进入角色库', exact: true }).click();
  await expect(page.getByText('角色库还是空的', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
});

async function prepareImport(page: Page, name: string) {
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: '导入角色卡', exact: true }).last().click();
  await (await chooser).setFiles({
    name: `${name}.json`, mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({
      spec: 'chara_card_v2', spec_version: '2.0',
      data: { name, description: '合成触屏回归角色', first_mes: '合成开场白', extensions: {} },
    })),
  });
  const dialog = page.getByRole('dialog', { name: '确认导入角色卡' });
  await expect(dialog).toBeVisible();
  // Coordinates must be taken after the real dialog entrance animation finishes.
  await dialog.evaluate(async element => {
    await Promise.all(element.getAnimations().map(animation => animation.finished));
  });
  return dialog;
}

for (const position of ['top-edge', 'center'] as const) {
  test(`mobile import cancel at ${position} leaves the library empty after reload`, async ({ page }) => {
    const name = `合成取消回归-${position}`;
    const dialog = await prepareImport(page, name);
    const cancel = dialog.getByRole('button', { name: '取消', exact: true });
    const box = (await cancel.boundingBox())!;
    await page.touchscreen.tap(box.x + box.width / 2, box.y + (position === 'top-edge' ? 2 : box.height / 2));
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText('角色库还是空的', { exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByText('角色库还是空的', { exact: true })).toBeVisible();
    await expect(page.getByText(name, { exact: true })).toHaveCount(0);
  });
}

test('mobile import confirm still imports the selected card', async ({ page }) => {
  const name = '合成触屏确认导入';
  const dialog = await prepareImport(page, name);
  await dialog.getByRole('button', { name: '导入 1 张角色卡', exact: true }).tap();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText(name, { exact: true }).first()).toBeVisible();
  await page.reload();
  await expect(page.getByText(name, { exact: true }).first()).toBeVisible();
});
