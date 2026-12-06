import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLrc, activeLineIndex, sadTracks, playableTracks, createShuffler } from '../public/js/music-core.js';

const SAMPLE = [
  '[ti:Test Title]',
  '[00:01.00]first line',
  '[00:04.5]second line',
  '[01:02.250][01:10]repeated line',
  '[00:20.00]',
  'not a timed line'
].join('\n');

test('parseLrc reads timestamps, fractions, and repeated stamps', () => {
  const lines = parseLrc(SAMPLE);
  assert.deepEqual(lines.map(l => Number(l.time.toFixed(3))), [1, 4.5, 62.25, 70, 20].sort((a, b) => a - b));
  assert.equal(lines.find(l => l.time === 62.25).text, 'repeated line');
  assert.equal(lines.find(l => l.time === 70).text, 'repeated line');
  assert.equal(lines.find(l => l.time === 20).text, '');
});

test('parseLrc ignores metadata and untimed text', () => {
  const lines = parseLrc('[ti:x]\n[ar:y]\nplain text');
  assert.equal(lines.length, 0);
});

test('activeLineIndex follows playback time exactly', () => {
  const lines = parseLrc(SAMPLE);
  assert.equal(activeLineIndex(lines, 0), -1);
  assert.equal(activeLineIndex(lines, 1), 0);
  assert.equal(activeLineIndex(lines, 4.49), 0);
  assert.equal(activeLineIndex(lines, 4.5), 1);
  assert.equal(activeLineIndex(lines, 999), lines.length - 1);
});

test('activeLineIndex applies a per-track offset', () => {
  const lines = parseLrc('[00:10.00]line');
  assert.equal(activeLineIndex(lines, 9), -1);
  assert.equal(activeLineIndex(lines, 9, 1.5), 0);
});

test('sadTracks keeps only sad, playable, titled tracks', () => {
  const list = sadTracks({
    tracks: [
      { title: 'A', mood: 'sad', src: '/a.mp3' },
      { title: 'B', mood: 'happy', src: '/b.mp3' },
      { title: 'C', mood: 'sad', src: '' },
      { title: '', mood: 'sad', src: '/d.mp3' },
      null
    ]
  });
  assert.deepEqual(list.map(t => t.title), ['A']);
  assert.deepEqual(sadTracks({}), []);
  assert.deepEqual(sadTracks(null), []);
});

test('shuffler plays every track before repeating and never repeats back to back', () => {
  const items = [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }];
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const s = createShuffler(items, rnd);
  for (let round = 0; round < 25; round++) {
    const batch = [];
    for (let i = 0; i < items.length; i++) batch.push(s.next().id);
    assert.equal(new Set(batch).size, items.length, `round ${round} repeated early: ${batch}`);
  }
  const seq = [];
  for (let i = 0; i < 200; i++) seq.push(s.next().id);
  for (let i = 1; i < seq.length; i++) assert.notEqual(seq[i], seq[i - 1]);
});

test('shuffler returns null for an empty list', () => {
  assert.equal(createShuffler([]).next(), null);
});


test('playableTracks accepts every genre when title, artist, and audio are present', () => {
  const tracks = playableTracks({ tracks: [
    { title: 'Afrobeats', artist: 'Artist A', mood: 'happy', src: '/a.mp3' },
    { title: 'Pop', artist: 'Artist B', mood: 'pop', src: '/b.mp3' },
    { title: 'Missing artist', mood: 'rock', src: '/c.mp3' },
    { title: 'No audio', artist: 'Artist D', src: '' }
  ] });
  assert.deepEqual(tracks.map(track => track.title), ['Afrobeats', 'Pop']);
});
