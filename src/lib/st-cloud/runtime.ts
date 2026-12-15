import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getLocale, tr } from '@/lib/i18n';
import { isCapacitor, isTauri } from '@/lib/runtime';
import { bytesToBase64 } from '@/lib/utils';
import { openAndroidCloudCompanion } from './capacitor-plugin';
import { getCloudConnectionById, getCloudCredentials } from './connections';
import { createSTCloudClient, type STCloudClient } from './protocol';
import { requireValidCloudBaseUrl } from './source-path';
import {
  describeCloudErrorCode,
  STCloudException,
  type STCloudCapsuleActionKind,
  type STCloudCapsuleEvent,
  type STCloudCompanionStatus,
  type STCloudConnection,
  type STCloudCredentials,
  type STCloudRawRequest,
  type STCloudRawResponse,
  type STCloudTransport,
} from './types';

interface NativeCompanionSummary {
  open: boolean;
  connectionId: string | null;
  origin: string | null;
}

const IDLE_STATUS: STCloudCompanionStatus = {
  open: false,
  connectionId: null,
  origin: null,
  ready: false,
  generating: false,
  probeFailed: false,
  isGroupChat: false,
  currentAvatar: null,
  currentCharacterName: null,
  currentChat: null,
  currentFloors: 0,
};

/** 云酒馆直连同步仅对具备原生 HTTP 通道的桌面客户端开放 */
export function canUseCloudDirectSync(): boolean {
  return isTauri();
}

/** 云酒馆独立伴侣窗口在桌面客户端与 Android 客户端均可用 */
export function canUseCloudCompanionWindow(): boolean {
  return isTauri() || isCapacitor();
}

/** 云酒馆直连能力（保持既有调用点语义，等价于 canUseCloudDirectSync） */
export function canUseCloudTavern(): boolean {
  return canUseCloudDirectSync();
}

function encodeBasicAuthHeader(username: string, password: string): string {
  const bytes = new TextEncoder().encode(`${username}:${password}`);
  return `Basic ${bytesToBase64(bytes)}`;
}

export function createDirectHttpTransport(
  connection: STCloudConnection,
  credentials: STCloudCredentials,
): STCloudTransport {
  const { baseUrl } = requireValidCloudBaseUrl(connection.baseUrl, connection.id);

  return {
    mode: 'direct-http',
    resetSession() {
      if (isTauri()) {
        void invoke('cloud_tavern_reset_http_session', { connectionId: connection.id }).catch(() => {});
      }
    },
    async request(req: STCloudRawRequest): Promise<STCloudRawResponse> {
      if (!isTauri()) {
        throw new STCloudException({
          code: 'offline',
          message: tr("网页与移动端受跨域与安全凭据存储限制暂不支持直连云酒馆，请使用桌面客户端连接或用酒馆扩展导出 ZIP 备份导入"),
          connectionId: connection.id,
        });
      }

      const cleanPath = req.path.startsWith('/') ? req.path : `/${req.path}`;
      const url = `${baseUrl}${cleanPath}`;

      const headers: Record<string, string> = {};
      if (req.method === 'POST') {
        headers['Content-Type'] = 'application/json';
      }
      // Authorization 由后端写入（STE-SEC-01：前端传入的敏感头会被后端丢弃）
      const basicAuth = credentials.basicUsername && credentials.basicPassword
        ? encodeBasicAuthHeader(credentials.basicUsername, credentials.basicPassword)
        : undefined;
      if (credentials.customHeaders) {
        for (const item of credentials.customHeaders) {
          headers[item.name] = item.value;
        }
      }
      if (req.headers) {
        Object.assign(headers, req.headers);
      }

      req.signal?.throwIfAborted?.();
      const body = req.method === 'POST' && req.body !== undefined
        ? (typeof req.body === 'string' ? req.body : JSON.stringify(req.body))
        : undefined;

      return invoke<STCloudRawResponse>('cloud_tavern_http_request', {
        options: {
          connectionId: connection.id,
          baseUrl,
          basicAuth,
          url,
          method: req.method,
          headers,
          body,
          responseType: req.responseType ?? 'json',
        },
      });
    },
  };
}

export function createCompanionWindowTransport(connectionId: string): STCloudTransport {
  return {
    mode: 'companion-window',
    async request(req: STCloudRawRequest): Promise<STCloudRawResponse> {
      req.signal?.throwIfAborted?.();
      return invoke<STCloudRawResponse>('cloud_tavern_command', {
        connectionId,
        action: 'http',
        payload: {
          path: req.path,
          method: req.method,
          body: req.body,
          responseType: req.responseType ?? 'json',
          headers: req.headers ?? {},
        },
        timeoutMs: 30_000,
      });
    },
  };
}

