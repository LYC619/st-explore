/**
 * 阅读包这条来源的 DataSource 实现。
 * 解析/预览/还原的细节在 lib/reading-pack/*；这里只把它们接到统一接口上。
 */
import type { DataSource, ImportPlan, SummaryWriteOutcome } from './types';
import type { ParsedReadingPack } from '@/types/reading-pack';
import {
  buildExistingIndex, previewReadingPack,
  restoreCharacter, restoreStory,
} from '@/lib/reading-pack/import';
import { saveSummary, saveSummaryIfCurrent } from '@/lib/summary-db';
import { importOutcome } from './import-condition';
import { importArchiveCharacter, importArchiveStory, saveArchiveStory, saveCharacter } from '@/lib/archive-db';

function legacyImport<T>(get: (id: string) => Promise<T | undefined>, save: (item: T) => Promise<void>) {
  return async (id: string, prepare: (local?: T) => T | undefined) => {
    const next = prepare(await get(id));
    if (next) await save(next);
  };
}

export interface ReadingPackInput {
  /** 当前请求已经在 worker 中解析的包；inspect/apply 不重复解压。 */
  parsed: ParsedReadingPack;
  /** 展示用来源名（文件名） */
  origin: string;
  /** 本地现有条目的 id→updatedAt，用来判 add/overwrite/skip */
  existing: {
    characters: { id: string; updatedAt: number }[];
    stories: { id: string; updatedAt: number }[];
    summaries: { id: string; updatedAt: number }[];
  };
}

export const readingPackSource: DataSource<ReadingPackInput> = {
  kind: 'reading-pack',
  label: '阅读包文件',
  isAvailable: () => true,

  async inspect(input) {
    const parsed = input.parsed;
    const index = buildExistingIndex(
      input.existing.characters, input.existing.stories, input.existing.summaries,
    );
    const preview = previewReadingPack(parsed, index);
    return {
      kind: 'reading-pack',
      origin: input.origin,
      producedBy: parsed.manifest.producedBy,
      characters: preview.characters,
      stories: preview.stories,
      summaries: preview.summaries,
      totals: preview.totals,
    };
  },

  async apply(input, plan, sink) {
    const parsed = input.parsed;
    const warnings: string[] = [];
    const written = { characters: 0, stories: 0, summaries: 0 };
    let skipped = 0;

    const actionOf = (rows: ImportPlan['characters'], id: string) =>
      rows.find((r) => r.id === id)?.action ?? 'skip';

    const expected = buildExistingIndex(input.existing.characters, input.existing.stories, input.existing.summaries);
    const importCharacter = 'importCharacter' in sink ? sink.importCharacter.bind(sink) : sink.saveCharacter === saveCharacter
      ? importArchiveCharacter : legacyImport(sink.getCharacter.bind(sink), sink.saveCharacter.bind(sink));
    const importStory = 'importStory' in sink ? sink.importStory.bind(sink) : sink.saveStory === saveArchiveStory
      ? importArchiveStory : legacyImport(sink.getStory.bind(sink), sink.saveStory.bind(sink));
    const record = (kind: keyof typeof written, label: string, outcome: SummaryWriteOutcome) => {
      if (outcome === 'written') { written[kind]++; return; }
      skipped++;
      warnings.push(outcome === 'deleted' ? `「${label}」在预览后已被删除，已跳过`
        : `「${label}」在预览后已有更新，已跳过覆盖以保留本地版本`);
    };

    for (const packChar of parsed.characters) {
      const action = actionOf(plan.characters, packChar.id);
      if (action === 'skip') { skipped++; continue; }
      await importCharacter(packChar.id, local => {
        const outcome = importOutcome({ action, expectedUpdatedAt: expected.characters.get(packChar.id) }, packChar.updatedAt, local?.updatedAt);
        record('characters', packChar.name, outcome);
        if (outcome !== 'written') return;
        const restored = restoreCharacter(parsed, packChar, local);
        if (packChar.cardMediaPath && !restored.pngBase64) warnings.push(`角色「${restored.name}」的卡面图片在包里缺失`);
        return restored;
      });
    }

    for (const packStory of parsed.stories) {
      const action = actionOf(plan.stories, packStory.id);
      if (action === 'skip') { skipped++; continue; }
      await importStory(packStory.id, local => {
        const outcome = importOutcome({ action, expectedUpdatedAt: expected.stories.get(packStory.id) }, packStory.updatedAt, local?.updatedAt);
        record('stories', packStory.title, outcome);
        if (outcome === 'written') return restoreStory(packStory, local);
      });
    }

    for (const item of parsed.summaries) {
      const action = actionOf(plan.summaries, item.id);
      if (action === 'skip') { skipped++; continue; }
      const expectedUpdatedAt = expected.summaries.get(item.id);
      let outcome: SummaryWriteOutcome = 'written';
      if (sink.saveSummaryIfCurrent) {
        outcome = await sink.saveSummaryIfCurrent(item, { action, expectedUpdatedAt });
      } else if (sink.saveSummary === saveSummary) {
        outcome = await saveSummaryIfCurrent(item, { action, expectedUpdatedAt });
      } else if (sink.getSummary) {
        const local = await sink.getSummary(item.id);
        outcome = importOutcome({ action, expectedUpdatedAt }, item.updatedAt, local?.updatedAt);
        if (outcome === 'written') await sink.saveSummary(item);
      } else {
        throw new Error('无法核对本地总结，导入已停止');
      }

      record('summaries', item.title, outcome);
    }

    return { written, skipped, warnings };
  },
};
