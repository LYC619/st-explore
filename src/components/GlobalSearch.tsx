import { tr } from '@/lib/i18n';
import { useI18n, useLocalizedMemo } from '@/lib/i18n/react';
/**
 * 标题栏全局搜索：角色名/故事名/资产标题与预设管理资料匹配 → 下拉分组结果跳转。
 * - Ctrl+F 覆盖 WebView2 页内查找并聚焦；↑↓ 选择、Enter 跳转、Esc 关闭
 * - 首次聚焦才拉数据（角色/故事走 archive-index 轻量列表，不读卡面与正文；焦点期内不重复拉）
 */
import { useMemo, useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Search } from 'lucide-react';
import {
  buildSearchEntries, searchEntries, groupByKind,
  flattenSearchGroups, SEARCH_KIND_LABEL, type SearchEntry,
} from '@/lib/global-search';
import { listCharacterIndex, listStoryIndex } from '@/lib/archive-index';
import { listAssetIndex } from '@/lib/asset-index';
import { getVaultEpoch, subscribeActiveVault } from '@/lib/vault/active';
import { cn } from '@/lib/utils';
import { LOADING_LABEL } from '@/lib/ui-copy';

type RawSearchData = Parameters<typeof buildSearchEntries>[0];

/**
 * compact：窄屏用法。默认那套 `hidden md:block w-72` 是给窗口栏的，
 * 在手机上等于整个应用没有搜索入口；窄屏时它挂在抽屉入口那一条里占满宽度。
 */
