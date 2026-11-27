import { useEffect, useRef, useState } from 'react';
import { Cloud, ExternalLink, Loader2 } from 'lucide-react';
import { formatList, tr } from '@/lib/i18n';
import { useI18n } from '@/lib/i18n/react';
import { isTauri } from '@/lib/runtime';
import { useToast } from '@/hooks/use-toast';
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
import { STImportProgressDialog } from '@/components/tools/st-import/STImportProgressDialog';
import { STImportResultDialog } from '@/components/tools/st-import/STImportResultDialog';
import { STImportSelectionDialog } from '@/components/tools/st-import/STImportSelectionDialog';
import {
  createAllImportPicks,
  createEmptyImportPicks,
  type STImportPicks,
} from '@/lib/vault/st-import-presentation';
import { isSTImportAborted, type STImportProgress } from '@/lib/vault/st-import-progress';
import type { STImportSummary, STScanResult } from '@/lib/vault/st-import';
import { getActiveVault } from '@/lib/vault/active';
import { VAULT_CHANGED_EVENT } from '@/lib/vault/vault-registry-store';
import {
  buildInitialScanFromOverview,
  isSTCloudException,
  loadCloudConnections,
  openCloudCompanionWindow,
  pullAndImportFromCloud,
  resolveCloudClient,
  type STCloudConnection,
  type STCloudOverview,
} from '@/lib/st-cloud';
import { CloudSTConnectionDialog } from './CloudSTConnectionDialog';

interface CloudScanSession {
  vault: ReturnType<typeof getActiveVault>;
  connection: STCloudConnection;
  overview: STCloudOverview;
  scan: STScanResult;
}

interface CloudSTImportButtonProps {
  /** 指定连接 id；省略时使用当前选中的云连接，若尚未配置则先弹出连接配置窗 */
  connectionId?: string | null;
  label?: string;
  size?: 'sm' | 'default';
  variant?: 'default' | 'outline' | 'secondary' | 'ghost';
  disabled?: boolean;
  onChanged?: () => void;
}

