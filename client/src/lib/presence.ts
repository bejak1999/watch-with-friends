/**
 * Is this viewer looking at the picture? Normally that is this tab. While the
 * video plays in the sync window it is that window instead - the room's own tab
 * then sits behind it, which used to read as "not watching".
 */

let windowHidden: boolean | null = null;
const listeners = new Set<() => void>();

const tabHidden = () => document.visibilityState !== 'visible';

export function isHidden(): boolean {
  return windowHidden ?? tabHidden();
}

/** null: the picture is in this tab. Otherwise whether the sync window is hidden. */
export function setWindowHidden(hidden: boolean | null): void {
  const before = isHidden();
  windowHidden = hidden;
  if (isHidden() !== before) listeners.forEach((fn) => fn());
}

export function onHiddenChange(fn: () => void): () => void {
  listeners.add(fn);
  document.addEventListener('visibilitychange', fn);
  return () => {
    listeners.delete(fn);
    document.removeEventListener('visibilitychange', fn);
  };
}
