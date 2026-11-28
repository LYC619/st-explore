import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8');
const themes = read('src/themes.css');
const index = read('src/index.css');

const THEMES = ['cocoa', 'ink', 'midnight', 'cream'] as const;

const MAPPED_SHADCN_VARS = [
  '--background',
  '--foreground',
  '--card',
  '--card-foreground',
  '--popover',
  '--popover-foreground',
  '--secondary',
  '--secondary-foreground',
  '--muted',
  '--muted-foreground',
  '--accent',
  '--accent-foreground',
  '--sidebar-background',
  '--sidebar-foreground',
  '--sidebar-accent',
  '--sidebar-accent-foreground',
];

const UNMAPPED_SHADCN_VARS = ['--border', '--input', '--sidebar-border', '--destructive'];

const ALL_SHADCN_VARS = [
  ...MAPPED_SHADCN_VARS,
  ...UNMAPPED_SHADCN_VARS,
  '--primary',
  '--ring',
  '--sidebar-primary',
  '--sidebar-ring',
  '--primary-foreground',
  '--destructive-foreground',
];

function firstRootBlock(css: string): string {
  const block = css.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1];
  if (!block) throw new Error('missing :root block');
  return block;
}

function themeBlock(css: string, theme: string): string {
  const match = css.match(new RegExp(`\\[data-theme="${theme}"\\]\\s*\\{([\\s\\S]*?)\\n\\}`));
  if (!match) throw new Error(`missing theme block: ${theme}`);
  return match[1];
}

function declaration(block: string, name: string): string | undefined {
  return block.match(new RegExp(`${name}\\s*:\\s*([^;]+);`))?.[1]?.trim();
}

describe('主题 token 级联与 shadcn 适配层', () => {
  it('主题映射的 :root 兜底只在 themes.css 中，不被 index.css 的 :root 覆盖', () => {
    const themesRoot = firstRootBlock(themes);
    const indexRoot = firstRootBlock(index);

    for (const name of [...MAPPED_SHADCN_VARS, '--border', '--input', '--sidebar-border']) {
      expect(themesRoot, `themes.css 缺少 ${name} 的兜底`).toMatch(new RegExp(`${name}:`));
      expect(indexRoot, `index.css 不应重新声明 ${name}`).not.toMatch(new RegExp(`${name}:`));
    }
  });

  it.each(THEMES)('%s 的 shadcn 颜色变量全部映射到项目内已定义的裸 HSL 三元组', (theme) => {
    const block = themeBlock(themes, theme);
    const root = firstRootBlock(themes);
    for (const name of MAPPED_SHADCN_VARS) {
      const value = declaration(block, name);
      expect(value, `${theme} 缺 ${name} 的映射`).toMatch(/^var\(--[a-z-]+-hsl\)$/);
      const target = value!.slice(4, -1);
      const triplet = declaration(block, target) ?? declaration(root, target);
      expect(triplet, `${theme} 的 ${name} 指向了未定义的 ${target}`).toMatch(/^-?[\d.]+ [\d.]+% [\d.]+%$/);
    }
  });

  it('index.css 不再逐主题重复定义 shadcn 颜色', () => {
    const offenders: string[] = [];
    for (const theme of THEMES) {
      const block = index.match(new RegExp(`\\[data-theme="${theme}"\\]\\s*\\{([\\s\\S]*?)\\n  \\}`))?.[1];
      if (!block) continue;
      for (const name of ALL_SHADCN_VARS) {
        if (declaration(block, name)) offenders.push(`${theme} ${name}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
