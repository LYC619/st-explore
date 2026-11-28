import { afterEach, describe, expect, it } from 'vitest';
import {
  generateSummaryId,
  generateSummaryTemplateId,
  SUMMARY_KIND_LABELS,
  type SummaryItem,
  type SummaryKind,
} from '@/types/summary';
import {
  BUILTIN_SUMMARY_TEMPLATES,
  getBuiltinTemplate,
  defaultTemplateIdForKind,
  templateMatchesKind,
  isBuiltinTemplate,
} from '@/lib/summary-templates';
import { hasUnsavedSummaryDraft } from '@/lib/summary-draft-state';
import { buildManualSummaryItem } from '@/lib/summary-factory';
import { editSummary } from '@/lib/summary-db';
import { parseDiary } from '@/lib/diary-parser';
import { extractMiniSummaries, miniSummariesToText } from '@/lib/mini-summary';
import { createMemFs } from '@/lib/vault/fs';
import { createVault } from '@/lib/vault/vault-backend';
import { getVaultEpoch, setActiveVault } from '@/lib/vault/active';
import type { ArchiveStory } from '@/types/archive';
import type { ChatSession } from '@/types/chat';

afterEach(() => setActiveVault(null));

describe('summary types & builtin templates', () => {
  it('generates distinct IDs with expected prefixes and covers all summary kinds', () => {
    const a = generateSummaryId();
    const b = generateSummaryId();
    expect(a).toMatch(/^sum_\d+_[a-z0-9]+$/);
    expect(a).not.toBe(b);
    expect(generateSummaryTemplateId()).toMatch(/^stpl_\d+_[a-z0-9]+$/);
    expect(Object.keys(SUMMARY_KIND_LABELS).sort()).toEqual(['diary', 'diy', 'volume']);
  });

  it('provides clean builtin templates for each kind, macro placeholders, and kind matching', () => {
    expect(BUILTIN_SUMMARY_TEMPLATES.length).toBeGreaterThanOrEqual(3);
    for (const kind of ['volume', 'diary', 'diy'] as SummaryKind[]) {
      const t = getBuiltinTemplate(defaultTemplateIdForKind(kind))!;
      expect(t.kind).toBe(kind);
      expect(isBuiltinTemplate(t)).toBe(true);
      expect(t.content.length).toBeGreaterThan(50);
    }

    const novelize = getBuiltinTemplate('builtin-novelize')!;
    expect(novelize.kind).toBe('diy');
    expect(novelize.content).toContain('小说');

    const vol = getBuiltinTemplate('builtin-volume')!;
    for (const part of ['{{volume}}', '存档节点', '关键事件索引', '角色图鉴', '卷末状态']) {
      expect(vol.content).toContain(part);
    }

    const diary = getBuiltinTemplate('builtin-diary')!;
    expect(diary.content).toContain('{{char}}');
    expect(diary.content).toContain('第一人称');

    for (const t of BUILTIN_SUMMARY_TEMPLATES) {
      expect(t.content).not.toContain('林劫');
      expect(t.content).not.toContain('性经验');
      expect(t.content).not.toContain('敏感带');
    }

    expect(templateMatchesKind({ kind: 'volume' }, 'volume')).toBe(true);
    expect(templateMatchesKind({ kind: 'diary' }, 'volume')).toBe(false);
    for (const kind of ['volume', 'diary', 'diy'] as SummaryKind[]) {
      expect(templateMatchesKind({ kind: 'any' }, kind)).toBe(true);
    }
  });
});

describe('summary draft state, manual factory & conflict guard', () => {
  const record: SummaryItem = {
    id: 'summary-1', bookId: 'story-1', bookTitle: '测试故事', kind: 'volume',
    title: '第一卷', floorStart: 0, floorEnd: 10, content: '已保存正文', createdAt: 1, updatedAt: 1,
  };

  it('detects unsaved drafts for new content, modified records, and in-flight streaming', () => {
    expect(hasUnsavedSummaryDraft({ record: null, title: '', content: '', streaming: false })).toBe(false);
    expect(hasUnsavedSummaryDraft({ record, title: record.title, content: record.content, streaming: false })).toBe(false);
    expect(hasUnsavedSummaryDraft({ record: null, title: '', content: '草稿', streaming: false })).toBe(true);
    expect(hasUnsavedSummaryDraft({ record, title: '改名后', content: record.content, streaming: false })).toBe(true);
    expect(hasUnsavedSummaryDraft({ record, title: record.title, content: '修改正文', streaming: false })).toBe(true);
    expect(hasUnsavedSummaryDraft({ record, title: record.title, content: record.content, streaming: true })).toBe(true);
  });

  it('builds manual summary items using branch range and auto/explicit volume numbers', () => {
    const story = {
      id: 'story-1', title: '故事', session: { messages: [{ id: 'm1' }, { id: 'm2' }] },
      branches: [{ id: 'branch-1', name: '支线', session: { messages: [{ id: 'b1' }, { id: 'b2' }, { id: 'b3' }] } }],
    } as unknown as ArchiveStory;
    const item = buildManualSummaryItem({ story, kind: 'volume', branchId: 'branch-1', content: '# 记录', existingVolumes: [{ volumeNumber: 2 }] });
    expect(item).toMatchObject({ floorStart: 0, floorEnd: 2, volumeNumber: 3, content: '# 记录' });
    expect(buildManualSummaryItem({ story, kind: 'volume', branchId: null, content: 'x', volumeNumber: 9 }).volumeNumber).toBe(9);
  });

  it('keeps newer edits, deleted records, and switched vaults safe from stale detail editors', async () => {
    const vault = createVault(createMemFs());
    setActiveVault(vault);
    const item: SummaryItem = {
      id: 'fixture', bookId: null, bookTitle: '', kind: 'volume', title: 'Synthetic',
      content: 'Original', floorStart: 0, floorEnd: 0, createdAt: 1, updatedAt: 1,
    };
    const repo = vault.repo<SummaryItem>('summaries');
    await repo.put(item);
    const baseline = (await repo.get(item.id))!;
    const epoch = getVaultEpoch();
    const patch = { title: 'Draft', content: 'Draft' };

    await repo.put({ ...baseline, content: 'Newer' });
    await expect(editSummary(baseline, patch, epoch)).rejects.toThrow('记录已修改');
    expect((await repo.get(item.id))?.content).toBe('Newer');

    await repo.remove(item.id);
    await expect(editSummary(baseline, patch, epoch)).rejects.toThrow('删除');
    expect(await repo.get(item.id)).toBeUndefined();

    const other = createVault(createMemFs());
    setActiveVault(other);
    await other.repo('summaries').put(item);
    await expect(editSummary(baseline, patch, epoch)).rejects.toThrow('文件库已切换');
    expect((await other.repo<SummaryItem>('summaries').get(item.id))?.content).toBe('Original');
  });
});

