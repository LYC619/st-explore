import { tr } from '@/lib/i18n';
import { useI18n } from '@/lib/i18n/react';
/**
 * 首页（10.1-A5/A6 重排，0801 实测反馈）：
 * - 窗口栏：仅首页显示紧凑问候与归档故事数，不再占内容区一整行
 * - 接入 ST 卡：仅客户端且未接入时显示（接入后入口在设置页，10.4 收容）
 * - 左列：4/5 张 2:3 最近角色卡 + 固定三行、双列且内部滚动的最近故事
 * - 右列：单列编辑处理入口 + 独立共享资产区
 * 硬约束：占满一屏且页面本身不滚动（基准 1440×900、100% 缩放）。
 */
import { useState, useEffect, useCallback, useRef, useSyncExternalStore } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Users,
  ArrowRight,
  BookOpenText,
  KeyRound,
  ChevronRight,
  MessagesSquare,
  BookOpen,
  IdCard,
  SlidersHorizontal,
} from 'lucide-react';
import { isTauri, getAppConfig } from '@/lib/vault/tauri-fs';
import { cn } from '@/lib/utils';
import { useViewport } from '@/hooks/use-viewport';
import { STAIConfigDialog } from '@/components/tools/STAIConfigDialog';
import { STImportCard } from '@/components/tools/STImportCard';
import { loadCloudConnections } from '@/lib/st-cloud/connections';
import { STE_LIBRARY_UPDATED_EVENT } from '@/lib/st-cloud/capsule-bridge';
import { isEmptyVault } from '@/lib/vault/empty-vault';
import { AppLayout } from '@/components/AppLayout';
import { Skeleton, StoryListSkeleton } from '@/components/ui/skeleton';
import { CharacterPortrait } from '@/components/library/CharacterPortrait';
import { CharacterQuickPills } from '@/components/library/CharacterQuickPills';
import { CharacterTile } from '@/components/library/CharacterTile';
import { useToast } from '@/hooks/use-toast';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { listCharacterIndex, listStoryIndex, type CharacterIndexEntry, type StoryIndexEntry } from '@/lib/archive-index';
import { getVaultEpoch, subscribeActiveVault } from '@/lib/vault/active';
import { preloadRoleplayPage } from '@/components/roleplay/RoleplayWorkspace';
import { launchRoleplayTarget } from '@/lib/roleplay/detached-window';
import { prepareStoryPlay } from '@/lib/roleplay/open-story';
import { buildEditorChatPath, setEditorStoryId } from '@/lib/editor-story-context';
import { listAssetIndex } from '@/lib/asset-index';
import {
  EDITOR_TOOL_COPY,
  horizontalWheelDelta,
  pickRecentEditorStories,
  pickRecentlyViewedStories,
} from '@/lib/home-layout';

/** 故事行的下属资源标签计数 */
interface HomeSnapshot {
  readonly characters: CharacterIndexEntry[];
  readonly stories: StoryIndexEntry[];
  readonly recentStories: StoryIndexEntry[];
  /** 预留给故事资源徽标，快照结构保持与既有缓存兼容。 */
  readonly resources: Record<string, unknown>;
  readonly assetCounts: { worldbooks: number; presets: number; regexes: number };
  /**
   * 本次会话读过一次没有。空库的 stories.length 永远是 0，
   * 不靠这个标记区分，空库每次进首页都会闪一遍骨架。
   */
  readonly loaded: boolean;
}

let homeSnapshot: HomeSnapshot = {
  characters: [],
  stories: [],
  recentStories: [],
  resources: {},
  assetCounts: { worldbooks: 0, presets: 0, regexes: 0 },
  loaded: false,
};
subscribeActiveVault(() => {
  homeSnapshot = { characters: [], stories: [], recentStories: [], resources: {},
    assetCounts: { worldbooks: 0, presets: 0, regexes: 0 }, loaded: false };
});

function greeting(): string {
  const h = new Date().getHours();
  if (h < 6) return tr("夜深了");
  if (h < 12) return tr("早上好");
  if (h < 18) return tr("下午好");
  return tr("晚上好");
}

