import { tr } from '@/lib/i18n';
import { normalizeRelPath } from '@/lib/vault/fs';
import { STCloudException, type STCloudConnection, type STCloudLocator } from './types';

export const ST_CLOUD_SCHEME = 'st-cloud://';

export function isCloudSourcePath(sourcePath?: string | null): boolean {
  return typeof sourcePath === 'string' && sourcePath.startsWith(ST_CLOUD_SCHEME);
}

export function buildCloudRoot(connectionId: string): string {
  const cleanId = connectionId.trim();
  if (!cleanId || cleanId.includes('/') || cleanId.includes('\\')) {
    throw new Error(tr("云酒馆连接标识无效，请重新选择连接"));
  }
  return `${ST_CLOUD_SCHEME}${cleanId}`;
}

export function buildCloudSourcePath(connectionId: string, relativePath: string): string {
  const rel = normalizeRelPath(relativePath);
  if (!rel) throw new Error(tr("云酒馆资源路径不能为空"));
  return `${buildCloudRoot(connectionId)}/${rel}`;
}

export function parseCloudSourcePath(sourcePath?: string | null): STCloudLocator | null {
  if (!isCloudSourcePath(sourcePath) || !sourcePath) return null;
  const rest = sourcePath.slice(ST_CLOUD_SCHEME.length);
  const slashIndex = rest.indexOf('/');
  if (slashIndex <= 0) return null;
  const connectionId = rest.slice(0, slashIndex).trim();
  const relativePath = normalizeRelPath(rest.slice(slashIndex + 1));
  if (!connectionId || !relativePath || relativePath.split('/').some(seg => seg === '.' || seg === '..')) {
    return null;
  }

  if (relativePath === 'settings.json') {
    return { connectionId, relativePath, kind: 'settings' };
  }
  if (relativePath.startsWith('characters/') && relativePath.toLowerCase().endsWith('.png')) {
    const avatar = relativePath.slice('characters/'.length);
    if (!avatar.includes('/')) {
      return { connectionId, relativePath, kind: 'character', avatar };
    }
  }
  if (relativePath.startsWith('chats/')) {
    const sub = relativePath.slice('chats/'.length);
    const parts = sub.split('/');
    if (parts.length === 2 && parts[0] && parts[1].toLowerCase().endsWith('.jsonl')) {
      return {
        connectionId,
        relativePath,
        kind: 'chat',
        characterDir: parts[0],
        avatar: `${parts[0]}.png`,
        chatFile: parts[1],
      };
    }
  }
  if (relativePath.startsWith('worlds/') && relativePath.toLowerCase().endsWith('.json')) {
    const file = relativePath.slice('worlds/'.length);
    if (!file.includes('/')) {
      return {
        connectionId,
        relativePath,
        kind: 'worldbook',
        worldName: file.slice(0, -'.json'.length),
      };
    }
  }
  if (relativePath.startsWith('OpenAI Settings/') && relativePath.toLowerCase().endsWith('.json')) {
    const file = relativePath.slice('OpenAI Settings/'.length);
    if (file.length > '.json'.length) {
      return {
        connectionId,
        relativePath,
        kind: 'preset',
        presetName: decodeURIComponent(file.slice(0, -'.json'.length)),
      };
    }
  }
  return { connectionId, relativePath, kind: 'other' };
}

export function stripJsonlExtension(fileName: string): string {
  return fileName.replace(/\.jsonl$/i, '');
}

export function ensureJsonlExtension(fileName: string): string {
  const clean = fileName.trim();
  return /\.jsonl$/i.test(clean) ? clean : `${clean}.jsonl`;
}

export function validateCloudBaseUrl(
  rawInput: string,
): { ok: true; baseUrl: string; origin: string } | { ok: false; reason: string } {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { ok: false, reason: tr("请填写云酒馆的网址，例如 https://your-tavern.zeabur.app") };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: tr("网址格式不正确，请包含 http:// 或 https:// 前缀") };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: tr("仅支持 http:// 或 https:// 开头的酒馆网址") };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: tr("请不要把账号密码直接写在网址里，改填到下方的登录密码栏更安全") };
  }
  parsed.hash = '';
  parsed.search = '';
  const cleanPathname = parsed.pathname.replace(/\/+$/, '');
  const baseUrl = `${parsed.origin}${cleanPathname}`;
  return { ok: true, baseUrl, origin: parsed.origin };
}

export function requireValidCloudBaseUrl(rawInput: string, connectionId?: string): { baseUrl: string; origin: string } {
  const checked = validateCloudBaseUrl(rawInput);
  if (!checked.ok) {
    throw new STCloudException({ code: 'invalid-url', message: checked.reason, connectionId });
  }
  return { baseUrl: checked.baseUrl, origin: checked.origin };
}

export function formatSTSourcePath(
  sourcePath: string | undefined | null,
  connections: readonly Pick<STCloudConnection, 'id' | 'name'>[] = [],
): string {
  if (!sourcePath) return '';
  const parsed = parseCloudSourcePath(sourcePath);
  if (!parsed) return sourcePath;
  const matched = connections.find(item => item.id === parsed.connectionId);
  const label = matched?.name?.trim() || parsed.connectionId;
  return tr("云端酒馆（{{name}}） · {{path}}", { name: label, path: parsed.relativePath });
}
