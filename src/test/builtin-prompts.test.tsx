import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BuiltinPromptsPanel } from '@/components/settings/BuiltinPromptsPanel';
import {
  BUILTIN_PROMPTS,
  formatBuiltinPrompt,
  getBuiltinPrompt,
  getBuiltinPromptDefault,
  resetBuiltinPrompt,
  saveBuiltinPrompt,
} from '@/lib/builtin-prompts';
import { getBuiltinTemplate } from '@/lib/summary-templates';
import { buildSummaryMessages } from '@/lib/summary-engine';
import { buildIntroMessages, buildRatingMessages } from '@/lib/character-ai';
import { normalizeCharacterCard } from '@/lib/png-parser';
import { BUILTIN_RATING_TEMPLATE, copyRatingTemplate } from '@/lib/rating-templates';
import { buildTreeFillMessages } from '@/lib/story-tree-ai';
import { buildChapterSuggestMessages } from '@/lib/novel-view';
import type { ChatSession } from '@/types/chat';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const norm = normalizeCharacterCard({ name: '爱丽丝', description: '图书管理员' });
const session: ChatSession = {
  id: 's',
  title: '图书馆',
  createdAt: 1,
  character: { name: '爱丽丝' },
  user: { name: '旅人' },
  messages: [{ id: 'm', role: 'user', content: '我来到图书馆。' }],
};

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});

describe('built-in prompt persistence & request assembly', () => {
  it('keeps every default restorable and rejects missing source placeholders', () => {
    for (const prompt of BUILTIN_PROMPTS) {
      saveBuiltinPrompt(prompt.id, `${prompt.content}\n自用要求`);
      expect(getBuiltinPrompt(prompt.id)).toContain('自用要求');
      resetBuiltinPrompt(prompt.id);
      expect(getBuiltinPrompt(prompt.id)).toBe(prompt.content);
    }
    expect(() => saveBuiltinPrompt('rewrite.input', '{{content}}')).toThrow(/instruction/);
    expect(() => saveBuiltinPrompt('character.intro', '  ')).toThrow(/不能为空/);
  });

  it('reuses legacy worldbook/tree values and does not resurrect them after reset', () => {
    localStorage.setItem('st-wb-update-prompt', '旧世界书自定义');
    localStorage.setItem('st-story-tree-fill-prompt', '旧故事树自定义');
    expect(getBuiltinPrompt('worldbook.update')).toBe('旧世界书自定义');
    expect(buildTreeFillMessages([], '正文')[0].content).toBe('旧故事树自定义');
    saveBuiltinPrompt('tree.fill', `${getBuiltinPromptDefault('tree.fill')}\n新版`);
    expect(localStorage.getItem('st-story-tree-fill-prompt')).toContain('新版');
    resetBuiltinPrompt('tree.fill');
    resetBuiltinPrompt('worldbook.update');
    expect(localStorage.getItem('st-story-tree-fill-prompt')).toBeNull();
    expect(getBuiltinPrompt('worldbook.update')).toBe(getBuiltinPromptDefault('worldbook.update'));
  });

  it('changes subsequent intro, rating, summary and chapter requests, and propagates storage errors', () => {
    const copy = copyRatingTemplate(BUILTIN_RATING_TEMPLATE);
    saveBuiltinPrompt('character.intro', '只写人物身份');
    expect(buildIntroMessages({ norm }).messages[0].content).toBe('只写人物身份');
    saveBuiltinPrompt('character.rating', '重点看可玩性');
    saveBuiltinPrompt('character.rating.hint.0', '核对角色背景');
    const rating = buildRatingMessages({ norm, template: BUILTIN_RATING_TEMPLATE }).messages[0].content;
    expect(rating).toContain('重点看可玩性');
    expect(rating).toContain('核对角色背景');
    expect(rating).toContain('"dimensions"');
    expect(buildRatingMessages({ norm, template: copy }).messages[0].content).not.toContain('重点看可玩性');

    saveBuiltinPrompt('builtin-volume', '{{char}}与{{user}}的第{{volume}}卷：只记关键事件');
    const template = getBuiltinTemplate('builtin-volume')!.content;
    expect(buildSummaryMessages({ session, floorStart: 0, floorEnd: 0, template, volumeNumber: 2 }).messages.at(-1)?.content)
      .toBe('爱丽丝与旅人的第2卷：只记关键事件');
    saveBuiltinPrompt('novel.chapters', `${getBuiltinPromptDefault('novel.chapters')}\n按场景划分`);
    expect(buildChapterSuggestMessages({ session })[0].content).toContain('按场景划分');
    expect(formatBuiltinPrompt('rewrite.input', { content: '{{instruction}} $&', instruction: '保留原文' }))
      .toBe('【当前内容】：\n{{instruction}} $&\n\n【修改要求】：\n保留原文');

    resetBuiltinPrompt('character.intro');
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('storage full'); });
    expect(() => saveBuiltinPrompt('character.intro', '新版本')).toThrow('storage full');
    expect(getBuiltinPrompt('character.intro')).toBe(getBuiltinPromptDefault('character.intro'));
  });
});

describe('BuiltinPromptsPanel settings UI', () => {
  let root: Root;
  let host: HTMLDivElement;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    document.body.innerHTML = '';
  });

  const button = (label: string, scope: ParentNode = host) => [...scope.querySelectorAll<HTMLButtonElement>('button')].find((node) => node.textContent === label)!;
  const requestPrompt = () => buildIntroMessages({ norm: normalizeCharacterCard({ name: '角色' }) }).messages[0].content;

  it('keeps draft across module/navigation changes, applies only saved text, and restores default', async () => {
    await act(async () => root.render(<BuiltinPromptsPanel />));
    await act(async () => button('角色档案').click());
    await act(async () => button('档案简介').click());
    const editor = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="档案简介提示词"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(editor, '只写一段人物简介');
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(requestPrompt()).toBe(getBuiltinPromptDefault('character.intro'));
    await act(async () => button('世界书').click());
    await act(async () => button('角色档案').click());
    await act(async () => button('档案简介').click());
    expect(host.querySelector('textarea')?.value).toBe('只写一段人物简介');

    await act(async () => root.render(<div>另一设置分区</div>));
    await act(async () => root.render(<BuiltinPromptsPanel />));
    await act(async () => button('角色档案').click());
    await act(async () => button('档案简介').click());
    expect(host.querySelector('textarea')?.value).toBe('只写一段人物简介');

    await act(async () => button('保存提示词').click());
    expect(requestPrompt()).toBe('只写一段人物简介');
    await act(async () => button('恢复默认').click());
    await act(async () => button('恢复默认', document.querySelector('[role="alertdialog"]')!).click());
    expect(requestPrompt()).toBe(getBuiltinPromptDefault('character.intro'));
    expect(host.querySelector('textarea')?.value).toBe(getBuiltinPromptDefault('character.intro'));
  });
});
