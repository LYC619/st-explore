// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import { BAIBAI_PIN, linkBaiBaiModule, readBaiBaiZip, validateBaiBaiPackage } from '@/lib/roleplay/baibai-package';
import { readTavernHelperZip } from '@/lib/roleplay/tavern-helper-package';

describe('verified roleplay extension packages', () => {
  it('rejects unverified, multi-manifest, and path-traversal BaiBai and TavernHelper packages', () => {
    const baibai = {
      id: 'ST-BaiBai-Book' as const, version: '1.2.7' as const, sourceCommit: BAIBAI_PIN.commit, installedAt: 1,
      files: {
        'manifest.json': JSON.stringify({ version: '1.2.7', js: 'dist/index.js?ver=1.2.7', generate_interceptor: 'bbs_generateInterceptor' }),
        'dist/index.js': 'globalThis.unverified = true;',
        'dist/index.css': '',
      },
    };
    expect(() => validateBaiBaiPackage(baibai)).toThrow(/原版/);
    expect(() => linkBaiBaiModule(baibai)).toThrow(/原版/);
    const manifest = strToU8('{}');
    expect(() => readBaiBaiZip(zipSync({ 'first/manifest.json': manifest, 'second/manifest.json': manifest }))).toThrow(/仅有一个/);
    expect(() => readBaiBaiZip(zipSync({ '../plugin/manifest.json': manifest }))).toThrow();
    expect(() => readTavernHelperZip(zipSync({ 'a/manifest.json': manifest, 'b/manifest.json': manifest }))).toThrow(/只有一个/);
    expect(() => readTavernHelperZip(zipSync({ 'a/manifest.json': manifest }))).toThrow(/原版/);
  });
});
