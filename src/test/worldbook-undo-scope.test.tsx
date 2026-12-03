import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { ToastAction } from '@/components/ui/toast';
import { useBatchSelection, type BatchSelection } from '@/hooks/use-batch-selection';
import { useWorldBookDraftState } from '@/hooks/use-worldbook-draft-state';
import { useWorldbookEntries, type WorldbookEntryActions } from '@/hooks/use-worldbook-entries';
import { useWorldbookOperationScope, type WorldbookOperationScope } from '@/hooks/use-worldbook-operation-scope';
import { setActiveVault } from '@/lib/vault/active';
import { DEFAULT_ENTRY, type WorldBook } from '@/types/worldbook';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const book = (name: string): WorldBook => ({ entries: Object.fromEntries([0, 1, 2].map(uid => [String(uid), {
  ...DEFAULT_ENTRY, uid, enabled: false, comment: `${name}-${uid}`, content: `${name} content ${uid}`,
}])) });
const roots: Root[] = [];
afterEach(() => { act(() => roots.splice(0).forEach(root => root.unmount())); });

function setup(strict = false) {
  let draft!: ReturnType<typeof useWorldBookDraftState>;
  let scope!: WorldbookOperationScope;
  let batch!: BatchSelection;
  let entries!: WorldbookEntryActions;
  const undos: (() => void)[] = [];
  const toast = vi.fn(() => ({ id: 'synthetic-toast', dismiss: vi.fn(), update: vi.fn() }));
  function Harness() {
    draft = useWorldBookDraftState(book('A'));
    scope = useWorldbookOperationScope();
    const options = {
      operationScope: scope, worldbook: draft.worldbook, setWorldbook: draft.setWorldbook,
      selectedUid: null, clearSelectedEntry: vi.fn(), toast,
      renderUndoAction: (undo: () => void) => {
        undos.push(undo);
        return <ToastAction altText="撤销">撤销</ToastAction>;
      },
    };
    batch = useBatchSelection({ ...options, filteredEntries: Object.entries(draft.worldbook?.entries ?? {}) });
    entries = useWorldbookEntries({ ...options, selectEntry: vi.fn(), switchToEditTab: vi.fn() });
    return null;
  }
  const root = createRoot(document.createElement('div'));
  roots.push(root);
  act(() => root.render(strict ? <StrictMode><Harness /></StrictMode> : <Harness />));
  return {
    get draft() { return draft; }, get scope() { return scope; }, get batch() { return batch; },
    get entries() { return entries; }, undos, toast,
    select: (key = '0') => act(() => { batch.enterBatchMode(); batch.toggleBatchItem(key, true); }),
    enable: () => act(() => batch.applyBatch(() => ({ enabled: true }), { title: 'enabled', description: 'synthetic' })),
    // The page invalidates synchronously when it accepts a target, before hydrating it.
    replace: (next: WorldBook) => act(() => { scope.invalidate(); draft.hydrateWorldbook(next); }),
    remount: () => { act(() => root.render(null)); act(() => root.render(<Harness />)); },
    unmount: () => act(() => root.render(null)),
  };
}

it('keeps same-book selection and batch undo across editing and save acknowledgements', () => {
  const state = setup(true);
  state.select();
  act(() => state.entries.updateEntry('1', { ...state.draft.worldbook!.entries['1'], content: 'edited in A' }));
  state.enable();
  const undo = state.undos.at(-1)!;
  act(() => state.draft.markWorldbookClean(state.draft.worldbook));
  expect(state.batch.batchMode).toBe(true);
  expect([...state.batch.batchSelected]).toEqual(['0']);
  expect(state.draft.isDirty).toBe(false);
  act(undo);
  expect(state.draft.worldbook!.entries['0'].enabled).toBe(false);
  expect(state.draft.worldbook!.entries['1'].content).toBe('edited in A');
  expect(state.draft.isDirty).toBe(true);
});

it('cannot use an old batch undo to overwrite B or consume B’s new undo', () => {
  const state = setup(); state.select(); state.enable();
  const oldUndo = state.undos.at(-1)!;
  state.replace(book('B'));
  act(oldUndo);
  expect(state.draft.worldbook).toEqual(book('B'));
  expect(state.draft.isDirty).toBe(false);
  state.select(); state.enable();
  const newUndo = state.undos.at(-1)!;
  act(oldUndo);
  expect(state.draft.worldbook!.entries['0']).toMatchObject({ comment: 'B-0', enabled: true });
  act(newUndo);
  expect(state.draft.worldbook).toEqual(book('B'));
});

it('never revives A’s old closure after A → B → A, even with a fresh A undo', () => {
  const state = setup(); state.select(); state.enable();
  const oldUndo = state.undos.at(-1)!;
  state.replace(book('B')); state.replace(book('A'));
  state.select(); state.enable();
  const currentUndo = state.undos.at(-1)!;
  act(oldUndo);
  expect(state.draft.worldbook!.entries['0'].enabled).toBe(true);
  act(currentUndo);
  expect(state.draft.worldbook!.entries['0'].enabled).toBe(false);
});

it('clears the mode, selection and Shift anchor when another book reuses the same entry keys', () => {
  const state = setup(); state.select();
  state.replace(book('B'));
  expect(state.batch.batchMode).toBe(false);
  expect(state.batch.batchSelected.size).toBe(0);
  act(() => { state.batch.enterBatchMode(); state.batch.toggleBatchItem('2', true, true); });
  expect([...state.batch.batchSelected]).toEqual(['2']);
  act(() => state.batch.toggleBatchItem('0', true, true));
  expect([...state.batch.batchSelected].sort()).toEqual(['0', '1', '2']);
});