export async function getCloudCompanionStatus(): Promise<STCloudCompanionStatus> {
  if (!isTauri()) return IDLE_STATUS;
  try {
    const summary = await invoke<NativeCompanionSummary>('cloud_tavern_status');
    if (!summary.open || !summary.connectionId) return IDLE_STATUS;
    try {
      const detail = await invoke<Partial<STCloudCompanionStatus>>('cloud_tavern_command', {
        connectionId: summary.connectionId,
        action: 'status',
        payload: {},
        timeoutMs: 2_500,
      });
      return {
        open: true,
        connectionId: summary.connectionId,
        origin: summary.origin,
        ready: Boolean(detail?.ready),
        generating: Boolean(detail?.generating),
        probeFailed: false,
        isGroupChat: Boolean(detail?.isGroupChat),
        currentAvatar: typeof detail?.currentAvatar === 'string' ? detail.currentAvatar : null,
        currentCharacterName: typeof detail?.currentCharacterName === 'string' ? detail.currentCharacterName : null,
        currentChat: typeof detail?.currentChat === 'string' ? detail.currentChat : null,
        currentFloors: typeof detail?.currentFloors === 'number' ? detail.currentFloors : 0,
      };
    } catch {
      // 窗口已打开但正处于跨源登录、过真人盾或页面繁忙无响应态，显式标记 probeFailed 防推回误降级覆盖
      return {
        ...IDLE_STATUS,
        open: true,
        connectionId: summary.connectionId,
        origin: summary.origin,
        probeFailed: true,
      };
    }
  } catch {
    return IDLE_STATUS;
  }
}

export function assertCompanionSafeForPush(
  connection: STCloudConnection,
  companion: STCloudCompanionStatus,
): void {
  if (!companion.open || companion.connectionId !== connection.id) return;
  const { origin: expectedOrigin } = requireValidCloudBaseUrl(connection.baseUrl, connection.id);
  if (companion.generating) {
    throw new STCloudException({
      code: 'generating',
      message: describeCloudErrorCode('generating'),
      connectionId: connection.id,
    });
  }
  if (!companion.ready || companion.probeFailed || companion.origin !== expectedOrigin) {
    throw new STCloudException({
      code: 'companion-busy',
      message: describeCloudErrorCode('companion-busy'),
      connectionId: connection.id,
    });
  }
}

export async function openCloudCompanionWindow(connection: STCloudConnection): Promise<STCloudCompanionStatus> {
  if (isCapacitor()) {
    const res = await openAndroidCloudCompanion(connection);
    return {
      ...IDLE_STATUS,
      open: Boolean(res?.opened),
      connectionId: connection.id,
      origin: res?.origin ?? null,
    };
  }
  if (!isTauri()) {
    throw new Error(tr("独立实机伴侣窗口仅在桌面客户端或 Android 客户端可用"));
  }
  const credentials = await getCloudCredentials(connection.id);
  await invoke<NativeCompanionSummary>('cloud_tavern_open', {
    options: {
      connectionId: connection.id,
      title: connection.name,
      baseUrl: connection.baseUrl,
      keepAlive: connection.keepAlive,
      locale: getLocale(),
      basicUsername: credentials.basicUsername,
      basicPassword: credentials.basicPassword,
      accountHandle: connection.accountHandle,
      accountPassword: credentials.accountPassword,
    },
  });
  return getCloudCompanionStatus();
}

export async function notifyCloudCompanionCapsule(
  connectionId: string,
  status: 'working' | 'success' | 'info' | 'error',
  message: string,
): Promise<void> {
  if (!isTauri() || !message.trim()) return;
  try {
    await invoke('cloud_tavern_command', {
      connectionId,
      action: 'notify-capsule',
      payload: { status, message },
      timeoutMs: 3_000,
    });
  } catch {
    // 窗口已关闭或正在跳转时忽略提示回传，不影响主窗口本地保存与通知
  }
}

export async function closeCloudCompanionWindow(): Promise<void> {
  if (!isTauri()) return;
  await invoke('cloud_tavern_close');
}

export async function syncCloudCompanionPreferences(
  connectionId: string,
  prefs: { keepAlive?: boolean; locale?: string },
): Promise<void> {
  if (!isTauri()) return;
  const current = await getCloudCompanionStatus();
  if (!current.open || current.connectionId !== connectionId) return;
  try {
    await invoke('cloud_tavern_command', {
      connectionId,
      action: 'set-prefs',
      payload: prefs,
      timeoutMs: 3_000,
    });
  } catch {
    // 窗口正在跳转或尚未加载完成时忽略偏好即时推送，下次加载脚本自带最新初始值
  }
}

