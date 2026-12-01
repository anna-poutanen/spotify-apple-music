// Apple Music -> Spotify song matching, by metadata (title, artist, duration).
// Pure functions: no I/O, unit-tested in test/match.test.ts.

import type { AppleSong, TrackInfo } from './types';

/** Words that mark a *different recording* of a song. A mismatch is penalised. */
const VERSION_TAGS = [
  'live', 'remix', 'acoustic', 'instrumental', 'demo', 'karaoke',
  'cover', 'unplugged', 'orchestral', 'sped up', 'slowed', 'a cappella', 'acapella',
];

function fold(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '') // strip accents
    .replace(/[’'`]/g, '')
    .replace(/&/g, ' and ');
}

function clean(s: string): string {
  return s.replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
}

/** Version markers (live, remix, ...) found anywhere in a title. */
export function versionTags(title: string): Set<string> {
  const t = ` ${clean(fold(title))} `;
  return new Set(VERSION_TAGS.filter((tag) => t.includes(` ${tag} `)));
}

/**
 * Core title: lower-case, accent-free, without "(feat. X)", "[Explicit]",
 * "- Remastered 2011", "(Radio Edit)" and similar decorations.
 */
export function coreTitle(title: string): string {
  let t = fold(title);
  t = t.replace(/[([][^)\]]*[)\]]/g, ' '); // anything in brackets
  t = t.replace(/\s+-\s+.*$/, ' '); // " - Remastered 2011", " - Live at ..."
  t = t.replace(/\b(feat|ft|featuring)\b\.?.*$/, ' ');
  return clean(t);
}

/** First / main artist name: "A feat. B", "A & B", "A, B", "A x B" -> "a". */
export function primaryArtist(artist: string): string {
  const a = fold(artist).split(/\s*(?:,|;|\band\b|\bfeat\b\.?|\bft\b\.?|\bfeaturing\b|\bwith\b|\bx\b|\bvs\b\.?)\s*/)[0] ?? '';
  return clean(a);
}

function bigrams(s: string): Map<string, number> {
  const m = new Map<string, number>();
  const t = s.replace(/\s+/g, ' ');
  for (let i = 0; i < t.length - 1; i++) {
    const g = t.slice(i, i + 2);
    m.set(g, (m.get(g) ?? 0) + 1);
  }
  return m;
}

/** Sørensen–Dice similarity on character bigrams, 0..1. */
export function similarity(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const A = bigrams(a);
  const B = bigrams(b);
  let overlap = 0;
  for (const [g, n] of A) overlap += Math.min(n, B.get(g) ?? 0);
  return (2 * overlap) / (a.length - 1 + (b.length - 1));
}

export interface ScoredCandidate {
  track: TrackInfo;
  score: number; // 0..1
  titleScore: number;
  artistScore: number;
  durationDiffMs: number | null; // null when the Apple duration is unknown
}

export function scoreCandidate(song: AppleSong, track: TrackInfo): ScoredCandidate {
  const titleScore = similarity(coreTitle(song.title), coreTitle(track.title));

  const appleMain = primaryArtist(song.artist);
  const appleFull = clean(fold(song.artist));
  const spotifyNames = track.artists.length ? track.artists : [track.artist];
  let artistScore = similarity(appleFull, clean(fold(spotifyNames.join(' and '))));
  for (const name of spotifyNames) {
    artistScore = Math.max(artistScore, similarity(appleMain, clean(fold(name))));
  }

  let durationScore = 0.5; // unknown duration: neutral
  let durationDiffMs: number | null = null;
  if (song.durationMs > 0 && track.durationMs > 0) {
    durationDiffMs = Math.abs(song.durationMs - track.durationMs);
    const s = durationDiffMs / 1000;
    durationScore = s <= 2 ? 1 : s <= 5 ? 0.8 : s <= 10 ? 0.5 : s <= 30 ? 0.2 : 0;
  }

  // Penalise "live"/"remix"/... present on one side only.
  const a = versionTags(song.title);
  const b = versionTags(track.title);
  let versionMismatch = 0;
  for (const tag of new Set([...a, ...b])) if (a.has(tag) !== b.has(tag)) versionMismatch++;

  const score = Math.max(
    0,
    0.5 * titleScore + 0.3 * artistScore + 0.2 * durationScore - 0.25 * Math.min(versionMismatch, 2),
  );
  return { track, score, titleScore, artistScore, durationDiffMs };
}

export interface MatchResult {
  confident: boolean;
  best: ScoredCandidate | null;
  candidates: ScoredCandidate[]; // best first, max 6
}

/**
 * Rank Spotify search results for an Apple Music song. `confident` means we
 * can add it without asking; otherwise the UI shows "did you mean...?".
 */
export function rankCandidates(song: AppleSong, tracks: TrackInfo[]): MatchResult {
  const seen = new Set<string>();
  const scored = tracks
    .filter((t) => (seen.has(t.id) ? false : (seen.add(t.id), true)))
    .map((t) => scoreCandidate(song, t))
    .sort((x, y) => y.score - x.score);

  const best = scored[0] ?? null;
  let confident = false;
  if (best) {
    const sameRecording = versionTags(song.title).size === versionTags(best.track.title).size;
    const durationOk =
      best.durationDiffMs === null
        ? best.titleScore === 1 && best.artistScore >= 0.95 // no duration: require exact text
        : best.durationDiffMs <= 3000;
    confident = best.titleScore >= 0.9 && best.artistScore >= 0.8 && durationOk && sameRecording;
  }
  return { confident, best, candidates: scored.slice(0, 6) };
}

/** Cache key for a confirmed Apple -> Spotify match. */
export function matchKey(song: AppleSong): string {
  return `${coreTitle(song.title)}|${primaryArtist(song.artist)}|${Math.round(song.durationMs / 1000)}`;
}

/** Spotify search queries to try, most specific first. */
export function searchQueries(song: AppleSong): string[] {
  const title = coreTitle(song.title) || clean(fold(song.title));
  const artist = primaryArtist(song.artist);
  const strip = (s: string) => s.replace(/"/g, '');
  const qs = [`track:"${strip(title)}" artist:"${strip(artist)}"`, `${title} ${artist}`];
  return [...new Set(qs)];
}
