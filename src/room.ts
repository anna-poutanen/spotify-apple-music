// The "room": a single Durable Object that owns everything.
//
//  - SQLite tables: our shared queue, imported Apple Music playlists,
//    remembered Apple -> Spotify matches, and a small key/value table
//    (Spotify tokens, session secret, preferred device).
//  - WebSockets: every open browser gets the full state pushed on change.
//  - An alarm loop (the "driver"): polls Spotify's playback state and, about
//    15 s before the current song ends, hands the next song from OUR queue to
//    Spotify with "Add to queue". Runs server-side, so it keeps going even when
//    both of your phones are locked.

import { DurableObject } from 'cloudflare:workers';
import { COOKIE_NAME, cookieHeader, getCookie, randomToken, safeEqual, sessionValue } from './auth';
import { matchKey, rankCandidates, searchQueries, type MatchResult } from './match';
import { parseImportPayload, parseMusicLink } from './parse';
import { SCOPES, SpotifyClient, SpotifyError, authorizeUrl, exchangeCode, type RawResponse, type Tokens } from './spotify';
import type { AppleSong, Env, ItemSource, ItemStatus, Playback, QueueItem, TrackInfo } from './types';

/** Hand the next song to Spotify this long before the current one ends. */
const HANDOFF_MS = 15_000;
/** Poll interval while at least one browser has the page open. */
const POLL_WATCHED_MS = 5_000;
/** Poll interval while nobody is looking but songs are waiting. */
const POLL_UNWATCHED_MS = 20_000;
const HISTORY_KEEP = 20;
const SESSION_MAX_AGE = 60 * 60 * 24 * 90; // 90 days

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

function json(data: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set('content-type', 'application/json; charset=utf-8');
  headers.set('cache-control', 'no-store');
  return new Response(JSON.stringify(data), { ...init, headers });
}

function text(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });
}

