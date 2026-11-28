import { describe, expect, it } from 'vitest';
import {
  splitSegments,
  reflowContent,
  messageTimeMs,
  buildNovelDocument,
  buildNovelBookmarks,
  buildChapterSuggestMessages,
  clampNovelLocation,
  findNovelPageIndex,
  findPageForNovelLocation,
  normalizeNovelSpreadStart,
  novelPageCapacity,
  paginateNovelDocument,
  parseChapterSuggestions,
  type NovelChapter,
  type NovelViewOptions,
} from '@/lib/novel-view';
import type { ChatMessage, ChapterMarker, ChatSession } from '@/types/chat';
import type { SummaryItem } from '@/types/summary';

const msg = (i: number, over: Partial<ChatMessage> = {}): ChatMessage => ({
  id: `m${i}`,
  role: 'assistant',
  content: `第${i}楼叙述。`,
  ...over,
});

const opts = (over: Partial<NovelViewOptions> = {}): NovelViewOptions => ({
  userMode: 'weaken',
  sceneGapMinutes: 30,
  regexRules: [],
  showHidden: true,
  ...over,
});

describe('splitSegments / reflowContent / messageTimeMs', () => {
  it('拆句重排：识别中文/弯/直引号对白、合并星号旁白、容忍未闭合引号、剥 HTML 与代码块', () => {
    expect(splitSegments('*她抬起头* 「你来了。」她合上书。')).toEqual([
      { type: 'narration', text: '她抬起头' },
      { type: 'dialogue', text: '「你来了。」' },
      { type: 'narration', text: '她合上书。' },
    ]);
    expect(splitSegments('*风吹过* *树叶沙沙作响*')).toEqual([{ type: 'narration', text: '风吹过 树叶沙沙作响' }]);
    expect(splitSegments('“Hello.” he said. "Bye."').map((s) => s.type)).toEqual(['dialogue', 'narration', 'dialogue']);
    expect(splitSegments('「未闭合的话')).toEqual([{ type: 'narration', text: '「未闭合的话' }]);
    expect(reflowContent('<div class="statusbar">HP:100</div>```\ncode\n```旁白一段。\n\n「对白。」')).toEqual([
      { type: 'narration', text: 'HP:100旁白一段。' },
      { type: 'dialogue', text: '「对白。」' },
    ]);
  });

  it('messageTimeMs 优先 timestamp 并回退 ST send_date', () => {
    expect(messageTimeMs(msg(0, { timestamp: 1234 }))).toBe(1234);
    expect(messageTimeMs(msg(0, { rawData: { send_date: '2026-6-1 @12h 00m 00s' } }))).toBe(new Date(2026, 5, 1, 12, 0, 0).getTime());
    expect(messageTimeMs(msg(0))).toBeUndefined();
  });
});

