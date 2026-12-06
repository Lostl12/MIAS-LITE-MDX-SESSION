import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveTrack, resolveLyrics, getNextTrack, clearMusicCache } from '../lib/music-sources.js';
import { artistMatches, titleMatches, spreadPlainLyrics, orderSeeds } from '../public/js/music-core.js';

const SEED = { title: 'Hurt', artist: 'Johnny Cash' };
const SYNCED = Array.from({ length: 6 }, (_, i) => `[00:${String(10 + i * 5).padStart(2, '0')}.00] line ${i + 1}`).join('\n');

// Builds a fake fetch. `routes` maps a URL substring to a handler returning { status, body } or throwing.
function mockFetch(routes, calls = []) {
  return async (url) => {
    calls.push(url);
    const match = Object.keys(routes).find(key => url.includes(key));
    if (!match) return { ok: false, status: 404, json: async () => ({}) };
    const out = await routes[match](url);
    return { ok: out.status < 400, status: out.status, json: async () => out.body };
  };
}

const ok = (body) => ({ status: 200, body });
const nexrayLyrics = ok({ status: true, result: { thumbnail: 'https://img/x.jpg', lyrics: { track_name: 'Hurt', artist_name: 'Johnny Cash', album_name: 'American IV', duration: 217, synced_lyrics: SYNCED, plain_lyrics: '' } } });
const nexraySearch = ok({ status: true, result: [{ title: 'Johnny Cash - Hurt', artist: 'Johnny Cash', url: 'https://open.spotify.com/track/abc', thumbnail: 'https://img/t.jpg' }] });
const prexzyDownload = ok({ status: true, data: { title: 'Hurt', artist: 'Johnny Cash', duration_ms: 217000, cover: 'https://img/c.jpg', download_url: 'https://cdn.example/hurt.mp3' } });

test('uses NexRay lyrics and Prexzy Spotify audio on the happy path', async () => {
  clearMusicCache();
  const calls = [];
  const f = mockFetch({
    'nexray.eu.cc/search/lyrics': () => nexrayLyrics,
    'nexray.eu.cc/search/spotify': () => nexraySearch,
    'prexzyapis.com/download/spotify': () => prexzyDownload
  }, calls);
  const t = await resolveTrack(SEED, f);
  assert.equal(t.src, 'https://cdn.example/hurt.mp3');
  assert.equal(t.audioSource, 'prexzy-spotify');
  assert.equal(t.synced, true);
  assert.equal(t.lyrics.length, 6);
  assert.equal(t.lyrics[0].text, 'line 1');
  assert.equal(t.duration, 217);
});

test('falls back to Prexzy lyrics when NexRay has no matching song', async () => {
  clearMusicCache();
  const f = mockFetch({
    'nexray.eu.cc/search/lyrics': () => ok({ status: true, result: { lyrics: '-' } }),
    'prexzyapis.com/search/lyrics': () => ok({ status: true, data: { title: 'Hurt', artist: 'Johnny Cash', syncedLyrics: SYNCED, lyrics: '' } }),
    'nexray.eu.cc/search/spotify': () => nexraySearch,
    'prexzyapis.com/download/spotify': () => prexzyDownload
  });
  const t = await resolveTrack(SEED, f);
  assert.equal(t.lyricsSource, 'prexzy');
  assert.equal(t.synced, true);
});

test('rejects a lyric match from a different artist', async () => {
  clearMusicCache();
  const f = mockFetch({
    'nexray.eu.cc/search/lyrics': () => ok({ status: true, result: { lyrics: { track_name: 'Hurt Me', artist_name: 'Hurt People Hurt People', synced_lyrics: SYNCED } } }),
    'prexzyapis.com/search/lyrics': () => ok({ status: true, data: { title: 'Hurt Me', artist: 'Hurt People Hurt People', syncedLyrics: SYNCED } })
  });
  assert.equal(await resolveLyrics(SEED, f), null);
});

test('falls back to NexRay downloader when Prexzy download fails', async () => {
  clearMusicCache();
  const f = mockFetch({
    'nexray.eu.cc/search/lyrics': () => nexrayLyrics,
    'nexray.eu.cc/search/spotify': () => nexraySearch,
    'prexzyapis.com/download/spotify': () => ok({ status: false }),
    'nexray.eu.cc/downloader/spotify': () => ok({ status: true, result: { url: 'https://cdn.example/nexray.mp3' } })
  });
  const t = await resolveTrack(SEED, f);
  assert.equal(t.audioSource, 'nexray-spotify');
  assert.equal(t.src, 'https://cdn.example/nexray.mp3');
});

test('falls back to YouTube when Spotify search is rate limited', async () => {
  clearMusicCache();
  const f = mockFetch({
    'nexray.eu.cc/search/lyrics': () => nexrayLyrics,
    'nexray.eu.cc/search/spotify': () => ({ status: 429, body: {} }),
    'prexzyapis.com/search/youtube': () => ok({ status: true, data: [{ title: 'Johnny Cash - Hurt', link: 'https://youtube.com/watch?v=1' }] }),
    'prexzyapis.com/download/ytmp3': () => ok({ status: true, download_url: 'https://cdn.example/yt.m4a', info: { duration: 230 } })
  });
  const t = await resolveTrack(SEED, f);
  assert.equal(t.audioSource, 'prexzy-youtube');
});

