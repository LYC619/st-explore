import { getLocale, tr } from '@/lib/i18n';
import { useI18n } from '@/lib/i18n/react';
/**
 * 导入与导出（2.0 阶段4，定稿 5.3）：只管当前故事的聊天文件进出，独立资产不在这里。
 * 三区：① 检查 ST 更新（客户端期自动，网页版=手动重新导入走同一套合并规则）
 *      ② 导出副本（聊天 JSONL/TXT/MD + 本故事总结/日记 MD、故事树 JSON/MD）
 *      ③ 写回 ST（仅客户端，阶段7 启用）
 * 进入不自动扫描，只显示来源路径、绑定状态、上次导入/导出时间。
 */
import { useEffect, useRef, useState } from 'react';
import { FileDown, FileJson, FileUp, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Separator } from '@/components/ui/separator';
import { useToast } from '@/hooks/use-toast';
import { ExportButton } from '@/components/chat/ExportButton';
import type { ArchiveStory } from '@/types/archive';
import type { ExportSettings } from '@/types/chat';
import type { SummaryItem } from '@/types/summary';
import type { StoryTree } from '@/types/story-tree';
import { SUMMARY_KIND_LABELS } from '@/types/summary';
import { parseJsonl, parseJson, mergeReimport } from '@/lib/adapters/st';
import { isTauri, readAbsText } from '@/lib/vault/tauri-fs';
import {
  canUseCloudTavern,
  formatSTSourcePath,
  getCachedCloudConnections,
  isCloudSourcePath,
  isSTCloudException,
  openCloudCompanionWindow,
  parseCloudSourcePath,
  resolveCloudClient,
} from '@/lib/st-cloud';
import { WritebackSection } from '@/components/workspace/WritebackSection';
import { updateBranchLine, getBranchLine, type BranchLine } from '@/lib/archive-db';
import { getAllSummaries } from '@/lib/summary-db';
import { getAllStoryTrees } from '@/lib/story-tree-db';
import { summaryToObsidian, storyTreeToObsidian, downloadMarkdown } from '@/lib/obsidian-export';
import { routeTextFileExportResult } from '@/lib/text-file-export';
import { storyTreeToJSON } from '@/lib/story-tree-io';
import { LOADING_LABEL } from '@/lib/ui-copy';
import { StoryPackageTools } from './StoryPackageTools';

interface IOPanelProps {
  story: ArchiveStory;
  /** 当前脉络（null=主线）；重新导入与聊天导出都作用于它 */
  branchId: string | null;
  line: BranchLine;
  settings: ExportSettings;
  readOnly?: boolean;
  /** 与工作区共用的故事修改入口（dirty+防抖落库） */
  onStoryUpdate: (fn: (cur: ArchiveStory) => ArchiveStory) => void;
}

