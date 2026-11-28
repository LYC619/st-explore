import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ArchiveCharacter, ArchiveStory } from '@/types/archive';
import {
  EDITOR_STORY_CHANGE_EVENT,
  buildEditorChatPath,
  buildEditorStoryPath,
  editorDestinationPath,
  editorStoryPathForNavKey,
  getEditorSummaryKind,
  getEditorStoryId,
  matchesEditorStoryNav,
  parseEditorStoryView,
  resolveEditorStoryId,
  setEditorSummaryKind,
  setEditorStoryId,
} from '@/lib/editor-story-context';
import * as pickerModule from '@/lib/home-layout';

type StoryPickerApi = typeof pickerModule & {
  buildEditorStoryPickerItems: (
    stories: ArchiveStory[],
    characters: ArchiveCharacter[],
    query?: string,
  ) => Array<{
    story: ArchiveStory;
    characterName: string;
    floorCount: number;
    startedAt?: number;
    endedAt?: number;
  }>;
  pickRecentlyViewedStories: (stories: ArchiveStory[], limit?: number) => ArchiveStory[];
  pickRecentEditorStories: (stories: ArchiveStory[], limit?: number) => ArchiveStory[];
};

const picker = pickerModule as StoryPickerApi;

afterEach(() => {
  localStorage.clear();
});

describe('当前编辑故事上下文', () => {
  it('读写并广播当前故事，空值或空白清除，并生成统一深链', () => {
    const eventSpy = vi.fn();
    window.addEventListener(EDITOR_STORY_CHANGE_EVENT, eventSpy);
    setEditorStoryId('story-42');
    expect(getEditorStoryId()).toBe('story-42');
    expect(eventSpy).toHaveBeenCalledTimes(1);
    setEditorStoryId(null);
    expect(getEditorStoryId()).toBeNull();
    window.removeEventListener(EDITOR_STORY_CHANGE_EVENT, eventSpy);

    setEditorStoryId('   ');
    expect(getEditorStoryId()).toBeNull();
    expect(buildEditorStoryPath('abc', 'read')).toBe('/story/abc?view=read');
    expect(buildEditorStoryPath('abc', 'volume')).toBe('/story/abc?view=volume');
    expect(buildEditorStoryPath('abc', 'tree')).toBe('/story/abc?view=tree');
  });

  it('为全局编辑区导航提供同一故事的三个视图，并记住每个故事的总结二级类型', () => {
    expect(buildEditorChatPath('abc')).toBe('/chat?storyId=abc');
    expect(editorStoryPathForNavKey('chat', 'abc')).toBe('/chat?storyId=abc');
    expect(editorStoryPathForNavKey('summary', 'abc')).toBe('/story/abc?view=volume');
    expect(editorStoryPathForNavKey('story-tree', 'abc')).toBe('/story/abc?view=tree');
    expect(editorDestinationPath('summary', 'abc', '/tools?focus=summary')).toBe('/story/abc?view=volume');
    expect(editorDestinationPath('worldbook', 'abc', '/tools?focus=worldbook')).toBe('/tools?focus=worldbook');
    expect(matchesEditorStoryNav('chat', '/chat', '?storyId=abc')).toBe(true);
    expect(matchesEditorStoryNav('summary', '/story/abc', '?view=diary')).toBe(true);
    expect(matchesEditorStoryNav('story-tree', '/story/abc', '?view=volume')).toBe(false);

    setEditorSummaryKind('abc', 'diary');
    expect(getEditorSummaryKind('abc')).toBe('diary');
    expect(editorStoryPathForNavKey('summary', 'abc')).toBe('/story/abc?view=diary');

    setEditorSummaryKind('abc', 'mini');
    expect(getEditorSummaryKind('abc')).toBe('mini');
    expect(buildEditorStoryPath('abc', 'mini')).toBe('/story/abc?view=mini');
    expect(parseEditorStoryView('mini')).toBe('mini');
    expect(matchesEditorStoryNav('summary', '/story/abc', '?view=mini')).toBe(true);
  });

  it('显式故事优先，其次共享记忆，最后兼容旧聊天指针', () => {
    setEditorStoryId('remembered');
    expect(resolveEditorStoryId('explicit', 'legacy')).toBe('explicit');
    expect(resolveEditorStoryId(null, 'legacy')).toBe('remembered');
    setEditorStoryId(null);
    expect(resolveEditorStoryId(null, 'legacy')).toBe('legacy');
    expect(resolveEditorStoryId('bad/id', 'legacy')).toBe('legacy');
  });
});

