// Parsing helpers: Shortcut payloads, durations, Apple Music / Spotify links.
// Pure functions, unit-tested in test/parse.test.ts.

import type { AppleSong } from './types';

/**
 * Turn whatever the Shortcuts app sends as a duration into milliseconds.
 * Handles 225, 225.4, "225", "3:45", "1:02:03", "3 min 45 sec", "PT3M45S",
 * and plain milliseconds (anything above 10 hours is assumed to be ms).
 */
export function parseDuration(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
    return v > 36_000 ? Math.round(v) : Math.round(v * 1000);
  }
  if (typeof v !== 'string') return 0;
  const s = v.trim().replace(',', '.');
  if (!s) return 0;
  if (/^\d+(\.\d+)?$/.test(s)) return parseDuration(Number(s));
  if (/^\d+(:\d{1,2}){1,2}(\.\d+)?$/.test(s)) {
    const parts = s.split(':').map(Number);
    let secs = 0;
    for (const p of parts) secs = secs * 60 + p;
    return Math.round(secs * 1000);
  }
  const iso = /^P?T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/i.exec(s);
  if (iso && (iso[1] || iso[2] || iso[3])) {
    return Math.round(((+(iso[1] ?? 0)) * 3600 + (+(iso[2] ?? 0)) * 60 + +(iso[3] ?? 0)) * 1000);
  }
  // "3 min 45 sec", "1 hr 2 min", "3m 45s"
  let secs = 0;
  let found = false;
  for (const m of s.matchAll(/(\d+(?:\.\d+)?)\s*(h|hr|hrs|hour|hours|m|min|mins|minute|minutes|s|sec|secs|second|seconds)\b/gi)) {
    found = true;
    const n = Number(m[1]);
    const unit = m[2]!.toLowerCase();
    secs += unit.startsWith('h') ? n * 3600 : unit.startsWith('m') ? n * 60 : n;
  }
  return found ? Math.round(secs * 1000) : 0;
}

/** Case-insensitive, space/underscore-insensitive key lookup. */
function pick(obj: Record<string, unknown>, ...names: string[]): unknown {
  const norm = (k: string) => k.toLowerCase().replace(/[\s_-]/g, '');
  const wanted = names.map(norm);
  for (const [k, v] of Object.entries(obj)) {
    if (wanted.includes(norm(k))) return v;
  }
  return undefined;
}

function str(v: unknown): string {
  if (v == null) return '';
  if (Array.isArray(v)) return v.map(str).filter(Boolean).join(', ');
  return String(v).trim();
}

function tryJSON(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

function songFromObject(o: Record<string, unknown>): AppleSong | null {
  const title = str(pick(o, 'title', 'name', 'song', 'trackName'));
  if (!title) return null;
  return {
    title,
    artist: str(pick(o, 'artist', 'artistName', 'artists')),
    album: str(pick(o, 'album', 'albumName', 'albumTitle', 'collectionName')),
    durationMs: parseDuration(pick(o, 'durationMs', 'duration_ms') ?? pick(o, 'duration', 'time', 'length')),
  };
}

/** "Title ||| Artist ||| Album ||| 3:45" (or tab-separated) -> song. */
function songFromLine(line: string): AppleSong | null {
  const parts = (line.includes('|||') ? line.split('|||') : line.split('\t')).map((p) => p.trim());
  if (!parts[0]) return null;
  return { title: parts[0], artist: parts[1] ?? '', album: parts[2] ?? '', durationMs: parseDuration(parts[3] ?? '') };
}

function songsFrom(v: unknown): AppleSong[] {
  if (v == null) return [];
  if (typeof v === 'string') {
    const asJson = tryJSON(v);
    if (asJson !== undefined && typeof asJson !== 'string') return songsFrom(asJson);
    return v.split(/\r?\n/).map(songFromLine).filter((s): s is AppleSong => !!s);
  }
  if (Array.isArray(v)) return v.flatMap((x) => songsFrom(x));
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const nested = pick(o, 'tracks', 'songs', 'items');
    if (nested !== undefined) return songsFrom(nested);
    const s = songFromObject(o);
    return s ? [s] : [];
  }
  return [];
}