function downloadJSON(name: string, content: string): void {
  const safe = name.replace(/[/\\:*?"<>|]/g, '_');
  const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = safe.endsWith('.json') ? safe : `${safe}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

const fmtTime = (t?: number) => (t ? new Date(t).toLocaleString(getLocale()) : tr("从未"));

export function IOPanel({ story, branchId, line, settings, readOnly = false, onStoryUpdate }: IOPanelProps) {
  useI18n();
  const { toast } = useToast();
  const fileRef = useRef<HTMLInputElement>(null);
  const [records, setRecords] = useState<SummaryItem[]>([]);
  const [trees, setTrees] = useState<StoryTree[]>([]);
  const [artifactsLoading, setArtifactsLoading] = useState(true);
  const [artifactsError, setArtifactsError] = useState<string | null>(null);
  const [artifactsReloadKey, setArtifactsReloadKey] = useState(0);

  const branchName = branchId === null ? tr("主线") : story.branches?.find((b) => b.id === branchId)?.name ?? tr("分支");

  useEffect(() => {
    let cancelled = false;
    setArtifactsLoading(true);
    setArtifactsError(null);
    (async () => {
      try {
        const [allSums, allTrees] = await Promise.all([getAllSummaries(), getAllStoryTrees()]);
        if (cancelled) return;
        setRecords(allSums.filter((s) => s.bookId === story.id && s.content));
        setTrees(allTrees.filter((t) => t.bookId === story.id));
      } catch (error: unknown) {
        if (cancelled) return;
        setRecords([]);
        setTrees([]);
        setArtifactsError(error instanceof Error ? error.message : tr("无法读取总结与故事树"));
      } finally {
        if (!cancelled) setArtifactsLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [story.id, artifactsReloadKey]);

  const markExported = () => {
    if (readOnly) return;
    onStoryUpdate((cur) => ({ ...cur, lastExportedAt: Date.now() }));
  };

  /** 解析文本并按 5.3① 合并规则并入当前脉络（选文件与按原路径重导共用） */
  const mergeText = (content: string, nameHint: string) => {
    const isJsonl = nameHint.endsWith('.jsonl') || content.trim().split('\n').length > 1;
    const parsed = isJsonl ? parseJsonl(content) : parseJson(content);
    if (parsed.messages.length === 0) throw new Error('empty');

    const result = mergeReimport(line.session, parsed);
    if (result.changed) {
      onStoryUpdate((cur) => {
        const curLine = getBranchLine(cur, branchId);
        const merged = curLine ? mergeReimport(curLine.session, parsed) : result;
        const updated = updateBranchLine(cur, branchId, { session: merged.session });
        return { ...updated, lastImportedAt: Date.now() };
      });
    }
    toast({ title: tr("重新导入完成"), description: result.summary });
  };

  const handleReimport = async (files: FileList | null) => {
    const file = files?.[0];
    if (!file) return;
    try {
      mergeText(await file.text(), file.name);
    } catch {
      toast({ title: tr("导入失败"), description: tr("无法解析该文件（应为 ST 聊天 JSONL/JSON）"), variant: 'destructive' });
    } finally {
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const isBackupOrigin = Boolean(story.sourcePath?.startsWith('st-backup://'));
  const isCloudStory = isCloudSourcePath(story.sourcePath);
  const canAccessBoundSource = !isBackupOrigin && (isCloudStory ? canUseCloudTavern() : isTauri());
  const canReimportFromSource = canAccessBoundSource && !!story.sourcePath && branchId === null;

  const handleReimportFromSource = async () => {
    if (!story.sourcePath || readOnly) return;
    try {
      if (isCloudSourcePath(story.sourcePath)) {
        const loc = parseCloudSourcePath(story.sourcePath);
        if (!loc || !loc.avatar || !loc.chatFile) {
          throw new Error(tr("云酒馆聊天定位路径不完整，请改用「另选文件重新导入」"));
        }
        const { client } = await resolveCloudClient(loc.connectionId);
        mergeText(await client.fetchChatJsonl(loc.avatar, loc.chatFile), story.sourcePath);
      } else {
        mergeText(await readAbsText(story.sourcePath), story.sourcePath);
      }
    } catch (error) {
      if (isCloudStory && isTauri() && isSTCloudException(error) && error.needsCompanionWindow) {
        const loc = parseCloudSourcePath(story.sourcePath);
        if (loc) {
          try {
            const { connection } = await resolveCloudClient(loc.connectionId);
            await openCloudCompanionWindow(connection);
          } catch {
            // 忽略自动打开伴侣窗失败，继续展示下方错误原因
          }
        }
      }
      toast({
        title: isCloudStory ? tr("从云酒馆重新拉取失败") : tr("按原文件重新导入失败"),
        description: isCloudStory && error instanceof Error
          ? error.message
          : tr("来源文件可能已移动/删除或无法解析，可改用「另选文件重新导入」"),
        variant: 'destructive',
      });
    }
  };

  const handleExportRecordMd = async (item: SummaryItem) => {
    const result = await downloadMarkdown(item.title || SUMMARY_KIND_LABELS[item.kind], summaryToObsidian(item));
    routeTextFileExportResult(result, {
      onComplete: () => {
        markExported();
        toast({ title: tr("已导出 Markdown") });
      },
      onFailure: () => toast({ title: tr("导出失败"), description: tr("没有写入任何文件，请重新选择位置后再试。"), variant: 'destructive' }),
    });
  };

  const handleExportTreeMd = async (tree: StoryTree) => {
    const result = await downloadMarkdown(tree.title || tr("故事树"), storyTreeToObsidian(tree, { linkNodes: false }));
    routeTextFileExportResult(result, {
      onComplete: () => {
        markExported();
        toast({ title: tr("已导出 Markdown") });
      },
      onFailure: () => toast({ title: tr("导出失败"), description: tr("没有写入任何文件，请重新选择位置后再试。"), variant: 'destructive' }),
    });
  };

  const handleExportTreeJson = (tree: StoryTree) => {
    downloadJSON(tree.title || tr("故事树"), storyTreeToJSON(tree));
    markExported();
    toast({ title: tr("已导出 JSON"), description: tr("可用「整理与记录 → 新建▾导入」恢复为新树") });
  };

  const formattedOrigin = !story.sourcePath
    ? tr("手动导入（未绑定 ST 原路径，客户端版可绑定后写回）")
    : isBackupOrigin
      ? tr("来自 SillyTavern 备份压缩包（{{path}}）", { path: story.sourcePath.replace(/^st-backup:\/\/archive\//, '') })
      : formatSTSourcePath(story.sourcePath, getCachedCloudConnections());

  return (
    <div className="h-full min-h-0 overflow-y-auto container mx-auto px-6 py-10 max-w-2xl space-y-4">
      <h2 className="font-display text-xl font-semibold">{tr("导入与导出")}</h2>
      <div className="space-y-2 rounded-lg border p-4"><p className="text-sm">{tr("完整故事包包含全部分支、角色、关联资产和文件记忆，可用于跨库继续游玩。")}</p><StoryPackageTools storyId={story.id} /></div>

      {/* 当前故事：来源路径 / 绑定状态 / 上次导入导出时间（进入不自动扫描） */}
      <Card>
        <CardContent className="py-5 space-y-1.5">
          <div className="flex items-center gap-2">
            <p className="text-sm font-medium">{tr("当前故事")}</p>
            <Badge variant={story.sourcePath && !isBackupOrigin ? 'secondary' : 'outline'} className="h-5 text-[11px]">
              {story.sourcePath && !isBackupOrigin ? tr("已绑定 ST 路径") : tr("未绑定")}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">{tr("来源：")}{formattedOrigin}
          </p>
          <p className="text-xs text-muted-foreground">{tr("创建 ")}{new Date(story.createdAt).toLocaleDateString(getLocale())}{tr(" · 最近修改 ")}{new Date(story.updatedAt).toLocaleDateString(getLocale())}
          </p>
          <p className="text-xs text-muted-foreground">{tr("上次重新导入：")}{fmtTime(story.lastImportedAt)}{tr(" · 上次导出：")}{fmtTime(story.lastExportedAt)}
          </p>
        </CardContent>
      </Card>

      {/* ① 检查 ST 更新：网页版 = 手动重新导入同一文件，合并规则与客户端一致 */}
      <Card>
        <CardContent className="py-5 space-y-2">
          <p className="text-sm font-medium">{tr("检查 ST 更新（重新导入）")}</p>
          <p className="text-xs text-muted-foreground">{tr("在 ST 里接着玩了？把同一个聊天文件再导入一次：新楼直接追加；同一楼两边不同时， ST 新版当正文，STE 里的编辑版转成该楼候选并标「STE 编辑版」，不弹逐条对比。")}</p>
          <p className="text-xs text-muted-foreground">{tr("合并进当前脉络：")}<span className="text-foreground">{branchName}</span>{getLocale() === 'en' ? ' ' : ''}{tr("（{{v0}} 楼）。分支文件请先在左栏切到对应分支再导入。", { v0: line.session.messages.length })}</p>
          <input
            ref={fileRef}
            type="file"
            accept=".jsonl,.json"
            className="hidden"
            onChange={(e) => handleReimport(e.target.files)}
          />
          <div className="flex flex-wrap items-center gap-2">
            {canReimportFromSource && (
              <Button size="sm" disabled={readOnly} onClick={handleReimportFromSource}>
                <RefreshCw className="w-4 h-4 mr-1.5" />{tr("按原绑定文件重新导入")}</Button>
            )}
            <Button variant="outline" size="sm" disabled={readOnly} onClick={() => fileRef.current?.click()}>
              <FileDown className="w-4 h-4 mr-1.5" />
              {canReimportFromSource ? tr("另选文件重新导入") : tr("选择文件重新导入")}
            </Button>
          </div>
          {isTauri() && story.sourcePath && !isBackupOrigin && branchId !== null && (
            <p className="text-[11px] text-muted-foreground/70">{tr("当前在分支上：原绑定文件属于主线，请切回主线再一键重导，或另选该分支的文件。")}</p>
          )}
          {!isTauri() && (
            <p className="text-[11px] text-muted-foreground/70">{tr("客户端版打开故事时会自动比对 ST 目录并在角落提示，这里还可一键按原文件重导。")}</p>
          )}
        </CardContent>
      </Card>

      {/* ② 导出副本 */}
      <Card>
        <CardContent className="py-5 space-y-3">
          <div>
            <p className="text-sm font-medium">{tr("导出副本")}</p>
            <p className="text-xs text-muted-foreground mt-1">{tr("聊天（当前脉络：")}{branchName}{tr("）按阅读界面的楼层范围/正则/清理设置导出，支持 JSONL / TXT / Markdown。")}</p>
          </div>
          <ExportButton session={line.session} settings={settings} markers={line.markers} onExported={markExported} />

          {artifactsLoading ? (
            <p className="text-xs text-muted-foreground" data-io-artifacts-loading>{tr(LOADING_LABEL)}</p>
          ) : artifactsError ? (
            <div className="space-y-2 text-xs text-destructive" data-io-artifacts-load-error>
              <p>{tr("读取总结与故事树失败：")}{artifactsError}</p>
              <Button variant="outline" size="sm" className="text-xs" onClick={() => setArtifactsReloadKey((n) => n + 1)}>{tr("重试")}</Button>
            </div>
          ) : (records.length > 0 || trees.length > 0) && (
            <>
              <Separator />
              <p className="text-xs font-medium text-muted-foreground">{tr("本故事的整理成果")}</p>
              <div className="space-y-1.5">
                {records.map((r) => (
                  <div key={r.id} className="flex items-center gap-2 text-sm">
                    <Badge variant="outline" className="h-5 shrink-0 text-[11px] font-normal">{SUMMARY_KIND_LABELS[r.kind]}</Badge>
                    <span className="flex-1 truncate" title={r.title || SUMMARY_KIND_LABELS[r.kind]}>{r.title || SUMMARY_KIND_LABELS[r.kind]}</span>
                    <Button variant="ghost" size="sm" className="px-2 text-xs shrink-0" onClick={() => handleExportRecordMd(r)}>
                      <FileUp className="w-3.5 h-3.5 mr-1" />MD
                    </Button>
                  </div>
                ))}
                {trees.map((t) => (
                  <div key={t.id} className="flex items-center gap-2 text-sm">
                    <Badge variant="outline" className="h-5 shrink-0 text-[11px] font-normal">{tr("故事树")}</Badge>
                    <span className="flex-1 truncate" title={t.title || tr("未命名故事树")}>{t.title || tr("未命名故事树")}</span>
                    <Button variant="ghost" size="sm" className="px-2 text-xs shrink-0" onClick={() => handleExportTreeMd(t)}>
                      <FileUp className="w-3.5 h-3.5 mr-1" />MD
                    </Button>
                    <Button variant="ghost" size="sm" className="px-2 text-xs shrink-0" onClick={() => handleExportTreeJson(t)}>
                      <FileJson className="w-3.5 h-3.5 mr-1" />JSON
                    </Button>
                  </div>
                ))}
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {/* ③ 写回 ST：客户端 + 已绑定原路径 = 真实现（阶段7.5），否则保留说明占位 */}
      {!readOnly && canAccessBoundSource && story.characterId && story.sourcePath ? (
        <WritebackSection story={story} onStoryUpdate={onStoryUpdate} lockedByRoleplay={readOnly} />
      ) : (
        <Card>
          <CardContent className="py-5 space-y-1.5 opacity-70">
            <div className="flex items-center gap-2">
              <FileUp className="w-4 h-4 text-muted-foreground" />
              <p className="text-sm font-medium">{tr("写回 ST")}</p>
              <Badge variant="outline" className="h-5 text-[11px]">{tr("客户端版功能")}</Badge>
            </div>
            <p className="text-xs text-muted-foreground">{tr("仅客户端版、且故事绑定了 ST 原路径时开放：写回前自动备份原文件（保留最近若干版可恢复）， 确认摘要后执行并记录写回历史。")}</p>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
