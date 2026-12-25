import type { Server as HttpServer } from 'http';
import { Server, Socket } from 'socket.io';
import { db, getSettingNumber } from './db';
import { SESSION_COOKIE, avatarUrlFor, newId, userFromToken } from './auth';
import {
  addToQueue,
  canControl,
  canManageRoom,
  canQueue,
  clearQueue,
  currentMedia,
  memberList,
  memberRole,
  moveQueueItem,
  nextEpisodeId,
  nextItemId,
  playbackState,
  prevEpisodeId,
  prevItemId,
  projectedPosition,
  queueDTO,
  queueRows,
  recentMessages,
  removeQueueItem,
  roomById,
  shuffleQueue,
  upNext,
  writePlayback,
} from './services/rooms';
import { z } from 'zod';
import { creditWatchTime, logPlay } from './services/stats';
import { createLogger } from './services/logger';
import { describeBrowser } from './services/clientInfo';
import { versionInfo } from './services/version';
import { fallbackTitle, pageUrl } from './services/pageInfo';
import { parseMediaUrl, resolveYoutubeVideo } from './services/media';
import { markWatched, recordEpisode, recordProgress, resetProgress, setRoomPlaylist } from './services/playlistProgress';
import type { MediaItem, PublicUser, RoomRole, RoomRow } from './types';

const log = createLogger('sync');
/** What browsers report about themselves: visibility, players, sound, errors. */
const clientLog = createLogger('client');

/**
 * Socket payloads arrive straight from a browser, so they get the same
 * validation as the REST body. Without this a member could stuff arbitrary
 * strings into the queue that every other viewer then renders and loads.
 */
