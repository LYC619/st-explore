import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { formatBuildInfo } from '@/lib/build-info';
import { formatListTime, formatFullTime } from '@/lib/time-display';
import { useGridColumns } from '@/hooks/use-grid-columns';
import { shouldIgnoreGlobalShortcut } from '@/lib/keyboard-shortcuts';

describe('visible build identity & time display', () => {
  it('uses China calendar date, marks uncommitted changes, and distinguishes unavailable metadata', () => {
    expect(formatBuildInfo({ version: '0.9.9', commit: 'abc123', dirty: true, builtAt: '2026-11-11T18:00:00Z' }))
      .toBe('0.9.9 · abc123 · 2026-11-12 · 含未提交改动');
    expect(formatBuildInfo({}, '0.9.9')).toBe('0.9.9 · 提交未知 · 时间未知 · 改动状态未知');
    expect(formatBuildInfo({ version: '0.9.9', commit: 'abc', dirty: false, builtAt: 'invalid' }))
      .toBe('0.9.9 · abc · 时间未知');
  });

  it('formats relative times up to 7 days, calendar dates after 7 days, and zero-padded full time', () => {
    const NOW = new Date('2026-08-01T12:00:00').getTime();
    const MIN = 60_000;
    const DAY = 24 * 60 * MIN;
    expect(formatListTime(NOW - 30_000, NOW)).toBe('刚刚');
    expect(formatListTime(NOW - 38 * MIN, NOW)).toBe('38 分钟前');
    expect(formatListTime(NOW - 5 * 60 * MIN, NOW)).toBe('5 小时前');
    expect(formatListTime(NOW - 5 * DAY, NOW)).toBe('5 天前');
    expect(formatListTime(NOW - 7 * DAY, NOW)).toBe('7 天前');
    expect(formatListTime(NOW - 8 * DAY, NOW)).toBe('2026/7/24');
    expect(formatListTime(new Date('2025-05-01T10:00:00').getTime(), NOW)).toBe('2025/5/1');
    expect(formatFullTime(new Date('2026-08-01T09:05:00').getTime())).toBe('2026/8/1 09:05');
  });
});

describe('useGridColumns & keyboard shortcut scope', () => {
  it('measures a grid mounted after loading and reconnects after switching views', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const measure = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1000);
    const observe = vi.fn();
    const disconnect = vi.fn();
    vi.stubGlobal('ResizeObserver', class { observe = observe; disconnect = disconnect; });
    function Grid({ ready }: { ready: boolean }) {
      const { ref, cols } = useGridColumns(240);
      return <><output>{cols}</output>{ready && <div ref={ref} />}</>;
    }
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      act(() => root.render(<Grid ready={false} />));
      act(() => root.render(<Grid ready />));
      expect(container.querySelector('output')!.textContent).toBe('3');
      expect(observe).toHaveBeenCalledTimes(1);
      act(() => root.render(<Grid ready={false} />));
      expect(disconnect).toHaveBeenCalledOnce();
      act(() => root.render(<Grid ready />));
      expect(observe).toHaveBeenCalledTimes(2);
    } finally {
      act(() => root.unmount());
      measure.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  function eventFrom(target: HTMLElement, key = 'Escape') {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    Object.defineProperty(event, 'target', { value: target });
    return event;
  }
  function withRole(role: string) {
    const element = document.createElement('div');
    element.setAttribute('role', role);
    return element;
  }

  it.each([
    ['文本输入框', document.createElement('input')],
    ['多行文本框', document.createElement('textarea')],
    ['滑块', withRole('slider')],
    ['菜单', withRole('menu')],
    ['列表框', withRole('listbox')],
    ['弹窗', withRole('dialog')],
  ])('忽略来自%s的按键', (_label, target) => {
    expect(shouldIgnoreGlobalShortcut(eventFrom(target))).toBe(true);
  });

  it('区分按钮激活键（Space/Enter）与阅读器导航键（ArrowRight/Escape），并忽略 defaultPrevented 事件', () => {
    const button = document.createElement('button');
    const content = document.createElement('article');
    expect(shouldIgnoreGlobalShortcut(eventFrom(button, ' '))).toBe(true);
    expect(shouldIgnoreGlobalShortcut(eventFrom(button, 'Enter'))).toBe(true);
    expect(shouldIgnoreGlobalShortcut(eventFrom(content, ' '))).toBe(false);
    expect(shouldIgnoreGlobalShortcut(eventFrom(button, 'ArrowRight'))).toBe(false);
    expect(shouldIgnoreGlobalShortcut(eventFrom(button, 'Escape'))).toBe(false);

    const handled = eventFrom(content, 'ArrowRight');
    handled.preventDefault();
    expect(shouldIgnoreGlobalShortcut(handled)).toBe(true);
  });
});
