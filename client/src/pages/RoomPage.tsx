import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useApp } from '../state/AppState';
import { useRoom } from '../hooks/useRoom';
import { SyncPlayer, expectedPosition, type SyncPlayerHandle } from '../components/player/SyncPlayer';
import type { PlayerIntent, QualityOption } from '../components/player/adapters';
import { QueuePanel } from '../components/room/QueuePanel';
import { PlaylistsPanel } from '../components/room/PlaylistsPanel';
import { ChatPanel } from '../components/room/ChatPanel';
import { PeoplePanel } from '../components/room/PeoplePanel';
import { AddMediaDialog } from '../components/room/AddMediaDialog';
import { RoomSettingsDialog } from '../components/room/RoomSettingsDialog';
import { CopyButton, Icon, Spinner } from '../components/ui';
import { formatTime, sourceLabel } from '../lib/format';
import type { MediaItem, Member, PlaybackState, QueueItem, RoomSnapshot } from '../lib/api';
import { recentDiag } from '../lib/diag';
import { PAGE_COMMIT } from '../lib/appVersion';
import { useLayoutMode } from '../lib/layoutMode';
import { isWatching, statusText, waitingText } from '../lib/viewerStatus';

type Tab = 'queue' | 'playlists' | 'chat' | 'people';

/** Shared by the page control bar and the fullscreen one. */
const RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];

