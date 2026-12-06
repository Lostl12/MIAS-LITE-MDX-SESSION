// Pure music helpers shared by the browser player and the test suite.

// Parses LRC text ("[mm:ss.xx] line") into a sorted array of { time, text }.
export function parseLrc(text = '') {
  const lines = [];
  const stampRe = /\[(\d{1,2}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;

  for (const raw of String(text).split(/\r?\n/)) {
    stampRe.lastIndex = 0;
    const stamps = [];
    let match;
    let end = 0;
    while ((match = stampRe.exec(raw))) {
      const minutes = Number(match[1]);
      const seconds = Number(match[2]);
      const fraction = match[3] ? Number(match[3].padEnd(3, '0')) / 1000 : 0;
      stamps.push(minutes * 60 + seconds + fraction);
      end = stampRe.lastIndex;
    }
    if (!stamps.length) continue;

    const content = raw.slice(end).trim();
    for (const time of stamps) lines.push({ time, text: content });
  }

  return lines.sort((a, b) => a.time - b.time);
}

// Index of the last line whose time has been reached, or -1 before the first line.
export function activeLineIndex(lines, currentTime, offset = 0) {
  const t = currentTime + offset;
  let lo = 0;
  let hi = lines.length - 1;
  let answer = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].time <= t) {
      answer = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return answer;
}

// All valid tracks with an audio source may play; mood is optional metadata, not a filter.
export function playableTracks(manifest) {
  const list = Array.isArray(manifest?.tracks) ? manifest.tracks : Array.isArray(manifest) ? manifest : [];
  return list.filter(t => t && typeof t.src === 'string' && t.src && t.title && t.artist);
}

// Backwards-compatible helper for legacy callers that still need a sad-only list.
export function sadTracks(manifest) {
  const list = Array.isArray(manifest?.tracks) ? manifest.tracks : Array.isArray(manifest) ? manifest : [];
  return list.filter(t => t && t.mood === 'sad' && typeof t.src === 'string' && t.src && t.title);
}

// Shuffle bag: every track plays once before any repeats, and the same track never plays twice in a row.
export function createShuffler(items, random = Math.random) {
  let queue = [];
  let last = null;

  const shuffle = (arr) => {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  };

  return {
    next() {
      if (!items.length) return null;
      if (!queue.length) {
        queue = shuffle([...items]);
        if (queue.length > 1 && queue[0] === last) {
          [queue[0], queue[queue.length - 1]] = [queue[queue.length - 1], queue[0]];
        }
      }
      last = queue.shift();
      return last;
    }
  };
}

// Lowercase letters and digits only, so "Hurt (2026 Mix)" and "hurt" compare equal.
export function normalizeText(value = '') {
  return String(value)
    .toLowerCase()
    .replace(/\(.*?\)|\[.*?\]/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// Titles may carry a suffix such as " - 2026 Remaster"; the base title is what must match.
export function titleMatches(found = '', expected = '') {
  const base = String(found).replace(/\s[-–]\s.*$/, '');
  const a = normalizeText(base);
  const e = normalizeText(expected);
  return Boolean(a) && a === e;
}

// True when a provider's artist name refers to the expected artist (ignores case, punctuation and "feat." credits).
export function artistMatches(found = '', expected = '') {
  const a = normalizeText(found);
  const e = normalizeText(expected);
  if (!a || !e) return false;
  if (a === e) return true;
  // Whole-word containment handles credits such as "Johnny Cash & June Carter".
  const shorter = Math.min(a.length, e.length);
  if (shorter < 4) return false;
  return ` ${a} `.includes(` ${e} `) || ` ${e} `.includes(` ${a} `);
}

// Used only when a lyric source has no timestamps: spreads the lines evenly across the song.
export function spreadPlainLyrics(text = '', duration = 0) {
  const lines = String(text).split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if (!lines.length) return [];
  const total = Number(duration) > 0 ? Number(duration) : lines.length * 4;
  const start = Math.min(6, total * 0.05);
  const step = Math.max(1.5, (total - start - 4) / lines.length);
  return lines.map((text, i) => ({ time: start + i * step, text }));
}

// Seed key used for "do not repeat" checks.
export function seedKey(seed) {
  return `${seed.title}|${seed.artist}`;
}

// Returns every seed in random order, with recently played seeds moved to the back.
export function orderSeeds(seeds, exclude = new Set(), random = Math.random) {
  const list = [...seeds];
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  const fresh = list.filter(s => !exclude.has(seedKey(s)));
  const stale = list.filter(s => exclude.has(seedKey(s)));
  return [...fresh, ...stale];
}