describe('buildNovelDocument', () => {
  it('保留/过滤隐藏楼并清洗系统与 OOC 楼，支持用户楼三档位', () => {
    const messages = [
      msg(0),
      msg(1, { role: 'system', content: '系统' }),
      msg(2, { hidden: true }),
      msg(3, { rawData: { extra: { type: 'comment' } } }),
      msg(4),
    ];
    const blocks = buildNovelDocument(messages, [], opts()).flatMap((c) => c.blocks);
    expect(blocks.map((b) => b.floor)).toEqual([0, 2, 4]);
    expect(blocks.find((b) => b.floor === 2)?.hidden).toBe(true);
    expect(buildNovelDocument(messages, [], opts({ showHidden: false })).flatMap((c) => c.blocks).map((b) => b.floor)).toEqual([0, 4]);

    const userMsgs = [msg(0), msg(1, { role: 'user', content: '「我说。」我做了动作。' })];
    expect(buildNovelDocument(userMsgs, [], opts({ userMode: 'weaken' }))[0].blocks.filter((b) => b.type === 'user')).toHaveLength(2);
    expect(buildNovelDocument(userMsgs, [], opts({ userMode: 'hide' }))[0].blocks.every((b) => b.floor === 0)).toBe(true);
    expect(buildNovelDocument(userMsgs, [], opts({ userMode: 'keep' }))[0].blocks.map((b) => b.type)).toEqual(['narration', 'dialogue', 'narration']);
  });

  it('按时间阈值插场景分隔符，按章节标记切章', () => {
    const base = Date.UTC(2026, 0, 1);
    const timed = [msg(0, { timestamp: base }), msg(1, { timestamp: base + 10 * 60_000 }), msg(2, { timestamp: base + 70 * 60_000 })];
    const breaks = buildNovelDocument(timed, [], opts({ sceneGapMinutes: 30 }))[0].blocks.filter((b) => b.type === 'scene-break');
    expect(breaks).toHaveLength(1);
    expect(breaks[0].floor).toBe(2);
    expect(buildNovelDocument(timed, [], opts({ sceneGapMinutes: 0 }))[0].blocks.some((b) => b.type === 'scene-break')).toBe(false);

    const markers: ChapterMarker[] = [{ messageId: 'm2', messageIndex: 2, title: '重逢', volume: '卷一', createdAt: 0 }];
    const doc = buildNovelDocument([msg(0), msg(1), msg(2), msg(3)], markers, opts());
    expect(doc).toHaveLength(2);
    expect(doc[0]).toMatchObject({ title: undefined, startFloor: 0, endFloor: 1 });
    expect(doc[1]).toMatchObject({ title: '卷一 · 重逢', startFloor: 2, endFloor: 3 });
  });
});

describe('小说翻页、断句、双页对齐与书签映射', () => {
  it('章节边界强制换页、容量够时不提前换页、超长单楼无损拆多页', () => {
    const doc = buildNovelDocument(
      [msg(0, { content: '甲'.repeat(30) }), msg(1, { content: '「对白。」'.repeat(8) }), msg(2, { content: '乙'.repeat(30) })],
      [{ messageId: 'm2', messageIndex: 2, title: '第二章', createdAt: 0 }],
      opts(),
    );
    const pages = paginateNovelDocument(doc, 100);
    expect(pages.filter((page) => page.blocks.some((block) => block.floor === 1))).toHaveLength(1);
    expect(pages.at(-1)).toMatchObject({ title: '第二章', startFloor: 2 });

    const singlePage = paginateNovelDocument(buildNovelDocument([msg(0, { content: '甲'.repeat(45) }), msg(1, { content: '乙'.repeat(5) })], [], opts()), 70);
    expect(singlePage).toHaveLength(1);
    expect(singlePage[0].endFloor).toBe(1);

    const longText = '甲乙丙丁戊己庚辛壬癸'.repeat(13);
    const splitPages = paginateNovelDocument([{ startFloor: 7, endFloor: 7, blocks: [{ type: 'narration', text: longText, floor: 7 }] }], 40);
    expect(splitPages.length).toBeGreaterThan(1);
    expect(splitPages.every((p) => p.startFloor === 7 && p.endFloor === 7)).toBe(true);
    expect(splitPages.flatMap((p) => p.blocks).every((b) => b.text.length <= 40)).toBe(true);
    expect(splitPages.flatMap((p) => p.blocks).map((b) => b.text).join('')).toBe(longText);
  });

  it('优先整句分页、禁止页首孤立标点，并在段间按句续排标记 continuedFromPrevious', () => {
    const first = `${'甲'.repeat(8)}。`;
    const second = `${'乙'.repeat(8)}。`;
    const sentencePages = paginateNovelDocument([{ startFloor: 0, endFloor: 0, blocks: [{ type: 'narration', text: first + second, floor: 0 }] }], 16);
    expect(sentencePages.flatMap((p) => p.blocks).map((b) => b.text)).toEqual([first, second]);

    const punctText = `${'甲'.repeat(10)}，${'乙'.repeat(10)}。」${'丙'.repeat(8)}！`;
    const chunks = paginateNovelDocument([{ startFloor: 0, endFloor: 0, blocks: [{ type: 'dialogue', text: punctText, floor: 0 }] }], 16)
      .flatMap((p) => p.blocks).map((b) => b.text);
    expect(chunks.join('')).toBe(punctText);
    expect(chunks.slice(1).every((chunk) => !/^[，。！？；：、,.!?）》】」』”’]/u.test(chunk))).toBe(true);

    const contPages = paginateNovelDocument([{
      startFloor: 0,
      endFloor: 0,
      blocks: [
        { type: 'narration', text: '甲甲甲甲甲甲甲甲。', floor: 0 },
        { type: 'dialogue', text: '乙乙乙乙乙乙。丙丙丙丙丙丙。', floor: 0 },
      ],
    }], 24);
    expect(contPages[0].blocks).toHaveLength(2);
    expect(contPages[0].blocks[1].text).toBe('乙乙乙乙乙乙。');
    expect(contPages[1].blocks[0]).toMatchObject({ text: '丙丙丙丙丙丙。', continuedFromPrevious: true });
  });

  it('双页起点归一化、楼层定位与 favorites 书签映射', () => {
    expect([0, 1, 2, 99].map((p) => normalizeNovelSpreadStart(p, 5))).toEqual([0, 0, 2, 4]);
    expect(normalizeNovelSpreadStart(4, 6)).toBe(4);
    expect(normalizeNovelSpreadStart(99, 0)).toBe(0);

    const messages = [msg(0), msg(1), msg(2, { hidden: true }), msg(3)];
    const pages = paginateNovelDocument(buildNovelDocument(messages, [], opts()), 8);
    expect(findNovelPageIndex(pages, 2)).toBe(pages.findIndex((p) => p.startFloor <= 2 && p.endFloor >= 2));
    expect(findNovelPageIndex(pages, -10)).toBe(0);
    expect(findNovelPageIndex(pages, 999)).toBe(pages.length - 1);

    expect(buildNovelBookmarks(messages, ['m3', 'missing', 'm0', 'm2'], pages)).toEqual([
      expect.objectContaining({ messageId: 'm0', floor: 0 }),
      expect.objectContaining({ messageId: 'm2', floor: 2 }),
      expect.objectContaining({ messageId: 'm3', floor: 3 }),
    ]);
  });
});