const queueItemSchema = z.object({
  source: z.enum(['youtube', 'vimeo', 'twitch', 'twitch_live', 'ard', 'zdf', 'arte', 'srg', 'dailymotion', 'peertube', 'archive', 'mediathek', 'direct', 'external', 'upload']),
  sourceId: z.string().min(1).max(2000),
  url: z
    .string()
    .max(2000)
    .refine(
      (v) => !v || /^https?:\/\//i.test(v) || v.startsWith('/api/uploads/'),
      'only http(s) links or uploads on this server can be queued'
    )
    .nullish(),
  title: z.string().min(1).max(300),
  author: z.string().max(200).nullish(),
  duration: z.number().finite().min(0).max(86400 * 7).nullish(),
  thumbnail: z
    .string()
    .max(1000)
    .refine((v) => !v || /^https?:\/\//i.test(v), 'thumbnails must be http(s)')
    .nullish(),
});

const queueAddSchema = z.object({
  items: z.array(queueItemSchema).min(1).max(500),
  atTop: z.boolean().optional(),
  silent: z.boolean().optional(),
});

/** Cheap per-socket flood control for the chatty events. */
class Bucket {
  private hits: number[] = [];
  constructor(
    private limit: number,
    private windowMs: number
  ) {}
  allow(): boolean {
    const now = Date.now();
    this.hits = this.hits.filter((t) => now - t < this.windowMs);
    if (this.hits.length >= this.limit) return false;
    this.hits.push(now);
    return true;
  }
}

let io: Server | null = null;

interface SocketState {
  user: PublicUser;
  roomId: string | null;
  buffering: boolean;
  reportedPosition: number;
  reportedAt: number;
  /** Seconds away from the room clock at the moment of the last report. */
  drift: number;
  /** Since when that has been more than a hiccup; 0 while in line. */
  offSince: number;
  /** What the people list was last told, so a change goes out at once. */
  shownOff: boolean;
  chatBucket: Bucket;
  queueBucket: Bucket;
  diagBucket: Bucket;
  /** "Chrome 141 · Windows" - in every log line about this viewer. */
  browser: string;
  /** The tab is in the background. A hidden tab never holds the room up. */
  hidden: boolean;
  /** Build of the page this browser is running, which can lag behind ours. */
  clientCommit: string | null;
  /** Does this viewer have the video open? null until their page says so. */
  watching: { itemId: string; here: boolean; viaWindow: boolean; status: string | null } | null;
}

const socketState = new WeakMap<Socket, SocketState>();
/** roomId -> whether the server auto-paused while waiting for a buffering viewer. */
const autoPaused = new Map<string, boolean>();
/** roomId -> when the wait began, so one stuck viewer cannot hold it forever. */
const waitingSince = new Map<string, number>();
/** roomId -> timestamp of the last track change, used to swallow duplicate "ended". */
const lastAdvance = new Map<string, number>();
/** roomId -> pending "everyone left" freeze, cancelled if anybody comes back. */
const emptyRoomTimers = new Map<string, NodeJS.Timeout>();
/**
 * roomId -> the queue ran out. The room keeps the last video selected, paused
 * at its end, which used to look exactly like "something is still playing" -
 * so a video added afterwards sat there until somebody found the play button.
 */
const queueEnded = new Map<string, boolean>();
/**
 * roomId -> a video was just selected and nobody's player has started it yet.
 * Players need a moment to load, and the clock used to run meanwhile: everyone
 * jumped into the episode a second or two late. The first player that really
 * runs sets the clock instead (player:started).
 */
const startingSince = new Map<string, number>();
/** After this the clock stands as it is; a late start is then a late joiner. */
const START_WINDOW_MS = 15_000;

/**
 * Rooms whose video opens in a window of its own. Everybody has to click first,
 * maybe sign in or answer a cookie prompt, so the clock waits for the first
 * player however long that takes - otherwise it runs with nobody watching.
 */
const patientStart = new Set<string>();

function isStarting(roomId: string): boolean {
  const since = startingSince.get(roomId);
  return since !== undefined && (patientStart.has(roomId) || Date.now() - since < START_WINDOW_MS);
}

/**
 * For writes that do not name a position. The stored clock runs on while a
 * video is starting, but nobody has seen any of that time yet.
 */
function whereItStands(roomId: string): { position?: number } {
  return isStarting(roomId) ? { position: roomById(roomId)?.position ?? 0 } : {};
}
/**
 * Rooms the server paused because the last sync window was closed. Nobody
 * pressed pause, so they go on by themselves once somebody opens it again.
 */
const heldForViewer = new Set<string>();
const holdTimers = new Map<string, NodeJS.Timeout>();
/** A reload or a page change is not the end of watching. */
const NOBODY_GRACE_MS = 3000;
/**
 * `${roomId}:${userId}` -> a "left" line not posted yet. A background tab gets
 * frozen and thawed by the browser every minute or so, and each thaw is a
 * disconnect plus a rejoin: the chat filled with "joined" / "left" pairs for
 * somebody who never went anywhere. Wait a little before saying they left.
 */
const pendingLeaves = new Map<string, NodeJS.Timeout>();
const LEAVE_GRACE_MS = 90_000;

/**
 * A page reload, a phone locking its screen or a few seconds of bad signal all
 * look exactly like the last viewer leaving. Freezing the room instantly meant
 * coming back to a paused video that only a manual play would revive, so wait a
 * little and let a reconnect cancel it.
 */
const EMPTY_ROOM_GRACE_MS = 45_000;
/** Heartbeat period, and therefore the granularity of watch-time accrual. */
const TICK_SECONDS = 5;
/**
 * Longest the room will hold for a buffering viewer. Past this their player
 * is presumed broken rather than slow, and everyone else stops being punished
 * for it.
 */
const MAX_WAIT_MS = 25_000;

function cancelEmptyRoomFreeze(roomId: string): void {
  const timer = emptyRoomTimers.get(roomId);
  if (timer) {
    clearTimeout(timer);
    emptyRoomTimers.delete(roomId);
  }
}

function scheduleEmptyRoomFreeze(roomId: string): void {
  cancelEmptyRoomFreeze(roomId);
  const timer = setTimeout(() => {
    emptyRoomTimers.delete(roomId);
    // Somebody may have rejoined while we waited.
    if (onlineUserIds(roomId).size > 0) return;
    const room = roomById(roomId);
    if (room?.is_playing === 1) {
      writePlayback(roomId, { isPlaying: false, ...whereItStands(roomId) });
      emitPlayback(roomId);
      // Worth a line: "it was paused when I came back" and "it stopped on its
      // own" look identical from the outside, and this is one of the few
      // things that pauses a room without anybody pressing anything.
      log.info('froze an abandoned room', {
        room: roomId,
        afterMs: EMPTY_ROOM_GRACE_MS,
        position: room.position,
      });
    }
  }, EMPTY_ROOM_GRACE_MS);
  timer.unref?.();
  emptyRoomTimers.set(roomId, timer);
}

/** Frees per-room bookkeeping when a room goes away. */
export function forgetRoom(roomId: string): void {
  cancelEmptyRoomFreeze(roomId);
  autoPaused.delete(roomId);
  waitingSince.delete(roomId);
  lastAdvance.delete(roomId);
  queueEnded.delete(roomId);
  startingSince.delete(roomId);
  patientStart.delete(roomId);
  heldForViewer.delete(roomId);
  clearTimeout(holdTimers.get(roomId));
  holdTimers.delete(roomId);
}

/* ------------------------------------------------------------------ */
/* Presence helpers                                                    */
/* ------------------------------------------------------------------ */

function socketsIn(roomId: string): Socket[] {
  if (!io) return [];
  const room = io.sockets.adapter.rooms.get(`room:${roomId}`);
  if (!room) return [];
  const out: Socket[] = [];
  for (const id of room) {
    const s = io.sockets.sockets.get(id);
    if (s) out.push(s);
  }
  return out;
}

export function getOnlineCounts(): Map<string, number> {
  const counts = new Map<string, number>();
  if (!io) return counts;
  for (const [key, set] of io.sockets.adapter.rooms) {
    if (!key.startsWith('room:')) continue;
    const roomId = key.slice(5);
    const users = new Set<string>();
    for (const id of set) {
      const s = io.sockets.sockets.get(id);
      const st = s && socketState.get(s);
      if (st) users.add(st.user.id);
    }
    counts.set(roomId, users.size);
  }
  return counts;
}

function onlineUserIds(roomId: string): Set<string> {
  const ids = new Set<string>();
  for (const s of socketsIn(roomId)) {
    const st = socketState.get(s);
    if (st) ids.add(st.user.id);
  }
  return ids;
}

/* ------------------------------------------------------------------ */
/* Snapshots                                                           */
/* ------------------------------------------------------------------ */

export function roomSnapshot(roomId: string, user: PublicUser) {
  const room = roomById(roomId);
  if (!room) return null;
  const role = memberRole(roomId, user.id);
  const owner = room.owner_id
    ? (db.prepare('SELECT display_name FROM users WHERE id = ?').get(room.owner_id) as
        | { display_name: string }
        | undefined)
    : undefined;

  return {
    id: room.id,
    name: room.name,
    topic: room.topic,
    ownerId: room.owner_id,
    ownerName: owner?.display_name ?? null,
    inviteToken: room.invite_token,
    isPublic: room.is_public === 1,
    controlMode: room.control_mode,
    queueMode: room.queue_mode,
    waitForBuffer: room.wait_for_buffer === 1,
    /** Playlist this queue came from, so the room can say what it is watching. */
    playlistId: room.playlist_id,
    /**
     * Whether the room is currently holding for somebody. The banner used to be
     * driven only by the sync:waiting event, so a client that missed the "all
     * clear" - a reconnect is enough - showed "Waiting for everyone" forever
     * over a room that was playing perfectly well. Carry the truth in the
     * snapshot so every join corrects itself.
     */
    waiting: autoPaused.get(roomId) === true,
    createdAt: room.created_at,
    myRole: role,
    permissions: {
      canControl: canControl(room, user, role),
      canQueue: canQueue(room, user, role),
      canManage: canManageRoom(room, user, role),
    },
    playback: playbackPayload(roomId)!,
  };
}

/**
 * Clients extrapolate from `position` at `stateAt`, so both must describe the same
 * instant. Sending a projected position with the original timestamp would make every
 * client count the elapsed time twice and creep forward on each heartbeat.
 */
function playbackPayload(roomId: string) {
  const room = roomById(roomId);
  if (!room) return null;
  const next = upNext(room);
  return {
    ...playbackState(room),
    next: next && { source: next.source, sourceId: next.sourceId },
    serverNow: Date.now(),
    starting: isStarting(roomId),
    waiting: autoPaused.get(roomId) === true,
  };
}

/** Off by more than this, for longer than that, is worth showing. A seek is not. */
const OFF_BY_S = 2;
const OFF_FOR_MS = 3000;
/** No report for this long and we simply do not know where they are. */
const REPORT_STALE_MS = 15_000;

function isOff(st: SocketState): boolean {
  const now = Date.now();
  return st.offSince > 0 && now - st.offSince >= OFF_FOR_MS && now - st.reportedAt < REPORT_STALE_MS;
}

function membersPayload(roomId: string) {
  const online = onlineUserIds(roomId);
  const buffering = new Set<string>();
  const drifts = new Map<string, number>();
  const statuses = new Map<string, string | null>();
  const itemId = roomById(roomId)?.current_item_id;
  for (const s of socketsIn(roomId)) {
    const st = socketState.get(s);
    if (!st) continue;
    // With the room open twice, the one where the video runs counts. One that is
    // not watching and gives no reason (about to change pages) says nothing.
    const w = st.watching?.itemId === itemId ? st.watching : null;
    if (w && (w.here || w.status) && statuses.get(st.user.id) !== null) statuses.set(st.user.id, w.status);
    if (st.buffering) buffering.add(st.user.id);
    if (isOff(st)) drifts.set(st.user.id, st.drift);
  }
  return memberList(roomId).map((m) => ({
    userId: m.user_id,
    username: m.username,
    displayName: m.display_name,
    avatarColor: m.avatar_color,
    avatarUrl: avatarUrlFor(m.user_id, m.avatar_updated_at),
    role: m.role,
    banned: m.banned === 1,
    online: online.has(m.user_id),
    buffering: buffering.has(m.user_id),
    // The difference, not the position: this list goes out every 10s, and a
    // position that old compared with a running clock looked "off" for everyone.
    drift: drifts.get(m.user_id) ?? null,
    status: statuses.get(m.user_id) ?? null,
  }));
}

function emitPlayback(roomId: string) {
  const payload = playbackPayload(roomId);
  if (!payload || !io) return;
  io.to(`room:${roomId}`).emit('player:state', payload);
}

function emitMembers(roomId: string) {
  if (!io) return;
  io.to(`room:${roomId}`).emit('members:state', { members: membersPayload(roomId) });
}

export function broadcastQueue(roomId: string, systemMessage?: string) {
  if (!io) return;
  io.to(`room:${roomId}`).emit('queue:state', { queue: queueDTO(roomId) });
  if (systemMessage) systemMessageTo(roomId, systemMessage);
}

/** Pushes a fresh per-user snapshot (permissions differ per viewer). */
export function broadcastRoom(roomId: string) {
  if (!io) return;
  for (const s of socketsIn(roomId)) {
    const st = socketState.get(s);
    if (!st) continue;
    const snap = roomSnapshot(roomId, st.user);
    if (snap) s.emit('room:updated', { room: snap });
  }
  emitMembers(roomId);
}

export function kickUser(roomId: string, userId: string | null, reason: string) {
  for (const s of socketsIn(roomId)) {
    const st = socketState.get(s);
    if (!st) continue;
    if (userId === null || st.user.id === userId) {
      s.emit('room:kicked', { reason });
      s.leave(`room:${roomId}`);
      st.roomId = null;
    }
  }
}

/** A line in the room's chat from the app itself, for callers outside the socket layer. */
export function broadcastSystemMessage(roomId: string, body: string): void {
  systemMessageTo(roomId, body);
}

function announceLeaveLater(roomId: string, user: PublicUser): void {
  const key = `${roomId}:${user.id}`;
  if (pendingLeaves.has(key)) return;
  const timer = setTimeout(() => {
    pendingLeaves.delete(key);
    if (!onlineUserIds(roomId).has(user.id)) systemMessageTo(roomId, `${user.displayName} left`);
  }, LEAVE_GRACE_MS);
  timer.unref?.();
  pendingLeaves.set(key, timer);
}

/** True when this user had only just dropped out - a reconnect, not a new arrival. */
function cancelPendingLeave(roomId: string, userId: string): boolean {
  const key = `${roomId}:${userId}`;
  const timer = pendingLeaves.get(key);
  if (!timer) return false;
  clearTimeout(timer);
  pendingLeaves.delete(key);
  return true;
}

function systemMessageTo(roomId: string, body: string) {
  const id = newId();
  const now = Date.now();
  db.prepare('INSERT INTO messages (id, room_id, user_id, kind, body, created_at) VALUES (?, ?, NULL, ?, ?, ?)').run(
    id,
    roomId,
    'system',
    body,
    now
  );
  trimHistory(roomId);
  io?.to(`room:${roomId}`).emit('chat:message', {
    message: { id, userId: null, kind: 'system', body, createdAt: now, displayName: null, avatarColor: null },
  });
}

function trimHistory(roomId: string) {
  const limit = Math.max(50, getSettingNumber('chat_history_limit') || 300);
  db.prepare(
    `DELETE FROM messages WHERE room_id = ? AND id NOT IN
      (SELECT id FROM messages WHERE room_id = ? ORDER BY created_at DESC LIMIT ?)`
  ).run(roomId, roomId, limit);
}

/* ------------------------------------------------------------------ */
/* Playback transitions                                                */
/* ------------------------------------------------------------------ */

function markPlayed(itemId: string | null) {
  if (!itemId) return;
  db.prepare('UPDATE queue_items SET played_at = ? WHERE id = ? AND played_at IS NULL').run(Date.now(), itemId);
}

/**
 * Is the room free to start something new without interrupting anybody? Yes
 * when nothing is selected, when the queue has run out, or when the selected
 * video sits finished at its end (which survives a restart, unlike the flag).
 * A video paused halfway is not idle - somebody paused it on purpose.
 */
export function roomIsIdle(roomId: string): boolean {
  const room = roomById(roomId);
  if (!room) return false;
  if (!room.current_item_id) return true;
  if (room.is_playing === 1) return false;
  if (queueEnded.get(roomId)) return true;
  const item = currentMedia(room);
  return Boolean(item?.duration && item.duration > 0 && room.position >= item.duration - 2);
}

/**
 * Select what plays. `playlistId` says which list `itemId` belongs to: null for
 * the queue, or a saved playlist whose episode it is. Picking from one list
 * leaves the other exactly as it was - the two are not connected.
 */
function selectItem(roomId: string, itemId: string | null, autoplay: boolean, playlistId: string | null = null) {
  queueEnded.delete(roomId);
  heldForViewer.delete(roomId);
  setRoomPlaylist(roomId, itemId ? playlistId : null);
  const room = writePlayback(roomId, { currentItemId: itemId, position: 0, isPlaying: autoplay && Boolean(itemId) });
  const media = currentMedia(room);
  if (media) logPlay(roomId, media.title, media.source, media.addedBy);
  if (!playlistId) markPlayed(itemId);
  lastAdvance.set(roomId, Date.now());
  if (itemId && autoplay) startingSince.set(roomId, Date.now());
  else startingSince.delete(roomId);
  if (media?.source === 'external') patientStart.add(roomId);
  else patientStart.delete(roomId);
  endWait(roomId);
  emitPlayback(roomId);
  broadcastQueue(roomId);
}

/**
 * Add items to a room's queue and tell everybody in it. Shared by the socket
 * event and the REST endpoint the YouTube userscript calls.
 */
export function queueItems(
  roomId: string,
  user: PublicUser,
  items: MediaItem[],
  opts: { atTop?: boolean; silent?: boolean } = {}
): void {
  // Asked before adding: afterwards the new item itself makes the room look busy.
  const idle = roomIsIdle(roomId);

  const created = addToQueue(roomId, user.id, items, opts.atTop ? 'next' : 'end');
  const label =
    items.length === 1 ? `${user.displayName} added "${items[0].title}"` : `${user.displayName} added ${items.length} videos`;
  broadcastQueue(roomId, opts.silent ? undefined : label);

  // Adding to a room that is not playing anything starts it straight away -
  // it used to be selected paused, which cost everyone an extra press.
  if (idle && created[0]) selectItem(roomId, created[0].id, true);
}

/**
 * Play an episode of a saved playlist, optionally from a given offset ("continue
 * where we left off" lands mid-episode). The queue is left alone.
 */
export function playEpisode(roomId: string, playlistId: string, itemId: string, position: number, autoplay = true): void {
  selectItem(roomId, itemId, autoplay, playlistId);
  if (position > 0) {
    writePlayback(roomId, { position, isPlaying: autoplay });
    emitPlayback(roomId);
  }
}

/** Played to its end: a playlist episode gets its "watched" mark. Skipping does not. */
function finishedEpisode(room: RoomRow): void {
  if (room.playlist_id && room.current_item_id) markWatched(room.playlist_id, room.current_item_id);
}

/** Rooms currently playing from `playlistId`, optionally only those on one episode. */
function roomsPlaying(playlistId: string, itemId?: string): RoomRow[] {
  return (
    itemId
      ? db.prepare('SELECT * FROM rooms WHERE playlist_id = ? AND current_item_id = ?').all(playlistId, itemId)
      : db.prepare('SELECT * FROM rooms WHERE playlist_id = ?').all(playlistId)
  ) as RoomRow[];
}

/** Every open Lists tab refetches, so an edit shows up for everyone at once. */
export function announcePlaylistChange(playlistId: string): void {
  io?.emit('playlist:changed', { playlistId });
}

/**
 * Remove an episode. A room watching exactly that one moves on to the next
 * (still playing if it was), rather than being left on a video that is gone.
 */
export function removeEpisode(playlistId: string, itemId: string, remove: () => void): void {
  const affected = roomsPlaying(playlistId, itemId).map((room) => ({
    room,
    next: nextEpisodeId(playlistId, itemId, 'off'),
  }));
  remove();
  for (const { room, next } of affected) {
    selectItem(room.id, next, next ? room.is_playing === 1 : false, next ? playlistId : null);
  }
  announcePlaylistChange(playlistId);
}

/** A playlist is being deleted: rooms playing it stop, their queue untouched. */
export function playlistDeleted(playlistId: string): void {
  for (const room of roomsPlaying(playlistId)) {
    selectItem(room.id, null, false);
    systemMessageTo(room.id, 'The playlist that was playing has been deleted');
  }
  announcePlaylistChange(playlistId);
}

/** Past the end by this much with nobody watching, the room moves on by itself. */
const OVERRUN_S = 4;

/**
 * The next video used to start only when a player reported "ended". With no
 * player able to - a tab still waiting for "Join playback", a throttled
 * background tab, a player that never fires the event - the room sat past the
 * end of its video forever. The server knows the duration, so it moves on.
 *
 * It only steps in when no viewer is following along: somebody in sync is
 * trusted to report the end themselves, which also means a stored duration
 * that is too short can never cut a video off while people watch it.
 */
function overranTheEnd(
  roomId: string,
  room: RoomRow,
  payload: { position: number; stateAt: number; rate: number }
): boolean {
  if (!room.current_item_id) return false;
  // The clock runs, but nobody has got the video open yet.
  if (isStarting(roomId)) return false;
  const item = currentMedia(room);
  if (!item?.duration || item.duration <= 0 || item.source === 'twitch_live') return false;
  const at = payload.position + ((Date.now() - payload.stateAt) / 1000) * (payload.rate || 1);
  if (at < item.duration + OVERRUN_S) return false;
  if (Date.now() - (lastAdvance.get(roomId) ?? 0) < 5000) return false;

  const following = socketsIn(roomId).some((s) => {
    const st = socketState.get(s);
    return Boolean(st && Date.now() - st.reportedAt < 6000 && Math.abs(st.reportedPosition - at) < 10);
  });
  if (following) return false;

  log.info('moved on - nobody reported the end of the video', {
    room: roomId,
    at: Math.round(at),
    duration: Math.round(item.duration),
  });
  return true;
}

function advance(roomId: string, direction: 1 | -1 = 1) {
  const room = roomById(roomId);
  if (!room) return;
  // Each list only ever steps through itself: the end of a playlist does not
  // spill into the queue, nor the other way round.
  const playlistId = room.playlist_id ?? null;
  const target = playlistId
    ? direction === 1
      ? nextEpisodeId(playlistId, room.current_item_id, room.repeat_mode)
      : prevEpisodeId(playlistId, room.current_item_id)
    : direction === 1
      ? nextItemId(roomId, room.current_item_id, room.repeat_mode)
      : prevItemId(roomId, room.current_item_id);

  if (!target) {
    writePlayback(roomId, { isPlaying: false });
    queueEnded.set(roomId, true);
    emitPlayback(roomId);
    if (playlistId) {
      // Watched to the end: next time it starts from the first episode again
      // instead of offering to "continue" the last few seconds of the finale.
      resetProgress(playlistId);
      const name = db.prepare('SELECT name FROM playlists WHERE id = ?').get(playlistId) as
        | { name: string }
        | undefined;
      systemMessageTo(roomId, `Reached the end of the playlist${name ? ` "${name.name}"` : ''}`);
    } else {
      systemMessageTo(roomId, 'Reached the end of the queue');
    }
    return;
  }
  if (target === room.current_item_id && room.repeat_mode === 'one') {
    writePlayback(roomId, { position: 0, isPlaying: true });
    lastAdvance.set(roomId, Date.now());
    emitPlayback(roomId);
    return;
  }
  selectItem(roomId, target, true, playlistId);
}

/** Pause/resume automatically while someone is still buffering. */
function reconcileBuffering(roomId: string) {
  const room = roomById(roomId);
  if (!room) return;

  const wasAutoPaused = autoPaused.get(roomId) === true;

  // The setting can be turned off mid-wait; do not strand the room paused.
  if (room.wait_for_buffer !== 1) {
    if (wasAutoPaused) resumeAfterWait(roomId);
    return;
  }

  // Somebody with the tab in the background is not watching the picture; their
  // player stalling there (browsers throttle hidden tabs) must not pause the room.
  const buffering = socketsIn(roomId).filter((s) => {
    const st = socketState.get(s);
    return Boolean(st?.buffering && !st.hidden);
  });
  const anyBuffering = buffering.length > 0;

  // Nobody has the video open yet, so there is nothing to hold - and holding it
  // would move the clock on by all the time that took. player:started looks again.
  if (patientStart.has(roomId) && isStarting(roomId)) return;

  if (anyBuffering && room.is_playing === 1) {
    writePlayback(roomId, { isPlaying: false });
    autoPaused.set(roomId, true);
    waitingSince.set(roomId, Date.now());
    emitPlayback(roomId);
    io?.to(`room:${roomId}`).emit('sync:waiting', { waiting: true });
    log.info('waiting for buffer', {
      room: roomId,
      on: buffering.map((s) => socketState.get(s)?.user.username),
      browsers: buffering.map((s) => socketState.get(s)?.browser),
      position: Math.round(room.position),
    });
    return;
  }

  if (!anyBuffering && wasAutoPaused) resumeAfterWait(roomId);
}

/**
 * Every way out of a wait has to say so. The banner is driven by sync:waiting,
 * and only resumeAfterWait used to send the all-clear - so a host pressing
 * play, pause or skipping during a wait left "Waiting for everyone" on every
 * screen while the room played on perfectly in sync.
 */
function endWait(roomId: string): void {
  const was = autoPaused.get(roomId) === true;
  autoPaused.set(roomId, false);
  waitingSince.delete(roomId);
  if (was) io?.to(`room:${roomId}`).emit('sync:waiting', { waiting: false });
}

/* ---- a video nobody has open any more ---- */

/** Why the video does not run for a viewer. The words for it are the client's (lib/viewerStatus.ts). */
const VIEWER_STATUS = new Set(['ad', 'closed', 'script', 'away', 'login', 'answer', 'click', 'refused', 'no-video', 'join', 'failed']);

function isHere(st: SocketState, room: RoomRow): boolean {
  return !st.watching || st.watching.itemId !== room.current_item_id || st.watching.here;
}

/**
 * Everybody is still in the room, but the video ran in a sync window and the
 * last one is gone. An empty room is a different matter (scheduleEmptyRoomFreeze),
 * and so is an embed that fails for everybody: the clock carries that one along.
 */
function nobodyWatching(room: RoomRow): boolean {
  const states = socketsIn(room.id).flatMap((s) => socketState.get(s) ?? []);
  if (!room.current_item_id || states.length === 0 || states.some((st) => isHere(st, room))) return false;
  return currentMedia(room)?.source === 'external' || states.some((st) => st.watching?.viaWindow);
}

/** Play was pressed with no window open: the clock waits for the first one, as for a new video. */
function waitForViewer(room: RoomRow): boolean {
  if (!nobodyWatching(room)) return false;
  startingSince.set(room.id, Date.now());
  patientStart.add(room.id);
  return true;
}

/** Where the last viewer was. Whatever the clock has counted since then nobody has seen. */
function lastSeenPosition(room: RoomRow): number {
  const now = projectedPosition(room);
  const last = socketsIn(room.id)
    .flatMap((s) => socketState.get(s) ?? [])
    .filter((st) => st.reportedAt > (lastAdvance.get(room.id) ?? 0))
    .sort((x, y) => y.reportedAt - x.reportedAt)[0];
  if (!last) return now;
  const since = ((Date.now() - last.reportedAt) / 1000) * (room.rate || 1);
  // Only if the clock has simply run on from there, not after somebody jumped.
  return Math.abs(last.reportedPosition + since - now) < 3 ? Math.min(now, last.reportedPosition) : now;
}

/** Stop the clock once nobody has the video open. */
function reconcileViewers(roomId: string): void {
  const due = (room: RoomRow | undefined): room is RoomRow =>
    Boolean(room && room.is_playing === 1 && !isStarting(roomId) && nobodyWatching(room));
  if (!due(roomById(roomId))) {
    clearTimeout(holdTimers.get(roomId));
    holdTimers.delete(roomId);
    return;
  }
  if (holdTimers.has(roomId)) return;
  const timer = setTimeout(() => {
    holdTimers.delete(roomId);
    const room = roomById(roomId);
    if (!due(room)) return;
    const position = lastSeenPosition(room);
    writePlayback(roomId, { isPlaying: false, position });
    bookmark(room, position);
    heldForViewer.add(roomId);
    endWait(roomId);
    emitPlayback(roomId);
    log.info('paused - nobody has the video open any more', { room: roomId, position: Math.round(position) });
  }, NOBODY_GRACE_MS);
  timer.unref();
  holdTimers.set(roomId, timer);
}

/** Somebody has it open again. A new window first has to load, so the clock waits for its player. */
function goOnForViewer(roomId: string, opening: boolean): void {
  if (!heldForViewer.delete(roomId)) return;
  const room = roomById(roomId);
  if (!room?.current_item_id || room.is_playing === 1) return;
  if (opening) {
    startingSince.set(roomId, Date.now());
    patientStart.add(roomId);
  }
  writePlayback(roomId, { isPlaying: true });
  emitPlayback(roomId);
  log.info('going on - somebody has the video open again', { room: roomId, position: Math.round(room.position) });
}

/** Note the exact spot, so that "continue" lands there. Queue videos have no bookmark. */
function bookmark(room: RoomRow, position: number): void {
  const item = room.playlist_id ? currentMedia(room) : null;
  if (!room.playlist_id || !item) return;
  recordProgress(room.playlist_id, { source: item.source, sourceId: item.sourceId, title: item.title }, position);
  recordEpisode(room.playlist_id, item.id, position, item.duration);
}

function resumeAfterWait(roomId: string) {
  const waited = waitingSince.get(roomId);
  autoPaused.set(roomId, false);
  waitingSince.delete(roomId);
  writePlayback(roomId, { isPlaying: true });
  emitPlayback(roomId);
  io?.to(`room:${roomId}`).emit('sync:waiting', { waiting: false });
  log.info('everyone caught up', { room: roomId, waitedMs: waited ? Date.now() - waited : 0 });
}

/**
 * Safety net for a viewer whose player never recovers - a crashed tab, a dead
 * stream, a bug in our own stall detection. Without this the room could sit
 * paused indefinitely with no way out but a manual play.
 */
function giveUpOnStuckViewers(roomId: string) {
  if (autoPaused.get(roomId) !== true) return;
  const since = waitingSince.get(roomId);
  if (!since || Date.now() - since < MAX_WAIT_MS) return;

  const stuck: string[] = [];
  let ads = 0;
  for (const s of socketsIn(roomId)) {
    const st = socketState.get(s);
    if (st?.buffering) {
      st.buffering = false;
      stuck.push(st.user.displayName);
      if (st.watching?.status === 'ad') ads += 1;
    }
  }
  if (stuck.length > 0) {
    systemMessageTo(
      roomId,
      `Carried on without ${stuck.join(', ')} - ${
        ads === stuck.length ? 'the ad there is still running' : 'still buffering'
      } after ${Math.round(MAX_WAIT_MS / 1000)}s`
    );
    log.warn('gave up on stuck viewers', { room: roomId, stuck, afterMs: Date.now() - since });
  }
  resumeAfterWait(roomId);
  emitMembers(roomId);
}

/* ------------------------------------------------------------------ */
/* Server                                                              */
/* ------------------------------------------------------------------ */

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      out[key] = part.slice(eq + 1).trim();
    }
  }
  return out;
}

