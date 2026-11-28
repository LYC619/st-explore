import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

const ipc = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke: ipc }));
vi.mock('@/lib/runtime', () => ({ isTauri: () => true }));

import { createDiagnosticReporter, diagnosticForError, installGlobalDiagnostics, sanitizeDiagnostic } from '@/lib/diagnostics';
import { AboutSettingsPanel } from '@/components/GlobalSettings';

let root: Root | undefined;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  document.body.innerHTML = '';
  vi.clearAllMocks();
});

describe('private diagnostic sanitization and global listeners', () => {
  it('never forwards parse text, bearer keys, or extra fields, and aggregates repeated events safely', async () => {
    const error = new SyntaxError('Unexpected token "synthetic-card" sk-SYNTHETIC Bearer secret in JSON');
    const result = diagnosticForError(error, 'error', 'C:/synthetic-card/private-chat.json');
    const payload = JSON.stringify(sanitizeDiagnostic({ ...result, host: 'sk-SYNTHETIC', model: 'synthetic-card', ...{ message: error.message } }));
    expect(result.category).toBe('syntax');
    for (const value of ['synthetic-card', 'sk-SYNTHETIC', 'Bearer', 'private-chat', 'message']) {
      expect(payload).not.toContain(value);
    }

    let now = 0;
    const sink = vi.fn();
    const reporter = createDiagnosticReporter(sink, () => now);
    const event = diagnosticForError(new Error('synthetic'), 'error', 'source:1');
    reporter.report(event); reporter.report(event); reporter.report(event);
    expect(sink).toHaveBeenCalledTimes(1);
    now = 5001; reporter.report(event);
    expect(sink).toHaveBeenCalledTimes(3);
    expect(sink.mock.calls[1][0].count).toBe(2);

    const failing = createDiagnosticReporter(() => Promise.reject(new Error('offline')));
    expect(() => failing.report({ event: 'vault', operation: 'open' })).not.toThrow();
    await Promise.resolve();
  });

  it('global error and rejection listeners report sanitized fields without cancelling events', () => {
    ipc.mockResolvedValue(undefined);
    const target = new EventTarget();
    const dispose = installGlobalDiagnostics(target as Window);
    const error = new ErrorEvent('error', {
      error: new SyntaxError('synthetic-private-json'), filename: 'synthetic-private-file', lineno: 1, colno: 2, cancelable: true,
    });
    target.dispatchEvent(error); target.dispatchEvent(error);
    expect(ipc).toHaveBeenCalledTimes(1);
    expect(error.defaultPrevented).toBe(false);

    const rejection = new Event('unhandledrejection', { cancelable: true });
    Object.defineProperty(rejection, 'reason', { value: new Error('Bearer sk-SYNTHETIC') });
    target.dispatchEvent(rejection);
    expect(ipc).toHaveBeenCalledTimes(2);
    const output = JSON.stringify(ipc.mock.calls);
    for (const text of ['synthetic-private-json', 'synthetic-private-file', 'Bearer', 'sk-SYNTHETIC']) {
      expect(output).not.toContain(text);
    }
    expect(rejection.defaultPrevented).toBe(false);
    dispose();
    const count = ipc.mock.calls.length;
    target.dispatchEvent(error);
    expect(ipc).toHaveBeenCalledTimes(count);
  });
});

describe('native diagnostics in the actual about panel', () => {
  async function renderPanel() {
    const host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    await act(async () => { root!.render(<AboutSettingsPanel />); });
  }
  const logButton = () => [...document.querySelectorAll('button')].find(b => b.textContent === '打开日志文件夹')!;

  it.each(['normal', 'redirected'] as const)('keeps unvalidated %s signals out of UI and opens dedicated log command', async status => {
    ipc.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_environment_info') {
        return { status, nominalPath: 'C:/synthetic/config', resolvedPath: 'C:/synthetic/Packages/Test/LocalCache/config', packageIdentity: 'Synthetic.Test', logAvailable: true };
      }
      return undefined;
    });
    await renderPanel();
    expect(document.body).not.toHaveTextContent('配置位置：');
    expect(document.body).not.toHaveTextContent('C:/synthetic');
    await act(async () => { logButton().click(); });
    expect(ipc).toHaveBeenCalledWith('open_log_directory');
  });

  it('disables log button when environment lookup fails', async () => {
    ipc.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_environment_info') throw new Error('synthetic failure');
      return undefined;
    });
    await renderPanel();
    expect(document.body).not.toHaveTextContent('配置位置：');
    expect(logButton()).toBeDisabled();
  });
});
