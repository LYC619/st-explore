import { getLocale } from '@/lib/i18n';
import { tr } from '@/lib/i18n';
import { useI18n, useLocalizedMemo } from '@/lib/i18n/react';
import { CompletionWarning } from '@/components/ai-tools/CompletionWarning';
import { isLLMConfigured, isLLMCancelled } from '@/lib/llm';
import { formatBuiltinPrompt } from '@/lib/builtin-prompts';
/**
 * 记录工作台（2.0 阶段3，从 pages/Summary.tsx 拆出的生成+编辑流）。
 * 管一条总结/日记/DIY 记录：选脉络（主线/分支）和楼层范围 → 挂预设/世界书 → 选模板
 * → 生成草稿（流式，自动暂存）→ 编辑确认保存（永久）。每条记录存生成参数快照。
 * 卷号逻辑照旧：默认已有最大卷号+1，可手改；生成时盖章，保存用盖章值。
 * 父组件用 key 重挂来切换记录（key = record.id 或 'new-<kind>'）。
 */
import { useMemo, useState, useEffect, useRef, useCallback, forwardRef, useImperativeHandle, type ReactNode  } from 'react';
import { Sparkles, Square, Loader2, BookOpen, Pencil } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DeleteConfirmDialog } from '@/components/DeleteConfirmDialog';
import { MoveRecordDialog } from './MoveRecordDialog';
import type { RemoveOptions } from '@/lib/repo';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useToast } from '@/hooks/use-toast';
import { loadAPIConfig } from '@/components/ai-tools';
import { ApiStatusLine } from '@/components/ai-tools/ApiStatusLine';
import { callOpenAIMessages } from '@/lib/llm';
import { MarkdownLite } from '@/components/MarkdownLite';
import { DiaryView } from '@/components/summary/DiaryView';
import type { ArchiveStory } from '@/types/archive';
import type { ChatSession } from '@/types/chat';
import type { NormalizedPreset } from '@/types/preset';
import type { WorldBook } from '@/types/worldbook';
import type { SummaryKind, SummaryItem } from '@/types/summary';
import { SUMMARY_KIND_LABELS, generateSummaryId } from '@/types/summary';
import {
  listTemplatesForKind,
  defaultTemplateIdForKind,
  getBuiltinTemplate,
  type AnySummaryTemplate,
} from '@/lib/summary-templates';
import { getSummaryTemplate, saveSummary, getAllSummaries, deleteSummary } from '@/lib/summary-db';
import { getAllPresets } from '@/lib/preset-db';
import { getAllWorldBooks } from '@/lib/worldbook-db';
import { subscribeRecordChanges } from '@/lib/repo/changes';
import { buildSummaryMessages, extractTitle, inferVolumeNumber } from '@/lib/summary-engine';
import { getBranchLine } from '@/lib/archive-db';
import { FloorRangePicker, type FloorAnchor } from '@/components/summary/FloorRangePicker';
import { TemplatePicker } from '@/components/summary/TemplatePicker';
import { SummaryResultEditor } from '@/components/summary/SummaryResultEditor';
import { AttachPanel, type AttachState } from '@/components/summary/AttachPanel';
import { PriorVolumesPanel } from '@/components/summary/PriorVolumesPanel';
import { BatchProcessor } from '@/components/summary/BatchProcessor';
import { substituteVars } from '@/lib/preset-parser';
import { hasUnsavedSummaryDraft } from '@/lib/summary-draft-state';
import { RecordVolumeFields } from '@/components/summary/RecordVolumeFields';
import { compareSummaryOrder } from '@/lib/summary-order';

const MAIN = '__main__';

interface RecordWorkbenchProps {
  story: ArchiveStory;
  kind: SummaryKind;
  /** null = 新建（保存后由父组件切到已存 id） */
  record: SummaryItem | null;
  /** 新建时默认脉络 = 工作区当前分支 */
  defaultBranchId: string | null;
  /** 保存/自动暂存落库后通知（父组件刷新索引并选中该条） */
  onSaved: (item: SummaryItem, truncated?: boolean) => void;
  /** Keep the current workspace warning through its autosave remount, outside saved content. */
  initialTruncated?: boolean;
  /** 「不要了」删掉记录后通知（父组件刷新索引并取消选中）。不传则不显示该按钮。 */
  onDiscarded?: (id: string | null) => void;
  /** 旧版总结页右栏顶部的已存记录列表。 */
  sidePanel?: ReactNode;
  /** 旧版总结页左栏顶部的类型切换。 */
  configurationHeader?: ReactNode;
  /** 默认沿用整理面板行为；旧版总结页无结果时不渲染空编辑器。 */
  showEmptyEditor?: boolean;
  /** 上层把 API 状态并入紧凑标题栏时关闭本行。 */
  showApiStatus?: boolean;
  /** 右栏已存记录列表的刷新序号；变化时重读已有分卷（卷号建议/前情勾选跟着更新）。 */
  recordsRefreshKey?: number;
}

