// Spotify Web API client: OAuth (Authorization Code flow), token refresh,
// and helpers. Only the host's token is ever used.

import type { Env, Playback, TrackInfo } from './types';

const ACCOUNTS = 'https://accounts.spotify.com';
const API = 'https://api.spotify.com/v1';

export const SCOPES = [
  'user-read-playback-state',
  'user-modify-playback-state',
  'user-read-currently-playing',
];

export interface Tokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number; // epoch ms
}

export class SpotifyError extends Error {
  constructor(
    public status: number,
    message: string,
    public retryAfterSec?: number,
  ) {
    super(message);
  }
}

export function authorizeUrl(env: Env, redirectUri: string, state: string): string {
  const p = new URLSearchParams({
    response_type: 'code',
    client_id: env.SPOTIFY_CLIENT_ID,
    scope: SCOPES.join(' '),
    redirect_uri: redirectUri,
    state,
    show_dialog: 'true',
  });
  return `${ACCOUNTS}/authorize?${p}`;
}

async function tokenRequest(env: Env, form: Record<string, string>): Promise<Record<string, any>> {
  const res = await fetch(`${ACCOUNTS}/api/token`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      authorization: 'Basic ' + btoa(`${env.SPOTIFY_CLIENT_ID}:${env.SPOTIFY_CLIENT_SECRET}`),
    },
    body: new URLSearchParams(form),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok) {
    throw new SpotifyError(res.status, `Spotify token error: ${data.error_description ?? data.error ?? res.status}`);
  }
  return data;
}

export async function exchangeCode(env: Env, code: string, redirectUri: string): Promise<Tokens> {
  const d = await tokenRequest(env, { grant_type: 'authorization_code', code, redirect_uri: redirectUri });
  return { accessToken: d.access_token, refreshToken: d.refresh_token, expiresAt: Date.now() + d.expires_in * 1000 };
}

export interface RawResponse<T = any> {
  status: number;
  data: T | null;
  error: string | null;
}

export class SpotifyClient {
  private refreshing: Promise<string> | null = null;

  constructor(
    private env: Env,
    private load: () => Tokens | null,
    private save: (t: Tokens | null) => void,
  ) {}

  get connected(): boolean {
    return !!this.load();
  }

  private async accessToken(force = false): Promise<string> {
    const t = this.load();
    if (!t) throw new SpotifyError(401, 'Spotify is not connected. The host needs to tap "Connect Spotify".');
    if (!force && t.expiresAt - Date.now() > 60_000) return t.accessToken;
    // Refresh (deduplicated so parallel calls share one refresh).
    this.refreshing ??= (async () => {
      try {
        const d = await tokenRequest(this.env, { grant_type: 'refresh_token', refresh_token: t.refreshToken });
        const next: Tokens = {
          accessToken: d.access_token,
          refreshToken: d.refresh_token ?? t.refreshToken, // Spotify may rotate it
          expiresAt: Date.now() + d.expires_in * 1000,
        };
        this.save(next);
        return next.accessToken;
      } catch (e) {
        if (e instanceof SpotifyError && e.status === 400) {
          this.save(null); // refresh token revoked/expired -> host must reconnect
          throw new SpotifyError(401, 'Spotify login expired. The host needs to tap "Connect Spotify" again.');
        }
        throw e;
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  /** Call the API and return status + body without throwing on HTTP errors. */
  async raw<T = any>(
    method: string,
    path: string,
    opts: { query?: Record<string, string | number | undefined>; body?: unknown } = {},
  ): Promise<RawResponse<T>> {
    const url = new URL(API + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
    const send = async (token: string) =>
      fetch(url, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : method === 'GET' ? undefined : '',
      });

    let res = await send(await this.accessToken());
    if (res.status === 401) res = await send(await this.accessToken(true));

    const text = await res.text();
    let data: any = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null; // some player endpoints return a bare id string
      }
    }
    if (res.status === 429) {
      const ra = Number(res.headers.get('retry-after') ?? '5');
      throw new SpotifyError(429, `Spotify rate limit hit, retrying in ${ra}s.`, ra);
    }
    const error = res.ok ? null : (data?.error?.message ?? data?.error ?? `HTTP ${res.status}`);
    return { status: res.status, data, error: error == null ? null : String(error) };
  }

  /** Like raw(), but throws a friendly SpotifyError on HTTP errors. */
  async call<T = any>(
    method: string,
    path: string,
    opts: { query?: Record<string, string | number | undefined>; body?: unknown } = {},
  ): Promise<T | null> {
    const r = await this.raw<T>(method, path, opts);
    if (r.status >= 400) throw new SpotifyError(r.status, friendlyError(r.status, r.error ?? '', path));
    return r.data;
  }

  // ---- convenience wrappers -------------------------------------------------

  async playback(): Promise<Playback> {
    const r = await this.raw('GET', '/me/player', { query: { additional_types: 'track,episode' } });
    const now = Date.now();
    if (r.status === 204 || !r.data) {
      return { active: false, isPlaying: false, progressMs: 0, fetchedAt: now, track: null, otherItem: null, device: null };
    }
    if (r.status >= 400) throw new SpotifyError(r.status, friendlyError(r.status, r.error ?? '', '/me/player'));
    const d = r.data;
    const isTrack = d.item?.type === 'track';
    return {
      active: true,
      isPlaying: !!d.is_playing,
      progressMs: d.progress_ms ?? 0,
      fetchedAt: now,
      track: isTrack ? toTrackInfo(d.item) : null,
      otherItem: isTrack ? null : d.currently_playing_type === 'ad' ? 'Ad' : d.item ? (d.item.name ?? 'Podcast') : null,
      device: d.device
        ? { id: d.device.id ?? null, name: d.device.name, type: d.device.type, volume: d.device.volume_percent ?? null }
        : null,
    };
  }

  async searchTracks(q: string, offset = 0): Promise<TrackInfo[]> {
    // Development Mode: max 10 results per request.
    const d = await this.call('GET', '/search', { query: { q, type: 'track', limit: 10, offset } });
    return (d?.tracks?.items ?? []).filter(Boolean).map(toTrackInfo);
  }

  async track(id: string): Promise<TrackInfo> {
    const d = await this.call('GET', `/tracks/${encodeURIComponent(id)}`);
    return toTrackInfo(d);
  }
}

export function toTrackInfo(t: any): TrackInfo {
  const images: { url: string; width: number | null }[] = t.album?.images ?? [];
  // Prefer the ~300px image; Spotify lists largest first.
  const img = images.find((i) => (i.width ?? 0) <= 320) ?? images[images.length - 1] ?? null;
  const artists: string[] = (t.artists ?? []).map((a: any) => a.name);
  return {
    uri: t.uri,
    id: t.id,
    title: t.name,
    artist: artists.join(', '),
    artists,
    album: t.album?.name ?? '',
    durationMs: t.duration_ms ?? 0,
    imageUrl: img?.url ?? null,
    isrc: t.external_ids?.isrc ?? null,
  };
}

export function friendlyError(status: number, message: string, path: string): string {
  if (status === 404 && path.startsWith('/me/player')) {
    return 'No active Spotify device. Open Spotify on the phone, laptop or speaker and play anything once, or pick a device.';
  }
  if (status === 403 && path.startsWith('/me/player')) {
    return `Spotify refused (${message}). Player control needs a Premium account.`;
  }
  if (status === 403) {
    return `Spotify refused (${message}). In Development Mode the account must be listed under "User Management" in the Spotify dashboard.`;
  }
  return `Spotify error ${status}: ${message}`;
}
