// Client-side CacheStorage, persistent storage & network-adaptive caching for songs and lyrics
const AUDIO_CACHE_NAME = 'mias-music-v2';
const TRACKS_STORAGE_KEY = 'mias_tracks_cache_v2';
const MAX_PERSISTENT_TRACKS = 12;

export function getConnectionInfo() {
  const nav = typeof navigator !== 'undefined' ? navigator : null;
  const conn = nav?.connection || nav?.mozConnection || nav?.webkitConnection;
  if (!conn) {
    return { type: '4g', downlink: 10, isSlow: false, saveData: false };
  }
  const effectiveType = String(conn.effectiveType || '4g').toLowerCase();
  const downlink = Number(conn.downlink) || 10;
  const isSlow = effectiveType === '2g' || effectiveType === 'slow-2g' || (effectiveType === '3g' && downlink < 1.2) || Boolean(conn.saveData);
  return {
    type: effectiveType,
    downlink,
    isSlow,
    saveData: Boolean(conn.saveData)
  };
}

export function preloadCoverImage(url, timeoutMs = 4000) {
  if (!url || typeof Image === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    let resolved = false;
    const finish = () => {
      if (!resolved) {
        resolved = true;
        resolve(url);
      }
    };
    const img = new Image();
    img.onload = finish;
    img.onerror = finish;
    img.src = url;
    if (img.complete) return finish();
    setTimeout(finish, timeoutMs);
  });
}

export class MusicCacheManager {
  constructor() {
    this.audioBlobs = new Map(); // memory fallback { url: blobUrl }
    this.lyricsStore = new Map(); // memory fallback { key: text/json }
    this.preloadedQueue = []; // array of resolved track objects ready to play
    this.isPreloadingNext = false;
  }

  get hasCacheApi() {
    return typeof caches !== 'undefined' && typeof caches.open === 'function';
  }

  // Generate cache key for a track's lyrics
  lyricsKey(track) {
    const t = String(track?.title || '').trim().toLowerCase();
    const a = String(track?.artist || '').trim().toLowerCase();
    return `${t}|${a}`;
  }

  // Persistent storage for tracks to boost instant replay and offline/poor network resiliency
  listSavedTracks() {
    if (typeof localStorage === 'undefined') return [];
    try {
      const raw = localStorage.getItem(TRACKS_STORAGE_KEY);
      if (!raw) return [];
      const list = JSON.parse(raw);
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  saveTrack(track) {
    if (!track || !track.title || !track.src) return;
    if (typeof localStorage === 'undefined') return;
    try {
      const existing = this.listSavedTracks();
      const key = this.lyricsKey(track);
      const filtered = existing.filter(t => this.lyricsKey(t) !== key);
      const entry = {
        title: track.title,
        artist: track.artist || '',
        album: track.album || '',
        cover: track.cover || '',
        src: track.src,
        duration: track.duration || 0,
        lyrics: Array.isArray(track.lyrics) ? track.lyrics : [],
        plain: track.plain || '',
        synced: Boolean(track.synced),
        cachedAt: Date.now()
      };
      filtered.unshift(entry);
      localStorage.setItem(TRACKS_STORAGE_KEY, JSON.stringify(filtered.slice(0, MAX_PERSISTENT_TRACKS)));
    } catch {}
  }

  getCachedTrack(excludeKeys = new Set()) {
    const list = this.listSavedTracks();
    for (const track of list) {
      const key = `${track.title}|${track.artist || ''}`;
      if (!excludeKeys.has(key) && track.src && track.title) {
        return track;
      }
    }
    return list[0] || null;
  }

  // Pre-fetch and cache an audio URL (via CacheStorage with fallback to Blob URL)
  async cacheAudio(url) {
    if (!url) return null;
    const cacheKey = url;

    // 1. Check in-memory object URL cache first
    if (this.audioBlobs.has(cacheKey)) {
      return this.audioBlobs.get(cacheKey);
    }

    // 2. Check browser CacheStorage for offline instant replay
    if (this.hasCacheApi) {
      try {
        const cache = await caches.open(AUDIO_CACHE_NAME);
        const match = await cache.match(cacheKey);
        if (match) {
          const blob = await match.blob();
          if (blob && blob.size > 500) {
            const blobUrl = URL.createObjectURL(blob);
            this.audioBlobs.set(cacheKey, blobUrl);
            return blobUrl;
          }
        }
      } catch {}
    }

    // 3. Download audio data as Blob directly or via CORS-friendly proxy
    const candidates = [
      url,
      `/api/music/proxy?url=${encodeURIComponent(url)}`
    ];

    for (const fetchUrl of candidates) {
      try {
        const res = await fetch(fetchUrl, {
          headers: { 'Accept': 'audio/*,*/*;q=0.9' },
          signal: AbortSignal.timeout(22000)
        });
        if (res.ok) {
          const blob = await res.blob();
          if (blob && blob.size > 500) {
            if (this.hasCacheApi) {
              try {
                const cache = await caches.open(AUDIO_CACHE_NAME);
                await cache.put(cacheKey, new Response(blob, {
                  headers: { 'Content-Type': blob.type || 'audio/mpeg' }
                }));
              } catch {}
            }
            const blobUrl = URL.createObjectURL(blob);
            this.audioBlobs.set(cacheKey, blobUrl);
            return blobUrl;
          }
        }
      } catch {}
    }

    return url; // Fallback if network blocked
  }

  // Pre-fetch and cache lyrics (LRC or text)
  async cacheLyrics(track) {
    if (!track) return null;
    const key = this.lyricsKey(track);

    if (Array.isArray(track.lyrics) && track.lyrics.length > 0) {
      this.lyricsStore.set(key, track.lyrics);
      return track.lyrics;
    }

    if (track.lrc) {
      try {
        if (this.lyricsStore.has(key)) return this.lyricsStore.get(key);
        const res = await fetch(track.lrc);
        if (res.ok) {
          const text = await res.text();
          this.lyricsStore.set(key, text);
          return text;
        }
      } catch {}
    }

    if (track.plain) {
      this.lyricsStore.set(key, track.plain);
      return track.plain;
    }

    return null;
  }

  // Full prep of a track: download audio and lyrics into cache
  async prepareTrack(track) {
    if (!track) return null;
    try {
      // Always download full audio into Blob/CacheStorage during preloading so it never stalls or cracks
      const audioPromise = this.cacheAudio(track.src);

      const [cachedSrc, cachedLrc] = await Promise.allSettled([
        audioPromise,
        this.cacheLyrics(track)
      ]);
      const prepared = { ...track };
      if (cachedSrc.status === 'fulfilled' && cachedSrc.value) {
        prepared.playbackSrc = cachedSrc.value;
      } else {
        prepared.playbackSrc = track.src;
      }

      if (cachedLrc.status === 'fulfilled' && cachedLrc.value) {
        if (typeof cachedLrc.value === 'string') {
          prepared.rawLrc = cachedLrc.value;
        } else if (Array.isArray(cachedLrc.value)) {
          prepared.lyrics = cachedLrc.value;
        }
      }
      return prepared;
    } catch {
      return { ...track, playbackSrc: track.src };
    }
  }

  // Queue management
  enqueue(preparedTrack) {
    if (preparedTrack) this.preloadedQueue.push(preparedTrack);
  }

  dequeue() {
    return this.preloadedQueue.shift() || null;
  }

  queueLength() {
    return this.preloadedQueue.length;
  }
}
