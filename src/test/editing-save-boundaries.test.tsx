import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createMemFs } from '@/lib/vault/fs';
import { createVault } from '@/lib/vault/vault-backend';
import { setActiveVault } from '@/lib/vault/active';
import { buildCharacterFromCard, buildStoryFromSession, getCharacter, getArchiveStory } from '@/lib/archive-db';
import { clearToastsForModal } from '@/hooks/use-toast';
import { normalizeCharacterCard } from '@/lib/png-parser';
import { buildCloudSourcePath, createSTCloudClient, handleCloudCapsuleAction } from '@/lib/st-cloud';
import * as cloudRuntime from '@/lib/st-cloud/runtime';

// Only page chrome is omitted. Editors, routing, save queues and file repositories remain real.
vi.mock('@/components/AppLayout', () => ({ AppLayout: ({ children, mobileDrawer }: { children?: React.ReactNode; mobileDrawer?: React.ReactNode }) => <div>{mobileDrawer}{children}</div> }));
import CharacterPage from '@/pages/CharacterPage';
import StoryWorkspace from '@/pages/StoryWorkspace';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLDivElement;
let fs: ReturnType<typeof createMemFs>;
let vault: ReturnType<typeof createVault>;

beforeEach(async () => {
  localStorage.clear(); sessionStorage.clear(); clearToastsForModal();
  localStorage.setItem('ste-language', 'zh-CN');
  fs = createMemFs();
  await fs.writeText('库信息.json', JSON.stringify({ schemaVersion: 2 }));
  vault = createVault(fs); setActiveVault(vault);
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  vi.stubGlobal('ResizeObserver', class {
    constructor(private callback: ResizeObserverCallback) {}
    observe(target: Element) {
      const rect = target.getBoundingClientRect();
      const size = [{ inlineSize: rect.width, blockSize: rect.height }];
      this.callback([{ target, contentRect: rect, borderBoxSize: size, contentBoxSize: size, devicePixelContentBoxSize: size }], this as unknown as ResizeObserver);
    }
    unobserve() {} disconnect() {}
  });
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  HTMLElement.prototype.scrollTo = () => {}; Element.prototype.scrollIntoView = () => {};
  Element.prototype.hasPointerCapture = () => false; Element.prototype.setPointerCapture = () => {}; Element.prototype.releasePointerCapture = () => {};
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => ({ top: 0, left: 0, width: 1000, height: 800, right: 1000, bottom: 800, x: 0, y: 0, toJSON: () => ({}) }));
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); clearToastsForModal(); setActiveVault(null); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find(el => el.textContent?.trim() === name)!;
async function click(el: HTMLElement) { expect(el).toBeTruthy(); await act(async () => el.click()); }
async function enter(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  expect(el).toBeTruthy();
  await act(async () => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function settle() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 80)); }); }
async function mount(path: string) {
  const router = createMemoryRouter([
    { path: '/character/:id', element: <CharacterPage /> },
    { path: '/story/:id', element: <StoryWorkspace /> },
    { path: '/chat', element: <div>Review chat destination</div> },
    { path: '/done', element: <div>Review destination</div> },
  ], { initialEntries: [path] });
  await act(async () => root.render(<RouterProvider router={router} />));
  await settle();
  return router;
}

