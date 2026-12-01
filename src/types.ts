import type { Room } from './room';

export interface Env {
  ROOM: DurableObjectNamespace<Room>;
  ASSETS: Fetcher;
  SPOTIFY_CLIENT_ID: string;
  SPOTIFY_CLIENT_SECRET: string;
  ROOM_PASSCODE: string;
}

/** A Spotify track, trimmed to what the app needs. */
export interface TrackInfo {
  uri: string; // spotify:track:...
  id: string;
  title: string;
  artist: string; // all artists, comma-separated
  artists: string[];
  album: string;
  durationMs: number;
  imageUrl: string | null;
  isrc?: string | null;
}

/**
 * Lifecycle of a song in our queue:
 *   queued  -> waiting in our own queue (reorderable / removable)
 *   sent    -> handed to Spotify's queue ("Add to queue"); can no longer be removed
 *   playing -> Spotify reports it as the current track
 *   played  -> finished (kept briefly as history)
 */
export type ItemStatus = 'queued' | 'sent' | 'playing' | 'played';

export type ItemSource = 'spotify' | 'apple' | 'playlist' | 'link';

export interface QueueItem {
  itemId: string;
  status: ItemStatus;
  uri: string;
  trackId: string;
  title: string;
  artist: string;
  album: string;
  durationMs: number;
  imageUrl: string | null;
  addedBy: string;
  addedAt: number;
  source: ItemSource;
}

export interface Playback {
  active: boolean; // false = no active Spotify device / nothing loaded
  isPlaying: boolean;
  progressMs: number;
  fetchedAt: number; // server time when progressMs was observed
  track: TrackInfo | null; // null if nothing, or a podcast/ad is playing
  otherItem: string | null; // e.g. "Podcast episode" / "Ad"
  device: { id: string | null; name: string; type: string; volume: number | null } | null;
}

/** A song from an Apple Music source (iTunes API or the Shortcut import). */
export interface AppleSong {
  title: string;
  artist: string;
  album: string;
  durationMs: number; // 0 = unknown
}