describe('novelPageCapacity & AI chapter suggestions', () => {
  it('computes capacity from fixed viewport dimensions and guards zero/tiny fallbacks', () => {
    const realPage = { width: 432, height: 650 };
    expect(novelPageCapacity(realPage, 18)).toBeGreaterThan(300);
    const short = novelPageCapacity({ width: 432, height: 320 }, 18);
    const tall = novelPageCapacity({ width: 432, height: 900 }, 18);
    expect(tall).toBeGreaterThan(short);

    const chapters = buildNovelDocument(Array.from({ length: 12 }, (_, i) => msg(i, { content: '这是一段足够长的正文。'.repeat(12) })), [], opts());
    expect(paginateNovelDocument(chapters, tall).length).toBeLessThan(paginateNovelDocument(chapters, short).length);
    expect(novelPageCapacity(realPage, 24)).toBeLessThan(novelPageCapacity(realPage, 16));
    expect(novelPageCapacity({ width: 0, height: 0 }, 18)).toBe(140);
    expect(novelPageCapacity({ width: 432, height: 650 }, 0)).toBeGreaterThanOrEqual(90);
    expect(novelPageCapacity({ width: 20, height: 20 }, 18)).toBeGreaterThanOrEqual(90);

    const fontSize = 18;
    const width = 632;
    const charsPerLine = Math.floor(width / fontSize);
    let capacity = 800;
    for (let i = 0; i < 20; i++) {
      const height = Math.ceil(capacity / charsPerLine) * fontSize * 1.75;
      const next = novelPageCapacity({ width, height }, fontSize);
      if (next === capacity) break;
      capacity = next;
    }
    expect(capacity).toBe(90);
    expect(novelPageCapacity({ width, height: 780 }, fontSize)).toBeGreaterThan(500);
  });

  it('builds chapter suggest prompt and parses/deduplicates valid floor suggestions', () => {
    const session: ChatSession = {
      id: 's1', title: '主线', messages: Array.from({ length: 20 }, (_, i) => msg(i)),
      character: { name: 'C' }, user: { name: 'U' }, createdAt: 0,
    };
    const sums = [{ volumeNumber: 1, floorStart: 0, floorEnd: 9, content: '第一卷剧情' } as SummaryItem];
    const messages = buildChapterSuggestMessages({ session, volumeSummaries: sums, maxProbes: 5 });
    expect(messages[1].content).toContain('第一卷剧情');
    expect(messages[1].content).toContain('#0：');
    expect(messages[0].content).toContain('JSON');

    const raw = '建议：```json\n[{"floor":30,"title":"后段"},{"floor":10,"title":"前段"},{"floor":10,"title":"重复"},{"floor":0,"title":"零"},{"floor":99,"title":"越界"}]\n```';
    expect(parseChapterSuggestions(raw, 40)).toEqual([{ floor: 10, title: '前段' }, { floor: 30, title: '后段' }]);
    expect(parseChapterSuggestions('无', 40)).toBeNull();
  });
});

