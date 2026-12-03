import { test, expect, type Page } from '@playwright/test';

async function openFixture(page: Page) {
  await page.route('**/*', route => {
    const { hostname } = new URL(route.request().url());
    return ['127.0.0.1', 'localhost', '[::1]'].includes(hostname) ? route.continue() : route.abort();
  });
  await page.goto('/');
  await expect(page.locator('main')).toBeVisible();
  const fixture = await page.evaluate(async () => {
    localStorage.setItem('ste-tag-migration-v2-notice', '1');
    (await import('/src/lib/tour-steps.ts')).setTourCompleted('home');
    const db = await import('/src/lib/archive-db.ts');
    const character = db.buildCharacterFromCard({ name: '合成撤销角色' });
    await db.saveCharacter(character);
    const main = ['主线开场：在书店。', '主线提问：地图在哪里？', '主线回答：地图在桌上。'];
    const branch = ['支线开场：在档案室。', '支线提问：档案在哪里？', '支线回答：档案在柜里。'];
    const messages = (texts: string[]) => texts.map((content, index) => ({
      id: `synthetic-message-${index}`, role: index === 1 ? 'user' as const : 'assistant' as const, content,
    }));
    const story = db.buildStoryFromSession({
      id: 'synthetic-undo-session', title: '合成撤销故事', createdAt: 1,
      user: { name: '合成玩家' }, character: { name: character.name }, messages: messages(main),
    }, character.id);
    // Copies may retain session/message IDs. The branch identity still scopes the undo.
    const line = db.buildBranchFromSession({ ...structuredClone(story.session), messages: messages(branch) }, '合成档案支线');
    story.branches = [line];
    await db.saveArchiveStory(story);
    return { storyId: story.id, branchId: line.id, main, branch };
  });
  await page.goto(`/chat?storyId=${fixture.storyId}&branch=${fixture.branchId}`);
  await expect(page.getByText(fixture.branch[0], { exact: true })).toBeVisible();
  return fixture;
}

async function readLines(page: Page, storyId: string) {
  return page.evaluate(async id => {
    const story = await (await import('/src/lib/archive-db.ts')).getArchiveStory(id);
    if (!story?.branches?.[0]) throw new Error('Synthetic undo story missing');
    return {
      main: story.session.messages.map((message: { content: string }) => message.content),
      branch: story.branches[0].session.messages.map((message: { content: string }) => message.content),
    };
  }, storyId);
}

const edited = '支线修改后：档案已归还。';

async function editBranch(page: Page) {
  await page.getByRole('button', { name: '编辑第 2 楼', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('楼层正文', { exact: true }).fill(edited);
  await dialog.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText('已修改该楼', { exact: true })).toBeVisible();
}

test('undo in the original branch restores its floor and remains correct after reload', async ({ page }) => {
  const fixture = await openFixture(page);
  await editBranch(page);
  await expect.poll(() => readLines(page, fixture.storyId)).toEqual({
    main: fixture.main, branch: [...fixture.branch.slice(0, 2), edited],
  });
  await page.getByRole('button', { name: '撤销', exact: true }).click();
  await expect(page.getByText(fixture.branch[2], { exact: true })).toBeVisible();
  await expect.poll(() => readLines(page, fixture.storyId)).toEqual({ main: fixture.main, branch: fixture.branch });
  await page.reload();
  await expect(page.getByText(fixture.branch[2], { exact: true })).toBeVisible();
  expect(await readLines(page, fixture.storyId)).toEqual({ main: fixture.main, branch: fixture.branch });
});

test('an old branch undo cannot overwrite the main line or its persisted content', async ({ page }) => {
  const fixture = await openFixture(page);
  await editBranch(page);
  await page.getByTitle('切换故事主线或分支', { exact: true }).click();
  await page.getByRole('menuitem', { name: /^主线/ }).click();
  await expect(page.getByText(fixture.main[0], { exact: true })).toBeVisible();
  expect(new URL(page.url()).searchParams.get('branch') ?? '').toBe('');
  const expected = { main: fixture.main, branch: [...fixture.branch.slice(0, 2), edited] };
  expect(await readLines(page, fixture.storyId)).toEqual(expected);

  // Remove the obsolete action; Vitest also retains and invokes its guarded callback.
  await expect(page.getByRole('button', { name: '撤销', exact: true })).toHaveCount(0);
  await expect(page.getByText(fixture.main[2], { exact: true })).toBeVisible();
  // Let the 800ms autosave window pass so a delayed polluted write cannot pass unnoticed.
  await page.waitForTimeout(1100);
  expect(await readLines(page, fixture.storyId)).toEqual(expected);
  await page.reload();
  await expect(page.getByText(fixture.main[2], { exact: true })).toBeVisible();
  expect(await readLines(page, fixture.storyId)).toEqual(expected);
  await page.getByTitle('切换故事主线或分支', { exact: true }).click();
  await page.getByRole('menuitem', { name: /合成档案支线/ }).click();
  await expect(page.getByText(edited, { exact: true })).toBeVisible();
});
