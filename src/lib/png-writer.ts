/**
 * 把角色卡 JSON 写回 PNG 的 tEXt chunk（PNG 回写）。
 */

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

interface PngChunk {
  type: string;
  data: Uint8Array;
}

function readUint32(data: Uint8Array, offset: number): number {
  return ((data[offset] << 24) | (data[offset + 1] << 16) | (data[offset + 2] << 8) | data[offset + 3]) >>> 0;
}

function writeUint32(value: number): Uint8Array {
  return new Uint8Array([(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]);
}

function latin1ToBytes(str: string): Uint8Array {
  const arr = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) arr[i] = str.charCodeAt(i) & 0xff;
  return arr;
}

function bytesToLatin1(arr: Uint8Array): string {
  let s = '';
  for (let i = 0; i < arr.length; i++) s += String.fromCharCode(arr[i]);
  return s;
}

/** CRC32（标准 0xEDB88320 查表法） */
const crc32Table = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = crc32Table[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** 从 PNG 二进制提取所有 chunk（含长度边界与 IEND 完整性校验，防止写出截断损坏 PNG） */
function extractChunks(data: Uint8Array): PngChunk[] {
  if (data.length < 8) throw new Error('不是有效的 PNG 文件');
  for (let i = 0; i < 8; i++) {
    if (data[i] !== PNG_SIGNATURE[i]) throw new Error('不是有效的 PNG 文件');
  }
  const chunks: PngChunk[] = [];
  let offset = 8;
  let sawIend = false;
  while (offset < data.length) {
    if (offset + 12 > data.length) {
      throw new Error('PNG 文件不完整或已损坏');
    }
    const length = readUint32(data, offset);
    if (offset + 12 + length > data.length) {
      throw new Error('PNG 文件不完整或已损坏');
    }
    const type = bytesToLatin1(data.slice(offset + 4, offset + 8));
    const chunkData = data.slice(offset + 8, offset + 8 + length);
    chunks.push({ type, data: chunkData });
    offset += 12 + length;
    if (type === 'IEND') {
      sawIend = true;
      break;
    }
  }
  if (!sawIend) {
    throw new Error('PNG 文件不完整或已损坏');
  }
  return chunks;
}

/** 把 chunk 列表编码回 PNG 二进制（每个 chunk 重算 CRC） */
function encodeChunks(chunks: PngChunk[]): Uint8Array {
  const parts: Uint8Array[] = [PNG_SIGNATURE];
  for (const chunk of chunks) {
    const typeBytes = latin1ToBytes(chunk.type);
    const crcInput = new Uint8Array(4 + chunk.data.length);
    crcInput.set(typeBytes, 0);
    crcInput.set(chunk.data, 4);
    parts.push(writeUint32(chunk.data.length), typeBytes, chunk.data, writeUint32(crc32(crcInput)));
  }
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) { out.set(p, pos); pos += p.length; }
  return out;
}

/** 取 tEXt chunk 的 keyword（null 分隔前半段） */
function textChunkKeyword(chunk: PngChunk): string | null {
  if (chunk.type !== 'tEXt') return null;
  const sep = chunk.data.indexOf(0);
  if (sep === -1) return null;
  return bytesToLatin1(chunk.data.slice(0, sep));
}

export function embedCharaInPng(originalPng: ArrayBuffer, cardJson: unknown): Uint8Array {
  const chunks = extractChunks(new Uint8Array(originalPng));

  const filtered = chunks.filter((c) => {
    const kw = textChunkKeyword(c);
    return kw !== 'chara' && kw !== 'ccv3';
  });

  const jsonStr = JSON.stringify(cardJson);
  const base64Value = btoa(unescape(encodeURIComponent(jsonStr)));
  const keyword = latin1ToBytes('chara');
  const value = latin1ToBytes(base64Value);
  const charaData = new Uint8Array(keyword.length + 1 + value.length);
  charaData.set(keyword, 0);
  charaData[keyword.length] = 0;
  charaData.set(value, keyword.length + 1);

  const iendIdx = filtered.findIndex((c) => c.type === 'IEND');
  const charaChunk: PngChunk = { type: 'tEXt', data: charaData };
  if (iendIdx !== -1) filtered.splice(iendIdx, 0, charaChunk);
  else filtered.push(charaChunk);

  return encodeChunks(filtered);
}

export function embedCharaInPngBlob(originalPng: ArrayBuffer, cardJson: unknown): Blob {
  return new Blob([embedCharaInPng(originalPng, cardJson) as BlobPart], { type: 'image/png' });
}

export const __test = { extractChunks, encodeChunks, crc32, textChunkKeyword };
