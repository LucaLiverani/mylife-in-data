/**
 * Shared lazy route loaders + hover/focus prefetching.
 *
 * Preloading both the lazy route chunk and its API data on hover/focus turns
 * nav clicks into instant transitions (0ms spinner) without inflating the
 * initial bundle.
 */

import {
  calendarAPI,
  homeAPI,
  nowAPI,
  overviewAPI,
  spotifyAPI,
  systemAPI,
  travelAPI,
  youtubeAPI,
} from './api';

export const routeLoaders = {
  '/': () => import('../pages/Home'),
  '/spotify': () => import('../pages/Spotify'),
  '/youtube': () => import('../pages/YouTube'),
  '/google': () => import('../pages/Google'),
  '/maps': () => import('../pages/Maps'),
  '/now': () => import('../pages/Now'),
  '/system': () => import('../pages/System'),
} as const;

type RoutePath = keyof typeof routeLoaders;

const prefetchedChunks = new Set<string>();

export function prefetchRoute(path: string): void {
  const loader = routeLoaders[path as RoutePath];
  if (loader && !prefetchedChunks.has(path)) {
    prefetchedChunks.add(path);
    loader().catch(() => {
      prefetchedChunks.delete(path);
    });
  }

  // Warm the client SWR cache (deduplicated inside api.ts; errors ignored).
  switch (path) {
    case '/':
      overviewAPI.getStats().catch(() => {});
      homeAPI.getRecentEvents().catch(() => {});
      break;
    case '/spotify':
      spotifyAPI.getData().catch(() => {});
      spotifyAPI.getRecent().catch(() => {});
      break;
    case '/youtube':
      youtubeAPI.getData().catch(() => {});
      break;
    case '/maps':
      travelAPI.getData().catch(() => {});
      break;
    case '/google':
      calendarAPI.getData().catch(() => {});
      break;
    case '/now':
      nowAPI.getTimeline().catch(() => {});
      break;
    case '/system':
      systemAPI.getHealth().catch(() => {});
      break;
  }
}