it.each(['description', 'displayName', 'restoredDisplayName'] as const)('keeps newer character %s input dirty until a second save succeeds', async field => {
  const newerValue = field === 'restoredDisplayName' ? '' : 'Review newer version B';
  const character = buildCharacterFromCard({ name: 'Review character', description: 'Review original' });
  await vault.repo('characters').put(character);
  await mount(`/character/${character.id}?tab=card-edit`);
  await click(button('编辑设定'));
  const description = () => [...document.querySelectorAll<HTMLLabelElement>('label')].find(el => el.textContent?.startsWith(field === 'description' ? '人设与外貌设定' : '展示名'))!.querySelector<HTMLInputElement | HTMLTextAreaElement>('input,textarea')!;
  const savedValue = async () => {
    const saved = (await getCharacter(character.id))!;
    return field === 'description' ? normalizeCharacterCard(saved.card).description : (saved.displayMeta?.name ?? '');
  };
  await enter(description(), 'Review saved version A');
  const write = fs.writeText.bind(fs);
  let release!: () => void;
  let entered = false;
  vi.spyOn(fs, 'writeText').mockImplementation(async (path, contents) => {
    if (!entered && contents.includes('Review saved version A')) {
      entered = true;
      await new Promise<void>(resolve => { release = resolve; });
    }
    await write(path, contents);
  });
  await click(button('保存修改'));
  expect(entered).toBe(true);
  expect(description()).not.toBeDisabled();
  await enter(description(), newerValue);
  expect(description()).toHaveValue(newerValue);
  await act(async () => release());
  await settle();
  expect(await savedValue()).toBe('Review saved version A');
  expect(description()).toHaveValue(newerValue);
  const beforeUnload = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(beforeUnload);
  expect(beforeUnload.defaultPrevented).toBe(true);
  await click(button('保存修改'));
  await settle();
  expect(await savedValue()).toBe(newerValue);
  await click(button('编辑设定'));
  expect(description()).toHaveValue(newerValue);
  const savedUnload = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(savedUnload);
  expect(savedUnload.defaultPrevented).toBe(false);
});

it.each(['before-edit', 'draft', 'pending-save'] as const)('preserves capsule floors through a %s workbench edit and departure', async phase => {
  const character = buildCharacterFromCard({ name: 'Actor', description: 'Synthetic' });
  await vault.repo('characters').put(character);
  const story = buildStoryFromSession({
    id: 'cloud-session', title: 'Scene', createdAt: 1, character: { name: 'Actor' }, user: { name: 'User' },
    messages: [{ id: 'm1', name: 'Actor', role: 'assistant', timestamp: 1700000000000, content: 'First', rawData: {} }],
  }, character.id);
  const connectionId = 'conn_ui';
  story.sourcePath = buildCloudSourcePath(connectionId, 'chats/Actor/scene.jsonl');
  await vault.repo('archiveStories').put(story);
  const jsonl = [
    { character_name: 'Actor', user_name: 'User', chat_metadata: {} },
    { name: 'Actor', is_user: false, mes: 'First', send_date: 1700000000000 },
    { name: 'User', is_user: true, mes: 'Second', send_date: 1700000001000 },
  ].map(row => JSON.stringify(row)).join('\n');
  const client = createSTCloudClient({ connectionId, transport: {
    mode: 'companion-window',
    async request(req) {
      if (req.path !== '/api/chats/export') return { status: 404, headers: {}, data: {} };
      return { status: 200, headers: {}, data: { result: jsonl } };
    },
  } });
  vi.spyOn(cloudRuntime, 'resolveCloudClient').mockResolvedValue({
    client,
    connection: { id: connectionId, name: 'Test', baseUrl: 'https://example.com', createdAt: 1, updatedAt: 1, keepAlive: true },
    companion: { open: true, ready: true, generating: false, connectionId, origin: 'https://example.com', currentAvatar: 'Actor.png', currentCharacterName: 'Actor', currentChat: 'scene', currentFloors: 2 },
  });
  const router = await mount(`/story/${story.id}`);
  const edit = async () => {
    await click(document.querySelector<HTMLElement>('[aria-label="编辑第 0 楼"]')!);
    await enter(document.querySelector<HTMLTextAreaElement>('#content')!, 'Edited');
  };
  if (phase !== 'before-edit') await edit();
  if (phase === 'pending-save') await click(button('保存修改'));
  await act(async () => {
    await handleCloudCapsuleAction({ connectionId, action: 'pull-current-chat', avatar: 'Actor.png', chatFile: 'scene' });
  });
  await settle();
  expect(host.querySelector('[aria-label="编辑第 1 楼"]')).toBeTruthy();
  if (phase === 'before-edit') await edit();
  if (phase !== 'pending-save') {
    expect(document.querySelector('#content')).toHaveValue('Edited');
    await click(button('保存修改'));
  }
  await act(async () => { await router.navigate('/done'); });
  await settle();
  expect(router.state.location.pathname).toBe('/done');
  expect((await getArchiveStory(story.id))!.session.messages.map(message => message.content)).toEqual(['Edited', 'Second']);
});

