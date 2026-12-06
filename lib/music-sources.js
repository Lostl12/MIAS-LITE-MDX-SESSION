// Multi-genre music resolver. Finds songs, synced lyrics and playable audio links across genres.
import {
  parseLrc,
  normalizeText,
  artistMatches,
  titleMatches,
  seedKey,
  orderSeeds
} from '../public/js/music-core.js';

const NEXRAY = 'https://api.nexray.eu.cc';
const PREXZY = 'https://prexzyapis.com';
const LRCLIB = 'https://lrclib.net';
const REQUEST_TIMEOUT_MS = 12000;
const LYRICS_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_YOUTUBE_SECONDS = 15 * 60;

// Well-known sad songs. Every entry is a melancholy song; the API only decides where audio and lyrics come from.
export const ALL_SEEDS = [
  // Afrobeats & global hits
  { title: 'Calm Down', artist: 'Rema' }, { title: 'Last Last', artist: 'Burna Boy' },
  { title: 'Essence', artist: 'Wizkid' }, { title: 'Lonely At The Top', artist: 'Asake' },
  { title: 'Me & U', artist: 'Tems' }, { title: 'Peru', artist: 'Fireboy DML' },
  { title: 'Unavailable', artist: 'Davido' }, { title: 'Water', artist: 'Tyla' },
  { title: 'City Boys', artist: 'Burna Boy' },
  // Pop
  { title: 'Blinding Lights', artist: 'The Weeknd' }, { title: 'Starboy', artist: 'The Weeknd' },
  { title: 'Levitating', artist: 'Dua Lipa' }, { title: 'Cruel Summer', artist: 'Taylor Swift' },
  { title: 'Shape of You', artist: 'Ed Sheeran' }, { title: '24K Magic', artist: 'Bruno Mars' },
  { title: 'Vampire', artist: 'Olivia Rodrigo' }, { title: 'Flowers', artist: 'Miley Cyrus' },
  { title: 'As It Was', artist: 'Harry Styles' }, { title: 'Stay', artist: 'The Kid LAROI' },
  // Hip-hop & rap
  { title: "God's Plan", artist: 'Drake' }, { title: 'HUMBLE.', artist: 'Kendrick Lamar' },
  { title: 'Sicko Mode', artist: 'Travis Scott' }, { title: 'Circles', artist: 'Post Malone' },
  { title: 'Sunflower', artist: 'Post Malone' }, { title: 'Lucid Dreams', artist: 'Juice WRLD' },
  { title: 'Robbery', artist: 'Juice WRLD' }, { title: 'Lose Yourself', artist: 'Eminem' },
  { title: 'The Box', artist: 'Roddy Ricch' }, { title: 'All Girls Are the Same', artist: 'Juice WRLD' },
  { title: 'Wishing Well', artist: 'Juice WRLD' },
  // R&B
  { title: 'Kill Bill', artist: 'SZA' }, { title: 'Snooze', artist: 'SZA' },
  { title: 'Bad Habit', artist: 'Steve Lacy' }, { title: 'Best Part', artist: 'Daniel Caesar' },
  { title: 'Thinkin Bout You', artist: 'Frank Ocean' }, { title: 'Heartbreak Anniversary', artist: 'Giveon' },
  { title: 'Die For You', artist: 'The Weeknd' },
  // Rock & indie
  { title: 'Believer', artist: 'Imagine Dragons' }, { title: 'Viva La Vida', artist: 'Coldplay' },
  { title: 'Counting Stars', artist: 'OneRepublic' }, { title: 'Do I Wanna Know?', artist: 'Arctic Monkeys' },
  { title: 'Yellow', artist: 'Coldplay' },
  // Emotional picks
  { title: 'Helplessly', artist: 'Tatiana Manaois' }, { title: 'Speaking of Love', artist: 'Tatiana Manaois' },
  { title: 'Sad!', artist: 'XXXTENTACION' }, { title: 'Changes', artist: 'XXXTENTACION' },
  { title: 'Hope', artist: 'XXXTENTACION' }, { title: 'NUMB', artist: 'XXXTENTACION' },
  { title: 'ALONE, PART 3', artist: 'XXXTENTACION' }, { title: 'Dynasty', artist: 'MIIA' },
  { title: 'Lovely', artist: 'Billie Eilish' }, { title: 'Before You Go', artist: 'Lewis Capaldi' },
  { title: 'Someone You Loved', artist: 'Lewis Capaldi' }, { title: 'Arcade', artist: 'Duncan Laurence' },
  { title: 'Glimpse of Us', artist: 'Joji' }, { title: 'Heather', artist: 'Conan Gray' }
];

