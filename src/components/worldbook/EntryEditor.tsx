import { tr } from '@/lib/i18n';
import { useI18n } from '@/lib/i18n/react';
import { useEffect, useState } from 'react';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Switch } from '@/components/ui/switch';
import { Slider } from '@/components/ui/slider';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { ChevronDown, X, Maximize2 } from 'lucide-react';
import type { WorldBookEntry } from '@/types/worldbook';
import { POSITION_LABELS, SELECTIVE_LOGIC_LABELS, ROLE_LABELS } from '@/types/worldbook';
import { estimateTokens } from '@/lib/preset-parser';
import { AIRewriteContent } from '@/components/worldbook/AIRewriteContent';

interface Props {
  entry: WorldBookEntry;
  onChange: (updated: WorldBookEntry) => void;
  usedUids?: number[];
}

function TagInput({ tags, onChange, dashed = false, placeholder = '' }: {
  tags: string[];
  onChange: (tags: string[]) => void;
  dashed?: boolean;
  placeholder?: string;
}) {
  useI18n();
  const [input, setInput] = useState('');
  const [bulkMode, setBulkMode] = useState(false);
  const [bulkText, setBulkText] = useState('');

  const addTags = (raw: string) => {
    const newTags = raw.split(/[,，]/).map(t => t.trim()).filter(t => t && !tags.includes(t));
    if (newTags.length) onChange([...tags, ...newTags]);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ',' || e.key === '，') {
      e.preventDefault();
      addTags(input);
      setInput('');
    }
  };

  const openBulk = () => {
    setBulkText(tags.join(', '));
    setBulkMode(true);
  };

  const applyBulk = () => {
    // 整体替换：逗号分隔、去空、去重、保序
    const next: string[] = [];
    for (const t of bulkText.split(/[,，]/).map(s => s.trim()).filter(Boolean)) {
      if (!next.includes(t)) next.push(t);
    }
    onChange(next);
    setBulkMode(false);
  };

  if (bulkMode) {
    return (
      <div className="space-y-1.5">
        <Textarea
          value={bulkText}
          onChange={(e) => setBulkText(e.target.value)}
          placeholder={tr("逗号分隔，整体替换（清空文本即删除全部关键词）")}
          className="text-sm min-h-[70px]"
          autoFocus
        />
        <div className="flex items-center gap-2">
          <Button size="sm" className="text-xs" onClick={applyBulk}>{tr("应用")}</Button>
          <Button size="sm" variant="ghost" className="text-xs" onClick={() => setBulkMode(false)}>{tr("取消")}</Button>
          <span className="text-xs text-muted-foreground">{tr("编辑 / 删除多个后整体替换")}</span>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap gap-1 items-center">
        {tags.map((t, i) => (
          <Badge
            key={i}
            variant={dashed ? 'outline' : 'secondary'}
            className={`text-xs gap-1 font-normal ${dashed ? 'border-dashed' : ''}`}
            aria-hidden={false}
          >
            <span>{t}</span>
            <button
              type="button"
              aria-label={tr("移除关键词 {{v0}}", { v0: t })}
              onClick={() => onChange(tags.filter((_, idx) => idx !== i))}
              className="tap-target inline-flex items-center justify-center rounded-sm hover:text-destructive"
            >
              <X className="w-3 h-3" />
            </button>
          </Badge>


        ))}
        {tags.length > 0 && (
          <button
            type="button"
            onClick={openBulk}
            className="text-xs text-muted-foreground hover:text-foreground underline decoration-dotted ml-0.5"
            title={tr("批量编辑：文本框内逗号分隔，整体替换")}
          >{tr("批量编辑")}</button>
        )}
      </div>
      <Input
        value={input}
        onChange={(e) => setInput(e.target.value)}
        onKeyDown={handleKeyDown}
        onBlur={() => { if (input.trim()) { addTags(input); setInput(''); } }}
        placeholder={placeholder}
        className="text-sm"
      />
    </div>
  );
}