describe('编辑区故事选择器模型', () => {
  const makeStory = (id: string, title: string, characterId?: string, lastViewedAt = 0) => ({
    id, title, characterId, lastViewedAt, updatedAt: lastViewedAt, session: { messages: [] },
  } as unknown as ArchiveStory);
  const characters = [{ id: 'alice', name: '爱丽丝' }, { id: 'bob', name: '鲍勃' }] as unknown as ArchiveCharacter[];

  it('无搜索词只展示最近十个故事，按标题或角色名过滤，并提供楼层与起止时间', () => {
    const stories = [
      makeStory('s1', 'New Chat', 'alice', 1),
      makeStory('s2', 'New Chat', 'bob', 4),
      makeStory('s3', '旧故事', undefined, 3),
      makeStory('s4', '更早故事', 'alice', 2),
      ...Array.from({ length: 8 }, (_, index) => makeStory(`extra-${index}`, `额外故事 ${index}`, undefined, 10 + index)),
      makeStory('oldest', '最早但可搜索', undefined, 0),
    ];

    const items = picker.buildEditorStoryPickerItems(stories, characters);
    expect(items).toHaveLength(10);
    expect(items.map((item) => item.story.id)).toEqual([
      'extra-7', 'extra-6', 'extra-5', 'extra-4', 'extra-3', 'extra-2', 'extra-1', 'extra-0', 's2', 's3',
    ]);
    expect(items.find((item) => item.story.id === 's3')?.characterName).toBe('未绑定角色');
    expect(picker.buildEditorStoryPickerItems(stories, characters, '爱丽丝').find((item) => item.story.id === 's1'))
      .toMatchObject({ characterName: '爱丽丝', floorCount: 0 });

    const subset = [makeStory('s1', 'New Chat', 'alice', 1), makeStory('s2', '森林线', 'bob', 2), makeStory('s3', '另一段', undefined, 3)];
    expect(picker.buildEditorStoryPickerItems(subset, characters, '爱丽丝').map((i) => i.story.id)).toEqual(['s1']);
    expect(picker.buildEditorStoryPickerItems(subset, characters, '森林').map((i) => i.story.id)).toEqual(['s2']);
    expect(picker.buildEditorStoryPickerItems(subset, characters, '另一段').map((i) => i.story.id)).toEqual(['s3']);

    const timed = makeStory('timed', '有时间的故事', 'alice', 1);
    timed.session.messages = [
      { id: 'm1', content: 'a', timestamp: 100 } as never,
      { id: 'm2', content: 'b', timestamp: 300 } as never,
      { id: 'm3', content: 'c', timestamp: 200 } as never,
    ];
    expect(picker.buildEditorStoryPickerItems([timed], characters)[0]).toMatchObject({ floorCount: 3, startedAt: 100, endedAt: 300 });
  });

  it('区分首页最近查看记录（默认12条且排除未看新导入）与聊天最近编辑记录（含未绑定按查看/更新排序）', () => {
    const stories = [
      makeStory('new', '刚导入', undefined, 0),
      makeStory('viewed-1', '看过一', undefined, 5),
      makeStory('never', '未查看', undefined, 0),
      makeStory('viewed-2', '看过二', undefined, 4),
    ].map((s) => (s.id === 'new' || s.id === 'never' ? { ...s, lastViewedAt: undefined } : s));
    expect(picker.pickRecentlyViewedStories(stories, 3).map((s) => s.id)).toEqual(['viewed-1', 'viewed-2']);

    const thirteen = Array.from({ length: 13 }, (_, index) => makeStory(`s${index}`, `故事 ${index}`, undefined, index + 1));
    expect(picker.pickRecentlyViewedStories(thirteen)).toHaveLength(12);

    const mixed = [
      { ...makeStory('bound', '绑定故事', 'alice', 10), updatedAt: 1 },
      { ...makeStory('unbound', '未绑定故事', undefined, 0), lastViewedAt: undefined, updatedAt: 20 },
      { ...makeStory('older', '更早故事', 'bob', 5), updatedAt: 30 },
    ];
    expect(picker.pickRecentEditorStories(mixed, 2).map((s) => s.id)).toEqual(['unbound', 'bound']);
  });
});
