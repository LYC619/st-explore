import { tr } from '@/lib/i18n';
import { parseJsonl } from '@/lib/adapters/st/chat-jsonl';
import { exportPreset } from '@/lib/preset-parser';
import { extractSTAIConfig } from '@/lib/st-ai-config';
import type { STCharacterCard } from '@/lib/png-parser';
import type { NormalizedPreset } from '@/types/preset';
import type { WorldBook } from '@/types/worldbook';
import { exportWorldBook } from '@/types/worldbook';
import { ensureJsonlExtension, stripJsonlExtension } from './source-path';
import {
  describeCloudErrorCode,
  isSTCloudException,
  STCloudException,
  type STCloudCharacterSummary,
  type STCloudChatSummary,
  type STCloudOverview,
  type STCloudPresetSnapshot,
  type STCloudRawRequest,
  type STCloudRawResponse,
  type STCloudTransport,
} from './types';

const SECRET_KEY_RE = /(?:^|_)(?:api_key|secret|password|access_key|service_account|auth_token|bearer|client_secret)(?:_|$)|^custom_include_headers$/i;
const URL_KEY_RE = /(?:url|proxy|endpoint|server)$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function headerValue(headers: Record<string, string>, name: string): string {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return '';
}

function looksLikeCloudflareChallenge(res: STCloudRawResponse): boolean {
  const cfMitigated = headerValue(res.headers, 'cf-mitigated').toLowerCase();
  if (cfMitigated.includes('challenge')) return true;
  const text = typeof res.text === 'string'
    ? res.text
    : (typeof res.data === 'string' ? res.data : '');
  if (!text) return false;
  return /cdn-cgi\/challenge-platform|cf-turnstile|Just a moment\.\.\.|Attention Required! \| Cloudflare/i.test(text);
}

export function classifyFailedResponse(res: STCloudRawResponse, connectionId?: string): STCloudException {
  if (looksLikeCloudflareChallenge(res)) {
    return new STCloudException({
      code: 'cloudflare-shield',
      message: describeCloudErrorCode('cloudflare-shield'),
      connectionId,
      needsCompanionWindow: true,
    });
  }
  if (res.status === 502 || res.status === 503 || res.status === 504) {
    return new STCloudException({
      code: 'container-waking',
      message: describeCloudErrorCode('container-waking'),
      connectionId,
      needsCompanionWindow: true,
    });
  }
  if (res.status === 429) {
    return new STCloudException({
      code: 'rate-limited',
      message: describeCloudErrorCode('rate-limited'),
      connectionId,
    });
  }
  if (res.status === 401 || res.status === 403) {
    return new STCloudException({
      code: 'auth-required',
      message: describeCloudErrorCode('auth-required'),
      connectionId,
      needsCompanionWindow: true,
    });
  }
  if (res.status === 404) {
    return new STCloudException({
      code: 'not-found',
      message: describeCloudErrorCode('not-found'),
      connectionId,
    });
  }
  return new STCloudException({
    code: 'protocol',
    message: describeCloudErrorCode('protocol'),
    connectionId,
  });
}

function scrubUrlSecrets(raw: string): string {
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) return raw;
  try {
    const parsed = new URL(trimmed);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString().replace(/\/$/, trimmed.endsWith('/') ? '/' : '');
  } catch {
    return raw;
  }
}

