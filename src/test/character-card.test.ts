import { describe, expect, it } from 'vitest';
import {
  extractCharacterFromPngBuffer,
  normalizeCharacterCard,
  parseCharacterCardJson,
  getCharacterName,
  getFirstMessage,
  type STCharacterCard,
} from '@/lib/png-parser';
import { characterBookToWorldBook, isCharacterBook } from '@/lib/character-book';
import { applyEditsToCard, editsFromNormalized, exportCardJson, type CardEdits } from '@/lib/card-export';
import { applyCharacterPageCardEdits, applyCharacterPageDisplayMeta } from '@/lib/character-page-edit';
import { embedCharaInPng, __test } from '@/lib/png-writer';
import type { ArchiveCharacter } from '@/types/archive';

const { extractChunks, crc32, textChunkKeyword } = __test;
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

function makeMinimalPng(extraTextChunks: { keyword: string; value: string }[] = []): ArrayBuffer {
  const writeU32 = (v: number) => [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
  const strBytes = (s: string) => Array.from(s).map((c) => c.charCodeAt(0) & 0xff);
  const bytes: number[] = [...PNG_SIGNATURE];

  const pushChunk = (type: string, data: number[]) => {
    bytes.push(...writeU32(data.length));
    const typeBytes = strBytes(type);
    const crcInput = new Uint8Array([...typeBytes, ...data]);
    bytes.push(...typeBytes, ...data, ...writeU32(crc32(crcInput)));
  };

  pushChunk('IHDR', [0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
  pushChunk('IDAT', [0x78, 0x9c, 0x62, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01]);
  for (const t of extraTextChunks) {
    pushChunk('tEXt', [...strBytes(t.keyword), 0, ...strBytes(t.value)]);
  }
  pushChunk('IEND', []);

  return new Uint8Array(bytes).buffer;
}

function readChara(png: Uint8Array): unknown {
  const chunks = extractChunks(png);
  const chara = chunks.find((c) => textChunkKeyword(c) === 'chara');
  if (!chara) return null;
  const sep = chara.data.indexOf(0);
  let v = '';
  for (let i = sep + 1; i < chara.data.length; i++) v += String.fromCharCode(chara.data[i]);
  const binary = atob(v);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return JSON.parse(new TextDecoder('utf-8').decode(bytes));
}

function toBase64(value: ArrayBuffer): string {
  const bytes = new Uint8Array(value);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

describe('normalizeCharacterCard — 版本探测', () => {
  it('detects V1 (flat, no spec)', () => {
    const card: STCharacterCard = { name: 'Sera', description: 'd', first_mes: 'hi' };
    const n = normalizeCharacterCard(card);
    expect(n.spec).toBe('v1');
    expect(n.name).toBe('Sera');
    expect(n.description).toBe('d');
    expect(n.firstMessage).toBe('hi');
  });

  it('detects V2 by spec', () => {
    const card: STCharacterCard = {
      spec: 'chara_card_v2', spec_version: '2.0',
      data: { name: 'Bob', description: 'desc', personality: 'kind', scenario: 's', first_mes: 'yo', tags: ['a'] },
    };
    const n = normalizeCharacterCard(card);
    expect(n.spec).toBe('v2');
    expect(n.name).toBe('Bob');
    expect(n.personality).toBe('kind');
    expect(n.tags).toEqual(['a']);
  });

  it('normalizes avatar field (for portrait display)', () => {
    const card: STCharacterCard = { data: { name: 'A', avatar: 'https://x/y.png' } };
    expect(normalizeCharacterCard(card).avatar).toBe('https://x/y.png');
    expect(normalizeCharacterCard({ data: { name: 'B' } }).avatar).toBe('');
  });

  it('detects V2 when data present but spec missing', () => {
    const card: STCharacterCard = { data: { name: 'X' } };
    expect(normalizeCharacterCard(card).spec).toBe('v2');
  });

  it('detects V3 and reads new fields', () => {
    const card: STCharacterCard = {
      spec: 'chara_card_v3', spec_version: '3.0',
      data: {
        name: 'V3', nickname: 'Vee',
        group_only_greetings: ['hey group'],
        alternate_greetings: ['alt1', 'alt2'],
        assets: [{ type: 'icon', name: 'main', uri: 'embeded://main.png', ext: 'png' }],
      },
    };
    const n = normalizeCharacterCard(card);
    expect(n.spec).toBe('v3');
    expect(n.nickname).toBe('Vee');
    expect(n.groupOnlyGreetings).toEqual(['hey group']);
    expect(n.alternateGreetings).toEqual(['alt1', 'alt2']);
    expect(n.assets).toHaveLength(1);
  });

  it('falls back to safe defaults for missing fields', () => {
    const n = normalizeCharacterCard({ data: {} });
    expect(n.name).toBe('Character');
    expect(n.description).toBe('');
    expect(n.tags).toEqual([]);
    expect(n.alternateGreetings).toEqual([]);
  });
});

describe('legacy accessors stay backward-compatible', () => {
  it('getCharacterName / getFirstMessage work on V2', () => {
    const card: STCharacterCard = { data: { name: 'N', first_mes: 'F' } };
    expect(getCharacterName(card)).toBe('N');
    expect(getFirstMessage(card)).toBe('F');
  });
  it('parseCharacterCardJson parses JSON text', () => {
    const card = parseCharacterCardJson('{"name":"J","first_mes":"hi"}');
    expect(card.name).toBe('J');
  });
});

describe('characterBookToWorldBook & isCharacterBook', () => {
  it('converts a character_book (snake_case + extensions) to WorldBook', () => {
    const book = {
      name: "Sera's World",
      entries: [
        {
          keys: ['castle', 'fortress'],
          secondary_keys: ['dark'],
          comment: 'Castle lore',
          content: 'The castle...',
          enabled: true,
          insertion_order: 100,
          position: 'before_char',
          extensions: { position: 0, depth: 4, exclude_recursion: true, case_sensitive: true },
        },
      ],
    };
    const wb = characterBookToWorldBook(book);
    expect(wb).not.toBeNull();
    const e = wb!.entries['0'];
    expect(e.key).toEqual(['castle', 'fortress']);
    expect(e.keysecondary).toEqual(['dark']);
    expect(e.order).toBe(100);
    expect(e.enabled).toBe(true);
    expect(e.position).toBe(0);
    expect(e.excludeRecursion).toBe(true);
    expect(e.caseSensitive).toBe(true);
  });

  it('maps enabled:false → entry.enabled false', () => {
    const wb = characterBookToWorldBook({ entries: [{ keys: ['x'], content: 'c', enabled: false }] });
    expect(wb!.entries['0'].enabled).toBe(false);
  });

  it('handles object-form entries via parseWorldBook', () => {
    const wb = characterBookToWorldBook({ entries: { '0': { uid: 0, key: 'k', content: 'c' } } });
    expect(wb!.entries['0'].key).toEqual(['k']);
  });

  it('returns null for non-book input and validates isCharacterBook', () => {
    expect(characterBookToWorldBook(null)).toBeNull();
    expect(characterBookToWorldBook({ foo: 1 })).toBeNull();
    expect(isCharacterBook({ entries: [] })).toBe(true);
    expect(isCharacterBook({ scan_depth: 50 })).toBe(true);
    expect(isCharacterBook({ a: 1 })).toBe(false);
    expect(isCharacterBook(null)).toBe(false);
  });
});

describe('applyEditsToCard & exportCardJson', () => {
  const baseEdits: CardEdits = {
    name: 'Seraphina',
    nickname: 'Sera',
    description: 'edited desc',
    personality: 'kind',
    scenario: 'forest',
    firstMessage: 'Hello!',
    messageExample: '<START>',
    creatorNotes: 'note',
    systemPrompt: 'sys',
    postHistoryInstructions: 'jb',
    alternateGreetings: ['alt1', 'alt2'],
    tags: ['fantasy'],
    creator: 'me',
    characterVersion: '2.0',
  };

  it('writes edits into V2 data, preserves unknown fields, and does not mutate raw', () => {
    const raw: STCharacterCard = {
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: {
        name: 'Old',
        description: 'old desc',
        extensions: { world: 'MyWorld', fav: true },
        character_book: { entries: [] },
        some_unknown: 'keep me',
      } as Record<string, unknown>,
    };
    const out = applyEditsToCard(raw, baseEdits);
    expect(out.data?.description).toBe('edited desc');
    expect(out.data?.first_mes).toBe('Hello!');
    expect(out.data?.alternate_greetings).toEqual(['alt1', 'alt2']);
    expect(out.data?.extensions).toEqual({ world: 'MyWorld', fav: true });
    expect(out.data?.character_book).toEqual({ entries: [] });
    expect((out.data as Record<string, unknown>).some_unknown).toBe('keep me');
    expect(out.spec).toBe('chara_card_v2');
    expect(out.spec_version).toBe('2.0');
    expect(raw.data?.description).toBe('old desc');
  });

  it('preserves V3-only fields (assets/nickname/spec)', () => {
    const raw: STCharacterCard = {
      spec: 'chara_card_v3',
      spec_version: '3.0',
      data: {
        name: 'Old',
        assets: [{ type: 'icon', uri: 'embeded://main.png', name: 'main', ext: 'png' }],
        group_only_greetings: ['g1'],
      } as Record<string, unknown>,
    };
    const out = applyEditsToCard(raw, baseEdits);
    expect(out.spec).toBe('chara_card_v3');
    expect(out.data?.assets).toEqual([{ type: 'icon', uri: 'embeded://main.png', name: 'main', ext: 'png' }]);
    expect((out.data as Record<string, unknown>).group_only_greetings).toEqual(['g1']);
    expect(out.data?.nickname).toBe('Sera');
  });

  it('writes edits to top level for V1 flat card and serializes with 2-space indent', () => {
    const raw: STCharacterCard = { name: 'Old', description: 'old', avatar: 'none' };
    const out = applyEditsToCard(raw, baseEdits);
    expect(out.description).toBe('edited desc');
    expect(out.first_mes).toBe('Hello!');
    expect(out.avatar).toBe('none');
    expect(out.data).toBeUndefined();

    const json = exportCardJson({ spec: 'chara_card_v2', data: { name: 'X' } });
    expect(json).toContain('\n  "spec"');
    expect(JSON.parse(json).data.name).toBe('X');
  });
});

describe('embedCharaInPng', () => {
  it('embeds chara and reads back identical JSON including UTF-8 / Chinese', () => {
    const card = { spec: 'chara_card_v2', data: { name: '赛拉菲娜', description: '你好，旅行者。', personality: '温柔🌸' } };
    const out = embedCharaInPng(makeMinimalPng(), card);
    expect(readChara(out)).toEqual(card);
  });

  it('strips old chara AND ccv3 chunks (no stale data left)', () => {
    const png = makeMinimalPng([
      { keyword: 'chara', value: btoa('{"old":"chara"}') },
      { keyword: 'ccv3', value: btoa('{"old":"ccv3"}') },
    ]);
    const out = embedCharaInPng(png, { data: { name: 'New' } });
    const chunks = extractChunks(out);
    expect(chunks.filter((c) => textChunkKeyword(c) === 'chara')).toHaveLength(1);
    expect(chunks.filter((c) => textChunkKeyword(c) === 'ccv3')).toHaveLength(0);
    expect(readChara(out)).toEqual({ data: { name: 'New' } });
  });

  it('keeps IHDR/IDAT and IEND last with valid CRCs, and throws on non-PNG input', () => {
    const out = embedCharaInPng(makeMinimalPng(), { data: { name: 'X' } });
    const chunks = extractChunks(out);
    expect(chunks[0].type).toBe('IHDR');
    expect(chunks.some((c) => c.type === 'IDAT')).toBe(true);
    expect(chunks[chunks.length - 1].type).toBe('IEND');
    for (let i = 0; i < 8; i++) expect(out[i]).toBe(PNG_SIGNATURE[i]);
    expect(() => extractChunks(out)).not.toThrow();
    expect(() => embedCharaInPng(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer, {})).toThrow();
  });
});

describe('Character Page card editing', () => {
  const raw: STCharacterCard = {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data: {
      name: '原始名',
      description: '旧描述',
      first_mes: '旧开场白',
      alternate_greetings: ['旧备选'],
    },
  };

  function character(overrides: Partial<ArchiveCharacter> = {}): ArchiveCharacter {
    return {
      id: 'c1', name: '原始名', card: raw, tags: [], status: '未开始', createdAt: 1, updatedAt: 1, ...overrides,
    };
  }

  it('实际名同时更新 ST 卡字段和档案主名称（去首尾空格），保留本地展示名；清空时拒绝保存', () => {
    const edits: CardEdits = { ...editsFromNormalized(normalizeCharacterCard(raw)), name: '  新实际名  ' };
    const out = applyCharacterPageCardEdits(character({ displayMeta: { name: '我的别名' } }), edits);
    expect(out.name).toBe('新实际名');
    expect(out.card.data?.name).toBe('新实际名');
    expect(out.displayMeta?.name).toBe('我的别名');

    const blankEdits = { ...editsFromNormalized(normalizeCharacterCard(raw)), name: '   ' };
    expect(() => applyCharacterPageCardEdits(character(), blankEdits)).toThrow('实际名称不能为空');
  });

  it('保存时过滤空白备选开场白，不把空串写入卡片', () => {
    const edits = {
      ...editsFromNormalized(normalizeCharacterCard(raw)),
      alternateGreetings: ['新备选', '   ', ''],
    };
    const out = applyCharacterPageCardEdits(character(), edits);
    expect(out.card.data?.alternate_greetings).toEqual(['新备选']);
  });

  it('保存带 PNG 原图的卡时同步回写 chara 元数据，展示名只更新 STE 本地元数据', () => {
    const source = embedCharaInPng(makeMinimalPng(), raw);
    const edits = { ...editsFromNormalized(normalizeCharacterCard(raw)), name: '新实际名', firstMessage: '新开场白' };
    const out = applyCharacterPageCardEdits(character({ pngBase64: toBase64(source.buffer as ArrayBuffer) }), edits);
    const decoded = atob(out.pngBase64!);
    const png = Uint8Array.from(decoded, (char) => char.charCodeAt(0)).buffer;
    const decodedCard = extractCharacterFromPngBuffer(png);
    expect(normalizeCharacterCard(decodedCard).name).toBe('新实际名');
    expect(decodedCard.data?.first_mes).toBe('新开场白');

    const metaOut = applyCharacterPageDisplayMeta(character(), { name: '列表别名' });
    expect(metaOut.displayMeta?.name).toBe('列表别名');
    expect(metaOut.name).toBe('原始名');
    expect(metaOut.card.data?.name).toBe('原始名');
  });
});
