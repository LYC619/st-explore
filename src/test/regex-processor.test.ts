import { describe, expect, it } from 'vitest';
import {
  parseRegex,
  formatRegex,
  applyRegexRules,
  getMessagePrefix,
  convertMessagesToTxt,
  convertMessagesToMarkdown,
} from '@/lib/regex-processor';
import {
  stScriptToRule,
  ruleToSTScript,
  parseSTRegexImport,
  exportSTRegex,
  ST_PLACEMENT,
  type STRegexScript,
} from '@/lib/st-regex-interop';
import { previewRegexRules, diffParts } from '@/lib/regex-preview';
import { buildNovelDocument } from '@/lib/novel-view';
import type { RegexRule, ChatMessage, ChapterMarker } from '@/types/chat';

describe('parseRegex & formatRegex', () => {
  it('parses /pattern/flags, auto-wraps plain patterns with /gs, and rejects empty/invalid regex', () => {
    const slash = parseRegex('/hello/gi');
    expect(slash).not.toBeNull();
    expect(slash!.flags).toContain('g');
    expect(slash!.flags).toContain('i');

    const plain = parseRegex('hello');
    expect(plain).not.toBeNull();
    expect(plain!.source).toBe('hello');
    expect(plain!.flags).toContain('g');

    expect(parseRegex('')).toBeNull();
    expect(parseRegex('/[invalid/g')).toBeNull();

    expect(formatRegex('/test/gi')).toBe('/test/gi');
    expect(formatRegex('hello world')).toBe('/hello world/gs');
    expect(formatRegex('')).toBe('');
  });
});

describe('applyRegexRules', () => {
  const makeRule = (overrides: Partial<RegexRule> = {}): RegexRule => ({
    id: 'test', name: 'Test Rule', findRegex: 'foo', replaceString: 'bar', placement: ['all'], disabled: false, ...overrides,
  });

  it('applies replacements, skips disabled rules, and respects user/assistant placement', () => {
    expect(applyRegexRules('hello foo world', [makeRule()], false)).toBe('hello bar world');
    expect(applyRegexRules('hello foo', [makeRule({ disabled: true })], false)).toBe('hello foo');

    const userRule = makeRule({ placement: ['user'] });
    expect(applyRegexRules('foo', [userRule], true)).toBe('bar');
    expect(applyRegexRules('foo', [userRule], false)).toBe('foo');

    const aiRule = makeRule({ placement: ['assistant'] });
    expect(applyRegexRules('foo', [aiRule], false)).toBe('bar');
    expect(applyRegexRules('foo', [aiRule], true)).toBe('foo');
  });

  it('supports start/end marker trimming, chained rules, complex patterns, special chars, and empty inputs', () => {
    const trimStart = makeRule({ findRegex: '^[\\s\\S]*?——正文——', replaceString: '' });
    expect(applyRegexRules('杂项\n杂项——正文——真正内容', [trimStart], false)).toBe('真正内容');
    expect(applyRegexRules('没有标记的消息', [trimStart], false)).toBe('没有标记的消息');

    const trimEnd = makeRule({ findRegex: '【状态栏】[\\s\\S]*$', replaceString: '' });
    expect(applyRegexRules('正文内容【状态栏】HP:100\nMP:50', [trimEnd], false)).toBe('正文内容');
    const keepMarker = makeRule({ findRegex: '【状态栏】[\\s\\S]*$', replaceString: '【状态栏】' });
    expect(applyRegexRules('正文【状态栏】xx', [keepMarker], false)).toBe('正文【状态栏】');

    expect(applyRegexRules('a', [
      makeRule({ id: '1', findRegex: 'a', replaceString: 'b' }),
      makeRule({ id: '2', findRegex: 'b', replaceString: 'c' }),
    ], false)).toBe('c');

    const thinkRule = makeRule({ findRegex: '<think(ing)?>[\\s\\S]*?</think(ing)?>', replaceString: '' });
    expect(applyRegexRules('Hello <thinking>some thoughts</thinking> World', [thinkRule], false)).toBe('Hello  World');
    expect(applyRegexRules('price: $100', [makeRule({ findRegex: '\\$', replaceString: 'dollar' })], false)).toBe('price: dollar100');
    expect(applyRegexRules('', [makeRule()], false)).toBe('');
    expect(applyRegexRules('hello', [], false)).toBe('hello');
  });
});

