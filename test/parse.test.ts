import { describe, expect, it } from 'vitest';
import { parseDuration, parseImportPayload, parseMusicLink } from '../src/parse';

describe('parseDuration', () => {
  it.each([
    [225, 225_000],
    [225.4, 225_400],
    ['225', 225_000],
    ['3:45', 225_000],
    ['1:02:03', 3_723_000],
    ['3 min 45 sec', 225_000],
    ['3m 45s', 225_000],
    ['PT3M45S', 225_000],
    [225_000, 225_000], // already ms
    ['', 0],
    [null, 0],
    ['soon', 0],
  ])('%s -> %s', (input, ms) => {
    expect(parseDuration(input)).toBe(ms);
  });
});

describe('parseImportPayload', () => {
  it('reads the normal Shortcut shape', () => {
    const p = parseImportPayload(
      JSON.stringify({ name: 'Road trip', tracks: [{ Title: 'Song A', Artist: 'X', Album: 'Al', Duration: 200.5 }] }),
    );
    expect(p).toEqual({ name: 'Road trip', songs: [{ title: 'Song A', artist: 'X', album: 'Al', durationMs: 200_500 }] });
  });

  it('accepts dictionaries that Shortcuts turned into JSON strings', () => {
    const p = parseImportPayload({ name: 'P', tracks: ['{"title":"A","artist":"B","duration":"3:00"}'] });
    expect(p.songs[0]).toEqual({ title: 'A', artist: 'B', album: '', durationMs: 180_000 });
  });

  it('accepts the text fallback "Title ||| Artist ||| Album ||| Duration"', () => {
    const p = parseImportPayload({ name: 'P', tracks: 'A ||| B ||| C ||| 3:00\nD ||| E ||| F ||| 61\n\n' });
    expect(p.songs).toEqual([
      { title: 'A', artist: 'B', album: 'C', durationMs: 180_000 },
      { title: 'D', artist: 'E', album: 'F', durationMs: 61_000 },
    ]);
  });

  it('accepts "Album Name" style keys and nested songs', () => {
    const p = parseImportPayload({ playlist: 'P', songs: [{ name: 'A', 'Album Name': 'C', artist: ['B1', 'B2'] }] });
    expect(p.songs[0]).toEqual({ title: 'A', artist: 'B1, B2', album: 'C', durationMs: 0 });
  });

  it('rejects bad payloads with a helpful message', () => {
    expect(() => parseImportPayload('nope')).toThrow(/not JSON/);
    expect(() => parseImportPayload({ tracks: [{ title: 'A' }] })).toThrow(/name/);
    expect(() => parseImportPayload({ name: 'P', tracks: [] })).toThrow(/No songs/);
  });
});

describe('parseMusicLink', () => {
  it('reads Apple Music song links', () => {
    expect(parseMusicLink('https://music.apple.com/us/album/bohemian-rhapsody/1440806041?i=1440806768')).toEqual({
      kind: 'apple-song',
      id: '1440806768',
      country: 'us',
    });
    expect(parseMusicLink('Check this out https://music.apple.com/fi/song/some-song/1234567890')).toEqual({
      kind: 'apple-song',
      id: '1234567890',
      country: 'fi',
    });
  });
  it('reads album and playlist links', () => {
    expect(parseMusicLink('https://music.apple.com/gb/album/a-night-at-the-opera/1440806041')).toEqual({
      kind: 'apple-album',
      id: '1440806041',
      country: 'gb',
    });
    expect(parseMusicLink('https://music.apple.com/us/playlist/todays-hits/pl.f4d106fed2bd41149aaacabb233eb5eb')).toEqual({
      kind: 'apple-playlist',
    });
  });
  it('reads Spotify track links', () => {
    expect(parseMusicLink('https://open.spotify.com/track/4u7EnebtmKWzUH433cf5Qv?si=abc')).toEqual({
      kind: 'spotify-track',
      id: '4u7EnebtmKWzUH433cf5Qv',
    });
    expect(parseMusicLink('https://open.spotify.com/intl-de/track/4u7EnebtmKWzUH433cf5Qv')).toMatchObject({ id: '4u7EnebtmKWzUH433cf5Qv' });
  });
  it('ignores everything else', () => {
    expect(parseMusicLink('hello')).toBeNull();
    expect(parseMusicLink('https://example.com/song/1')).toBeNull();
  });
});
