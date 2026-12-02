/**
 * Client-side API utilities with in-memory SWR caching and request deduplication.
 *
 * Navigating across routes (e.g. Home → Maps / Calendar / Spotify / Now) or
 * hovering a nav link reuses cached or in-flight responses immediately so pages
 * render in 0ms instead of flashing full-screen loading spinners on every click.
 */

interface CacheEntry {
  data: unknown;
  fetchedAt: number;
}

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<unknown>>();

const DEFAULT_TTL_MS = 60_000;
const ROUTE_TTL_MS: Record<string, number> = {
  '/api/travel/data': 300_000,
  '/api/youtube/data': 300_000,
  '/api/overview/stats': 60_000,
  '/api/home/recent-events': 60_000,
  '/api/spotify/data': 60_000,
  '/api/spotify/recent': 60_000,
  '/api/spotify/summary': 60_000,
  '/api/google/calendar': 60_000,
  '/api/now/timeline': 15_000,
  '/api/system/health': 30_000,
  '/api/spotify/current': 0,
};

async function rawFetch<T>(endpoint: string): Promise<T> {
  const response = await fetch(endpoint);
  if (!response.ok) {
    throw new Error(`API error: ${response.statusText}`);
  }
  return response.json() as Promise<T>;
}

/** Synchronously return any cached value for `endpoint` (even if stale) for 0ms initial paint. */
export function peekCache<T>(endpoint: string): T | null {
  const entry = cache.get(endpoint);
  return entry ? (entry.data as T) : null;
}

/** Drop a cached entry (e.g. after an owner mutation). */
export function invalidateCache(endpoint: string): void {
  cache.delete(endpoint);
}

async function fetchAPI<T>(
  endpoint: string,
  options: { force?: boolean; ttlMs?: number } = {}
): Promise<T> {
  const ttlMs = options.ttlMs ?? ROUTE_TTL_MS[endpoint] ?? DEFAULT_TTL_MS;

  if (ttlMs === 0) {
    return rawFetch<T>(endpoint);
  }

  const existing = cache.get(endpoint);
  const now = Date.now();
  const isFresh = existing !== undefined && now - existing.fetchedAt < ttlMs;

  if (!options.force && isFresh) {
    return existing.data as T;
  }

  // Deduplicate concurrent requests (e.g. hover-prefetch + click mount).
  let pending = inFlight.get(endpoint) as Promise<T> | undefined;
  if (!pending) {
    pending = rawFetch<T>(endpoint)
      .then((data) => {
        cache.set(endpoint, { data, fetchedAt: Date.now() });
        return data;
      })
      .finally(() => {
        inFlight.delete(endpoint);
      });
    inFlight.set(endpoint, pending);
  }

  // If we have a stale entry and caller did not force a fresh wait, return
  // the stale value immediately while `pending` refreshes the cache in the background.
  if (!options.force && existing !== undefined) {
    pending.catch(() => {});
    return existing.data as T;
  }

  return pending;
}

export const overviewAPI = {
  getStats: () => fetchAPI('/api/overview/stats'),
  peekStats: <T = unknown>() => peekCache<T>('/api/overview/stats'),
};

export const homeAPI = {
  getRecentEvents: () => fetchAPI('/api/home/recent-events'),
  peekRecentEvents: <T = unknown>() => peekCache<T>('/api/home/recent-events'),
};

export const spotifyAPI = {
  getData: () => fetchAPI('/api/spotify/data'),
  peekData: <T = unknown>() => peekCache<T>('/api/spotify/data'),
  getRecent: () => fetchAPI('/api/spotify/recent'),
  peekRecent: <T = unknown>() => peekCache<T>('/api/spotify/recent'),
  getSummary: () => fetchAPI('/api/spotify/summary'),
  getCurrent: () => fetchAPI('/api/spotify/current', { ttlMs: 0 }),
};

export interface TripLabelBody {
  trip_key: string;
  label: 'confirm' | 'reject' | 'edit';
  edited_title?: string;
  edited_destination?: string;
  edited_trip_type?: string;
  note?: string;
}

export const travelAPI = {
  getData: () => fetchAPI('/api/travel/data'),
  peekData: <T = unknown>() => peekCache<T>('/api/travel/data'),
  /** Owner-only: write a confirm/reject/edit label. Throws on non-2xx. */
  postTripLabel: async (token: string, body: TripLabelBody) => {
    const response = await fetch('/api/travel/trip-label', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-trip-label-token': token },
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error((data as { error?: string }).error || `HTTP ${response.status}`);
    }
    invalidateCache('/api/travel/data');
    return data as { ok: boolean; trip_key: string; label: string };
  },
};

export const youtubeAPI = {
  getData: () => fetchAPI('/api/youtube/data'),
  peekData: <T = unknown>() => peekCache<T>('/api/youtube/data'),
};

export const calendarAPI = {
  getData: () => fetchAPI('/api/google/calendar'),
  peekData: <T = unknown>() => peekCache<T>('/api/google/calendar'),
};

export const systemAPI = {
  getHealth: () => fetchAPI('/api/system/health'),
  peekHealth: <T = unknown>() => peekCache<T>('/api/system/health'),
};

export const nowAPI = {
  getTimeline: (force = false) => fetchAPI('/api/now/timeline', { force }),
  peekTimeline: <T = unknown>() => peekCache<T>('/api/now/timeline'),
};