test('still plays a track without lyrics when only audio is found', async () => {
  clearMusicCache();
  const f = mockFetch({
    'nexray.eu.cc/search/lyrics': () => ok({ status: false }),
    'prexzyapis.com/search/lyrics': () => ok({ status: false }),
    'nexray.eu.cc/search/spotify': () => nexraySearch,
    'prexzyapis.com/download/spotify': () => prexzyDownload
  });
  const t = await resolveTrack(SEED, f);
  assert.equal(t.lyrics.length, 0);
  assert.equal(t.src, 'https://cdn.example/hurt.mp3');
});

test('throws with a readable reason when every audio route fails', async () => {
  clearMusicCache();
  const f = mockFetch({});
  await assert.rejects(() => resolveTrack(SEED, f), /no audio for Hurt/);
});

test('getNextTrack skips recently played songs and moves on when one fails', async () => {
  clearMusicCache();
  const seeds = [{ title: 'Hurt', artist: 'Johnny Cash' }, { title: 'Fix You', artist: 'Coldplay' }, { title: 'Creep', artist: 'Radiohead' }];
  const f = mockFetch({
    'nexray.eu.cc/search/lyrics': (url) => url.includes('Coldplay') ? ok({ status: false }) : nexrayLyrics,
    'nexray.eu.cc/search/spotify': (url) => url.includes('Radiohead') ? ok({ status: true, result: [{ title: 'Radiohead - Creep', artist: 'Radiohead', url: 'https://open.spotify.com/track/r' }] }) : nexraySearch,
    'prexzyapis.com/download/spotify': (url) => ok({ status: true, data: { title: 'Creep', artist: 'Radiohead', download_url: 'https://cdn.example/creep.mp3' } })
  });
  const track = await getNextTrack({ exclude: ['Hurt|Johnny Cash'], seeds, fetchImpl: f, random: () => 0 });
  assert.notEqual(track.title, 'Hurt');
});

test('getNextTrack reports a clear error when nothing can load', async () => {
  clearMusicCache();
  await assert.rejects(
    () => getNextTrack({ seeds: [SEED], fetchImpl: mockFetch({}) }),
    /No track could be loaded right now/
  );
});

test('artist and title matching ignore credits, suffixes and look-alike names', () => {
  assert.equal(artistMatches('Johnny Cash & June Carter', 'Johnny Cash'), true);
  assert.equal(artistMatches('Hurt People Hurt People', 'Johnny Cash'), false);
  assert.equal(titleMatches('Hurt - 2026 Remaster', 'Hurt'), true);
  assert.equal(titleMatches('Hurt Me', 'Hurt'), false);
});

test('spreadPlainLyrics places every line inside the song length', () => {
  const lines = spreadPlainLyrics('one\ntwo\nthree', 60);
  assert.equal(lines.length, 3);
  assert.ok(lines[0].time >= 0 && lines[2].time < 60);
  assert.ok(lines[1].time > lines[0].time);
});

test('orderSeeds puts recently played songs last', () => {
  const seeds = [{ title: 'A', artist: 'x' }, { title: 'B', artist: 'y' }];
  const ordered = orderSeeds(seeds, new Set(['A|x']), () => 0.1);
  assert.equal(ordered[ordered.length - 1].title, 'A');
});


test('prefers LRCLIB synced lyrics for a non-sad multi-genre song', async () => {
  clearMusicCache();
  const calls = [];
  const lrclib = ok({ trackName: 'Calm Down', artistName: 'Rema', albumName: 'Rave & Roses', duration: 239, syncedLyrics: SYNCED, plainLyrics: '' });
  const f = mockFetch({ 'lrclib.net/api/get': () => lrclib }, calls);
  const lyrics = await resolveLyrics({ title: 'Calm Down', artist: 'Rema' }, f);
  assert.equal(lyrics.synced, true);
  assert.equal(lyrics.source, 'lrclib');
  assert.equal(lyrics.lines.length, 6);
  assert.ok(calls[0].includes('track_name=Calm%20Down'));
});

test('fetches current chart songs and normalizes them into multi-genre seeds', async () => {
  clearMusicCache();
  const { fetchDynamicApiSeeds } = await import('../lib/music-sources.js');
  const chart = { feed: { entry: [
    { 'im:name': { label: 'Chart Hit' }, 'im:artist': { label: 'Artist One' } },
    { 'im:name': { label: 'Afrobeats Song' }, 'im:artist': { label: 'Artist Two' } },
    { 'im:name': { label: 'Pop Song' }, 'im:artist': { label: 'Artist Three' } },
    { 'im:name': { label: 'R&B Song' }, 'im:artist': { label: 'Artist Four' } },
    { 'im:name': { label: 'Rock Song' }, 'im:artist': { label: 'Artist Five' } }
  ] } };
  const seeds = await fetchDynamicApiSeeds(async (url) => {
    assert.ok(url.includes('itunes.apple.com/us/rss/topsongs'));
    return { ok: true, status: 200, json: async () => chart };
  });
  assert.deepEqual(seeds.slice(0, 2), [
    { title: 'Chart Hit', artist: 'Artist One' },
    { title: 'Afrobeats Song', artist: 'Artist Two' }
  ]);
});


test('continues to later providers to prefer synced lyrics over plain lyrics', async () => {
  clearMusicCache();
  const f = mockFetch({
    'lrclib.net/api/get': () => ok({ trackName: 'Hurt', artistName: 'Johnny Cash', plainLyrics: 'plain only', syncedLyrics: '' }),
    'nexray.eu.cc/search/lyrics': () => nexrayLyrics
  });
  const lyrics = await resolveLyrics(SEED, f);
  assert.equal(lyrics.synced, true);
  assert.equal(lyrics.source, 'nexray');
});
