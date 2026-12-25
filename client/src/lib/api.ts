import type { ViewerStatus } from './viewerStatus';

export class ApiError extends Error {
  status: number;
  /** Seconds to wait before retrying, sent with 429 responses. */
  retryAfter?: number;
  constructor(message: string, status: number, retryAfter?: number) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    credentials: 'same-origin',
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    throw new ApiError(
      data?.error || `Request failed (${res.status})`,
      res.status,
      typeof data?.retryAfter === 'number' ? data.retryAfter : undefined
    );
  }
  return data as T;
}

export const api = {
  get: <T>(path: string) => request<T>('GET', path),
  post: <T>(path: string, body?: unknown) => request<T>('POST', path, body ?? {}),
  patch: <T>(path: string, body?: unknown) => request<T>('PATCH', path, body ?? {}),
  del: <T>(path: string, body?: unknown) => request<T>('DELETE', path, body),

  async upload<T>(path: string, file: File, onProgress?: (pct: number) => void): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const form = new FormData();
      form.append('file', file);
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `/api${path}`);
      xhr.withCredentials = true;
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable && onProgress) onProgress(Math.round((e.loaded / e.total) * 100));
      };
      xhr.onload = () => {
        let data: any = null;
        try {
          data = xhr.responseText ? JSON.parse(xhr.responseText) : null;
        } catch {
          data = null;
        }
        if (xhr.status >= 200 && xhr.status < 300) resolve(data as T);
        else reject(new ApiError(data?.error || `Upload failed (${xhr.status})`, xhr.status));
      };
      xhr.onerror = () => reject(new ApiError('Upload failed - connection lost', 0));
      xhr.send(form);
    });
  },
};

/* ---------------------------------------------------------------- */
/* Shared types                                                      */
/* ---------------------------------------------------------------- */

export type MediaSourceKind =
  | 'youtube'
  | 'vimeo'
  | 'twitch'
  | 'twitch_live'
  | 'ard'
  | 'zdf'
  | 'arte'
  | 'srg'
  | 'dailymotion'
  | 'peertube'
  | 'archive'
  | 'mediathek'
  | 'direct'
  /** A web page everybody opens in their own sync window. */
  | 'external'
  | 'upload';

export interface MediaItem {
  source: MediaSourceKind;
  sourceId: string;
  url?: string | null;
  title: string;
  author?: string | null;
  duration?: number | null;
  thumbnail?: string | null;
}

/** What POST /media/resolve makes of a link. */
export interface ResolvedLink {
  items: MediaItem[];
  playlistTitle?: string;
  suggestedPlaylistId?: string;
  /** Set when nothing but the sync window can play it, with the reason why. */
  syncWindow?: { reason: string };
}

export interface QueueItem extends MediaItem {
  id: string;
  addedBy: string | null;
  addedByName: string | null;
  addedAt: number;
  playedAt: number | null;
  /** Set when this is an episode of a saved playlist rather than a queue item. */
  playlistId: string | null;
}

export interface User {
  id: string;
  username: string;
  displayName: string;
  isAdmin: boolean;
  avatarColor: string;
  avatarUrl: string | null;
  prefs: Record<string, unknown>;
  createdAt: number;
}

export interface PlaybackState {
  currentItemId: string | null;
  /** The selected video itself - a playlist episode is not in the queue. */
  item?: QueueItem | null;
  /** What follows by itself once this one is over. */
  next?: Pick<QueueItem, 'source' | 'sourceId'> | null;
  /** Saved playlist the room plays from; null means the queue. */
  playlistId?: string | null;
  playlistName?: string | null;
  /** Just selected; the first player that runs will set the clock. */
  starting?: boolean;
  /** Paused only because the room is waiting for somebody to load. */
  waiting?: boolean;
  isPlaying: boolean;
  position: number;
  rate: number;
  stateAt: number;
  repeatMode: 'off' | 'one' | 'all';
  shuffle: boolean;
  serverNow?: number;
}

export interface RoomSnapshot {
  id: string;
  name: string;
  topic: string | null;
  ownerId: string | null;
  ownerName: string | null;
  inviteToken: string;
  isPublic: boolean;
  controlMode: 'everyone' | 'hosts';
  queueMode: 'everyone' | 'hosts';
  waitForBuffer: boolean;
  /** Playlist this room's queue came from, if any. */
  playlistId: string | null;
  /** True while the room is holding for somebody who is still buffering. */
  waiting: boolean;
  createdAt: number;
  myRole: 'owner' | 'host' | 'member' | null;
  permissions: { canControl: boolean; canQueue: boolean; canManage: boolean };
  playback: PlaybackState;
}

export interface RoomSummary {
  id: string;
  name: string;
  topic: string | null;
  ownerId: string | null;
  ownerName: string | null;
  isPublic: boolean;
  createdAt: number;
  updatedAt: number;
  memberCount: number;
  onlineCount: number;
  queueCount: number;
  nowPlaying: string | null;
  thumbnail: string | null;
  myRole: 'owner' | 'host' | 'member' | null;
}

export interface Member {
  userId: string;
  username: string;
  displayName: string;
  avatarColor: string;
  avatarUrl: string | null;
  role: 'owner' | 'host' | 'member';
  banned: boolean;
  online: boolean;
  buffering: boolean;
  /** Seconds away from the room clock; null while in line (or unknown). */
  drift: number | null;
  /** What keeps them from watching along, if anything. */
  status: ViewerStatus | null;
}

export interface ChatMessage {
  id: string;
  userId: string | null;
  kind: string;
  body: string;
  createdAt: number;
  displayName: string | null;
  avatarColor: string | null;
  avatarUrl: string | null;
}

/** Where the group got to in a playlist. Shared, not per person. */
export interface PlaylistProgress {
  playlistId: string;
  source: string;
  sourceId: string;
  title: string;
  position: number;
  /** 1-based position in the playlist; 0 when the item is no longer in it. */
  itemIndex: number;
  itemCount: number;
  updatedAt: number;
  updatedBy: string | null;
}

export interface PlaylistSummary {
  id: string;
  name: string;
  progress: PlaylistProgress | null;
  /** Episodes the group has seen to the end. */
  watchedCount: number;
  description: string | null;
  isShared: boolean;
  ownerId: string | null;
  ownerName: string | null;
  itemCount: number;
  cover: string | null;
  createdAt: number;
  updatedAt: number;
  mine: boolean;
}

export interface UpdateStatus {
  enabled: boolean;
  checkedAt: number | null;
  available: boolean;
  latest: { commit: string; short: string; at: string; title: string } | null;
  behind: number | null;
  changes: Array<{ short: string; title: string; at: string }>;
  error: string | null;
  repo: string;
}

export interface VersionInfo {
  version: string;
  commit: string;
  short: string;
  builtAt: string | null;
  /** Admins only. */
  update?: UpdateStatus;
}

export interface StorageStats {
  globalUsed: number;
  globalLimit: number;
  userUsed: number;
  userLimit: number;
  maxFileSize: number;
  enabled: boolean;
}