describe('getMessagePrefix & text/markdown export formatting', () => {
  const userMsg: ChatMessage = { id: '1', role: 'user', content: 'hi', name: 'Alice' };
  const charMsg: ChatMessage = { id: '2', role: 'assistant', content: 'hello', name: 'Bob' };
  const messages: ChatMessage[] = [
    { id: '1', role: 'user', content: 'Hello', name: 'Alice' },
    { id: '2', role: 'assistant', content: 'Hi there', name: 'Bob' },
    { id: '3', role: 'user', content: 'How are you?', name: 'Alice' },
  ];

  it('formats prefixes across modes with fallback when name is missing', () => {
    expect(getMessagePrefix(userMsg, 'name')).toBe('Alice');
    expect(getMessagePrefix(charMsg, 'name')).toBe('Bob');
    expect(getMessagePrefix(userMsg, 'human-assistant')).toBe('Human');
    expect(getMessagePrefix(charMsg, 'human-assistant')).toBe('Assistant');
    expect(getMessagePrefix(userMsg, 'user-model')).toBe('user');
    expect(getMessagePrefix(charMsg, 'user-model')).toBe('model');
    expect(getMessagePrefix(userMsg, 'none')).toBe('');
    expect(getMessagePrefix({ id: '1', role: 'user', content: 'hi' }, 'name')).toBe('User');
  });

  it('converts messages to TXT with prefixes, regex filtering, chapter/volume markers, and none mode', () => {
    const named = convertMessagesToTxt(messages, [], 'name');
    expect(named).toContain('Alice: Hello');
    expect(named).toContain('Bob: Hi there');

    const removeUser: RegexRule[] = [{ id: 'r1', name: 'Remove all', findRegex: '.*', replaceString: '', placement: ['user'], disabled: false }];
    const filtered = convertMessagesToTxt(messages, removeUser, 'name');
    expect(filtered).not.toContain('Alice');
    expect(filtered).toContain('Bob: Hi there');

    const withCh = convertMessagesToTxt(messages, [], 'name', [{ messageId: '2', messageIndex: 1, title: 'Chapter 1', createdAt: 1 }]);
    expect(withCh).toContain('#### Chapter 1');

    const withVol = convertMessagesToTxt(messages, [], 'name', [{ messageId: '1', messageIndex: 0, title: 'Ch1', volume: 'Volume I', summary: 'Summary text', createdAt: 1 }]);
    expect(withVol).toContain('### Volume I');
    expect(withVol).toContain('> Summary text');

    const noPrefix = convertMessagesToTxt(messages, [], 'none');
    expect(noPrefix).not.toContain('Alice:');
    expect(noPrefix).toContain('Hello');
  });

  it('converts messages to Markdown with bold speaker, H2 chapter/volume, quote summary, and empty skipping', () => {
    const pair = messages.slice(0, 2);
    const markers: ChapterMarker[] = [{ messageId: '2', messageIndex: 1, title: '相识', volume: '卷一', summary: '两人相遇', createdAt: 1 }];
    const md = convertMessagesToMarkdown(pair, [], 'name', markers);
    expect(md).toContain('**Alice**\n\nHello');
    expect(md).toContain('## 卷一 · 相识');
    expect(md).toContain('> 两人相遇');

    const removeUser: RegexRule[] = [{ id: 'r1', name: 'Remove all', findRegex: '.*', replaceString: '', placement: ['user'], disabled: false }];
    const plain = convertMessagesToMarkdown(pair, removeUser, 'none');
    expect(plain).not.toContain('Hello');
    expect(plain).not.toContain('**');
    expect(plain).toContain('Hi there');
  });
});

