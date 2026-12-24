import { useSyncExternalStore } from 'react';

/**
 * Portrait screens - a monitor turned on its side, a large tablet - are short of
 * width and have height to spare, the opposite of what the normal layout is
 * built for. There the menu moves to the top, the video takes the full width,
 * and the queue and the chat sit side by side beneath it.
 *
 * The mode is an attribute on <html> rather than a media query, so the CSS and
 * the components that render differently can never disagree about it.
 */
export type LayoutMode = 'portrait' | 'normal';

/** Below this two panels side by side are too narrow; the phone layout is better. */
const MIN_WIDTH = 700;
/** Tall enough that a full-width 16:9 video still leaves room for the panels. */
const MIN_RATIO = 1.3;

let mode: LayoutMode = 'normal';
const listeners = new Set<() => void>();

const measure = (): LayoutMode =>
  window.innerWidth >= MIN_WIDTH && window.innerHeight / window.innerWidth >= MIN_RATIO ? 'portrait' : 'normal';

const isTyping = () => /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName ?? '');

function update(): void {
  const next = measure();
  if (next === mode) return;
  // An on-screen keyboard halves the window. Switching then would rebuild the
  // panel being typed in and drop the focus, so wait until the field is left.
  if (isTyping()) return;
  mode = next;
  document.documentElement.dataset.layout = mode;
  listeners.forEach((fn) => fn());
}

export function installLayoutMode(): void {
  mode = measure();
  document.documentElement.dataset.layout = mode;
  window.addEventListener('resize', update);
  // Not at once: leaving a field also closes an on-screen keyboard, and until it
  // is gone the window still measures short. Judged too early, the layout would
  // flip twice and take a half-written chat message with it.
  document.addEventListener('focusout', () => window.setTimeout(update, 600));
}

export function useLayoutMode(): LayoutMode {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    () => mode
  );
}