export interface ImportPayload {
  name: string;
  songs: AppleSong[];
}

export const MAX_IMPORT_SONGS = 3000;

/**
 * Accepts the JSON the iPhone Shortcut posts. Deliberately lenient, because
 * Shortcuts sometimes turns dictionaries inside lists into JSON strings:
 *   { "name": "Road trip", "tracks": [ {title, artist, album, duration}, ... ] }
 *   { "name": "Road trip", "tracks": [ "{\"title\":...}", ... ] }
 *   { "name": "Road trip", "tracks": "Title ||| Artist ||| Album ||| 3:45\n..." }
 */
export function parseImportPayload(body: unknown): ImportPayload {
  if (typeof body === 'string') {
    const j = tryJSON(body);
    if (j === undefined) throw new Error('Body is not JSON.');
    return parseImportPayload(j);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('Expected a JSON object like {"name": "...", "tracks": [...]}.');
  }
  const o = body as Record<string, unknown>;
  let name = str(pick(o, 'name', 'playlist', 'playlistName', 'title'));
  if (name.length > 120) name = name.slice(0, 120);
  if (!name) throw new Error('Missing playlist "name".');
  const songs = songsFrom(pick(o, 'tracks', 'songs', 'items'));
  if (!songs.length) throw new Error('No songs found in "tracks". Each song needs at least a "title".');
  if (songs.length > MAX_IMPORT_SONGS) throw new Error(`Too many songs (max ${MAX_IMPORT_SONGS}).`);
  return { name, songs };
}

export type ParsedLink =
  | { kind: 'apple-song'; id: string; country: string }
  | { kind: 'apple-album'; id: string; country: string }
  | { kind: 'apple-playlist' }
  | { kind: 'spotify-track'; id: string }
  | { kind: 'unsupported'; reason: string };

/** Understand a pasted Apple Music or Spotify link. */
export function parseMusicLink(input: string): ParsedLink | null {
  const text = input.trim();
  const urlText = /https?:\/\/\S+/.exec(text)?.[0] ?? text;
  if (/^spotify:track:[A-Za-z0-9]{22}$/.test(urlText)) return { kind: 'spotify-track', id: urlText.split(':')[2]! };
  let url: URL;
  try {
    url = new URL(urlText);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  const segs = url.pathname.split('/').filter(Boolean);

  if (host === 'open.spotify.com' || host === 'play.spotify.com') {
    const i = segs.indexOf('track');
    if (i >= 0 && segs[i + 1]) return { kind: 'spotify-track', id: segs[i + 1]! };
    return { kind: 'unsupported', reason: 'Only Spotify *track* links are supported.' };
  }
  if (!/(^|\.)(music|itunes|geo\.music)\.apple\.com$/.test(host)) return null;

  const country = /^[a-z]{2}$/i.test(segs[0] ?? '') ? segs[0]!.toLowerCase() : 'us';
  const digits = (s: string | undefined) => (s ?? '').replace(/^id/, '').replace(/\D/g, '');
  const songParam = digits(url.searchParams.get('i') ?? undefined);
  if (songParam) return { kind: 'apple-song', id: songParam, country };

  const kindIdx = segs.findIndex((s) => ['song', 'album', 'playlist', 'music-video', 'artist', 'station'].includes(s));
  const kind = segs[kindIdx];
  const last = segs[segs.length - 1];
  if (kind === 'song' && digits(last)) return { kind: 'apple-song', id: digits(last), country };
  if (kind === 'album' && digits(last)) return { kind: 'apple-album', id: digits(last), country };
  if (kind === 'playlist') return { kind: 'apple-playlist' };
  return { kind: 'unsupported', reason: 'Paste a link to a song or an album.' };
}