it.each(['back', 'direct', 'summary'] as const)('keeps the story draft on failed %s departure and saves before retry', async departure => {
  const story = buildStoryFromSession({ id: 'review-session', title: 'Review story', createdAt: 1,
    character: { name: 'Review character' }, user: { name: 'Review user' },
    messages: [{ id: 'm1', role: 'assistant', content: 'Review original floor', rawData: {} }] });
  await vault.repo('archiveStories').put(story);
  const router = await mount(`/story/${story.id}`);
  await click(document.querySelector<HTMLElement>('[aria-label="编辑第 0 楼"]')!);
  await enter(document.querySelector<HTMLTextAreaElement>('#content')!, 'Review unsaved edited floor');
  await click(button('保存修改'));
  if (departure === 'summary') await click(button('分卷总结'));
  const write = fs.writeText.bind(fs);
  let failures = 0;
  let reject = true;
  vi.spyOn(fs, 'writeText').mockImplementation(async (path, contents) => {
    if (reject && contents.includes('Review unsaved edited floor')) { failures++; throw new Error('Synthetic disk write rejected'); }
    await write(path, contents);
  });
  // Use the actual StoryWorkspace back control (the unbound story returns to /chat).
  if (departure === 'direct') await act(async () => { await router.navigate('/done'); });
  else await click(button('聊天处理'));
  await settle();
  expect(failures).toBeGreaterThan(0);
  expect(router.state.location.pathname).toBe(`/story/${story.id}`);
  expect((await getArchiveStory(story.id))!.session.messages[0].content).toBe('Review original floor');
  if (departure === 'summary') await act(async () => { await router.navigate(`/story/${story.id}?view=read`); });
  await click(document.querySelector<HTMLElement>('[aria-label="编辑第 0 楼"]')!);
  expect(document.querySelector('#content')).toHaveValue('Review unsaved edited floor');
  await click(button('保存修改'));
  const beforeUnload = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(beforeUnload);
  expect(beforeUnload.defaultPrevented).toBe(true);
  reject = false;
  await click(button('聊天处理'));
  await settle();
  expect(router.state.location.pathname).toBe('/chat');
  expect((await getArchiveStory(story.id))!.session.messages[0].content).toBe('Review unsaved edited floor');
});

it('requires confirmation for a summary draft created while waiting for the story to save', async () => {
  const story = buildStoryFromSession({ id: 'waiting-session', title: 'Synthetic waiting story', createdAt: 1,
    character: { name: 'Synthetic character' }, user: { name: 'Synthetic user' },
    messages: [{ id: 'm1', role: 'assistant', content: 'Synthetic floor', rawData: {} }] });
  await vault.repo('archiveStories').put(story);
  const router = await mount(`/story/${story.id}?view=volume`);
  const write = fs.writeText.bind(fs);
  let release!: () => void;
  let waiting = false;
  vi.spyOn(fs, 'writeText').mockImplementation(async (path, contents) => {
    if (!waiting && contents.includes('Synthetic floor')) {
      waiting = true;
      await new Promise<void>(resolve => { release = resolve; });
    }
    await write(path, contents);
  });
  await click(button('聊天处理'));
  expect(waiting).toBe(true);
  expect(router.state.location.pathname).toBe(`/story/${story.id}`);
  await click(document.querySelector<HTMLElement>('[aria-label="手动添加总结"]')!);
  const summaryBody = () => document.querySelector<HTMLTextAreaElement>('textarea[placeholder="生成的总结将显示在这里，可自由编辑。"]')!;
  await enter(summaryBody(), 'Synthetic newly typed summary');
  await act(async () => release());
  await settle();
  expect(router.state.location.pathname).toBe(`/story/${story.id}`);
  expect(document.querySelector('[role="alertdialog"]')).toHaveTextContent('放弃未保存的总结草稿？');
  await click(button('继续编辑'));
  expect(summaryBody()).toHaveValue('Synthetic newly typed summary');
  await click(button('阅读与编辑'));
  expect(document.querySelector('[role="alertdialog"]')).toHaveTextContent('放弃未保存的总结草稿？');
  await click(button('继续编辑'));
  expect(summaryBody()).toHaveValue('Synthetic newly typed summary');
  await click(button('阅读与编辑'));
  await click(button('放弃草稿并离开'));
  expect(router.state.location.pathname).toBe('/chat');
});

