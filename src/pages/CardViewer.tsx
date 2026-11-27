import { tr } from '@/lib/i18n';
import { useI18n } from '@/lib/i18n/react';
import type { RemoveOptions } from '@/lib/repo';
import { useState, useEffect, useCallback, useContext, useRef } from 'react';
import { UNSAFE_DataRouterContext, useBlocker, useNavigate, useSearchParams } from 'react-router-dom';
import { IdCard, Upload, Save, History, FileJson, Image } from 'lucide-react';
import { AppLayout } from '@/components/AppLayout';
import { HelpCard } from '@/components/HelpCard';
import { DeleteConfirmDialog } from '@/components/DeleteConfirmDialog';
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
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { ScrollArea } from '@/components/ui/scroll-area';
import { ToastAction } from '@/components/ui/toast';
import { useToast } from '@/hooks/use-toast';
import { bytesToBase64 } from '@/lib/utils';
import { CharacterCardEditor } from '@/components/CharacterCardViewer';
import {
  extractCharacterFromPng, parseCharacterCardJson, normalizeCharacterCard,
  type NormalizedCharacterCard, type STCharacterCard,
} from '@/lib/png-parser';
import {
  applyEditsToCard, exportCardJson, editsFromNormalized, type CardEdits,
} from '@/lib/card-export';
import { embedCharaInPngBlob } from '@/lib/png-writer';
import { getAllCards, getCard, saveCard, deleteCard } from '@/lib/card-db';
import { generateCardId, type CardItem } from '@/types/character-card';
import { characterBookToWorldBook } from '@/lib/character-book';
import { saveWorldBook } from '@/lib/worldbook-db';
import { generateWorldBookId } from '@/types/worldbook';
import { parseSTRegexImport } from '@/lib/st-regex-interop';
import { addRegexPreset } from '@/lib/session-storage';
import { GuidedTour } from '@/components/GuidedTour';
import { CARDVIEWER_TOUR_STEPS, isTourCompleted, setTourCompleted } from '@/lib/tour-steps';
import { takePendingToolFile, peekPendingToolFile } from '@/lib/tool-handoff';
import { executeDeleteAction } from '@/lib/destructive-action';
import { getVaultEpoch } from '@/lib/vault/active';
import { scopedKey } from '@/lib/vault/vault-scope';

