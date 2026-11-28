import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('点击热区与基础控件尺寸契约', () => {
  it('index.css 定义 .tap-target 32px 最小热区，且 .hover-reveal 仅在真悬停设备上隐藏', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8');
    const rule = css.match(/\.tap-target::after\s*\{([\s\S]*?)\}/)?.[1] ?? '';

    expect(rule).toMatch(/min-width:\s*32px/);
    expect(rule).toMatch(/min-height:\s*32px/);
    expect(rule).toMatch(/position:\s*absolute/);
    expect(rule).toMatch(/width:\s*100%/);
    expect(rule).toMatch(/height:\s*100%/);
    expect(css).toMatch(/@media\s*\(hover:\s*hover\)[\s\S]*?\.hover-reveal/);
  });

  it('小尺寸 Button 合并调用方 className 之后仍保留 tap-target，Checkbox 默认带 tap-target', async () => {
    await act(async () => {
      root.render(
        <div>
          <Button size="icon" className="h-6 w-6">x</Button>
          <Checkbox />
        </div>,
      );
    });

    const buttons = container.querySelectorAll('button');
    expect(buttons[0].className.split(/\s+/)).toContain('tap-target');
    expect(buttons[0].className).toContain('h-6');
    expect(buttons[1].className.split(/\s+/)).toContain('tap-target');
  });

  it('Input size 档位不透传为原生 DOM size 属性，保留移动端 16px 防放大并允许行内 className 覆盖', async () => {
    await act(async () => {
      root.render(<Input size="lg" className="px-1" aria-label="输入框" />);
    });

    const input = container.querySelector('input')!;
    expect(input.hasAttribute('size')).toBe(false);
    expect(input.className).toContain('text-base');
    expect(input.className).toContain('px-1');
    expect(input.className).not.toContain('px-3');
  });
});
