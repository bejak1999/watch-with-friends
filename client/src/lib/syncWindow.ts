/**
 * The sync window: the original page in a window of its own, kept in step by
 * userscript/wwf-sync.user.js. This is the room's end of the line.
 *
 * The window cannot be reached directly - YouTube and others cut window.opener -
 * so everything goes through the userscript, which also runs on this page and
 * passes messages on through Tampermonkey's storage. The sync logic lives in
 * the window; this tab only relays between it and the server, because it is
 * usually hidden behind the window and browsers all but stop timers there.
 */

import { useSyncExternalStore } from 'react';
import { diag, type DiagLevel } from './diag';
import { api, type PlaybackState, type QueueItem } from './api';
import type { ViewerStatus } from './viewerStatus';

/** Has to match the userscript's PROTOCOL for the two to understand each other. */
const PROTOCOL = 1;
export const SCRIPT_URL = '/userscript/wwf-sync.user.js';

export type WindowPhase =
  | 'idle'
  | 'loading'
  | 'starting'
  | 'playing'
  | 'paused'
  | 'waiting'
  | 'ahead'
  | 'ended'
  | 'ad'
  | 'click'
  | 'login'
  | 'answer'
  | 'refused'
  | 'no-video'
  | 'away'
  | 'free'
  | 'leaving';

interface WindowMessage {
  at: number;
  protocol?: number;
  windowId: string;
  itemId: string | null;
  phase: WindowPhase;
  reason?: string;
  hidden: boolean;
  host?: string;
  time?: number;
  duration?: number;
  live?: boolean;
  paused?: boolean;
  buffered?: number;
  muted?: boolean;
  events?: WindowEvent[];
  /** Read back from storage after a reload of this page, not sent just now. */
  replay?: boolean;
}

export interface WindowEvent {
  id: number;
  at: number;
  type: 'started' | 'stuck' | 'ended' | 'play' | 'pause' | 'seek' | 'rate' | 'follow' | 'title' | 'diag';
  itemId?: string | null;
  position?: number;
  rate?: number;
  stuck?: boolean;
  why?: string;
  heldMs?: number;
  afterMs?: number;
  url?: string;
  title?: string;
  kind?: string;
  level?: DiagLevel;
  detail?: Record<string, unknown>;
}

export interface SyncWindowState {
  script: 'checking' | 'missing' | 'mismatch' | 'ready';
  /** This server hands out a newer script than the one installed. */
  updateAvailable: boolean;
  window: 'closed' | 'opening' | 'open';
  /** The browser refused to open the window at all. */
  popupBlocked: boolean;
  phase: WindowPhase | null;
  itemId: string | null;
  hidden: boolean;
  host: string | null;
  reason: string | null;
  /** This video belongs in the window, whether that is open right now or not. */
  keptFor: string | null;
}

export interface RoomClock {
  playback: PlaybackState;
  serverOffset: number;
  canControl: boolean;
  canFollow: boolean;
  /** The others, as far as there is something to say about them. */
  people: Array<{ name: string; status: ViewerStatus | null; holds: boolean }>;
}

/** Silent for longer than this and the window is gone. */
const SILENT_MS = 10_000;
/** A hidden, paused window is only woken once a minute. */
const SILENT_HIDDEN_MS = 130_000;
/** Between two pages nobody speaks; a slow site needs a while to answer. */
const TURNING_MS = 25_000;
/** Closed, or on to the next page? That one speaks up within a tenth of a second. */
const LEFT_MS = 1500;

function randomId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');
}

