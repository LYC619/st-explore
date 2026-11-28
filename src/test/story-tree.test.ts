import { describe, expect, it } from 'vitest';
import {
  findById, childrenOf, collectSubtreeIds, addNode, removeNode,
  updateNode, moveNode, toForest, buildOutline, nodePath, searchNodes,
} from '@/lib/story-tree-model';
import { storyTreeToJSON, parseStoryTreeJSON } from '@/lib/story-tree-io';
import { buildScopedTreeRequest } from '@/lib/story-tree-context';
import { svgToString } from '@/lib/svg-export';
import { estimateTokens } from '@/lib/preset-parser';
import { DEFAULT_ENTRY } from '@/types/worldbook';
import type { StoryNode, StoryTree } from '@/types/story-tree';
import type { SummaryItem } from '@/types/summary';

function fixture(): StoryNode[] {
  const mk = (id: string, parentId: string | null, title: string, order: number): StoryNode => ({
    id, parentId, title, hint: '', content: '', tags: [], pinned: false, archived: false, order,
  });
  return [
    mk('A', null, '角色', 0),
    mk('A1', 'A', '爱丽丝', 0),
    mk('A2', 'A', '鲍勃', 1),
    mk('B', null, '事件', 1),
  ];
}

describe('story-tree-model 查询、增删改与移动', () => {
  it('findById / childrenOf / collectSubtreeIds', () => {
    const n = fixture();
    expect(findById(n, 'A1')?.title).toBe('爱丽丝');
    expect(childrenOf(n, 'A').map((c) => c.id)).toEqual(['A1', 'A2']);
    expect(childrenOf(n, null).map((c) => c.id)).toEqual(['A', 'B']);
    expect(collectSubtreeIds(fixture(), 'A').sort()).toEqual(['A', 'A1', 'A2']);
  });

  it('addNode 追加末尾、removeNode 级联删后代、updateNode 改字段不动结构', () => {
    const { nodes, node } = addNode(fixture(), 'A', { title: '卡萝' });
    expect(node.parentId).toBe('A');
    expect(node.order).toBe(2);
    expect(childrenOf(nodes, 'A').map((c) => c.title)).toEqual(['爱丽丝', '鲍勃', '卡萝']);

    expect(removeNode(fixture(), 'A').map((n) => n.id)).toEqual(['B']);

    const updated = updateNode(fixture(), 'A1', { content: '主角', pinned: true });
    expect(findById(updated, 'A1')).toMatchObject({ content: '主角', pinned: true, parentId: 'A' });
  });

  it('moveNode 支持换父、防环保护与同级重排', () => {
    const moved = moveNode(fixture(), 'A2', 'B', 0);
    expect(findById(moved, 'A2')?.parentId).toBe('B');
    expect(childrenOf(moved, 'B').map((c) => c.id)).toEqual(['A2']);
    expect(childrenOf(moved, 'A').map((c) => c.id)).toEqual(['A1']);

    const before = fixture();
    expect(moveNode(before, 'A', 'A1', 0)).toBe(before);

    expect(childrenOf(moveNode(fixture(), 'A2', 'A', 0), 'A').map((c) => c.id)).toEqual(['A2', 'A1']);
  });
});

describe('story-tree-model 转换、大纲与搜索', () => {
  it('toForest / buildOutline / nodePath 支持归档过滤', () => {
    const forest = toForest(fixture());
    expect(forest.map((r) => r.id)).toEqual(['A', 'B']);
    expect(forest[0].children.map((c) => c.id)).toEqual(['A1', 'A2']);

    const withArchived = updateNode(fixture(), 'A1', { archived: true });
    expect(toForest(withArchived, false)[0].children.map((c) => c.id)).toEqual(['A2']);

    const outline = buildOutline(updateNode(fixture(), 'A', { hint: '登场人物' }));
    expect(outline).toContain('- 角色 | 登场人物');
    expect(outline).toContain('  - 爱丽丝');
    expect(outline).toContain('  - 鲍勃');
    expect(outline).toContain('- 事件');
    expect(buildOutline(updateNode(fixture(), 'A2', { archived: true }))).not.toContain('鲍勃');
    expect(nodePath(fixture(), 'A1')).toBe('角色/爱丽丝');
  });

  it('searchNodes 命中标题/正文/标签并收集祖先路径', () => {
    expect(searchNodes(fixture(), '')).toBeNull();
    expect(searchNodes(fixture(), '   ')).toBeNull();

    let n = fixture();
    n = updateNode(n, 'A1', { content: '药剂师，来自 River Valley' });
    n = updateNode(n, 'A2', { tags: ['铁匠'] });
    expect([...searchNodes(n, '爱丽丝')!.hitIds]).toEqual(['A1']);
    expect([...searchNodes(n, 'river')!.hitIds]).toEqual(['A1']);
    expect([...searchNodes(n, '铁匠')!.hitIds]).toEqual(['A2']);

    const { nodes } = addNode(fixture(), 'A1', { title: '童年经历' });
    const r = searchNodes(nodes, '童年')!;
    expect(r.hitIds.size).toBe(1);
    expect(r.expandIds.has('A1')).toBe(true);
    expect(r.expandIds.has('A')).toBe(true);
    expect(r.expandIds.has('B')).toBe(false);
  });
});

