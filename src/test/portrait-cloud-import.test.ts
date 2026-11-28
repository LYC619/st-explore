import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ArchiveCharacter } from '@/types/archive';
import { buildPortraitLinks, CATBOX_WORLDBOOK_PRESET, downloadPortrait } from '@/lib/portrait-cloud';
import { sniffImageBytes } from '@/lib/image-signature';
import { parsePortraitList } from '@/lib/portrait-list-parser';
import { buildPortraitExampleRule, extractPortraitExample } from '@/lib/portrait-example-rule';
import {
  buildPortraitPreview, loadPortraitImportPreferences, recommendPortraitRow, savePortraitImportPreferences,
} from '@/lib/portrait-import-preferences';
import { processPortraitImport } from '@/lib/portrait-import-parser';
import { tinyPngBytes } from './fixtures/images';
import { portraitExamples } from './fixtures/portrait-lists';

describe('portrait cloud download and image signature', () => {
  it('extracts Catbox links, encodes captures, deduplicates URLs, and rejects executable schemes', () => {
    expect(buildPortraitLinks({ ...CATBOX_WORLDBOOK_PRESET, source: '小雨 开心：立绘文件abc123.png\n星 空:默认xY9.webp', encode: true })).toMatchObject([
      { name: '小雨 开心', url: 'https://files.catbox.moe/abc123.png' },
      { name: '星 空', url: 'https://files.catbox.moe/xY9.webp' },
    ]);
    expect(buildPortraitLinks({ source: '名：开心\n名：生气\n名：开心', pattern: '名：(\\S+)', template: 'https://example.com/{name}.png', encode: true })).toMatchObject([
      { name: '开心', url: 'https://example.com/%E5%BC%80%E5%BF%83.png' },
      { name: '生气', url: 'https://example.com/%E7%94%9F%E6%B0%94.png' },
    ]);
    expect(buildPortraitLinks({ source: 'a-2', pattern: '(?<name>\\w+)-(\\d+)', template: 'https://x.test/$<name>/$2.webp', encode: false })[0].url).toBe('https://x.test/a/2.webp');
    expect(buildPortraitLinks({ source: 'https://x.test/a.png', pattern: '', template: '$&', encode: false })[0].url).toBe('https://x.test/a.png');
    expect(() => buildPortraitLinks({ source: 'a', pattern: '(', template: 'https://x.test/$1', encode: false })).toThrow();
    expect(() => buildPortraitLinks({ source: 'a', pattern: '', template: 'javascript:alert(1)', encode: false })).toThrow(/HTTP/);
  });

  it('verifies image signatures/truncation, size bounds, and AVIF ftyp boxes', async () => {
    const send = vi.fn(async () => new Response(tinyPngBytes(), { headers: { 'content-type': 'application/octet-stream' } }));
    const file = await downloadPortrait({ name: '开心', url: 'https://x.test/a' }, new AbortController().signal, send);
    expect(file.name).toBe('开心.png');
    expect(file.type).toBe('image/png');
    const signal = new AbortController().signal;
    await expect(downloadPortrait({ name: 'a', url: 'https://x.test/a' }, signal, async () => new Response('<html>denied</html>'))).rejects.toThrow(/不是/);
    await expect(downloadPortrait({ name: 'a', url: 'https://x.test/a' }, signal, async () => new Response('x', { headers: { 'content-length': '99999999' } }))).rejects.toThrow(/20 MB/);
    await expect(downloadPortrait({ name: '坏图', url: 'https://x.test/a.png' }, signal, async () => new Response(tinyPngBytes().slice(0, 12)))).rejects.toThrow(/损坏|不完整/);
    await expect(downloadPortrait({ name: '坏图', url: 'https://x.test/a.jpg' }, signal, async () => new Response(new Uint8Array([255, 216, 255])))).rejects.toThrow(/损坏|不完整/);

    const ftyp = (major: string, compatible: string) => {
      const bytes = new Uint8Array(24); new DataView(bytes.buffer).setUint32(0, 24);
      bytes.set(new TextEncoder().encode(`ftyp${major}`), 4); bytes.set(new TextEncoder().encode(compatible), 16); return bytes;
    };
    expect(sniffImageBytes(ftyp('avif', 'mif1'))).toBe('image/avif');
    expect(sniffImageBytes(ftyp('mif1', 'avif'))).toBe('image/avif');
    expect(sniffImageBytes(ftyp('mif1', 'heic'))).toBeUndefined();
    expect(sniffImageBytes(ftyp('avif', 'avif').slice(0, 12))).toBeUndefined();
  });

  it.each(['jpeg', 'gif', 'webp', 'avif'])('accepts a real %s fixture but rejects its truncated download', async extension => {
    const bytes = new Uint8Array(readFileSync(resolve('src/test/fixtures', `portrait-tiny.${extension}`)));
    const link = { name: '真实图片', url: `https://x.test/a.${extension}` };
    const signal = new AbortController().signal;
    const file = await downloadPortrait(link, signal, async () => new Response(bytes));
    expect(file.type).toBe(`image/${extension}`);
    expect(file.size).toBe(bytes.length);
    await expect(downloadPortrait(link, signal, async () => new Response(bytes.slice(0, -1)))).rejects.toThrow(/损坏|不完整/);
  });
});

