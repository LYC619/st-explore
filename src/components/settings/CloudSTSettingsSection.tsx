import { useCallback, useEffect, useState } from 'react';
import { Cloud, Eraser, ExternalLink, KeyRound, Pencil, Plus, PowerOff, Trash2 } from 'lucide-react';
import { tr } from '@/lib/i18n';
import { useI18n } from '@/lib/i18n/react';
import { isCapacitor } from '@/lib/runtime';
import { useToast } from '@/hooks/use-toast';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import type { STAIConfigRow } from '@/lib/st-ai-config';
import {
  canUseCloudCompanionWindow,
  canUseCloudDirectSync,
  clearAndroidCloudSiteCache,
  closeCloudCompanionWindow,
  getAndroidCloudCacheStats,
  getCloudCompanionStatus,
  loadCloudConnections,
  openCloudCompanionWindow,
  removeCloudConnection,
  resolveCloudClient,
  setActiveCloudConnection,
  ST_CLOUD_CHANGED_EVENT,
  type CloudTavernCacheStats,
  type STCloudCompanionStatus,
  type STCloudConnection,
} from '@/lib/st-cloud';
import { CloudSTConnectionDialog } from '@/components/tools/CloudSTConnectionDialog';
import { CloudSTImportButton } from '@/components/tools/CloudSTImportController';

interface CloudSTSettingsSectionProps {
  onChanged?: () => void;
}

function formatCacheBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function CloudSTSettingsSection({ onChanged }: CloudSTSettingsSectionProps) {
  useI18n();
  const { toast } = useToast();
  const canOpenCompanion = canUseCloudCompanionWindow();
  const canDirectSync = canUseCloudDirectSync();
  const androidMode = isCapacitor();

  const [connections, setConnections] = useState<STCloudConnection[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [companion, setCompanion] = useState<STCloudCompanionStatus | null>(null);
  const [cacheStatsMap, setCacheStatsMap] = useState<Record<string, CloudTavernCacheStats>>({});
  const [clearingCacheId, setClearingCacheId] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<STCloudConnection | null>(null);
  const [pendingDelete, setPendingDelete] = useState<STCloudConnection | null>(null);
  const [aiPreview, setAiPreview] = useState<{ name: string; rows: STAIConfigRow[]; baseUrl: string } | null>(null);

  const refresh = useCallback(async () => {
    if (!canOpenCompanion) return;
    try {
      const [loaded, status] = await Promise.all([
        loadCloudConnections(),
        getCloudCompanionStatus(),
      ]);
      setConnections(loaded.connections);
      setActiveId(loaded.activeId);
      setCompanion(status);

      if (androidMode && loaded.connections.length > 0) {
        let statsReadFailed = false;
        const entries = await Promise.all(
          loaded.connections.map(async (conn) => {
            try {
              const stats = await getAndroidCloudCacheStats(conn.baseUrl);
              return [conn.id, stats] as const;
            } catch {
              statsReadFailed = true;
              return null;
            }
          }),
        );
        const nextMap: Record<string, CloudTavernCacheStats> = {};
        for (const item of entries) {
          if (item) nextMap[item[0]] = item[1];
        }
        setCacheStatsMap(nextMap);
        if (statsReadFailed) {
          toast({
            title: tr("读取本机界面缓存状态失败"),
            variant: 'destructive',
          });
        }
      } else {
        setCacheStatsMap({});
      }
    } catch (error) {
      toast({
        title: tr("读取云酒馆连接失败"),
        description: error instanceof Error ? error.message : String(error),
        variant: 'destructive',
      });
    }
  }, [androidMode, canOpenCompanion, toast]);

  useEffect(() => {
    void refresh();
    const onUpdate = () => { void refresh(); };
    window.addEventListener(ST_CLOUD_CHANGED_EVENT, onUpdate);
    window.addEventListener('focus', onUpdate);
    return () => {
      window.removeEventListener(ST_CLOUD_CHANGED_EVENT, onUpdate);
      window.removeEventListener('focus', onUpdate);
    };
  }, [refresh]);

  const handleOpenWindow = async (conn: STCloudConnection) => {
    try {
      await setActiveCloudConnection(conn.id);
      const status = await openCloudCompanionWindow(conn);
      setCompanion(status);
      toast({
        title: androidMode
          ? tr("正在极速打开「{{name}}」", { name: conn.name })
          : tr("已打开「{{name}}」实机窗口", { name: conn.name }),
        description: androidMode
          ? tr("首次正在把界面文件存到本机，之后切 Wi-Fi 也能秒开。")
          : tr("窗口右下角带有「拾忆」悬浮小胶囊，聊完点一下即可把新楼层收进本地库。"),
      });
    } catch (error) {
      toast({
        title: tr("打开云酒馆窗口失败"),
        description: error instanceof Error ? error.message : String(error),
        variant: 'destructive',
      });
    }
  };

  const handleClearCache = async (conn: STCloudConnection) => {
    setClearingCacheId(conn.id);
    try {
      await clearAndroidCloudSiteCache(conn.baseUrl);
      await refresh();
      toast({
        title: tr("已清理「{{name}}」的本机界面缓存", { name: conn.name }),
        description: tr("下次打开时会重新拉取最新界面文件并存到本机。"),
      });
    } catch (error) {
      toast({
        title: tr("清理界面缓存失败"),
        description: error instanceof Error ? error.message : String(error),
        variant: 'destructive',
      });
    } finally {
      setClearingCacheId(null);
    }
  };

  const handleCloseWindow = async () => {
    try {
      await closeCloudCompanionWindow();
      setCompanion(await getCloudCompanionStatus());
    } catch (error) {
      toast({
        title: tr("关闭云酒馆窗口失败"),
        description: error instanceof Error ? error.message : String(error),
        variant: 'destructive',
      });
    }
  };

  const handleInspectAIConfig = async (conn: STCloudConnection) => {
    try {
      const { client } = await resolveCloudClient(conn.id);
      const overview = await client.fetchOverview();
      setAiPreview({ name: conn.name, rows: overview.aiConfigRows, baseUrl: conn.baseUrl });
    } catch (error) {
      toast({
        title: tr("读取云酒馆 AI 配置失败"),
        description: error instanceof Error ? error.message : String(error),
        variant: 'destructive',
      });
    }
  };

  const handleDelete = async (conn: STCloudConnection) => {
    try {
      if (companion?.open && companion.connectionId === conn.id) {
        await closeCloudCompanionWindow();
      }
      await removeCloudConnection(conn.id);
      setPendingDelete(null);
      await refresh();
      onChanged?.();
      toast({
        title: tr("已移除云酒馆连接「{{name}}」", { name: conn.name }),
        description: tr("已导入到本地文件库的角色、故事和资产全部保留不受影响。"),
      });
    } catch (error) {
      toast({
        title: tr("移除连接失败"),
        description: error instanceof Error ? error.message : String(error),
        variant: 'destructive',
      });
    }
  };

  return (
    <section className="rounded-md border border-border p-4 space-y-3">
      <div className="flex items-start justify-between gap-4">
        <div className="flex items-start gap-3 min-w-0">
          <Cloud className="w-4 h-4 mt-0.5 text-primary shrink-0" />
          <div className="min-w-0">
            <h3 className="text-sm font-semibold">{tr("云端 / 远程 SillyTavern")}</h3>
            <p className="text-xs text-muted-foreground mt-1">
              {canDirectSync
                ? tr("支持直连 Zeabur、自建服务器或局域网酒馆；可打开独立实机窗口，点一下过验证、改完人设或楼层马上推过去实测。")
                : androidMode
                  ? tr("手机端支持「极速伴侣窗口」：首次自动把云酒馆界面文件永久存到本机，弱网自动重试，之后切 Wi-Fi 也能次次秒开。")
                  : tr("网页版暂不支持直连远程酒馆，请使用桌面客户端或 Android 客户端，或在酒馆内导出 ZIP 备份包与单文件导入。")}
            </p>
          </div>
        </div>
        {canOpenCompanion && (
          <Button
            variant="outline"
            size="sm"
            className="shrink-0"
            onClick={() => {
              setEditing(null);
              setDialogOpen(true);
            }}
          >
            <Plus className="w-4 h-4 mr-1" />{tr("添加云酒馆")}
          </Button>
        )}
      </div>

      {canOpenCompanion && connections.length > 0 && (
        <div className="space-y-2">
          {connections.map((conn) => {
            const isActive = conn.id === activeId;
            const winOpenHere = !androidMode && Boolean(companion?.open && companion.connectionId === conn.id);
            const cacheStats = cacheStatsMap[conn.id];
            return (
              <div
                key={conn.id}
                className="rounded-md border border-[color:var(--hairline-inner)] bg-[var(--bg-elevated)] p-3 space-y-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <button
                    type="button"
                    aria-pressed={isActive}
                    onClick={() => void setActiveCloudConnection(conn.id)}
                    className="tap-target flex min-w-0 items-center gap-2 text-left"
                  >
                    <span className={isActive ? 'h-2 w-2 rounded-full bg-primary shrink-0' : 'h-2 w-2 rounded-full bg-muted-foreground/30 shrink-0'} />
                    <span className="text-sm font-medium truncate">{conn.name}</span>
                    {winOpenHere && (
                      <Badge variant="secondary" className="h-5 text-[11px]">
                        {companion?.ready ? tr("实机窗口已就绪") : tr("实机窗口已打开")}
                      </Badge>
                    )}
                  </button>
                  <div className="flex items-center gap-1">
                    <Button
                      variant="ghost"
                      size="icon"
                      className="text-muted-foreground"
                      aria-label={tr("编辑 {{name}}", { name: conn.name })}
                      onClick={() => {
                        setEditing(conn);
                        setDialogOpen(true);
                      }}
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="text-muted-foreground hover:text-destructive"
                      aria-label={tr("移除 {{name}}", { name: conn.name })}
                      onClick={() => setPendingDelete(conn)}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>

                <p className="text-xs text-muted-foreground break-all">{conn.baseUrl}</p>

                {androidMode && (
                  <p className="text-[11px] text-muted-foreground">
                    {cacheStats && cacheStats.fileCount > 0
                      ? tr("已缓存 {{count}} 个界面文件 · {{size}}", {
                          count: cacheStats.fileCount,
                          size: formatCacheBytes(cacheStats.totalBytes),
                        })
                      : tr("尚未缓存界面文件，首次打开时会自动存到本机")}
                  </p>
                )}

                <div className="flex flex-wrap items-center gap-2">
                  {canDirectSync && (
                    <CloudSTImportButton
                      connectionId={conn.id}
                      label={tr("拉取并选择")}
                      onChanged={() => {
                        void refresh();
                        onChanged?.();
                      }}
                    />
                  )}
                  {!winOpenHere && (
                    <Button variant="secondary" size="sm" onClick={() => void handleOpenWindow(conn)}>
                      <ExternalLink className="w-3.5 h-3.5 mr-1.5" />
                      {androidMode ? tr("极速打开云酒馆") : tr("打开实机窗口")}
                    </Button>
                  )}
                  {winOpenHere && (
                    <Button variant="outline" size="sm" onClick={() => void handleCloseWindow()}>
                      <PowerOff className="w-3.5 h-3.5 mr-1.5" />{tr("关闭窗口")}
                    </Button>
                  )}
                  {androidMode && (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={clearingCacheId === conn.id}
                      onClick={() => void handleClearCache(conn)}
                    >
                      <Eraser className="w-3.5 h-3.5 mr-1.5" />{tr("清理缓存")}
                    </Button>
                  )}
                  {canDirectSync && (
                    <Button variant="ghost" size="sm" onClick={() => void handleInspectAIConfig(conn)}>
                      <KeyRound className="w-3.5 h-3.5 mr-1.5" />{tr("查看云端 AI 配置")}
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      <CloudSTConnectionDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        editing={editing}
        onSaved={() => {
          void refresh();
          onChanged?.();
        }}
      />

      <AlertDialog open={pendingDelete !== null} onOpenChange={(open) => { if (!open) setPendingDelete(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{tr("移除云酒馆连接「{{name}}」？", { name: pendingDelete?.name })}</AlertDialogTitle>
            <AlertDialogDescription>
              {tr("只会清除本机保存的这条连接网址与登录凭据；此前已经收进拾忆的角色卡、聊天记录、世界书和预设全部完好保留。")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{tr("取消")}</AlertDialogCancel>
            <AlertDialogAction onClick={() => { if (pendingDelete) void handleDelete(pendingDelete); }}>
              {tr("移除")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Dialog open={aiPreview !== null} onOpenChange={(open) => { if (!open) setAiPreview(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <KeyRound className="h-4 w-4 text-primary" />
              {tr("云酒馆里的 AI 配置")}
            </DialogTitle>
            <DialogDescription>
              {tr("来自「{{name}}」的连接概况（只读快照，不读取、不保存任何云端密钥）。", { name: aiPreview?.name })}
            </DialogDescription>
          </DialogHeader>
          {aiPreview && (
            <div className="space-y-1.5">
              {aiPreview.rows.length === 0 ? (
                <p className="py-4 text-center text-sm text-muted-foreground">
                  {tr("云酒馆尚未保存可识别的接口与模型，请先在云酒馆顶栏「API 连接」中选好模型后再查看")}
                </p>
              ) : (
                aiPreview.rows.map((r) => (
                  <div key={r.label} className="flex items-start gap-3 rounded-md bg-muted/50 px-3 py-1.5 text-sm">
                    <span className="w-24 shrink-0 text-muted-foreground text-xs pt-0.5">{r.label}</span>
                    <span className="min-w-0 break-all">{r.value}</span>
                  </div>
                ))
              )}
              <p className="text-[11px] text-muted-foreground/70 break-all pt-1">
                {tr("来源：")}{aiPreview.baseUrl}
              </p>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </section>
  );
}
