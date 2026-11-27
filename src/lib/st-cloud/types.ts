import { tr } from '@/lib/i18n';
import type { STAIConfigRow } from '@/lib/st-ai-config';

export interface STCloudConnection {
  id: string;
  name: string;
  baseUrl: string;
  accountHandle?: string;
  /** 开启伴侣窗口期间默认温和保活，防免费云容器休眠断流 */
  keepAlive: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface STCloudCustomHeader {
  name: string;
  value: string;
}

/** 敏感凭据仅存系统配置目录（stCloudCredentials），绝不写入明文文件库或故事包 */
export interface STCloudCredentials {
  basicUsername?: string;
  basicPassword?: string;
  accountPassword?: string;
  customHeaders?: STCloudCustomHeader[];
}

export type STCloudResourceKind = 'character' | 'chat' | 'worldbook' | 'preset' | 'settings' | 'other';

export interface STCloudLocator {
  connectionId: string;
  relativePath: string;
  kind: STCloudResourceKind;
  avatar?: string;
  characterDir?: string;
  chatFile?: string;
  worldName?: string;
  presetName?: string;
}

export type STCloudErrorCode =
  | 'cloudflare-shield'
  | 'auth-required'
  | 'container-waking'
  | 'rate-limited'
  | 'generating'
  | 'companion-busy'
  | 'remote-ahead'
  | 'offline'
  | 'oversized'
  | 'invalid-url'
  | 'not-found'
  | 'protocol';

export class STCloudException extends Error {
  readonly code: STCloudErrorCode;
  readonly connectionId?: string;
  readonly needsCompanionWindow: boolean;
  readonly remoteFloors?: number;
  readonly localFloors?: number;

  constructor(options: {
    code: STCloudErrorCode;
    message: string;
    connectionId?: string;
    needsCompanionWindow?: boolean;
    remoteFloors?: number;
    localFloors?: number;
  }) {
    super(options.message);
    this.name = 'STCloudException';
    this.code = options.code;
    this.connectionId = options.connectionId;
    this.needsCompanionWindow = options.needsCompanionWindow ?? false;
    this.remoteFloors = options.remoteFloors;
    this.localFloors = options.localFloors;
  }
}

export function isSTCloudException(error: unknown): error is STCloudException {
  return error instanceof STCloudException
    || (Boolean(error) && typeof error === 'object' && (error as { name?: unknown }).name === 'STCloudException');
}

export interface STCloudRawRequest {
  path: string;
  method: 'GET' | 'POST';
  body?: unknown;
  responseType?: 'json' | 'text' | 'base64';
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export interface STCloudRawResponse {
  status: number;
  headers: Record<string, string>;
  /** json 模式下为解析后的对象或原始文本，text/base64 模式下为字符串 */
  data: unknown;
  text?: string;
}

export interface STCloudTransport {
  readonly mode: 'companion-window' | 'direct-http';
  request(req: STCloudRawRequest): Promise<STCloudRawResponse>;
  resetSession?(): void;
}

export interface STCloudCharacterSummary {
  name: string;
  avatar: string;
  chatSize: number;
  dateLastChat: number;
  currentChat?: string;
}

export interface STCloudChatSummary {
  fileName: string;
  title: string;
  floors: number;
  size: number;
  lastMessageAt?: number;
}

export interface STCloudPresetSnapshot {
  name: string;
  rawText: string;
  size: number;
}

export interface STCloudOverview {
  version?: string;
  characters: STCloudCharacterSummary[];
  worldNames: string[];
  presets: STCloudPresetSnapshot[];
  regexCount: number;
  /** 去除了任何密钥字段的 settings.json 文本，供关系恢复与全局正则解析复用 */
  sanitizedSettingsText: string | null;
  aiConfigRows: STAIConfigRow[];
}

export interface STCloudCompanionStatus {
  open: boolean;
  connectionId: string | null;
  origin: string | null;
  ready: boolean;
  generating: boolean;
  probeFailed?: boolean;
  isGroupChat?: boolean;
  currentAvatar: string | null;
  currentCharacterName: string | null;
  currentChat: string | null;
  currentFloors: number;
}

export type STCloudCapsuleActionKind =
  | 'pull-current-chat'
  | 'pull-current-character'
  | 'rescue-live-chat';

export interface STCloudCapsuleEvent {
  connectionId: string;
  action: STCloudCapsuleActionKind;
  avatar?: string | null;
  characterName?: string | null;
  chatFile?: string | null;
  /** rescue-live-chat 时由伴侣窗口直接回传当前内存中的 JSONL 文本 */
  liveJsonl?: string | null;
}

export function describeCloudErrorCode(code: STCloudErrorCode): string {
  switch (code) {
    case 'cloudflare-shield':
      return tr("云酒馆开启了安全验证，请点「打开云酒馆窗口」在页面里点一下验证框即可通过");
    case 'auth-required':
      return tr("云酒馆需要登录验证，请检查账号密码，或打开云酒馆窗口登录一次");
    case 'container-waking':
      return tr("云酒馆容器正在唤醒启动中，稍等十几秒再试，或打开云酒馆窗口查看启动进度");
    case 'rate-limited':
      return tr("云酒馆网关请求过于频繁，请稍等片刻后再试");
    case 'generating':
      return tr("云酒馆正在生成回复，请等本轮回复完成后再推过去");
    case 'companion-busy':
      return tr("云酒馆实机窗口正在加载、登录或响应繁忙，请等窗口进入酒馆主页后再推回（或先关闭实机窗口）");
    case 'remote-ahead':
      return tr("云端酒馆里有新聊的内容还没收进拾忆，请先拉取合并后再推回，免得冲掉新剧情");
    case 'offline':
      return tr("连不上云酒馆网址，请检查网络连接或确认云酒馆是否已启动");
    case 'oversized':
      return tr("云酒馆返回的数据超过 64 MB 安全上限，请先在酒馆侧拆分精简后再同步");
    case 'invalid-url':
      return tr("云酒馆网址格式不正确，请填写 http:// 或 https:// 开头的完整网址");
    case 'not-found':
      return tr("云端酒馆里找不到对应的角色或聊天记录，可能已在云端改名或删除");
    case 'protocol':
      return tr("云酒馆返回的内容无法识别，请确认网址指向的是原版 SillyTavern 页面");
  }
}
