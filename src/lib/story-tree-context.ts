import { getBuiltinPrompt } from '@/lib/builtin-prompts';
import { buildSummaryMessages, type SummaryEngineInput } from '@/lib/summary-engine';
import { buildTreeFillMessages } from '@/lib/story-tree-ai';
import { estimateTokens } from '@/lib/preset-parser';
import { applyRegexRules, getMessageDepths } from '@/lib/regex-processor';
import type { SummaryItem } from '@/types/summary';
import type { StoryNode } from '@/types/story-tree';
import type { RegexRule } from '@/types/chat';

export function buildScopedTreeRequest(input: Omit<SummaryEngineInput, 'template'> & {
  storyId: string | null; branchId: string | null; nodes: StoryNode[]; references?: SummaryItem[];
  allowCrossBranch?: boolean; processed?: boolean; regexRules?: RegexRule[]; instruction?: string; systemPrompt?: string;
}) {
  const references = (input.references ?? []).filter(record => record.bookId === input.storyId
    && (input.allowCrossBranch || (record.branchId ?? null) === input.branchId));
  const depths = getMessageDepths(input.session.messages);
  const session = input.processed ? { ...input.session, messages: input.session.messages.map(message => ({ ...message,
    content: applyRegexRules(message.content, input.regexRules ?? [], message.role === 'user', depths.get(message.id)) })) } : input.session;
  const skeleton = buildTreeFillMessages(input.nodes, getBuiltinPrompt('tree.history'), input.instruction, input.systemPrompt);
  const refText = references.map(record => `【参考${record.kind === 'diary' ? `日记 · 人物视角：${record.diaryOwner || record.genParams?.diaryOwner || '未指定'}` : '总结'} · ${record.title}】\n${record.content}`).join('\n\n');
  const built = buildSummaryMessages({ ...input, session, priorSummaries: [],
    template: `${skeleton[1].content}\n\n【参考成果（仅作参考，以正文核对事实）】\n${refText || '无'}\n\n严格按系统要求输出 JSON ops，不要输出正文或解释。` });
  // 剥离 RP 预设可能附带的末尾正文预填（assistant_prefill），避免破坏 JSON ops 结构化输出
  const bodyMessages = [...built.messages];
  while (bodyMessages.length > 0 && bodyMessages[bodyMessages.length - 1].role === 'assistant') {
    bodyMessages.pop();
  }
  const messages = [skeleton[0], ...bodyMessages];
  return { ...built, messages, tokenEstimate: messages.reduce((sum, message) => sum + estimateTokens(message.content) + 4, 2) };
}