export function EntryEditor({ entry, onChange, usedUids = [] }: Props) {
  useI18n();
  const [contentExpanded, setContentExpanded] = useState(false);
  const [uidDraft, setUidDraft] = useState(String(entry.uid));
  useEffect(() => setUidDraft(String(entry.uid)), [entry.uid]);
  const nextUid = Number(uidDraft);
  const uidError = !uidDraft.trim() || !Number.isSafeInteger(nextUid) || nextUid < 0
    ? tr("UID 必须是非负安全整数")
    : nextUid !== entry.uid && usedUids.includes(nextUid) ? tr("UID {{v0}} 已被占用", { v0: nextUid }) : '';
  const update = <K extends keyof WorldBookEntry>(key: K, value: WorldBookEntry[K]) => {
    onChange({ ...entry, [key]: value });
  };

  return (
    <div className="space-y-4 p-4 overflow-y-auto">
      <h3 className="font-semibold text-base text-foreground">{tr("编辑条目")}</h3>

      <div className="space-y-1">
        <Label htmlFor="entry-uid">UID</Label>
        <div className="flex gap-2">
          <Input id="entry-uid" inputMode="numeric" value={uidDraft} aria-invalid={!!uidError}
            onChange={event => setUidDraft(event.target.value)}
            onBlur={() => { if (!uidError && nextUid !== entry.uid) update('uid', nextUid); }}
            onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing && !uidError && nextUid !== entry.uid) update('uid', nextUid); }} />
        </div>
        {uidError && <p role="alert" className="text-xs text-destructive">{uidError}</p>}
      </div>

      {/* Title */}
      <div className="space-y-1">
        <Label>{tr("标题 / Memo")}</Label>
        <Input value={entry.comment} onChange={(e) => update('comment', e.target.value)} />
      </div>

      {/* Enabled */}
      <div className="flex items-center gap-2">
        <Label>{tr("启用")}</Label>
        <Switch checked={entry.enabled} onCheckedChange={(v) => update('enabled', v)} />
      </div>

      {/* Strategy — single atomic update */}
      <div className="space-y-1">
        <Label>{tr("策略")}</Label>
        <div className="flex gap-2">
          <label className="flex items-center gap-1 text-sm">
            <input type="radio" checked={!entry.constant && !entry.vectorized}
              onChange={() => onChange({ ...entry, constant: false, vectorized: false })} />{tr("🟢 关键词")}</label>
          <label className="flex items-center gap-1 text-sm">
            <input type="radio" checked={entry.constant}
              onChange={() => onChange({ ...entry, constant: true, vectorized: false })} />{tr("🔵 常驻")}</label>
          <label className="flex items-center gap-1 text-sm">
            <input type="radio" checked={entry.vectorized}
              onChange={() => onChange({ ...entry, vectorized: true, constant: false })} />{tr("🔗 向量")}</label>
        </div>
      </div>

      {/* Keywords */}
      <div className="space-y-1">
        <Label>{tr("关键词 (Key)")}</Label>
        <TagInput tags={entry.key} onChange={(t) => update('key', t)} placeholder={tr("逗号分隔或回车添加")} />
      </div>

      {/* Secondary keywords */}
      <div className="space-y-1">
        <Label>{tr("可选过滤词 (Optional Filter)")}</Label>
        <TagInput tags={entry.keysecondary} onChange={(t) => update('keysecondary', t)} dashed placeholder={tr("可选过滤词")} />
        <Select value={String(entry.selectiveLogic)} onValueChange={(v) => update('selectiveLogic', Number(v))}>
          <SelectTrigger className="h-8 w-40 text-sm">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {Object.entries(SELECTIVE_LOGIC_LABELS).map(([k, v]) => (
              <SelectItem key={k} value={k}>{v}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {/* Content */}
      <div className="space-y-1">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Label>{tr("内容 (Content)")}</Label>
            <span className="text-[11px] text-muted-foreground" title={tr("粗略估算（CJK≈1字1token），仅供预算参考")}>
              {tr("{{v0}} 字 · ≈{{v1}} tokens", { v0: entry.content.length, v1: estimateTokens(entry.content) })}
            </span>
          </div>
          <div className="flex items-center gap-1">
            <AIRewriteContent content={entry.content} onResult={(text) => update('content', text)} compact />
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="px-2 text-xs text-muted-foreground hover:text-foreground"
              onClick={() => setContentExpanded(true)}
              title={tr("放大编辑")}
            >
              <Maximize2 className="w-3.5 h-3.5 mr-1" />{tr(" 放大")}</Button>
          </div>
        </div>
        <Textarea value={entry.content} onChange={(e) => update('content', e.target.value)} rows={8} className="text-sm" />
      </div>

      {/* 放大编辑内容弹窗。宽度加行内样式兜底：个别环境（Edge 实测）下 !max-w 类规则不生效，
          弹窗缩回 shadcn 底座的 max-w-lg(512px) 小窗；行内样式不依赖类规则存活，稳压 max-w-lg */}
      <Dialog open={contentExpanded} onOpenChange={setContentExpanded}>
        <DialogContent
          className="!max-w-[min(110rem,94vw)] h-[85vh] flex flex-col"
          style={{ maxWidth: 'min(110rem, 94vw)' }}
        >
          <DialogHeader className="shrink-0">
            <DialogTitle className="text-base flex items-center justify-between gap-2 pr-8">
              <span>{tr("编辑内容")}{entry.comment ? ` — ${entry.comment}` : ''}</span>
              <AIRewriteContent content={entry.content} onResult={(text) => update('content', text)} />
            </DialogTitle>
          </DialogHeader>
          <Textarea
            value={entry.content}
            onChange={(e) => update('content', e.target.value)}
            className="text-sm font-mono flex-1 min-h-0 resize-none leading-relaxed"
            placeholder={tr("在此自由编辑条目内容...")}
            autoFocus
          />
          <div className="flex justify-end shrink-0">
            <Button size="sm" onClick={() => setContentExpanded(false)}>{tr("完成")}</Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* Position */}
      <div className="space-y-1">
        <Label>{tr("插入位置")}</Label>
        <Select value={String(entry.position)} onValueChange={(v) => update('position', Number(v))}>
          <SelectTrigger className="h-8 text-sm">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {Object.entries(POSITION_LABELS).map(([k, v]) => (
              <SelectItem key={k} value={k}>{v}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {/* Depth & Role (only for @D) */}
      {entry.position === 6 && (
        <div className="flex gap-3">
          <div className="space-y-1 flex-1">
            <Label>{tr("深度 (Depth)")}</Label>
            <Input type="number" value={entry.depth} onChange={(e) => update('depth', Number(e.target.value))} />
          </div>
          <div className="space-y-1 flex-1">
            <Label>{tr("角色 (Role)")}</Label>
            <Select value={String(entry.role)} onValueChange={(v) => update('role', Number(v))}>
              <SelectTrigger className="h-8 text-sm">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {Object.entries(ROLE_LABELS).map(([k, v]) => (
                  <SelectItem key={k} value={k}>{v}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
      )}

      {/* Order */}
      <div className="space-y-1">
        <Label>Order</Label>
        <Input type="number" value={entry.order} onChange={(e) => update('order', Number(e.target.value))} />
      </div>

      {/* Probability */}
      <div className="space-y-1">
        <Label>{tr("触发概率: {{v0}}%", { v0: entry.probability })}</Label>
        <Slider value={[entry.probability]} min={0} max={100} step={1} onValueChange={([v]) => update('probability', v)} />
      </div>

      {/* Group */}
      <div className="space-y-1">
        <Label>Inclusion Group</Label>
        <Input value={entry.group} onChange={(e) => update('group', e.target.value)} placeholder={tr("分组名称")} />
      </div>

      {/* Advanced: Timing */}
      <Collapsible>
        <CollapsibleTrigger className="flex items-center gap-1 text-sm font-medium text-muted-foreground hover:text-foreground">
          <ChevronDown className="w-4 h-4" />{tr("高级：时效设置")}</CollapsibleTrigger>
        <CollapsibleContent className="space-y-3 pt-2">
          <div className="space-y-1">
            <Label>{tr("Sticky (轮次)")}</Label>
            <Input type="number" value={entry.sticky} onChange={(e) => update('sticky', Number(e.target.value))} />
          </div>
          <div className="space-y-1">
            <Label>{tr("Cooldown (轮次)")}</Label>
            <Input type="number" value={entry.cooldown} onChange={(e) => update('cooldown', Number(e.target.value))} />
          </div>
          <div className="space-y-1">
            <Label>{tr("Delay (轮次)")}</Label>
            <Input type="number" value={entry.delay} onChange={(e) => update('delay', Number(e.target.value))} />
          </div>
        </CollapsibleContent>
      </Collapsible>

      {/* Advanced: Recursion */}
      <Collapsible>
        <CollapsibleTrigger className="flex items-center gap-1 text-sm font-medium text-muted-foreground hover:text-foreground">
          <ChevronDown className="w-4 h-4" />{tr("高级：递归设置")}</CollapsibleTrigger>
        <CollapsibleContent className="space-y-3 pt-2">
          <div className="flex items-center justify-between">
            <Label className="text-sm">{tr("排除递归 (Exclude Recursion)")}</Label>
            <Switch checked={entry.excludeRecursion} onCheckedChange={(v) => update('excludeRecursion', v)} />
          </div>
          <div className="flex items-center justify-between">
            <Label className="text-sm">{tr("阻止后续递归 (Prevent Recursion)")}</Label>
            <Switch checked={entry.preventRecursion} onCheckedChange={(v) => update('preventRecursion', v)} />
          </div>
          <div className="flex items-center justify-between">
            <Label className="text-sm">{tr("延迟到递归时激活 (Delay Until Recursion)")}</Label>
            <Switch checked={entry.delayUntilRecursion} onCheckedChange={(v) => update('delayUntilRecursion', v)} />
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}
