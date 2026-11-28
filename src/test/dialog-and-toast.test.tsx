import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet';
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogTitle } from '@/components/ui/alert-dialog';
import { Toast, ToastAction, ToastClose, ToastDescription, ToastProvider, ToastTitle, ToastViewport } from '@/components/ui/toast';
import { Toaster } from '@/components/ui/toaster';
import { toast } from '@/hooks/use-toast';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  document.body.innerHTML = '';
});

describe('Toast & Dialog modal coordination', () => {
  it('dismisses existing notifications when Dialog or AlertDialog opens without bringing them back', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    const render = async (open: boolean, alert = false) => act(async () => root!.render(
      <>
        <Toaster />
        {alert ? (
          <AlertDialog open={open}>
            <AlertDialogContent><AlertDialogTitle>确认</AlertDialogTitle><AlertDialogDescription>说明</AlertDialogDescription></AlertDialogContent>
          </AlertDialog>
        ) : (
          <Dialog open={open}>
            <DialogContent><DialogTitle>编辑</DialogTitle><DialogDescription>说明</DialogDescription></DialogContent>
          </Dialog>
        )}
      </>,
    ));
    await render(false);
    await act(async () => { toast({ title: '旧操作提示' }); });
    expect(document.body.textContent).toContain('旧操作提示');
    await render(true);
    expect(document.body.textContent).not.toContain('旧操作提示');
    await render(false);
    expect(document.body.textContent).not.toContain('旧操作提示');
    await act(async () => { toast({ title: '另一条提示' }); });
    await render(true, true);
    expect(document.body.textContent).not.toContain('另一条提示');
  });

  it('keeps ToastClose and ToastAction always visible without hover and with touch tap-target sizing', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <ToastProvider>
          <Toast open>
            <ToastTitle>已保存</ToastTitle>
            <ToastDescription>永久留存</ToastDescription>
            <ToastAction altText="撤销">撤销</ToastAction>
            <ToastClose />
          </Toast>
          <ToastViewport />
        </ToastProvider>,
      );
    });
    const closeClass = document.querySelector<HTMLElement>('[toast-close]')!.className;
    expect(closeClass).toContain('opacity-100');
    expect(closeClass).not.toContain('opacity-0');
    expect(closeClass.split(/\s+/)).toContain('tap-target');
    const action = [...document.querySelectorAll<HTMLElement>('button')].find((n) => n.textContent === '撤销')!;
    expect(action.className).not.toContain('opacity-0');
  });

  it.each(['dialog', 'sheet', 'alert'] as const)('%s confines its modal effects and dismissal to the child document', async (kind) => {
    const host = document.createElement('div');
    const frame = document.createElement('iframe');
    document.body.append(host, frame);
    root = createRoot(host);
    const child = frame.contentDocument!;
    const RootComponent = kind === 'dialog' ? Dialog : kind === 'sheet' ? Sheet : AlertDialog;
    const Content = kind === 'dialog' ? DialogContent : kind === 'sheet' ? SheetContent : AlertDialogContent;
    const Title = kind === 'dialog' ? DialogTitle : kind === 'sheet' ? SheetTitle : AlertDialogTitle;
    function Harness() {
      const [open, setOpen] = useState(true);
      return (
        <>
          <button onClick={() => setOpen(true)}>Open</button>
          <RootComponent open={open} onOpenChange={setOpen}>
            <Content container={child.body}>
              <Title>Synthetic modal</Title>
              {kind === 'alert' ? <AlertDialogCancel>Cancel</AlertDialogCancel> : <button>Inside</button>}
            </Content>
          </RootComponent>
        </>
      );
    }
    await act(async () => root!.render(<Harness />));
    expect(child.querySelector('[aria-modal="true"]')).toBeTruthy();
    expect(document.body.style.overflow).not.toBe('hidden');
    expect(document.body).not.toHaveAttribute('data-scroll-locked');
    expect(document.body.style.pointerEvents).not.toBe('none');
    expect(child.body.style.overflow).toBe('hidden');
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(child.querySelector('[aria-modal="true"]')).toBeTruthy();
    await act(async () => child.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(child.querySelector('[aria-modal="true"]')).toBeNull();
    expect(child.body.style.overflow).toBe('');
    await act(async () => host.querySelector('button')!.click());
    await act(async () => child.querySelector('[data-foreign-dialog-overlay]')!.dispatchEvent(new MouseEvent('pointerdown', { button: 0, bubbles: true })));
    expect(child.querySelector('[aria-modal="true"]')).toBeNull();
    if (kind === 'alert') {
      await act(async () => host.querySelector('button')!.click());
      await act(async () => child.querySelector<HTMLButtonElement>('button')!.click());
      expect(child.querySelector('[aria-modal="true"]')).toBeNull();
    }
  });
});
