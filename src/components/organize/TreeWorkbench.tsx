import { tr } from '@/lib/i18n';
import { useI18n } from '@/lib/i18n/react';
/**
 * 故事树工作台：树/导图/卡片/时间轴视图、节点编辑、拖拽移动、撤销/重做、AI 生成。
 * 未选中节点时自动收起右侧空白面板，让故事树画布铺满视野；选中节点后展开详情栏。
 */
import { useMemo, useState, useEffect, useCallback, useRef, type ReactNode  } from 'react';
import {
  Plus, ChevronsDownUp, ChevronsUpDown, Archive, Sparkles, Undo2, Redo2, Search, X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import type { ChatSession } from '@/types/chat';
import type { StoryTree as StoryTreeT, StoryNode } from '@/types/story-tree';
import {
  addNode, removeNode, updateNode, moveNode, toForest, findById, childrenOf,
  collectSubtreeIds, searchNodes,
} from '@/lib/story-tree-model';
import { saveStoryTree } from '@/lib/story-tree-db';
import { StoryTreeView, type DropZone } from '@/components/story-tree/StoryTreeView';
import { StoryMindmap } from '@/components/story-tree/StoryMindmap';
import { StoryCardView } from '@/components/story-tree/StoryCardView';
import { StoryTimeline } from '@/components/story-tree/StoryTimeline';
import { StoryNodeEditor } from '@/components/story-tree/StoryNodeEditor';
import { AIFillDialog } from '@/components/story-tree/AIFillDialog';
import { toast } from '@/hooks/use-toast';

const UNDO_LIMIT = 50;

interface TreeWorkbenchProps {
  tree: StoryTreeT;
  session: ChatSession | null;
  onChanged: () => void;
  onJumpToFloor?: (floor: number) => void;
  renderHeader?: (props: { title: string; onTitleChange: (value: string) => void }) => ReactNode;
}

export function TreeWorkbench({ tree, session, onChanged, onJumpToFloor, renderHeader }: TreeWorkbenchProps) {
  useI18n();
  const [nodes, setNodes] = useState<StoryNode[]>(tree.nodes);
  const [treeTitle, setTreeTitle] = useState(tree.title);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [showArchived, setShowArchived] = useState(false);
  const [aiFillOpen, setAiFillOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [viewMode, setViewMode] = useState<'tree' | 'mindmap' | 'cards' | 'timeline'>('tree');
  const fullRowView = viewMode === 'mindmap' || viewMode === 'timeline';

  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestRef = useRef({
    nodes: tree.nodes,
    title: tree.title,
    dirty: false,
    revision: 0,
    inFlightRevision: 0,
    savedRevision: 0,
  });

  const undoStack = useRef<StoryNode[][]>([]);
  const redoStack = useRef<StoryNode[][]>([]);
  const [, forceUpdate] = useState(0);
  const pushHistory = (prev: StoryNode[]) => {
    undoStack.current.push(prev);
    if (undoStack.current.length > UNDO_LIMIT) undoStack.current.shift();
    redoStack.current = [];
  };

  const buildItem = useCallback((nextNodes: StoryNode[], nextTitle: string): StoryTreeT => ({
    ...tree,
    title: nextTitle || tr("未命名故事树"),
    nodes: nextNodes,
    updatedAt: Date.now(),
  }), [tree]);
  const buildItemRef = useRef(buildItem);
  buildItemRef.current = buildItem;
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;

  const scheduleSave = useCallback((nextNodes: StoryNode[], nextTitle: string) => {
    const revision = latestRef.current.revision + 1;
    latestRef.current = {
      ...latestRef.current,
      nodes: nextNodes,
      title: nextTitle,
      dirty: true,
      revision,
    };
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(async () => {
      saveTimer.current = null;
      if (revision > latestRef.current.inFlightRevision) {
        latestRef.current.inFlightRevision = revision;
      }
      try {
        await saveStoryTree(buildItemRef.current(nextNodes, nextTitle));
        if (revision > latestRef.current.savedRevision) {
          latestRef.current.savedRevision = revision;
        }
        if (latestRef.current.revision === revision) {
          latestRef.current.dirty = false;
        }
        onChangedRef.current();
      } catch (error) {
        if (latestRef.current.inFlightRevision === revision) {
          latestRef.current.inFlightRevision = latestRef.current.savedRevision;
        }
        if (latestRef.current.savedRevision < latestRef.current.revision) {
          latestRef.current.dirty = true;
        }
        toast({
          title: tr("故事树自动保存未成功"),
          description: error instanceof Error ? error.message : tr("请检查文件库目录是否可写，稍后继续编辑会自动重试"),
          variant: 'destructive',
        });
      }
    }, 600);
  }, []);

  useEffect(() => () => {
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    const { nodes: n, title: t, dirty, revision, savedRevision, inFlightRevision } = latestRef.current;
    if ((dirty || savedRevision < revision) && inFlightRevision < revision) {
      latestRef.current.inFlightRevision = revision;
      saveStoryTree(buildItemRef.current(n, t))
        .then(() => {
          if (revision > latestRef.current.savedRevision) {
            latestRef.current.savedRevision = revision;
          }
          if (latestRef.current.revision === revision) {
            latestRef.current.dirty = false;
          }
          onChangedRef.current();
        })
        .catch((error: unknown) => {
          if (latestRef.current.inFlightRevision === revision) {
            latestRef.current.inFlightRevision = latestRef.current.savedRevision;
          }
          toast({
            title: tr("离开页面时故事树保存未成功"),
            description: error instanceof Error ? error.message : tr("请重新打开故事树检查最新改动"),
            variant: 'destructive',
          });
        });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const applyNodes = (next: StoryNode[]) => {
    setNodes(next);
    scheduleSave(next, latestRef.current.title);
  };

  const handleTitleChange = (v: string) => {
    setTreeTitle(v);
    scheduleSave(latestRef.current.nodes, v);
  };

  const handleAddRoot = () => {
    const { nodes: next, node } = addNode(nodes, null, { title: tr("新节点") });
    pushHistory(nodes);
    applyNodes(next);
    setSelectedId(node.id);
  };
  const handleAddChild = (parentId: string) => {
    const { nodes: next, node } = addNode(nodes, parentId, { title: tr("新节点") });
    pushHistory(nodes);
    applyNodes(next);
    setCollapsed((c) => { const n = new Set(c); n.delete(parentId); return n; });
    setSelectedId(node.id);
  };
  const handleUpdateNode = (patch: Partial<StoryNode>) => {
    if (!selectedId) return;
    applyNodes(updateNode(nodes, selectedId, patch));
  };

  const [deleteNodeOpen, setDeleteNodeOpen] = useState(false);
  const deleteTargetCount = useMemo(
    () => (selectedId && deleteNodeOpen ? collectSubtreeIds(nodes, selectedId).length : 0),
    [selectedId, deleteNodeOpen, nodes],
  );
  const handleDeleteNode = () => {
    if (!selectedId) return;
    pushHistory(nodes);
    applyNodes(removeNode(nodes, selectedId));
    setSelectedId(null);
    setDeleteNodeOpen(false);
  };
  const handleArchiveInstead = () => {
    if (!selectedId) return;
    pushHistory(nodes);
    applyNodes(updateNode(nodes, selectedId, { archived: true }));
    setDeleteNodeOpen(false);
  };

  const handleMove = (draggedId: string, targetId: string | null, zone: DropZone) => {
    let next: StoryNode[];
    if (targetId === null) {
      next = moveNode(nodes, draggedId, null, childrenOf(nodes, null).length);
    } else if (zone === 'inside') {
      next = moveNode(nodes, draggedId, targetId, childrenOf(nodes, targetId).length);
    } else {
      const target = findById(nodes, targetId);
      if (!target) return;
      const sibs = childrenOf(nodes, target.parentId).filter((n) => n.id !== draggedId);
      const base = sibs.findIndex((s) => s.id === targetId);
      if (base < 0) return;
      next = moveNode(nodes, draggedId, target.parentId, zone === 'before' ? base : base + 1);
    }
    if (next === nodes) return;
    pushHistory(nodes);
    applyNodes(next);
  };
  const toggleCollapse = (id: string) => {
    setCollapsed((c) => { const n = new Set(c); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  };

  const undo = useCallback(() => {
    const prev = undoStack.current.pop();
    if (!prev) return;
    redoStack.current.push(nodes);
    setNodes(prev);
    scheduleSave(prev, treeTitle);
    forceUpdate((n) => n + 1);
  }, [nodes, treeTitle, scheduleSave]);
  const redo = useCallback(() => {
    const next = redoStack.current.pop();
    if (!next) return;
    undoStack.current.push(nodes);
    setNodes(next);
    scheduleSave(next, treeTitle);
    forceUpdate((n) => n + 1);
  }, [nodes, treeTitle, scheduleSave]);
  const canUndo = undoStack.current.length > 0;
  const canRedo = redoStack.current.length > 0;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      if (!(e.ctrlKey || e.metaKey)) return;
      const k = e.key.toLowerCase();
      if (k === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); }
      else if (k === 'y') { e.preventDefault(); redo(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [undo, redo]);

  const forest = useMemo(() => toForest(nodes, showArchived), [nodes, showArchived]);
  const selectedNode = selectedId ? findById(nodes, selectedId) : undefined;
  const archivedCount = nodes.filter((n) => n.archived).length;

  const searchResult = useMemo(() => searchNodes(nodes, query), [nodes, query]);
  const effectiveCollapsed = useMemo(() => {
    if (!searchResult) return collapsed;
    const n = new Set(collapsed);
    searchResult.expandIds.forEach((id) => n.delete(id));
    return n;
  }, [collapsed, searchResult]);

  const collapseAll = () => setCollapsed(new Set(nodes.filter((n) => childrenOf(nodes, n.id).length).map((n) => n.id)));
  const expandAll = () => setCollapsed(new Set());

  return (
    <div className="space-y-4">
      {renderHeader ? renderHeader({ title: treeTitle, onTitleChange: handleTitleChange }) : (
        <Input
          value={treeTitle}
          onChange={(e) => handleTitleChange(e.target.value)}
          placeholder={tr("故事树名称")}
        />
      )}

      <div className="flex flex-wrap gap-4 items-start">
        <Card className="min-w-0" style={{ flex: fullRowView || !selectedNode ? '1 1 100%' : '2 1 280px' }}>
          <CardContent className="p-3 space-y-2 min-h-[60vh]">
            <div className="flex items-center gap-1 flex-wrap">
              <Button variant="outline" size="sm" className="gap-1" onClick={handleAddRoot}>
                <Plus className="w-3.5 h-3.5" />{tr("根节点")}</Button>
              {session && (
                <Button variant="outline" size="sm" className="gap-1" onClick={() => setAiFillOpen(true)}>
                  <Sparkles className="w-3.5 h-3.5" />{tr("AI 生成")}</Button>
              )}
              <Button variant="ghost" size="icon" aria-label={tr("撤销")} title={tr("撤销 (Ctrl+Z)")} onClick={undo} disabled={!canUndo}>
                <Undo2 className="w-4 h-4" />
              </Button>
              <Button variant="ghost" size="icon" aria-label={tr("重做")} title={tr("重做 (Ctrl+Shift+Z)")} onClick={redo} disabled={!canRedo}>
                <Redo2 className="w-4 h-4" />
              </Button>
              <Select value={viewMode} onValueChange={(v) => setViewMode(v as typeof viewMode)}>
                <SelectTrigger aria-label={tr("切换故事树视图")} className="h-7 w-[92px] text-xs" title={tr("切换视图")}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="tree">{tr("树视图")}</SelectItem>
                  <SelectItem value="mindmap">{tr("导图")}</SelectItem>
                  <SelectItem value="cards">{tr("卡片")}</SelectItem>
                  <SelectItem value="timeline">{tr("时间轴")}</SelectItem>
                </SelectContent>
              </Select>
              {viewMode === 'tree' && (
                <>
                  <Button variant="ghost" size="icon" aria-label={tr("全部展开")} title={tr("全部展开")} onClick={expandAll}>
                    <ChevronsUpDown className="w-4 h-4" />
                  </Button>
                  <Button variant="ghost" size="icon" aria-label={tr("全部折叠")} title={tr("全部折叠")} onClick={collapseAll}>
                    <ChevronsDownUp className="w-4 h-4" />
                  </Button>
                </>
              )}
              {!selectedNode && nodes.length > 0 && (
                <span className="ml-2 text-xs text-muted-foreground hidden sm:inline">{tr("点击任意节点可在右侧展开编辑")}</span>
              )}
              {archivedCount > 0 && (
                <Button
                  variant={showArchived ? 'default' : 'ghost'}
                  size="sm"
                  className="gap-1 ml-auto"
                  onClick={() => setShowArchived((s) => !s)}
                >
                  <Archive className="w-3.5 h-3.5" />{tr("归档 ")}{archivedCount}
                </Button>
              )}
            </div>

            {nodes.length > 0 && (
              <div className="relative">
                <Search className="absolute left-2 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-muted-foreground" />
                <Input
                  size="sm"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={tr("搜索标题 / 提示 / 正文 / 标签")}
                  className="pl-7 pr-7 text-xs"
                />
                {query && (
                  <button
                    type="button"
                    aria-label={tr("清空搜索")}
                    title={tr("清空搜索")}
                    className="tap-target inline-flex items-center justify-center absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                    onClick={() => setQuery('')}
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            )}
            {searchResult && (
              <p className="text-xs text-muted-foreground">{tr("命中 ")}{searchResult.hitIds.size}{tr(" 个节点")}</p>
            )}

            {nodes.length === 0 ? (
              <p className="text-sm text-muted-foreground py-8 text-center">{tr("空树。点「根节点」手动添加，或用「AI 生成」从聊天楼层提炼事实。")}</p>
            ) : viewMode === 'mindmap' ? (
              <StoryMindmap forest={forest} selectedId={selectedId} onSelect={setSelectedId} title={treeTitle} />
            ) : viewMode === 'cards' ? (
              <StoryCardView
                nodes={nodes}
                selectedId={selectedId}
                hitIds={searchResult ? searchResult.hitIds : null}
                onSelect={setSelectedId}
              />
            ) : viewMode === 'timeline' ? (
              <div className="max-w-3xl mx-auto">
                <StoryTimeline
                  nodes={nodes}
                  selectedId={selectedId}
                  hitIds={searchResult ? searchResult.hitIds : null}
                  onSelect={setSelectedId}
                />
              </div>
            ) : (
              <StoryTreeView
                forest={forest}
                selectedId={selectedId}
                collapsed={effectiveCollapsed}
                showArchived={showArchived}
                hitIds={searchResult ? searchResult.hitIds : null}
                onSelect={setSelectedId}
                onToggleCollapse={toggleCollapse}
                onAddChild={handleAddChild}
                onMove={handleMove}
              />
            )}
          </CardContent>
        </Card>

        {selectedNode && (
          <div
            className={fullRowView ? 'min-w-0' : 'min-w-0 sm:sticky sm:top-4'}
            style={{ flex: fullRowView ? '1 1 100%' : '3 1 300px' }}
          >
            <Card>
              <CardContent className="p-4">
                <StoryNodeEditor
                  key={selectedNode.id}
                  node={selectedNode}
                  onChange={handleUpdateNode}
                  onDelete={() => setDeleteNodeOpen(true)}
                  onClose={() => setSelectedId(null)}
                  onJumpToFloor={onJumpToFloor}
                />
              </CardContent>
            </Card>
          </div>
        )}
      </div>

      <AlertDialog open={deleteNodeOpen} onOpenChange={setDeleteNodeOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{tr("删除这个节点？")}</AlertDialogTitle>
            <AlertDialogDescription>{tr("将永久删除该节点")}{deleteTargetCount > 1 ? tr("及其 {{v0}} 个子节点", { v0: deleteTargetCount - 1 }) : ''}{tr("。 建议改用「归档」——软删除、随时可在归档区恢复。")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="gap-2 sm:gap-2">
            <AlertDialogCancel autoFocus>{tr("取消")}</AlertDialogCancel>
            <Button variant="outline" onClick={handleArchiveInstead}>
              <Archive className="w-4 h-4 mr-1.5" />{tr("改为归档")}</Button>
            <AlertDialogAction className="bg-destructive text-destructive-foreground hover:bg-destructive/90" onClick={handleDeleteNode}>{tr("确认删除")}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {session && (
        <AIFillDialog
          key={`${tree.id}/${tree.bookId}/${tree.branchId ?? ''}`}
          storyId={tree.bookId} branchId={tree.branchId ?? null} treeId={tree.id}
          open={aiFillOpen}
          onOpenChange={setAiFillOpen}
          session={session}
          nodes={nodes}
          onApply={(next) => { pushHistory(nodes); applyNodes(next); }}
        />
      )}
    </div>
  );
}