describe('parseDiary & mini-summary extraction', () => {
  it('parses multi-entry <diary>, signatures, fenced HTML, bare dated text, and plain/empty text', () => {
    const r = parseDiary(`<diary datetime="2026/07/04 20:00">
开场白，情绪基调。

2026/07/04
**难忘的一天**
今天发生了很多事，我感到既紧张又期待。

---

2026/07/05
**平静的午后**
喝了杯茶，想起昨天的事。

—— 爱丽丝
</diary>`);
    expect(r.entries.map((e) => e.title)).toEqual(expect.arrayContaining(['难忘的一天', '平静的午后']));
    const first = r.entries.find((e) => e.title === '难忘的一天')!;
    expect(first.date).toBe('2026/07/04');
    expect(first.body).toContain('今天发生了很多事');

    expect(parseDiary('**标题**\n正文\n\n---\n\n—— 鲍勃').signature).toBe('鲍勃');
    expect(parseDiary('```html\n<diary>\n**日**\n内容\n</diary>\n```').entries[0].title).toBe('日');
    expect(parseDiary('2026-01-01\n**元旦**\n新年第一天').entries[0]).toMatchObject({ title: '元旦', date: '2026-01-01' });
    expect(parseDiary('')).toMatchObject({ entries: [], raw: '' });
    expect(parseDiary('就是一段普通文字没有任何日记结构').raw).toContain('普通文字');
  });

  it('extracts mini-summaries via capture groups or full match, skips invalid/unmatched, and formats text', () => {
    const mkSession = (msgs: { role: 'user' | 'assistant'; content: string }[]): ChatSession => ({
      id: 's', title: 't', character: { name: 'AI' }, user: { name: '我' }, createdAt: 0,
      messages: msgs.map((m, i) => ({ id: String(i), role: m.role, content: m.content, is_user: m.role === 'user' })),
    });

    const pairs = extractMiniSummaries(mkSession([
      { role: 'user', content: '我们去森林吧' },
      { role: 'assistant', content: '好的，出发了。<summary>去了森林</summary>' },
      { role: 'user', content: '看到了什么' },
      { role: 'assistant', content: '一头鹿。<summary>遇见鹿</summary>' },
    ]), '/<summary>([\\s\\S]*?)<\\/summary>/g');
    expect(pairs).toEqual([
      { floor: 1, userText: '我们去森林吧', summary: '去了森林' },
      { floor: 3, userText: '看到了什么', summary: '遇见鹿' },
    ]);

    expect(extractMiniSummaries(mkSession([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: '正文……【小结：平安无事】' },
    ]), '/【小结：.*?】/')[0].summary).toBe('【小结：平安无事】');

    expect(extractMiniSummaries(mkSession([{ role: 'user', content: 'a' }, { role: 'assistant', content: '没有小结的普通回复' }]), '/<summary>(.*?)<\\/summary>/')).toEqual([]);
    expect(extractMiniSummaries(mkSession([{ role: 'assistant', content: 'x' }]), 'not-a-regex')).toEqual([]);
    expect(extractMiniSummaries(mkSession([{ role: 'assistant', content: '开场<summary>序幕</summary>' }]), '/<summary>(.*?)<\\/summary>/')[0])
      .toEqual({ floor: 0, userText: '', summary: '序幕' });

    const formatted = miniSummariesToText([
      { floor: 1, userText: '去森林', summary: '去了森林' },
      { floor: 3, userText: '', summary: '遇见鹿' },
    ]);
    expect(formatted).toContain('【用户】去森林');
    expect(formatted).toContain('【小结 #1】去了森林');
    expect(formatted).toContain('【小结 #3】遇见鹿');
    expect(formatted).not.toContain('【用户】\n【小结 #3】');
  });
});
