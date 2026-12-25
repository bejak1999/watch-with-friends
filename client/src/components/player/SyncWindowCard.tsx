import { useRef } from 'react';
import type { QueueItem } from '../../lib/api';
import { SCRIPT_URL, syncWindow, type SyncWindowState, type WindowPhase } from '../../lib/syncWindow';
import { Icon } from '../ui';

const PHASES: Partial<Record<WindowPhase, { title: string; text?: string }>> = {
  playing: { title: 'Playing in the sync window' },
  paused: { title: 'Paused in the sync window' },
  waiting: { title: 'The sync window is waiting for everyone' },
  ahead: {
    title: 'The sync window is a little ahead',
    text: 'Something in this browser skipped a part, SponsorBlock for example. It goes on as soon as the room gets there.',
  },
  ended: { title: 'Finished in the sync window' },
  ad: { title: 'An ad is running in the sync window', text: 'It joins the room again as soon as the ad is over.' },
  click: { title: 'The sync window needs one click', text: 'Your browser only starts sound there once you have clicked the page.' },
  login: { title: 'The site wants you to sign in', text: 'Do that in the sync window. The video then carries on with the room by itself.' },
  answer: { title: 'The site is asking you something', text: 'Answer it in the sync window, then the video carries on by itself.' },
  'no-video': {
    title: 'No video found on that page yet',
    text: 'In the sync window, press play or answer the cookie prompt. Pages that draw their picture without a normal video player cannot be kept in sync.',
  },
  away: { title: 'The sync window is on another page', text: 'It offers a way back to the video.' },
};

/** Stands in for the picture while the video plays in its own window. */
export function SyncWindowCard({
  item,
  link,
  canControl,
  canPlayHere,
  onPlayHere,
  onSkip,
}: {
  item: QueueItem;
  link: SyncWindowState;
  canControl: boolean;
  /** The embed or a restream is an alternative for this one. */
  canPlayHere: boolean;
  onPlayHere: () => void;
  onSkip: () => void;
}) {
  const needsScript = link.script === 'missing' || link.script === 'mismatch';
  const isOpen = link.window === 'open' && link.phase !== null;
  const current = isOpen && link.itemId === item.id ? link.phase : null;
  // Closing or changing pages: say nothing new until it is clear which of the two.
  const settled = useRef(current);
  if (current !== 'leaving') settled.current = current;
  const phase = settled.current;
  const stuck = phase === 'no-video' || phase === 'refused';

  let title: string;
  let text: string | undefined;
  if (needsScript) {
    title = link.script === 'missing' ? 'This video needs the sync window' : 'Your userscript does not match this server';
    text =
      link.script === 'missing'
        ? 'It cannot be embedded here, so everyone watches it on the original site, in a small window that follows the room. That takes a userscript, once per browser.'
        : 'Install the current version, then reload this page.';
  } else if (link.window === 'closed') {
    title = 'Watch this one in the sync window';
    text = link.popupBlocked
      ? 'Your browser blocked the window. Allow pop-ups for this page, then try again.'
      : 'The original site opens in its own window and follows the room. Its own buttons work for everybody. It closes by itself as soon as a video plays here again.';
  } else if (phase === 'refused') {
    title = 'The site does not play this video for you';
    text = link.reason ?? undefined;
  } else {
    const known = phase ? PHASES[phase] : undefined;
    title = known?.title ?? 'Opening the video in the sync window…';
    text = known?.text;
  }

  const busy = !needsScript && link.window !== 'closed' && !(phase && PHASES[phase]) && phase !== 'refused';

  return (
    <div className="stage-overlay sync-window-card">
      <div className="inner" role="status">
        {item.thumbnail && <img className="sync-window-thumb" src={item.thumbnail} alt="" />}
        <div style={{ fontWeight: 600 }}>
          {busy && <span className="spinner" style={{ width: 13, height: 13, marginRight: 8, verticalAlign: '-1px' }} />}
          {title}
        </div>
        {text && <div className="small faint">{text}</div>}

        {needsScript && (
          <ol className="small sync-window-steps">
            {link.script === 'missing' && (
              <li>
                Install{' '}
                <a href="https://www.tampermonkey.net/" target="_blank" rel="noopener noreferrer">
                  Tampermonkey
                </a>
                . In Chrome, also right-click its icon, choose “Manage extension” and turn on “Allow User Scripts”.
              </li>
            )}
            <li>
              <a href={SCRIPT_URL} target="_blank" rel="opener">
                Install the userscript
              </a>{' '}
              from this server.
            </li>
            <li>
              <button className="linklike" onClick={() => window.location.reload()}>
                Reload this page
              </button>
            </li>
          </ol>
        )}

        <div className="row" style={{ gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
          {!needsScript && link.window === 'closed' && (
            <button className="btn primary" onClick={() => syncWindow.open()} disabled={link.script === 'checking'}>
              <Icon name="expand" size={15} /> Open the sync window
            </button>
          )}
          {isOpen && (
            <button className="btn primary" onClick={() => syncWindow.focus()}>
              <Icon name="expand" size={15} /> Bring it to the front
            </button>
          )}
          {canPlayHere && (
            <button className="btn" onClick={onPlayHere} title="Only for you - closes the sync window">
              Play it here instead
            </button>
          )}
          {canControl && (needsScript || stuck) && (
            <button className="btn" onClick={onSkip}>
              <Icon name="next" size={15} /> Skip for everyone
            </button>
          )}
        </div>

        {link.updateAvailable && link.script === 'ready' && (
          <div className="tiny faint">
            A newer version of the userscript is out.{' '}
            <a href={SCRIPT_URL} target="_blank" rel="opener">
              Update it
            </a>
            , then reload this page. Yours keeps working until then.
          </div>
        )}
      </div>
    </div>
  );
}