describe('novel logical locations across reflow', () => {
  const chapters: NovelChapter[] = [
    {
      startFloor: 0,
      endFloor: 0,
      blocks: [{ type: 'narration', floor: 0, text: 'A long paragraph with spaces and punctuation. '.repeat(40) }],
    },
    {
      title: 'Next',
      startFloor: 1,
      endFloor: 1,
      blocks: [{ type: 'scene-break', floor: 1, text: '***' }, { type: 'narration', floor: 1, text: 'The next chapter.' }],
    },
  ];

  it('preserves source offsets across page splits, locates reflowed pages, and clamps out-of-range offsets', () => {
    const pages = paginateNovelDocument(chapters, 150);
    const firstChapter = pages.filter((page) => page.chapterIndex === 0);
    expect(firstChapter.length).toBeGreaterThan(5);
    let offset = 0;
    for (const page of firstChapter) {
      expect(page.startLocation).toEqual({ blockIndex: 0, offset });
      offset += page.blocks.map((block) => block.text).join('').length;
      expect(page.endLocation).toEqual({ blockIndex: 0, offset });
    }
    expect(offset).toBe(chapters[0].blocks[0].text.length);
    expect(pages.at(-1)?.startLocation).toEqual({ blockIndex: 1, offset: 0 });
    expect(pages.at(-1)?.endLocation).toEqual({ blockIndex: 2, offset: 17 });

    const location = pages[5].startLocation;
    const after = paginateNovelDocument(chapters, 240);
    const index = findPageForNovelLocation(after, location);
    expect(index).toBeGreaterThan(0);
    expect(after[index].startLocation.offset).toBeLessThanOrEqual(location.offset);
    expect(after[index].endLocation.offset).toBeGreaterThan(location.offset);
    for (let i = 0; i < after.length; i++) {
      expect(findPageForNovelLocation(after, after[i].startLocation)).toBe(i);
    }
    expect(findPageForNovelLocation(after, after.at(-1)!.endLocation)).toBe(after.length - 1);
    expect(findPageForNovelLocation([], location)).toBe(0);

    expect(clampNovelLocation({ blockIndex: 4, offset: 99 }, [])).toEqual({ blockIndex: 0, offset: 0 });
    expect(clampNovelLocation({ blockIndex: Infinity, offset: NaN }, [10])).toEqual({ blockIndex: 0, offset: 0 });
    expect(clampNovelLocation({ blockIndex: -4, offset: -1 }, [10])).toEqual({ blockIndex: 0, offset: 0 });
    expect(clampNovelLocation({ blockIndex: 8, offset: 99 }, [10, 20])).toEqual({ blockIndex: 1, offset: 20 });
  });
});