export function RoomPage() {
  const { roomId } = useParams<{ roomId: string }>();
  const navigate = useNavigate();
  const { user, toast } = useApp();

  const {
    status,
    error,
    connected,
    room,
    queue,
    messages,
    members,
    playback,
    serverOffset,
    waitingForBuffer,
    typingUsers,
    currentItem,
    playlistsVersion,
    actions,
  } = useRoom(roomId);

  const playerRef = useRef<SyncPlayerHandle>(null);
  const stageRef = useRef<HTMLDivElement>(null);

  const [tab, selectTab] = useState<Tab>('queue');
  // Portrait screens show two panels at once: what to watch on the left, who is
  // watching on the right. Each side remembers its own tab.
  const split = useLayoutMode() === 'portrait';
  const [leftTab, setLeftTab] = useState<Tab>('queue');
  const [rightTab, setRightTab] = useState<Tab>('chat');
  const setTab = (next: Tab) => {
    selectTab(next);
    if (next === 'queue' || next === 'playlists') setLeftTab(next);
    else setRightTab(next);
  };
  /**
   * Browsers only allow sound after the viewer has interacted with the page.
   * Anyone who got here by clicking - the room list, an "Add" button - already
   * has, so there is nothing to ask them. Only a cold page load (an invite link,
   * a refresh) still shows "Join playback", because only then is a click needed.
   */
  const [armed, setArmed] = useState(() =>
    Boolean((navigator as Navigator & { userActivation?: { hasBeenActive: boolean } }).userActivation?.hasBeenActive)
  );
  const [adding, setAdding] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [volume, setVolume] = useState(() => Number(localStorage.getItem('wwf.volume') ?? 0.8));
  const [muted, setMuted] = useState(() => localStorage.getItem('wwf.muted') === '1');
  const [localTime, setLocalTime] = useState(0);
  const [loadedTime, setLoadedTime] = useState(0);
  const [scrubbing, setScrubbing] = useState<number | null>(null);
  const [unread, setUnread] = useState(0);
  const [playerFailed, setPlayerFailed] = useState(false);
  const [qualities, setQualities] = useState<QualityOption[]>([]);
  const [quality, setQuality] = useState('auto');
  const [captionsAvailable, setCaptionsAvailable] = useState(false);
  const [captionsOn, setCaptionsOn] = useState(() => localStorage.getItem('wwf.captions') === '1');
  // Collapsing the side panel is remembered per device.
  const [sideCollapsed, setSideCollapsed] = useState(() => localStorage.getItem('wwf.sideCollapsed') === '1');
  const [debugOpen, setDebugOpen] = useState(false);
  /** True while this viewer's picture is coming through the server, not the site. */
  const [restreaming, setRestreaming] = useState(false);
  /** The picture is in the sync window; this page only shows a card for it. */
  const [inWindow, setInWindow] = useState(false);
  /** The browser refused sound, so the player is muted until someone clicks. */
  const [soundBlocked, setSoundBlocked] = useState(false);
  /** The embed will not start until this viewer answers it - a bot check, a sign-in. */
  const [playerNeedsViewer, setPlayerNeedsViewer] = useState(false);
  /**
   * The click shield is down and clicks reach the embedded player itself. The
   * shield normally keeps the room in charge, but it also covered YouTube's
   * "Sign in to confirm you're not a bot" button, leaving no way past it.
   */
  const [reachingPlayer, setReachingPlayer] = useState(false);
  const [switchingToServer, setSwitchingToServer] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  /** Fullscreen has no chrome of its own, so the bar rides on the picture. */
  const [chromeVisible, setChromeVisible] = useState(true);
  const hideChromeAt = useRef<number>(0);

  // Any click or key press counts as the go-ahead - no need to find the one button.
  useEffect(() => {
    if (armed) return;
    const arm = () => setArmed(true);
    window.addEventListener('pointerdown', arm, true);
    window.addEventListener('keydown', arm, true);
    return () => {
      window.removeEventListener('pointerdown', arm, true);
      window.removeEventListener('keydown', arm, true);
    };
  }, [armed]);

  const others = useMemo(
    () => members.filter((m) => m.online && !m.banned && m.userId !== user?.id),
    [members, user?.id]
  );

  const canControl = room?.permissions.canControl ?? false;
  const canQueue = room?.permissions.canQueue ?? false;
  const duration = currentItem?.duration || playerRef.current?.getDuration() || 0;

  useEffect(() => localStorage.setItem('wwf.volume', String(volume)), [volume]);
  useEffect(() => localStorage.setItem('wwf.muted', muted ? '1' : '0'), [muted]);
  useEffect(() => localStorage.setItem('wwf.captions', captionsOn ? '1' : '0'), [captionsOn]);
  useEffect(() => localStorage.setItem('wwf.sideCollapsed', sideCollapsed ? '1' : '0'), [sideCollapsed]);

  /* Track the player clock for the scrub bar. */
  useEffect(() => {
    const timer = window.setInterval(() => {
      // Position 0 is a real position, so ask whether the player is loaded
      // rather than treating a falsy time as "no reading yet".
      const player = playerRef.current;
      setLocalTime(player?.isReady() ? player.getTime() : roomTime(playback, serverOffset));
      setLoadedTime(player?.getBuffered() ?? 0);
    }, 250);
    return () => window.clearInterval(timer);
  }, [playback, serverOffset]);

  /* Follow the browser's own fullscreen state - Esc and F11 bypass our button. */
  useEffect(() => {
    const sync = () => {
      const on = Boolean(document.fullscreenElement);
      setFullscreen(on);
      // Always start visible so the controls are discoverable on entry.
      if (on) showChrome();
    };
    document.addEventListener('fullscreenchange', sync);
    // Older Safari and Chrome only fire the prefixed event.
    document.addEventListener('webkitfullscreenchange', sync);
    return () => {
      document.removeEventListener('fullscreenchange', sync);
      document.removeEventListener('webkitfullscreenchange', sync);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * Hide the fullscreen bar a few seconds after the last movement, and take the
   * cursor with it. Checked on a timer rather than with a per-move setTimeout so
   * a moving mouse does not churn timers 60 times a second.
   */
  useEffect(() => {
    if (!fullscreen) {
      setChromeVisible(true);
      return;
    }
    const timer = window.setInterval(() => {
      setChromeVisible(Date.now() < hideChromeAt.current);
    }, 250);
    return () => window.clearInterval(timer);
  }, [fullscreen]);

  /* Unread chat badge while another tab is open. */
  const chatVisible = !sideCollapsed && (split ? rightTab : tab) === 'chat';
  useEffect(() => {
    if (chatVisible) setUnread(0);
  }, [chatVisible, messages.length]);

  useEffect(() => {
    if (!chatVisible && messages.length > 0) {
      const last = messages[messages.length - 1];
      if (last.kind === 'chat' && last.userId !== user?.id) setUnread((n) => n + 1);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages.length]);

  /* Keyboard shortcuts. */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      switch (e.key.toLowerCase()) {
        case ' ':
        case 'k':
          e.preventDefault();
          if (canControl) togglePlay();
          break;
        case 'arrowright':
          if (canControl) actions.seek(currentPosition() + (e.shiftKey ? 30 : 5));
          break;
        case 'arrowleft':
          if (canControl) actions.seek(Math.max(0, currentPosition() - (e.shiftKey ? 30 : 5)));
          break;
        case 'n':
          if (canControl) actions.next();
          break;
        case 'm':
          setMuted((m) => !m);
          break;
        case 'f':
          toggleFullscreen();
          break;
        case 'c':
          if (captionsAvailable) setCaptionsOn((v) => !v);
          break;
        case 'd':
          setDebugOpen((v) => !v);
          break;
        case 'b':
          setSideCollapsed((v) => !v);
          break;
        default:
          break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canControl, playback, serverOffset, captionsAvailable]);

  const showChrome = useCallback(() => {
    hideChromeAt.current = Date.now() + 2800;
    setChromeVisible(true);
  }, []);

  const currentPosition = () => {
    const player = playerRef.current;
    return player?.isReady() ? player.getTime() : roomTime(playback, serverOffset);
  };

  const togglePlay = () => {
    if (!canControl) {
      toast('Only hosts can control playback in this room', 'error');
      return;
    }
    setArmed(true);
    if (playback.isPlaying) {
      actions.pause(currentPosition());
      return;
    }
    // Play on a video that has finished means "again", not "the last second".
    const at = currentPosition();
    actions.play(duration > 0 && at >= duration - 1 ? 0 : at);
  };

  const toggleFullscreen = () => {
    const el = stageRef.current;
    if (!el) return;
    if (document.fullscreenElement) void document.exitFullscreen();
    else void el.requestFullscreen?.().catch(() => undefined);
  };

  const onAdd = useCallback(
    (items: MediaItem[], atTop?: boolean) => {
      actions.addToQueue(items, atTop);
      setAdding(false);
    },
    [actions]
  );

  const onBuffering = useCallback((b: boolean) => actions.reportBuffering(b), [actions]);
  const onReport = useCallback((p: number) => actions.reportPosition(p), [actions]);
  const onDuration = useCallback((itemId: string, s: number) => actions.reportDuration(itemId, s), [actions]);
  const onEnded = useCallback((itemId: string) => actions.reportEnded(itemId), [actions]);
  const onQualities = useCallback((options: QualityOption[], activeId: string) => {
    setQualities(options);
    setQuality(activeId);
  }, []);

  const changeQuality = useCallback((id: string) => {
    setQuality(id);
    playerRef.current?.setQuality(id);
  }, []);

  /**
   * A browser extension moved our playhead. Rather than fight it every 400ms,
   * carry the whole room to the new position - one person's SponsorBlock then
   * skips the sponsor for everybody.
   */
  const onExternalSeek = useCallback(
    (position: number) => {
      actions.seek(position);
    },
    [actions]
  );

  /** The site's own buttons in the sync window steer the room, like ours do. */
  const onIntent = useCallback(
    (intent: PlayerIntent) => {
      if (intent.type === 'play') actions.play(intent.position);
      else if (intent.type === 'pause') actions.pause(intent.position);
      else if (intent.type === 'seek') actions.seek(intent.position);
      else actions.setRate(intent.rate);
    },
    [actions]
  );

  const onNotice = useCallback((message: string) => toast(message, 'info'), [toast]);

  const onPlayerError = useCallback(
    (message: string) => {
      setPlayerFailed(true);
      toast(message, 'error');
    },
    [toast]
  );

  /* A new track gets a clean slate. */
  useEffect(() => {
    setPlayerFailed(false);
    setReachingPlayer(false);
  }, [playback.currentItemId]);

  /* Once the player plays again, the room takes the clicks back. */
  const onNeedsViewer = useCallback((needed: boolean, startedPlaying: boolean) => {
    setPlayerNeedsViewer(needed);
    if (startedPlaying) {
      setReachingPlayer(false);
      setPlayerFailed(false);
    }
  }, []);

  const reachPlayer = useCallback(() => setReachingPlayer(true), []);

  const streamViaServer = async () => {
    const player = playerRef.current;
    if (!player || switchingToServer) return;
    setSwitchingToServer(true);
    const failure = await player.streamViaServer();
    setSwitchingToServer(false);
    if (failure) toast(failure, 'error');
    else setReachingPlayer(false);
  };

  if (status === 'connecting') return <Spinner label="Joining the room" />;

  if (status === 'error' || status === 'kicked' || !room) {
    return (
      <div className="page">
        <div className="panel" style={{ maxWidth: 460, margin: '60px auto', textAlign: 'center' }}>
          <div style={{ fontSize: '2rem' }}>🚪</div>
          <h2>{status === 'kicked' ? 'You left this room' : 'Cannot open this room'}</h2>
          <p className="muted small">{error || 'The room may have been deleted.'}</p>
          <button className="btn primary" onClick={() => navigate('/')}>Back to rooms</button>
        </div>
      </div>
    );
  }

  const displayPosition = scrubbing ?? localTime;
  const progress = duration > 0 ? Math.min(100, (displayPosition / duration) * 100) : 0;
  const loaded = duration > 0 ? Math.min(100, (loadedTime / duration) * 100) : 0;

  const tabLabel = (t: Tab) => {
    switch (t) {
      case 'queue':
        return (
          <>
            <Icon name="list" size={14} /> Queue <span className="count">{queue.length}</span>
          </>
        );
      case 'playlists':
        return (
          <>
            <Icon name="list" size={14} /> Lists
          </>
        );
      case 'chat':
        return (
          <>
            <Icon name="chat" size={14} /> Chat
            {unread > 0 && <span className="count">{unread}</span>}
          </>
        );
      case 'people':
        return (
          <>
            <Icon name="users" size={14} /> People{' '}
            <span className="count">{members.filter((m) => m.online).length}</span>
          </>
        );
    }
  };

  const renderSide = (side: 'left' | 'right' | 'all', tabs: Tab[], active: Tab) => (
    <aside className="side" key={side} data-side={side}>
      <div className="tabs" role="tablist">
        {tabs.map((t) => (
          <button key={t} className="tab" role="tab" aria-selected={active === t} onClick={() => setTab(t)}>
            {tabLabel(t)}
          </button>
        ))}
      </div>

      {active === 'queue' && (
        <QueuePanel
          roomId={room.id}
          queue={queue}
          currentItemId={playback.currentItemId}
          canQueue={canQueue}
          canControl={canControl}
          repeatMode={playback.repeatMode}
          actions={actions}
          onAddClick={() => setAdding(true)}
          playingPlaylist={playback.playlistId ? playback.playlistName ?? 'a playlist' : null}
          onShowPlaylist={() => setTab('playlists')}
        />
      )}
      {active === 'playlists' && (
        <PlaylistsPanel
          roomId={room.id}
          queue={queue}
          canControl={canControl}
          activePlaylistId={playback.playlistId ?? null}
          currentItemId={playback.currentItemId}
          isPlaying={playback.isPlaying}
          currentPosition={Math.floor(displayPosition)}
          version={playlistsVersion}
          onStarting={() => setArmed(true)}
          onResume={() => actions.play()}
        />
      )}
      {active === 'chat' && (
        <ChatPanel messages={messages} typingUsers={typingUsers} myUserId={user!.id} actions={actions} />
      )}
      {active === 'people' && (
        <PeoplePanel room={room} members={members} myUserId={user!.id} onChanged={() => undefined} />
      )}
    </aside>
  );

  return (
    <div
      className={`room-layout${sideCollapsed ? ' side-collapsed' : ''}`}
    >
      <div className="stage-col">
        <div
          className={`stage${sideCollapsed ? ' wide' : ''}${fullscreen ? ' fullscreen' : ''}${
            fullscreen && !chromeVisible ? ' idle' : ''
          }${restreaming ? ' restreaming' : ''}`}
          ref={stageRef}
          onPointerMove={fullscreen ? showChrome : undefined}
          onPointerDown={fullscreen ? showChrome : undefined}
        >
          <SyncPlayer
            ref={playerRef}
            item={currentItem}
            playback={playback}
            serverOffset={serverOffset}
            armed={armed}
            volume={volume}
            muted={muted}
            onEnded={onEnded}
            onStarted={actions.reportStarted}
            onBuffering={onBuffering}
            onDuration={onDuration}
            onError={onPlayerError}
            onReport={onReport}
            onQualities={onQualities}
            onCaptionsAvailable={setCaptionsAvailable}
            captionsOn={captionsOn}
            canControl={canControl}
            canQueue={canQueue}
            onInWindow={setInWindow}
            onElsewhere={actions.reportElsewhere}
            onWatching={actions.reportWatching}
            others={others}
            onIntent={onIntent}
            onFollowPage={actions.followPage}
            onTitle={actions.reportTitle}
            onExternalSeek={onExternalSeek}
            onNotice={onNotice}
            onSkip={() => actions.next()}
            onRestreaming={setRestreaming}
            onSoundBlocked={setSoundBlocked}
            onNeedsViewer={onNeedsViewer}
            playerNeedsViewer={playerNeedsViewer}
            reachingPlayer={reachingPlayer}
            onReachPlayer={reachPlayer}
          />

          {/* Keeps clicks from reaching the embedded player so the room stays authoritative. */}
          {!reachingPlayer && (
            <div className="click-shield" onClick={togglePlay} onDoubleClick={toggleFullscreen} />
          )}

          {playerNeedsViewer && armed && !reachingPlayer && !restreaming && !playerFailed && !inWindow && (
            <div className="player-needs-you">
              <div className="small" style={{ fontWeight: 600 }}>
                YouTube won't start for you. Is it asking you something - like signing in to prove you're not a bot?
              </div>
              <div className="tiny faint">The others keep watching; you join back in as soon as it plays.</div>
              <div className="row" style={{ gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
                <button className="btn primary sm" onClick={reachPlayer}>
                  Let me click the player
                </button>
                <button
                  className="btn sm"
                  onClick={() => void streamViaServer()}
                  disabled={switchingToServer}
                  title="Your own picture comes through the server instead of YouTube's embed - nobody else is affected"
                >
                  <Icon name="sync" size={14} /> {switchingToServer ? 'Asking the server…' : 'Stream it via the server'}
                </button>
                <button
                  className="btn sm"
                  onClick={() => playerRef.current?.openWindow()}
                  title="Opens YouTube in its own window and keeps it in step with the room - nobody else is affected"
                >
                  <Icon name="expand" size={14} /> Use the sync window
                </button>
              </div>
            </div>
          )}

          {!currentItem && (
            <div className="stage-overlay">
              <div className="inner">
                <div style={{ fontSize: '2.2rem' }}>🎬</div>
                <h2>Nothing queued yet</h2>
                <p className="muted small">Add a YouTube link, a Twitch stream, or one of your own files.</p>
                {canQueue && (
                  <button className="btn primary" onClick={() => setAdding(true)}>
                    <Icon name="plus" size={16} /> Add media
                  </button>
                )}
              </div>
            </div>
          )}

          {currentItem && !armed && !playerFailed && !inWindow && (
            <div className="stage-overlay">
              <div className="inner">
                <div style={{ fontSize: '2.2rem' }}>🍿</div>
                <h2>Ready when you are</h2>
                <p className="muted small">
                  Browsers block sound until you interact with the page. Tap to join the room's playback.
                </p>
                <button className="btn primary" onClick={() => setArmed(true)}>
                  <Icon name="play" size={16} /> Join playback
                </button>
              </div>
            </div>
          )}

          {soundBlocked && armed && !playerNeedsViewer && !reachingPlayer && !inWindow && (
            // A click is exactly what the browser wants before it allows sound.
            <button className="sound-blocked" onClick={() => playerRef.current?.unmute()}>
              <Icon name="mute" size={16} /> The browser blocked the sound - click to turn it on
            </button>
          )}

          {/* Bottom right, clear of YouTube's own message in the middle-left. */}
          {reachingPlayer && (
              <div className="pill reach-pill">
                <span title="Your clicks go straight to the embedded player, not to the room">Clicks go to the player</span>
                <button
                  className="linklike tiny"
                  onClick={() => playerRef.current?.reload()}
                  title="Load the player again - after signing in to YouTube in another tab, for example"
                >
                  Reload
                </button>
                <button className="linklike tiny" onClick={() => setReachingPlayer(false)} title="Hand clicks back to the room">
                  Done
                </button>
              </div>
          )}

          <div className="stage-badges">
            {restreaming && (
              <div
                className="pill restream-pill"
                title="This site refused to be embedded, so the video is coming through your own server instead. Quality is capped by the admin setting."
              >
                <Icon name="sync" size={12} /> Restream via server
              </div>
            )}
            {/* A room that is playing is by definition not waiting - the server
                pauses in the same step it announces a wait. So never show the
                banner over a playing room, whatever the last event said. */}
            {waitingForBuffer && armed && !playback.isPlaying && (
              <div className="pill" style={{ height: 26 }}>
                <span className="spinner" style={{ width: 11, height: 11, borderWidth: 1.5 }} />
                {waitingText(members.filter((m) => m.buffering).map((m) => (m.userId === user?.id ? { ...m, displayName: 'you' } : m)))}
              </div>
            )}
            {/* Being in the room is not the same as watching. */}
            {currentItem &&
              others
                .filter((m) => m.status && !(m.buffering && waitingForBuffer && !playback.isPlaying))
                .slice(0, 3)
                .map((m) => (
                  <div className={`pill viewer-pill${isWatching(m) ? '' : ' absent'}`} key={m.userId}>
                    <span>{m.displayName} {statusText(m.status!)}</span>
                  </div>
                ))}
          </div>

          {!connected && (
            <div className="pill" style={{ position: 'absolute', top: 12, right: 12, zIndex: 6, height: 26 }}>
              <span className="dot off" /> Reconnecting…
            </div>
          )}

          {/* Fullscreen has no control bar under it, so put one on the picture. */}
          {fullscreen && (
            <div className="fs-bar" data-visible={chromeVisible} onPointerMove={showChrome}>
              <Scrubber
                progress={progress}
                loaded={loaded}
                duration={duration}
                disabled={!canControl || duration <= 0}
                onScrub={(seconds) => setScrubbing(seconds)}
                onCommit={(seconds) => {
                  setScrubbing(null);
                  actions.seek(seconds);
                }}
              />
              <div className="row" style={{ gap: 6, marginTop: 4 }}>
                <button className="btn ghost icon" onClick={togglePlay} title="Play or pause (space)">
                  <Icon name={playback.isPlaying ? 'pause' : 'play'} size={18} />
                </button>
                <button className="btn ghost icon" onClick={() => actions.next()} title="Next (n)" disabled={!canControl}>
                  <Icon name="next" size={16} />
                </button>
                <button className="btn ghost icon" onClick={() => setMuted((m) => !m)} disabled={inWindow} title={inWindow ? 'The sync window has its own volume' : 'Mute (m)'}>
                  <Icon name={muted || volume === 0 ? 'mute' : 'volume'} size={16} />
                </button>
                <input
                  className="volume"
                  type="range"
                  min={0}
                  max={1}
                  step={0.01}
                  value={muted ? 0 : volume}
                  disabled={inWindow}
                  onChange={(e) => {
                    setVolume(Number(e.target.value));
                    setMuted(false);
                  }}
                  aria-label="Volume"
                />
                <span className="mono tiny faint fs-time" style={{ marginLeft: 4 }}>
                  {formatTime(displayPosition)} / {formatTime(duration)}
                </span>
                <span className="truncate small grow fs-title" style={{ minWidth: 0, opacity: 0.85 }}>
                  {currentItem?.title}
                </span>
                {captionsAvailable && (
                  <button
                    className="btn ghost icon"
                    onClick={() => setCaptionsOn((v) => !v)}
                    title={captionsOn ? 'Turn subtitles off (c)' : 'Turn subtitles on (c)'}
                    style={captionsOn ? { color: 'var(--accent)' } : undefined}
                  >
                    <Icon name="captions" size={16} />
                  </button>
                )}
                {/* Resolution is per viewer, so it never leaves this browser. */}
                {qualities.length > 1 && (
                  <select
                    className="select sm"
                    value={quality}
                    onChange={(e) => changeQuality(e.target.value)}
                    aria-label="Resolution"
                    title="Resolution - your screen only"
                  >
                    {qualities.map((q) => (
                      <option key={q.id} value={q.id}>
                        {q.label}
                      </option>
                    ))}
                  </select>
                )}
                <select
                  className="select sm"
                  value={String(playback.rate)}
                  onChange={(e) => actions.setRate(Number(e.target.value))}
                  disabled={!canControl}
                  aria-label="Speed"
                  title={canControl ? 'Speed - changes it for everyone' : 'Only hosts can change the speed'}
                >
                  {RATES.map((r) => (
                    <option key={r} value={r}>
                      {r}×
                    </option>
                  ))}
                </select>
                <button className="btn ghost icon" onClick={toggleFullscreen} title="Leave fullscreen (f)">
                  <Icon name="collapse" size={16} />
                </button>
              </div>
            </div>
          )}
        </div>

        {/* ---- controls ---- */}
        <div className="controls">
          {/* Its own line at full width: squeezed between the buttons it only
              ever got ~150px. The whole title still shows on hover if cut. */}
          {currentItem && (
            <div className="now-playing">
              <span className="truncate" style={{ fontWeight: 600, fontSize: '0.9rem', minWidth: 0 }}>
                {currentItem.title}
              </span>
              <span className="tag">{sourceLabel(currentItem.source)}</span>
              {playback.playlistId ? (
                <button
                  className="linklike tiny hide-sm"
                  style={{ flex: 'none' }}
                  onClick={() => {
                    setSideCollapsed(false);
                    setTab('playlists');
                  }}
                  title="Show the playlist"
                >
                  from {playback.playlistName ?? 'a playlist'}
                </button>
              ) : (
                currentItem.addedByName && (
                  <span className="tiny faint hide-sm" style={{ flex: 'none' }}>
                    added by {currentItem.addedByName}
                  </span>
                )
              )}
            </div>
          )}
          <Scrubber
            progress={progress}
            loaded={loaded}
            duration={duration}
            disabled={!canControl || duration <= 0}
            onScrub={(seconds) => setScrubbing(seconds)}
            onCommit={(seconds) => {
              setScrubbing(null);
              actions.seek(seconds);
            }}
          />

          <div className="row between control-row" style={{ gap: 10 }}>
            <div className="row transport" style={{ gap: 2 }}>
              <button className="btn ghost icon" onClick={() => actions.prev()} disabled={!canControl} title="Previous">
                <Icon name="prev" size={17} />
              </button>
              <button
                className="btn primary icon"
                onClick={togglePlay}
                disabled={!canControl && !currentItem}
                title={playback.isPlaying ? 'Pause (space)' : 'Play (space)'}
              >
                <Icon name={playback.isPlaying ? 'pause' : 'play'} size={17} />
              </button>
              <button className="btn ghost icon" onClick={() => actions.next()} disabled={!canControl} title="Next (n)">
                <Icon name="next" size={17} />
              </button>

              <span className="mono tiny faint" style={{ marginLeft: 8, whiteSpace: 'nowrap' }}>
                {formatTime(displayPosition)} / {formatTime(duration)}
              </span>
            </div>

            <div className="row secondary-controls" style={{ gap: 4 }}>
              <button className="btn ghost icon" onClick={() => setMuted((m) => !m)} disabled={inWindow} title={inWindow ? 'The sync window has its own volume' : 'Mute (m)'}>
                <Icon name={muted || volume === 0 ? 'mute' : 'volume'} size={17} />
              </button>
              <input
                className="volume"
                type="range"
                min={0}
                max={1}
                step={0.01}
                value={muted ? 0 : volume}
                disabled={inWindow}
                onChange={(e) => {
                  setVolume(Number(e.target.value));
                  if (muted) setMuted(false);
                }}
                aria-label="Volume"
              />
              {canControl && (
                <select
                  className="select"
                  style={{ width: 74, height: 32 }}
                  value={playback.rate}
                  onChange={(e) => actions.setRate(Number(e.target.value))}
                  title="Playback speed"
                >
                  {RATES.map((r) => (
                    <option key={r} value={r}>{r}×</option>
                  ))}
                </select>
              )}
              {qualities.length > 1 && (
                <select
                  className="select"
                  style={{ width: 86, height: 32 }}
                  value={quality}
                  onChange={(e) => changeQuality(e.target.value)}
                  title={
                    currentItem?.source === 'youtube'
                      ? 'Resolution (YouTube treats this as a hint and may override it)'
                      : 'Resolution - only affects your own screen'
                  }
                >
                  {qualities.map((q) => (
                    <option key={q.id} value={q.id}>
                      {q.label}
                    </option>
                  ))}
                </select>
              )}
              {captionsAvailable && (
                <button
                  className="btn ghost icon"
                  onClick={() => setCaptionsOn((v) => !v)}
                  title={captionsOn ? 'Turn subtitles off (c)' : 'Turn subtitles on (c)'}
                  aria-pressed={captionsOn}
                  style={captionsOn ? { color: 'var(--accent)' } : undefined}
                >
                  <Icon name="captions" size={16} />
                </button>
              )}
              <button
                className="btn ghost icon hide-sm"
                onClick={() => setSideCollapsed((v) => !v)}
                title={sideCollapsed ? 'Show the queue and chat (b)' : 'Hide the queue and chat (b)'}
                style={sideCollapsed ? { color: 'var(--accent)' } : undefined}
              >
                <Icon name="panel-right" size={16} />
              </button>
              <button
                className="btn ghost icon hide-sm"
                onClick={() => setDebugOpen((v) => !v)}
                title="Diagnostics (d)"
                style={debugOpen ? { color: 'var(--accent)' } : undefined}
              >
                <Icon name="bug" size={16} />
              </button>
              <button className="btn ghost icon" onClick={toggleFullscreen} title="Fullscreen (f)">
                <Icon name="expand" size={16} />
              </button>
            </div>
          </div>
        </div>

        {/* ---- room header ---- */}
        <div className="row between room-header" style={{ gap: 10, flexWrap: 'wrap' }}>
          <div className="room-title-block">
            {/* min-width:0 all the way down, or the h2 refuses to truncate. */}
            <div className="row" style={{ gap: 8, minWidth: 0 }}>
              <h2 className="truncate" style={{ minWidth: 0 }}>{room.name}</h2>
              <span className="tag">
                <Icon name={room.isPublic ? 'globe' : 'lock'} size={11} />
                {room.isPublic ? 'Public' : 'Invite only'}
              </span>
              {room.myRole && room.myRole !== 'member' && <span className="tag accent">{room.myRole}</span>}
            </div>
            {room.topic && <div className="tiny faint truncate">{room.topic}</div>}
          </div>
          <div className="row room-header-actions" style={{ gap: 6 }}>
            <CopyButton value={`${window.location.origin}/join/${room.inviteToken}`} label="Invite link" />
            {room.permissions.canManage && (
              <button className="btn sm" onClick={() => setSettingsOpen(true)}>
                <Icon name="settings" size={14} /> Settings
              </button>
            )}
            <button className="btn sm" onClick={() => navigate('/')}>Leave</button>
          </div>
        </div>
      </div>

      {!sideCollapsed &&
        (split ? (
          <>
            {renderSide('left', ['queue', 'playlists'], leftTab)}
            {renderSide('right', ['chat', 'people'], rightTab)}
          </>
        ) : (
          renderSide('all', ['queue', 'playlists', 'chat', 'people'], tab)
        ))}

      {debugOpen && (
        <DebugPanel
          onClose={() => setDebugOpen(false)}
          room={room}
          playback={playback}
          serverOffset={serverOffset}
          connected={connected}
          members={members}
          currentItem={currentItem}
          waitingForBuffer={waitingForBuffer}
          player={playerRef}
        />
      )}

      {adding && <AddMediaDialog roomId={room.id} onClose={() => setAdding(false)} onAdd={onAdd} />}
      {settingsOpen && (
        <RoomSettingsDialog room={room} onClose={() => setSettingsOpen(false)} onSaved={() => undefined} />
      )}
    </div>
  );
}

/* ---------------------------------------------------------------- */
/* Scrubber                                                          */
/* ---------------------------------------------------------------- */

/** The room's clock - which only starts to count once somebody has the video running. */
function roomTime(playback: PlaybackState, serverOffset: number): number {
  return playback.starting ? playback.position : expectedPosition(playback, serverOffset);
}

function Scrubber({
  progress,
  loaded,
  duration,
  disabled,
  onScrub,
  onCommit,
}: {
  progress: number;
  /** How much is downloaded, as a percentage. Drawn behind the played part. */
  loaded: number;
  duration: number;
  disabled: boolean;
  onScrub: (seconds: number) => void;
  onCommit: (seconds: number) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);

  const positionFrom = (clientX: number) => {
    const el = ref.current;
    if (!el || duration <= 0) return 0;
    const rect = el.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    return ratio * duration;
  };

  useEffect(() => {
    if (!dragging) return;
    const move = (e: PointerEvent) => onScrub(positionFrom(e.clientX));
    const up = (e: PointerEvent) => {
      setDragging(false);
      onCommit(positionFrom(e.clientX));
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dragging, duration]);

  return (
    <div
      ref={ref}
      className={`scrub${dragging ? ' dragging' : ''}${disabled ? ' disabled' : ''}`}
      onPointerDown={(e) => {
        if (disabled) return;
        e.preventDefault();
        setDragging(true);
        onScrub(positionFrom(e.clientX));
      }}
      role="slider"
      aria-label="Seek"
      aria-valuemin={0}
      aria-valuemax={Math.round(duration)}
      aria-valuenow={Math.round((progress / 100) * duration)}
      tabIndex={disabled ? -1 : 0}
    >
      <div className="track">
        <div className="loaded" style={{ width: `${Math.max(loaded, progress)}%` }} />
        <div className="fill" style={{ width: `${progress}%` }} />
      </div>
      <div className="knob" style={{ left: `${progress}%` }} />
    </div>
  );
}


/* ---------------------------------------------------------------- */
/* Diagnostics                                                       */
/* ---------------------------------------------------------------- */

/**
 * Everything needed to explain "it went out of sync" without guessing:
 * the room's view, this player's view, and the gap between them.
 */
function DebugPanel({
  onClose,
  room,
  playback,
  serverOffset,
  connected,
  members,
  currentItem,
  waitingForBuffer,
  player,
}: {
  onClose: () => void;
  room: RoomSnapshot;
  playback: PlaybackState;
  serverOffset: number;
  connected: boolean;
  members: Member[];
  currentItem: QueueItem | null;
  waitingForBuffer: boolean;
  player: React.RefObject<SyncPlayerHandle | null>;
}) {
  const [, forceRender] = useState(0);

  useEffect(() => {
    const timer = window.setInterval(() => forceRender((n) => n + 1), 500);
    return () => window.clearInterval(timer);
  }, []);

  const local = player.current?.getTime() ?? 0;
  const expected = expectedPosition(playback, serverOffset);
  const drift = player.current?.getDrift() ?? 0;
  const buffered = player.current?.getBuffered() ?? 0;
  const buffering = members.filter((m) => m.buffering).map((m) => m.displayName);

  const rows: Array<[string, string]> = [
    ['Connection', connected ? 'connected' : 'DISCONNECTED'],
    ['Clock offset', `${serverOffset >= 0 ? '+' : ''}${Math.round(serverOffset)} ms`],
    ['Room says', `${playback.isPlaying ? 'playing' : 'paused'} @ ${expected.toFixed(2)}s (rate ${playback.rate}x)`],
    ['This player', `${player.current?.isReady() ? 'ready' : 'loading'} @ ${local.toFixed(2)}s`],
    ['Drift', `${drift >= 0 ? '+' : ''}${drift.toFixed(2)}s ${Math.abs(drift) > 2 ? '(correcting)' : '(in sync)'}`],
    [
      'Sound',
      (() => {
        const a = player.current?.getAudioInfo();
        if (!a) return 'the player does not report this';
        const flow =
          a.audioBytes !== null
            ? `, ${Math.round(a.audioBytes / 1024)} KB decoded`
            : a.hasAudio !== null
              ? a.hasAudio
                ? ', has an audio track'
                : ', NO audio track'
              : '';
        return `${a.muted ? 'MUTED' : 'on'}${flow}`;
      })(),
    ],
    [
      'Loaded',
      buffered > 0
        ? `${buffered.toFixed(1)}s downloaded (${(buffered - local).toFixed(1)}s ahead of the playhead)`
        : 'the player does not report this',
    ],
    ['Waiting for buffer', waitingForBuffer ? `yes${buffering.length ? `: ${buffering.join(', ')}` : ''}` : 'no'],
    ['Buffering now', buffering.length ? buffering.join(', ') : 'nobody'],
    ['Source', currentItem ? `${currentItem.source} · ${currentItem.sourceId.slice(0, 40)}` : 'nothing queued'],
    ['Room', `${room.id} · ${room.myRole ?? 'guest'} · control=${room.permissions.canControl}`],
    ['Online', `${members.filter((m) => m.online).length} of ${members.length}`],
    ['State stamp', new Date(playback.stateAt).toISOString().slice(11, 23)],
    [
      'Tab',
      `${document.visibilityState}${
        (navigator as Navigator & { userActivation?: { hasBeenActive: boolean } }).userActivation?.hasBeenActive
          ? ', clicked'
          : ', not clicked yet'
      }`,
    ],
    ['Page build', PAGE_COMMIT === 'dev' ? 'dev' : PAGE_COMMIT.slice(0, 7)],
  ];

  const events = recentDiag().slice(-12).reverse();
  const eventLine = (e: (typeof events)[number]) =>
    `${new Date(e.at).toLocaleTimeString()} ${e.kind}${e.hidden ? ' (hidden)' : ''}${
      e.detail ? ` ${JSON.stringify(e.detail)}` : ''
    }`;

  const copy = () => {
    const text = rows.map(([k, v]) => `${k}: ${v}`).join('\n');
    const log = recentDiag().slice(-60).map(eventLine).join('\n');
    navigator.clipboard
      ?.writeText(`Watch With Friends diagnostics\n${text}\n\nRecent events (also in the admin log, area "client"):\n${log}`)
      .catch(() => undefined);
  };

  return (
    <div className="debug-panel">
      <div className="row between" style={{ marginBottom: 6 }}>
        <strong className="small">Diagnostics</strong>
        <div className="row" style={{ gap: 4 }}>
          <button className="btn ghost sm" onClick={copy} title="Copy for a bug report">
            Copy
          </button>
          <button className="btn ghost icon sm" onClick={onClose} aria-label="Close diagnostics">
            <Icon name="close" size={13} />
          </button>
        </div>
      </div>
      <table className="debug-table">
        <tbody>
          {rows.map(([k, v]) => (
            <tr key={k}>
              <td>{k}</td>
              <td className="mono">{v}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="tiny faint" style={{ margin: '8px 0 4px' }}>
        Recent events - also sent to the admin log
      </div>
      <div className="debug-events mono">
        {events.length === 0 ? (
          <div className="faint">nothing yet</div>
        ) : (
          events.map((e, i) => (
            <div key={`${e.at}-${i}`} data-level={e.level}>
              {eventLine(e)}
            </div>
          ))
        )}
      </div>
    </div>
  );
}