describe('portrait list parser, example rules, and import preview', () => {
  it.each(portraitExamples)('automatically parses %s', (source, name, file) => {
    expect(parsePortraitList(source).items).toEqual([expect.objectContaining({ name, file, url: `https://files.catbox.moe/${file}`, line: 1 })]);
  });

  it('parses escaped URLs, skips wrappers/duplicates, allocates unique suffixes, and bounds input size', () => {
    const urls = parsePortraitList('https://files.catbox.moe/hv26xb.png\n笑： https://img.example/a%20b.webp?sig=a%2Fb#ignored\nabcd.AVIF');
    expect(urls.items.map(i => [i.name, i.url])).toEqual([
      ['hv26xb', 'https://files.catbox.moe/hv26xb.png'], ['笑', 'https://img.example/a%20b.webp?sig=a%2Fb'], ['abcd', 'https://files.catbox.moe/abcd.AVIF'],
    ]);

    const mixed = parsePortraitList('<portraits>\n不开心: 不开心_hv26xb.png\n坏行\nAndrea_happy_2ctstv.png\n\n</portraits>\nhttps://files.catbox.moe/hv26xb.png');
    expect(mixed.items.map(i => i.name)).toEqual(['不开心', 'Andrea_happy']);
    expect(mixed.failed).toEqual([expect.objectContaining({ line: 3, text: '坏行', reason: expect.any(String) })]);
    expect(mixed.skipped).toEqual([1, 5, 6, 7]);

    expect(parsePortraitList('名称: abcd.png\n名称: efgh.png\n名称_2: ijkl.png').items.map(i => i.name)).toEqual(['名称', '名称_3', '名称_2']);
    expect(parsePortraitList('https://u:p@img.example/a.png\nhttps://x.test/file.txt\n这一行没有图片').failed).toHaveLength(3);
    expect(() => parsePortraitList('中'.repeat(180_000))).toThrow(/输入|分批/);
    expect(() => parsePortraitList(Array.from({ length: 1001 }, (_, i) => `https://x.test/${i}.png`).join('\n'))).toThrow(/1000/);
  });

  it('learns literal example delimiters with or without names and rejects ambiguous/oversized lines', () => {
    const sample = '姓名[艾] => 图片(abcd.png)';
    const rule = buildPortraitExampleRule(sample, { start: sample.indexOf('艾'), end: sample.indexOf('艾') + 1 }, { start: sample.indexOf('abcd'), end: sample.indexOf('.png') + 4 });
    expect(extractPortraitExample('姓名[乔伊·很长名字] => 图片(abcdefgh.avif)', rule)).toEqual({ name: '乔伊·很长名字', file: 'abcdefgh.avif' });
    expect(() => extractPortraitExample('姓名[艾] => 图片(abcd.png) => 图片(efgh.png)', rule)).toThrow(/歧义|分隔/);

    const fileOnly = '图=(abcd.png)';
    const fileRule = buildPortraitExampleRule(fileOnly, null, { start: 3, end: 11 });
    expect(extractPortraitExample('图=(efgh.png)', fileRule)).toEqual({ file: 'efgh.png' });
    expect(() => extractPortraitExample('x'.repeat(10_000), fileRule)).toThrow(/过长/);
    expect(() => buildPortraitExampleRule(fileOnly, null, { start: 0, end: 0 })).toThrow(/片段/);
  });

  it('recommends unique row prefixes, preserves manual row/name edits per raw line, and stores preferences without source', () => {
    const character = { id: 'c', portraitRows: [{ id: 'a', title: 'Andrea', items: [] }, { id: 'b', title: 'Andrea happy', items: [] }, { id: 'j', title: '乔伊', items: [] }] } as unknown as ArchiveCharacter;
    expect(recommendPortraitRow('Andrea_happy_微笑', character.portraitRows!)).toBe('b');
    expect(recommendPortraitRow('未匹配', character.portraitRows!)).toBeNull();
    expect(recommendPortraitRow('乔伊害羞', [...character.portraitRows!, { id: 'j2', title: '乔 伊', items: [] }])).toBeNull();

    const first = buildPortraitPreview(parsePortraitList('乔伊害羞_abcd.png\n坏行'), [], character);
    first[0] = { ...first[0], name: '手改名字', rowId: 'a', manualName: true, manualRow: true };
    const next = buildPortraitPreview(parsePortraitList('新行\n乔伊害羞_abcd.png\n坏行'), first, character);
    expect(next[1]).toMatchObject({ name: '手改名字', rowId: 'a' });
    expect(next[0].name).not.toBe('手改名字');
    expect(buildPortraitPreview(parsePortraitList('乔伊开心_efgh.png'), first, character)[0]).toMatchObject({ name: '乔伊开心', rowId: 'j' });

    const rules = { mode: 'advanced' as const, pattern: '^([^:\\r\\n]+): (.+)$', template: 'https://image.example/$2', encode: true };
    const parsed = processPortraitImport({ ...rules, source: '\nAlice: abcd.png\n\nAlice: efgh.png' });
    const before = buildPortraitPreview(parsed, [], character);
    before[0] = { ...before[0], name: '手改名称', manualName: true, url: 'https://image.example/manual.png', manualUrl: true, rowId: 'a', manualRow: true };
    const after = buildPortraitPreview(processPortraitImport({ ...rules, source: 'Alice: efgh.png\n\n\nAlice: abcd.png' }), before, character);
    expect(after[0]).toMatchObject({ line: 1, url: 'https://image.example/efgh.png', name: 'Alice' });
    expect(after[1]).toMatchObject({ line: 4, url: 'https://image.example/manual.png', name: '手改名称', rowId: 'a' });

    const text = '姓名【乔伊】 文件【abcd.png】';
    const preRule = buildPortraitPreview(parsePortraitList(text), [], character);
    const start = text.indexOf('abcd');
    const rule = buildPortraitExampleRule(text, { start: 3, end: 5 }, { start, end: start + 8 });
    const result = processPortraitImport({ mode: 'auto', source: text, rule });
    const repaired = buildPortraitPreview(result, preRule, character);
    expect(repaired[0].selected).toBe(true);
    repaired[0].selected = false;
    expect(buildPortraitPreview(result, repaired, character)[0].selected).toBe(false);

    localStorage.clear();
    savePortraitImportPreferences({ version: 1, mode: 'auto', host: 'https://files.catbox.moe/', pattern: '', template: '', encode: true });
    expect(loadPortraitImportPreferences()).toMatchObject({ mode: 'auto', version: 1 });
    expect(JSON.stringify(loadPortraitImportPreferences())).not.toContain('source');
  });
});
