import { getLocale } from '@/lib/i18n';
import { tr } from '@/lib/i18n';
import { useI18n, useLocalizedMemo } from '@/lib/i18n/react';
import type { RemoveOptions } from '@/lib/repo';
/**
 * 附属库：世界书 / 正则结构化资产，以及 SillyTavern 其他资产的只读归档浏览器。
 * - 左侧栏 = 资产类别：世界书 / 正则 / 其他资产（其他资产选中时在下面挂它的归档子分类）
 * - 内容区首行 = 筛选 chip：状态（已被引用/未被引用）+ 来源（来自ST/工具入库/派生副本/自动保留）
 * - 卡片区三列 .asset-card：图标+标题+徽标 / 统计行 / 绑定关系
 *
 * 一个页面只有一套竖导航（0830 反馈条目 12）。之前是「顶部 tabs 选类别 + 左栏筛选」，
 * 而其他资产那一支又自带第二条左栏，同一个页面出现两条竖导航、位置还不一样。
 *
 * `?tab=` 深链保留（无 tab = 其他资产，`?section=` 定位到具体归档分类）；
 * 点卡 → 对应工具页 `?assetId=` 打开编辑。删除有确认。
 * 不设"快照"类别（2026-07-29 拍板：设计稿误解，待对接 ST 用户目录后再扩类别）。
 */
import { useMemo, useState, useEffect, useCallback, useRef, useSyncExternalStore, type ChangeEvent  } from 'react';
import { Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import { getActiveVault, getVaultEpoch, subscribeActiveVault } from '@/lib/vault/active';
import {
  Globe,
  Regex as RegexIcon,
  MoreVertical,
  Trash2,
  PenSquare,
  Plus,
  Link2,
  Download,
  Layers,
  Search,
  X,
} from 'lucide-react';
import { AppLayout } from '@/components/AppLayout';
import { AssetGridSkeleton } from '@/components/ui/skeleton';
import { Input } from '@/components/ui/input';
import { useViewport } from '@/hooks/use-viewport';
import { isPlainSingleKeyShortcut } from '@/lib/keyboard-shortcuts';
import { parseSTRegexImport } from '@/lib/st-regex-interop';
import { OtherAssetsBrowser, ReadOnlyBadge } from '@/components/assets/OtherAssetsBrowser';
import {
  OTHER_ASSET_SECTIONS,
  SECTION_ICONS,
  readBrowserSection,
} from '@/lib/other-asset-sections';
import { HelpCard } from '@/components/HelpCard';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { DeleteConfirmDialog } from '@/components/DeleteConfirmDialog';
import { useToast } from '@/hooks/use-toast';
import { cn } from '@/lib/utils';
import { classifyAssetSource, type AssetSource } from '@/lib/asset-source';
import type { WorldBookItem } from '@/types/worldbook';
import type { RegexCollectionItem } from '@/types/regex';
import type { AssetIndexEntry } from '@/lib/asset-index-entry';
import { getAllWorldBooks, deleteWorldBook, saveWorldBook } from '@/lib/worldbook-db';
import { readWorldBookUpload, worldBookItemFromUpload } from '@/lib/worldbook-file-import';
import { getAllRegexCollections, deleteRegexCollection, buildRegexCollection, saveRegexCollection } from '@/lib/regex-db';
import { listCharacterIndex } from '@/lib/archive-index';
import { buildAssetLibraryRows, type AssetLibraryRow } from '@/lib/asset-library-rows';
import { executeDeleteAction } from '@/lib/destructive-action';
import { presetLibraryRedirect } from '@/lib/navigation-model';

type AssetTab = 'worldbook' | 'regex';

const TAB_META: Record<AssetTab, { label: string; icon: typeof Globe; toolPath: string; toolLabel: string; unit: string }> = {
  worldbook: { get label() { return tr("世界书"); }, icon: Globe, toolPath: '/worldbook', get toolLabel() { return tr("世界书工具"); }, get unit() { return tr("条目"); } },
  regex: { get label() { return tr("正则"); }, icon: RegexIcon, toolPath: '/regex', get toolLabel() { return tr("正则工具"); }, get unit() { return tr("规则"); } },
};

type RefFilter = 'all' | 'referenced' | 'unreferenced';
type SourceFilter = 'all' | AssetSource;
const SOURCE_LABELS: Record<Exclude<SourceFilter, 'all'>, string> = {
  get fromST() { return tr("来自 ST"); },
  get manual() { return tr("工具入库"); },
  get derived() { return tr("派生副本"); },
  get autoSaved() { return tr("自动保留"); },
};

/**
 * 左侧栏条目：类别（indent=false）和其他资产的子分类（indent=true）共用一套外观。
 *
 * 字号跟设置页的分区导航对齐（text-sm + 16px 图标），不是筛选 chip 那一档。这条侧栏
 * 在阶段 F 之前是筛选栏（FilterItem），改成类别导航时把筛选的小字号一起带过来了，
 * 于是同样是「页面级竖导航」，这里比设置页小一档。顺带 py-1.5 + text-sm 刚好 32px，
 * 满足热区下限；text-xs 那会儿只有 28px。
 */
function RailItem({
  label, icon: Icon, count, active, indent, title, onClick,
}: {
  label: string;
  icon: typeof Globe;
  count?: number;
  active?: boolean;
  indent?: boolean;
  title?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? 'page' : undefined}
      title={title ?? label}
      className={cn(
        'w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-sm mb-px text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand',
        indent && 'pl-7',
        active
          ? 'bg-[var(--brand-active-bg)] font-medium text-brand'
          : 'text-[color:var(--sidebar-text-muted)] hover:bg-[var(--hover-overlay)] hover:text-[color:var(--sidebar-text)]',
      )}
    >
      <Icon className="w-4 h-4 shrink-0" />
      <span className="flex-1 truncate">{label}</span>
      {count !== undefined && (
        <span className={cn('text-xs shrink-0', active ? 'opacity-90' : 'opacity-50')}>{count}</span>
      )}
    </button>
  );
}