function remembered(key: string): string | null {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function remember(key: string, value: string): void {
  try {
    sessionStorage.setItem(key, value);
  } catch {
    /* private mode: a reload then loses the window, nothing worse */
  }
}

/** Newer than? "1.10.0" beats "1.9.2". */
function isNewer(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
}

/** The page the sync window opens for this video, if there is one. */
export function windowUrl(item: QueueItem | null): string | null {
  if (!item) return null;
  if (item.source === 'youtube') return `https://www.youtube.com/watch?v=${encodeURIComponent(item.sourceId)}`;
  if (item.source === 'external') return item.sourceId;
  return null;
}

class SyncWindow {
  private state: SyncWindowState = {
    script: 'checking',
    updateAvailable: false,
    window: 'closed',
    popupBlocked: false,
    phase: null,
    itemId: null,
    hidden: false,
    host: null,
    reason: null,
    // Survives a reload of the room, so that one does not stop the window.
    keptFor: remembered('wwf.syncFor') || null,
  };
  private listeners = new Set<() => void>();
  private eventListeners = new Set<(e: WindowEvent) => void>();
  private session = '';
  private windowId = '';
  private started = false;
  private startedAt = 0;
  private lastEvent = 0;
  private heardAt = 0;
  private openedAt = 0;
  private opened: Window | null = null;
  private checkedAt = 0;
  private turning = false;
  private last: WindowMessage | null = null;
  private lastRoom: Record<string, unknown> = {};
  private scriptVersion: string | null = null;

  readonly subscribe = (fn: () => void): (() => void) => {
    this.start();
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  readonly snapshot = (): SyncWindowState => this.state;

  onEvent(fn: (e: WindowEvent) => void): () => void {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }

  private set(patch: Partial<SyncWindowState>): void {
    const next = { ...this.state, ...patch };
    if ((Object.keys(next) as Array<keyof SyncWindowState>).every((k) => next[k] === this.state[k])) return;
    this.state = next;
    this.listeners.forEach((fn) => fn());
  }

  private start(): void {
    if (this.started) return;
    this.started = true;
    this.startedAt = Date.now();
    this.session = remembered('wwf.syncSession') ?? randomId();
    this.windowId = remembered('wwf.syncWindow') ?? '';
    remember('wwf.syncSession', this.session);

    window.addEventListener('message', (e: MessageEvent) => {
      if (e.origin !== window.location.origin || e.data?.wwfSync !== 'script') return;
      if (e.data.type === 'hello') this.onScript(String(e.data.version ?? ''), Number(e.data.protocol));
      if (e.data.type === 'window' && e.data.session === this.session) this.onWindow(e.data.msg as WindowMessage | null);
    });

    const hello = () => window.postMessage({ wwfSync: 'page', type: 'hello', session: this.session }, window.location.origin);
    hello();
    window.setTimeout(() => {
      if (this.state.script === 'checking') hello();
    }, 500);
    window.setTimeout(() => {
      if (this.state.script === 'checking') this.set({ script: 'missing' });
    }, 1800);
    window.setInterval(() => this.checkAlive(), 1000);
  }

  private onScript(version: string, protocol: number): void {
    const first = this.scriptVersion === null;
    this.scriptVersion = version;
    this.set({ script: protocol === PROTOCOL ? 'ready' : 'mismatch' });
    if (!first) return;
    api
      .get<{ syncScript?: string | null }>('/config')
      .then((c) => {
        const updateAvailable = Boolean(c.syncScript && isNewer(c.syncScript, version));
        this.set({ updateAvailable });
        if (updateAvailable) diag('win-script-old', { installed: version, server: c.syncScript });
      })
      .catch(() => undefined);
  }

  private onWindow(msg: WindowMessage | null): void {
    if (!msg || typeof msg !== 'object' || !this.windowId || msg.windowId !== this.windowId) return;
    if (msg.replay && (Date.now() - msg.at > SILENT_MS || msg.phase === 'leaving')) return;
    // Tampermonkey updates on its own time: the next page over there can already
    // run a newer script than the one that came with this tab.
    if (msg.protocol !== undefined && msg.protocol !== PROTOCOL && this.state.script !== 'mismatch') {
      diag('win-script-mismatch', { window: msg.protocol, room: PROTOCOL }, 'warn');
      this.set({ script: 'mismatch' });
    }

    this.last = msg;
    this.heardAt = Date.now();
    if (msg.phase === 'leaving') window.setTimeout(() => this.checkAlive(), LEFT_MS + 50);
    if (msg.phase === 'loading') this.turning = true;
    else if (msg.phase !== 'leaving') this.turning = false;
    this.set({
      window: 'open',
      popupBlocked: false,
      phase: msg.phase,
      itemId: msg.itemId,
      hidden: msg.hidden,
      host: msg.host ?? null,
      reason: msg.reason ?? null,
    });

    for (const e of msg.events ?? []) {
      if (e.id <= this.lastEvent) continue;
      this.lastEvent = e.id;
      // Happened before this page was loaded; whoever was here then has dealt with it.
      if (e.at < this.startedAt) continue;
      if (e.type === 'diag' && typeof e.kind === 'string') {
        diag(e.kind, { host: msg.host, windowHidden: msg.hidden, ...e.detail }, e.level ?? 'info');
      } else {
        this.eventListeners.forEach((fn) => fn(e));
      }
    }
    // Status alone changes nothing in the state above, but the clock moved on.
    this.eventListeners.forEach((fn) => fn({ id: 0, at: msg.at, type: 'diag' }));
  }

  private checkAlive(): void {
    const now = Date.now();
    // This tab was asleep itself (computer, frozen tab): let the window speak first.
    if (now - this.checkedAt > 5000) this.heardAt = now;
    this.checkedAt = now;
    if (this.state.window === 'closed') return;
    const quiet = now - Math.max(this.heardAt, this.openedAt);
    const limit =
      this.state.phase === 'leaving'
        ? // The old page only goes once the new one has answered, so the next word is due at once.
          LEFT_MS
        : this.state.window === 'opening' || this.turning
          ? TURNING_MS
          : this.state.hidden
            ? SILENT_HIDDEN_MS
            : SILENT_MS;
    // Only our own first page can be asked directly; the sites after it cut the connection.
    const shut = this.state.window === 'opening' && this.opened?.closed;
    if (quiet > limit || shut) {
      diag('win-gone', { phase: this.state.phase, quietS: Math.round(quiet / 1000) });
      this.last = null;
      this.set({ window: 'closed', phase: null, itemId: null });
    }
    this.eventListeners.forEach((fn) => fn({ id: 0, at: Date.now(), type: 'diag' }));
  }

  keepFor(itemId: string | null): void {
    if (itemId === this.state.keptFor) return;
    remember('wwf.syncFor', itemId ?? '');
    this.set({ keptFor: itemId });
  }

  /** Has to run inside a click, or the browser blocks the window. */
  open(): void {
    this.start();
    this.windowId = randomId();
    remember('wwf.syncWindow', this.windowId);
    this.last = null;
    this.turning = false;
    this.openedAt = Date.now();
    const width = Math.min(1360, Math.round(window.screen.availWidth * 0.85));
    const height = Math.min(860, Math.round(window.screen.availHeight * 0.85));
    const opened = window.open(
      `/sync-window#session=${this.session}&window=${this.windowId}`,
      `wwf-sync-${this.windowId}`,
      `popup,width=${width},height=${height}`
    );
    this.opened = opened;
    diag('win-open', { blocked: !opened });
    this.set({ window: opened ? 'opening' : 'closed', popupBlocked: !opened, phase: null, itemId: null, hidden: false });
    this.post(this.lastRoom);
  }

  focus(): void {
    this.post({ ...this.lastRoom, command: { id: Date.now(), name: 'focus' } });
  }

  /** The video plays in the room itself. The window closes, or says that it may be closed. */
  close(): void {
    this.lastRoom = { mode: 'idle' };
    this.post({ mode: 'idle', command: { id: Date.now(), name: 'close' } });
    this.windowId = '';
    remember('wwf.syncWindow', '');
    this.last = null;
    this.set({ window: 'closed', phase: null, itemId: null });
    diag('win-close');
  }

  /** Tell the window what the room is doing. */
  follow(item: QueueItem, clock: RoomClock): void {
    const { playback: p } = clock;
    this.post({
      mode: 'play',
      itemId: item.id,
      url: windowUrl(item),
      title: item.title,
      isPlaying: p.isPlaying,
      waiting: Boolean(p.waiting),
      starting: Boolean(p.starting),
      position: p.position,
      rate: p.rate || 1,
      stateAt: p.stateAt,
      offset: clock.serverOffset,
      canControl: clock.canControl,
      canFollow: clock.canFollow,
      people: clock.people,
    });
  }

  /** Nothing plays at all; the window waits for the next one. */
  idle(): void {
    this.post({ mode: 'idle', empty: true });
  }

  /** Not clear yet whether the next video needs the window: the one over there stops where it is. */
  hold(): void {
    const room = this.lastRoom as { mode?: string; isPlaying?: boolean; starting?: boolean; position: number; rate: number; stateAt: number; offset: number };
    if (room.mode !== 'play') return;
    const now = Date.now() + room.offset;
    const ran = room.isPlaying && !room.starting ? (Math.max(0, now - room.stateAt) / 1000) * room.rate : 0;
    this.post({ ...room, isPlaying: false, waiting: false, starting: false, position: room.position + ran, stateAt: now });
  }

  /** The viewer left the room. */
  leave(): void {
    if (this.state.window !== 'closed') this.post({ mode: 'gone', pause: true });
  }

  private post(room: Record<string, unknown>): void {
    if (room.command === undefined) this.lastRoom = room;
    window.postMessage(
      {
        wwfSync: 'page',
        type: 'room',
        session: this.session,
        room: {
          ...room,
          at: Date.now(),
          windowId: this.windowId,
          home: `${window.location.origin}/sync-window`,
        },
      },
      window.location.origin
    );
  }

  /** What the window last said about this item, or null when it knows nothing yet. */
  reading(itemId: string): { time: number; duration: number; buffered: number; live: boolean; muted: boolean; phase: WindowPhase } | null {
    const m = this.last;
    if (!m || m.itemId !== itemId || typeof m.time !== 'number') return null;
    // Say it stopped talking: running on without it for more than a moment is a guess.
    const since = m.phase === 'playing' && !m.paused ? Math.min(3, Math.max(0, (Date.now() - m.at) / 1000)) : 0;
    return {
      time: m.time + since,
      duration: m.duration ?? 0,
      buffered: m.buffered ?? 0,
      live: Boolean(m.live),
      muted: Boolean(m.muted),
      phase: m.phase,
    };
  }
}

export const syncWindow = new SyncWindow();

export function useSyncWindow(): SyncWindowState {
  return useSyncExternalStore(syncWindow.subscribe, syncWindow.snapshot);
}