it('resets Shift selection when leaving batch mode or clearing all selections in the same book', () => {
  const state = setup(); state.select();
  act(() => state.batch.exitBatchMode());
  act(() => { state.batch.enterBatchMode(); state.batch.toggleBatchItem('2', true, true); });
  expect([...state.batch.batchSelected]).toEqual(['2']);
  act(() => state.batch.deselectAll());
  act(() => state.batch.toggleBatchItem('0', true, true));
  expect([...state.batch.batchSelected]).toEqual(['0']);
});

it('invalidates old actions synchronously before the replacement render can commit', () => {
  const state = setup(); state.select(); state.enable();
  const staleBatch = state.batch, oldUndo = state.undos.at(-1)!;
  act(() => {
    state.scope.invalidate();
    state.draft.hydrateWorldbook(book('B'));
    oldUndo();
    staleBatch.applyBatch(() => ({ enabled: true }), { title: 'obsolete', description: '' });
    expect(staleBatch.removeSelected()).toBe(0);
    expect(staleBatch.selectedEntries()).toEqual([]);
  });
  expect(state.draft.worldbook).toEqual(book('B'));
  expect(state.draft.isDirty).toBe(false);
});

it('rejects pre-switch actions and resets selection when the vault changes away and back with the same book ID', () => {
  const state = setup(); state.select(); state.enable();
  const oldUndo = state.undos.at(-1)!;
  act(() => { setActiveVault(null); setActiveVault(null); oldUndo(); });
  expect(state.draft.worldbook!.entries['0'].enabled).toBe(true);
  expect(state.batch.batchMode).toBe(false);
  expect(state.batch.batchSelected.size).toBe(0);
  act(() => { state.batch.enterBatchMode(); state.batch.toggleBatchItem('2', true, true); });
  expect([...state.batch.batchSelected]).toEqual(['2']);
});

it('does not let an older toast use the latest batch snapshot in the same book', () => {
  const state = setup(); state.select(); state.enable();
  const oldUndo = state.undos.at(-1)!;
  act(() => state.batch.applyBatch(() => ({ comment: 'new A title' }), { title: 'renamed', description: '' }));
  const currentUndo = state.undos.at(-1)!;
  act(oldUndo);
  expect(state.draft.worldbook!.entries['0']).toMatchObject({ enabled: true, comment: 'new A title' });
  act(currentUndo);
  expect(state.draft.worldbook!.entries['0']).toMatchObject({ enabled: true, comment: 'A-0' });
});

it('provides single-delete undo with the real draft reducer and safely restores a reused UID only once', () => {
  const state = setup();
  act(() => state.entries.deleteEntry('0'));
  expect(state.undos).toHaveLength(1);
  expect(state.draft.worldbook!.entries['0']).toBeUndefined();
  const undo = state.undos[0];
  act(() => state.entries.updateEntry('1', { ...state.draft.worldbook!.entries['1'], uid: 0 }));
  act(undo); act(undo);
  const entries = Object.values(state.draft.worldbook!.entries);
  expect(entries).toHaveLength(3);
  expect(new Set(entries.map(entry => entry.uid)).size).toBe(3);
  expect(entries.filter(entry => entry.content === 'A content 0')).toHaveLength(1);
});

it('rejects single-delete undo across book changes, including a return to A', () => {
  const state = setup();
  act(() => state.entries.deleteEntry('0'));
  const afterDelete = state.draft.worldbook!, undo = state.undos[0];
  state.replace(book('B')); act(undo);
  expect(state.draft.worldbook).toEqual(book('B'));
  state.replace(afterDelete); act(undo);
  expect(state.draft.worldbook!.entries['0']).toBeUndefined();
});

it('invalidates both undo kinds on unmount and cannot revive them on a new mount', () => {
  const state = setup(); state.select(); state.enable();
  const batchUndo = state.undos.at(-1)!;
  act(() => state.entries.deleteEntry('1'));
  const deleteUndo = state.undos.at(-1)!;
  const calls = state.toast.mock.calls.length;
  state.unmount();
  act(() => { batchUndo(); deleteUndo(); });
  expect(state.toast).toHaveBeenCalledTimes(calls);
  state.remount();
  act(() => { batchUndo(); deleteUndo(); });
  expect(state.draft.worldbook).toEqual(book('A'));
  expect(state.draft.isDirty).toBe(false);
});

it('dismisses only its own undo toast on replacement, leaving unrelated notifications alone', () => {
  const state = setup(true); state.select(); state.enable();
  const own = state.toast.mock.results.at(-1)!.value;
  const unrelated = state.toast();
  state.replace(book('B'));
  expect(own.dismiss).toHaveBeenCalledOnce();
  expect(unrelated.dismiss).not.toHaveBeenCalled();
  state.select(); state.enable();
  const current = state.toast.mock.results.at(-1)!.value;
  act(state.undos[0]);
  expect(current.dismiss).not.toHaveBeenCalled();
  state.unmount();
  expect(current.dismiss).toHaveBeenCalledOnce();
  expect(unrelated.dismiss).not.toHaveBeenCalled();
});

it('dismisses an expired action registered after replacement without taking ownership of the new toast', () => {
  const state = setup();
  const oldScope = state.scope;
  state.replace(book('B')); state.select(); state.enable();
  const current = state.toast.mock.results.at(-1)!.value;
  const late = { dismiss: vi.fn() };
  act(() => oldScope.trackUndoToast(late));
  expect(late.dismiss).toHaveBeenCalledOnce();
  expect(current.dismiss).not.toHaveBeenCalled();
  act(() => setActiveVault(null));
  expect(current.dismiss).toHaveBeenCalledOnce();
});