export function CloudSTImportButton({
  connectionId,
  label,
  size = 'sm',
  variant = 'outline',
  disabled = false,
  onChanged,
}: CloudSTImportButtonProps) {
  useI18n();
  const { toast } = useToast();
  const desktop = isTauri();

  const [configOpen, setConfigOpen] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [importing, setImporting] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const [progress, setProgress] = useState<STImportProgress | null>(null);
  const [session, setSession] = useState<CloudScanSession | null>(null);
  const [picks, setPicks] = useState<STImportPicks>(createEmptyImportPicks());
  const [result, setResult] = useState<STImportSummary | null>(null);
  const [windowPrompt, setWindowPrompt] = useState<{ connection: STCloudConnection; reason: string } | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    const resetAll = () => {
      abortRef.current?.abort();
      abortRef.current = null;
      setSession(null);
      setResult(null);
      setScanning(false);
      setImporting(false);
      setProgress(null);
      setCanceling(false);
    };
    window.addEventListener(VAULT_CHANGED_EVENT, resetAll);
    return () => {
      mountedRef.current = false;
      window.removeEventListener(VAULT_CHANGED_EVENT, resetAll);
      abortRef.current?.abort();
    };
  }, []);

  const beginRun = () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    const vault = getActiveVault();
    abortRef.current = controller;
    setCanceling(false);
    setProgress(null);
    const isCurrent = () => mountedRef.current && abortRef.current === controller && getActiveVault() === vault;
    return {
      controller,
      signal: controller.signal,
      vault,
      isCurrent,
      onProgress: (next: STImportProgress) => { if (isCurrent()) setProgress(next); },
    };
  };

  const endRun = (controller: AbortController) => {
    if (abortRef.current === controller) {
      abortRef.current = null;
      if (mountedRef.current) {
        setProgress(null);
        setCanceling(false);
      }
    }
  };

  const requestCancel = () => {
    setCanceling(true);
    abortRef.current?.abort();
  };

  const startScanForConnection = async (targetId: string) => {
    setScanning(true);
    const controls = beginRun();
    let targetConnection: STCloudConnection | null = null;
    try {
      const resolved = await resolveCloudClient(targetId);
      targetConnection = resolved.connection;
      controls.onProgress({ phase: 'scan', done: 0, label: resolved.connection.name });
      const overview = await resolved.client.fetchOverview(controls.signal);
      if (!controls.isCurrent()) return;
      const scan = buildInitialScanFromOverview(overview);
      const totalFound = scan.characters.length + scan.worldbooks.length + scan.presets.length + (scan.regex ? 1 : 0);
      if (totalFound === 0) {
        toast({
          title: tr("云酒馆中暂无可导入内容"),
          description: tr("连接成功，但该账号下目前还没有角色卡、世界书、预设或全局正则。"),
        });
        return;
      }
      setPicks(createAllImportPicks(scan));
      setSession({
        vault: controls.vault,
        connection: resolved.connection,
        overview,
        scan,
      });
    } catch (error) {
      if (!controls.isCurrent() || isSTImportAborted(error)) return;
      if (desktop && targetConnection && isSTCloudException(error) && error.needsCompanionWindow) {
        setWindowPrompt({ connection: targetConnection, reason: error.message });
      } else {
        toast({
          title: tr("扫描云酒馆失败"),
          description: error instanceof Error ? error.message : String(error),
          variant: 'destructive',
        });
      }
    } finally {
      if (controls.isCurrent()) setScanning(false);
      endRun(controls.controller);
    }
  };

  const handleTriggerClick = async () => {
    if (connectionId) {
      await startScanForConnection(connectionId);
      return;
    }
    const { activeId } = await loadCloudConnections();
    if (!activeId) {
      setConfigOpen(true);
      return;
    }
    await startScanForConnection(activeId);
  };

  const handleConfirmImport = async () => {
    if (!session) return;
    if (session.vault !== getActiveVault()) {
      setSession(null);
      return;
    }
    const current = session;
    setImporting(true);
    const controls = beginRun();
    try {
      const { client } = await resolveCloudClient(current.connection.id);
      const summary = await pullAndImportFromCloud(client, current.overview, picks, {
        sourceLabel: current.connection.name,
        controls,
      });
      if (!controls.isCurrent()) return;
      const parts = [
        tr("角色 {{v0}}", { v0: summary.characters }),
        tr("故事 {{v0}}", { v0: summary.stories }),
        tr("世界书 {{v0}}", { v0: summary.worldbooks }),
        tr("预设 {{v0}}", { v0: summary.presets }),
      ];
      if (summary.regexes) parts.push(tr("正则规则集 {{v0}}", { v0: summary.regexes }));
      if (summary.relationships) parts.push(tr("恢复关联 {{v0}}", { v0: summary.relationships }));
      if (summary.skipped) parts.push(tr("跳过已导入 {{v0}}", { v0: summary.skipped }));
      if (summary.failed) parts.push(tr("处理失败 {{v0}}", { v0: summary.failed }));

      setSession(null);
      toast({
        title: summary.aborted
          ? tr("导入已停止，已写入的内容已保留")
          : tr("{{v0}}导入完成", { v0: current.connection.name }),
        description: formatList(parts),
      });
      setResult(summary);
    } catch (error) {
      if (controls.isCurrent() && !isSTImportAborted(error)) {
        if (desktop && isSTCloudException(error) && error.needsCompanionWindow) {
          setWindowPrompt({ connection: current.connection, reason: error.message });
        } else {
          toast({
            title: tr("从云酒馆导入失败"),
            description: error instanceof Error ? error.message : String(error),
            variant: 'destructive',
          });
        }
      }
    } finally {
      if (controls.isCurrent()) {
        setImporting(false);
      }
      endRun(controls.controller);
    }
  };

  return (
    <>
      <Button
        variant={variant}
        size={size}
        onClick={() => void handleTriggerClick()}
        disabled={disabled || scanning || importing}
      >
        {scanning ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <Cloud className="mr-1.5 h-4 w-4" />}
        {label ?? tr("连接云端酒馆")}
      </Button>

      <CloudSTConnectionDialog
        open={configOpen}
        onOpenChange={setConfigOpen}
        onSaved={(saved, openedWindow) => {
          onChanged?.();
          if (!openedWindow) {
            void startScanForConnection(saved.id);
          }
        }}
      />

      {session && (
        <STImportSelectionDialog
          root={`${session.connection.name} (${session.connection.baseUrl})`}
          scan={session.scan}
          picks={picks}
          importing={importing}
          progress={importing ? progress : null}
          canceling={canceling}
          onPicksChange={setPicks}
          onCancel={() => {
            if (importing) requestCancel();
            else setSession(null);
          }}
          onImport={() => void handleConfirmImport()}
        />
      )}

      {!session && !importing && (
        <STImportProgressDialog progress={progress} canceling={canceling} onCancel={requestCancel} />
      )}

      <STImportResultDialog
        result={result}
        onClose={() => {
          setResult(null);
          onChanged?.();
        }}
      />

      <AlertDialog open={windowPrompt !== null} onOpenChange={(open) => { if (!open) setWindowPrompt(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{tr("打开云酒馆窗口完成验证")}</AlertDialogTitle>
            <AlertDialogDescription>{windowPrompt?.reason}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{tr("稍后再说")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const target = windowPrompt?.connection;
                setWindowPrompt(null);
                if (!target) return;
                void openCloudCompanionWindow(target)
                  .then(() => {
                    toast({
                      title: tr("已打开云酒馆实机窗口"),
                      description: tr("在窗口内点过验证框或登录后，回到当前界面直接继续同步即可。"),
                    });
                  })
                  .catch((err) => {
                    toast({
                      title: tr("打开云酒馆窗口失败"),
                      description: err instanceof Error ? err.message : String(err),
                      variant: 'destructive',
                    });
                  });
              }}
            >
              <ExternalLink className="mr-1.5 h-3.5 w-3.5" />
              {tr("打开云酒馆窗口")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