export async function reloadCloudCompanionIfOpen(
  connectionId: string,
  target: { avatar?: string; chatFile?: string; refreshCharacters?: boolean },
): Promise<boolean> {
  if (!isTauri()) return false;
  const connection = await getCloudConnectionById(connectionId);
  if (!connection) return false;
  const { origin: expectedOrigin } = requireValidCloudBaseUrl(connection.baseUrl, connection.id);
  const current = await getCloudCompanionStatus();
  if (!current.open || current.connectionId !== connectionId || !current.ready || current.origin !== expectedOrigin) {
    return false;
  }
  const res = await invoke<{ reloaded?: boolean }>('cloud_tavern_command', {
    connectionId,
    action: 'reload-active',
    payload: target,
    timeoutMs: 12_000,
  });
  return Boolean(res?.reloaded);
}

export async function refreshCloudCompanionAssets(
  connectionId: string,
  kind: 'worldbook' | 'preset',
): Promise<boolean> {
  if (!isTauri()) return false;
  const connection = await getCloudConnectionById(connectionId);
  if (!connection) return false;
  const { origin: expectedOrigin } = requireValidCloudBaseUrl(connection.baseUrl, connection.id);
  const current = await getCloudCompanionStatus();
  if (!current.open || current.connectionId !== connectionId || !current.ready || current.origin !== expectedOrigin) {
    return false;
  }
  const res = await invoke<{ refreshed?: boolean }>('cloud_tavern_command', {
    connectionId,
    action: 'refresh-assets',
    payload: { kind },
    timeoutMs: 8_000,
  });
  return Boolean(res?.refreshed);
}

export async function openTargetInCloudCompanion(
  connection: STCloudConnection,
  target: { avatar: string; chatFile?: string },
): Promise<{ readyAndSwitched: boolean }> {
  await openCloudCompanionWindow(connection);
  const { origin: expectedOrigin } = requireValidCloudBaseUrl(connection.baseUrl, connection.id);
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const st = await getCloudCompanionStatus();
    if (!st.open || st.connectionId !== connection.id) break;
    if (st.ready && st.origin === expectedOrigin) {
      await invoke('cloud_tavern_command', {
        connectionId: connection.id,
        action: 'open-target',
        payload: target,
        timeoutMs: 15_000,
      });
      return { readyAndSwitched: true };
    }
    await new Promise(resolve => setTimeout(resolve, 450));
  }
  return { readyAndSwitched: false };
}

/**
 * 获取指定云连接的协议客户端：
 * 若独立伴侣窗口当前正打开该连接且已进入同源页面，优先走伴侣窗口同源通道（自动享有一切过盾 Cookie 与实时令牌）；
 * 否则走客户端原生 HTTP 后台通道。
 */
export async function resolveCloudClient(connectionId: string): Promise<{
  connection: STCloudConnection;
  client: STCloudClient;
  companion: STCloudCompanionStatus;
}> {
  const connection = await getCloudConnectionById(connectionId);
  if (!connection) {
    throw new Error(tr("找不到对应的云酒馆连接配置，请先前往「设置 → 目录与连接」检查或重新添加"));
  }
  const { origin: expectedOrigin } = requireValidCloudBaseUrl(connection.baseUrl, connection.id);
  const [credentials, companion] = await Promise.all([
    getCloudCredentials(connection.id),
    getCloudCompanionStatus(),
  ]);
  const useCompanion = companion.open
    && companion.connectionId === connection.id
    && companion.ready
    && !companion.probeFailed
    && companion.origin === expectedOrigin;
  const transport = useCompanion
    ? createCompanionWindowTransport(connection.id)
    : createDirectHttpTransport(connection, credentials);
  const client = createSTCloudClient({
    connectionId: connection.id,
    transport,
    accountHandle: connection.accountHandle,
    accountPassword: credentials.accountPassword,
  });
  return { connection, client, companion };
}

interface RawCapsulePayload {
  connectionId: string;
  action: string;
  avatar?: string | null;
  characterName?: string | null;
  chatFile?: string | null;
  liveJsonl?: string | null;
}

export async function listenCloudCapsuleActions(
  handler: (event: STCloudCapsuleEvent) => void,
): Promise<UnlistenFn> {
  if (!isTauri()) return () => {};
  return listen<RawCapsulePayload>('ste-cloud-capsule-action', (ev) => {
    const p = ev.payload;
    if (!p || typeof p.connectionId !== 'string') return;
    if (
      p.action !== 'pull-current-chat'
      && p.action !== 'pull-current-character'
      && p.action !== 'rescue-live-chat'
    ) {
      return;
    }
    handler({
      connectionId: p.connectionId,
      action: p.action as STCloudCapsuleActionKind,
      avatar: p.avatar ?? null,
      characterName: p.characterName ?? null,
      chatFile: p.chatFile ?? null,
      liveJsonl: p.liveJsonl ?? null,
    });
  });
}
