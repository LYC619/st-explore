import {
  parseWorldBook,
  normalizeEntry,
  type WorldBook,
  type WorldBookEntry,
} from '@/types/worldbook';

interface CharacterBookEntry {
  id?: unknown;
  keys?: unknown;
  secondary_keys?: unknown;
  comment?: unknown;
  content?: unknown;
  constant?: unknown;
  selective?: unknown;
  insertion_order?: unknown;
  enabled?: unknown;
  position?: unknown;
  use_regex?: unknown;
  extensions?: Record<string, unknown>;
  [key: string]: unknown;
}

interface CharacterBook {
  name?: string;
  description?: string;
  scan_depth?: number;
  token_budget?: number;
  recursive_scanning?: boolean;
  extensions?: Record<string, unknown>;
  entries?: CharacterBookEntry[];
  [key: string]: unknown;
}

function flattenEntry(entry: CharacterBookEntry): Record<string, unknown> {
  const ext = entry.extensions ?? {};
  const flat: Record<string, unknown> = { ...entry, ...ext };
  if (ext.position !== undefined) {
    flat.position = ext.position;
  }
  delete flat.extensions;
  return flat;
}

export function isCharacterBook(obj: unknown): obj is CharacterBook {
  if (!obj || typeof obj !== 'object') return false;
  const o = obj as Record<string, unknown>;
  return Array.isArray(o.entries) || 'scan_depth' in o || 'recursive_scanning' in o;
}

function allocateUniqueUid(taken: Set<number>, candidate: unknown, fallback: number): number {
  const raw = typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate >= 0
    ? candidate
    : fallback;
  if (!taken.has(raw)) {
    taken.add(raw);
    return raw;
  }
  let next = 0;
  while (taken.has(next)) next++;
  taken.add(next);
  return next;
}

export function characterBookToWorldBook(book: unknown): WorldBook | null {
  if (!book || typeof book !== 'object') return null;
  const b = book as CharacterBook;

  if (Array.isArray(b.entries)) {
    const entries: Record<string, WorldBookEntry> = {};
    const taken = new Set<number>();
    b.entries.forEach((entry, i) => {
      const flat = flattenEntry(entry);
      const preferred = typeof flat.uid === 'number' ? flat.uid : (typeof flat.id === 'number' ? flat.id : i);
      const uid = allocateUniqueUid(taken, preferred, i);
      entries[String(uid)] = normalizeEntry(flat, uid);
    });
    const originalData: Record<string, unknown> = { ...b };
    delete originalData.entries;
    return { entries, originalData };
  }

  if (b.entries && typeof b.entries === 'object') {
    return parseWorldBook(b as Record<string, unknown>);
  }

  return null;
}

/** ST card shape, using the same normalized entries as the standalone exporter. */
export function worldBookToCharacterBook(worldbook: WorldBook, name: string): Record<string, unknown> {
  return {
    ...structuredClone(worldbook.originalData ?? {}), name,
    entries: Object.values(worldbook.entries).map(entry => {
      const { key, keysecondary, enabled, order, extensions, ...rest } = structuredClone(entry);
      return { ...rest, id: entry.uid, keys: key, secondary_keys: keysecondary, enabled,
        insertion_order: order, position: entry.position === 0 ? 'before_char' : 'after_char',
        extensions: { ...(extensions && typeof extensions === 'object' ? extensions : {}),
          ...rest, position: entry.position, depth: entry.depth, order } };
    }),
  };
}