export function initRealtime(httpServer: HttpServer): Server {
  io = new Server(httpServer, {
    path: '/socket.io',
    // Cloudflare tunnels handle websockets fine, but polling is a safe fallback.
    transports: ['websocket', 'polling'],
    /**
     * Switching a 4K stream can block the browser's main thread long enough to
     * miss a heartbeat, and the old 25s timeout dropped the socket for it - the
     * user saw "reconnecting" and lost the controls for ~20s. Be patient
     * instead; a genuinely dead client is still gone well inside the 45s
     * empty-room grace.
     */
    pingInterval: 20000,
    pingTimeout: 40000,
    maxHttpBufferSize: 1e6,
  });

  io.engine.on('connection_error', (err: { code: number; message: string; context?: unknown }) => {
    log.warn('socket refused', { code: err.code, message: err.message });
  });

  io.use((socket, next) => {
    const parsed = parseCookies(socket.handshake.headers.cookie);
    const user = userFromToken(parsed[SESSION_COOKIE]);
    if (!user) {
      next(new Error('unauthorised'));
      return;
    }
    socketState.set(socket, {
      user,
      roomId: null,
      buffering: false,
      reportedPosition: 0,
      reportedAt: 0,
      drift: 0,
      offSince: 0,
      shownOff: false,
      chatBucket: new Bucket(8, 5000),
      queueBucket: new Bucket(12, 10000),
      diagBucket: new Bucket(120, 60000),
      browser: describeBrowser(socket.handshake.headers['user-agent']),
      hidden: false,
      clientCommit: null,
      watching: null,
    });
    next();
  });

  io.on('connection', (socket) => {
    const state = socketState.get(socket)!;
    socket.emit('server:hello', { commit: versionInfo().commit, version: versionInfo().version });

    const ack = (cb: unknown, payload: unknown) => {
      if (typeof cb === 'function') (cb as (p: unknown) => void)(payload);
    };

    const currentRoom = () => (state.roomId ? roomById(state.roomId) : undefined);

    const guard = (need: 'control' | 'queue' | 'manage'): boolean => {
      const room = currentRoom();
      if (!room) return false;
      const role: RoomRole | null = memberRole(room.id, state.user.id);
      const ok =
        need === 'control'
          ? canControl(room, state.user, role)
          : need === 'queue'
            ? canQueue(room, state.user, role)
            : canManageRoom(room, state.user, role);
      if (!ok) socket.emit('toast', { type: 'error', message: 'Only hosts can do that in this room' });
      return ok;
    };

    socket.on('time:sync', (clientSent: number, cb: unknown) => {
      ack(cb, { clientSent, serverNow: Date.now() });
    });

    socket.on('room:join', (payload: { roomId?: string; client?: { commit?: string; hidden?: boolean } }, cb: unknown) => {
      const roomId = String(payload?.roomId || '');
      if (typeof payload?.client?.commit === 'string') state.clientCommit = payload.client.commit.slice(0, 40);
      if (typeof payload?.client?.hidden === 'boolean') state.hidden = payload.client.hidden;
      const room = roomById(roomId);
      if (!room) {
        ack(cb, { error: 'Room not found' });
        return;
      }
      let role = memberRole(roomId, state.user.id);
      if (!role) {
        if (room.is_public !== 1 && !state.user.isAdmin) {
          ack(cb, { error: 'This room is invite-only' });
          return;
        }
        db.prepare(
          `INSERT INTO room_members (room_id, user_id, role, joined_at, last_seen_at) VALUES (?, ?, 'member', ?, ?)
           ON CONFLICT(room_id, user_id) DO UPDATE SET last_seen_at = excluded.last_seen_at`
        ).run(roomId, state.user.id, Date.now(), Date.now());
        role = 'member';
      }

      if (state.roomId && state.roomId !== roomId) {
        socket.leave(`room:${state.roomId}`);
        emitMembers(state.roomId);
      }
      const wasOnlineElsewhere = onlineUserIds(roomId).has(state.user.id);
      state.roomId = roomId;
      state.buffering = false;
      state.watching = null;
      socket.join(`room:${roomId}`);
      // Somebody is watching again, so the room is not abandoned after all.
      cancelEmptyRoomFreeze(roomId);
      db.prepare('UPDATE room_members SET last_seen_at = ? WHERE room_id = ? AND user_id = ?').run(
        Date.now(),
        roomId,
        state.user.id
      );

      ack(cb, {
        room: roomSnapshot(roomId, state.user),
        queue: queueDTO(roomId),
        messages: recentMessages(roomId),
        members: membersPayload(roomId),
      });
      emitMembers(roomId);
      const reconnect = cancelPendingLeave(roomId, state.user.id);
      if (!wasOnlineElsewhere && !reconnect) systemMessageTo(roomId, `${state.user.displayName} joined`);
      log.info(reconnect ? 'rejoined room' : 'joined room', {
        room: roomId,
        user: state.user.username,
        role,
        online: onlineUserIds(roomId).size,
        browser: state.browser,
        hidden: state.hidden,
        // A browser still running an older page than the server is a classic
        // source of "it does something weird for me only".
        page: state.clientCommit ? state.clientCommit.slice(0, 7) : 'unknown',
        ...(state.clientCommit && state.clientCommit !== versionInfo().commit ? { stalePage: true } : {}),
      });
    });

    socket.on('room:leave', () => {
      if (!state.roomId) return;
      const roomId = state.roomId;
      socket.leave(`room:${roomId}`);
      state.roomId = null;
      emitMembers(roomId);
      reconcileBuffering(roomId);
      reconcileViewers(roomId);
      if (!onlineUserIds(roomId).has(state.user.id)) systemMessageTo(roomId, `${state.user.displayName} left`);
      if (onlineUserIds(roomId).size === 0) scheduleEmptyRoomFreeze(roomId);
    });

    /* ---------------- playback ---------------- */

    socket.on('player:play', (payload: { position?: number }) => {
      if (!guard('control')) return;
      const room = currentRoom()!;
      if (!room.current_item_id) {
        const first = queueRows(room.id)[0];
        if (!first) return;
        selectItem(room.id, first.id, true);
        return;
      }
      const pos = typeof payload?.position === 'number' ? payload.position : whereItStands(room.id).position ?? projectedPosition(room);
      heldForViewer.delete(room.id);
      waitForViewer(room);
      writePlayback(room.id, { isPlaying: true, position: pos });
      endWait(room.id);
      emitPlayback(room.id);
    });

    socket.on('player:pause', (payload: { position?: number }) => {
      if (!guard('control')) return;
      const room = currentRoom()!;
      const pos = typeof payload?.position === 'number' ? payload.position : whereItStands(room.id).position ?? projectedPosition(room);
      heldForViewer.delete(room.id);
      writePlayback(room.id, { isPlaying: false, position: pos });
      // The heartbeat only records while playing, and only every 5s.
      bookmark(room, pos);
      endWait(room.id);
      emitPlayback(room.id);
    });

    socket.on('player:seek', (payload: { position?: number; play?: boolean }) => {
      if (!guard('control')) return;
      const room = currentRoom()!;
      const pos = Math.max(0, Number(payload?.position) || 0);
      const playing = payload?.play ?? room.is_playing === 1;
      // Somebody chose this spot; a player starting up must not move it.
      if (!playing || !waitForViewer(room)) startingSince.delete(room.id);
      if (playing) heldForViewer.delete(room.id);
      writePlayback(room.id, { position: pos, isPlaying: playing });
      // Seeking into playback overrides a wait exactly like pressing play. A
      // seek that leaves the room paused lets the wait carry on.
      if (playing) endWait(room.id);
      emitPlayback(room.id);
    });

    socket.on('player:rate', (payload: { rate?: number }) => {
      if (!guard('control')) return;
      const room = currentRoom()!;
      const rate = Math.min(3, Math.max(0.25, Number(payload?.rate) || 1));
      writePlayback(room.id, { rate, ...whereItStands(room.id) });
      emitPlayback(room.id);
    });

    socket.on('player:select', (payload: { itemId?: string; autoplay?: boolean }) => {
      if (!guard('control')) return;
      const room = currentRoom()!;
      const itemId = String(payload?.itemId || '');
      const exists = db.prepare('SELECT id FROM queue_items WHERE id = ? AND room_id = ?').get(itemId, room.id);
      if (!exists) return;
      selectItem(room.id, itemId, payload?.autoplay !== false);
    });

    socket.on('player:next', () => {
      if (!guard('control')) return;
      advance(currentRoom()!.id, 1);
    });

    socket.on('player:prev', () => {
      if (!guard('control')) return;
      advance(currentRoom()!.id, -1);
    });

    socket.on('player:repeat', (payload: { mode?: string }) => {
      if (!guard('control')) return;
      const room = currentRoom()!;
      const mode = ['off', 'one', 'all'].includes(String(payload?.mode)) ? String(payload!.mode) : 'off';
      writePlayback(room.id, { repeatMode: mode, ...whereItStands(room.id) });
      emitPlayback(room.id);
    });

    /** A player got going on a freshly selected video: the first one sets the clock. */
    socket.on('player:started', (payload: { itemId?: string; position?: number }) => {
      const room = currentRoom();
      const position = Number(payload?.position);
      if (!room || !isStarting(room.id) || payload?.itemId !== room.current_item_id) return;
      startingSince.delete(room.id);
      const late = projectedPosition(room) - position;
      // Only ever back by the time it took to load, never to some other place.
      const tooFar = !patientStart.has(room.id) && late > START_WINDOW_MS / 1000;
      if (!Number.isFinite(late) || late <= 0.3 || tooFar) {
        // The clock stands as it is, but it counts from now on - say so.
        emitPlayback(room.id);
        return;
      }
      writePlayback(room.id, { position });
      emitPlayback(room.id);
      log.info('clock set to the first player', { room: room.id, loadedInMs: Math.round(late * 1000) });
      // Others may have said they are still loading before there was a clock to stop.
      if (patientStart.has(room.id)) {
        state.buffering = false;
        reconcileBuffering(room.id);
      }
    });

    /** Whether this viewer has the video open - in the room, or in their sync window. */
    socket.on('player:watching', (payload: { itemId?: string; here?: boolean; viaWindow?: boolean; opening?: boolean; status?: string | null }) => {
      const room = currentRoom();
      if (!room || !payload?.itemId || payload.itemId !== room.current_item_id) return;
      const before = state.watching;
      const status = VIEWER_STATUS.has(String(payload.status)) ? String(payload.status) : null;
      state.watching = { itemId: payload.itemId, here: payload.here !== false, viaWindow: Boolean(payload.viaWindow), status };
      if (before?.itemId !== payload.itemId || before.status !== status) emitMembers(room.id);
      const back = state.watching.here && before?.itemId === payload.itemId && !before.here;
      if (back) goOnForViewer(room.id, Boolean(payload.opening));
      reconcileViewers(room.id);
    });

    /** Somebody watches this one in the sync window, or needs it because embed and restream failed. */
    socket.on('player:elsewhere', (payload: { itemId?: string }) => {
      const room = currentRoom();
      if (!room || payload?.itemId !== room.current_item_id) return;
      // Only while nobody's player has started it - otherwise the clock is right.
      if (!startingSince.has(room.id) || patientStart.has(room.id)) return;
      patientStart.add(room.id);
      emitPlayback(room.id);
      log.info('clock waits for the first sync window', { room: room.id, user: state.user.username });
    });

    /**
     * Somebody with control moved on to another video inside their sync window -
     * the site's own "next episode" button, usually. Take the room along.
     */
    socket.on('player:follow', async (payload: { itemId?: string; url?: string; title?: string }) => {
      const before = currentRoom();
      const url = pageUrl(String(payload?.url ?? ''));
      // Two viewers whose sites both autoplay the next episode report it twice.
      if (!before || !url || payload?.itemId !== before.current_item_id) return;
      if (!guard('control') || !guard('queue') || !state.queueBucket.allow()) return;

      const parsed = parseMediaUrl(url);
      const item: MediaItem =
        parsed.kind === 'youtube_video' && parsed.id
          ? await resolveYoutubeVideo(parsed.id)
          : {
              source: 'external',
              sourceId: url,
              url,
              title: String(payload?.title || '').trim().slice(0, 300) || fallbackTitle(url),
              author: new URL(url).hostname.replace(/^www\./, ''),
            };

      const room = currentRoom();
      if (!room || room.id !== before.id || room.current_item_id !== before.current_item_id) return;
      const now = currentMedia(room);
      if (now?.source === item.source && now.sourceId === item.sourceId) return;

      // Already next in line? Then this is simply "next", bookmark and all.
      const playlistId = room.playlist_id ?? null;
      const nextId = playlistId
        ? nextEpisodeId(playlistId, room.current_item_id, 'off')
        : nextItemId(room.id, room.current_item_id, 'off');
      const next = nextId
        ? (db
            .prepare(`SELECT source, source_id FROM ${playlistId ? 'playlist_items' : 'queue_items'} WHERE id = ?`)
            .get(nextId) as { source: string; source_id: string } | undefined)
        : undefined;
      if (nextId && next?.source === item.source && next.source_id === item.sourceId) {
        selectItem(room.id, nextId, true, playlistId);
        return;
      }

      const created = addToQueue(room.id, state.user.id, [item], 'next');
      if (!created[0]) return;
      systemMessageTo(room.id, `${state.user.displayName} moved on to "${item.title}"`);
      selectItem(room.id, created[0].id, true);
    });

    /** A page this server could not read has a proper name once somebody opened it. */
    socket.on('media:title', (payload: { itemId?: string; title?: string }) => {
      const room = currentRoom();
      const title = String(payload?.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
      if (!room || !title || payload?.itemId !== room.current_item_id) return;
      const item = currentMedia(room);
      if (item?.source !== 'external' || item.title !== fallbackTitle(item.sourceId) || item.title === title) return;
      if (room.playlist_id) {
        db.prepare('UPDATE playlist_items SET title = ? WHERE id = ? AND playlist_id = ?').run(title, item.id, room.playlist_id);
        announcePlaylistChange(room.playlist_id);
      } else {
        db.prepare('UPDATE queue_items SET title = ? WHERE id = ? AND room_id = ?').run(title, item.id, room.id);
        broadcastQueue(room.id);
      }
      emitPlayback(room.id);
    });

    /**
     * Any viewer may report the end of a track; duplicates are ignored. From
     * somebody without control whose browser skipped the credits it counts
     * once the room has got there too - they will not say it a second time.
     */
    socket.on('player:ended', (payload: { itemId?: string }) => {
      const room = currentRoom();
      if (!room || !room.current_item_id) return;
      if (payload?.itemId && payload.itemId !== room.current_item_id) return;
      const since = Date.now() - (lastAdvance.get(room.id) ?? 0);
      if (since < 2000) return;
      const duration = currentMedia(room)?.duration ?? 0;
      const early = room.is_playing === 1 && duration > 0 && projectedPosition(room) < duration - 5;
      if (early && !canControl(room, state.user, memberRole(room.id, state.user.id))) {
        const left = (duration - projectedPosition(room)) / (room.rate || 1);
        setTimeout(() => {
          const now = roomById(room.id);
          if (!now || now.current_item_id !== room.current_item_id || now.is_playing !== 1) return;
          if (projectedPosition(now) < duration - 1) return;
          finishedEpisode(now);
          advance(now.id, 1);
        }, left * 1000 + 1500).unref();
        return;
      }
      finishedEpisode(room);
      advance(room.id, 1);
    });

    /** Fill in durations the server could not learn up front (uploads, direct URLs). */
    socket.on('media:duration', (payload: { itemId?: string; duration?: number }) => {
      const room = currentRoom();
      const duration = Number(payload?.duration);
      if (!room || !payload?.itemId || !Number.isFinite(duration) || duration <= 0) return;
      if (room.playlist_id) {
        const changed = db
          .prepare(
            'UPDATE playlist_items SET duration = ? WHERE id = ? AND playlist_id = ? AND (duration IS NULL OR duration = 0)'
          )
          .run(Math.round(duration), payload.itemId, room.playlist_id);
        if (changed.changes > 0) emitPlayback(room.id);
        return;
      }
      const changed = db
        .prepare('UPDATE queue_items SET duration = ? WHERE id = ? AND room_id = ? AND (duration IS NULL OR duration = 0)')
        .run(Math.round(duration), payload.itemId, room.id);
      if (changed.changes > 0) broadcastQueue(room.id);
    });

    /* ---------------- queue ---------------- */

    socket.on('queue:add', (payload: unknown) => {
      if (!guard('queue')) return;
      if (!state.queueBucket.allow()) {
        socket.emit('toast', { type: 'error', message: 'Slow down a moment - too many queue changes' });
        return;
      }
      const parsed = queueAddSchema.safeParse(payload);
      if (!parsed.success) {
        socket.emit('toast', {
          type: 'error',
          message: parsed.error.issues[0]?.message || 'That item could not be added',
        });
        return;
      }
      queueItems(currentRoom()!.id, state.user, parsed.data.items as MediaItem[], {
        atTop: parsed.data.atTop,
        silent: parsed.data.silent,
      });
    });

    socket.on('queue:remove', (payload: { itemId?: string }) => {
      if (!guard('queue')) return;
      const room = currentRoom()!;
      const itemId = String(payload?.itemId || '');
      const row = db.prepare('SELECT * FROM queue_items WHERE id = ? AND room_id = ?').get(itemId, room.id) as
        | { id: string; added_by: string | null }
        | undefined;
      if (!row) return;

      const isCurrent = room.current_item_id === itemId;
      const upNext = isCurrent ? nextItemId(room.id, itemId, 'off') : null;
      removeQueueItem(room.id, itemId);

      if (isCurrent) {
        selectItem(room.id, upNext, upNext ? room.is_playing === 1 : false);
      } else {
        broadcastQueue(room.id);
      }
    });

    socket.on('queue:move', (payload: { itemId?: string; toIndex?: number }) => {
      if (!guard('queue')) return;
      const room = currentRoom()!;
      moveQueueItem(room.id, String(payload?.itemId || ''), Number(payload?.toIndex) || 0);
      broadcastQueue(room.id);
    });

    socket.on('queue:clear', (payload: { keepCurrent?: boolean }) => {
      if (!guard('queue')) return;
      const room = currentRoom()!;
      // A playlist episode is not in the queue: clearing the queue leaves it playing.
      if (room.playlist_id) {
        clearQueue(room.id, null);
      } else {
        const keep = payload?.keepCurrent === false ? null : room.current_item_id;
        clearQueue(room.id, keep);
        if (!keep) writePlayback(room.id, { currentItemId: null, isPlaying: false, position: 0 });
        emitPlayback(room.id);
      }
      broadcastQueue(room.id, `${state.user.displayName} cleared the queue`);
    });

    socket.on('queue:shuffle', () => {
      if (!guard('queue')) return;
      const room = currentRoom()!;
      shuffleQueue(room.id, room.playlist_id ? null : room.current_item_id);
      broadcastQueue(room.id, `${state.user.displayName} shuffled the queue`);
    });

    /* ---------------- chat + presence ---------------- */

    socket.on('chat:send', (payload: { body?: string }) => {
      const room = currentRoom();
      if (!room) return;
      const body = String(payload?.body || '').trim().slice(0, 2000);
      if (!body) return;
      if (!state.chatBucket.allow()) {
        socket.emit('toast', { type: 'error', message: 'You are sending messages too quickly' });
        return;
      }

      const id = newId();
      const now = Date.now();
      db.prepare('INSERT INTO messages (id, room_id, user_id, kind, body, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
        id,
        room.id,
        state.user.id,
        'chat',
        body,
        now
      );
      trimHistory(room.id);
      io?.to(`room:${room.id}`).emit('chat:message', {
        message: {
          id,
          userId: state.user.id,
          kind: 'chat',
          body,
          createdAt: now,
          displayName: state.user.displayName,
          avatarColor: state.user.avatarColor,
          avatarUrl: state.user.avatarUrl,
        },
      });
    });

    socket.on('chat:typing', (payload: { typing?: boolean }) => {
      const room = currentRoom();
      if (!room) return;
      socket.to(`room:${room.id}`).emit('chat:typing', {
        userId: state.user.id,
        displayName: state.user.displayName,
        typing: Boolean(payload?.typing),
      });
    });

    socket.on('player:buffering', (payload: { buffering?: boolean }) => {
      const room = currentRoom();
      if (!room) return;
      const next = Boolean(payload?.buffering);
      if (next === state.buffering) return;
      state.buffering = next;
      log.debug('buffering changed', { room: room.id, user: state.user.username, buffering: next });
      emitMembers(room.id);
      reconcileBuffering(room.id);
    });

    /** The tab went to the background or came back. */
    socket.on('player:visibility', (payload: { hidden?: boolean }) => {
      const hidden = Boolean(payload?.hidden);
      if (hidden === state.hidden) return;
      state.hidden = hidden;
      if (state.roomId) reconcileBuffering(state.roomId);
    });

    /**
     * Diagnostics from the browser: page visibility and freezing, the player
     * refusing sound, stalls, black pictures, errors, connection drops. They go
     * into the same log as everything else (scope "client"), so a complaint
     * like "black picture, only subtitles" can be lined up with what the
     * server saw at the same moment.
     */
    socket.on('diag:events', (payload: { events?: unknown }) => {
      const events = Array.isArray(payload?.events) ? payload.events.slice(0, 30) : [];
      for (const raw of events) {
        if (!state.diagBucket.allow()) return;
        const e = raw as { kind?: unknown; level?: unknown; detail?: unknown; hidden?: unknown; at?: unknown };
        const kind = typeof e.kind === 'string' && /^[a-z0-9-]{1,40}$/.test(e.kind) ? e.kind : null;
        if (!kind) continue;
        const level = e.level === 'warn' || e.level === 'error' ? e.level : 'info';
        let detail: Record<string, unknown> = {};
        if (e.detail && typeof e.detail === 'object' && !Array.isArray(e.detail)) {
          const json = JSON.stringify(e.detail);
          detail = json.length <= 800 ? (e.detail as Record<string, unknown>) : { truncated: json.slice(0, 800) };
        }
        const ago = typeof e.at === 'number' ? Math.round((Date.now() - e.at) / 1000) : 0;
        clientLog[level](kind, {
          user: state.user.username,
          room: state.roomId,
          browser: state.browser,
          hidden: e.hidden === true,
          // Events queued while offline arrive late; say how late.
          ...(ago > 5 ? { secondsAgo: ago } : {}),
          ...detail,
        });
      }
    });

    socket.on('sync:report', (payload: { position?: number }) => {
      const room = currentRoom();
      if (!room) return;
      state.reportedPosition = Number(payload?.position) || 0;
      state.reportedAt = Date.now();

      const live = currentMedia(room)?.source === 'twitch_live';
      state.drift = live ? 0 : state.reportedPosition - projectedPosition(room);
      if (Math.abs(state.drift) <= OFF_BY_S) state.offSince = 0;
      else if (state.offSince === 0) state.offSince = Date.now();
      const off = isOff(state);
      if (off !== state.shownOff) {
        state.shownOff = off;
        emitMembers(room.id);
      }
    });

    socket.on('disconnect', (reason: string) => {
      const roomId = state.roomId;
      state.roomId = null;
      if (!roomId) return;
      // The reason is what tells "closed the tab" apart from "the tunnel timed
      // out mid-stream", which is the interesting case for sync complaints.
      log.info('disconnected', {
        room: roomId,
        user: state.user.username,
        reason,
        browser: state.browser,
        // "ping timeout" from a hidden tab is the browser freezing it, not the network.
        hidden: state.hidden,
      });
      emitMembers(roomId);
      reconcileBuffering(roomId);
      reconcileViewers(roomId);
      if (!onlineUserIds(roomId).has(state.user.id)) announceLeaveLater(roomId, state.user);
      // Freeze an abandoned room, but only if it stays abandoned.
      if (onlineUserIds(roomId).size === 0) scheduleEmptyRoomFreeze(roomId);
    });
  });

  // Periodic resync: cheap, and it repairs drift caused by tab throttling.
  // The same tick credits watch time, so only genuinely playing, non-buffering
  // viewers accrue - and a client cannot inflate its own numbers.
  setInterval(() => {
    if (!io) return;
    for (const [key] of io.sockets.adapter.rooms) {
      if (!key.startsWith('room:')) continue;
      const roomId = key.slice(5);
      const payload = playbackPayload(roomId);
      if (payload) io.to(key).emit('player:tick', payload);

      giveUpOnStuckViewers(roomId);
      reconcileViewers(roomId);

      const room = roomById(roomId);
      if (!room || room.is_playing !== 1) continue;

      if (payload && overranTheEnd(roomId, room, payload)) {
        finishedEpisode(room);
        advance(roomId, 1);
        continue;
      }

      // Keep the playlist's bookmark current, so leaving mid-episode and coming
      // back tomorrow lands in the right place. Queue videos have no bookmark.
      if (payload && room.playlist_id && payload.item && !isStarting(roomId)) {
        const at = payload.position + (Date.now() - payload.stateAt) / 1000;
        recordProgress(
          room.playlist_id,
          { source: payload.item.source, sourceId: payload.item.sourceId, title: payload.item.title },
          at
        );
        recordEpisode(room.playlist_id, payload.item.id, at, payload.item.duration);
      }

      const watching = new Set<string>();
      for (const s of socketsIn(roomId)) {
        const st = socketState.get(s);
        // One person with two tabs open is still one person watching.
        if (st && !st.buffering && isHere(st, room)) watching.add(st.user.id);
      }
      // Nobody has the video open yet, so nobody has watched anything either.
      if (patientStart.has(roomId) && isStarting(roomId)) continue;
      if (watching.size > 0) creditWatchTime(roomId, watching, TICK_SECONDS);
    }
  }, TICK_SECONDS * 1000);

  // Members payload carries live sync positions; refresh it at a slower rate.
  setInterval(() => {
    if (!io) return;
    for (const [key] of io.sockets.adapter.rooms) {
      if (key.startsWith('room:')) emitMembers(key.slice(5));
    }
  }, 10000);

  return io;
}

export function getIo(): Server | null {
  return io;
}
