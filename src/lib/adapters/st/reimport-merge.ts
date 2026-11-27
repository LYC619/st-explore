/**
 * 重复导入合并（2.0 阶段4，定稿 5.3①）——纯函数，无 UI/存储依赖。
 */
import { getLocale, tr } from '@/lib/i18n';
import type { ChatMessage, ChatSession, STMetadata, STRawMessage } from '@/types/chat';

/** 标在 swipe_info[i].extra 上的旗标，UI 据此显示「STE 编辑版」徽标 */
export const STE_EDIT_SWIPE_FLAG = 'ste_edited_version';

export interface ReimportMergeResult {
  session: ChatSession;
  /** 追加的新楼数 */
  added: number;
  /** 正文有改动的楼数（STE 版已转 swipe，或候选里本来就有） */
  conflicted: number;
  /** 实际新增为 swipe 的条数（STE 版已在候选中时不重复加） */
  swipesAdded: number;
  /** 导入文件里没有、STE 独有而保留的楼数 */
  keptExtra: number;
  /** 是否有任何变化（决定要不要落库） */
  changed: boolean;
  /** 一句话摘要（toast 用） */
  summary: string;
}

function stripLocalRuntimeMetadata(meta?: STMetadata): Record<string, unknown> | undefined {
  if (!meta) return undefined;
  const clone = { ...(meta as Record<string, unknown>) };
  delete clone.ste_catalog;
  delete clone.ste_recovery;
  return clone;
}

function mergeMetadataPreservingLocal(current?: STMetadata, imported?: STMetadata): STMetadata | undefined {
  if (!imported) return current;
  const next: Record<string, unknown> = { ...(imported as Record<string, unknown>) };
  const curObj = current as Record<string, unknown> | undefined;
  if (curObj?.ste_catalog !== undefined && next.ste_catalog === undefined) {
    next.ste_catalog = structuredClone(curObj.ste_catalog);
  }
  if (curObj?.ste_recovery !== undefined && next.ste_recovery === undefined) {
    next.ste_recovery = structuredClone(curObj.ste_recovery);
  }
  return next as STMetadata;
}

function mergeSameContentFloor(cur: ChatMessage, imp: ChatMessage): { msg: ChatMessage; updated: boolean } {
  const curSwipes = Array.isArray(cur.rawData?.swipes) ? cur.rawData!.swipes : [];
  const impSwipes = Array.isArray(imp.rawData?.swipes) ? imp.rawData!.swipes : [];
  const hiddenDiffers = imp.rawData?.is_system !== undefined && Boolean(cur.hidden) !== Boolean(imp.hidden);
  const swipesChanged = impSwipes.length > 0 && JSON.stringify(curSwipes) !== JSON.stringify(impSwipes);
  if (!swipesChanged && !hiddenDiffers) {
    return { msg: cur, updated: false };
  }
  const nextRaw: STRawMessage = {
    ...(cur.rawData ?? {}),
    ...(imp.rawData ?? {}),
    mes: cur.content,
  };
  return {
    msg: {
      ...cur,
      ...(hiddenDiffers ? { hidden: imp.hidden } : {}),
      rawData: nextRaw,
    },
    updated: true,
  };
}

function mergeConflictFloor(cur: ChatMessage, imp: ChatMessage): { msg: ChatMessage; swipeAdded: boolean } {
  const raw: STRawMessage = imp.rawData ? { ...imp.rawData } : { mes: imp.content };
  const steText = cur.content;
  const existing = Array.isArray(raw.swipes) && raw.swipes.length > 0 ? (raw.swipes as string[]) : null;

  const k = existing ? existing.indexOf(steText) : -1;
  if (k >= 0) {
    raw.swipe_id = k;
    raw.mes = steText;
    return {
      msg: {
        ...imp,
        id: cur.id,
        content: steText,
        timestamp: cur.timestamp,
        hidden: imp.rawData?.is_system !== undefined ? imp.hidden : cur.hidden,
        rawData: raw,
      },
      swipeAdded: false,
    };
  }

  // 无候选池（或空数组 []）的楼先以 ST 正文起池（swipe_id 指向 0，正文仍是 ST 版）
  const swipes = existing ? [...existing] : [imp.content];
  if (!existing || typeof raw.swipe_id !== 'number' || raw.swipe_id < 0 || raw.swipe_id >= swipes.length) {
    raw.swipe_id = 0;
  }
  const info = Array.isArray(raw.swipe_info) ? [...raw.swipe_info] : [];
  while (info.length < swipes.length) info.push({});
  swipes.push(steText);
  info.push({
    send_date: cur.rawData?.send_date,
    extra: { [STE_EDIT_SWIPE_FLAG]: true, title: tr("STE 编辑版") },
  });
  raw.swipes = swipes;
  raw.swipe_info = info;
  return {
    msg: {
      ...imp,
      id: cur.id,
      hidden: imp.rawData?.is_system !== undefined ? imp.hidden : cur.hidden,
      rawData: raw,
    },
    swipeAdded: true,
  };
}

export function mergeReimport(
  current: ChatSession,
  imported: { messages: ChatMessage[]; metadata?: STMetadata },
): ReimportMergeResult {
  const cur = current.messages;
  const imp = imported.messages;
  const shared = Math.min(cur.length, imp.length);

  const merged: ChatMessage[] = [];
  let conflicted = 0;
  let swipesAdded = 0;
  let sameFloorUpdated = 0;

  for (let i = 0; i < shared; i++) {
    if (cur[i].content === imp[i].content) {
      const { msg, updated } = mergeSameContentFloor(cur[i], imp[i]);
      merged.push(msg);
      if (updated) sameFloorUpdated++;
      continue;
    }
    const { msg, swipeAdded } = mergeConflictFloor(cur[i], imp[i]);
    merged.push(msg);
    conflicted++;
    if (swipeAdded) swipesAdded++;
  }
  for (let i = shared; i < imp.length; i++) merged.push(imp[i]);
  for (let i = shared; i < cur.length; i++) merged.push(cur[i]);

  const added = Math.max(0, imp.length - cur.length);
  const keptExtra = Math.max(0, cur.length - imp.length);

  const metadataChanged =
    imported.metadata !== undefined &&
    JSON.stringify(stripLocalRuntimeMetadata(imported.metadata)) !==
      JSON.stringify(stripLocalRuntimeMetadata(current.rawMetadata));
  const changed = added > 0 || conflicted > 0 || sameFloorUpdated > 0 || metadataChanged;

  const parts: string[] = [];
  if (added > 0) parts.push(tr("新增 {{v0}} 楼", { v0: added }));
  if (swipesAdded > 0) parts.push(tr("{{v0}} 楼有改动已存为 swipe", { v0: swipesAdded }));
  const selectionKept = conflicted - swipesAdded + sameFloorUpdated;
  if (selectionKept > 0) parts.push(tr("{{v0}} 楼候选池已更新", { v0: selectionKept }));
  if (keptExtra > 0) parts.push(tr("STE 独有 {{v0}} 楼已保留", { v0: keptExtra }));
  if (parts.length === 0) {
    parts.push(metadataChanged ? tr("楼层没有新增，已同步对话设置信息") : tr("与导入文件一致，没有变化"));
  }

  const session: ChatSession = changed
    ? {
        ...current,
        messages: merged,
        rawMetadata: mergeMetadataPreservingLocal(current.rawMetadata, imported.metadata),
      }
    : current;

  return { session, added, conflicted, swipesAdded, keptExtra, changed, summary: parts.join(getLocale() === 'en' ? ', ' : '，') };
}