async function readJson(req: Request): Promise<Record<string, any>> {
  try {
    const v = await req.json();
    return v && typeof v === 'object' ? (v as Record<string, any>) : {};
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
}

const cleanName = (v: unknown) => String(v ?? '').trim().slice(0, 40) || 'Someone';
const SOURCES: ItemSource[] = ['spotify', 'apple', 'playlist', 'link'];
const TRACK_URI = /^spotify:track:[A-Za-z0-9]{22}$/;

type Row = Record<string, SqlStorageValue>;

function rowToItem(r: Row): QueueItem {
  return {
    itemId: r.item_id as string,
    status: r.status as ItemStatus,
    uri: r.uri as string,
    trackId: r.track_id as string,
    title: r.title as string,
    artist: r.artist as string,
    album: r.album as string,
    durationMs: r.duration_ms as number,
    imageUrl: (r.image_url as string | null) ?? null,
    addedBy: r.added_by as string,
    addedAt: r.added_at as number,
    source: r.source as ItemSource,
  };
}

function songFromBody(b: Record<string, any>): AppleSong {
  const s = (b.song ?? b) as Record<string, any>;
  const title = String(s.title ?? '').trim();
  if (!title) throw new HttpError(400, 'Song title is required');
  return {
    title,
    artist: String(s.artist ?? '').trim(),
    album: String(s.album ?? '').trim(),
    durationMs: Number(s.durationMs) > 0 ? Math.round(Number(s.durationMs)) : 0,
  };
}

export class Room extends DurableObject<Env> {
  private sql: SqlStorage;
  private spotify: SpotifyClient;

  // In-memory only (rebuilt by the next poll if the object is evicted).
  private playback: Playback | null = null;
  private lastError: string | null = null;
  private lastTrackUri: string | null = null;
  private lastProgressMs = 0;
  private backoffUntil = 0;
  private tickRunning: Promise<void> | null = null;
  private tickAgain = false;
  private loginFailures: number[] = [];

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.migrate();
    this.spotify = new SpotifyClient(
      env,
      () => this.kvGet<Tokens>('tokens'),
      (t) => (t ? this.kvSet('tokens', t) : this.kvDel('tokens')),
    );
  }

  private migrate() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS queue (
        item_id TEXT PRIMARY KEY,
        pos REAL NOT NULL,
        status TEXT NOT NULL,
        uri TEXT NOT NULL,
        track_id TEXT NOT NULL,
        title TEXT NOT NULL,
        artist TEXT NOT NULL,
        album TEXT NOT NULL,
        duration_ms INTEGER NOT NULL,
        image_url TEXT,
        added_by TEXT NOT NULL,
        added_at INTEGER NOT NULL,
        source TEXT NOT NULL,
        sent_at INTEGER,
        started_at INTEGER,
        finished_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS queue_status_pos ON queue(status, pos);
      CREATE TABLE IF NOT EXISTS playlists (
        playlist_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        name_key TEXT NOT NULL UNIQUE,
        imported_at INTEGER NOT NULL,
        track_count INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS playlist_tracks (
        playlist_id TEXT NOT NULL,
        idx INTEGER NOT NULL,
        title TEXT NOT NULL,
        artist TEXT NOT NULL,
        album TEXT NOT NULL,
        duration_ms INTEGER NOT NULL,
        PRIMARY KEY (playlist_id, idx)
      );
      CREATE TABLE IF NOT EXISTS matches (
        key TEXT PRIMARY KEY,
        track TEXT NOT NULL,
        confirmed INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
  }

  // ---- tiny key/value store ---------------------------------------------------

  private kvGet<T>(k: string): T | null {
    const r = this.sql.exec('SELECT v FROM kv WHERE k = ?', k).toArray()[0];
    return r ? (JSON.parse(r.v as string) as T) : null;
  }
  private kvSet(k: string, v: unknown) {
    this.sql.exec('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, JSON.stringify(v));
  }
  private kvDel(k: string) {
    this.sql.exec('DELETE FROM kv WHERE k = ?', k);
  }

  // ---- auth -------------------------------------------------------------------

  private async expectedSession(): Promise<string> {
    let secret = this.kvGet<string>('session_secret');
    if (!secret) {
      secret = randomToken(32);
      this.kvSet('session_secret', secret);
    }
    return sessionValue(secret, this.env.ROOM_PASSCODE);
  }

  private async isAuthed(req: Request): Promise<boolean> {
    if (!this.env.ROOM_PASSCODE) return false;
    const header = req.headers.get('x-passcode');
    if (header) return safeEqual(header.trim(), this.env.ROOM_PASSCODE);
    const cookie = getCookie(req, COOKIE_NAME);
    return !!cookie && safeEqual(cookie, await this.expectedSession());
  }

  private async login(req: Request): Promise<Response> {
    const now = Date.now();
    this.loginFailures = this.loginFailures.filter((t) => now - t < 10 * 60_000);
    if (this.loginFailures.length >= 10) throw new HttpError(429, 'Too many wrong passcodes. Try again in 10 minutes.');
    if (!this.env.ROOM_PASSCODE) throw new HttpError(500, 'ROOM_PASSCODE is not set on the server yet.');
    const { passcode } = await readJson(req);
    if (typeof passcode !== 'string' || !(await safeEqual(passcode.trim(), this.env.ROOM_PASSCODE))) {
      this.loginFailures.push(now);
      throw new HttpError(401, 'Wrong passcode');
    }
    return json({ ok: true }, { headers: { 'set-cookie': cookieHeader(req, await this.expectedSession(), SESSION_MAX_AGE) } });
  }

  // ---- HTTP routing -------------------------------------------------------------

  override async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const p = url.pathname;
    try {
      // Routes that work without a session.
      if (p === '/api/session') {
        return json({
          authed: await this.isAuthed(req),
          setup: {
            passcode: !!this.env.ROOM_PASSCODE,
            spotifyApp: !!(this.env.SPOTIFY_CLIENT_ID && this.env.SPOTIFY_CLIENT_SECRET),
          },
        });
      }
      if (p === '/api/login' && req.method === 'POST') return await this.login(req);
      if (p === '/api/logout' && req.method === 'POST') {
        return json({ ok: true }, { headers: { 'set-cookie': cookieHeader(req, '', 0) } });
      }
      if (p === '/api/spotify/callback') return await this.spotifyCallback(url);

      if (!(await this.isAuthed(req))) {
        if (p === '/api/playlists/import') {
          return text('Not allowed: add a header named x-passcode with your jam passcode to "Get Contents of URL".', 401);
        }
        return json({ error: 'Not logged in' }, { status: 401 });
      }
      return await this.route(req, url);
    } catch (e: any) {
      if (e instanceof HttpError) {
        return p === '/api/playlists/import' ? text(e.message, e.status) : json({ error: e.message }, { status: e.status });
      }
      if (e instanceof SpotifyError) {
        // Never 401 here: the browser would think its jam session expired.
        const status = e.status === 429 ? 429 : e.status >= 500 ? 502 : 409;
        return json({ error: e.message }, { status });
      }
      console.error(e);
      return json({ error: String(e?.message ?? e) }, { status: 500 });
    }
  }

  private async route(req: Request, url: URL): Promise<Response> {
    const p = url.pathname;
    const m = req.method;

    if (p === '/api/ws') return this.acceptSocket(req, url);
    if (p === '/api/state' && m === 'GET') {
      await this.ensureFreshPlayback();
      return json(this.snapshot());
    }

    // Spotify account (host)
    if (p === '/api/spotify/login' && m === 'GET') return this.spotifyLogin(url);
    if (p === '/api/spotify/disconnect' && m === 'POST') {
      this.kvDel('tokens');
      this.kvDel('spotify_user');
      this.playback = null;
      this.broadcast();
      return json({ ok: true });
    }
    if (p === '/api/spotify/diagnostics' && m === 'GET') {
      return json(await this.diagnostics(url.searchParams.get('write') === '1'));
    }
    if (p === '/api/spotify/search' && m === 'GET') {
      const q = (url.searchParams.get('q') ?? '').trim().slice(0, 200);
      if (!q) return json({ tracks: [] });
      const offset = Math.max(0, Math.min(990, Number(url.searchParams.get('offset')) || 0));
      return json({ tracks: await this.spotify.searchTracks(q, offset) });
    }

    // Links and Apple Music matching
    if (p === '/api/link' && m === 'POST') {
      const { url: link } = await readJson(req);
      const parsed = parseMusicLink(String(link ?? ''));
      if (!parsed) throw new HttpError(400, "That doesn't look like an Apple Music or Spotify link.");
      if (parsed.kind === 'spotify-track') return json({ ...parsed, track: await this.spotify.track(parsed.id) });
      return json(parsed);
    }
    if (p === '/api/match' && m === 'POST') return json(await this.match(songFromBody(await readJson(req))));

    // Player
    if (p === '/api/devices' && m === 'GET') return json({ devices: await this.devices() });
    if (p.startsWith('/api/player/') && m === 'POST') {
      await this.playerCommand(p.slice('/api/player/'.length), await readJson(req));
      return json({ ok: true });
    }

    // Shared queue
    if (p === '/api/queue' && m === 'POST') return json({ item: await this.addToQueue(await readJson(req)) });
    if (p === '/api/queue/remove' && m === 'POST') {
      this.removeFromQueue(String((await readJson(req)).itemId));
      return json({ ok: true });
    }
    if (p === '/api/queue/move' && m === 'POST') {
      const b = await readJson(req);
      this.moveInQueue(String(b.itemId), Number(b.toIndex));
      return json({ ok: true });
    }
    if (p === '/api/history/clear' && m === 'POST') {
      this.sql.exec("DELETE FROM queue WHERE status = 'played'");
      this.broadcast();
      return json({ ok: true });
    }

    // Apple Music playlists (from the iPhone Shortcut)
    if (p === '/api/playlists/import' && m === 'POST') return this.importPlaylist(req);
    if (p === '/api/playlists' && m === 'GET') return json({ playlists: this.listPlaylists() });
    const pm = /^\/api\/playlists\/([\w-]+)$/.exec(p);
    if (pm && m === 'GET') return json(this.getPlaylist(pm[1]!));
    if (pm && m === 'DELETE') {
      this.sql.exec('DELETE FROM playlist_tracks WHERE playlist_id = ?', pm[1]!);
      this.sql.exec('DELETE FROM playlists WHERE playlist_id = ?', pm[1]!);
      this.broadcast();
      return json({ ok: true });
    }

    throw new HttpError(404, 'Not found');
  }

  // ---- Spotify OAuth ------------------------------------------------------------

  private redirectUri(url: URL) {
    return `${url.origin}/api/spotify/callback`;
  }

  private spotifyLogin(url: URL): Response {
    if (!this.env.SPOTIFY_CLIENT_ID || !this.env.SPOTIFY_CLIENT_SECRET) {
      throw new HttpError(500, 'SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET are not set on the server yet.');
    }
    const state = randomToken(16);
    this.kvSet('oauth_state', { state, at: Date.now() });
    return Response.redirect(authorizeUrl(this.env, this.redirectUri(url), state), 302);
  }

  private async spotifyCallback(url: URL): Promise<Response> {
    const back = (status: string) => Response.redirect(`${url.origin}/?spotify=${encodeURIComponent(status)}`, 302);
    const error = url.searchParams.get('error');
    if (error) return back(error);
    // Only a login started from inside the app (which needed the passcode) is accepted.
    const saved = this.kvGet<{ state: string; at: number }>('oauth_state');
    const state = url.searchParams.get('state') ?? '';
    const code = url.searchParams.get('code');
    if (!saved || !code || !(await safeEqual(state, saved.state)) || Date.now() - saved.at > 10 * 60_000) {
      return back('expired_login_try_again');
    }
    this.kvDel('oauth_state');
    try {
      this.kvSet('tokens', await exchangeCode(this.env, code, this.redirectUri(url)));
    } catch (e: any) {
      return back(e?.message ?? 'token_exchange_failed');
    }
    try {
      const me = await this.spotify.call('GET', '/me');
      this.kvSet('spotify_user', me?.display_name || me?.id || 'Spotify user');
    } catch {
      this.kvSet('spotify_user', 'Spotify user');
    }
    this.lastError = null;
    await this.tick();
    return back('connected');
  }

  /** Calls every endpoint the app depends on and reports what happened. */
  private async diagnostics(write: boolean) {
    type Check = { check: string; status: number | null; ok: boolean | null; note: string };
    const checks: Check[] = [];
    const run = async (check: string, fn: () => Promise<RawResponse>, describe?: (r: RawResponse) => string) => {
      try {
        const r = await fn();
        const ok = r.status < 300;
        checks.push({ check, status: r.status, ok, note: ok ? (describe?.(r) ?? 'OK') : (r.error ?? '') });
        return r;
      } catch (e: any) {
        checks.push({ check, status: e?.status ?? null, ok: false, note: e?.message ?? String(e) });
        return null;
      }
    };
    const s = this.spotify;
    await run('GET /me', () => s.raw('GET', '/me'), (r) => `Logged in as ${r.data?.display_name ?? r.data?.id}`);
    await run('GET /me/player/devices', () => s.raw('GET', '/me/player/devices'), (r) => {
      const d: any[] = r.data?.devices ?? [];
      return d.length ? `${d.length} device(s): ${d.map((x) => `${x.name} (${x.type}${x.is_active ? ', active' : ''})`).join('; ')}` : 'Works, but no devices: open Spotify somewhere';
    });
    await run('GET /me/player', () => s.raw('GET', '/me/player'), (r) =>
      r.status === 204 ? 'Works (204 = nothing is playing right now)' : `${r.data?.is_playing ? 'Playing' : 'Paused'}: ${r.data?.item?.name ?? '-'}`,
    );
    await run('GET /me/player/currently-playing', () => s.raw('GET', '/me/player/currently-playing'), (r) =>
      r.status === 204 ? 'Works (204 = nothing playing)' : `Now: ${r.data?.item?.name ?? '-'}`,
    );
    await run('GET /me/player/queue', () => s.raw('GET', '/me/player/queue'), (r) => `${r.data?.queue?.length ?? 0} item(s) in Spotify's own queue`);
    const search = await run(
      'GET /search (limit=10)',
      () => s.raw('GET', '/search', { query: { q: 'bohemian rhapsody queen', type: 'track', limit: 10 } }),
      (r) => {
        const items: any[] = r.data?.tracks?.items ?? [];
        return `${items.length} results; ISRC (external_ids) ${items[0]?.external_ids?.isrc ? 'present' : 'missing'}`;
      },
    );
    const first = search?.data?.tracks?.items?.[0];
    if (first) await run('GET /tracks/{id}', () => s.raw('GET', `/tracks/${first.id}`), (r) => `"${r.data?.name}"`);
    if (write && first) {
      await run('POST /me/player/queue', () => s.raw('POST', '/me/player/queue', { query: { uri: first.uri } }), () => `Added "${first.name}" to Spotify's queue`);
    } else {
      checks.push({ check: 'POST /me/player/queue', status: null, ok: null, note: 'Not run. Use "Also test Add to queue" (adds 1 song to Spotify).' });
    }
    checks.push({
      check: 'PUT /me/player/play, /pause, POST /next',
      status: null,
      ok: null,
      note: 'Not run automatically (they change playback). Test with the Play / Pause / Skip buttons.',
    });
    return { scopes: SCOPES, checks };
  }

  // ---- WebSockets (hibernation API) -----------------------------------------------

  private acceptSocket(req: Request, url: URL): Response {
    if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') throw new HttpError(426, 'Expected a WebSocket');
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ name: cleanName(url.searchParams.get('name')) });
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    if (message === 'ping') return ws.send('pong');
    if (message === 'hello' || message === 'refresh') {
      await this.ensureFreshPlayback();
      ws.send(JSON.stringify(this.snapshot()));
      if (message === 'hello') this.broadcast(); // update "who's here"
      await this.scheduleNext();
    }
  }

  override async webSocketClose(ws: WebSocket, code: number) {
    try {
      ws.close(code === 1005 ? 1000 : code, 'bye');
    } catch {
      /* already closed */
    }
    this.broadcast();
  }

  override async webSocketError() {
    this.broadcast();
  }

  private openSockets(): WebSocket[] {
    return this.ctx.getWebSockets().filter((ws) => ws.readyState === WebSocket.OPEN);
  }

  private broadcast() {
    const sockets = this.openSockets();
    if (!sockets.length) return;
    const msg = JSON.stringify(this.snapshot());
    for (const ws of sockets) {
      try {
        ws.send(msg);
      } catch {
        /* ignore */
      }
    }
  }

  private snapshot() {
    const names = this.openSockets().map((ws) => (ws.deserializeAttachment() as { name?: string } | null)?.name ?? 'Someone');
    return {
      type: 'state',
      serverTime: Date.now(),
      spotify: {
        connected: this.spotify.connected,
        user: this.kvGet<string>('spotify_user'),
        appConfigured: !!(this.env.SPOTIFY_CLIENT_ID && this.env.SPOTIFY_CLIENT_SECRET),
      },
      playback: this.playback,
      nowItem: this.itemByStatus('playing'),
      upNext: this.itemByStatus('sent'),
      queue: this.queued(),
      history: this.sql
        .exec("SELECT * FROM queue WHERE status = 'played' ORDER BY finished_at DESC LIMIT 10")
        .toArray()
        .map(rowToItem),
      playlists: this.listPlaylists(),
      online: [...new Set(names)],
      lastError: this.lastError,
    };
  }

  // ---- queue storage helpers ------------------------------------------------------

  private itemByStatus(status: ItemStatus): QueueItem | null {
    const r = this.sql.exec('SELECT * FROM queue WHERE status = ? ORDER BY pos LIMIT 1', status).toArray()[0];
    return r ? rowToItem(r) : null;
  }

  private queued(): QueueItem[] {
    return this.sql.exec("SELECT * FROM queue WHERE status = 'queued' ORDER BY pos").toArray().map(rowToItem);
  }

  private firstQueued(): QueueItem | null {
    return this.itemByStatus('queued');
  }

  private getItem(itemId: string): QueueItem | null {
    const r = this.sql.exec('SELECT * FROM queue WHERE item_id = ?', itemId).toArray()[0];
    return r ? rowToItem(r) : null;
  }

  private setStatus(itemId: string, status: ItemStatus) {
    const col = { queued: null, sent: 'sent_at', playing: 'started_at', played: 'finished_at' }[status];
    if (col) this.sql.exec(`UPDATE queue SET status = ?, ${col} = ? WHERE item_id = ?`, status, Date.now(), itemId);
    else this.sql.exec('UPDATE queue SET status = ? WHERE item_id = ?', status, itemId);
    if (status === 'played') {
      this.sql.exec(
        `DELETE FROM queue WHERE status = 'played' AND item_id NOT IN
           (SELECT item_id FROM queue WHERE status = 'played' ORDER BY finished_at DESC LIMIT ?)`,
        HISTORY_KEEP,
      );
    }
  }

  private async addToQueue(b: Record<string, any>): Promise<QueueItem> {
    const t = b.track as TrackInfo | undefined;
    if (!t || typeof t.uri !== 'string' || !TRACK_URI.test(t.uri)) throw new HttpError(400, 'A Spotify track is required');
    const source: ItemSource = SOURCES.includes(b.source) ? b.source : 'spotify';

    // Remember "this Apple Music song = this Spotify track" for next time.
    if (b.matchFor) {
      const song = songFromBody({ song: b.matchFor });
      this.sql.exec(
        `INSERT INTO matches (key, track, confirmed, updated_at) VALUES (?, ?, 1, ?)
         ON CONFLICT(key) DO UPDATE SET track = excluded.track, confirmed = 1, updated_at = excluded.updated_at`,
        matchKey(song),
        JSON.stringify(t),
        Date.now(),
      );
    }

    const agg = this.sql.exec("SELECT MIN(pos) AS lo, MAX(pos) AS hi FROM queue WHERE status = 'queued'").one();
    const pos = b.playNext ? ((agg.lo as number | null) ?? 1) - 1 : ((agg.hi as number | null) ?? 0) + 1;
    const itemId = crypto.randomUUID();
    this.sql.exec(
      `INSERT INTO queue (item_id, pos, status, uri, track_id, title, artist, album, duration_ms, image_url, added_by, added_at, source)
       VALUES (?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      itemId,
      pos,
      t.uri,
      String(t.id ?? t.uri.split(':')[2]),
      String(t.title ?? '').slice(0, 300),
      String(t.artist ?? '').slice(0, 300),
      String(t.album ?? '').slice(0, 300),
      Math.max(0, Number(t.durationMs) || 0),
      typeof t.imageUrl === 'string' && t.imageUrl.startsWith('https://') ? t.imageUrl : null,
      cleanName(b.addedBy),
      Date.now(),
      source,
    );
    this.broadcast();
    await this.kick(300); // the current song may already be in its last 15 s
    return this.getItem(itemId)!;
  }

  private removeFromQueue(itemId: string) {
    const item = this.getItem(itemId);
    if (!item) throw new HttpError(404, 'That song is no longer in the queue');
    if (item.status !== 'queued') {
      throw new HttpError(409, "That song was already handed to Spotify, so it can't be removed. Skip it when it starts.");
    }
    this.sql.exec('DELETE FROM queue WHERE item_id = ?', itemId);
    this.broadcast();
  }

  private moveInQueue(itemId: string, toIndex: number) {
    const items = this.queued();
    const from = items.findIndex((i) => i.itemId === itemId);
    if (from < 0) throw new HttpError(409, 'That song is no longer movable');
    const [it] = items.splice(from, 1);
    const to = Math.max(0, Math.min(items.length, Number.isFinite(toIndex) ? Math.trunc(toIndex) : 0));
    items.splice(to, 0, it!);
    this.ctx.storage.transactionSync(() => {
      items.forEach((i, idx) => this.sql.exec('UPDATE queue SET pos = ? WHERE item_id = ?', idx + 1, i.itemId));
    });
    this.broadcast();
  }

  // ---- matching ------------------------------------------------------------------------

  private async match(song: AppleSong): Promise<MatchResult & { cached: boolean }> {
    const key = matchKey(song);
    const cached = this.sql.exec('SELECT track FROM matches WHERE key = ?', key).toArray()[0];
    if (cached) {
      const track = JSON.parse(cached.track as string) as TrackInfo;
      const best = { track, score: 1, titleScore: 1, artistScore: 1, durationDiffMs: null };
      return { confident: true, best, candidates: [best], cached: true };
    }
    const found: TrackInfo[] = [];
    let result: MatchResult = { confident: false, best: null, candidates: [] };
    for (const q of searchQueries(song)) {
      found.push(...(await this.spotify.searchTracks(q)));
      result = rankCandidates(song, found);
      if (result.confident) break;
    }
    if (result.confident && result.best) {
      this.sql.exec(
        'INSERT OR IGNORE INTO matches (key, track, confirmed, updated_at) VALUES (?, ?, 0, ?)',
        key,
        JSON.stringify(result.best.track),
        Date.now(),
      );
    }
    return { ...result, cached: false };
  }

  // ---- playlists (iPhone Shortcut) ----------------------------------------------------

  private async importPlaylist(req: Request): Promise<Response> {
    const raw = await req.text();
    let payload;
    try {
      payload = parseImportPayload(raw);
    } catch (e: any) {
      throw new HttpError(400, `Import failed: ${e.message}`);
    }
    const nameKey = payload.name.toLowerCase();
    const existing = this.sql.exec('SELECT playlist_id FROM playlists WHERE name_key = ?', nameKey).toArray()[0];
    const id = (existing?.playlist_id as string | undefined) ?? crypto.randomUUID();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec('DELETE FROM playlist_tracks WHERE playlist_id = ?', id);
      this.sql.exec(
        `INSERT INTO playlists (playlist_id, name, name_key, imported_at, track_count) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(playlist_id) DO UPDATE SET name = excluded.name, imported_at = excluded.imported_at, track_count = excluded.track_count`,
        id,
        payload.name,
        nameKey,
        Date.now(),
        payload.songs.length,
      );
      payload.songs.forEach((s, idx) =>
        this.sql.exec(
          'INSERT INTO playlist_tracks (playlist_id, idx, title, artist, album, duration_ms) VALUES (?, ?, ?, ?, ?, ?)',
          id,
          idx,
          s.title.slice(0, 300),
          s.artist.slice(0, 300),
          s.album.slice(0, 300),
          s.durationMs,
        ),
      );
    });
    this.broadcast();
    const withDuration = payload.songs.filter((s) => s.durationMs > 0).length;
    const verb = existing ? 'Refreshed' : 'Imported';
    const warn = withDuration < payload.songs.length ? ` (${payload.songs.length - withDuration} without a duration)` : '';
    return text(`${verb} "${payload.name}": ${payload.songs.length} songs${warn}. Open the jam app → Playlists.`);
  }

  private listPlaylists() {
    return this.sql
      .exec('SELECT playlist_id, name, imported_at, track_count FROM playlists ORDER BY imported_at DESC')
      .toArray()
      .map((r) => ({ id: r.playlist_id as string, name: r.name as string, importedAt: r.imported_at as number, trackCount: r.track_count as number }));
  }

  private getPlaylist(id: string) {
    const p = this.sql.exec('SELECT * FROM playlists WHERE playlist_id = ?', id).toArray()[0];
    if (!p) throw new HttpError(404, 'Playlist not found');
    const songs = this.sql
      .exec('SELECT * FROM playlist_tracks WHERE playlist_id = ? ORDER BY idx', id)
      .toArray()
      .map((r) => {
        const song: AppleSong = { title: r.title as string, artist: r.artist as string, album: r.album as string, durationMs: r.duration_ms as number };
        const m = this.sql.exec('SELECT track, confirmed FROM matches WHERE key = ?', matchKey(song)).toArray()[0];
        return { ...song, idx: r.idx as number, matched: m ? (JSON.parse(m.track as string) as TrackInfo) : null };
      });
    return { id, name: p.name as string, importedAt: p.imported_at as number, songs };
  }

  // ---- player commands -------------------------------------------------------------------

  private async devices() {
    const d = await this.spotify.call('GET', '/me/player/devices');
    return ((d?.devices ?? []) as any[]).map((x) => ({
      id: x.id as string | null,
      name: x.name as string,
      type: x.type as string,
      isActive: !!x.is_active,
      isRestricted: !!x.is_restricted,
      volume: x.volume_percent ?? null,
    }));
  }

  private async pickDevice(preferred?: string | null): Promise<string | null> {
    if (preferred) return preferred;
    if (this.playback?.active && this.playback.device?.id) return this.playback.device.id;
    const devices = (await this.devices()).filter((d) => d.id && !d.isRestricted);
    const saved = this.kvGet<string>('device_id');
    return devices.find((d) => d.id === saved)?.id ?? devices.find((d) => d.isActive)?.id ?? devices[0]?.id ?? null;
  }

  /** Start one of our queue items right now (replaces what Spotify is playing). */
  private async startItem(item: QueueItem, deviceId: string | null) {
    if (!deviceId) throw new HttpError(409, 'No Spotify device found. Open Spotify on the phone, laptop or speaker first.');
    await this.spotify.call('PUT', '/me/player/play', { query: { device_id: deviceId }, body: { uris: [item.uri] } });
    this.kvSet('device_id', deviceId);
    const current = this.itemByStatus('playing');
    if (current) this.setStatus(current.itemId, 'played');
    this.setStatus(item.itemId, 'playing');
    this.lastTrackUri = item.uri;
    this.lastProgressMs = 0;
  }

  private async sendToSpotify(item: QueueItem, deviceId: string | null | undefined) {
    await this.spotify.call('POST', '/me/player/queue', { query: { uri: item.uri, device_id: deviceId ?? undefined } });
    this.setStatus(item.itemId, 'sent');
  }

  private async playerCommand(action: string, b: Record<string, any>): Promise<void> {
    switch (action) {
      case 'play': {
        const pb = await this.spotify.playback();
        this.playback = pb;
        const wanted = typeof b.deviceId === 'string' && b.deviceId ? b.deviceId : null;
        const sameDevice = !wanted || wanted === pb.device?.id;
        if (pb.active && pb.isPlaying && sameDevice) break;
        if (pb.active && (pb.track || pb.otherItem) && sameDevice) {
          await this.spotify.call('PUT', '/me/player/play', { query: { device_id: pb.device?.id ?? undefined } }); // resume
          break;
        }
        const head = this.firstQueued();
        if (!head) throw new HttpError(409, 'The queue is empty. Add a song first.');
        await this.startItem(head, await this.pickDevice(wanted));
        break;
      }
      case 'pause':
        await this.spotify.call('PUT', '/me/player/pause', { query: { device_id: this.playback?.device?.id ?? undefined } });
        break;
      case 'next': {
        const pb = await this.spotify.playback();
        this.playback = pb;
        const head = this.firstQueued();
        if (!pb.active) {
          if (!head) throw new HttpError(409, 'Nothing is playing.');
          await this.startItem(head, await this.pickDevice());
          break;
        }
        // Make sure Spotify's "next" is our next song, not something from its own context.
        if (!this.itemByStatus('sent') && head) await this.sendToSpotify(head, pb.device?.id);
        await this.spotify.call('POST', '/me/player/next', { query: { device_id: pb.device?.id ?? undefined } });
        break;
      }
      case 'playnow': {
        const item = this.getItem(String(b.itemId));
        if (!item || item.status === 'played' || item.status === 'playing') throw new HttpError(409, 'That song is not waiting in the queue');
        if (item.status === 'sent') return this.playerCommand('next', {}); // it's already next in Spotify's queue
        await this.startItem(item, await this.pickDevice());
        break;
      }
      case 'transfer': {
        const deviceId = String(b.deviceId ?? '');
        if (!deviceId) throw new HttpError(400, 'deviceId is required');
        this.kvSet('device_id', deviceId);
        try {
          await this.spotify.call('PUT', '/me/player', { body: { device_ids: [deviceId], play: !!this.playback?.isPlaying } });
        } catch (e) {
          // Nothing to transfer yet: start our queue on that device instead.
          const head = this.firstQueued();
          if (e instanceof SpotifyError && e.status === 404 && head) await this.startItem(head, deviceId);
          else throw e;
        }
        break;
      }
      case 'volume': {
        const v = Math.max(0, Math.min(100, Math.round(Number(b.volume))));
        await this.spotify.call('PUT', '/me/player/volume', { query: { volume_percent: v, device_id: this.playback?.device?.id ?? undefined } });
        break;
      }
      default:
        throw new HttpError(404, `Unknown player action "${action}"`);
    }
    this.broadcast();
    await this.kick(1200); // Spotify needs a moment before its state reflects the change
  }

  // ---- the driver: poll Spotify, keep our queue in sync, hand off the next song ----------

  override async alarm() {
    await this.tick();
  }

  private async ensureFreshPlayback() {
    if (!this.spotify.connected) return;
    if (!this.playback || Date.now() - this.playback.fetchedAt > 4000) await this.tick();
  }

  /** Run (or join) a poll; polls never overlap. */
  private tick(): Promise<void> {
    if (this.tickRunning) {
      this.tickAgain = true;
      return this.tickRunning;
    }
    this.tickRunning = (async () => {
      try {
        do {
          this.tickAgain = false;
          await this.runTick();
        } while (this.tickAgain);
      } finally {
        this.tickRunning = null;
      }
    })();
    return this.tickRunning;
  }

  private async runTick() {
    if (this.spotify.connected && Date.now() >= this.backoffUntil) {
      try {
        const pb = await this.spotify.playback();
        this.playback = pb;
        await this.reconcile(pb);
        await this.maybeHandoff(pb);
        this.lastError = null;
      } catch (e: any) {
        this.lastError = e?.message ?? String(e);
        if (e instanceof SpotifyError && e.retryAfterSec) this.backoffUntil = Date.now() + e.retryAfterSec * 1000;
        if (!this.spotify.connected) this.playback = null;
      }
      this.broadcast();
    }
    await this.scheduleNext();
  }

  /** Update our item statuses from what Spotify says is playing. */
  private async reconcile(pb: Playback) {
    const uri = pb.track?.uri ?? null;
    const current = this.itemByStatus('playing');
    const sent = this.itemByStatus('sent');
    const trackChanged = uri !== this.lastTrackUri;
    // Same song queued twice in a row: notice it starting over.
    const restarted = !trackChanged && !!uri && pb.progressMs + 5000 < this.lastProgressMs;

    if (uri && sent && sent.uri === uri && (!current || current.uri !== uri || restarted)) {
      // The song we handed to Spotify has started.
      if (current) this.setStatus(current.itemId, 'played');
      this.setStatus(sent.itemId, 'playing');
    } else if (current && pb.active && uri !== current.uri) {
      // Our song finished or was skipped and something else is on.
      this.setStatus(current.itemId, 'played');
    }

    // The track changed to something that isn't our handed-off song. Either we
    // missed it playing (short song between polls) or the host picked something
    // else in Spotify. Spotify's queue tells us which.
    const stillSent = this.itemByStatus('sent');
    if (stillSent && uri && uri !== stillSent.uri && trackChanged) {
      const q = await this.spotify.raw('GET', '/me/player/queue');
      if (q.status < 300 && !((q.data?.queue ?? []) as any[]).some((t) => t?.uri === stillSent.uri)) {
        this.setStatus(stillSent.itemId, 'played');
      }
    }

    this.lastTrackUri = uri;
    this.lastProgressMs = pb.progressMs;
  }

  /** Shortly before the current song ends, give Spotify the next song from our queue. */
  private async maybeHandoff(pb: Playback) {
    if (!pb.active || !pb.isPlaying || !pb.track) return;
    if (this.itemByStatus('sent')) return; // one at a time, so the rest stays reorderable
    const head = this.firstQueued();
    if (!head) return;
    const remaining = pb.track.durationMs - pb.progressMs;
    if (remaining > HANDOFF_MS) return;
    await this.sendToSpotify(head, pb.device?.id);
  }

  private async kick(delayMs: number) {
    const at = Date.now() + delayMs;
    const cur = await this.ctx.storage.getAlarm();
    if (cur === null || cur > at) await this.ctx.storage.setAlarm(at);
  }

  private async scheduleNext() {
    const watchers = this.openSockets().length;
    const waiting = !!this.firstQueued() || !!this.itemByStatus('sent');
    if (!this.spotify.connected || (!watchers && !waiting)) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const pb = this.playback;
    let delay = watchers ? POLL_WATCHED_MS : POLL_UNWATCHED_MS;
    if (!pb?.active) {
      delay = watchers ? 10_000 : 60_000; // nothing playing anywhere
    } else if (pb.isPlaying && pb.track) {
      const remaining = pb.track.durationMs - pb.progressMs;
      const untilHandoff = remaining - HANDOFF_MS;
      if (untilHandoff > 0 && waiting) delay = Math.min(delay, untilHandoff + 300);
      if (remaining > 0) delay = Math.min(delay, remaining + 1500); // catch the song change
    } else if (!pb.isPlaying && !watchers) {
      delay = 60_000; // paused, nobody looking
    }
    if (this.backoffUntil > Date.now()) delay = Math.max(delay, this.backoffUntil - Date.now() + 250);
    delay = Math.min(Math.max(delay, 1000), 120_000);
    await this.ctx.storage.setAlarm(Date.now() + delay);
  }
}