/** 辅助入口按钮化（0801 反馈：pill 样式，视觉权重不再是灰色小字） */
function PillLink({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex items-center gap-1 px-3 py-1.5 rounded-full text-xs border border-[color:var(--border-normal)] text-[color:var(--text-body)] hover:border-[color:var(--brand-hairline)] hover:text-brand transition-colors shrink-0"
    >
      {label} <ArrowRight className="w-3 h-3" />
    </button>
  );
}

/**
 * 编辑处理区工具列表（0801 反馈 #5：标题+列表化）。
 * 落点与侧栏、编辑区窄栏保持一致：世界书/预设进选择页，不直接进空编辑器
 * （`docs/ui-conventions.md` 三）。
 */
const EDIT_TOOLS = [
  { get label() { return tr("聊天处理"); }, get description() { return EDITOR_TOOL_COPY.chat; }, icon: MessagesSquare, path: '/chat' },
  { get label() { return tr("总结"); }, get description() { return EDITOR_TOOL_COPY.summaryAndTree; }, icon: BookOpenText, path: '/tools?focus=summary' },
  { get label() { return tr("世界书"); }, get description() { return EDITOR_TOOL_COPY.worldbook; }, icon: BookOpen, path: '/tools?focus=worldbook' },
  { get label() { return tr("角色卡"); }, get description() { return EDITOR_TOOL_COPY.card; }, icon: IdCard, path: '/card-viewer' },
  { get label() { return tr("预设"); }, get description() { return EDITOR_TOOL_COPY.preset; }, icon: SlidersHorizontal, path: '/presets?mode=select' },
];