export function GlobalSearch({ compact = false }: { compact?: boolean } = {}) {
  useI18n();
  const navigate = useNavigate();
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [rawData, setRawData] = useState<RawSearchData | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const entries = useLocalizedMemo(
    () => (rawData ? buildSearchEntries(rawData) : null),
    [rawData],
  );
  const loadingRef = useRef(false);

  useEffect(() => subscribeActiveVault(() => {
    setRawData(null);
    setLoadError(null);
  }), []);

  const loadEntries = useCallback(async () => {
    if (loadingRef.current) return;
    loadingRef.current = true;
    const epoch = getVaultEpoch();
    setLoadError(null);
    try {
      const [characters, stories, worldbooks, presets, regexes] = await Promise.all([
        listCharacterIndex(),
        listStoryIndex(),
        listAssetIndex('worldbooks'),
        listAssetIndex('presets'),
        listAssetIndex('regexes'),
      ]);
      if (epoch !== getVaultEpoch()) return;
      setRawData({
        characters: characters.map((c) => ({
          id: c.id,
          name: c.name,
          displayName: c.displayMeta?.name,
        })),
        stories: stories.map((s) => ({ id: s.id, title: s.title, characterId: s.characterId })),
        worldbooks, presets, regexes,
      });
    } catch (err) {
      if (epoch === getVaultEpoch()) {
        setLoadError(err instanceof Error ? err.message : tr("无法读取索引数据"));
      }
    } finally {
      loadingRef.current = false;
    }
  }, []);

  // 覆盖 WebView2 自带的 Ctrl+F 页内查找：当前屏幕有挂载正文搜索框（且未被全屏小说层遮挡）时优先聚焦正文搜索，否则进全局搜索。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey && e.key.toLowerCase() === 'f') || (e.metaKey && e.key.toLowerCase() === 'f')) {
        const novelOverlayOpen = Boolean(document.querySelector('[data-novel-surface]'));
        if (!novelOverlayOpen) {
          const localInputs = Array.from(document.querySelectorAll<HTMLInputElement>('[data-message-search-input]'));
          const visibleLocal = localInputs.find((el) => el.offsetParent !== null || el.getClientRects().length > 0);
          if (visibleLocal) {
            e.preventDefault();
            visibleLocal.focus();
            visibleLocal.select();
            return;
          }
        }
        e.preventDefault();
        inputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const results = useMemo(
    () => (entries ? searchEntries(entries, query) : []),
    [entries, query],
  );
  const groups = useMemo(() => groupByKind(results), [results]);
  const visualResults = useMemo(() => flattenSearchGroups(groups), [groups]);

  const go = useCallback((entry: SearchEntry) => {
    setOpen(false);
    setQuery('');
    inputRef.current?.blur();
    navigate(entry.path);
  }, [navigate]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      setOpen(false);
      inputRef.current?.blur();
      return;
    }
    if (!visualResults.length) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive((a) => (a + 1) % visualResults.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((a) => (a - 1 + visualResults.length) % visualResults.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      go(visualResults[Math.min(active, visualResults.length - 1)]);
    }
  };

  const showDrop = open && query.trim().length > 0;

  return (
    <div
      className={compact ? 'relative min-w-0 flex-1' : 'relative hidden md:block w-72 lg:w-96'}
      data-tour="global-search"
    >
      <div className="flex items-center gap-2 px-3.5 py-[5px] rounded-md text-xs bg-[var(--input-bg)] focus-within:ring-1 focus-within:ring-[color:var(--brand-hairline)]">
        <Search className="w-3.5 h-3.5 shrink-0 text-[color:var(--text-faint)]" />
        <input
          ref={inputRef}
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck={false}
          value={query}
          onChange={(e) => { setQuery(e.target.value); setActive(0); setOpen(true); }}
          onFocus={() => { setOpen(true); void loadEntries(); }}
          onBlur={() => setOpen(false)}
          onKeyDown={onKeyDown}
          placeholder={compact ? tr("搜索角色、故事、资产…") : tr("搜索角色、故事、世界书、预设、正则…")}
          // iOS 16px 以下会自动放大页面，窄屏输入框按约定给 text-base
          className={cn(
            'flex-1 min-w-0 bg-transparent outline-none text-[color:var(--text-body)] placeholder:text-[color:var(--text-faint)]',
            compact && 'text-base',
          )}
          aria-label={tr("全局搜索")}
        />
        {/* 手机没有 Ctrl 键 */}
        {!compact && (
          <span className="text-[11px] px-1.5 py-px rounded bg-[var(--hover-overlay-strong)] text-[color:var(--text-faint)] shrink-0">Ctrl+F</span>
        )}
      </div>

      {showDrop && (
        <div className="absolute left-0 right-0 top-full mt-1.5 z-50 rounded-lg border border-[color:var(--border-normal)] bg-elevated shadow-[var(--shadow-popover)] py-1.5 max-h-[60vh] overflow-y-auto">
          {loadError ? (
            <div role="alert" className="flex items-center justify-between gap-2 px-3.5 py-2 text-xs text-destructive">
              <span className="min-w-0 truncate" title={loadError}>{tr("读取搜索索引未成功：{{v0}}", { v0: loadError })}</span>
              <button
                type="button"
                onMouseDown={(e) => { e.preventDefault(); void loadEntries(); }}
                className="shrink-0 underline hover:opacity-80"
              >{tr("重试")}</button>
            </div>
          ) : entries === null ? (
            <p className="px-3.5 py-2 text-xs text-[color:var(--text-faint)]">{tr(LOADING_LABEL)}</p>
          ) : results.length === 0 ? (
            <p className="px-3.5 py-2 text-xs text-[color:var(--text-faint)]">{tr("没有匹配「{{v0}}」的内容", { v0: query.trim() })}</p>
          ) : (
            groups.map((g) => (
              <div key={g.kind}>
                <p className="px-3.5 pt-1.5 pb-1 text-[11px] tracking-widest text-[color:var(--text-faint)]">
                  {SEARCH_KIND_LABEL[g.kind]}
                </p>
                {g.items.map((item) => {
                  const idx = visualResults.findIndex((entry) => entry.kind === item.kind && entry.id === item.id);
                  return (
                    <button
                      key={`${item.kind}-${item.id}`}
                      // mousedown 早于 input blur，保证点击可达
                      onMouseDown={(e) => { e.preventDefault(); go(item); }}
                      onMouseEnter={() => setActive(idx)}
                      className={cn(
                        'w-full flex items-center gap-2 px-3.5 py-1.5 text-left text-xs',
                        idx === active
                          ? 'bg-[var(--brand-active-bg)] text-brand'
                          : 'text-[color:var(--text-body)]',
                      )}
                    >
                      <span className="truncate" title={item.title}>{item.title}</span>
                      {item.sub && (
                        <span className="max-w-[55%] text-[11px] text-[color:var(--text-faint)] truncate shrink-0" title={item.sub}>{item.sub}</span>
                      )}
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