// Backwards-compatible export for older callers; new selection uses ALL_SEEDS.
export const SAD_SEEDS = ALL_SEEDS.filter(seed => [
  'Tatiana Manaois', 'XXXTENTACION', 'MIIA', 'Billie Eilish', 'Lewis Capaldi', 'Duncan Laurence', 'Joji', 'Conan Gray', 'Juice WRLD'
].includes(seed.artist));

let dynamicApiCache = { seeds: [], expires: 0 };

// Fetch current popular songs from Apple's public chart API. A one-hour in-memory cache
// avoids repeatedly querying the chart while still keeping the catalog fresh.
export async function fetchDynamicApiSeeds(fetchImpl = fetch) {
  if (dynamicApiCache.seeds.length && dynamicApiCache.expires > Date.now()) return dynamicApiCache.seeds;
  try {
    const res = await fetchImpl('https://itunes.apple.com/us/rss/topsongs/limit=50/json', {
      headers: { Accept: 'application/json', 'User-Agent': 'MIAS-LITE-MDX/1.0' },
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) return [];
    const data = await res.json();
    const entries = Array.isArray(data?.feed?.entry) ? data.feed.entry : [];
    const seeds = entries.map(entry => ({
      title: String(entry?.['im:name']?.label || '').replace(/\s\(.*?\)$/, '').replace(/\s-.*$/, '').trim(),
      artist: String(entry?.['im:artist']?.label || '').replace(/\sfeat\..*$/i, '').replace(/,.*/, '').trim()
    })).filter(seed => seed.title && seed.artist && seed.title.length < 80 && seed.artist.length < 80);
    if (seeds.length >= 5) {
      dynamicApiCache = { seeds, expires: Date.now() + 60 * 60 * 1000 };
      return seeds;
    }
  } catch {}
  return [];
}


// Overall and per-batch time limits so one slow provider cannot hold the visitor's player forever.
const SEARCH_BUDGET_MS = 60000;
const BATCH_BUDGET_MS = 30000;

const withTimeout = (promise, ms, message) => {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

const lyricsCache = new Map();
const spotifyLinkCache = new Map();

const enc = encodeURIComponent;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// One short retry for rate limits and server errors; anything else fails straight away so the next provider can run.
async function getJson(url, fetchImpl, retries = 1) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetchImpl(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'MIAS-LITE-MDX/1.0' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    if ((res.status === 429 || res.status >= 500) && attempt < retries) {
      await sleep(1500 * (attempt + 1));
      continue;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }
}

// ── Lyrics ────────────────────────────────────────────────────

// LRCLIB provides a public catalog of timestamped LRC lyrics.
async function lyricsFromLrclib(seed, f) {
  const d = await getJson(`${LRCLIB}/api/get?track_name=${enc(seed.title)}&artist_name=${enc(seed.artist)}`, f);
  if (!d || !titleMatches(d.trackName || d.name, seed.title) || !artistMatches(d.artistName, seed.artist)) return null;
  return { synced: d.syncedLyrics || '', plain: d.plainLyrics || '', duration: Number(d.duration) || 0, album: d.albumName || '', cover: '' };
}


async function lyricsFromNexray(seed, f) {
  const d = await getJson(`${NEXRAY}/search/lyrics?q=${enc(`${seed.title} ${seed.artist}`)}`, f);
  const r = d?.status ? d.result : null;
  const l = r && typeof r.lyrics === 'object' ? r.lyrics : null;
  if (!l || !titleMatches(l.track_name || l.name, seed.title) || !artistMatches(l.artist_name, seed.artist)) return null;
  return {
    synced: l.synced_lyrics || '',
    plain: l.plain_lyrics || '',
    duration: Number(l.duration) || 0,
    album: l.album_name || '',
    cover: r.thumbnail || ''
  };
}

async function lyricsFromPrexzy(seed, f) {
  const d = await getJson(`${PREXZY}/search/lyrics?title=${enc(seed.title)}&artist=${enc(seed.artist)}`, f);
  const l = d?.status ? d.data : null;
  if (!l || !titleMatches(l.title, seed.title) || !artistMatches(l.artist, seed.artist)) return null;
  return {
    synced: l.syncedLyrics || '',
    plain: l.lyrics || '',
    duration: Number(l.duration) || 0,
    album: l.album || '',
    cover: ''
  };
}

const LYRICS_PROVIDERS = [
  ['lrclib', lyricsFromLrclib],
  ['nexray', lyricsFromNexray],
  ['prexzy', lyricsFromPrexzy]
];

// Returns { lines, plain, synced, duration, album, cover, source } or null when no provider has the song.
export async function resolveLyrics(seed, fetchImpl = fetch) {
  const key = seedKey(seed);
  const cached = lyricsCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.value;

  let plainFallback = null;
  for (const [source, provider] of LYRICS_PROVIDERS) {
    try {
      const hit = await provider(seed, fetchImpl);
      if (!hit) continue;
      const lines = parseLrc(hit.synced);
      if (lines.length >= 4) {
        const value = { lines, plain: '', synced: true, duration: hit.duration, album: hit.album, cover: hit.cover, source };
        lyricsCache.set(key, { value, expires: Date.now() + LYRICS_TTL_MS });
        return value;
      }
      if (!plainFallback && hit.plain.trim()) {
        // Keep searching: a later provider may have synced timing. Plain text is last resort.
        plainFallback = { lines: [], plain: hit.plain, synced: false, duration: hit.duration, album: hit.album, cover: hit.cover, source };
      }
    } catch {
      // Try the next lyric provider.
    }
  }
  return plainFallback;
}

// ── Audio ─────────────────────────────────────────────────────

// NexRay search returns Spotify links for the song. The first link whose title and artist match wins.
async function spotifyLinkFor(seed, f) {
  const key = seedKey(seed);
  const cached = spotifyLinkCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.value;

  const d = await getJson(`${NEXRAY}/search/spotify?q=${enc(`${seed.title} ${seed.artist}`)}`, f);
  const list = d?.status && Array.isArray(d.result) ? d.result : [];
  for (const item of list) {
    const title = String(item.title || '');
    const songPart = title.includes(' - ') ? title.split(' - ').slice(1).join(' - ') : title;
    if (titleMatches(songPart, seed.title) && artistMatches(item.artist, seed.artist) && item.url) {
      const value = { url: item.url, cover: item.thumbnail || '' };
      spotifyLinkCache.set(key, { value, expires: Date.now() + LYRICS_TTL_MS });
      return value;
    }
  }
  throw new Error('no matching Spotify result');
}

// Route 1: Prexzy downloads the Spotify track.
async function audioViaPrexzySpotify(seed, link, f) {
  const d = await getJson(`${PREXZY}/download/spotify?url=${enc(link.url)}`, f);
  const x = d?.status ? d.data : null;
  if (!x?.download_url || !artistMatches(x.artist, seed.artist)) throw new Error('Prexzy Spotify download unavailable');
  return { src: x.download_url, duration: Math.round((Number(x.duration_ms) || 0) / 1000), cover: x.cover || '', source: 'prexzy-spotify' };
}

// Route 2: NexRay's Spotify downloader.
async function audioViaNexraySpotify(seed, link, f) {
  const d = await getJson(`${NEXRAY}/downloader/spotify?url=${enc(link.url)}`, f);
  const x = d?.status ? d.result : null;
  if (!x?.url || !/^https:\/\//.test(x.url)) throw new Error('NexRay Spotify download unavailable');
  return { src: x.url, duration: 0, cover: link.cover, source: 'nexray-spotify' };
}

// Route 3: find the song on YouTube and download its audio through Prexzy.
async function audioViaYoutube(seed, f) {
  const s = await getJson(`${PREXZY}/search/youtube?q=${enc(`${seed.title} ${seed.artist} official audio`)}`, f);
  const list = Array.isArray(s?.data) ? s.data : [];
  const wanted = normalizeText(seed.title);
  const hit = list.find(v => v?.link && normalizeText(v.title).includes(wanted));
  if (!hit) throw new Error('no YouTube result');
  const d = await getJson(`${PREXZY}/download/ytmp3?url=${enc(hit.link)}`, f);
  if (!d?.status || !d.download_url) throw new Error('YouTube audio unavailable');
  const seconds = Number(d.info?.duration) || 0;
  if (seconds > MAX_YOUTUBE_SECONDS) throw new Error('YouTube result too long');
  return { src: d.download_url, duration: seconds, cover: d.info?.thumbnail || '', source: 'prexzy-youtube' };
}

// Tries each audio route in order. The Spotify link search is shared by the first two routes.
export async function resolveAudio(seed, fetchImpl = fetch) {
  const errors = [];
  let link = null;
  try {
    link = await spotifyLinkFor(seed, fetchImpl);
  } catch (err) {
    errors.push(`spotify search: ${err.message}`);
  }

  const routes = [];
  if (link) {
    routes.push(() => audioViaPrexzySpotify(seed, link, fetchImpl));
    routes.push(() => audioViaNexraySpotify(seed, link, fetchImpl));
  }
  routes.push(() => audioViaYoutube(seed, fetchImpl));

  for (const route of routes) {
    try {
      return await route();
    } catch (err) {
      errors.push(err.message);
    }
  }
  const failure = new Error(`no audio for ${seed.title}: ${errors.join('; ')}`);
  failure.details = errors;
  throw failure;
}

// ── Track selection ───────────────────────────────────────────

export async function resolveTrack(seed, fetchImpl = fetch) {
  const [audio, lyrics] = await Promise.all([
    resolveAudio(seed, fetchImpl),
    resolveLyrics(seed, fetchImpl).catch(() => null)
  ]);
  return {
    title: seed.title,
    artist: seed.artist,
    album: lyrics?.album || '',
    cover: audio.cover || lyrics?.cover || '',
    src: audio.src,
    duration: audio.duration || lyrics?.duration || 0,
    lyrics: lyrics?.lines || [],
    plain: lyrics?.plain || '',
    synced: Boolean(lyrics?.synced),
    lyricsSource: lyrics?.source || null,
    audioSource: audio.source
  };
}

// Picks a sad song that is not in `exclude`. Two candidates run at once, so one slow provider does not stall playback.
export async function getNextTrack({
  exclude = [],
  seeds = null,
  fetchImpl = fetch,
  random = Math.random,
  maxCandidates = 8
} = {}) {
  const apiSeeds = seeds ? [] : await fetchDynamicApiSeeds(fetchImpl).catch(() => []);
  const pool = seeds || (apiSeeds.length ? [...apiSeeds, ...ALL_SEEDS] : ALL_SEEDS);
  const ordered = orderSeeds(pool, new Set(exclude), random).slice(0, maxCandidates);
  const failures = [];
  const deadline = Date.now() + SEARCH_BUDGET_MS;

  for (let i = 0; i < ordered.length && Date.now() < deadline; i += 2) {
    const batch = ordered.slice(i, i + 2);
    try {
      return await withTimeout(
        Promise.any(batch.map(seed => resolveTrack(seed, fetchImpl))),
        BATCH_BUDGET_MS,
        'provider batch timed out'
      );
    } catch (err) {
      const reasons = err?.errors ? err.errors.map(e => e.message) : [err.message];
      failures.push(...reasons);
    }
  }

  const error = new Error('No track could be loaded right now');
  error.details = failures;
  throw error;
}

export function clearMusicCache() {
  lyricsCache.clear();
  spotifyLinkCache.clear();
  dynamicApiCache = { seeds: [], expires: 0 };
}
