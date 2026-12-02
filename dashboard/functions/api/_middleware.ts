/**
 * Cloudflare Edge Cache + Stale-While-Revalidate middleware for `/api/*`.
 *
 * Cloudflare Pages Functions don't automatically edge-cache `Cache-Control`
 * responses (`cf-cache-status: DYNAMIC`), so every visitor would otherwise hit
 * the ClickHouse tunnel and scan dbt views on every page load.
 *
 * This middleware stores live 200 GET responses in `caches.default` and serves
 * them from the nearest Cloudflare PoP (~15–30ms). Once a cached entry passes
 * its `freshSeconds` window, it is STILL returned immediately (`X-Edge-Cache:
 * STALE`) while `context.waitUntil` refreshes ClickHouse in the background.
 *
 * Safety invariants:
 *   - Bypassed for non-GET, `/api/spotify/current` (5s live poller), and `/api/internal/*`.
 *   - Never caches mock/fallback responses (`X-Data-Source !== 'live'`) or non-200s.
 *   - Purges `/api/travel/data` after a successful `POST /api/travel/trip-label`.
 */

interface CachePolicy {
  /** Served straight from edge with no background work. */
  freshSeconds: number;
  /** Served immediately from edge while refreshing in background via waitUntil. */
  staleSeconds: number;
  /** Browser max-age (short enough to pick up fresh data quickly). */
  browserMaxAge: number;
}

const POLICIES: Record<string, CachePolicy> = {
  // Daily-ingested sources (Maps / YouTube) change slowly.
  '/api/travel/data':        { freshSeconds: 300, staleSeconds: 3600, browserMaxAge: 60 },
  '/api/youtube/data':       { freshSeconds: 300, staleSeconds: 3600, browserMaxAge: 60 },
  // Frequently updated sources (Spotify 1m/5m, Calendar 15m).
  '/api/overview/stats':     { freshSeconds: 60,  staleSeconds: 1800, browserMaxAge: 30 },
  '/api/home/recent-events': { freshSeconds: 60,  staleSeconds: 1800, browserMaxAge: 30 },
  '/api/spotify/data':       { freshSeconds: 60,  staleSeconds: 1800, browserMaxAge: 30 },
  '/api/spotify/recent':     { freshSeconds: 60,  staleSeconds: 1800, browserMaxAge: 30 },
  '/api/spotify/summary':    { freshSeconds: 60,  staleSeconds: 1800, browserMaxAge: 30 },
  '/api/google/calendar':    { freshSeconds: 60,  staleSeconds: 1800, browserMaxAge: 30 },
  // Near-real-time console & health endpoints.
  '/api/now/timeline':       { freshSeconds: 15,  staleSeconds: 300,  browserMaxAge: 10 },
  '/api/system/health':      { freshSeconds: 30,  staleSeconds: 300,  browserMaxAge: 15 },
};

function getDefaultCache(): Cache | null {
  try {
    return (caches as unknown as { default?: Cache }).default ?? null;
  } catch {
    return null;
  }
}

function cacheKeyFor(request: Request, pathname?: string): Request {
  const url = new URL(request.url);
  if (pathname) {
    url.pathname = pathname;
    url.search = '';
  }
  return new Request(url.toString(), { method: 'GET' });
}

function stampForEdge(origin: Response, policy: CachePolicy): Response {
  const headers = new Headers(origin.headers);
  headers.set('X-Edge-Cached-At', String(Date.now()));
  // Keep in Cloudflare's edge cache for the full stale window; client sees browserMaxAge.
  headers.set('Cache-Control', `public, max-age=${policy.staleSeconds}`);
  return new Response(origin.body, {
    status: origin.status,
    statusText: origin.statusText,
    headers,
  });
}

function buildClientResponse(
  source: Response,
  policy: CachePolicy,
  edgeStatus: 'HIT' | 'STALE' | 'MISS'
): Response {
  const headers = new Headers(source.headers);
  headers.delete('X-Edge-Cached-At');
  headers.set(
    'Cache-Control',
    `public, max-age=${policy.browserMaxAge}, stale-while-revalidate=${policy.staleSeconds}`
  );
  headers.set('X-Edge-Cache', edgeStatus);
  return new Response(source.body, {
    status: source.status,
    statusText: source.statusText,
    headers,
  });
}

export async function onRequest(context: {
  request: Request;
  next: () => Promise<Response>;
  waitUntil: (promise: Promise<unknown>) => void;
}): Promise<Response> {
  const { request, next, waitUntil } = context;
  const url = new URL(request.url);

  // Invalidate cached travel data right after an owner trip-label mutation.
  if (request.method === 'POST' && url.pathname === '/api/travel/trip-label') {
    const response = await next();
    if (response.ok) {
      const cache = getDefaultCache();
      if (cache) {
        waitUntil(cache.delete(cacheKeyFor(request, '/api/travel/data')).catch(() => {}));
      }
    }
    return response;
  }

  if (request.method !== 'GET') {
    return next();
  }

  const policy = POLICIES[url.pathname];
  if (!policy) {
    return next();
  }

  const cache = getDefaultCache();
  if (!cache) {
    return next();
  }

  const key = cacheKeyFor(request);
  const cached = await cache.match(key);

  if (cached) {
    const cachedAt = Number(cached.headers.get('X-Edge-Cached-At') || '0');
    const ageSeconds = cachedAt > 0 ? (Date.now() - cachedAt) / 1000 : Infinity;

    if (ageSeconds < policy.freshSeconds) {
      return buildClientResponse(cached, policy, 'HIT');
    }

    if (ageSeconds < policy.staleSeconds) {
      // Serve immediately and refresh edge cache in the background.
      waitUntil(
        (async () => {
          try {
            const fresh = await next();
            if (fresh.status === 200 && fresh.headers.get('X-Data-Source') === 'live') {
              await cache.put(key, stampForEdge(fresh, policy));
            }
          } catch {
            /* keep serving existing stale entry until next refresh */
          }
        })()
      );
      return buildClientResponse(cached, policy, 'STALE');
    }
  }

  const live = await next();
  if (live.status === 200 && live.headers.get('X-Data-Source') === 'live') {
    const forCache = stampForEdge(live.clone(), policy);
    waitUntil(cache.put(key, forCache).catch(() => {}));
    return buildClientResponse(live, policy, 'MISS');
  }

  // Fallback/mock or error response: pass through untouched, never edge-cached.
  return live;
}
