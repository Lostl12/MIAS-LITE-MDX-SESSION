import test from 'node:test';
import assert from 'node:assert/strict';
import { MusicCacheManager, getConnectionInfo, preloadCoverImage } from '../public/js/music-cache.js';

test('MusicCacheManager initializes with empty queue and stores', () => {
  const manager = new MusicCacheManager();
  assert.equal(manager.queueLength(), 0);
  assert.equal(manager.dequeue(), null);
});

test('lyricsKey normalizes title and artist cleanly', () => {
  const manager = new MusicCacheManager();
  const key = manager.lyricsKey({ title: ' Hurt ', artist: ' Johnny Cash ' });
  assert.equal(key, 'hurt|johnny cash');
});

test('prepareTrack retains metadata and handles offline or mocked fetch', async () => {
  const manager = new MusicCacheManager();
  const track = {
    title: 'Test Song',
    artist: 'Test Artist',
    src: 'https://example.com/audio.mp3',
    lyrics: [{ time: 1.0, text: 'Hello' }]
  };
  const prepared = await manager.prepareTrack(track);
  assert.equal(prepared.title, 'Test Song');
  assert.equal(prepared.artist, 'Test Artist');
  assert.ok(prepared.playbackSrc);
  manager.enqueue(prepared);
  assert.equal(manager.queueLength(), 1);
  const out = manager.dequeue();
  assert.equal(out.title, 'Test Song');
  assert.equal(manager.queueLength(), 0);
});

test('getConnectionInfo returns reasonable defaults when navigator is absent or mock', () => {
  const info = getConnectionInfo();
  assert.ok(typeof info.isSlow === 'boolean');
  assert.ok(typeof info.type === 'string');
});

test('preloadCoverImage resolves gracefully without Image constructor', async () => {
  const res = await preloadCoverImage('https://example.com/cover.jpg', 50);
  assert.equal(res, null);
});

test('persistent storage saveTrack and getCachedTrack lifecycle', () => {
  // Mock localStorage for test environment
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => store.get(k) || null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k)
  };

  const manager = new MusicCacheManager();
  const sample = {
    title: 'Lucid Dreams',
    artist: 'Juice WRLD',
    src: 'https://example.com/lucid.mp3',
    cover: 'https://example.com/lucid.jpg',
    lyrics: [{ time: 5, text: 'I still see your shadows' }]
  };

  manager.saveTrack(sample);
  const fetched = manager.getCachedTrack();
  assert.ok(fetched);
  assert.equal(fetched.title, 'Lucid Dreams');
  assert.equal(fetched.artist, 'Juice WRLD');
  assert.equal(fetched.cover, 'https://example.com/lucid.jpg');

  delete globalThis.localStorage;
});