describe('ST regex interop round-trip', () => {
  const makeST = (over: Partial<STRegexScript> = {}): STRegexScript => ({
    id: 'st-1',
    scriptName: 'Strip think',
    findRegex: '/<think>[\\s\\S]*?<\\/think>/gi',
    replaceString: '',
    placement: [ST_PLACEMENT.AI_OUTPUT],
    disabled: false,
    ...over,
  });

  it('maps core fields, placements, _raw stash, and missing IDs', () => {
    const r = stScriptToRule(makeST());
    expect(r).toMatchObject({ id: 'st-1', name: 'Strip think', disabled: false });
    expect(r.findRegex).toContain('think');
    expect(stScriptToRule(makeST({ placement: [2] })).placement).toEqual(['assistant']);
    expect(stScriptToRule(makeST({ placement: [1] })).placement).toEqual(['user']);
    expect(stScriptToRule(makeST({ placement: [1, 2] })).placement).toEqual(['all']);
    expect(stScriptToRule(makeST({ placement: [3, 4] })).placement).toEqual(['all']);
    expect(stScriptToRule(makeST({ trimStrings: ['x'], substituteRegex: 2, markdownOnly: true }))._raw)
      .toMatchObject({ trimStrings: ['x'], substituteRegex: 2, markdownOnly: true });
    expect(stScriptToRule(makeST({ id: undefined })).id).toBeTruthy();
  });

  it.each([[4], [5], [3, 4, 5], [1, 4], [2, 5], [1, 2, 4, 5], []])('retains original ST-only and mixed placements %j', (...placement: number[]) => {
    const rule = stScriptToRule(makeST({ placement }));
    rule.replaceString = 'edited replacement';
    expect(ruleToSTScript(rule).placement).toEqual(placement);
  });

  it('honors changed placement, restores _raw fields & id, and fills ST defaults for in-app rules', () => {
    const changed = stScriptToRule(makeST({ placement: [4] }));
    changed.placement = ['assistant'];
    expect(ruleToSTScript(changed).placement).toEqual([2]);

    const back = ruleToSTScript(stScriptToRule(makeST({ id: 'keep-me', trimStrings: ['a'], substituteRegex: 2, minDepth: 1, maxDepth: 5 })));
    expect(back).toMatchObject({ id: 'keep-me', trimStrings: ['a'], substituteRegex: 2, minDepth: 1, maxDepth: 5 });
    expect(ruleToSTScript(stScriptToRule(makeST({ placement: [1] }))).placement).toEqual([1]);

    const inApp = ruleToSTScript({ id: 'app-1', name: 'n', findRegex: '/x/g', replaceString: '', placement: ['assistant'], disabled: false });
    expect(inApp).toMatchObject({ runOnEdit: true, substituteRegex: 0, trimStrings: [], placement: [2] });
  });

  it('parses single/array/package ST imports and exports single as object, multiple as array', () => {
    expect(parseSTRegexImport(makeST())).toHaveLength(1);
    expect(parseSTRegexImport([makeST({ id: 'a' }), makeST({ id: 'b' })]).map((r) => r.id)).toEqual(['a', 'b']);
    expect(parseSTRegexImport({ scripts: [makeST({ id: 'p1' })] })[0].id).toBe('p1');
    expect(() => parseSTRegexImport({ foo: 'bar' })).toThrow();

    const singleOut = JSON.parse(exportSTRegex([stScriptToRule(makeST())]));
    expect(Array.isArray(singleOut)).toBe(false);
    expect(singleOut.scriptName).toBe('Strip think');

    const multiOut = JSON.parse(exportSTRegex([stScriptToRule(makeST({ id: 'a' })), stScriptToRule(makeST({ id: 'b' }))]));
    expect(Array.isArray(multiOut)).toBe(true);
    expect(multiOut).toHaveLength(2);
  });
});

describe('previewRegexRules & diffParts', () => {
  const mkRule = (over: Partial<RegexRule>): RegexRule => ({
    id: 'r1', name: '规则', findRegex: '/foo/g', replaceString: 'bar', placement: ['all'], disabled: false, ...over,
  });

  it('previews matched, unmatched, disabled, placement-skipped, invalid, and chained rules', () => {
    const hit = previewRegexRules('say foo now', [mkRule({})]);
    expect(hit.final).toBe('say bar now');
    expect(hit.effects[0]).toMatchObject({ applied: true, matched: true, before: 'say foo now', after: 'say bar now' });
    expect(hit.matchedCount).toBe(1);

    const missThenHit = previewRegexRules('hello', [mkRule({ id: 'a', findRegex: '/xyz/g' }), mkRule({ id: 'b', findRegex: '/hel/g', replaceString: 'HEL' })]);
    expect(missThenHit.effects[0].matched).toBe(false);
    expect(missThenHit.effects[1]).toMatchObject({ matched: true, after: 'HELlo' });
    expect(missThenHit.final).toBe('HELlo');

    const disabled = previewRegexRules('foo', [mkRule({ disabled: true })]);
    expect(disabled.effects[0]).toMatchObject({ disabled: true, applied: false, matched: false });
    expect(disabled.final).toBe('foo');

    const userOnly = mkRule({ placement: ['user'] });
    expect(previewRegexRules('foo', [userOnly], false).effects[0].applied).toBe(false);
    expect(previewRegexRules('foo', [userOnly], true).effects[0]).toMatchObject({ applied: true, matched: true });

    const invalid = previewRegexRules('foo', [mkRule({ findRegex: '/[bad/g' })]);
    expect(invalid.effects[0]).toMatchObject({ applied: true, invalid: true, matched: false });
    expect(invalid.final).toBe('foo');

    const serial = previewRegexRules('abc', [
      mkRule({ id: 'a', findRegex: '/abc/g', replaceString: 'xyz' }),
      mkRule({ id: 'b', findRegex: '/xyz/g', replaceString: 'ok' }),
    ]);
    expect(serial.effects[1].before).toBe('xyz');
    expect(serial.final).toBe('ok');
  });

  it('computes prefix/removed/added/suffix diff slices', () => {
    expect(diffParts('say foo now', 'say bar now')).toEqual({ prefix: 'say ', removed: 'foo', added: 'bar', suffix: ' now' });
    expect(diffParts('a<b>c', 'ac')).toMatchObject({ removed: '<b>', added: '' });
    expect(diffParts('ac', 'a+c')).toMatchObject({ removed: '', added: '+' });
    expect(diffParts('same', 'same')).toMatchObject({ removed: '', added: '' });
  });
});

