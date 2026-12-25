import { useEffect, useImperativeHandle, useMemo, useRef, useState, forwardRef } from 'react';
import { api, type Member, type PlaybackState, type QueueItem } from '../../lib/api';
import { createAdapter, SyncWindowAdapter, type Adapter, type AdapterCallbacks, type AudioInfo, type PlayerIntent, type QualityOption } from './adapters';
import { SyncWindowCard } from './SyncWindowCard';
import { embedIsStuck, findPlace, keepSoundAllowed, learnPlace, placeOf, usePlaces } from './whereItPlays';
import { Icon } from '../ui';
import { diag } from '../../lib/diag';
import { isHidden, setWindowHidden } from '../../lib/presence';
import { syncWindow, useSyncWindow, windowUrl, type WindowPhase } from '../../lib/syncWindow';
import type { ViewerReport, ViewerStatus } from '../../lib/viewerStatus';

/** Where a viewer can watch this themselves when the embed is refused. */
function externalLink(item: QueueItem | null): string | null {
  if (!item) return null;
  if (item.source === 'youtube') return `https://www.youtube.com/watch?v=${encodeURIComponent(item.sourceId)}`;
  if (item.source === 'vimeo') return `https://vimeo.com/${encodeURIComponent(item.sourceId)}`;
  if (item.url && /^https?:\/\//i.test(item.url)) return item.url;
  return null;
}

export interface SyncPlayerHandle {
  /** Change the local rendition. Never synced - each viewer has their own line. */
  setQuality(id: string): void;
  /** Show or hide subtitles, for this viewer only. */
  setCaptions(enabled: boolean): void;
  /** Local player position in seconds, used by the scrub bar. */
  getTime(): number;
  getDuration(): number;
  /** Seconds downloaded from zero, for the grey loaded bar. */
  getBuffered(): number;
  /** Drift against the room clock, in seconds. Positive means we are ahead. */
  getDrift(): number;
  isReady(): boolean;
  /** Turn sound back on after the browser blocked it. Call it from a click. */
  unmute(): void;
  getAudioInfo(): AudioInfo | null;
  /**
   * Play this YouTube video through the server instead of the embed - for this
   * viewer only. Resolves to an error message, or null once it is switched.
   */
  streamViaServer(): Promise<string | null>;
  /** Build the embed again, e.g. after signing in to YouTube in another tab. */
  reload(): void;
  /** Watch this video on its own site instead. Call it from a click. */
  openWindow(): void;
}

interface Props {
  item: QueueItem | null;
  playback: PlaybackState;
  /** Date.now() + offset == the server's clock. */
  serverOffset: number;
  /** Playback only starts after the viewer has interacted with the page once. */
  armed: boolean;
  volume: number;
  muted: boolean;
  onEnded: (itemId: string) => void;
  /** This player really runs now, at this position. */
  onStarted: (itemId: string, position: number) => void;
  onBuffering: (buffering: boolean) => void;
  onDuration: (itemId: string, seconds: number) => void;
  onError: (message: string) => void;
  onReport: (position: number) => void;
  /** May this viewer move the room? Decides jump propagation. */
  canControl: boolean;
  canQueue: boolean;
  /** An extension moved our playhead; carry the room with us. */
  onExternalSeek: (position: number) => void;
  /** One-off explanation shown to the viewer. */
  onNotice: (message: string) => void;
  /** Move the room past an item this browser cannot play. */
  onSkip: () => void;
  /** Tells the room when this viewer is watching a server-side restream. */
  onRestreaming: (active: boolean) => void;
  /** This viewer's picture is in the sync window, not on this page. */
  onInWindow: (active: boolean) => void;
  /** This one plays in the sync window here, or needs it: embed and restream both failed. */
  onElsewhere: (itemId: string) => void;
  /** Whether this viewer has the video open. With nobody left who does, the room stops. */
  onWatching: (itemId: string, state: ViewerReport) => void;
  /** The others, for the notices inside the sync window. */
  others: Member[];
  /** The viewer used the controls of the site in the sync window. */
  onIntent: (intent: PlayerIntent) => void;
  /** They went on to another video over there. */
  onFollowPage: (itemId: string, url: string, title: string) => void;
  onTitle: (itemId: string, title: string) => void;
  /** The browser refused sound and the player fell back to muted. */
  onSoundBlocked: (blocked: boolean) => void;
  /**
   * The embed will not start until the viewer answers something inside it.
   * `startedPlaying` marks the all-clear that comes from the player playing,
   * as opposed to the reset on every new track.
   */
  onNeedsViewer: (needed: boolean, startedPlaying: boolean) => void;
  /** The embed is stuck on such a question right now. */
  playerNeedsViewer: boolean;
  /** Clicks go straight to the embed right now, so get out of its way. */
  reachingPlayer: boolean;
  /** Let clicks through to the embed, e.g. to read or answer its own message. */
  onReachPlayer: () => void;
  /** Reports the resolutions this source can offer, once they are known. */
  onQualities: (options: QualityOption[], activeId: string) => void;
  /** Whether this source has subtitles at all, so the button can hide. */
  onCaptionsAvailable: (available: boolean) => void;
  captionsOn: boolean;
}

/** Beyond this the player is jumped rather than nudged. */
const HARD_SEEK_DRIFT = 2.0;
/** Players without fine rate control (YouTube, Twitch) get a wider dead zone. */
const COARSE_SEEK_DRIFT = 1.2;
const NUDGE_DRIFT = 0.35;
/** A playhead move this large in one 400ms tick was not caused by playback. */
const EXTERNAL_JUMP = 1.5;
/** A stall in the middle of a video holds the room after this long. */
const STALL_GRACE_MS = 900;
/**
 * A video that is only just loading gets longer. Nearly every start takes a
 * second or two; pausing everybody for it made each episode change stutter.
 * Whoever is slower catches up with the clock instead.
 */
const START_GRACE_MS = 5000;
/** What a sync window shows when its viewer is not seeing the room's video. */
const NOT_WATCHING: ReadonlySet<WindowPhase> = new Set<WindowPhase>(['leaving', 'away', 'login', 'answer', 'refused', 'no-video']);
/** The phases of the window the others should hear about. */
const PHASE_STATUS: Partial<Record<WindowPhase, ViewerStatus>> = {
  ad: 'ad',
  click: 'click',
  login: 'login',
  answer: 'answer',
  refused: 'refused',
  'no-video': 'no-video',
  away: 'away',
};
/** Short enough to be a page change or a reload: not worth telling anybody. */
const STATUS_SETTLE_MS = 800;
/** A part skipped this close to where somebody put the room is one they want to see. */
const ROOM_SEEK_RESPECT_S = 4;
/** Cap propagated jumps so a misbehaving player cannot spam the room. */
const JUMP_BUDGET = 12;

export const SyncPlayer = forwardRef<SyncPlayerHandle, Props>(function SyncPlayer(
  {
    item,
    playback,
    serverOffset,
    armed,
    volume,
    muted,
    onEnded,
    onStarted,
    onBuffering,
    onDuration,
    onError,
    onReport,
    onQualities,
    canControl,
    canQueue,
    onExternalSeek,
    onNotice,
    onCaptionsAvailable,
    captionsOn,
    onSkip,
    onRestreaming,
    onSoundBlocked,
    onNeedsViewer,
    playerNeedsViewer,
    others,
    reachingPlayer,
    onReachPlayer,
    onInWindow,
    onElsewhere,
    onWatching,
    onIntent,
    onFollowPage,
    onTitle,
  },
  ref
) {
  const mountRef = useRef<HTMLDivElement>(null);
  const adapterRef = useRef<Adapter | null>(null);
  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  /**
   * Set once a site has refused to be embedded and the server has handed us a
   * stream instead. Tied to the item id so a stale one is ignored the moment
   * the track changes, which saves resetting it by hand.
   */
  const [restream, setRestream] = useState<{ itemId: string; url: string } | null>(null);
  const restreamUrl = item && restream && restream.itemId === item.id ? restream.url : null;
  const askingFor = useRef<string | null>(null);
  /** Bumped to tear the embed down and build it again. */
  const [reloads, setReloads] = useState(0);
  /**
   * The embed is waiting on this viewer (a bot check, a sign-in). Until they
   * deal with it they are not watching, so - like an unarmed viewer - they
   * must not hold the room up for everyone else.
   */
  const needsViewer = useRef(false);

  /**
   * The sync window is for what cannot play in the room: a page that only works
   * there, a YouTube video that neither the embed nor the server can show, or
   * one the viewer wants to see there. For anything else it closes again.
   */
  const link = useSyncWindow();
  usePlaces();
  const known = item && placeOf(item);
  const windowOpen = link.window !== 'closed';
  let place: 'room' | 'window' | 'checking' = 'room';
  if (item && windowUrl(item)) {
    if (item.source === 'external' || link.keptFor === item.id) place = 'window';
    else if (windowOpen) place = known?.place ?? 'checking';
  }
  const inWindow = place === 'window';
  const checking = place === 'checking';

  useEffect(() => {
    if (checking && item) void findPlace(item);
  }, [checking, item?.id]);

  // While the window is needed, look ahead: the change to the next video then takes no time.
  const next = playback.next ?? null;
  useEffect(() => {
    if (windowOpen && inWindow && next) void findPlace(next);
  }, [windowOpen, inWindow, next?.source, next?.sourceId]);

  // The window is about to be offered.
  const mayOpen = !windowOpen && link.script === 'ready' && Boolean(windowUrl(item));
  useEffect(() => {
    if (mayOpen && (inWindow || loadError || playerNeedsViewer)) keepSoundAllowed();
  }, [mayOpen, inWindow, loadError, playerNeedsViewer]);

  // Closed by the viewer, or gone with a reload of this page: it is still this video's place.
  useEffect(() => {
    if (item) syncWindow.keepFor(inWindow ? item.id : null);
  }, [inWindow, item?.id]);

  const openWindow = () => {
    if (!item) return;
    // A refusal is about this one video; an embed that just sits there would do so with the next one too.
    if (needsViewer.current && askingFor.current !== item.id) embedIsStuck(true);
    syncWindow.keepFor(item.id);
    onElsewhere(item.id);
    // Without the script the card explains what is missing instead.
    if (link.script === 'ready') syncWindow.open();
  };

  useEffect(() => {
    onRestreaming(Boolean(restreamUrl) && !inWindow);
  }, [restreamUrl, inWindow, onRestreaming]);

  useEffect(() => {
    onInWindow(inWindow);
  }, [inWindow, onInWindow]);

  // A page in the window may first want a click or a sign-in, and finding out where
  // a video plays takes a while too, so the clock has to wait for the first player
  // however long that takes.
  useEffect(() => {
    if ((inWindow || checking) && item) onElsewhere(item.id);
  }, [inWindow, checking, item?.id, onElsewhere]);

  // Whoever watches over there is watching, however hidden this tab is.
  useEffect(() => {
    setWindowHidden(inWindow && link.window === 'open' ? link.hidden : null);
  }, [inWindow, link.window, link.hidden]);
  useEffect(
    () => () => {
      setWindowHidden(null);
      syncWindow.leave();
    },
    []
  );

  /**
   * Is anybody still looking at this? A window that closed, wandered off or
   * asks for a sign-in is not. While a page loads the last answer stands.
   */
  const here = useRef<{ itemId: string; value: boolean; viaWindow: boolean; status: ViewerStatus | null }>({
    itemId: '',
    value: true,
    viaWindow: false,
    status: null,
  });
  useEffect(() => {
    if (!item) return;
    if (here.current.itemId !== item.id) here.current = { ...here.current, itemId: item.id, value: true, viaWindow: false };
    const now = here.current;
    // `status` is why nothing runs for this viewer, for the others to see.
    let status: ViewerStatus | null = null;
    if (!inWindow) {
      now.value = armed && (!loadError || reachingPlayer);
      if (!armed) status = 'join';
      else if (loadError) status = 'failed';
      else if (playerNeedsViewer) status = 'answer';
    } else if (link.window !== 'open') {
      now.value = link.window === 'opening';
      if (link.window === 'closed') status = link.script === 'missing' || link.script === 'mismatch' ? 'script' : 'closed';
    } else if (link.itemId === item.id) {
      now.viaWindow = true;
      if (link.phase && link.phase !== 'loading') now.value = !NOT_WATCHING.has(link.phase);
      status = link.phase === 'leaving' ? now.status : ((link.phase && PHASE_STATUS[link.phase]) ?? null);
    }
    const report = () =>
      onWatching(item.id, {
        here: now.value,
        viaWindow: now.viaWindow,
        opening: inWindow && link.window === 'opening',
        status: now.status,
      });
    let settle = 0;
    if (!status || status === 'ad') now.status = status;
    else if (status !== now.status)
      settle = window.setTimeout(() => {
        now.status = status;
        report();
      }, STATUS_SETTLE_MS);
    report();
    // Again now and then: after a lost connection the server starts out assuming the best.
    const timer = now.value && !status ? 0 : window.setInterval(report, 5000);
    return () => {
      window.clearTimeout(settle);
      window.clearInterval(timer);
    };
  }, [
    item?.id,
    inWindow,
    link.window,
    link.script,
    link.itemId,
    link.phase,
    armed,
    loadError,
    playerNeedsViewer,
    reachingPlayer,
    onWatching,
  ]);

  // Latest props read inside intervals without re-creating the player.
  const live = useRef({ playback, serverOffset, armed, volume, muted, item, canControl, captionsOn });
  live.current = { playback, serverOffset, armed, volume, muted, item, canControl, captionsOn };

  const driftRef = useRef(0);
  const bufferingSince = useRef(0);
  const reportedBuffering = useRef(false);
  const lastSeekAt = useRef(0);
  const appliedRate = useRef(1);
  /** Previous playhead reading, used to tell playback apart from a jump. */
  const lastSample = useRef<{ time: number; at: number } | null>(null);
  const stalledSince = useRef(0);
  const jumpBudget = useRef(JUMP_BUDGET);
  /** Where the player keeps turning up although we put it back, and how often. */
  const pushed = useRef({ to: -10, from: 0, count: 0 });
  /** Skipped ahead by an extension and paused there until the room arrives. */
  const ahead = useRef<number | null>(null);
  const roomMovedTo = useRef(-10);
  const warnedAhead = useRef(false);
  /** Has this player shown a moving picture for the current video yet? */
  const started = useRef(false);
  /** When it was first asked to play, to judge a slow start. */
  const startAskedAt = useRef(0);
  /** Our own wait is over but others still load: pause at this time if nothing changed. */
  const pauseAt = useRef(0);
  /** When this viewer started holding the room up, for the log line when it ends. */
  const holdingSince = useRef(0);

  /**
   * Tell the room whether we are stuck. A hidden tab never says yes: the
   * browser throttles and pauses media in the background, and that used to
   * pause the whole room for somebody who was not even looking.
   */
  const reportStuck = (stuck: boolean, why: string) => {
    if (stuck === reportedBuffering.current) return;
    if (stuck && isHidden()) return;
    reportedBuffering.current = stuck;
    onBuffering(stuck);
    const adapter = adapterRef.current;
    if (stuck) {
      holdingSince.current = Date.now();
      diag('stall', { why, source: live.current.item?.source ?? null, ...(adapter?.describe?.() ?? {}) }, 'warn');
    } else if (holdingSince.current) {
      diag('stall-over', { why, heldMs: Date.now() - holdingSince.current });
      holdingSince.current = 0;
    }
  };

  /* ---- adapter lifecycle: rebuild whenever the track changes ---- */
  useEffect(() => {
    setReady(false);
    setLoadError(null);
    onQualities([], 'auto');
    onCaptionsAvailable(false);
    onSoundBlocked(false);
    needsViewer.current = false;
    onNeedsViewer(false, false);
    driftRef.current = 0;
    lastSample.current = null;
    stalledSince.current = 0;
    // Left over from the previous video this made a new one count as stalled at once.
    bufferingSince.current = 0;
    started.current = false;
    startAskedAt.current = 0;
    pauseAt.current = 0;
    jumpBudget.current = JUMP_BUDGET;
    pushed.current = { to: -10, from: 0, count: 0 };
    ahead.current = null;
    roomMovedTo.current = -10;
    reportedBuffering.current = false;
    onBuffering(false);

    if (!item || !mountRef.current || checking) {
      adapterRef.current?.destroy();
      adapterRef.current = null;
      return;
    }

    const mount = mountRef.current;
    // A restream is played exactly like any other file - the proxy hands back
    // an .m3u8, so the HTML5 adapter picks hls.js and the quality picker works.
    const playable: QueueItem = restreamUrl
      ? { ...item, source: 'direct', sourceId: restreamUrl, url: restreamUrl }
      : item;
    const createdAt = Date.now();
    diag('player-load', { source: playable.source, restream: Boolean(restreamUrl), ...(inWindow ? { window: true } : {}) });
    const callbacks: AdapterCallbacks = {
      onReady: () => {
        setReady(true);
        diag('player-ready', { source: playable.source, ms: Date.now() - createdAt });
        const { playback: pb, serverOffset: off, armed: isArmed, volume: vol, muted: isMuted } = live.current;
        adapter.setVolume(vol);
        adapter.setMuted(isMuted);
        adapter.setCaptions?.(live.current.captionsOn);
        adapter.setRate(pb.rate || 1);
        appliedRate.current = pb.rate || 1;
        // Nobody plays it yet: begin where the video was meant to begin, not
        // where a clock that ran while we were loading has got to.
        const target = pb.starting ? pb.position : expectedPosition(pb, off);
        if (!adapter.isLive && target > 0.5) adapter.seek(target);
        // Also while the room waits: loading now means no second wait later.
        if ((pb.isPlaying || pb.waiting) && isArmed) adapter.play();
      },
      onEnded: () => onEnded(item.id),
      onBuffering: (b) => {
        if (b) {
          if (bufferingSince.current === 0) bufferingSince.current = Date.now();
        } else {
          bufferingSince.current = 0;
          if (reportedBuffering.current) reportStuck(false, 'buffered');
        }
      },
      onDuration: (seconds) => {
        if (!item.duration || item.duration <= 0) onDuration(item.id, seconds);
      },
      onError: (message, kind) => {
        // An embed refusal is the one failure worth trying to route around:
        // ask the server to stream it for us instead of giving up.
        if (kind === 'embed-refused' && item.source === 'youtube' && askingFor.current !== item.id) {
          askingFor.current = item.id;
          // The restream's reason is the useful one - it says whether this
          // is an age gate, a switched-off feature, or yt-dlp falling over.
          const giveUp = (reason: string) => {
            setLoadError(reason);
            onError(message);
            onElsewhere(item.id);
          };
          const known = placeOf(item);
          if (known?.place === 'window' && known.reason) {
            giveUp(known.reason);
            return;
          }
          void api
            .post<{ url: string }>('/restream/resolve', { source: item.source, sourceId: item.sourceId })
            .then((res) => setRestream({ itemId: item.id, url: res.url }))
            .catch((err) => {
              const reason = err instanceof Error ? err.message : message;
              learnPlace(item, { place: 'window', reason });
              giveUp(reason);
            });
          return;
        }
        diag('player-failed', { source: playable.source, message: message.slice(0, 160), kind: kind ?? 'other' }, 'error');
        setLoadError(message);
        onError(message);
      },
      onQualities: (options, activeId) => onQualities(options, activeId),
      onCaptionsAvailable: (available) => onCaptionsAvailable(available),
      onSoundBlocked: (blocked) => onSoundBlocked(blocked),
      onNeedsViewer: (needed) => {
        needsViewer.current = needed;
        if (needed && reportedBuffering.current) reportStuck(false, 'player needs the viewer');
        // Playing after all (signed in, bot check passed): the error is history.
        if (!needed) {
          setLoadError(null);
          embedIsStuck(false);
        }
        onNeedsViewer(needed, !needed);
      },
      onStarted: (position, afterMs) => {
        diag('video-started', { afterMs, window: true });
        onStarted(item.id, position);
      },
      onStuck: (stuck, why) => reportStuck(stuck, why),
      onReport: (position) => onReport(position),
      onIntent: (intent) => onIntent(intent),
      onFollowPage: (url, title) => onFollowPage(item.id, url, title),
      onTitle: (title) => onTitle(item.id, title),
    };
    const adapter: Adapter = inWindow ? new SyncWindowAdapter(item, callbacks) : createAdapter(mount, playable, callbacks);

    adapterRef.current = adapter;
    return () => {
      adapter.destroy();
      if (adapterRef.current === adapter) adapterRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item?.id, item?.source, item?.sourceId, restreamUrl, reloads, place]);

  const people = useMemo(
    () =>
      others
        .filter((m) => m.status || m.buffering)
        .map((m) => ({ name: m.displayName, status: m.status ?? null, holds: m.buffering })),
    [others]
  );

  /* ---- the sync window keeps itself in step; it only has to know the room ---- */
  useEffect(() => {
    if (inWindow) adapterRef.current?.follow?.({ playback, serverOffset, canControl, canFollow: canControl && canQueue, people });
    else if (!windowOpen) return;
    else if (!item) syncWindow.idle();
    else if (checking) syncWindow.hold();
    else syncWindow.close();
    // Every heartbeat brings a new playback object, and the window needs those too.
  }, [playback, serverOffset, canControl, canQueue, people, item?.id, item?.sourceId, place, link.window]);

  /* ---- volume / mute ---- */
  useEffect(() => {
    adapterRef.current?.setVolume(volume);
  }, [volume, ready]);

  useEffect(() => {
    adapterRef.current?.setMuted(muted);
  }, [muted, ready]);

  useEffect(() => {
    adapterRef.current?.setCaptions?.(captionsOn);
  }, [captionsOn, ready]);

  /* ---- react to explicit play/pause/seek from the room ---- */
  useEffect(() => {
    const adapter = adapterRef.current;
    if (!adapter || !adapter.ready || adapter.follow) return;
    if (!armed) {
      adapter.pause();
      return;
    }
    if (playback.isPlaying) {
      const target = expectedPosition(playback, serverOffset);
      pauseAt.current = 0;
      // Not before it runs: a seek while loading makes it load all over again.
      if (started.current && !adapter.isLive && Math.abs(adapter.getTime() - target) > HARD_SEEK_DRIFT) {
        ahead.current = null;
        roomMovedTo.current = target;
        adapter.seek(target);
        lastSeekAt.current = Date.now();
      lastSample.current = null;
      }
      adapter.play();
    } else if (playback.waiting && (!started.current || reportedBuffering.current)) {
      /**
       * The room is waiting for players to load - possibly ours. Pausing one in
       * the middle of loading is the one thing not to do: YouTube then drops
       * the load and goes back to "unstarted", and the room waited 25 seconds
       * for something that could no longer happen (or until somebody pressed
       * play). Keep loading; the loop below pauses it once it runs.
       */
      adapter.play();
    } else {
      adapter.pause();
      // Paused before it ever loaded: nothing is loading any more either.
      if (!started.current) {
        bufferingSince.current = 0;
        startAskedAt.current = 0;
        if (reportedBuffering.current) reportStuck(false, 'paused');
      }
      if (!adapter.isLive && Math.abs(adapter.getTime() - playback.position) > 0.6) {
        if (Math.abs(adapter.getTime() - playback.position) > HARD_SEEK_DRIFT) {
          ahead.current = null;
          roomMovedTo.current = playback.position;
        }
        adapter.seek(playback.position);
        lastSeekAt.current = Date.now();
      lastSample.current = null;
      }
    }
    // stateAt changes on every server update, which is exactly when we resync.
  }, [playback.isPlaying, playback.waiting, playback.position, playback.stateAt, armed, ready, serverOffset]);

  /* ---- rate ---- */
  useEffect(() => {
    const adapter = adapterRef.current;
    if (!adapter?.ready || !adapter.supportsRate) return;
    adapter.setRate(playback.rate || 1);
    appliedRate.current = playback.rate || 1;
  }, [playback.rate, ready]);

  /* ---- background / foreground ---- */
  useEffect(() => {
    let hiddenAt = 0;
    const onVisibility = () => {
      const adapter = adapterRef.current;
      if (adapter?.follow) return;
      if (document.visibilityState !== 'visible') {
        hiddenAt = Date.now();
        // Going to the background releases the room: we are not watching.
        if (reportedBuffering.current) {
          reportedBuffering.current = false;
          onBuffering(false);
          holdingSince.current = 0;
        }
        stalledSince.current = 0;
        return;
      }
      const away = hiddenAt ? Date.now() - hiddenAt : 0;
      hiddenAt = 0;
      if (!adapter?.ready) return;
      const { playback: pb, serverOffset: off, armed: isArmed } = live.current;
      // Measurements across the gap mean nothing - start the stall detector fresh.
      lastSample.current = null;
      stalledSince.current = 0;
      if (!isArmed || !pb.isPlaying) return;

      // Whatever the browser did in the background, put us back on the clock.
      adapter.recover?.();
      if (!adapter.isLive) {
        const target = expectedPosition(pb, off);
        const drift = adapter.getTime() - target;
        if (Math.abs(drift) > 0.75) {
          adapter.seek(target + 0.1);
          lastSeekAt.current = Date.now();
        }
        if (away > 5000) {
          diag('back-from-background', { awayS: Math.round(away / 1000), drift: Math.round(drift * 10) / 10, ...(adapter.describe?.() ?? {}) });
        }
      }

      // Sound we had to give up while hidden: after a click on this page the
      // browser allows it, so take it back without asking.
      const gesture = (navigator as Navigator & { userActivation?: { hasBeenActive: boolean } }).userActivation?.hasBeenActive;
      if (adapter.isSoundBlocked?.() && gesture) {
        diag('sound-retry-on-return');
        adapter.unmute?.();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [onBuffering]);

  /* ---- drift correction loop ---- */
  useEffect(() => {
    const timer = window.setInterval(() => {
      const adapter = adapterRef.current;
      const { playback: pb, serverOffset: off, armed: isArmed } = live.current;
      if (!adapter || !adapter.ready) return;

      const localTime = adapter.getTime();
      if (adapter.follow) {
        driftRef.current = localTime - expectedPosition(pb, off);
        return;
      }
      if (ahead.current === null) onReport(localTime);

      /**
       * Somebody who has not pressed "Join playback" is not watching yet, so
       * they must never make the room wait. This is what broke stepping out of
       * a room and back in: the fresh player buffers while unarmed, reported
       * it, and paused everyone else - and because the clear below used to sit
       * under the early return, it never took it back. "Waiting for everyone"
       * then stayed up for good.
       */
      if (!isArmed) {
        if (reportedBuffering.current) {
          reportedBuffering.current = false;
          onBuffering(false);
        }
        return;
      }

      // Stuck behind a bot check or sign-in: let the others carry on, and
      // pick the clock up again once the player starts.
      if (needsViewer.current) {
        if (reportedBuffering.current) reportStuck(false, 'player needs the viewer');
        stalledSince.current = 0;
        lastSample.current = null;
        return;
      }

      // First moving picture of this video? Tell the room, it may set the clock.
      const before = lastSample.current;
      const moved = before ? localTime - before.time : 0;
      const wanted = pb.isPlaying || Boolean(pb.waiting);
      if (!started.current && !adapter.isLive) {
        if (wanted && startAskedAt.current === 0) startAskedAt.current = Date.now();
        if (moved > 0.05 && moved < EXTERNAL_JUMP) {
          started.current = true;
          diag('video-started', { afterMs: startAskedAt.current ? Date.now() - startAskedAt.current : 0 });
          if (live.current.item) onStarted(live.current.item.id, localTime);
          // Give the clock that sets a moment to come back before judging drift.
          lastSeekAt.current = Date.now();
          stalledSince.current = 0;
          if (reportedBuffering.current) reportStuck(false, 'started');
        } else {
          lastSample.current = { time: localTime, at: Date.now() };
          const loadingFor = startAskedAt.current ? Date.now() - startAskedAt.current : 0;
          if (pb.isPlaying && loadingFor > START_GRACE_MS) reportStuck(true, 'slow start');
          return;
        }
      }

      // Loaded while the room still waits for somebody else: wait with them.
      if (pb.waiting && !pb.isPlaying && !reportedBuffering.current && moved > 0.05) {
        if (pauseAt.current === 0) pauseAt.current = Date.now() + 700;
        else if (Date.now() > pauseAt.current) {
          pauseAt.current = 0;
          adapter.pause();
          if (!adapter.isLive) adapter.seek(pb.position);
          lastSample.current = null;
          return;
        }
      }

      // A stall that outlasts the grace period tells the room to wait for us.
      if (
        bufferingSince.current > 0 &&
        !reportedBuffering.current &&
        Date.now() - bufferingSince.current > STALL_GRACE_MS
      ) {
        reportStuck(true, 'buffering');
      }

      if (adapter.isLive) {
        // A live edge has no drift or stall detector of its own, so the
        // adapter's own buffering events are the only truth. Mirror them here
        // too rather than leaving the clear stranded below this return.
        if (reportedBuffering.current && bufferingSince.current === 0) reportStuck(false, 'live edge ok');
        return;
      }

      const target = expectedPosition(pb, off);
      const drift = localTime - target;
      driftRef.current = drift;

      if (ahead.current !== null) {
        if (!pb.isPlaying || target < ahead.current - 0.15) return;
        ahead.current = null;
        lastSample.current = null;
        lastSeekAt.current = Date.now();
        adapter.play();
        return;
      }
      const mayTakeAlong = (from: number) => {
        const since = from - roomMovedTo.current;
        return live.current.canControl && jumpBudget.current > 0 && !(since > -0.5 && since < ROOM_SEEK_RESPECT_S);
      };
      const waitAhead = () => {
        ahead.current = localTime;
        adapter.pause();
        if (reportedBuffering.current) reportStuck(false, 'ahead');
        diag('ahead', { by: Math.round(drift * 10) / 10 });
        if (warnedAhead.current) return;
        warnedAhead.current = true;
        onNotice(
          'Something in your browser skipped ahead - probably SponsorBlock. You go on as soon as the room gets there.'
        );
      };

      /* ---- what did the playhead do since the last tick? ---- */
      const now = Date.now();
      const sample = lastSample.current;
      const settled = now - lastSeekAt.current > 1200;
      lastSample.current = { time: localTime, at: now };

      if (pb.isPlaying && sample && settled) {
        const elapsed = (now - sample.at) / 1000;
        const expectedAdvance = elapsed * (pb.rate || 1);
        const actualAdvance = localTime - sample.time;
        const unexplained = actualAdvance - expectedAdvance;

        // A browser extension (SponsorBlock and friends) moves the playhead by
        // setting currentTime. Left alone we would drag it back every 400ms and
        // fight the extension forever, so treat the jump as a seek instead.
        if (Math.abs(unexplained) > EXTERNAL_JUMP) {
          if (unexplained > 0 ? mayTakeAlong(target) : live.current.canControl && jumpBudget.current > 0) {
            jumpBudget.current -= 1;
            lastSeekAt.current = now;
            onExternalSeek(localTime);
            return;
          }
          // Pulling it back would not help: the extension skips the same part again.
          if (unexplained > 0) {
            waitAhead();
            return;
          }
        }

        // Time frozen while the room plays means an ad, a decode stall or a
        // throttled tab. Tell the room so "wait for everyone" can hold.
        if (Math.abs(actualAdvance) < 0.05 && elapsed > 0.3) {
          if (stalledSince.current === 0) stalledSince.current = now;
          if (now - stalledSince.current > 2500 && !reportedBuffering.current) {
            reportStuck(true, 'time stood still');
          }
        } else if (stalledSince.current !== 0) {
          stalledSince.current = 0;
        }
      }

      /**
       * Clearing has to live outside the block above. Reporting a stall makes
       * the server pause the room, which flips isPlaying to false - so a clear
       * path gated on isPlaying can never run, and the room stays "waiting for
       * everyone" forever. Ask the player directly instead.
       */
      // A paused room has nothing to wait for, so any stall measurement is void.
      if (!pb.isPlaying) stalledSince.current = 0;

      const stillStuck =
        bufferingSince.current !== 0 || (pb.isPlaying ? stalledSince.current !== 0 : Boolean(pb.waiting) && moved < 0.05);
      if (reportedBuffering.current && !stillStuck) reportStuck(false, 'playing again');

      if (!pb.isPlaying) return;
      // Give a fresh seek time to settle before judging drift again.
      if (!settled) return;

      const seekThreshold = adapter.supportsFineRate ? HARD_SEEK_DRIFT : COARSE_SEEK_DRIFT;

      if (drift > seekThreshold && moved > 0.05) {
        /**
         * Put back and running from the same spot ahead again: SponsorBlock,
         * which skips its part every time it is reached. Give in the third
         * time. The room comes along as with any skip, unless somebody has
         * just moved it here on purpose - then we wait up there for them.
         */
        const again = Math.abs(localTime - pushed.current.to) < 1;
        pushed.current = again
          ? { ...pushed.current, count: pushed.current.count + 1 }
          : { to: localTime, from: target, count: 1 };
        if (pushed.current.count >= 3) {
          if (mayTakeAlong(pushed.current.from) && !isHidden()) {
            jumpBudget.current -= 1;
            lastSeekAt.current = now;
            onExternalSeek(localTime);
          } else {
            waitAhead();
          }
          return;
        }
      }

      if (Math.abs(drift) > seekThreshold) {
        adapter.seek(target + 0.25);
        lastSeekAt.current = Date.now();
      lastSample.current = null;
        if (adapter.supportsRate) adapter.setRate(pb.rate || 1);
        appliedRate.current = pb.rate || 1;
        return;
      }

      if (adapter.supportsFineRate) {
        const base = pb.rate || 1;
        const wanted = Math.abs(drift) > NUDGE_DRIFT ? base * (drift > 0 ? 0.94 : 1.06) : base;
        if (Math.abs(wanted - appliedRate.current) > 0.01) {
          adapter.setRate(wanted);
          appliedRate.current = wanted;
        }
      }
    }, 400);
    return () => window.clearInterval(timer);
  }, [onBuffering, onReport, onStarted, onExternalSeek, onNotice]);

  const openWindowRef = useRef(openWindow);
  openWindowRef.current = openWindow;

  useImperativeHandle(
    ref,
    () => ({
      setQuality: (id: string) => adapterRef.current?.setQuality?.(id),
      setCaptions: (enabled: boolean) => adapterRef.current?.setCaptions?.(enabled),
      getTime: () => adapterRef.current?.getTime() ?? 0,
      getDuration: () => adapterRef.current?.getDuration() ?? 0,
      getBuffered: () => adapterRef.current?.getBuffered?.() ?? 0,
      getDrift: () => driftRef.current,
      isReady: () => Boolean(adapterRef.current?.ready),
      unmute: () => adapterRef.current?.unmute?.(),
      getAudioInfo: () => adapterRef.current?.getAudioInfo?.() ?? null,
      streamViaServer: async () => {
        const current = live.current.item;
        if (!current || current.source !== 'youtube') return 'Only YouTube videos can be streamed through the server.';
        diag('restream-requested', { source: current.source });
        try {
          const res = await api.post<{ url: string }>('/restream/resolve', {
            source: current.source,
            sourceId: current.sourceId,
          });
          if (live.current.item?.id !== current.id) return null;
          askingFor.current = current.id;
          setRestream({ itemId: current.id, url: res.url });
          return null;
        } catch (err) {
          const message = err instanceof Error ? err.message : 'The server could not stream this video.';
          diag('restream-refused', { message: message.slice(0, 160) }, 'warn');
          return message;
        }
      },
      openWindow: () => openWindowRef.current(),
      reload: () => {
        diag('player-reload');
        setReloads((n) => n + 1);
      },
    }),
    []
  );

  return (
    <>
      <div className="player-mount" ref={mountRef} />
      {inWindow && item && (
        <SyncWindowCard
          item={item}
          link={link}
          canControl={canControl}
          canPlayHere={known?.place !== 'window' || Boolean(known.assumed)}
          onPlayHere={() => {
            embedIsStuck(false);
            syncWindow.keepFor(null);
            syncWindow.close();
          }}
          onSkip={onSkip}
        />
      )}
      {checking && (
        <div className="stage-overlay sync-window-card">
          <div className="inner" role="status" style={{ fontWeight: 600 }}>
            <div>
              <span className="spinner" style={{ width: 13, height: 13, marginRight: 8, verticalAlign: '-1px' }} />
              Checking whether this one plays here…
            </div>
          </div>
        </div>
      )}
      {loadError && !reachingPlayer && !inWindow && (
        <div className="stage-overlay">
          <div className="inner">
            <div style={{ fontSize: '1.8rem' }}>⚠️</div>
            <div style={{ fontWeight: 600 }}>{loadError}</div>
            <div className="small faint">
              {item?.source === 'youtube' && !restreamUrl
                ? "If YouTube wants you to sign in first, “Show YouTube's player” lets you reach its button."
                : 'Nothing here can fix this from inside the page - the site itself refused the embed.'}
            </div>
            <div className="row" style={{ gap: 8, marginTop: 4, flexWrap: 'wrap', justifyContent: 'center' }}>
              {windowUrl(item) && (
                <button
                  className="btn primary"
                  onClick={openWindow}
                  title="Opens the original page in its own window and keeps it in step with the room"
                >
                  <Icon name="expand" size={15} /> Watch it in the sync window
                </button>
              )}
              {externalLink(item) && !windowUrl(item) && (
                <a
                  className="btn"
                  href={externalLink(item)!}
                  target="_blank"
                  rel="noopener noreferrer"
                  title="Opens in a new tab - only for you, the room stays where it is"
                >
                  <Icon name="link" size={15} /> Watch it on the site
                </a>
              )}
              {item?.source === 'youtube' && !restreamUrl && (
                <button
                  className="btn"
                  onClick={onReachPlayer}
                  title="Hides this notice and lets your clicks reach YouTube's own player, e.g. to sign in"
                >
                  Show YouTube's player
                </button>
              )}
              {canControl && (
                <button className={windowUrl(item) ? 'btn' : 'btn primary'} onClick={onSkip}>
                  <Icon name="next" size={15} /> Skip for everyone
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
});

export function expectedPosition(pb: PlaybackState, serverOffset: number): number {
  if (!pb.isPlaying) return Math.max(0, pb.position);
  const serverNow = Date.now() + serverOffset;
  const elapsed = Math.max(0, serverNow - pb.stateAt) / 1000;
  return Math.max(0, pb.position + elapsed * (pb.rate || 1));
}
