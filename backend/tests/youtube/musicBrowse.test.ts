// Artist and album reads. Replies are hand-written fixtures; nothing contacts YouTube.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createYouTubeMusicClient } from '@/youtube/music';

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));
const ARTIST = 'UCfixtureartist000000000';
function fake(reply: unknown) {
  const requests: { url: string; body: any }[] = [];
  const fetch = (async (input: Request | URL | string, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    requests.push({ url: request.url, body: JSON.parse(await request.clone().text()) });
    return new Response(JSON.stringify(reply), { headers: { 'content-type': 'application/json' } });
  }) as typeof globalThis.fetch;
  return { client: createYouTubeMusicClient({ fetch }), requests };
}

describe('YouTube Music browse reads', () => {
  test('reads an artist with about, top songs and albums', async () => {
    const f = fake(fixture('music-artist'));
    const page = await f.client.artist(ARTIST, 'adult');
    expect(page).toMatchObject({ name: 'Mira Vale', about: 'A fixture artist.' });
    expect(page.songs.map((song) => [song.id, song.artist])).toEqual([['JuniperSong', 'Mira Vale'], ['WillowSong1', 'Mira Vale']]);
    expect(page.albums[0]).toEqual({ id: 'MPREb_fixture001', title: 'Small Seasons', year: '2024', explicit: false });
    expect(new URL(f.requests[0]!.url).hostname).toBe('music.youtube.com');
    expect(f.requests[0]!.body.browseId).toBe(ARTIST);
  });

  test('a child reader gets no explicit song, explicit album or about text', async () => {
    const page = await fake(fixture('music-artist')).client.artist(ARTIST);
    expect(page.about).toBeUndefined();
    expect(page.songs.map((song) => song.id)).toEqual(['JuniperSong']);
    expect(page.albums.map((album) => album.id)).toEqual(['MPREb_fixture001']);
    const album = await fake(fixture('music-album')).client.album('MPREb_fixture001');
    expect(album.tracks.map((track) => track.id)).toEqual(['JuniperSong']);
  });

  test('reads an album, filling artist and album on each track', async () => {
    const page = await fake(fixture('music-album')).client.album('MPREb_fixture001', 'adult');
    expect(page).toMatchObject({ title: 'Small Seasons', artist: 'Mira Vale', year: '2024' });
    expect(page.tracks[0]).toMatchObject({ id: 'JuniperSong', artist: 'Mira Vale', album: 'Small Seasons', duration: '3:42' });
  });

  test('refuses a bad id without sending, and refuses an unknown reply', async () => {
    const f = fake({});
    await expect(f.client.artist('nope')).rejects.toThrow();
    await expect(f.client.album('nope')).rejects.toThrow();
    expect(f.requests).toHaveLength(0);
    await expect(f.client.album('MPREb_fixture001', 'adult')).rejects.toThrow();
  });

  const queue = (names: string[]) => {
    const replies = names.map(fixture);
    const requests: any[] = [];
    const fetch = (async (input: Request | URL | string, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(String(input), init);
      requests.push(JSON.parse(await request.clone().text()));
      return new Response(JSON.stringify(replies.shift()), { headers: { 'content-type': 'application/json' } });
    }) as typeof globalThis.fetch;
    return { client: createYouTubeMusicClient({ fetch }), requests };
  };

  test('explore reads genre buttons, then the charts, following one playlist', async () => {
    const f = queue(['music-explore', 'music-genre', 'music-playlist']);
    const page = await f.client.explore('adult');
    expect(page.genres).toEqual([{ id: 'genreRockParams', title: 'Rock' }, { id: 'genreJazzParams', title: 'Jazz' }]);
    expect(page.songs.map((song) => song.id)).toEqual(['JuniperSong', 'WillowSong1']);
    expect(f.requests.map((body) => body.browseId)).toEqual(['FEmusic_moods_and_genres', 'FEmusic_charts', 'VLPLfixture001']);
  });

  test('a genre reads its first playlist, without explicit songs for a child', async () => {
    const f = queue(['music-genre', 'music-playlist']);
    const page = await f.client.genre('genreRockParams');
    expect(page.title).toBe('Rock');
    expect(page.songs.map((song) => song.id)).toEqual(['JuniperSong']);
    expect(f.requests[0]).toMatchObject({ browseId: 'FEmusic_moods_and_genres_category', params: 'genreRockParams' });
    expect(f.requests).toHaveLength(2);
  });
});
