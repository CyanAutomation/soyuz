const listItemSelector = "[data-focus-item-id]";
const focusKeySelector = "[data-focus-key]";

export interface ListFocusSnapshot {
  itemId: string;
  focusKey: string;
}

export type ListFocusRestoreResult = "unchanged" | "restored" | "missing-item" | "missing-control";

/** Mark a reusable list item with the stable identity used to restore focus. */
export function setListFocusItemId<T extends HTMLElement>(item: T, itemId: string): T {
  item.dataset.focusItemId = itemId;
  return item;
}

/** Give a focusable descendant a key that remains stable when its item is rebuilt. */
export function setListFocusKey<T extends HTMLElement>(control: T, focusKey: string): T {
  control.dataset.focusKey = focusKey;
  return control;
}

/** Capture focus only when it is inside a keyed item in this list. */
export function captureListFocus(container: HTMLElement, activeElement: Element | null): ListFocusSnapshot | null {
  if (!activeElement || !container.contains(activeElement)) return null;
  const item = activeElement.closest<HTMLElement>(listItemSelector);
  const control = activeElement.closest<HTMLElement>(focusKeySelector);
  const itemId = item?.dataset.focusItemId;
  const focusKey = control?.dataset.focusKey;
  if (!item || !control || !itemId || !focusKey || !item.contains(control)) return null;
  return { itemId, focusKey };
}

/** Restore focus to the matching item and control, or a stable list fallback. */
export function restoreListFocus(
  container: HTMLElement,
  snapshot: ListFocusSnapshot | null,
  fallback: HTMLElement | null,
): ListFocusRestoreResult {
  if (!snapshot) return "unchanged";
  const item = [...container.querySelectorAll<HTMLElement>(listItemSelector)]
    .find((candidate) => candidate.dataset.focusItemId === snapshot.itemId);
  if (!item) {
    fallback?.focus();
    return "missing-item";
  }
  const control = [...item.querySelectorAll<HTMLElement>(focusKeySelector)]
    .find((candidate) => candidate.dataset.focusKey === snapshot.focusKey);
  if (control) {
    control.focus();
    return "restored";
  }
  fallback?.focus();
  return "missing-control";
}