const Home = () => {
  useI18n();
  const navigate = useNavigate();
  const { toast } = useToast();
  const [scopeEpoch] = useState(getVaultEpoch);
  const loadSequence = useRef(0);
  const { isMobile } = useViewport();
  const [showAllMobileStories, setShowAllMobileStories] = useState(false);
  const [startingStoryId, setStartingStoryId] = useState<string | null>(null);
  const playBusyRef = useRef(false);
  const [characters, setCharacters] = useState(() => homeSnapshot.characters);
  const [stories, setStories] = useState(() => homeSnapshot.stories);
  const [recentStories, setRecentStories] = useState(() => homeSnapshot.recentStories);
  const [resourceSnapshot] = useState(() => homeSnapshot.resources);
  const [assetCounts, setAssetCounts] = useState(() => homeSnapshot.assetCounts);
  const [stConfigOpen, setStConfigOpen] = useState(false);
  /** 整页读失败：必须说出来，否则空态和「数据没了」长得一模一样 */
  const [loadFailed, setLoadFailed] = useState(false);
  const [failedAssets, setFailedAssets] = useState<{ worldbooks?: boolean; presets?: boolean; regexes?: boolean }>({});
  const assetCountDegraded = Boolean(failedAssets.worldbooks || failedAssets.presets || failedAssets.regexes);
  /**
   * 首屏骨架只在本次会话第一次进首页时出现。
   * 模块快照已经有数据时（从别的页回来）直接显示旧数据后台刷新，
   * 那种情况给骨架反而是退步。
   */
  const [loading, setLoading] = useState(() => !homeSnapshot.loaded);
  const characterWheelSurfaceRef = useRef<HTMLElement>(null);
  const characterRailRef = useRef<HTMLDivElement>(null);
  /** A6：已接入（stRoot 已配置）则不再显示接入卡；null = 还没查完，先不显示防闪烁 */
  const [stConnected, setStConnected] = useState<boolean | null>(null);
  const emptyVault = !loadFailed && !assetCountDegraded && isEmptyVault({
    characters: characters.length,
    stories: stories.length,
    worldbooks: assetCounts.worldbooks,
    presets: assetCounts.presets,
    regexes: assetCounts.regexes,
  });

  const loadData = useCallback(async () => {
    const sequence = ++loadSequence.current;
    const isCurrent = () => getVaultEpoch() === scopeEpoch && sequence === loadSequence.current;
    try {
      const nextFailedAssets: { worldbooks?: boolean; presets?: boolean; regexes?: boolean } = {};
      const [chars, allStories, wbs, presets, regexes] = await Promise.all([
        listCharacterIndex(),
        listStoryIndex(),
        listAssetIndex('worldbooks').catch(() => { nextFailedAssets.worldbooks = true; return null; }),
        listAssetIndex('presets').catch(() => { nextFailedAssets.presets = true; return null; }),
        listAssetIndex('regexes').catch(() => { nextFailedAssets.regexes = true; return null; }),
      ]);
      if (!isCurrent()) return;
      // 最近故事：优先取已阅读记录，不足 12 条时用最近续聊或刚导入的故事补齐，防新对话在首页隐身
      const viewed = pickRecentlyViewedStories(allStories, 12);
      const viewedIds = new Set(viewed.map((item) => item.id));
      const supplemented = viewed.length >= 12
        ? viewed
        : [
            ...viewed,
            ...pickRecentEditorStories(
              allStories.filter((item) => !viewedIds.has(item.id)),
              12 - viewed.length,
            ),
          ];
      const nextSnapshot: HomeSnapshot = {
        characters: chars,
        stories: allStories,
        recentStories: supplemented,
        resources: {},
        assetCounts: {
          worldbooks: wbs ? wbs.length : homeSnapshot.assetCounts.worldbooks,
          presets: presets ? presets.length : homeSnapshot.assetCounts.presets,
          regexes: regexes ? regexes.length : homeSnapshot.assetCounts.regexes,
        },
        loaded: true,
      };
      homeSnapshot = nextSnapshot;
      setCharacters(nextSnapshot.characters);
      setStories(nextSnapshot.stories);
      setRecentStories(nextSnapshot.recentStories);
      setAssetCounts(nextSnapshot.assetCounts);
      setFailedAssets(nextFailedAssets);
      setLoadFailed(false);
    } catch {
      if (!isCurrent()) return;
      // 整页读失败以前静默显示空态，用户会以为数据丢了（对照 Library 是有明确报错的）
      setLoadFailed(true);
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [scopeEpoch]);

  useEffect(() => {
    void loadData();
    const onLibraryUpdated = () => { void loadData(); };
    window.addEventListener(STE_LIBRARY_UPDATED_EVENT, onLibraryUpdated);
    const sequence = loadSequence;
    return () => {
      window.removeEventListener(STE_LIBRARY_UPDATED_EVENT, onLibraryUpdated);
      sequence.current++;
    };
  }, [loadData]);

  const refreshStConnected = useCallback(async () => {
    if (!isTauri()) {
      setStConnected(false);
      return;
    }
    const root = await getAppConfig<string>('stRoot').catch(() => null);
    setStConnected(!!root || (await loadCloudConnections().catch(() => ({ connections: [] }))).connections.length > 0);
  }, []);

  useEffect(() => { void refreshStConnected(); }, [refreshStConnected]);

  const handleSTChanged = useCallback(() => {
    void refreshStConnected();
    void loadData();
  }, [refreshStConnected, loadData]);

  const characterById = Object.fromEntries(characters.map((c) => [c.id, c]));
  /** 每个角色的故事数与最近故事 ID；角色级最近查看时间单独存于角色档案。 */
  const storyCounts: Record<string, number> = {};
  const latestStoryByChar: Record<string, { id: string; t: number }> = {};
  for (const s of stories) {
    if (!s.characterId) continue;
    storyCounts[s.characterId] = (storyCounts[s.characterId] ?? 0) + 1;
    const t = Math.max(s.lastViewedAt ?? 0, s.lastMessageAt ?? 0, s.updatedAt);
    const cur = latestStoryByChar[s.characterId];
    if (!cur || t > cur.t) latestStoryByChar[s.characterId] = { id: s.id, t };
  }

  const openStoryInEditor = (storyId: string) => {
    setEditorStoryId(storyId);
    navigate(buildEditorChatPath(storyId));
  };

  const continueStoryFromHome = async (storyId: string) => {
    if (playBusyRef.current) return;
    playBusyRef.current = true;
    setStartingStoryId(storyId);
    const epoch = getVaultEpoch();
    try {
      const [target] = await Promise.all([
        prepareStoryPlay(storyId),
        preloadRoleplayPage(),
      ]);
      if (epoch !== getVaultEpoch()) return;
      launchRoleplayTarget({
        storyId: target.storyId,
        branchId: target.branchId,
        navigate,
      });
    } catch (err) {
      toast({
        title: tr("暂时未能进入聊天"),
        description: err instanceof Error ? err.message : String(err),
        variant: 'destructive',
      });
    } finally {
      playBusyRef.current = false;
      setStartingStoryId(null);
    }
  };
  /** 最近查看的角色 12 张：角色页访问按角色级字段排序，其余按 updatedAt 垫后。 */
  const recentCharacters = [...characters]
    .sort((a, b) => {
      const va = a.lastViewedAt ?? 0;
      const vb = b.lastViewedAt ?? 0;
      if (va !== vb) return vb - va;
      return b.updatedAt - a.updatedAt;
    })
    .slice(0, 12);

  useEffect(() => {
    const surface = characterWheelSurfaceRef.current;
    const rail = characterRailRef.current;
    if (!surface || !rail) return undefined;

    const handleWheel = (event: WheelEvent) => {
      if (rail.scrollWidth <= rail.clientWidth) return;
      const delta = horizontalWheelDelta(
        event.deltaX,
        event.deltaY,
        event.deltaMode,
        rail.clientWidth,
      );
      if (delta === 0) return;
      const maxScrollLeft = rail.scrollWidth - rail.clientWidth;
      const nextScrollLeft = Math.min(maxScrollLeft, Math.max(0, rail.scrollLeft + delta));
      if (nextScrollLeft === rail.scrollLeft) return;
      event.preventDefault();
      rail.scrollLeft = nextScrollLeft;
    };

    surface.addEventListener('wheel', handleWheel, { passive: false });
    return () => surface.removeEventListener('wheel', handleWheel);
  }, [recentCharacters.length]);

  const ASSET_CELLS = [
    {
      label: tr("世界书"),
      description: tr("整理世界设定条目与角色关联"),
      count: loadFailed || failedAssets.worldbooks ? '—' : assetCounts.worldbooks,
      onClick: () => navigate('/assets?tab=worldbook'),
    },
    {
      label: tr("预设"),
      description: tr("复用提示词、顺序和生成参数"),
      count: loadFailed || failedAssets.presets ? '—' : assetCounts.presets,
      onClick: () => navigate('/presets'),
    },
    {
      label: tr("正则"),
      description: tr("管理聊天清理与替换规则"),
      count: loadFailed || failedAssets.regexes ? '—' : assetCounts.regexes,
      onClick: () => navigate('/assets?tab=regex'),
    },
  ];

  return (
    <AppLayout
      titleBarContent={(
        <div className="flex min-w-0 items-baseline gap-2 truncate" data-home-title-summary title={tr("您已经归档了 {{v0}} 个故事", { v0: stories.length })}>
          <span className="shrink-0 font-serif text-sm font-semibold text-[color:var(--text-primary)]">{greeting()}</span>
          <span className="truncate text-[11px] text-[color:var(--text-muted)]" title={tr("您已经归档了 {{v0}} 个故事", { v0: stories.length })}>{tr("您已经归档了 {{v0}} 个故事", { v0: stories.length })}</span>
        </div>
      )}
    >
      {/* 首页桌面档是「一屏放下不滚动」的仪表盘（固定行比例 + 区块内滚动）。
          手机上一屏放不下任何东西，改成整页竖着滚、各区块按内容自然高度。 */}
      <div
        className={cn(
          'h-full flex flex-col',
          isMobile ? 'overflow-y-auto px-3 py-3 gap-3' : 'min-h-0 overflow-hidden px-6 py-4 gap-3.5',
        )}
        data-home-resource-cache={Object.keys(resourceSnapshot).length}
      >
        {loadFailed && (
          <div
            data-home-load-error
            className="shrink-0 flex items-center justify-between gap-3 rounded-lg border border-[color:var(--border-normal)] bg-chrome px-3.5 py-2.5"
          >
            <div className="min-w-0">
              <p className="text-sm text-[color:var(--text-body)]">{tr("读取归档失败")}</p>
              <p className="text-xs text-[color:var(--text-muted)]">{tr("下面显示的不是空档案，是这次没读出来。数据仍在库里。")}</p>
            </div>
            <button
              type="button"
              onClick={() => void loadData()}
              className="flex items-center gap-1 px-3 py-1.5 rounded-full text-xs border border-[color:var(--border-normal)] text-[color:var(--text-body)] hover:border-[color:var(--brand-hairline)] hover:text-brand transition-colors shrink-0"
            >{tr("重试")}</button>
          </div>
        )}

        {/* 接入 ST 目录：仅客户端且未接入时显示（A6）；网页版组件自隐藏 */}
        {(stConnected === false || emptyVault) && (
          <div className="shrink-0 empty:hidden">
            <STImportCard onChanged={handleSTChanged} />
          </div>
        )}

        <div
          className={cn(
            'grid',
            isMobile
              ? 'grid-cols-1 gap-3'
              : 'flex-1 min-h-0 gap-4 grid-cols-[minmax(0,1fr)_clamp(320px,24vw,400px)]',
          )}
          data-home-columns
        >
          {/* ===== 左主列：角色 + 故事 ===== */}
          <div
            className={cn(
              'min-w-0 grid gap-3.5',
              isMobile ? 'grid-cols-1 gap-3' : 'min-h-0 grid-rows-[minmax(0,3fr)_minmax(0,2fr)]',
            )}
            data-home-primary-column
          >
            {/* ① 最近查看的角色：常规宽度完整显示 4 张，宽屏完整显示 5 张。 */}
            <section
              ref={characterWheelSurfaceRef}
              className={cn('flex flex-col rounded-xl bg-[var(--bg-elevated)]', isMobile ? 'p-3' : 'min-h-0 p-4')}
              data-tour="home-library"
              data-home-character-wheel-surface
            >
              <div className="flex items-center justify-between mb-2.5 gap-2">
                <h2 className="font-serif text-xl font-semibold tracking-wide text-[color:var(--text-primary)]">{tr("最近查看的角色")}<span className="text-sm text-[color:var(--text-muted)] font-sans font-normal tracking-normal ml-2">{tr("共 {{v0}} 张", { v0: characters.length })}</span>
                </h2>
                <PillLink label={tr("进入角色库")} onClick={() => navigate('/library')} />
              </div>
              {loading ? (
                /* 首屏骨架照着横滑卡排摆：不能直接落到「还没有角色卡」，
                   读档还没回来就说库是空的等于报错报反了 */
                <div className={cn('flex items-center gap-3.5 overflow-hidden pb-1.5', !isMobile && 'flex-1 min-h-0')}>
                  {Array.from({ length: isMobile ? 2 : 4 }).map((_, i) => (
                    <Skeleton
                      key={i}
                      className={cn(
                        'aspect-[2/3] shrink-0 self-center rounded-xl',
                        isMobile ? 'w-[42%] max-w-[168px]' : 'w-[calc((100%-2.625rem)/4)]',
                      )}
                    />
                  ))}
                </div>
              ) : loadFailed && recentCharacters.length === 0 ? (
                <div className="flex-1 min-h-0 rounded-xl bg-chrome p-6 flex flex-col items-center justify-center gap-1.5 text-center">
                  <p className="text-sm text-muted-foreground">{tr("暂时无法显示角色列表")}</p>
                  <p className="text-xs text-muted-foreground/70">{tr("请点上方「重试」重新读取你的收藏")}</p>
                </div>
              ) : recentCharacters.length === 0 ? (
                <div className="flex-1 min-h-0 rounded-xl bg-chrome p-6 flex flex-col items-center justify-center gap-1.5 text-center">
                  <Users className="w-8 h-8 text-muted-foreground/40" />
                  <p className="text-sm text-muted-foreground">{tr("还没有角色卡")}</p>
                  <p className="text-xs text-muted-foreground/70">{tr("去角色库导入 PNG/JSON 角色卡，开始你的收藏")}</p>
                </div>
              ) : (
                <div
                  ref={characterRailRef}
                  className={cn(
                    'flex items-center gap-3.5 overflow-x-auto overflow-y-hidden overscroll-x-contain pb-1.5 scrollbar-thin',
                    // 手机上高度由卡片自己撑（外层不再是定高栅格），横滑一排卡的形态本身很合手机
                    !isMobile && 'flex-1 min-h-0',
                  )}
                  data-home-character-rail
                >
                  {recentCharacters.map((c) => (
                    <CharacterTile
                      key={c.id}
                      character={c}
                      storyCount={storyCounts[c.id] ?? 0}
                      timestamp={c.lastViewedAt ?? c.updatedAt}
                      nameSize={14}
                      introSize={11}
                      markFontSize={24}
                      className={cn(
                        'shrink-0 self-center',
                        isMobile
                          ? 'w-[42%] max-w-[168px]'
                          : 'w-[calc((100%-2.625rem)/4)] 2xl:w-[calc((100%-3.5rem)/5)]',
                      )}
                      dataAttrs={{ 'data-home-character-card': '' }}
                      onActivate={() => navigate(`/character/${c.id}`)}
                      quickAction={!isMobile ? (
                        <CharacterQuickPills
                          hasStory={Boolean(latestStoryByChar[c.id])}
                          busy={Boolean(latestStoryByChar[c.id] && startingStoryId === latestStoryByChar[c.id].id)}
                          onReminisce={() => openStoryInEditor(latestStoryByChar[c.id].id)}
                          onContinueChat={() => { void continueStoryFromHome(latestStoryByChar[c.id].id); }}
                          onOpenGreetings={() => navigate(`/character/${c.id}?tab=greetings`)}
                        />
                      ) : undefined}
                    />
                  ))}
                </div>
              )}
            </section>

            {/* ② 最近在看的故事：占左列两份高度，始终展示三行，更多内容内部滚动。 */}
            <section
              className={cn('flex flex-col rounded-xl bg-elevated', isMobile ? 'p-3' : 'min-h-0 p-4')}
              data-tour="home-recent"
            >
              <div className="shrink-0 mb-2.5 flex items-end justify-between gap-3" data-home-story-heading>
                <h2 className="font-serif text-base font-semibold text-[color:var(--text-primary)]">{tr("最近在看的故事")}</h2>
                {!isMobile && <span className="pb-0.5 text-xs text-[color:var(--text-muted)]">{tr("滚动查看更多故事。")}</span>}
              </div>
              {loading ? (
                <StoryListSkeleton className={cn(!isMobile && 'flex-1 min-h-0')} count={isMobile ? 3 : 4} />
              ) : loadFailed && recentStories.length === 0 ? (
                <div className="flex-1 min-h-0 rounded-xl bg-elevated-strong p-5 text-center flex flex-col items-center justify-center">
                  <p className="text-sm text-muted-foreground">{tr("暂时无法显示最近故事")}</p>
                </div>
              ) : recentStories.length === 0 ? (
                <div className="flex-1 min-h-0 rounded-xl bg-elevated-strong p-5 text-center flex flex-col items-center justify-center">
                  <BookOpenText className="mx-auto mb-2 h-7 w-7 text-muted-foreground/40" />
                  <p className="text-sm text-muted-foreground">{tr("还没有看过的故事")}</p>
                </div>
              ) : (
                <div
                  className={cn(
                    'grid gap-2',
                    isMobile
                      // 单列 + 定高行：行高给死了，卡里的 h-full 缩略图才有参照
                      ? 'grid-cols-1 auto-rows-[4rem]'
                      : 'flex-1 min-h-0 grid-cols-2 auto-rows-[calc((100%-1rem)/3)] overflow-y-auto pr-1 scrollbar-thin',
                  )}
                  data-home-story-scroll
                >
                  {(isMobile && !showAllMobileStories ? recentStories.slice(0, 4) : recentStories).map((s) => {
                    const char = s.characterId ? characterById[s.characterId] : undefined;
                    const charLabel = char?.displayMeta?.name || char?.name || s.chatIndex?.characterName || tr("未绑定角色");
                    const progressLabel = typeof s.lastFloor === 'number' && s.lastFloor > 0 && s.floorCount > 0
                      ? tr("读至 #{{v0}} / 共 {{v1}} 楼", { v0: Math.min(s.lastFloor, Math.max(0, s.floorCount - 1)), v1: s.floorCount })
                      : tr("共 {{v0}} 楼", { v0: s.floorCount });
                    return (
                      <div
                        key={s.id}
                        role="button"
                        tabIndex={0}
                        onClick={() => openStoryInEditor(s.id)}
                        onKeyDown={(e) => {
                          if (e.target !== e.currentTarget) return;
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            openStoryInEditor(s.id);
                          }
                        }}
                        className="group flex h-full min-h-0 min-w-0 cursor-pointer items-center gap-2.5 rounded-lg bg-chrome px-3 py-2 text-left transition-colors hover:bg-elevated-strong focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[color:var(--brand-hairline)]"
                      >
                        <div className="relative aspect-[3/4] h-full max-h-14 shrink-0 overflow-hidden rounded bg-[var(--hover-overlay)]">
                          {char ? (
                            <CharacterPortrait character={char} />
                          ) : <BookOpenText className="m-2 h-4 w-4 text-muted-foreground/50" />}
                        </div>
                        <div className="min-w-0 flex-1">
                          <span className="block truncate text-xs font-medium text-[color:var(--text-body)]" title={s.title}>
                            {s.title}
                          </span>
                          <span className="mt-0.5 block truncate text-[11px] text-[color:var(--text-muted)]" title={`${charLabel} · ${progressLabel}`}>
                            {charLabel} · {progressLabel}
                          </span>
                        </div>
                        {s.characterId && (
                          <button
                            type="button"
                            disabled={startingStoryId === s.id}
                            onClick={(e) => {
                              e.stopPropagation();
                              void continueStoryFromHome(s.id);
                            }}
                            className="hover-reveal tap-target shrink-0 rounded-full border border-[color:var(--border-normal)] px-2 py-0.5 text-[11px] text-[color:var(--text-muted)] hover:border-[color:var(--brand-hairline)] hover:text-brand transition-colors"
                            title={tr("接着当前剧情进入酒馆继续聊")}
                          >
                            {startingStoryId === s.id ? tr("打开中…") : tr("续聊")}
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
              {isMobile && recentStories.length > 4 && (
                <button
                  type="button"
                  onClick={() => setShowAllMobileStories((v) => !v)}
                  className="mt-2 self-center rounded-full px-3 py-1 text-xs text-brand hover:bg-[var(--brand-active-bg)]"
                >
                  {showAllMobileStories ? tr("收起故事列表") : tr("展开其余 {{v0}} 篇故事", { v0: recentStories.length - 4 })}
                </button>
              )}
            </section>
          </div>

          {/* ===== 右次列：编辑 + 其他 ===== */}
          <div
            className={cn('min-w-0 flex flex-col', isMobile ? 'gap-3' : 'min-h-0 gap-3.5')}
            data-home-secondary-column
          >
            {/* ③ 编辑处理区：二号位，使用窄栏单列工具入口。 */}
            <section
              className={cn('flex flex-col rounded-xl bg-elevated', isMobile ? 'p-3' : 'flex-[3] min-h-0 p-4')}
              data-tour="home-tools"
            >
              <div className="shrink-0 flex items-start justify-between mb-3 gap-3">
                <div className="min-w-0">
                  <h2 className="font-serif text-[17px] font-semibold text-[color:var(--text-primary)]">{tr("编辑处理区")}</h2>
                  <p className="mt-1 text-xs leading-relaxed text-[color:var(--text-muted)]">{tr("从聊天、总结到角色资产，集中完成清理、整理和导出。")}</p>
                </div>
                <PillLink label={tr("进入编辑区")} onClick={() => navigate('/chat')} />
              </div>
              <div
                className={cn('grid grid-cols-1 gap-2', isMobile ? 'auto-rows-auto' : 'flex-1 min-h-0 grid-rows-5')}
                data-home-edit-tools
              >
                {EDIT_TOOLS.map((tool) => {
                  const Icon = tool.icon;
                  return (
                    <Tooltip key={tool.label}>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          onClick={() => navigate(tool.path)}
                          className="min-h-0 flex items-center gap-2.5 rounded-lg bg-chrome px-3 py-2 text-left transition-colors hover:bg-elevated-strong"
                        >
                          <Icon className="h-4 w-4 shrink-0 text-[color:var(--brand-hi)]" />
                          <div className="min-w-0 flex-1">
                            <span className="block text-sm font-medium text-[color:var(--text-body)]">{tool.label}</span>
                            <span className="mt-0.5 block truncate text-[11px] text-[color:var(--text-muted)]" title={tool.description}>{tool.description}</span>
                          </div>
                          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[color:var(--text-faint)]" />
                        </button>
                      </TooltipTrigger>
                      <TooltipContent side="left" className="max-w-xs leading-relaxed">
                        {tool.description}
                      </TooltipContent>
                    </Tooltip>
                  );
                })}
              </div>
            </section>

            {/* ④ 共享资产：保留明确的右列份额，不被编辑入口挤到角落。 */}
            <section
              className={cn('flex flex-col rounded-xl bg-elevated', isMobile ? 'p-3' : 'flex-[2] min-h-0 p-4')}
              data-tour="home-assets"
            >
              <div className="shrink-0 mb-3 flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <h2 className="font-serif text-[17px] font-semibold text-[color:var(--text-primary)]">{tr("共享资产")}</h2>
                  <p className="mt-1 text-xs leading-relaxed text-[color:var(--text-muted)]">{tr("世界书、预设和正则是可复用的共享资源。")}</p>
                </div>
                <PillLink label={tr("打开附属库")} onClick={() => navigate('/assets')} />
              </div>
              <div className={cn('grid grid-cols-2 gap-2', isMobile ? 'auto-rows-auto' : 'flex-1 min-h-0 auto-rows-fr')}>
                {ASSET_CELLS.map((cell) => (
                  <button
                    type="button"
                    key={cell.label}
                    onClick={cell.onClick}
                    className="min-h-0 flex items-start justify-between gap-2 rounded-lg bg-chrome px-3 py-3 text-left transition-colors hover:bg-elevated-strong"
                  >
                    <span className="min-w-0">
                      <span className="block text-sm font-medium text-[color:var(--text-body)]">{cell.label}</span>
                      <span className="mt-1 block line-clamp-2 text-[11px] leading-relaxed text-[color:var(--text-muted)]" title={cell.description}>{cell.description}</span>
                    </span>
                    <span className="shrink-0 font-serif text-[17px] font-bold text-[color:var(--text-primary)]">{cell.count}</span>
                  </button>
                ))}
                {isTauri() && (
                  <button
                    type="button"
                    onClick={() => setStConfigOpen(true)}
                    className="min-h-0 flex items-start justify-between gap-2 rounded-lg bg-chrome px-3 py-3 text-left transition-colors hover:bg-elevated-strong"
                  >
                    <span className="min-w-0">
                      <span className="flex items-center gap-1.5 text-sm font-medium text-[color:var(--text-body)]"><KeyRound className="h-3.5 w-3.5 text-[color:var(--text-muted)]" />{tr("ST 配置")}</span>
                      <span className="mt-1 block line-clamp-2 text-[11px] leading-relaxed text-[color:var(--text-muted)]" title={tr("连接 SillyTavern 目录与接口")}>{tr("连接 SillyTavern 目录与接口")}</span>
                    </span>
                    <ChevronRight className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[color:var(--text-faint)]" />
                  </button>
                )}
              </div>
            </section>
          </div>
        </div>
      </div>

      <STAIConfigDialog open={stConfigOpen} onOpenChange={setStConfigOpen} />
    </AppLayout>
  );
};

export default function HomePage() {
  const epoch = useSyncExternalStore(subscribeActiveVault, getVaultEpoch, getVaultEpoch);
  return <Home key={epoch} />;
}