function scrubSecretsDeep(node: unknown, depth = 0): unknown {
  if (depth > 8 || !node || typeof node !== 'object') return node;
  if (Array.isArray(node)) {
    return node.map(item => scrubSecretsDeep(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (SECRET_KEY_RE.test(k)) continue;
    if (typeof v === 'string' && URL_KEY_RE.test(k)) {
      out[k] = scrubUrlSecrets(v);
    } else {
      out[k] = scrubSecretsDeep(v, depth + 1);
    }
  }
  return out;
}

function sanitizeSettingsObject(raw: Record<string, unknown>): Record<string, unknown> {
  const clone = scrubSecretsDeep(structuredClone(raw)) as Record<string, unknown>;
  // 桥接 ST 1.12~1.18 的 extension_settings.regex / 顶层 world_info 到 st-import 识别的统一结构
  const extSettings = isRecord(clone.extension_settings) ? clone.extension_settings : null;
  if (extSettings && Array.isArray(extSettings.regex)) {
    const legacyExt = isRecord(clone.extensions) ? clone.extensions : {};
    if (!Array.isArray(legacyExt.regex)) {
      clone.extensions = { ...legacyExt, regex: structuredClone(extSettings.regex) };
    }
  }
  if (!isRecord(clone.world_info_settings) && isRecord(clone.world_info)) {
    clone.world_info_settings = { world_info: structuredClone(clone.world_info) };
  }
  return clone;
}

function parseJsonSafe(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

function hasValidPngSignatureBase64(b64: string): boolean {
  if (!b64 || b64.length < 12) return false;
  try {
    const prefix = atob(b64.slice(0, 16));
    if (prefix.length < 8) return false;
    const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    for (let i = 0; i < 8; i++) {
      if (prefix.charCodeAt(i) !== sig[i]) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function decodeBase64ToUtf8Preview(b64: string): string {
  try {
    const slice = b64.slice(0, 4096);
    const aligned = slice.slice(0, slice.length - (slice.length % 4));
    const bin = atob(aligned);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder('utf-8').decode(bytes);
  } catch {
    return '';
  }
}

function reqAborted(signal: AbortSignal | undefined, error: unknown): boolean {
  if (signal?.aborted) return true;
  return Boolean(error && typeof error === 'object' && (error as { name?: unknown }).name === 'AbortError');
}

function shouldRethrowCloudError(error: unknown): boolean {
  if (!isSTCloudException(error)) return false;
  return error.code === 'cloudflare-shield'
    || error.code === 'auth-required'
    || error.code === 'container-waking'
    || error.code === 'rate-limited'
    || error.code === 'offline'
    || error.code === 'oversized';
}

function jsonlTextToLiveChatArray(jsonlText: string): Record<string, unknown>[] {
  const lines = jsonlText
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
  if (lines.length === 0) {
    throw new Error(tr("聊天内容为空，无法推回云酒馆"));
  }
  return lines.map((line, index) => {
    const parsed = JSON.parse(line) as unknown;
    if (!isRecord(parsed)) {
      throw new Error(tr("第 {{line}} 行聊天记录格式不正确", { line: index + 1 }));
    }
    return parsed;
  });
}

export interface STCloudClientOptions {
  connectionId: string;
  transport: STCloudTransport;
  accountHandle?: string;
  accountPassword?: string;
}

export interface STCloudClient {
  readonly connectionId: string;
  readonly transportMode: STCloudTransport['mode'];
  probe(signal?: AbortSignal): Promise<{ version: string }>;
  fetchOverview(signal?: AbortSignal): Promise<STCloudOverview>;
  fetchCharacterChats(avatar: string, signal?: AbortSignal): Promise<STCloudChatSummary[]>;
  fetchCharacterPngBase64(avatar: string, name?: string, signal?: AbortSignal): Promise<string>;
  fetchChatJsonl(avatar: string, chatFile: string, signal?: AbortSignal): Promise<string>;
  fetchWorldbookText(name: string, signal?: AbortSignal): Promise<string>;
  pushChatJsonl(avatar: string, characterName: string, chatFile: string, jsonlText: string, signal?: AbortSignal): Promise<void>;
  pushCharacterCard(avatar: string, card: STCharacterCard, signal?: AbortSignal): Promise<void>;
  pushWorldbook(name: string, worldbook: WorldBook, signal?: AbortSignal): Promise<void>;
  pushPreset(name: string, preset: NormalizedPreset, signal?: AbortSignal): Promise<void>;
}

export function createSTCloudClient(options: STCloudClientOptions): STCloudClient {
  const { connectionId, transport } = options;
  let csrfToken: string | null = null;
  let loggedIn = false;
  let handshakePromise: Promise<void> | null = null;

  async function rawSend(req: STCloudRawRequest): Promise<STCloudRawResponse> {
    try {
      return await transport.request(req);
    } catch (error) {
      if (reqAborted(req.signal, error)) throw error;
      if (isSTCloudException(error)) throw error;
      const errMsg = error instanceof Error ? error.message : String(error);
      if (errMsg.includes('STE_CLOUD_OVERSIZED:') || errMsg.includes('64 MB')) {
        throw new STCloudException({
          code: 'oversized',
          message: describeCloudErrorCode('oversized'),
          connectionId,
        });
      }
      if (errMsg.includes('STE_CLOUD_REDIRECT_SCOPE:')) {
        throw new STCloudException({
          code: 'auth-required',
          message: tr("云酒馆发生了跨域或登录页跳转（如安全验证、网关登录或 http/https 切换），请核对网址协议或打开实机窗口完成登录"),
          connectionId,
          needsCompanionWindow: true,
        });
      }
      if (errMsg.includes('STE_CLOUD_SCOPE:')) {
        throw new STCloudException({
          code: 'invalid-url',
          message: tr("云酒馆连接地址已变更或超出当前连接范围，请在设置里重新保存该连接后再试"),
          connectionId,
        });
      }
      if (errMsg.includes('STE_COMPANION_ORIGIN_MISMATCH:')) {
        throw new STCloudException({
          code: 'auth-required',
          message: describeCloudErrorCode('auth-required'),
          connectionId,
          needsCompanionWindow: true,
        });
      }
      throw new STCloudException({
        code: 'offline',
        message: describeCloudErrorCode('offline'),
        connectionId,
      });
    }
  }

  async function ensureSession(signal?: AbortSignal, forceRefresh = false): Promise<void> {
    if (transport.mode === 'companion-window') return;
    if (!forceRefresh && csrfToken) return;
    if (forceRefresh) {
      csrfToken = null;
      loggedIn = false;
      transport.resetSession?.();
      handshakePromise = null;
    }
    const pending = handshakePromise ??= (async () => {
      const initialCsrf = await rawSend({ path: '/csrf-token', method: 'GET', responseType: 'json', signal });
      if (initialCsrf.status < 200 || initialCsrf.status >= 300) {
        throw classifyFailedResponse(initialCsrf, connectionId);
      }
      const parsedInitial = parseJsonSafe(initialCsrf.data);
      if (!isRecord(parsedInitial) || typeof parsedInitial.token !== 'string') {
        throw classifyFailedResponse(initialCsrf, connectionId);
      }
      csrfToken = parsedInitial.token;

      if (!loggedIn && options.accountHandle?.trim() && options.accountPassword) {
        const loginRes = await rawSend({
          path: '/api/users/login',
          method: 'POST',
          responseType: 'json',
          headers: { 'X-CSRF-Token': csrfToken },
          body: { handle: options.accountHandle.trim(), password: options.accountPassword },
          signal,
        });
        if (loginRes.status < 200 || loginRes.status >= 300) {
          throw classifyFailedResponse(loginRes, connectionId);
        }
        loggedIn = true;
        const refreshed = await rawSend({ path: '/csrf-token', method: 'GET', responseType: 'json', signal });
        const refreshedJson = parseJsonSafe(refreshed.data);
        if (refreshed.status >= 200 && refreshed.status < 300 && isRecord(refreshedJson) && typeof refreshedJson.token === 'string') {
          csrfToken = refreshedJson.token;
        }
      }
    })();

    try {
      await pending;
    } finally {
      if (handshakePromise === pending) handshakePromise = null;
    }
  }

  async function authedRequest(req: STCloudRawRequest): Promise<STCloudRawResponse> {
    await ensureSession(req.signal, false);
    const makeHeaders = (): Record<string, string> => ({
      ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
      ...req.headers,
    });

    let res = await rawSend({ ...req, headers: makeHeaders() });
    if (looksLikeCloudflareChallenge(res)) {
      throw classifyFailedResponse(res, connectionId);
    }
    if ((res.status === 401 || res.status === 403) && transport.mode === 'direct-http') {
      await ensureSession(req.signal, true);
      res = await rawSend({ ...req, headers: makeHeaders() });
    }
    if (res.status < 200 || res.status >= 300) {
      throw classifyFailedResponse(res, connectionId);
    }
    return res;
  }

  return {
    connectionId,
    transportMode: transport.mode,

    async probe(signal) {
      await ensureSession(signal, false);
      const res = await authedRequest({ path: '/version', method: 'GET', responseType: 'json', signal });
      const data = parseJsonSafe(res.data);
      if (typeof data === 'string' && data.trim()) return { version: data.trim() };
      if (isRecord(data)) {
        const ver = data.pkgVersion ?? data.version ?? data.agent;
        if (typeof ver === 'string' && ver.trim()) return { version: ver.trim() };
      }
      return { version: 'SillyTavern' };
    },

    async fetchOverview(signal) {
      const [settingsRes, charsRes] = await Promise.all([
        authedRequest({ path: '/api/settings/get', method: 'POST', body: {}, responseType: 'json', signal }),
        authedRequest({ path: '/api/characters/all', method: 'POST', body: {}, responseType: 'json', signal }),
      ]);
      const settingsPayload = parseJsonSafe(settingsRes.data);
      const charsPayload = parseJsonSafe(charsRes.data);
      if (!isRecord(settingsPayload) || !Array.isArray(charsPayload)) {
        throw new STCloudException({
          code: 'protocol',
          message: describeCloudErrorCode('protocol'),
          connectionId,
        });
      }

      let sanitizedSettingsText: string | null = null;
      let regexCount = 0;
      let aiConfigRows = [] as ReturnType<typeof extractSTAIConfig>;
      const rawSettings = parseJsonSafe(settingsPayload.settings);
      if (isRecord(rawSettings)) {
        const sanitized = sanitizeSettingsObject(rawSettings);
        sanitizedSettingsText = JSON.stringify(sanitized, null, 2);
        aiConfigRows = extractSTAIConfig(sanitized);
        const ext = isRecord(sanitized.extension_settings)
          ? sanitized.extension_settings
          : (isRecord(sanitized.extensions) ? sanitized.extensions : null);
        if (ext && Array.isArray(ext.regex)) {
          regexCount = ext.regex.length;
        }
      }

      const worldNames = Array.isArray(settingsPayload.world_names)
        ? settingsPayload.world_names.filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
        : [];

      const presets: STCloudPresetSnapshot[] = [];
      const presetBodies = Array.isArray(settingsPayload.openai_settings) ? settingsPayload.openai_settings : [];
      if (Array.isArray(settingsPayload.openai_setting_names)) {
        for (let i = 0; i < settingsPayload.openai_setting_names.length; i++) {
          const rawName = settingsPayload.openai_setting_names[i];
          const rawBody = presetBodies[i];
          if (typeof rawName !== 'string' || !rawName.trim() || rawBody === undefined) continue;
          const rawText = typeof rawBody === 'string' ? rawBody : JSON.stringify(rawBody, null, 2);
          presets.push({ name: rawName.trim(), rawText, size: new TextEncoder().encode(rawText).byteLength });
        }
      } else if (isRecord(settingsPayload.openai_setting_names)) {
        // 原版 SillyTavern 的 openai_setting_names 为 Record<预设名, openai_settings 数组下标>
        for (const [rawName, rawIdx] of Object.entries(settingsPayload.openai_setting_names)) {
          const idx = typeof rawIdx === 'number' ? rawIdx : Number(rawIdx);
          if (!rawName.trim() || !Number.isInteger(idx) || idx < 0 || idx >= presetBodies.length) continue;
          const rawBody = presetBodies[idx];
          if (rawBody === undefined) continue;
          const rawText = typeof rawBody === 'string' ? rawBody : JSON.stringify(rawBody, null, 2);
          presets.push({ name: rawName.trim(), rawText, size: new TextEncoder().encode(rawText).byteLength });
        }
      }

      const characters: STCloudCharacterSummary[] = [];
      for (const item of charsPayload) {
        if (!isRecord(item) || typeof item.avatar !== 'string' || !item.avatar.trim()) continue;
        const avatar = item.avatar.trim();
        const fallbackName = avatar.replace(/\.png$/i, '');
        characters.push({
          name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : fallbackName,
          avatar,
          chatSize: typeof item.chat_size === 'number' && Number.isFinite(item.chat_size) ? item.chat_size : 0,
          dateLastChat: typeof item.date_last_chat === 'number' && Number.isFinite(item.date_last_chat) ? item.date_last_chat : 0,
          ...(typeof item.chat === 'string' && item.chat.trim() ? { currentChat: item.chat.trim() } : {}),
        });
      }

      return {
        characters,
        worldNames,
        presets,
        regexCount,
        sanitizedSettingsText,
        aiConfigRows,
      };
    },

    async fetchCharacterChats(avatar, signal) {
      const res = await authedRequest({
        path: '/api/characters/chats',
        method: 'POST',
        body: { avatar_url: avatar },
        responseType: 'json',
        signal,
      });
      const data = parseJsonSafe(res.data);
      if (isRecord(data) && data.error === true) return [];
      const list = Array.isArray(data) ? data : (isRecord(data) ? Object.values(data) : []);
      const summaries: STCloudChatSummary[] = [];
      for (const raw of list) {
        if (!isRecord(raw) || typeof raw.file_name !== 'string' || !raw.file_name.trim()) continue;
        const fileName = ensureJsonlExtension(raw.file_name);
        const size = typeof raw.file_size === 'number'
          ? raw.file_size
          : (typeof raw.file_size === 'string' ? Math.round((parseFloat(raw.file_size) || 0) * 1024) : 0);
        const floors = typeof raw.chat_items === 'number' && Number.isFinite(raw.chat_items)
          ? raw.chat_items
          : (typeof raw.message_count === 'number' && Number.isFinite(raw.message_count) ? raw.message_count : 0);
        const lastMes = typeof raw.last_mes === 'number'
          ? raw.last_mes
          : (typeof raw.last_mes === 'string' ? Date.parse(raw.last_mes) : NaN);
        summaries.push({
          fileName,
          title: stripJsonlExtension(fileName),
          floors,
          size,
          ...(Number.isFinite(lastMes) ? { lastMessageAt: lastMes } : {}),
        });
      }
      return summaries.sort((a, b) => b.fileName.localeCompare(a.fileName));
    },

    async fetchCharacterPngBase64(avatar, name, signal) {
      const validateImageRes = (res: STCloudRawResponse): string => {
        const contentType = headerValue(res.headers, 'content-type').toLowerCase();
        const b64 = typeof res.data === 'string' ? res.data : '';
        if (contentType.includes('text/html') || !hasValidPngSignatureBase64(b64)) {
          const preview = res.text || decodeBase64ToUtf8Preview(b64);
          throw classifyFailedResponse({ ...res, status: res.status === 200 ? 401 : res.status, text: preview }, connectionId);
        }
        return b64;
      };

      try {
        const res = await authedRequest({
          path: '/api/characters/export',
          method: 'POST',
          body: { format: 'png', avatar_url: avatar, ...(name ? { name } : {}) },
          responseType: 'base64',
          signal,
        });
        if (typeof res.data === 'string' && res.data.length > 0) {
          return validateImageRes(res);
        }
      } catch (error) {
        if (reqAborted(signal, error) || shouldRethrowCloudError(error)) throw error;
      }

      const fallback = await authedRequest({
        path: `/characters/${encodeURIComponent(avatar)}`,
        method: 'GET',
        responseType: 'base64',
        signal,
      });
      if (typeof fallback.data !== 'string' || !fallback.data) {
        throw new STCloudException({
          code: 'not-found',
          message: describeCloudErrorCode('not-found'),
          connectionId,
        });
      }
      return validateImageRes(fallback);
    },

    async fetchChatJsonl(avatar, chatFile, signal) {
      const normalizedFile = ensureJsonlExtension(chatFile);
      try {
        const res = await authedRequest({
          path: '/api/chats/export',
          method: 'POST',
          body: {
            is_group: false,
            avatar_url: avatar,
            file: normalizedFile,
            exportfilename: normalizedFile,
            format: 'jsonl',
          },
          responseType: 'json',
          signal,
        });
        const data = parseJsonSafe(res.data);
        if (isRecord(data) && typeof data.result === 'string') {
          return data.result;
        }
      } catch (error) {
        if (reqAborted(signal, error) || shouldRethrowCloudError(error)) throw error;
        // 若 /api/chats/export 报 404（定制/旧版后端），继续尝试 /api/chats/get
      }

      const getRes = await authedRequest({
        path: '/api/chats/get',
        method: 'POST',
        body: { avatar_url: avatar, file_name: stripJsonlExtension(normalizedFile) },
        responseType: 'json',
        signal,
      });
      const arr = parseJsonSafe(getRes.data);
      if (!Array.isArray(arr)) {
        throw new STCloudException({
          code: isRecord(arr) && arr.error === true ? 'not-found' : 'protocol',
          message: describeCloudErrorCode(isRecord(arr) && arr.error === true ? 'not-found' : 'protocol'),
          connectionId,
        });
      }
      return arr.map(row => JSON.stringify(row)).join('\n');
    },

    async fetchWorldbookText(name, signal) {
      const res = await authedRequest({
        path: '/api/worldinfo/get',
        method: 'POST',
        body: { name },
        responseType: 'json',
        signal,
      });
      const data = parseJsonSafe(res.data);
      if (!isRecord(data)) {
        throw new STCloudException({
          code: 'protocol',
          message: describeCloudErrorCode('protocol'),
          connectionId,
        });
      }
      return JSON.stringify(data, null, 2);
    },

    async pushChatJsonl(avatar, characterName, chatFile, jsonlText, signal) {
      parseJsonl(jsonlText);
      const chatArray = jsonlTextToLiveChatArray(jsonlText);
      await authedRequest({
        path: '/api/chats/save',
        method: 'POST',
        body: {
          ch_name: characterName || avatar.replace(/\.png$/i, ''),
          file_name: stripJsonlExtension(chatFile),
          chat: chatArray,
          avatar_url: avatar,
          force: true,
        },
        responseType: 'json',
        signal,
      });
    },

    async pushCharacterCard(avatar, card, signal) {
      const top = card as unknown as Record<string, unknown>;
      const core = isRecord(card.data) ? card.data : top;
      const str = (key: string): string | undefined => {
        if (typeof core[key] === 'string') return core[key] as string;
        if (typeof top[key] === 'string') return top[key] as string;
        return undefined;
      };
      const altGreetings = Array.isArray(core.alternate_greetings)
        ? core.alternate_greetings.filter((item): item is string => typeof item === 'string')
        : undefined;
      const tags = Array.isArray(core.tags)
        ? core.tags.filter((item): item is string => typeof item === 'string')
        : (Array.isArray(top.tags) ? top.tags.filter((item): item is string => typeof item === 'string') : undefined);
      const extensions = isRecord(core.extensions) ? structuredClone(core.extensions) : undefined;
      const characterBook = isRecord(core.character_book) ? structuredClone(core.character_book) : undefined;

      await authedRequest({
        path: '/api/characters/merge-attributes',
        method: 'POST',
        body: {
          avatar,
          ...(str('name') ? { ch_name: str('name'), name: str('name') } : {}),
          ...(str('description') !== undefined ? { description: str('description') } : {}),
          ...(str('personality') !== undefined ? { personality: str('personality') } : {}),
          ...(str('scenario') !== undefined ? { scenario: str('scenario') } : {}),
          ...(str('first_mes') !== undefined ? { first_mes: str('first_mes') } : {}),
          ...(str('mes_example') !== undefined ? { mes_example: str('mes_example') } : {}),
          ...(str('creator_notes') !== undefined ? { creator_notes: str('creator_notes') } : {}),
          ...(str('system_prompt') !== undefined ? { system_prompt: str('system_prompt') } : {}),
          ...(str('post_history_instructions') !== undefined ? { post_history_instructions: str('post_history_instructions') } : {}),
          ...(str('creator') !== undefined ? { creator: str('creator') } : {}),
          ...(str('character_version') !== undefined ? { character_version: str('character_version') } : {}),
          ...(tags !== undefined ? { tags } : {}),
          ...(altGreetings !== undefined ? { alternate_greetings: altGreetings } : {}),
          data: {
            ...(str('name') ? { name: str('name') } : {}),
            ...(str('nickname') !== undefined ? { nickname: str('nickname') } : {}),
            ...(str('description') !== undefined ? { description: str('description') } : {}),
            ...(str('personality') !== undefined ? { personality: str('personality') } : {}),
            ...(str('scenario') !== undefined ? { scenario: str('scenario') } : {}),
            ...(str('first_mes') !== undefined ? { first_mes: str('first_mes') } : {}),
            ...(str('mes_example') !== undefined ? { mes_example: str('mes_example') } : {}),
            ...(str('creator_notes') !== undefined ? { creator_notes: str('creator_notes') } : {}),
            ...(str('system_prompt') !== undefined ? { system_prompt: str('system_prompt') } : {}),
            ...(str('post_history_instructions') !== undefined ? { post_history_instructions: str('post_history_instructions') } : {}),
            ...(str('creator') !== undefined ? { creator: str('creator') } : {}),
            ...(str('character_version') !== undefined ? { character_version: str('character_version') } : {}),
            ...(tags !== undefined ? { tags } : {}),
            ...(altGreetings !== undefined ? { alternate_greetings: altGreetings } : {}),
            ...(characterBook ? { character_book: characterBook } : {}),
            ...(extensions ? { extensions } : {}),
          },
        },
        responseType: 'json',
        signal,
      });
    },

    async pushWorldbook(name, worldbook, signal) {
      const exported = JSON.parse(exportWorldBook(worldbook)) as Record<string, unknown>;
      await authedRequest({
        path: '/api/worldinfo/edit',
        method: 'POST',
        body: { name, data: exported },
        responseType: 'json',
        signal,
      });
    },

    async pushPreset(name, preset, signal) {
      const rawJson = JSON.parse(exportPreset(preset)) as Record<string, unknown>;
      await authedRequest({
        path: '/api/presets/save',
        method: 'POST',
        body: { apiId: 'openai', name, preset: rawJson },
        responseType: 'json',
        signal,
      });
    },
  };
}
