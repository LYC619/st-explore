import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { RequestComparison } from '@/components/roleplay/RequestComparison';
import { captureRequest } from '@/lib/roleplay/request-diagnostics';
import type { ChatProcess } from '@/lib/roleplay/process-log';
import { tokenizeTavern } from '@/lib/roleplay/tokenizer';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('request comparison token estimate', () => {
  it.each(['messages', 'contents'] as const)('imports and estimates %s through the UI', async field => {
    const messages = field === 'contents' ? [{ role: 'user', parts: [{ text: 'synthetic text' }] }]
      : [{ role: 'user', content: 'synthetic text' }];
    const snapshot = captureRequest({ [field]: messages });
    const turn: ChatProcess = { id: 'latest', key: 'synthetic', storyId: 'story', branchId: null,
      fileName: 'synthetic', type: 'normal', startedAt: 1, status: 'succeeded', events: [], finalRequest: snapshot };
    const container = document.createElement('div'); document.body.append(container);
    const root = createRoot(container);
    const button = (label: string) => Array.from(container.querySelectorAll('button')).find(item => item.textContent === label)!;
    try {
      await act(async () => root.render(<RequestComparison turns={[turn]} />));
      const input = container.querySelector('textarea')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, JSON.stringify(snapshot));
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => button('读取粘贴请求').click());
      expect(button('估算消息 token')).not.toBeDisabled();
      await act(async () => button('估算消息 token').click());
      expect(container.querySelector('[role=alert]')).toBeNull();
      const expected = tokenizeTavern('/api/tokenizers/openai/count?model=', messages).token_count;
      expect(container.textContent).toContain(`左 ${expected} → 右 ${expected}`);
    } finally { await act(async () => root.unmount()); container.remove(); }
  });
});
