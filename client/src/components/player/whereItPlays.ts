/**
 * Where a video plays for this viewer: in the room whenever the embed or a
 * restream can do it, and in the sync window only when neither can.
 *
 * Finding out takes a moment - the embed has to load, and yt-dlp may have to
 * have a look. While the window is open the next video is therefore asked about
 * in advance, so that one restricted video can follow another without a gap.
 */

import { useSyncExternalStore } from 'react';
import { api, type QueueItem } from '../../lib/api';
import { diag } from '../../lib/diag';
import { askEmbed } from './adapters';

type Media = Pick<QueueItem, 'source' | 'sourceId'>;

export interface Answer {
  place: 'room' | 'window';
  /** Why the room cannot play it, in words for the viewer. */
  reason?: string;
  /** Only assumed, because the embed got stuck on another one. Trying again may work. */
  assumed?: boolean;
}

/** YouTube videos asked about since this page was loaded, by video id. */
const answers = new Map<string, Answer>();
const asking = new Set<string>();
const listeners = new Set<() => void>();
let changes = 0;
/** The embed loads for this viewer but does not start, a bot check for example. It cannot be asked about that. */
let stuck = false;

/** Null: nobody has looked yet. */
export function placeOf(item: Media): Answer | null {
  if (item.source === 'external') return { place: 'window' };
  if (item.source !== 'youtube') return { place: 'room' };
  return answers.get(item.sourceId) ?? null;
}

export function learnPlace(item: Media, answer: Answer): void {
  answers.set(item.sourceId, answer);
  changes += 1;
  listeners.forEach((fn) => fn());
}

/** The viewer went to the window because the embed would not start: the next ones would not either. */
export function embedIsStuck(is: boolean): void {
  if (is === stuck) return;
  stuck = is;
  answers.clear();
}

/** Always ends in an answer. If in doubt it is the window: that one is open and works. */
export async function findPlace(item: Media): Promise<void> {
  if (placeOf(item) || asking.has(item.sourceId)) return;
  asking.add(item.sourceId);
  const from = Date.now();
  const embed = stuck ? 'stuck' : await askEmbed(item.sourceId);
  let answer: Answer = embed === 'stuck' ? { place: 'window', assumed: true } : { place: embed === 'plays' ? 'room' : 'window' };
  if (embed === 'refused') {
    try {
      // The server remembers the stream, so playing it later starts at once.
      await api.post('/restream/resolve', { source: item.source, sourceId: item.sourceId });
      answer = { place: 'room' };
    } catch (err) {
      answer.reason = err instanceof Error ? err.message : undefined;
    }
  }
  asking.delete(item.sourceId);
  diag('win-place', { place: answer.place, embed, ms: Date.now() - from });
  learnPlace(item, answer);
}

let companion: HTMLIFrameElement | null = null;

/**
 * Chrome lets an embed start with sound only if a frame of that site was on the
 * page when the viewer last clicked there. The click that opens the sync window
 * is often the last one for hours, and it is used up by opening the window. So
 * an empty YouTube frame has to be here before that click, and has to stay:
 * without it the first video back in the room would not start.
 */
export function keepSoundAllowed(): void {
  if (companion?.isConnected) return;
  companion = document.createElement('iframe');
  companion.src = 'https://www.youtube.com/embed/';
  companion.allow = 'autoplay';
  companion.style.display = 'none';
  document.body.appendChild(companion);
}

/** Renders again whenever another answer is in. */
export function usePlaces(): void {
  useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => changes
  );
}
