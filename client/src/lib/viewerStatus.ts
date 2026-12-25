/**
 * What keeps somebody in the room from watching along right now. Nothing to say
 * (null) is the normal case; still loading is covered by `buffering`.
 */

export type ViewerStatus =
  | 'ad'
  | 'closed'
  | 'script'
  | 'away'
  | 'login'
  | 'answer'
  | 'click'
  | 'refused'
  | 'no-video'
  | 'join'
  | 'failed';

/** What a viewer's page tells the server about them. */
export interface ViewerReport {
  /** The video is open, in the room or in their sync window. */
  here: boolean;
  viaWindow: boolean;
  /** Their window has only just been opened and still has to load. */
  opening: boolean;
  status: ViewerStatus | null;
}

/** `tag` for the people list, `text` to follow a name: "Kim ...". */
const WORDS: Record<ViewerStatus, { tag: string; text: string }> = {
  ad: { tag: 'ad running', text: 'has an ad running' },
  closed: { tag: 'no sync window open', text: 'is not watching - no sync window open' },
  script: { tag: 'sync window not set up', text: 'is not watching - the sync window is not set up there' },
  away: { tag: 'on another page', text: 'is not watching - on another page in the sync window' },
  login: { tag: 'has to sign in', text: 'is not watching yet - the site wants a sign-in' },
  answer: { tag: 'site is asking something', text: 'is not watching yet - the site is asking something' },
  click: { tag: 'one click missing', text: 'is not watching yet - the player there needs one click' },
  refused: { tag: 'video refused', text: 'cannot watch - the site refuses the video there' },
  'no-video': { tag: 'no video found', text: 'is not watching yet - no video found on the page there' },
  join: { tag: 'not joined yet', text: 'is not watching yet - has not pressed “Join playback”' },
  failed: { tag: 'video does not load', text: 'is not watching - the video does not load there' },
};

export const statusTag = (s: ViewerStatus): string => WORDS[s]?.tag ?? s;
export const statusText = (s: ViewerStatus): string => WORDS[s]?.text ?? s;

/** An ad passes by itself; with everything else nothing runs for them until they act. */
export const isWatching = (m: { status?: ViewerStatus | null }): boolean => !m.status || m.status === 'ad';

/** "Waiting for Kim - an ad is running there" */
export function waitingText(holding: Array<{ displayName: string; status?: ViewerStatus | null }>): string {
  if (holding.length === 0) return 'Waiting for everyone…';
  const why = (m: { status?: ViewerStatus | null }) => (m.status === 'ad' ? 'an ad is running there' : 'still loading');
  if (holding.length === 1) return `Waiting for ${holding[0].displayName} - ${why(holding[0])}`;
  return `Waiting for ${holding.map((m) => `${m.displayName} (${m.status === 'ad' ? 'ad' : 'loading'})`).join(', ')}`;
}
