import { useCallback, useEffect, useState } from 'react';
import { ChevronDown, Cloud, ExternalLink, Loader2, Plus, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react';
import { tr } from '@/lib/i18n';
import { useI18n } from '@/lib/i18n/react';
import { isCapacitor, isTauri } from '@/lib/runtime';
import { useToast } from '@/hooks/use-toast';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  getCloudCompanionStatus,
  getCloudCredentials,
  isSTCloudException,
  openCloudCompanionWindow,
  resolveCloudClient,
  saveCloudConnection,
  syncCloudCompanionPreferences,
  validateCloudBaseUrl,
  type STCloudConnection,
  type STCloudCustomHeader,
} from '@/lib/st-cloud';

interface CloudSTConnectionDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  editing?: STCloudConnection | null;
  onSaved?: (connection: STCloudConnection, openedWindow: boolean) => void;
}

export function CloudSTConnectionDialog({
  open,
  onOpenChange,
  editing = null,
  onSaved,
}: CloudSTConnectionDialogProps) {
  useI18n();
  const { toast } = useToast();
  const desktop = isTauri();
  const canOpenWindow = desktop || isCapacitor();

  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [keepAlive, setKeepAlive] = useState(true);
  const [showAuth, setShowAuth] = useState(false);
  const [basicUsername, setBasicUsername] = useState('');
  const [basicPassword, setBasicPassword] = useState('');
  const [accountHandle, setAccountHandle] = useState('');
  const [accountPassword, setAccountPassword] = useState('');
  const [customHeaders, setCustomHeaders] = useState<STCloudCustomHeader[]>([]);
  const [credsLoading, setCredsLoading] = useState(false);
  const [credsLoadError, setCredsLoadError] = useState<string | null>(null);
  const [credsTouched, setCredsTouched] = useState(false);
  const [busy, setBusy] = useState<'save' | 'test' | 'window' | null>(null);

  const loadExistingCredentials = useCallback(async (connectionId: string, isCancelled?: () => boolean) => {
    setCredsLoading(true);
    setCredsLoadError(null);
    try {
      const creds = await getCloudCredentials(connectionId);
      if (isCancelled?.()) return;
      setBasicUsername(creds.basicUsername ?? '');
      setBasicPassword(creds.basicPassword ?? '');
      setAccountPassword(creds.accountPassword ?? '');
      setCustomHeaders(creds.customHeaders ?? []);
      if (creds.basicUsername || creds.basicPassword || creds.accountPassword || creds.customHeaders?.length) {
        setShowAuth(true);
      }
    } catch (error) {
      if (isCancelled?.()) return;
      setCredsLoadError(error instanceof Error ? error.message : String(error));
    } finally {
      if (!isCancelled?.()) setCredsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setName(editing?.name ?? '');
    setBaseUrl(editing?.baseUrl ?? '');
    setKeepAlive(editing?.keepAlive ?? true);
    setAccountHandle(editing?.accountHandle ?? '');
    setBasicUsername('');
    setBasicPassword('');
    setAccountPassword('');
    setCustomHeaders([]);
    setCredsTouched(false);
    setCredsLoadError(null);
    setShowAuth(Boolean(editing?.accountHandle));

    if (editing) {
      void loadExistingCredentials(editing.id, () => cancelled);
    } else {
      setCredsLoading(false);
    }
    return () => { cancelled = true; };
  }, [open, editing, loadExistingCredentials]);

  const persistCurrentForm = async (): Promise<STCloudConnection> => {
    const checked = validateCloudBaseUrl(baseUrl);
    if (!checked.ok) {
      throw new Error(checked.reason);
    }
    if (credsLoading) {
      throw new Error(tr("正在读取已保存的登录密码，请稍等片刻再保存"));
    }
    const shouldIncludeCredentials = !editing || credsTouched || !credsLoadError;
    const saved = await saveCloudConnection({
      id: editing?.id,
      name: name.trim() || new URL(checked.baseUrl).host,
      baseUrl: checked.baseUrl,
      accountHandle: accountHandle.trim() || undefined,
      keepAlive,
      ...(shouldIncludeCredentials
        ? {
            credentials: {
              basicUsername: basicUsername.trim() || undefined,
              basicPassword: basicPassword || undefined,
              accountPassword: accountPassword || undefined,
              customHeaders: customHeaders.filter(h => h.name.trim() && h.value.trim()),
            },
          }
        : {}),
    });
    await syncCloudCompanionPreferences(saved.id, { keepAlive: saved.keepAlive });
    if (desktop && editing && editing.baseUrl !== saved.baseUrl) {
      const comp = await getCloudCompanionStatus();
      if (comp.open && comp.connectionId === saved.id && !comp.generating) {
        await openCloudCompanionWindow(saved).catch(() => {});
      }
    }
    return saved;
  };

  const handleSave = async (openWindowAfter = false) => {
    setBusy(openWindowAfter ? 'window' : 'save');
    try {
      const saved = await persistCurrentForm();
      if (openWindowAfter && canOpenWindow) {
        await openCloudCompanionWindow(saved);
        toast({
          title: desktop ? tr("已打开云酒馆实机窗口") : tr("正在极速打开云酒馆"),
          description: desktop
            ? tr("若页面出现安全验证框或登录页，在窗口里点一下即可；登录状态会自动保留。")
            : tr("首次正在把界面文件存到本机，之后切 Wi-Fi 也能秒开。"),
        });
      } else {
        toast({ title: tr("云酒馆连接已保存") });
      }
      onSaved?.(saved, openWindowAfter && canOpenWindow);
      onOpenChange(false);
    } catch (error) {
      toast({
        title: tr("保存云酒馆连接失败"),
        description: error instanceof Error ? error.message : String(error),
        variant: 'destructive',
      });
    } finally {
      setBusy(null);
    }
  };

  const handleTest = async () => {
    setBusy('test');
    try {
      const saved = await persistCurrentForm();
      const { client, companion } = await resolveCloudClient(saved.id);
      const { version } = await client.probe();
      onSaved?.(saved, false);
      const expectedOrigin = new URL(saved.baseUrl).origin;
      toast({
        title: tr("云酒馆连接畅通"),
        description: companion.open && companion.connectionId === saved.id && companion.ready && companion.origin === expectedOrigin
          ? tr("已通过实机窗口顺畅连通（版本 {{version}}）", { version })
          : tr("已直连成功（版本 {{version}}）", { version }),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      toast({
        title: isSTCloudException(error) && error.needsCompanionWindow
          ? tr("需要在云酒馆窗口点一下验证或登录")
          : tr("连接测试未通过"),
        description: message,
        variant: 'destructive',
      });
    } finally {
      setBusy(null);
    }
  };

  const addHeaderRow = () => {
    setCredsTouched(true);
    setCustomHeaders(prev => [...prev, { name: '', value: '' }]);
  };

  const updateHeaderRow = (idx: number, patch: Partial<STCloudCustomHeader>) => {
    setCredsTouched(true);
    setCustomHeaders(prev => prev.map((row, i) => (i === idx ? { ...row, ...patch } : row)));
  };

  const removeHeaderRow = (idx: number) => {
    setCredsTouched(true);
    setCustomHeaders(prev => prev.filter((_, i) => i !== idx));
  };

  const actionsDisabled = busy !== null || credsLoading;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg max-h-[calc(100vh-2rem)] flex flex-col">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Cloud className="h-4 w-4 text-primary" />
            {editing ? tr("编辑云端酒馆连接") : tr("连接云端 / 远程酒馆")}
          </DialogTitle>
          <DialogDescription>
            {tr("无需在云端安装任何后端插件，填上平时浏览器访问酒馆的网址即可连接；密码仅保存在本机系统配置中，不会进入文件库。")}
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 flex-1 overflow-y-auto space-y-4 py-1 pr-1">
          {credsLoadError && editing && (
            <div role="alert" className="flex items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              <span>{tr("读取已保存的登录密码失败；未修改密码栏时直接保存会保留旧密码，你也可以点右侧重试读取。")}</span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void loadExistingCredentials(editing.id)}
              >
                <RefreshCw className="mr-1 h-3 w-3" />{tr("重试")}
              </Button>
            </div>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="cloud-st-url">{tr("酒馆网址")}</Label>
            <Input
              id="cloud-st-url"
              placeholder="https://your-tavern.zeabur.app"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              autoFocus
            />
            <p className="text-[11px] text-muted-foreground">
              {tr("支持 Zeabur、ClawCloud、自建反代域名，或局域网地址如 http://192.168.1.20:8000")}
            </p>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="cloud-st-name">{tr("备注名称（选填）")}</Label>
            <Input
              id="cloud-st-name"
              placeholder={tr("例如：我的 Zeabur 云酒馆")}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>

          <div className="flex items-center justify-between gap-3 rounded-md border border-[color:var(--hairline-inner)] bg-[var(--bg-elevated)] px-3 py-2.5">
            <div className="min-w-0">
              <p className="text-xs font-medium">{tr("实机窗口开启时温和保活")}</p>
              <p className="text-[11px] text-muted-foreground mt-0.5">
                {tr("防止在拾忆改人设或世界书时，免费云容器闲置休眠导致切回酒馆发消息断流")}
              </p>
            </div>
            <Switch
              checked={keepAlive}
              onCheckedChange={setKeepAlive}
              aria-label={tr("实机窗口开启时温和保活")}
            />
          </div>

          <div className="rounded-md border border-[color:var(--hairline-inner)]">
            <button
              type="button"
              onClick={() => setShowAuth(v => !v)}
              aria-expanded={showAuth}
              className="tap-target flex w-full items-center justify-between px-3 py-2.5 text-left text-xs font-medium hover:bg-[var(--hover-overlay)] transition-colors"
            >
              <span className="flex items-center gap-1.5">
                <ShieldCheck className="h-3.5 w-3.5 text-primary" />
                {tr("网关密码 / 多账号登录 / 通行请求头（选填）")}
              </span>
              <ChevronDown className={`h-3.5 w-3.5 transition-transform ${showAuth ? 'rotate-180' : ''}`} />
            </button>

            {showAuth && (
              <div className="space-y-3 border-t border-[color:var(--hairline-inner)] px-3 py-3">
                <p className="text-[11px] text-muted-foreground">
                  {tr("桌面端如果只用「实机窗口」登录，这里可以留空直接在窗口里输密码；填上后，不开窗口也能在后台静默检查故事更新。")}
                </p>

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor="cloud-basic-user" className="text-xs">{tr("Basic Auth 用户名")}</Label>
                    <Input
                      id="cloud-basic-user"
                      value={basicUsername}
                      onChange={(e) => { setCredsTouched(true); setBasicUsername(e.target.value); }}
                      placeholder={tr("网关弹窗账号")}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="cloud-basic-pass" className="text-xs">{tr("Basic Auth 密码")}</Label>
                    <Input
                      id="cloud-basic-pass"
                      type="password"
                      value={basicPassword}
                      onChange={(e) => { setCredsTouched(true); setBasicPassword(e.target.value); }}
                      placeholder={tr("网关弹窗密码")}
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor="cloud-st-handle" className="text-xs">{tr("酒馆多用户账号")}</Label>
                    <Input
                      id="cloud-st-handle"
                      value={accountHandle}
                      onChange={(e) => setAccountHandle(e.target.value)}
                      placeholder="default-user"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="cloud-st-pass" className="text-xs">{tr("酒馆多用户密码")}</Label>
                    <Input
                      id="cloud-st-pass"
                      type="password"
                      value={accountPassword}
                      onChange={(e) => { setCredsTouched(true); setAccountPassword(e.target.value); }}
                      placeholder={tr("未开多账号可留空")}
                    />
                  </div>
                </div>

                <div className="space-y-2 pt-1">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium">{tr("自定义请求头")}</span>
                    <Button type="button" variant="ghost" size="sm" className="px-2 text-xs" onClick={addHeaderRow}>
                      <Plus className="mr-1 h-3 w-3" />{tr("添加请求头")}
                    </Button>
                  </div>
                  {customHeaders.map((row, idx) => (
                    <div key={idx} className="flex items-center gap-1.5">
                      <Input
                        placeholder="CF-Access-Client-Id"
                        value={row.name}
                        onChange={(e) => updateHeaderRow(idx, { name: e.target.value })}
                        className="text-xs"
                      />
                      <Input
                        type="password"
                        placeholder="Value"
                        value={row.value}
                        onChange={(e) => updateHeaderRow(idx, { value: e.target.value })}
                        className="text-xs"
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="shrink-0 text-muted-foreground hover:text-destructive"
                        aria-label={tr("删除该请求头")}
                        onClick={() => removeHeaderRow(idx)}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>

        <DialogFooter className="flex-wrap gap-2 sm:justify-between">
          {desktop ? (
            <Button type="button" variant="outline" size="sm" onClick={handleTest} disabled={actionsDisabled}>
              {(busy === 'test' || credsLoading) && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
              {tr("测试连通")}
            </Button>
          ) : (
            <span />
          )}
          <div className="flex flex-wrap items-center gap-2">
            {canOpenWindow && (
              <Button type="button" variant="secondary" size="sm" onClick={() => void handleSave(true)} disabled={actionsDisabled}>
                {busy === 'window' ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <ExternalLink className="mr-1.5 h-3.5 w-3.5" />}
                {desktop ? tr("保存并打开实机窗口") : tr("保存并极速打开")}
              </Button>
            )}
            <Button type="button" size="sm" onClick={() => void handleSave(false)} disabled={actionsDisabled}>
              {busy === 'save' && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
              {tr("保存连接")}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