export interface RecordWorkbenchHandle {
  /** 右栏「重新生成」：按记录的 genParams 回填挂载并转为生成新条目 */
  regenerate: () => void;
  /** 旧版总结页的“手动添加总结”：展开一份空白草稿。 */
  startManual: () => void;
  /** 切换类型/页面前判断当前编辑器是否有尚未落库的内容。 */
  hasUnsavedDraft: () => boolean;
}

export const RecordWorkbench = forwardRef<RecordWorkbenchHandle, RecordWorkbenchProps>(
  function RecordWorkbench({
    story,
    kind,
    record,
    defaultBranchId,
    onSaved,
    initialTruncated = false,
    onDiscarded,
    sidePanel,
    configurationHeader,
    showEmptyEditor = true,
    showApiStatus = true,
    recordsRefreshKey = 0,
  }, ref) {
  useI18n();
    const { toast } = useToast();
    const [truncated, setTruncated] = useState(initialTruncated);

    // 脉络选择：记录带 branchId 用记录的；新建默认工作区当前分支。分支被删则回落主线
    const initialBranch = record ? (record.branchId ?? null) : defaultBranchId;
    const [branchId, setBranchId] = useState<string | null>(
      initialBranch && story.branches?.some((b) => b.id === initialBranch) ? initialBranch : null,
    );
    const line = getBranchLine(story, branchId) ?? getBranchLine(story, null)!;
    const session: ChatSession = line.session;
    const maxIdx = Math.max(0, session.messages.length - 1);

    const [floorStart, setFloorStart] = useState(() => Math.min(record?.floorStart ?? 0, maxIdx));
    const [floorEnd, setFloorEnd] = useState(() => Math.min(record?.floorEnd ?? maxIdx, maxIdx));
    const [rangeAttached, setRangeAttached] = useState(!record?.rangeDetached);
    const rangeDetached = !!record?.rangeDetached && !rangeAttached;
    const [moveOpen, setMoveOpen] = useState(false);
    const [diaryOwner, setDiaryOwner] = useState(record?.diaryOwner ?? record?.genParams?.diaryOwner ?? '');

    const [templates, setTemplates] = useState<AnySummaryTemplate[]>([]);
    const [templateId, setTemplateId] = useState<string>(record?.genParams?.templateId ?? defaultTemplateIdForKind(kind));
    const [templateContent, setTemplateContent] = useState<string>(
      record?.genParams?.templateSnapshot ?? getBuiltinTemplate(defaultTemplateIdForKind(kind))?.content ?? '',
    );

    const [resultTitle, setResultTitle] = useState(record?.title ?? '');
    const [resultContent, setResultContent] = useState(record?.content ?? '');
    const [streaming, setStreaming] = useState(false);
    const [currentSummaryId, setCurrentSummaryId] = useState<string | null>(record?.id ?? null);
    const [savedPermanent, setSavedPermanent] = useState(record ? !record.autoSaved : false);
    // 当前结果所属卷号（生成时盖章/载入回填）；保存用它而非实时 nextVolumeNumber，防 priors 变化顶号
    const [resultVolume, setResultVolume] = useState(record?.volumeNumber?.toString() ?? '');
    const [resultCategory, setResultCategory] = useState<SummaryItem['volumeCategory']>(record?.volumeCategory);
    const [metadataEdited, setMetadataEdited] = useState(false);
    const resultMetadata = { volumeNumber: resultCategory !== 'other' && resultVolume ? Number(resultVolume) : undefined, volumeCategory: resultCategory };
    const hasDraft = (!!record?.rangeDetached && rangeAttached) || (!record && metadataEdited) || hasUnsavedSummaryDraft({
      record, title: resultTitle, content: resultContent, streaming, metadata: resultMetadata,
    });
    const [manualDraft, setManualDraft] = useState(false);
    // 预览模式：MD 排版阅读（日记用日记本）；编辑回 textarea
    const [preview, setPreview] = useState(false);

    const [attach, setAttach] = useState<AttachState>({
      presetId: null, worldbookId: null, worldbookMode: 'constant', worldbookUids: [],
    });

    const [priorVolumes, setPriorVolumes] = useState<SummaryItem[]>([]);
    const [priorSelectedIds, setPriorSelectedIds] = useState<string[]>([]);

    const abortRef = useRef<AbortController | null>(null);
    const outputRef = useRef('');
    const resultRef = useRef<HTMLDivElement | null>(null);

    useEffect(() => () => {
      abortRef.current?.abort();
    }, []);

    /**
     * 右栏滚到「生成结果」。右栏顶上还压着已存记录列表/返回条，
     * 只滚外层容器等于没动——要滚的是结果块本身（0826 反馈 5）。
     * 双 rAF：等结果块真正渲染出来（生成时它由 streaming 才挂上）再滚。
     */
    const scrollResultIntoView = useCallback(() => {
      requestAnimationFrame(() => requestAnimationFrame(() => {
        resultRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }));
    }, []);

    // 换脉络后楼层范围夹到新会话的合法区间
    const switchBranch = (v: string) => {
      const next = v === MAIN ? null : v;
      setBranchId(next);
      const nl = getBranchLine(story, next) ?? getBranchLine(story, null)!;
      const m = Math.max(0, nl.session.messages.length - 1);
      setFloorStart((s) => Math.min(s, m));
      setFloorEnd((e) => Math.min(e, m));
    };

    // 模板列表
    const toastRef = useRef(toast); toastRef.current = toast;
    const reloadTemplates = useCallback(async (keepSelected?: string) => {
      const list = await listTemplatesForKind(kind).catch((err) => { toastRef.current({ title: tr("读取总结模板未成功"), description: err instanceof Error ? err.message : tr("已暂用内置默认模板，可稍后重试"), variant: 'destructive' }); return null; });
      if (!list) return;
      setTemplates(list);
      if (keepSelected && !list.some((t) => t.id === keepSelected)) {
        setTemplateId(defaultTemplateIdForKind(kind));
      }
    }, [kind]);
    useEffect(() => { reloadTemplates(templateId); /* 首载保留记录里的模板选择 */ }, [reloadTemplates]); // eslint-disable-line react-hooks/exhaustive-deps

    // 本故事已有分卷（连贯性 + 卷号建议；全脉络共用一套卷号）
    const [volumeLoadError, setVolumeLoadError] = useState<string | null>(null);
    const reloadVolumes = useCallback(async () => {
      setVolumeLoadError(null);
      const all = await getAllSummaries().catch((err) => { setVolumeLoadError(err instanceof Error ? err.message : tr("读取已有分卷失败")); return null; });
      if (!all) return;
      const vols = all
        .filter((s) => s.bookId === story.id && s.kind === 'volume')
        .sort(compareSummaryOrder);
      setPriorVolumes(vols);
      setPriorSelectedIds(vols.map((v) => v.id)); // 默认全选（连贯性关键）
    }, [story.id]);
    // recordsRefreshKey：右栏已存列表里增删改条目后，卷号建议和前情勾选跟着重读
    useEffect(() => { reloadVolumes(); }, [reloadVolumes, recordsRefreshKey]);

    const nextVolumeNumber = useMemo(() => inferVolumeNumber(priorVolumes), [priorVolumes]);
    const [volumeOverride, setVolumeOverride] = useState<number | null>(null);
    // 「本次生成的卷号」一律按已有分卷推下一卷（手动录入的卷也在 priorVolumes 里）。
    // 不再回落到 record.volumeNumber——保存后父组件会把刚存的条目回灌成 record，
    // 那样左边就永远停在刚录的那一卷（0826 反馈 5）。要重做某一卷走「重新生成」，
    // 它会显式把 volumeOverride 设成原卷号；改存已有条目用 resultVolume 保号，两条路都不受影响。
    const effectiveVolume = volumeOverride ?? nextVolumeNumber;
    const suggestedStart = useMemo(
      () => (priorVolumes.length ? Math.max(...priorVolumes.map((v) => v.floorEnd)) + 1 : undefined),
      [priorVolumes]
    );

    // 书签锚点：当前脉络的章节标记 + 收藏楼层
    const anchors = useLocalizedMemo(() => {
      const indexById = new Map(session.messages.map((m, i) => [m.id, i]));
      const list: FloorAnchor[] = [];
      line.markers.forEach((mk) => {
        const idx = indexById.get(mk.messageId);
        if (idx != null) list.push({ floor: idx, label: tr("章节 · {{v0}}", { v0: mk.title }) });
      });
      (line.favorites ?? []).forEach((id) => {
        const idx = indexById.get(id);
        if (idx != null) {
          const snippet = session.messages[idx].content.replace(/\s+/g, ' ').trim().slice(0, 24);
          list.push({ floor: idx, label: tr("收藏 · {{v0}}", { v0: snippet }) });
        }
      });
      return list.sort((a, b) => a.floor - b.floor);
    }, [session, line.markers, line.favorites]);

    const handleSelectTemplate = async (id: string) => {
      setTemplateId(id);
      const builtin = getBuiltinTemplate(id);
      if (builtin) { setTemplateContent(builtin.content); return; }
      const custom = await getSummaryTemplate(id);
      if (custom) setTemplateContent(custom.content);
    };

    const floorCount = useMemo(
      () => Math.max(0, Math.min(floorEnd, maxIdx) - Math.max(0, floorStart) + 1),
      [floorStart, floorEnd, maxIdx]
    );

    const [presetMap, setPresetMap] = useState<Map<string, NormalizedPreset>>(new Map());
    const [worldbookMap, setWorldbookMap] = useState<Map<string, WorldBook>>(new Map());
    const [assetsLoaded, setAssetsLoaded] = useState(false);
    const [assetLoadError, setAssetLoadError] = useState<string | null>(null);
    useEffect(() => {
      let live = true;
      let seq = 0;
      const loadAssets = () => {
        const current = ++seq;
        Promise.all([getAllPresets(), getAllWorldBooks()])
          .then(([ps, ws]) => {
            if (!live || current !== seq) return;
            setPresetMap(new Map(ps.map((p) => [p.id, p.preset])));
            setWorldbookMap(new Map(ws.map((w) => [w.id, w.worldbook])));
            setAssetLoadError(null);
            setAssetsLoaded(true);
          })
          .catch((error: unknown) => {
            if (!live || current !== seq) return;
            setAssetLoadError(error instanceof Error ? error.message : tr("无法读取预设与世界书库"));
            setAssetsLoaded(true);
          });
      };
      loadAssets();
      const off = subscribeRecordChanges((change) => {
        if (change.store === 'presets' || change.store === 'worldbooks') loadAssets();
      });
      return () => { live = false; off(); };
    }, []);

    // 日记主角非空时，自动在模板末尾附加定向指令
    const effectiveTemplate = useMemo(() => {
      const owner = diaryOwner.trim();
      if (kind === 'diary' && owner) {
        return `${templateContent.trimEnd()}\n\n${formatBuiltinPrompt('summary.diary-owner', { owner })}`;
      }
      return templateContent;
    }, [kind, diaryOwner, templateContent]);

    const buildEngineInput = useCallback(() => {
      const priors = kind === 'volume'
        ? priorVolumes.filter((v) => priorSelectedIds.includes(v.id))
        : [];
      return {
        session,
        floorStart,
        floorEnd,
        template: effectiveTemplate,
        preset: attach.presetId ? presetMap.get(attach.presetId) : undefined,
        worldbook: attach.worldbookId ? worldbookMap.get(attach.worldbookId) : undefined,
        worldbookMode: attach.worldbookMode,
        worldbookUids: attach.worldbookUids,
        priorSummaries: priors,
        volumeNumber: kind === 'volume' ? effectiveVolume : undefined,
        options: { speakerPrefix: true },
      };
    }, [session, kind, priorVolumes, priorSelectedIds, floorStart, floorEnd, effectiveTemplate,
        attach, presetMap, worldbookMap, effectiveVolume]);

    const tokenEstimate = useMemo(() => {
      try { return buildSummaryMessages(buildEngineInput()).tokenEstimate; } catch { return 0; }
    }, [buildEngineInput]);

    // 批量分段的系统提示词：当前模板正文做宏替换（轻量直调）
    const batchSystemPrompt = useMemo(() => {
      const base = substituteVars(effectiveTemplate, session.character?.name || '角色', session.user?.name || '用户');
      return base.replace(/\{\{volume\}\}/gi, String(effectiveVolume));
    }, [session, effectiveTemplate, effectiveVolume]);

    const buildSegmentMessages = useCallback((s: number, e: number) => {
      try {
        const built = buildSummaryMessages({ ...buildEngineInput(), floorStart: s, floorEnd: e, priorSummaries: [], volumeNumber: undefined });
        return { messages: built.messages, params: built.params };
      } catch {
        return null;
      }
    }, [buildEngineInput]);

    const handleBatchMerge = (text: string) => {
      setResultTitle(tr("{{v0}} · 批量合并 {{v1}}", { v0: SUMMARY_KIND_LABELS[kind], v1: new Date().toLocaleDateString(getLocale()) }));
      setResultContent(text);
      setCurrentSummaryId(null);
      setSavedPermanent(false);
      setResultVolume('');
      setResultCategory(undefined);
      setPreview(false);
      setManualDraft(false);
      scrollResultIntoView();
      toast({ title: tr("已送入结果编辑器"), description: tr("可继续编辑后保存") });
    };

    /** 选中模板的显示名（存进快照，索引里 diy 显示模板名） */
    const selectedTemplateTitle = templates.find((t) => t.id === templateId)?.title;

    const buildItem = (content: string, title: string, autoSaved: boolean, id: string, volume?: number, category?: SummaryItem['volumeCategory']): SummaryItem => ({
      ...(record?.id === id ? record : {}),
      id,
      bookId: story.id,
      bookTitle: story.title,
      kind,
      title,
      volumeNumber: kind !== 'diy' && category !== 'other' ? volume : undefined,
      volumeCategory: kind !== 'diy' ? category : undefined,
      diaryOwner: kind === 'diary' ? diaryOwner.trim() || undefined : undefined,
      branchId: branchId ?? undefined,
      floorStart: rangeDetached && record ? record.floorStart : floorStart,
      floorEnd: rangeDetached && record ? record.floorEnd : floorEnd,
      rangeDetached,
      provenance: record?.id === id ? record.provenance : undefined,
      content,
      genParams: rangeDetached ? record?.genParams : {
        model: loadAPIConfig().model,
        presetId: attach.presetId ?? undefined,
        worldbookId: attach.worldbookId ?? undefined,
        worldbookMode: attach.worldbookId ? attach.worldbookMode : undefined,
        worldbookUids: attach.worldbookMode === 'manual' ? attach.worldbookUids : undefined,
        priorSummaryIds: kind === 'volume' ? priorSelectedIds : undefined,
        templateId,
        templateTitle: selectedTemplateTitle,
        templateSnapshot: templateContent,
        speakerPrefix: true,
        diaryOwner: kind === 'diary' && diaryOwner.trim() ? diaryOwner.trim() : undefined,
      },
      createdAt: record?.id === id ? record.createdAt : Date.now(),
      updatedAt: Date.now(),
      autoSaved,
    });

    const autoSave = async (content: string, title: string, volume: number | undefined, wasTruncated: boolean) => {
      const id = generateSummaryId();
      const item = buildItem(content, title, false, id, volume);
      await saveSummary(item);
      setCurrentSummaryId(id);
      setSavedPermanent(true);
      setVolumeOverride(null);
      onSaved(item, wasTruncated);
    };

    const handleGenerate = async () => {
      if (rangeDetached) {
        toast({ title: tr("请先关联目标故事的楼层范围") });
        return;
      }
      const config = loadAPIConfig();
      if (!isLLMConfigured(config)) {
        toast({ title: tr("请先配置接口地址和模型"), description: tr("前往「AI 配置」页配置后回来生成"), variant: 'destructive' });
        return;
      }
      if (assetLoadError && (attach.presetId || attach.worldbookId)) {
        toast({ title: tr("挂载设定读取失败"), description: tr("{{v0}}；请先清除挂载或重试读取后再生成", { v0: assetLoadError }), variant: 'destructive' });
        return;
      }
      if (!assetsLoaded && (attach.presetId || attach.worldbookId)) {
        toast({ title: tr("正在加载挂载的预设与世界书，请稍候一秒再试") });
        return;
      }
      if (attach.presetId && !presetMap.has(attach.presetId)) {
        toast({ title: tr("所挂载的预设已不存在"), description: tr("请在左侧「挂载设定」重新选择预设或清除挂载"), variant: 'destructive' });
        return;
      }
      if (attach.worldbookId && !worldbookMap.has(attach.worldbookId)) {
        toast({ title: tr("所挂载的世界书已不存在"), description: tr("请在左侧「挂载设定」重新选择世界书或清除挂载"), variant: 'destructive' });
        return;
      }
      if (kind === 'volume' && volumeLoadError) {
        toast({ title: tr("请先重试读取已有分卷"), description: tr("当前分卷列表读取未成功，继续生成可能导致卷号错位"), variant: 'destructive' });
        return;
      }
      const { messages, params, warnings } = buildSummaryMessages(buildEngineInput());
      if (messages.length === 0) {
        toast({ title: tr("没有可总结的内容"), variant: 'destructive' });
        return;
      }
      warnings.forEach((w) => toast({ title: tr("提示"), description: w }));

      const vol = kind === 'volume' ? effectiveVolume : undefined;
      setResultVolume(vol?.toString() ?? '');
      setResultCategory(undefined);
      setMetadataEdited(false);
      setPreview(false);
      setManualDraft(false);
      setTruncated(false);
      setStreaming(true);
      setResultContent('');
      setResultTitle('');
      outputRef.current = '';
      const controller = new AbortController();
      abortRef.current = controller;
      scrollResultIntoView();

      let wasTruncated = false;
      try {
        await callOpenAIMessages(config, messages, {
          params,
          onChunk: (chunk) => {
            outputRef.current += chunk;
            setResultContent(outputRef.current);
          },
          signal: controller.signal,
          onWarning: () => { wasTruncated = true; setTruncated(true); },
        });
        const finalText = outputRef.current;
        const autoTitle = extractTitle(kind, finalText) || `${SUMMARY_KIND_LABELS[kind]} · ${new Date().toLocaleDateString(getLocale())}`;
        setResultTitle(autoTitle);
        await autoSave(finalText, autoTitle, vol, wasTruncated);
      } catch (err) {
        if (isLLMCancelled(err)) {
          toast({ title: tr("已停止生成") });
        } else {
          toast({ title: tr("生成失败"), description: err instanceof Error ? err.message : tr("未知错误"), variant: 'destructive' });
        }
      } finally {
        setStreaming(false);
        abortRef.current = null;
      }
    };

    const handleStop = () => abortRef.current?.abort();

    // 手动保存 → 永久。卷号沿用盖章值（无盖章才现算）
    const handleSave = async () => {
      if (!resultContent) return;
      if (resultCategory !== 'other' && resultVolume && (!/^\d+$/.test(resultVolume) || !Number.isSafeInteger(Number(resultVolume)) || Number(resultVolume) < 1)) {
        toast({ title: tr("卷号必须是正整数"), variant: 'destructive' });
        return;
      }
      const id = currentSummaryId ?? generateSummaryId();
      const item = buildItem(resultContent, resultTitle || SUMMARY_KIND_LABELS[kind], false, id, resultMetadata.volumeNumber, resultCategory);
      try {
        await saveSummary(item);
        setCurrentSummaryId(id);
        setSavedPermanent(true);
        setMetadataEdited(false);
        setVolumeOverride(null);
        reloadVolumes();
        onSaved(item, truncated);
        toast({ title: tr("已永久保存"), description: resultTitle || SUMMARY_KIND_LABELS[kind] });
      } catch (error) {
        toast({
          title: tr("保存记录未成功"),
          description: error instanceof Error ? error.message : tr("请检查文件库目录是否可写后重试"),
          variant: 'destructive',
        });
      }
    };

    const handleContentEdit = (c: string) => {
      setResultContent(c);
      if (savedPermanent) setSavedPermanent(false);
    };

    // 「不要了」：生成结果一落地就自动暂存了，光清空结果区那条记录还在库里躺着占位，
    // 得连库里一起删。已永久保存的也走这条路（弹窗文案更重一些）。
    const [discardAsk, setDiscardAsk] = useState(false);
    const handleDiscard = async (options: RemoveOptions) => {
      const id = currentSummaryId;
      if (id) await deleteSummary(id, options);
      setResultTitle('');
      setResultContent('');
      setCurrentSummaryId(null);
      setSavedPermanent(false);
      setResultVolume('');
      setResultCategory(undefined);
      setMetadataEdited(false);
      setVolumeOverride(null);
      setPreview(false);
      setManualDraft(false);
      await reloadVolumes(); // 删掉的可能是某一卷，卷号建议要跟着退回去
      onDiscarded?.(id);
      toast({ title: tr("已丢弃"), description: tr("这条记录已从库里删除") });
    };

    // 右栏「重新生成」：按记录 genParams 回填挂载，转为生成新条目
    useImperativeHandle(ref, () => ({
      startManual() {
        setResultTitle('');
        setResultContent('');
        setCurrentSummaryId(null);
        setSavedPermanent(false);
        setResultVolume(kind === 'volume' ? String(effectiveVolume) : '');
        setResultCategory(undefined);
        setMetadataEdited(false);
        setPreview(false);
        setManualDraft(true);
        scrollResultIntoView();
      },
      regenerate() {
        if (rangeDetached) { toast({ title: tr("请先关联目标故事的楼层范围") }); return; }
        const gp = record?.genParams;
        if (gp) {
          setAttach({
            presetId: gp.presetId ?? null,
            worldbookId: gp.worldbookId ?? null,
            worldbookMode: gp.worldbookMode ?? 'constant',
            worldbookUids: gp.worldbookUids ?? [],
          });
          if (gp.templateSnapshot) setTemplateContent(gp.templateSnapshot);
          if (kind === 'diary') setDiaryOwner(gp.diaryOwner ?? '');
        }
        setCurrentSummaryId(null); // 生成为新条目
        if (kind === 'volume' && record?.volumeNumber != null) {
          setVolumeOverride(record.volumeNumber); // 重做该卷：沿用原卷号（可再改）
        }
        setSavedPermanent(false);
        setManualDraft(false);
        toast({ title: tr("已回填设置"), description: tr("楼层/挂载/模板已按原条目填好，点「生成」即可重做") });
      },
      hasUnsavedDraft() {
        return hasDraft;
      },
    }), [record, kind, effectiveVolume, scrollResultIntoView, toast, rangeDetached, hasDraft]);

    const charName = session.character?.name;
    const branchName = branchId ? story.branches?.find((b) => b.id === branchId)?.name : null;

    return (
      <div className="flex h-full min-h-0 flex-col gap-3">
        {showApiStatus && <ApiStatusLine />}
        {record && currentSummaryId === record.id && <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="text-muted-foreground">{record.provenance ? tr("原始来源：{{v0}} · {{v1}} · #{{v2}}–{{v3}}", { v0: record.provenance.bookTitle, v1: record.provenance.branchTitle ?? tr("主线"), v2: record.provenance.floorStart, v3: record.provenance.floorEnd }) : ''}</span>
          <Button variant="outline" size="sm" disabled={hasDraft}
            title={tr("有未保存修改时，请先保存再移动")} onClick={() => setMoveOpen(true)}>{tr("移动到其他故事")}</Button>
        </div>}
        {volumeLoadError && (
          <div role="alert" className="flex items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            <span>{tr("读取已有分卷未成功（已暂停自动重置卷号）：{{v0}}", { v0: volumeLoadError })}</span>
            <Button type="button" variant="outline" size="sm" onClick={() => void reloadVolumes()}>{tr("重试")}</Button>
          </div>
        )}
        <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] gap-4 overflow-y-auto lg:overflow-hidden">
          {/* 布局铁律：flex-wrap + 行内 flex-basis，禁视口断点（同原总结页） */}
          {/* 左：生成配置 */}
          <div className="min-h-0 min-w-0 space-y-4 overflow-y-auto pr-1 scrollbar-thin">
            {configurationHeader}
            {(story.branches?.length ?? 0) > 0 && (
              <Card>
                <CardContent className="p-3 flex items-center gap-2">
                  <Label className="text-xs text-muted-foreground shrink-0">{tr("来源脉络")}</Label>
                  <Select value={branchId ?? MAIN} onValueChange={switchBranch}>
                    <SelectTrigger className="h-8 text-sm">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={MAIN}>{tr("主线（{{v0}} 楼）", { v0: story.session.messages.length })}</SelectItem>
                      {(story.branches ?? []).map((b) => (
                        <SelectItem key={b.id} value={b.id}>
                          {tr("{{v0}}（{{v1}} 楼）", { v0: b.name, v1: b.session.messages.length })}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </CardContent>
              </Card>
            )}

            <FloorRangePicker
              total={session.messages.length}
              start={floorStart}
              end={floorEnd}
              onChange={(s, e) => { setFloorStart(s); setFloorEnd(e); }}
              suggestedStart={kind === 'volume' ? suggestedStart : undefined}
              anchors={anchors}
            />
            {rangeDetached && <div className="rounded-md border p-3 text-xs space-y-2">
              <p>{tr("此记录来自其他故事。原楼层仅用于说明来源；请选择当前故事的楼层，再确认关联。")}</p>
              <Button size="sm" variant="outline" disabled={!session.messages.length} onClick={() => { setRangeAttached(true); setSavedPermanent(false); }}>{tr("关联所选楼层")}</Button>
            </div>}

            <AttachPanel value={attach} onChange={setAttach} tokenEstimate={tokenEstimate} />

            {kind === 'volume' && (
              <PriorVolumesPanel
                volumes={priorVolumes}
                selectedIds={priorSelectedIds}
                onChange={setPriorSelectedIds}
              />
            )}

            <Card>
              <CardContent className="p-4 space-y-3">
                {kind === 'diary' && (
                  <div className="space-y-1">
                    <Label htmlFor="diary-owner" className="text-xs text-muted-foreground">{tr("生成谁的日记（自动附加到提示词，留空则按模板默认视角）")}</Label>
                    <Input
                      id="diary-owner"
                      value={diaryOwner}
                      onChange={(e) => setDiaryOwner(e.target.value)}
                      placeholder={charName || tr("角色名")}
                    />
                  </div>
                )}
                <TemplatePicker
                  kind={kind}
                  templates={templates}
                  selectedId={templateId}
                  onSelect={handleSelectTemplate}
                  content={templateContent}
                  onContentChange={setTemplateContent}
                  onTemplatesChanged={() => reloadTemplates(templateId)}
                />
                <div className="flex items-center gap-2">
                  {kind === 'volume' && (
                    <div
                      className="flex items-center gap-1 shrink-0"
                      title={tr("本次生成的卷号：默认 = 已有最大卷号 + 1，可直接改")}
                    >
                      <Label htmlFor="volume-num" className="text-xs text-muted-foreground">{getLocale() === 'en' ? tr("卷号") : tr("第")}</Label>
                      <Input size="lg"
                        id="volume-num"
                        type="number"
                        min={1}
                        value={effectiveVolume}
                        onChange={(e) => {
                          const n = parseInt(e.target.value, 10);
                          setVolumeOverride(Number.isFinite(n) && n >= 1 ? n : null);
                        }}
                        className="w-16 text-center"
                      />
                      {getLocale() !== 'en' && <Label htmlFor="volume-num" className="text-xs text-muted-foreground">{tr("卷")}</Label>}
                    </div>
                  )}
                  {!streaming ? (
                    <Button className="flex-1 gap-2" onClick={handleGenerate} disabled={floorCount === 0 || rangeDetached}>
                      <Sparkles className="w-4 h-4" />
                      {kind === 'volume' ? tr("生成第 {{v0}} 卷（{{v1}} 楼）", { v0: effectiveVolume, v1: floorCount }) : tr("生成（{{v0}} 楼）", { v0: floorCount })}
                    </Button>
                  ) : (
                    <Button variant="destructive" className="flex-1 gap-2" onClick={handleStop}>
                      <Square className="w-4 h-4" />{tr("停止生成")}<Loader2 className="w-4 h-4 animate-spin" />
                    </Button>
                  )}
                </div>
                {branchName && (
                  <p className="text-xs text-muted-foreground">{tr("读取分支「{{v0}}」的楼层，保存的记录也标注该分支。", { v0: branchName })}</p>
                )}
              </CardContent>
            </Card>

            {!rangeDetached && <BatchProcessor
              session={session}
              floorStart={floorStart}
              floorEnd={floorEnd}
              systemPrompt={batchSystemPrompt}
              buildFullMessages={buildSegmentMessages}
              onMergeToEditor={handleBatchMerge}
            />}
          </div>

          {/* 右：结果（编辑 / MD 排版预览） */}
          <div className="min-h-0 min-w-0 space-y-3 overflow-y-auto pr-1 scrollbar-thin">
            {sidePanel}
            <div ref={resultRef} className="space-y-3">
            <CompletionWarning truncated={truncated} />
            {!streaming && resultContent && (
              <div className="flex justify-end">
                <Button variant="outline" size="sm" className="gap-1" onClick={() => setPreview((v) => !v)}>
                  {preview ? <Pencil className="w-3.5 h-3.5" /> : <BookOpen className="w-3.5 h-3.5" />}
                  {preview ? tr("回到编辑") : tr("排版预览")}
                </Button>
              </div>
            )}
            {preview && !streaming && resultContent ? (
              <Card>
                <CardContent className="p-4 sm:p-6">
                  <h2 className="font-display text-xl font-semibold mb-3">{resultTitle || SUMMARY_KIND_LABELS[kind]}</h2>
                  {kind === 'diary' ? (
                    <DiaryView content={resultContent} charName={charName} />
                  ) : (
                    <MarkdownLite
                      text={resultContent}
                      className="rounded-lg border paper-bg px-5 sm:px-8 py-6 font-serif text-[15px] max-w-[75ch] mx-auto"
                    />
                  )}
                </CardContent>
              </Card>
            ) : (showEmptyEditor || streaming || resultContent || manualDraft) ? (
              <SummaryResultEditor
                kind={kind}
                title={resultTitle}
                onTitleChange={title => { setResultTitle(title); setSavedPermanent(false); }}
                metadataFields={kind !== 'diy' && <RecordVolumeFields volume={resultVolume} category={resultCategory} disabled={streaming}
                  onVolumeChange={value => { setResultVolume(value); setMetadataEdited(true); setSavedPermanent(false); }}
                  onCategoryChange={value => { setResultCategory(value); setMetadataEdited(true); setSavedPermanent(false); }} />}
                content={resultContent}
                onContentChange={handleContentEdit}
                streaming={streaming}
                onSave={handleSave}
                savedPermanent={savedPermanent}
                onDiscard={onDiscarded ? () => setDiscardAsk(true) : undefined}
                charName={charName}
              />
            ) : null}
            </div>
          </div>
        </div>

        <DeleteConfirmDialog
          open={discardAsk}
          onOpenChange={setDiscardAsk}
          title={tr("丢弃这条{{v0}}？", { v0: SUMMARY_KIND_LABELS[kind] })}
          description={savedPermanent
            ? tr("这条已永久保存，丢弃会把它从库里删掉，不可撤销。")
            : tr("生成结果已自动暂存，丢弃会把它从库里删掉，不可撤销。")}
          fileTarget={currentSummaryId ? { store: 'summaries', id: currentSummaryId } : undefined}
          onConfirm={handleDiscard}
          confirmLabel={tr("丢弃")}
        />
        <MoveRecordDialog open={moveOpen} record={record ?? null} onOpenChange={setMoveOpen}
          onMoved={moved => { setCurrentSummaryId(null); setResultContent(''); setResultTitle(''); onDiscarded?.(moved.id); toast({ title: tr("记录已移动"), description: moved.bookTitle }); }} />
      </div>
    );
  }
);
