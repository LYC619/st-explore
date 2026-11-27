/**
 * SillyTavern 聊天文件解析（JSONL / JSON）——纯函数，无 UI 依赖。
 * 自 ChatImporter.tsx 抽出（2.0 阶段0）：适配器边界上的入口之一，
 * 出口统一为 @/types/chat 的 ChatMessage/STMetadata。
 */
import type { ChatMessage, ChatSession, STMetadata, STRawMessage } from '@/types/chat';

/**
 * 解析 SillyTavern 的 send_date 为时间戳（毫秒）。ST 有两种字符串格式 JS 原生 Date 解析不了：
 *  1. "November 14, 2024 6:18am"        —— am/pm 紧贴小时，缺空格
 *  2. "2024-11-14 @06h 18m 30s 500ms"   —— @小时h 分m 秒s 毫秒ms
 * 解析失败返回 undefined（而非 NaN），避免显示出 Invalid Date。
 */
export function parseSTDate(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const s = value.trim();

  // 格式 2： "YYYY-M-D @HHh MMm SSs MMMms"
  const m2 = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})\s*@\s*(\d{1,2})h\s*(\d{1,2})m\s*(\d{1,2})s(?:\s*(\d{1,3})ms)?/i);
  if (m2) {
    const [, y, mo, d, h, mi, se, ms] = m2;
    const t = new Date(+y, +mo - 1, +d, +h, +mi, +se, ms ? +ms : 0).getTime();
    return Number.isFinite(t) ? t : undefined;
  }

  // 格式 1：给紧贴的 am/pm 补空格后交给原生 Date（"6:18am" -> "6:18 am"）
  const normalized = s.replace(/(\d)(am|pm)\b/i, '$1 $2');
  const t = new Date(normalized).getTime();
  return Number.isFinite(t) ? t : undefined;
}

/**
 * 区分「真·系统提示」和「被 Hide 的真实楼层」。
 * ST 的「Hide message」是把 is_system 置 true 持久化的（不是加 extra.hidden），
 * 与 /sys、/comment 等注入型系统消息共用 is_system 字段。
 */
export function isTrueSystemMessage(raw: {
  mes?: string; content?: string; message?: string;
  is_user?: unknown; name?: unknown; extra?: { type?: unknown } | null;
}): boolean {
  const content = raw.mes || raw.content || raw.message || '';
  if (!content) return true;
  if (raw.is_user == null && raw.name == null) return true;
  const type = raw.extra?.type;
  return type === 'narrator' || type === 'system';
}

export interface JsonlDiagnostics {
  nonEmptyLines: number;
  invalidLines: number;
}

/** 解析 ST 聊天 JSONL（首行元数据 + 每行一条消息）。坏行跳过不中断，并返回完整性诊断。 */
export function parseJsonl(content: string): {
  messages: ChatMessage[];
  metadata?: STMetadata;
  diagnostics: JsonlDiagnostics;
} {
  const lines = content.trim().split('\n');
  const messages: ChatMessage[] = [];
  let metadata: STMetadata | undefined;
  const diagnostics: JsonlDiagnostics = { nonEmptyLines: 0, invalidLines: 0 };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    diagnostics.nonEmptyLines++;
    try {
      const parsed = JSON.parse(line) as STRawMessage;
      if (i === 0 && ('user_name' in parsed || 'character_name' in parsed || 'chat_metadata' in parsed)) {
        metadata = parsed as STMetadata;
        continue;
      }
      if (parsed.is_system && isTrueSystemMessage(parsed)) continue;
      const messageContent = parsed.mes || parsed.content || parsed.message || '';
      if (!messageContent) continue;
      messages.push({
        id: crypto.randomUUID(),
        role: parsed.is_user ? 'user' : 'assistant',
        content: messageContent,
        name: parsed.name || (parsed.is_user ? 'User' : 'Character'),
        timestamp: parseSTDate(parsed.send_date),
        hidden: parsed.is_system === true,
        rawData: parsed,
      });
    } catch {
      diagnostics.invalidLines++;
      console.warn('Failed to parse JSONL line at index:', i);
    }
  }
  return { messages, metadata, diagnostics };
}

