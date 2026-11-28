import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeleteConfirmDialog } from '@/components/DeleteConfirmDialog';
import { executeDeleteAction } from '@/lib/destructive-action';
import { createMemFs } from '@/lib/vault/fs';
import { createVault } from '@/lib/vault/vault-backend';
import { setActiveVault } from '@/lib/vault/active';
import { buildCharacterFromCard } from '@/lib/archive-db';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  document.body.innerHTML = '';
  setActiveVault(null);
});

async function renderFileDialog(onConfirm: (options: { deleteFiles: boolean }) => void | Promise<void>, onOpenChange = vi.fn()) {
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(
    <DeleteConfirmDialog
      open
      title="删除角色？"
      description="故事保留。"
      fileTarget={{ store: 'characters', id: 'char' }}
      onConfirm={onConfirm}
      onOpenChange={onOpenChange}
    />,
  ));
  return onOpenChange;
}

async function click(label: string) {
  const button = [...document.querySelectorAll('button')].find((b) => b.textContent === label)!;
  expect(button).toBeDefined();
  await act(async () => button.click());
}

async function fileVault() {
  const vault = createVault(createMemFs());
  setActiveVault(vault);
  await vault.repo('characters').put({ ...buildCharacterFromCard({ name: '角色' }), id: 'char' });
}

describe('DeleteConfirmDialog 文件选项与统一删除动作', () => {
  it('文件库默认保留原件（deleteFiles: false），勾选后传递 true', async () => {
    await fileVault();
    const confirmKeep = vi.fn();
    await renderFileDialog(confirmKeep);
    const box = document.querySelector<HTMLInputElement>('input[type=checkbox]');
    expect(box).not.toBeNull();
    expect(box!.checked).toBe(false);
    await click('确认删除');
    expect(confirmKeep).toHaveBeenCalledWith({ deleteFiles: false });

    await act(async () => root!.unmount());
    root = undefined;
    document.body.innerHTML = '';

    const confirmDelete = vi.fn();
    await renderFileDialog(confirmDelete);
    await act(async () => document.querySelector<HTMLInputElement>('input[type=checkbox]')!.click());
    await click('确认删除');
    expect(confirmDelete).toHaveBeenCalledWith({ deleteFiles: true });
  });

  it('浏览器模式隐藏文件复选框，删除失败保留弹窗并显示原因', async () => {
    const changed = await renderFileDialog(async () => { throw new Error('磁盘拒绝'); });
    expect(document.querySelector('input[type=checkbox]')).toBeNull();
    await click('确认删除');
    expect(changed).not.toHaveBeenCalledWith(false);
    expect(document.querySelector('[role=alert]')).toHaveTextContent('磁盘拒绝');
  });

  it('显示影响说明，取消不执行，确认才执行；executeDeleteAction 区分成功与失败回调', async () => {
    const onConfirm = vi.fn();
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <DeleteConfirmDialog
          open
          title="删除测试资产？"
          description="该资产被 2 张角色卡引用。"
          onOpenChange={vi.fn()}
          onConfirm={onConfirm}
        />,
      );
    });
    expect(document.body.textContent).toContain('该资产被 2 张角色卡引用');
    await click('取消');
    expect(onConfirm).not.toHaveBeenCalled();
    await click('确认删除');
    expect(onConfirm).toHaveBeenCalledOnce();

    const onSuccess = vi.fn();
    const onFailure = vi.fn();
    await expect(executeDeleteAction(async () => {}, { onSuccess, onFailure })).resolves.toBe(true);
    expect(onSuccess).toHaveBeenCalledOnce();
    expect(onFailure).not.toHaveBeenCalled();

    const error = new Error('磁盘不可写');
    await expect(executeDeleteAction(async () => { throw error; }, { onSuccess, onFailure })).resolves.toBe(false);
    expect(onFailure).toHaveBeenCalledWith(error);
  });
});