describe('story-tree-io JSON 往返与节点类型系统', () => {
  it('round-trips JSON, rejects malformed input, sanitizes orphans/defaults, and validates node types', () => {
    const mkTree = (): StoryTree => ({ id: 't1', bookId: null, bookTitle: '书', title: '我的树', nodes: fixture(), createdAt: 1, updatedAt: 2 });
    const parsed = parseStoryTreeJSON(storyTreeToJSON(mkTree()));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.title).toBe('我的树');
      expect(parsed.nodes).toHaveLength(4);
      expect(parsed.nodes.find((n) => n.id === 'A1')?.parentId).toBe('A');
    }

    expect(parseStoryTreeJSON('not json').ok).toBe(false);
    expect(parseStoryTreeJSON('{"title":"x"}').ok).toBe(false);
    expect(parseStoryTreeJSON(JSON.stringify({ title: 'x', nodes: [{ id: 'a', title: '1' }, { id: 'a', title: '2' }] })).ok).toBe(false);

    const fallback = parseStoryTreeJSON(JSON.stringify({ nodes: [{ id: 'a', title: '甲', parentId: 'ghost', tags: ['x', 1] }] }));
    expect(fallback.ok).toBe(true);
    if (fallback.ok) {
      expect(fallback.nodes[0]).toMatchObject({ parentId: null, tags: ['x'], hint: '', archived: false, order: 0 });
      expect(fallback.title).toBe('导入的故事树');
    }

    const typed = parseStoryTreeJSON(JSON.stringify({ nodes: [{ id: 'a', title: '甲', type: 'character' }, { id: 'b', title: '乙', type: 'dragon' }] }));
    expect(typed.ok).toBe(true);
    if (typed.ok) {
      expect(typed.nodes[0].type).toBe('character');
      expect(typed.nodes[1].type).toBeUndefined();
    }
    expect(addNode([], null, { title: 'x', type: 'event' }).node.type).toBe('event');
    expect(addNode([], null, { title: 'y' }).node.type).toBeUndefined();
  });
});

describe('story-tree context assembly & SVG export', () => {
  it('assembles scoped references, worldbook and processed input without mutating source', () => {
    const session = { id: 's', title: '故事', character: { name: 'c' }, user: { name: 'u' }, createdAt: 1, messages: [{ id: 'm', role: 'assistant' as const, content: '事实 foo' }] };
    const records = ['main', 'branch', 'foreign'].map((id): SummaryItem => ({
      id, title: id, bookId: id === 'foreign' ? 'other' : 'story', bookTitle: '故事', branchId: id === 'branch' ? 'b' : undefined,
      kind: id === 'branch' ? 'diary' : 'volume', diaryOwner: '乔伊', content: `${id}参考`, floorStart: 0, floorEnd: 0, createdAt: 1, updatedAt: 1,
    }));

    const result = buildScopedTreeRequest({
      storyId: 'story',
      branchId: null,
      session,
      nodes: [],
      floorStart: 0,
      floorEnd: 0,
      references: records,
      processed: true,
      regexRules: [{ id: 'r', name: '清理', findRegex: 'foo', replaceString: 'bar', placement: ['all'], disabled: false }],
      worldbook: { entries: { 0: { ...DEFAULT_ENTRY, uid: 0, enabled: true, constant: true, content: '世界设定' } } },
    });
    const text = result.messages.map((message) => message.content).join('\n');
    expect(text).toContain('事实 bar');
    expect(text).toContain('世界设定');
    expect(text).toContain('main参考');
    expect(text).not.toContain('branch参考');
    expect(text).not.toContain('foreign参考');
    expect(text).toContain('JSON');
    expect(session.messages[0].content).toBe('事实 foo');
    expect(result.tokenEstimate).toBeGreaterThanOrEqual(estimateTokens(result.messages[0].content));

    const explicit = buildScopedTreeRequest({ storyId: 'story', branchId: null, session, nodes: [], floorStart: 0, floorEnd: 0, references: records, allowCrossBranch: true });
    expect(explicit.messages.map((message) => message.content).join('\n')).toContain('乔伊');
  });

  it('svgToString 补 xmlns 与内联字体并保留内容', () => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg') as SVGSVGElement;
    const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    rect.setAttribute('fill', '#fff');
    svg.appendChild(rect);
    const out = svgToString(svg);
    expect(out).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(out).toContain('font-family');
    expect(out).toContain('<rect');
    expect(out).toContain('#fff');
  });
});