function sanitizeFilename(name: string): string {
  const cleaned = (name || '').replace(/[/\\:*?"<>|-]/g, '_').replace(/\s+/g, ' ').trim().replace(/^\.+/, '').slice(0, 100);
  return cleaned || 'character';
}

function download(content: BlobPart, filename: string, mime: string) {
  const blob = content instanceof Blob ? content : new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/** ArrayBuffer → 纯 base64（无 data: 前缀） */
function abToBase64(buf: ArrayBuffer): string {
  return bytesToBase64(buf);
}
/** 纯 base64 → ArrayBuffer */
function base64ToAb(b64: string): ArrayBuffer {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

function CardRouteBlocker({ isDirty }: { isDirty: boolean }) {
  useI18n();
  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    if (currentLocation.pathname === nextLocation.pathname) return false;
    return isDirty;
  });
  if (blocker.state !== 'blocked') return null;
  return (
    <AlertDialog open onOpenChange={(open) => { if (!open) blocker.reset(); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{tr("放弃未保存的角色卡修改？")}</AlertDialogTitle>
          <AlertDialogDescription>{tr("当前角色卡有未保存或未导出的改动，离开后将丢失这些修改。")}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel autoFocus onClick={() => blocker.reset()}>{tr("继续编辑")}</AlertDialogCancel>
          <AlertDialogAction onClick={() => blocker.proceed()}>{tr("放弃修改并离开")}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function SafeCardRouteBlocker({ isDirty }: { isDirty: boolean }) {
  const router = useContext(UNSAFE_DataRouterContext);
  return router ? <CardRouteBlocker isDirty={isDirty} /> : null;
}

export default function CardViewer() {
  useI18n();
  const { toast } = useToast();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const assetId = searchParams.get('assetId');
  const [card, setCard] = useState<NormalizedCharacterCard | null>(null);
  const [edits, setEdits] = useState<CardEdits | null>(null);
  const [fileName, setFileName] = useState('character');
  const [currentItemId, setCurrentItemId] = useState<string | null>(null);
  const [savedBaseline, setSavedBaseline] = useState<string | null>(null);
  const [pendingSwitch, setPendingSwitch] = useState<(() => void) | null>(null);
  const [savedItems, setSavedItems] = useState<CardItem[]>([]);
  const [savedLoadError, setSavedLoadError] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<CardItem | null>(null);
  const [showTour, setShowTour] = useState(false);
  const [portraitUrl, setPortraitUrl] = useState<string | null>(null);
  const pngBytesRef = useRef<ArrayBuffer | null>(null);

  const isDirty = Boolean(
    card && edits && savedBaseline !== null && JSON.stringify({ title: fileName, edits }) !== savedBaseline,
  );
  const isDirtyRef = useRef(false);
  isDirtyRef.current = isDirty;

  useEffect(() => {
    if (!isDirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [isDirty]);

  const refreshSaved = useCallback(async () => {
    const epoch = getVaultEpoch();
    try {
      const items = await getAllCards();
      if (epoch !== getVaultEpoch()) return;
      setSavedItems(items);
      setSavedLoadError(false);
    } catch {
      if (epoch === getVaultEpoch()) setSavedLoadError(true);
    }
  }, []);

  // 首次访问自动引导
  useEffect(() => {
    if (!isTourCompleted('cardviewer')) {
      const t = setTimeout(() => setShowTour(true), 600);
      return () => clearTimeout(t);
    }
  }, []);

  const setCardState = useCallback((raw: STCharacterCard, name: string, png: ArrayBuffer | null) => {
    const normalized = normalizeCharacterCard(raw);
    const nextEdits = editsFromNormalized(normalized);
    setCard(normalized);
    setEdits(nextEdits);
    setFileName(name);
    setSavedBaseline(JSON.stringify({ title: name, edits: nextEdits }));
    pngBytesRef.current = png;
    if (png) {
      setPortraitUrl(`data:image/png;base64,${abToBase64(png)}`);
    } else {
      const av = normalized.avatar;
      setPortraitUrl(/^(https?:|data:image\/)/i.test(av) ? av : null);
    }
  }, []);

  const applyCardItem = useCallback((item: CardItem) => {
    try {
      setCardState(item.card, item.title, item.pngBase64 ? base64ToAb(item.pngBase64) : null);
      setCurrentItemId(item.id);
    } catch (error) {
      toast({
        title: tr("打开角色卡未成功"),
        description: error instanceof Error ? error.message : tr("这张已存卡片的图片或内容已损坏"),
        variant: 'destructive',
      });
    }
  }, [setCardState, toast]);

  const loadCardItem = useCallback((item: CardItem) => {
    if (isDirtyRef.current) {
      setPendingSwitch(() => () => applyCardItem(item));
      return;
    }
    applyCardItem(item);
  }, [applyCardItem]);

  // URL 深链优先；无深链且没有待处理文件时，才恢复上次打开的角色卡。
  useEffect(() => {
    void refreshSaved();
    let cancelled = false;
    const epoch = getVaultEpoch();
    let restoreId: string | null = null;

    if (assetId) {
      restoreId = assetId;
    } else {
      try {
        const raw = sessionStorage.getItem(scopedKey('card-active-session'));
        restoreId = raw ? (JSON.parse(raw).itemId as string) : null;
      } catch { /* ignore */ }
      if (peekPendingToolFile('card')) restoreId = null;
    }

    if (restoreId) {
      getCard(restoreId).then((item) => {
        if (cancelled || epoch !== getVaultEpoch()) return;
        if (item) {
          applyCardItem(item);
        } else if (assetId) {
          toast({
            title: tr("没找到这张已存角色卡"),
            description: tr("它可能已被删除，你可以重新拖入或选择一张角色卡文件"),
            variant: 'destructive',
          });
        }
      }).catch((err) => {
        if (!cancelled && epoch === getVaultEpoch()) {
          toast({
            title: assetId ? tr("读取角色卡失败") : tr("恢复上次打开的角色卡失败"),
            description: err instanceof Error ? err.message : tr("请检查文件库连接，或从「已存角色卡」重新选择"),
            variant: 'destructive',
          });
        }
      });
    }

    return () => { cancelled = true; };
  }, [assetId, applyCardItem, refreshSaved, toast]);

  useEffect(() => {
    try {
      const key = scopedKey('card-active-session');
      if (currentItemId) sessionStorage.setItem(key, JSON.stringify({ itemId: currentItemId }));
      else sessionStorage.removeItem(key);
    } catch { /* ignore */ }
  }, [currentItemId]);

  const applyLoadFile = useCallback(async (file: File) => {
    const lower = file.name.toLowerCase();
    const epoch = getVaultEpoch();
    try {
      let raw: STCharacterCard;
      let png: ArrayBuffer | null = null;
      let parseWarning: string | undefined;
      if (lower.endsWith('.png')) {
        png = await file.arrayBuffer();
        raw = await extractCharacterFromPng(file, {
          onWarning: (warning) => { parseWarning = warning; },
        });
      } else if (lower.endsWith('.json')) {
        raw = parseCharacterCardJson(await file.text());
      } else {
        toast({ title: tr("请选择 .png 或 .json 角色卡文件"), variant: 'destructive' });
        return;
      }
      if (epoch !== getVaultEpoch()) return;
      const name = file.name.replace(/\.(png|json)$/i, '');
      setCardState(raw, name, png);
      (async () => {
        if (epoch !== getVaultEpoch()) return;
        const id = generateCardId();
        const now = Date.now();
        await saveCard({ id, title: name, card: raw, pngBase64: png ? abToBase64(png) : undefined, createdAt: now, updatedAt: now, autoSaved: false });
        if (epoch !== getVaultEpoch()) return;
        setCurrentItemId(id);
        await refreshSaved();
      })().catch(() => { /* 自动历史失败不阻塞 */ });
      toast({
        title: parseWarning ? tr("角色卡已按兼容模式读入") : tr("角色卡导入成功"),
        description: parseWarning ?? (png ? tr("PNG 卡，可编辑并导出 PNG/JSON") : tr("JSON 卡，可编辑并导出 JSON")),
      });
    } catch (e) {
      toast({ title: tr("解析失败"), description: e instanceof Error ? e.message : tr("文件不是有效的角色卡"), variant: 'destructive' });
    }
  }, [refreshSaved, setCardState, toast]);

  const loadFile = useCallback((file: File) => {
    if (isDirtyRef.current) {
      setPendingSwitch(() => () => { void applyLoadFile(file); });
      return;
    }
    void applyLoadFile(file);
  }, [applyLoadFile]);

  const handoffConsumedRef = useRef(false);
  useEffect(() => {
    if (assetId) return;
    if (handoffConsumedRef.current) return;
    handoffConsumedRef.current = true;
    const file = takePendingToolFile('card');
    if (file) void applyLoadFile(file);
  }, [assetId, applyLoadFile]);

  const onEditChange = useCallback(<K extends keyof CardEdits>(key: K, value: CardEdits[K]) => {
    setEdits((prev) => (prev ? { ...prev, [key]: value } : prev));
  }, []);

  const handleStashWorldBook = useCallback(async () => {
    if (!card?.characterBook) return;
    const epoch = getVaultEpoch();
    const wb = characterBookToWorldBook(card.characterBook);
    if (!wb || Object.keys(wb.entries).length === 0) {
      toast({ title: tr("该卡没有可暂存的内嵌世界书"), variant: 'destructive' });
      return;
    }
    try {
      const now = Date.now();
      const title = tr("{{v0}}的世界书", { v0: edits?.name || fileName || tr("角色") });
      if (epoch !== getVaultEpoch()) return;
      await saveWorldBook({ id: generateWorldBookId(), title, worldbook: wb, createdAt: now, updatedAt: now, autoSaved: true });
      if (epoch !== getVaultEpoch()) return;
      toast({
        title: tr("已暂存到世界书"),
        description: tr("{{v0}} 条 · 可在「世界书」页加载编辑", { v0: Object.keys(wb.entries).length }),
        action: <ToastAction altText={tr("立即前往")} onClick={() => navigate('/worldbook')}>{tr("立即前往")}</ToastAction>,
      });
    } catch {
      toast({
        title: tr("暂存到世界书没成功"),
        description: tr("未能写入本地世界书库，请检查存储空间或前往「设置 → 数据与备份」确认文件库状态后再试。"),
        variant: 'destructive',
      });
    }
  }, [card, edits, fileName, toast, navigate]);

  const handleStashRegex = useCallback(() => {
    const scripts = card?.extensions?.regex_scripts;
    if (!Array.isArray(scripts) || scripts.length === 0) return;
    let rules: ReturnType<typeof parseSTRegexImport> = [];
    try {
      rules = parseSTRegexImport(scripts);
    } catch {
      rules = [];
    }
    if (rules.length === 0) {
      toast({ title: tr("该卡没有可暂存的内嵌正则"), variant: 'destructive' });
      return;
    }
    addRegexPreset(tr("{{v0}}的正则", { v0: edits?.name || fileName || tr("角色") }), rules);
    toast({
      title: tr("已存为正则预设"),
      description: tr("{{v0}} 条 · 到「聊天处理」页『正则 → 预设管理』里加载", { v0: rules.length }),
    });
  }, [card, edits, fileName, toast]);

  const buildEditedCard = useCallback((): STCharacterCard | null => {
    if (!card || !edits) return null;
    return applyEditsToCard(card.raw, edits);
  }, [card, edits]);

  const handleExportJson = useCallback(() => {
    const edited = buildEditedCard();
    if (!edited) return;
    download(exportCardJson(edited), `${sanitizeFilename(fileName)}.json`, 'application/json;charset=utf-8');
  }, [buildEditedCard, fileName]);

  const handleExportPng = useCallback(() => {
    const edited = buildEditedCard();
    if (!edited || !pngBytesRef.current) return;
    try {
      download(embedCharaInPngBlob(pngBytesRef.current, edited), `${sanitizeFilename(fileName)}.png`, 'image/png');
    } catch (error) {
      toast({
        title: tr("导出 PNG 角色卡未成功"),
        description: error instanceof Error ? error.message : tr("原图数据可能已损坏，可先导出 JSON 备份人设"),
        variant: 'destructive',
      });
    }
  }, [buildEditedCard, fileName, toast]);

  const handleSave = useCallback(async () => {
    const edited = buildEditedCard();
    if (!edited || !edits) return;
    const epoch = getVaultEpoch();
    const id = currentItemId || generateCardId();
    const now = Date.now();
    const png = pngBytesRef.current;
    const snapshotBaseline = JSON.stringify({ title: fileName, edits });
    try {
      if (epoch !== getVaultEpoch()) throw new Error(tr("文件库已切换，角色卡保存已停止"));
      await saveCard({
        id, title: fileName, card: edited,
        pngBase64: png ? abToBase64(png) : undefined,
        createdAt: currentItemId ? (savedItems.find((s) => s.id === id)?.createdAt ?? now) : now,
        updatedAt: now,
        autoSaved: false,
      });
      if (epoch !== getVaultEpoch()) return;
      setCurrentItemId(id);
      setSavedBaseline(snapshotBaseline);
      await refreshSaved();
      toast({ title: tr("已保存"), description: tr("可在「已存角色卡」中查看；永久留存、纳入完整备份") });
    } catch (error) {
      toast({
        title: tr("保存角色卡未成功"),
        description: error instanceof Error ? error.message : tr("请检查存储空间或文件库目录是否可写，也可先点导出留存文件"),
        variant: 'destructive',
      });
    }
  }, [buildEditedCard, currentItemId, edits, fileName, savedItems, refreshSaved, toast]);

  const handleDeleteItem = useCallback(async (options: RemoveOptions) => {
    if (!deleteTarget) return;
    const epoch = getVaultEpoch();
    const target = deleteTarget;
    const deleted = await executeDeleteAction(async () => {
      if (epoch !== getVaultEpoch()) throw new Error(tr("文件库已切换，删除已停止"));
      await deleteCard(target.id, options);
      if (epoch !== getVaultEpoch()) return;
      if (target.id === currentItemId) setCurrentItemId(null);
      await refreshSaved();
    }, {
      onSuccess: () => toast({ title: tr("已删除角色卡「{{v0}}」", { v0: target.title }) }),
      onFailure: () => toast({ title: tr("删除角色卡失败"), variant: 'destructive' }),
    });
    if (deleted) setDeleteTarget(null);
    return deleted;
  }, [currentItemId, deleteTarget, refreshSaved, toast]);

  const hasPng = pngBytesRef.current !== null;

  const actions = card && edits && (
    <>
      <Popover>
        <PopoverTrigger asChild>
          <Button variant="outline" size="sm"><History className="w-4 h-4 mr-1.5" />{tr(" 已存角色卡")}</Button>
        </PopoverTrigger>
        <PopoverContent className="w-80" align="end">
          <h4 className="text-sm font-medium mb-2">{tr("已存角色卡（{{v0}}）", { v0: savedItems.length })}</h4>
          {savedLoadError && (
            <div role="alert" className="mb-2 flex items-center justify-between rounded border border-destructive/40 bg-destructive/10 px-2 py-1 text-xs text-destructive">
              <span>{tr("读取历史卡片未成功")}</span>
              <button type="button" className="underline" onClick={() => void refreshSaved()}>{tr("重试")}</button>
            </div>
          )}
          <ScrollArea className="max-h-72">
            <div className="space-y-1">
              {savedItems.map((item) => (
                <div key={item.id} className="flex items-center gap-2 p-2 rounded-md hover:bg-accent/40 text-sm">
                  {item.pngBase64 ? <Image className="w-3.5 h-3.5 text-muted-foreground shrink-0" /> : <FileJson className="w-3.5 h-3.5 text-muted-foreground shrink-0" />}
                  <button className="flex-1 min-w-0 text-left truncate" title={item.title} onClick={() => loadCardItem(item)}>
                    {item.title}{item.autoSaved && <span className="text-[11px] text-muted-foreground ml-1">{tr("(历史)")}</span>}
                  </button>
                  <button className="text-muted-foreground hover:text-destructive text-xs shrink-0" onClick={() => setDeleteTarget(item)}>{tr("删除")}</button>
                </div>
              ))}
              {!savedLoadError && savedItems.length === 0 && <p className="text-xs text-muted-foreground text-center py-4">{tr("暂无")}</p>}
            </div>
          </ScrollArea>
        </PopoverContent>
      </Popover>
      <Button variant="outline" size="sm" onClick={handleSave}><Save className="w-4 h-4 mr-1.5" />{tr(" 保存")}</Button>
      <Button data-tour="card-export" variant="outline" size="sm" onClick={handleExportJson}><Upload className="w-4 h-4 mr-1.5" />{tr(" 导出 JSON")}</Button>
      <Button variant="outline" size="sm" onClick={handleExportPng} disabled={!hasPng} title={hasPng ? '' : tr("JSON 导入的卡无原图，无法导出 PNG")}>
        <Image className="w-4 h-4 mr-1.5" />{tr(" 导出 PNG")}</Button>
    </>
  );

  return (
    <AppLayout actions={actions}>
      <SafeCardRouteBlocker isDirty={isDirty} />
      <AlertDialog open={pendingSwitch !== null} onOpenChange={(open) => { if (!open) setPendingSwitch(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{tr("确认切换角色卡？")}</AlertDialogTitle>
            <AlertDialogDescription>{tr("当前角色卡有未保存的修改，切换后将丢失这些修改。")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel autoFocus>{tr("继续编辑")}</AlertDialogCancel>
            <AlertDialogAction onClick={() => {
              const action = pendingSwitch;
              setPendingSwitch(null);
              action?.();
            }}>{tr("放弃修改并切换")}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <div className="container mx-auto px-4 py-6">
        <div className="flex items-center gap-3 mb-6">
          <div className="w-10 h-10 rounded-lg gold-gradient flex items-center justify-center shadow-card">
            <IdCard className="w-5 h-5 text-primary-foreground" />
          </div>
          <div>
            <h1 className="text-xl font-display font-semibold flex items-center gap-2">{tr("角色卡编辑")}<HelpCard>{tr("导入 SillyTavern 角色卡（PNG 或 JSON，支持 V1/V2/V3），编辑核心字段（描述、性格、开场白等）后导出归档。PNG 卡可回写图片导出 PNG；JSON 卡导出 JSON。未编辑的字段（内嵌世界书、扩展、立绘资源等）在导出时原样保留。")}</HelpCard>
            </h1>
            <p className="text-sm text-muted-foreground">{tr("导入现有卡 → 编辑核心字段 → 导出（PNG 回写 / JSON）")}</p>
          </div>
        </div>
        <CharacterCardEditor
          card={card}
          edits={edits}
          onEditChange={onEditChange}
          onLoadFile={loadFile}
          portraitUrl={portraitUrl}
          onStashWorldBook={handleStashWorldBook}
          onStashRegex={handleStashRegex}
        />
      </div>
      <DeleteConfirmDialog
        open={!!deleteTarget}
        title={tr("删除角色卡「{{v0}}」？", { v0: deleteTarget?.title ?? '' })}
        description={tr("条目将从列表移除。只会删除角色卡工具中的已存副本，不会删除角色库档案。")}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
        fileTarget={deleteTarget ? { store: 'cards', id: deleteTarget.id } : undefined}
        onConfirm={handleDeleteItem}
      />
      {showTour && (
        <GuidedTour
          steps={CARDVIEWER_TOUR_STEPS}
          module="cardviewer"
          onComplete={() => { setTourCompleted('cardviewer'); setShowTour(false); }}
          onSkip={() => { setTourCompleted('cardviewer'); setShowTour(false); }}
        />
      )}
    </AppLayout>
  );
}
