import { describe, expect, it } from 'vitest';
import { coreTitle, matchKey, primaryArtist, rankCandidates, searchQueries } from '../src/match';
import type { AppleSong, TrackInfo } from '../src/types';

let n = 0;
function sp(title: string, artists: string[], durationMs: number): TrackInfo {
  const id = String(++n).padStart(22, 'x');
  return { uri: `spotify:track:${id}`, id, title, artist: artists.join(', '), artists, album: '', durationMs, imageUrl: null };
}

describe('normalisation', () => {
  it('strips decorations from titles', () => {
    expect(coreTitle('Bohemian Rhapsody - Remastered 2011')).toBe('bohemian rhapsody');
    expect(coreTitle('Señorita (feat. Someone) [Explicit]')).toBe('senorita');
    expect(coreTitle("Don't Stop Me Now")).toBe('dont stop me now');
    expect(coreTitle('Blinding Lights feat. X')).toBe('blinding lights');
  });
  it('finds the main artist', () => {
    expect(primaryArtist('Calvin Harris & Dua Lipa')).toBe('calvin harris');
    expect(primaryArtist('Beyoncé feat. JAY-Z')).toBe('beyonce');
    expect(primaryArtist('Simon, Garfunkel')).toBe('simon');
  });
});

describe('rankCandidates', () => {
  const apple: AppleSong = { title: 'Bohemian Rhapsody', artist: 'Queen', album: 'A Night at the Opera', durationMs: 354_320 };

  it('is confident about the obvious match even if Spotify adds "Remastered"', () => {
    const r = rankCandidates(apple, [
      sp('Bohemian Rhapsody - Live Aid', ['Queen'], 360_000),
      sp('Bohemian Rhapsody - Remastered 2011', ['Queen'], 354_947),
      sp('Bohemian Rhapsody', ['Pentatonix'], 300_000),
    ]);
    expect(r.confident).toBe(true);
    expect(r.best?.track.title).toBe('Bohemian Rhapsody - Remastered 2011');
  });

  it('asks when only a live version is found', () => {
    const r = rankCandidates(apple, [sp('Bohemian Rhapsody - Live at Wembley', ['Queen'], 357_000)]);
    expect(r.confident).toBe(false);
  });

  it('asks when the duration is far off', () => {
    const r = rankCandidates(apple, [sp('Bohemian Rhapsody', ['Queen'], 200_000)]);
    expect(r.confident).toBe(false);
    expect(r.best).not.toBeNull();
  });

  it('asks when the artist differs (cover)', () => {
    const r = rankCandidates(apple, [sp('Bohemian Rhapsody', ['The Muppets'], 354_000)]);
    expect(r.confident).toBe(false);
  });

  it('handles featured artists listed differently', () => {
    const song: AppleSong = { title: 'One Kiss', artist: 'Calvin Harris & Dua Lipa', album: '', durationMs: 214_847 };
    const r = rankCandidates(song, [sp('One Kiss (with Dua Lipa)', ['Calvin Harris', 'Dua Lipa'], 214_846)]);
    expect(r.confident).toBe(true);
  });

  it('without a duration, needs exact text', () => {
    const song = { ...apple, durationMs: 0 };
    expect(rankCandidates(song, [sp('Bohemian Rhapsody', ['Queen'], 354_000)]).confident).toBe(true);
    expect(rankCandidates(song, [sp('Bohemian Rhapsodies', ['Queen'], 354_000)]).confident).toBe(false);
  });

  it('returns nothing for no results', () => {
    expect(rankCandidates(apple, [])).toEqual({ confident: false, best: null, candidates: [] });
  });
});

describe('keys and queries', () => {
  it('builds stable cache keys', () => {
    expect(matchKey({ title: 'Song (Remastered)', artist: 'A & B', album: 'x', durationMs: 180_400 })).toBe('song|a|180');
  });
  it('uses field filters first, then a plain query', () => {
    expect(searchQueries({ title: 'Hey "Jude"', artist: 'The Beatles', album: '', durationMs: 0 })).toEqual([
      'track:"hey jude" artist:"the beatles"',
      'hey jude the beatles',
    ]);
  });
});