describe('ST message depth bounds', () => {
  const depthRule = (patch: Partial<RegexRule> = {}): RegexRule => ({
    id: 'depth', name: '范围', findRegex: '/foo/g', replaceString: 'bar', placement: ['all'], disabled: false, ...patch,
  });
  const messages: ChatMessage[] = Array.from({ length: 5 }, (_, i) => ({
    id: `m${i}`, role: i % 2 ? 'user' : 'assistant', content: `foo${i}`, rawData: {},
  }));

  it('evaluates inclusive minDepth/maxDepth, legacy _raw bounds, explicit clearing, and preview parity', () => {
    expect([0, 1, 2, 3].map((d) => applyRegexRules('foo', [depthRule({ maxDepth: 1 })], false, d))).toEqual(['bar', 'bar', 'foo', 'foo']);
    expect([0, 1, 2, 3].map((d) => applyRegexRules('foo', [depthRule({ minDepth: 2 })], false, d))).toEqual(['foo', 'foo', 'bar', 'bar']);

    const bounded = depthRule({ minDepth: 1, maxDepth: 2, placement: ['assistant'] });
    expect([0, 1, 2, 3].map((d) => applyRegexRules('foo', [bounded], false, d))).toEqual(['foo', 'bar', 'bar', 'foo']);
    expect(applyRegexRules('foo', [bounded], true, 1)).toBe('foo');
    expect(applyRegexRules('foo', [{ ...bounded, disabled: true }], false, 1)).toBe('foo');

    expect(applyRegexRules('foo', [depthRule({ maxDepth: 1 })], false)).toBe('foo');
    expect(applyRegexRules('foo', [depthRule({ minDepth: -1, maxDepth: null })], false)).toBe('bar');
    expect(applyRegexRules('foo', [depthRule()], false)).toBe('bar');

    const legacy = depthRule({ _raw: { minDepth: 2, maxDepth: 4 } });
    expect(applyRegexRules('foo', [legacy], false, 0)).toBe('foo');
    const cleared = { ...legacy, minDepth: null, maxDepth: null };
    expect(applyRegexRules('foo', [cleared], false, 0)).toBe('bar');
    expect(ruleToSTScript(cleared)).toMatchObject({ minDepth: null, maxDepth: null });

    const imported = stScriptToRule({ scriptName: 'ST', findRegex: 'foo', replaceString: 'bar', placement: [2], minDepth: 2, maxDepth: 5 });
    expect(imported).toMatchObject({ minDepth: 2, maxDepth: 5 });
    const exported = ruleToSTScript({ ...imported, minDepth: null, maxDepth: 1 });
    expect(exported).toMatchObject({ minDepth: null, maxDepth: 1 });
    expect(applyRegexRules('foo', [stScriptToRule(exported)], false, 2)).toBe('foo');

    const rules = [depthRule({ minDepth: 2 })];
    for (const depth of [undefined, 0, 1, 2, 4]) {
      const preview = previewRegexRules('foo', rules, false, depth);
      expect(preview.final).toBe(applyRegexRules('foo', rules, false, depth));
      expect(preview.effects[0].applied).toBe(depth !== undefined && depth >= 2);
    }
  });

  it.each([convertMessagesToTxt, convertMessagesToMarkdown])('exports selected messages at their original depth in full conversation', (convert) => {
    expect(convert(messages.slice(1, 4), [depthRule({ maxDepth: 1 })], 'none', [], messages)).toBe('foo1\n\nfoo2\n\nbar3');
    expect(convert(messages, [depthRule({ minDepth: 2 })], 'none')).toBe('bar0\n\nbar1\n\nbar2\n\nfoo3\n\nfoo4');
  });

  it('keeps novel depth tied to full messages when user floors are hidden', () => {
    const doc = buildNovelDocument(messages, [], { userMode: 'hide', showHidden: false, sceneGapMinutes: 0, regexRules: [depthRule({ maxDepth: 1 })] });
    expect(doc.flatMap((chapter) => chapter.blocks.map((block) => block.text))).toEqual(['foo0', 'foo2', 'bar4']);
  });
});