it('drains story edits made during a pending departure before changing route', async () => {
  const story = buildStoryFromSession({ id: 'draining-session', title: 'Synthetic draining story', createdAt: 1,
    character: { name: 'Synthetic character' }, user: { name: 'Synthetic user' },
    messages: [{ id: 'm1', role: 'assistant', content: 'Synthetic original', rawData: {} }] });
  await vault.repo('archiveStories').put(story);
  const router = await mount(`/story/${story.id}`);
  await click(document.querySelector<HTMLElement>('[aria-label="编辑第 0 楼"]')!);
  await enter(document.querySelector<HTMLTextAreaElement>('#content')!, 'Synthetic queued A');
  await click(button('保存修改'));
  const write = fs.writeText.bind(fs);
  let release!: () => void;
  let waiting = false;
  vi.spyOn(fs, 'writeText').mockImplementation(async (path, contents) => {
    if (!waiting && contents.includes('Synthetic queued A')) {
      waiting = true;
      await new Promise<void>(resolve => { release = resolve; });
    }
    await write(path, contents);
  });
  await click(button('聊天处理'));
  expect(waiting).toBe(true);
  expect(router.state.location.pathname).toBe(`/story/${story.id}`);
  await click(document.querySelector<HTMLElement>('[aria-label="编辑第 0 楼"]')!);
  await enter(document.querySelector<HTMLTextAreaElement>('#content')!, 'Synthetic queued B');
  await click(button('保存修改'));
  await act(async () => release());
  await settle();
  expect(router.state.location.pathname).toBe('/chat');
  expect((await getArchiveStory(story.id))!.session.messages[0].content).toBe('Synthetic queued B');
});

it('keeps a summary mounted when its mobile navigation is blocked, and switches after confirmation', async () => {
  vi.stubGlobal('innerWidth', 500);
  const story = buildStoryFromSession({ id: 'mobile-session', title: 'Synthetic mobile story', createdAt: 1,
    character: { name: 'Synthetic character' }, user: { name: 'Synthetic user' },
    messages: [{ id: 'm1', role: 'assistant', content: 'Synthetic floor', rawData: {} }] });
  await vault.repo('archiveStories').put(story);
  const router = await mount(`/story/${story.id}?view=volume`);
  await click(document.querySelector<HTMLElement>('[aria-label="手动添加总结"]')!);
  const body = () => document.querySelector<HTMLTextAreaElement>('textarea[placeholder="生成的总结将显示在这里，可自由编辑。"]')!;
  await enter(body(), 'Synthetic mobile draft');
  await click(button('阅读与编辑'));
  expect(document.querySelector('[role="alertdialog"]')).toHaveTextContent('放弃未保存的总结草稿？');
  expect(router.state.location.search).toBe('?view=volume');
  await click(button('继续编辑'));
  expect(body()).toHaveValue('Synthetic mobile draft');
  await click(button('阅读与编辑'));
  await click(button('放弃草稿并离开'));
  expect(router.state.location.search).toBe('?view=read');
  expect(document.querySelector('[aria-label="编辑第 0 楼"]')).not.toBeNull();
});