/**
 * 把会话序列化回 ST JSONL（首行元数据 + 每消息一行），与 parseJsonl 互逆。
 * 以 rawData 为基底保留 ST 扩展与候选池，但对说话人名称、发言角色、正文、当前激活候选与显隐状态做权威同步，
 * 避免编辑说话人、隐藏无 rawData 楼层或导入 JSON 后写回丢失。
 */
export function serializeChatJsonl(session: ChatSession): string {
  const metadata: STMetadata = session.rawMetadata ?? {
    user_name: session.user?.name || 'User',
    character_name: session.character?.name || 'Character',
  };
  const lines: string[] = [JSON.stringify(metadata)];
  for (const m of session.messages) {
    const isUser = m.role === 'user';
    const extraType = (m.rawData?.extra as { type?: unknown } | undefined)?.type;
    const isSpecialSystem = extraType === 'comment' || extraType === 'narrator';
    const resolvedName = m.name || (isUser ? session.user?.name || 'User' : session.character?.name || 'Character');
    const resolvedSendDate = m.rawData
      ? (m.rawData.send_date ?? m.timestamp)
      : (m.timestamp ?? session.createdAt ?? Date.now());
    const raw: STRawMessage = {
      ...(m.rawData ?? {}),
      name: resolvedName,
      is_user: isUser,
      ...(resolvedSendDate !== undefined ? { send_date: resolvedSendDate } : {}),
      mes: m.content,
    };
    if (!isSpecialSystem) {
      if (m.hidden === true || m.role === 'system') {
        raw.is_system = true;
      } else if (raw.is_system === true) {
        raw.is_system = false;
      }
    }
    if (Array.isArray(raw.swipes)) {
      const idx = typeof raw.swipe_id === 'number' && raw.swipe_id >= 0 ? raw.swipe_id : 0;
      if (idx < raw.swipes.length) {
        const nextSwipes = [...raw.swipes];
        nextSwipes[idx] = m.content;
        raw.swipes = nextSwipes;
      }
    }
    lines.push(JSON.stringify(raw));
  }
  return lines.join('\n');
}

/** 解析 ST 聊天 JSON（消息数组，或含 messages / chat 字段的对象）。 */
export function parseJson(content: string): { messages: ChatMessage[]; metadata?: STMetadata } {
  const data = JSON.parse(content);
  if (Array.isArray(data)) {
    const messages = data
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- ST 原始 JSON 字段随版本/插件变化，保持宽松以免丢字段
      .filter((item: any) => !(item.is_system && isTrueSystemMessage(item)))
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- 同上，rawData 需原样保留
      .map((item: any) => ({
        id: crypto.randomUUID(),
        role: (item.is_user || item.role === 'user' ? 'user' : 'assistant') as 'user' | 'assistant',
        content: item.mes || item.content || item.message || '',
        name: item.name || (item.is_user || item.role === 'user' ? 'User' : 'Character'),
        timestamp: parseSTDate(item.send_date),
        hidden: item.is_system === true,
        rawData: item as STRawMessage,
      }))
      .filter((m: ChatMessage) => m.content);
    return { messages };
  }
  if (data.messages || data.chat) {
    const msgs = data.messages || data.chat;
    const messages = msgs
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- ST 原始 JSON 字段随版本/插件变化，保持宽松以免丢字段
      .filter((item: any) => !(item.is_system && isTrueSystemMessage(item)))
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- 同上，rawData 需原样保留
      .map((item: any) => ({
        id: crypto.randomUUID(),
        role: (item.is_user || item.role === 'user' ? 'user' : 'assistant') as 'user' | 'assistant',
        content: item.mes || item.content || item.message || '',
        name: item.name,
        timestamp: parseSTDate(item.send_date),
        hidden: item.is_system === true,
        rawData: item as STRawMessage,
      }))
      .filter((m: ChatMessage) => m.content);
    const metadata = data.metadata && typeof data.metadata === 'object' && !Array.isArray(data.metadata)
      ? data.metadata as STMetadata : undefined;
    return { messages, metadata };
  }
  throw new Error('无法识别的 JSON 格式（应为消息数组，或含 messages / chat 字段的对象）');
}