/** 内容区首行的筛选 chip。原来这些在左栏，和类别导航挤在一根竖条上分不清主次。 */
function FilterChip({
  label, count, active, onClick,
}: {
  label: string;
  count?: number;
  active?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        'flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand',
        active
          ? 'border-transparent bg-[var(--brand-active-bg)] font-medium text-brand'
          : 'border-[color:var(--border-subtle)] text-[color:var(--text-muted)] hover:bg-[var(--hover-overlay)] hover:text-[color:var(--text-body)]',
      )}
    >
      <span className="truncate" title={label}>{label}</span>
      {count !== undefined && (
        <span className={cn('text-[11px]', active ? 'opacity-90' : 'opacity-50')}>{count}</span>
      )}
    </button>
  );
}

const AssetLibrary = () => {
  useI18n();
  const navigate = useNavigate();
  const { toast } = useToast();
  const { isCompact, isMobile } = useViewport();
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = (['worldbook', 'regex'].includes(searchParams.get('tab') ?? '')
    ? searchParams.get('tab')
    : null) as AssetTab | null;
  /** 无 tab 时页面停在其他资产；`?section=` 决定看哪一类归档 */
  const section = readBrowserSection(searchParams.get('section'));

  const [worldbooks, setWorldbooks] = useState<(WorldBookItem | AssetIndexEntry)[]>([]);
  const [regexes, setRegexes] = useState<(RegexCollectionItem | AssetIndexEntry)[]>([]);
  /** assetId → 引用它的角色名列表（绑定关系展示 + 删除提示） */
  const [refNames, setRefNames] = useState<Record<string, string[]>>({});
  const [refLoadFailed, setRefLoadFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [toDelete, setToDelete] = useState<AssetLibraryRow | null>(null);
  const [refFilter, setRefFilter] = useState<RefFilter>('all');
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const worldBookInputRef = useRef<HTMLInputElement>(null);
  const regexInputRef = useRef<HTMLInputElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (tab === null || !!toDelete) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isPlainSingleKeyShortcut(e)) return;
      if (e.key === '/') {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [tab, toDelete]);

  const load = useCallback(async () => {
    setLoadError(null);
    setRefLoadFailed(false);
    setLoading(true);
    try {
      let charIndexFailed = false;
      const activeVault = getActiveVault();
      const [wbs, rs, chars] = await Promise.all([
        activeVault
          ? activeVault.repo<WorldBookItem>('worldbooks').listLight() as Promise<(WorldBookItem | AssetIndexEntry)[]>
          : getAllWorldBooks(),
        activeVault
          ? activeVault.repo<RegexCollectionItem>('regexes').listLight() as Promise<(RegexCollectionItem | AssetIndexEntry)[]>
          : getAllRegexCollections(),
        // 引用名称是附加信息；索引失败不应抹掉已经成功读取的资产列表，但要给出可见降级提示。
        listCharacterIndex().catch(() => { charIndexFailed = true; return []; }),
      ]);
      setWorldbooks(wbs);
      setRegexes(rs);
      setRefLoadFailed(charIndexFailed);
      const names: Record<string, string[]> = {};
      for (const c of chars) {
        for (const ref of c.assets ?? []) (names[ref.assetId] ??= []).push(c.name);
      }
      setRefNames(names);
    } catch (error: unknown) {
      setWorldbooks([]);
      setRegexes([]);
      setRefNames({});
      setLoadError(error instanceof Error ? error.message : tr("无法读取资产库"));
    } finally {
      setLoading(false);
    }
  }, []);

  // 无条件读取：侧栏两类的数量常驻显示，停在其他资产时也得是真数，
  // 不然一进页面看到「世界书 0」会以为库空了。
  useEffect(() => { void load(); }, [load]);

  const rows: Record<AssetTab, AssetLibraryRow[]> = useMemo(
    () => buildAssetLibraryRows({ worldbooks, presets: [], regexes }),
    [worldbooks, regexes],
  );

  const handleDelete = async (options: RemoveOptions) => {
    if (!toDelete) return;
    const target = toDelete;
    const deleted = await executeDeleteAction(async () => {
      if (tab === 'worldbook') await deleteWorldBook(target.id, options);
      else await deleteRegexCollection(target.id, options);
      await load();
    }, {
      onSuccess: () => toast({ title: tr("已删除「{{v0}}」", { v0: target.title }) }),
      onFailure: () => toast({ title: tr("删除失败"), variant: 'destructive' }),
    });
    if (deleted) setToDelete(null);
    return deleted;
  };

  const handleWorldBookImport = async (event: ChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;

    try {
      const upload = await readWorldBookUpload(file);
      const item = worldBookItemFromUpload(upload);
      await saveWorldBook(item);
      await load();
      toast({
        title: tr("世界书导入成功"),
        description: tr("「{{v0}}」，共 {{v1}} 个条目", { v0: item.title, v1: Object.keys(item.worldbook.entries).length }),
      });
    } catch (error) {
      toast({
        title: tr("世界书导入失败"),
        description: error instanceof Error ? error.message : tr("无法解析该文件"),
        variant: 'destructive',
      });
    }
  };

  const handleRegexImport = async (event: ChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;

    try {
      const parsed = JSON.parse(await file.text());
      const rules = parseSTRegexImport(parsed);
      if (rules.length === 0) throw new Error(tr("文件中没有有效的正则规则"));
      const title = file.name.replace(/\.json$/i, '').trim() || tr("导入正则规则集");
      const item = buildRegexCollection(title, rules);
      await saveRegexCollection(item);
      await load();
      toast({
        title: tr("正则导入成功"),
        description: tr("「{{v0}}」，共 {{v1}} 条规则", { v0: item.title, v1: rules.length }),
      });
    } catch (error) {
      toast({
        title: tr("正则导入失败"),
        description: error instanceof Error ? error.message : tr("请确认文件是有效的 SillyTavern 正则 JSON"),
        variant: 'destructive',
      });
    }
  };

  const meta = TAB_META[tab ?? 'worldbook'];
  const openAsset = (id: string) => navigate(`${meta.toolPath}?assetId=${encodeURIComponent(id)}`);
  /** 换类别：整份替换 query，把上一类别留下的 `?section=` 一起清掉 */
  const selectTab = (next: AssetTab) => setSearchParams({ tab: next }, { replace: true });
  /** 进其他资产：同理清掉 `?tab=`；概览是默认态，不往 URL 里写 */
  const selectSection = (next: typeof section) => setSearchParams(
    next === 'overview' ? {} : { section: next },
    { replace: true },
  );
  const tabList = useMemo(() => (tab ? rows[tab] : []), [rows, tab]);
  const counts = { worldbook: worldbooks.length, regex: regexes.length };
  /**
   * 读失败/还在读时不显示数量：这时 counts 全是 0，摆出来就是在说「库里没有」。
   * 侧栏没有报错位置，但点进任一类别就会看到完整报错和重试。
   */
  const showCounts = !loading && !loadError;

  const matchSource = useCallback((asset: AssetLibraryRow, filter: SourceFilter) => (
    filter === 'all' || classifyAssetSource(asset) === filter
  ), []);

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLocaleLowerCase();
    return tabList.filter((a) => {
      const refs = refNames[a.id] ?? [];
      if (refFilter === 'referenced' && refs.length === 0) return false;
      if (refFilter === 'unreferenced' && refs.length > 0) return false;
      if (!matchSource(a, sourceFilter)) return false;
      if (q) {
        const hay = `${a.title} ${refs.join(' ')}`.toLocaleLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [tabList, refNames, refFilter, sourceFilter, matchSource, searchQuery]);

  const refCounts = useMemo(() => ({
    referenced: tabList.filter((a) => (refNames[a.id]?.length ?? 0) > 0).length,
    unreferenced: tabList.filter((a) => (refNames[a.id]?.length ?? 0) === 0).length,
  }), [tabList, refNames]);
  const sourceCounts = useLocalizedMemo(() => Object.fromEntries(
    (Object.keys(SOURCE_LABELS) as Exclude<SourceFilter, 'all'>[]).map((f) => [f, tabList.filter((a) => matchSource(a, f)).length]),
  ) as Record<Exclude<SourceFilter, 'all'>, number>, [tabList, matchSource]);

  const railContent = (
    <>
      {(Object.keys(TAB_META) as AssetTab[]).map((t) => (
        <RailItem
          key={t}
          label={TAB_META[t].label}
          icon={TAB_META[t].icon}
          count={showCounts ? counts[t] : undefined}
          active={t === tab}
          onClick={() => selectTab(t)}
        />
      ))}
      <RailItem
        label={tr("其他资产")}
        icon={Layers}
        active={tab === null}
        title={tr("从 SillyTavern 归档过来的扩展、快速回复、人设和媒体（只读）")}
        onClick={() => selectSection('overview')}
      />
      {tab === null && (
        <div className="mt-px mb-1.5">
          {OTHER_ASSET_SECTIONS.map((item) => (
            <RailItem
              key={item.id}
              label={item.label}
              icon={SECTION_ICONS[item.id]}
              indent
              active={section === item.id}
              title={item.description}
              onClick={() => selectSection(item.id)}
            />
          ))}
        </div>
      )}
    </>
  );

  return (
    <AppLayout mobileDrawer={isCompact ? <div className="py-1">{railContent}</div> : undefined}>
      <div className="h-full flex flex-col overflow-hidden">
        <div className={cn('shrink-0 flex items-center gap-2.5 pt-4 pb-1 flex-wrap', isMobile ? 'px-3' : 'px-6')}>
          <h1 className="font-serif text-[22px] font-semibold tracking-wide text-[color:var(--text-primary)]">{tr("附属库")}</h1>
          {showCounts && (
            <span className="text-[11px] text-[color:var(--text-muted)]">{tr("世界书 {{v0}} · 正则 {{v1}}", { v0: counts.worldbook, v1: counts.regex })}
            </span>
          )}
          <HelpCard>{tr("世界书、正则规则集的收藏馆。这里入库的资产可以在角色页「关联资产」里被引用；对共享资产的修改会生成派生副本，不影响别的角色。点卡片进入对应工具编辑。「其他资产」是从 SillyTavern 归档过来的扩展、快速回复、人设和媒体，只读。预设通过主导航的「预设库」管理。")}</HelpCard>
          {tab !== null && (
            <div className="relative w-44 sm:w-56">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-muted-foreground" />
              <Input
                ref={searchInputRef}
                size="sm"
                aria-label={tr("搜索{{v0}}", { v0: meta.label })}
                placeholder={tr("搜索{{v0}}或关联角色…", { v0: meta.label })}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    if (searchQuery) setSearchQuery('');
                    else searchInputRef.current?.blur();
                  }
                }}
                className="pl-8 pr-7 text-xs"
              />
              {searchQuery && (
                <button
                  type="button"
                  aria-label={tr("清空搜索")}
                  onClick={() => setSearchQuery('')}
                  className="tap-target absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          )}
          <span className="flex-1" />
          {tab === null ? (
            <ReadOnlyBadge />
          ) : (
            <>
              {tab === 'worldbook' && (
                <>
                  <input
                    ref={worldBookInputRef}
                    id="asset-library-worldbook-import"
                    type="file"
                    accept=".json,application/json"
                    className="sr-only"
                    onChange={handleWorldBookImport}
                  />
                  <Button
                    variant="outline"
                    size="sm"
                    className="self-center"
                    aria-label={tr("导入世界书")}
                    onClick={() => worldBookInputRef.current?.click()}
                  >
                    <Download className="w-4 h-4 mr-1.5" />{tr("导入世界书")}</Button>
                </>
              )}
              {tab === 'regex' && (
                <>
                  <input
                    ref={regexInputRef}
                    id="asset-library-regex-import"
                    type="file"
                    accept=".json,application/json"
                    className="sr-only"
                    onChange={handleRegexImport}
                  />
                  <Button
                    variant="outline"
                    size="sm"
                    className="self-center"
                    aria-label={tr("导入正则")}
                    onClick={() => regexInputRef.current?.click()}
                  >
                    <Download className="w-4 h-4 mr-1.5" />{tr("导入正则")}</Button>
                </>
              )}
              <Button size="sm" className="self-center" onClick={() => navigate(meta.toolPath)}>
                <Plus className="w-4 h-4 mr-1.5" />{tab === 'worldbook' ? tr("打开世界书工具") : tr("打开正则工具")}
              </Button>
            </>
          )}
        </div>

        {isCompact && (
          <div className={cn('shrink-0 flex items-center gap-1.5 overflow-x-auto py-2 border-b border-[color:var(--hairline-inner)] scrollbar-thin', isMobile ? 'px-3' : 'px-6')}>
            <FilterChip label={tr("世界书")} count={showCounts ? counts.worldbook : undefined} active={tab === 'worldbook'} onClick={() => selectTab('worldbook')} />
            <FilterChip label={tr("正则")} count={showCounts ? counts.regex : undefined} active={tab === 'regex'} onClick={() => selectTab('regex')} />
            <FilterChip label={tr("其他资产")} active={tab === null && section === 'overview'} onClick={() => selectSection('overview')} />
            {tab === null && section !== 'overview' && (
              <FilterChip label={tr("← 返回其他资产概览")} active onClick={() => selectSection('overview')} />
            )}
          </div>
        )}

        {/* ===== 内容区：类别侧栏 + 正文 ===== */}
        <div className="flex-1 min-h-0 flex">
          {!isCompact && (
            <aside
              className="w-[var(--filter-side-width)] shrink-0 overflow-y-auto scrollbar-thin py-3 pl-6 pr-2.5 border-r border-[color:var(--hairline-inner)]"
              aria-label={tr("资产类别")}
            >
              {railContent}
            </aside>
          )}

          {tab === null ? (
            <div className={cn('flex-1 min-w-0 min-h-0 flex flex-col overflow-y-auto scrollbar-thin py-3', isMobile ? 'px-3' : 'px-6')}>
              <OtherAssetsBrowser />
            </div>
          ) : (
          <div className={cn('flex-1 min-w-0 overflow-y-auto scrollbar-thin py-3', isMobile ? 'px-3' : 'px-6')}>
            {/* 筛选首行：状态 + 来源。原来在左栏，现在和类别导航分开。 */}
            <div className="flex flex-wrap items-center gap-x-1.5 gap-y-2 mb-3.5 pb-3 border-b border-[color:var(--border-normal)]">
              <span className="text-[11px] tracking-[1.5px] text-[color:var(--text-muted)] mr-0.5">{tr("状态")}</span>
              <FilterChip label={tr("全部")} count={tabList.length} active={refFilter === 'all'} onClick={() => setRefFilter('all')} />
              <FilterChip label={tr("已被引用")} count={refCounts.referenced} active={refFilter === 'referenced'} onClick={() => setRefFilter(refFilter === 'referenced' ? 'all' : 'referenced')} />
              <FilterChip label={tr("未被引用")} count={refCounts.unreferenced} active={refFilter === 'unreferenced'} onClick={() => setRefFilter(refFilter === 'unreferenced' ? 'all' : 'unreferenced')} />
              <span className="mx-1.5 h-4 w-px bg-[var(--hairline-inner)]" />
              <span className="text-[11px] tracking-[1.5px] text-[color:var(--text-muted)] mr-0.5">{tr("来源")}</span>
              {(Object.keys(SOURCE_LABELS) as Exclude<SourceFilter, 'all'>[]).map((f) => (
                <FilterChip
                  key={f}
                  label={SOURCE_LABELS[f]}
                  count={sourceCounts[f]}
                  active={sourceFilter === f}
                  onClick={() => setSourceFilter(sourceFilter === f ? 'all' : f)}
                />
              ))}
            </div>

            {!loading && !loadError && refLoadFailed && (
              <div role="status" className="mb-3 flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                <span>{tr("角色引用关系暂时没能读取出来，「已被引用 / 未被引用」筛选可能不完整。")}</span>
                <Button size="sm" variant="outline" onClick={() => void load()}>{tr("重新读取")}</Button>
              </div>
            )}
            {loading ? (
              <AssetGridSkeleton count={isMobile ? 3 : 6} />
            ) : loadError ? (
              <div className="flex flex-col items-center justify-center py-20 text-center gap-3" data-asset-library-load-error>
                <p className="text-sm text-destructive">{tr("读取资产库失败：{{v0}}", { v0: loadError })}</p>
                <p className="text-xs text-muted-foreground">{tr("没有把读取失败当成空库，你可以重试。")}</p>
                <Button size="sm" variant="outline" onClick={() => void load()}>{tr("重试")}</Button>
              </div>
            ) : tabList.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-20 text-center gap-3">
                <meta.icon className="w-12 h-12 text-muted-foreground/40" />
                <p className="text-sm text-muted-foreground">{tab === 'worldbook' ? tr("还没有入库的世界书") : tr("还没有入库的正则")}</p>
                <p className="text-xs text-muted-foreground/70">{tab === 'worldbook' ? tr("在世界书工具里导入并保存，或从编辑区拖文件进来；客户端也可以「接入 SillyTavern」批量导入") : tr("在正则工具里导入并保存，或从编辑区拖文件进来；客户端也可以「接入 SillyTavern」批量导入")}</p>
                <Button size="sm" onClick={() => navigate(meta.toolPath)}>{tab === 'worldbook' ? tr("打开世界书工具") : tr("打开正则工具")}
                </Button>
              </div>
            ) : filtered.length === 0 ? (
              <div className="py-12 flex flex-col items-center justify-center gap-3 text-center">
                <p className="text-sm text-muted-foreground">{tab === 'worldbook' ? tr("没有符合当前筛选的世界书") : tr("没有符合当前筛选的正则")}</p>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setRefFilter('all');
                    setSourceFilter('all');
                    setSearchQuery('');
                  }}
                >{tr("清除筛选")}</Button>
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3 content-start">
                {filtered.map((a) => {
                  const refs = refNames[a.id] ?? [];
                  return (
                    <div
                      key={a.id}
                      role="button"
                      tabIndex={0}
                      className="flex flex-col gap-2.5 rounded-lg border border-[color:var(--border-subtle)] bg-elevated hover:bg-elevated-strong transition-colors cursor-pointer p-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--bg-canvas)]"
                      onClick={() => openAsset(a.id)}
                      onKeyDown={(e) => {
                        if (e.target !== e.currentTarget) return;
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          openAsset(a.id);
                        }
                      }}
                    >
                      {/* 头：图标 + 标题 + 徽标 + 菜单 */}
                      <div className="flex items-center gap-2.5">
                        <div className="w-[30px] h-[30px] rounded-md bg-[var(--brand-active-bg)] text-brand flex items-center justify-center shrink-0">
                          <meta.icon className="w-[15px] h-[15px]" />
                        </div>
                        <div className="flex-1 min-w-0 flex items-center gap-2 flex-wrap">
                          <span className="font-serif text-sm font-semibold text-[color:var(--text-primary)] truncate" title={a.title}>
                            {a.title}
                          </span>
                          {a.derived && (
                            <span className="text-[11px] px-1.5 py-px rounded-full bg-[var(--hover-overlay)] text-[color:var(--text-muted)]">{tr("派生副本")}</span>
                          )}
                          {a.autoSaved && (
                            <span className="text-[11px] px-1.5 py-px rounded-full bg-[var(--hover-overlay)] text-[color:var(--text-muted)]">{tr("自动保留")}</span>
                          )}
                          {a.fromST && (
                            <span className="text-[11px] px-1.5 py-px rounded-full bg-[var(--status-ok-bg)] text-[color:var(--status-ok)]">{tr("来自 ST")}</span>
                          )}
                          {a.stGlobal && (
                            <span className="text-[11px] px-1.5 py-px rounded-full bg-[var(--brand-active-bg)] text-brand">{tr("ST 全局")}</span>
                          )}
                        </div>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild onClick={(e) => e.stopPropagation()}>
                            <Button variant="ghost" size="sm" className="w-7 p-0 shrink-0" aria-label={tr("更多操作")}>
                              <MoreVertical className="w-4 h-4" />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()}>
                            <DropdownMenuItem onClick={() => openAsset(a.id)}>
                              <PenSquare className="w-3.5 h-3.5 mr-2" />{tr("打开编辑")}</DropdownMenuItem>
                            <DropdownMenuItem
                              className="text-destructive focus:text-destructive"
                              onClick={() => setToDelete(a)}
                            >
                              <Trash2 className="w-3.5 h-3.5 mr-2" />{tr("删除")}</DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>
                      {/* 统计行（demo .a-stats-row） */}
                      <div className="flex gap-3 py-2 border-y border-[color:var(--hairline-inner)]">
                        <div className="flex-1 flex flex-col gap-0.5">
                          <span className="text-[11px] tracking-wide text-[color:var(--text-muted)]">{meta.unit}</span>
                          <span className="font-serif font-semibold text-sm text-[color:var(--text-primary)]">{a.itemCount}</span>
                        </div>
                        <div className="flex-1 flex flex-col gap-0.5">
                          <span className="text-[11px] tracking-wide text-[color:var(--text-muted)]">{tr("引用角色")}</span>
                          <span className="font-serif font-semibold text-sm text-[color:var(--text-primary)]">{refLoadFailed ? '—' : refs.length}</span>
                        </div>
                        <div className="flex-1 flex flex-col gap-0.5">
                          <span className="text-[11px] tracking-wide text-[color:var(--text-muted)]">{tr("STE 最后修改")}</span>
                          <span className="font-serif font-semibold text-sm text-[color:var(--text-primary)]">
                            {new Date(a.updatedAt).toLocaleDateString(getLocale())}
                          </span>
                        </div>
                      </div>
                      {a.sourceModifiedAt !== undefined && (
                        <p className="text-[11px] text-[color:var(--text-muted)]">{tr("源文件最后修改：{{v0}}", { v0: new Date(a.sourceModifiedAt).toLocaleString(getLocale()) })}
                        </p>
                      )}
                      {/* 绑定关系（demo .a-bindings） */}
                      <div className="flex items-center gap-1.5 flex-wrap text-[11px] text-[color:var(--text-muted)] min-h-5">
                        <Link2 className="w-3 h-3 shrink-0" />
                        {refs.length === 0 ? (
                          <span>{refLoadFailed ? tr("引用状态暂未读出") : tr("未被角色引用")}</span>
                        ) : (
                          <>
                            {refs.slice(0, 2).map((n) => (
                              <span key={n} title={n} className="px-1.5 py-px rounded bg-[var(--hover-overlay)] text-[color:var(--text-body)] text-[11px] font-medium max-w-28 truncate">
                                {n}
                              </span>
                            ))}
                            {refs.length > 2 && (
                              <span className="px-1.5 py-px rounded bg-[var(--hover-overlay)] text-[color:var(--text-body)] text-[11px] font-medium">
                                {tr("+{{v0}} 卡", { v0: refs.length - 2 })}</span>
                            )}
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
          )}
        </div>
      </div>

      <DeleteConfirmDialog
        open={!!toDelete}
        title={tr("删除「{{v0}}」？", { v0: toDelete?.title ?? '' })}
        description={(toDelete && (refNames[toDelete.id]?.length ?? 0) > 0)
          ? tr("条目将从列表移除。该资产被 {{v0}} 张角色卡引用，删除后角色页会显示“引用已失效”并可一键移除。", { v0: refNames[toDelete.id].length })
          : refLoadFailed
            ? tr("条目将从列表移除。角色引用信息暂时未知。删除后若有角色引用，角色页会显示失效引用。")
            : tr("条目将从列表移除。该资产当前没有角色引用。")}
        onOpenChange={(open) => !open && setToDelete(null)}
        fileTarget={toDelete ? { store: tab === 'worldbook' ? 'worldbooks' : 'regexes', id: toDelete.id } : undefined}
        onConfirm={handleDelete}
      />
    </AppLayout>
  );
};

export default function AssetLibraryRoute() {
  const [params] = useSearchParams();
  const epoch = useSyncExternalStore(subscribeActiveVault, getVaultEpoch, getVaultEpoch);
  if (params.get('tab') === 'preset') return <Navigate to={presetLibraryRedirect(params.toString())} replace />;
  return <AssetLibrary key={epoch} />;
}
