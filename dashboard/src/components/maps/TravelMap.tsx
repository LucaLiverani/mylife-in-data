import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type * as maplibregl from 'maplibre-gl';
import { Globe, Map as MapIcon, RotateCcw } from 'lucide-react';
import { CHANNEL_HEX } from '@/lib/channels';

interface TravelLocation {
  name: string;
  lat: number;
  lng: number;
  duration?: string;
}

interface TravelMapProps {
  locations: TravelLocation[];
}

type ProjectionMode = 'globe' | 'mercator';

// OpenFreeMap dark vector tiles: free, open-source, zero API key, Cloudflare CDN.
const OPENFREEMAP_DARK_STYLE = 'https://tiles.openfreemap.org/styles/dark';

const escapeHtml = (s: string) =>
  s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string));

function buildPopupHtml(name: string, duration?: string): string {
  const showDuration = duration && duration.toLowerCase() !== 'unknown';
  return (
    `<div class="travel-popup">` +
    `<div class="travel-popup-name">${escapeHtml(name)}</div>` +
    (showDuration ? `<div class="travel-popup-meta">${escapeHtml(duration)}</div>` : '') +
    `</div>`
  );
}

function hasWebGL(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const canvas = document.createElement('canvas');
    return Boolean(
      window.WebGLRenderingContext &&
        (canvas.getContext('webgl2') || canvas.getContext('webgl') || canvas.getContext('experimental-webgl')),
    );
  } catch {
    return false;
  }
}

export function TravelMap({ locations }: TravelMapProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const mlRef = useRef<typeof maplibregl | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [mapError, setMapError] = useState<string | null>(null);
  const [projection, setProjection] = useState<ProjectionMode>('globe');
  const projectionRef = useRef<ProjectionMode>(projection);
  projectionRef.current = projection;

  const validLocations = useMemo(
    () =>
      locations.filter(
        (loc) =>
          Number.isFinite(loc.lat) &&
          Number.isFinite(loc.lng) &&
          (loc.lat !== 0 || loc.lng !== 0) &&
          Math.abs(loc.lat) <= 90 &&
          Math.abs(loc.lng) <= 180,
      ),
    [locations],
  );

  const fitToLocations = useCallback(
    (animate = true) => {
      const map = mapRef.current;
      const ml = mlRef.current;
      if (!map || !ml || validLocations.length === 0) return;

      const prefersReduced =
        typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      const duration = animate && !prefersReduced ? 700 : 0;

      if (validLocations.length === 1) {
        const only = validLocations[0];
        map.easeTo({ center: [only.lng, only.lat], zoom: 6, pitch: 0, bearing: 0, duration });
        return;
      }

      const bounds = new ml.LngLatBounds();
      for (const loc of validLocations) {
        bounds.extend([loc.lng, loc.lat]);
      }

      const spanLng = Math.abs(bounds.getEast() - bounds.getWest());
      const spanLat = Math.abs(bounds.getNorth() - bounds.getSouth());
      // When points span half the globe, center gracefully at world-view zoom
      // so the 3D globe frames all continents cleanly instead of over-zooming.
      if (spanLng > 150 || spanLat > 90) {
        const center = bounds.getCenter();
        map.easeTo({ center: [center.lng, Math.max(-35, Math.min(45, center.lat))], zoom: 1.6, pitch: 0, bearing: 0, duration });
      } else {
        map.fitBounds(bounds, {
          padding: { top: 64, bottom: 48, left: 48, right: 48 },
          maxZoom: 10,
          duration,
        });
      }
    },
    [validLocations],
  );

  // Sync projection changes without rebuilding the map instance.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !map.isStyleLoaded()) return;
    try {
      map.setProjection({ type: projection });
    } catch {
      /* style still loading; handled in style.load */
    }
  }, [projection]);

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    if (!hasWebGL()) {
      setMapError('WebGL is unavailable in this browser.');
      setIsLoading(false);
      return;
    }

    let isMounted = true;
    let hoverPopup: maplibregl.Popup | null = null;
    let clickPopup: maplibregl.Popup | null = null;

    const initMap = async () => {
      try {
        const [ml, { default: workerUrl }] = await Promise.all([
          import('maplibre-gl'),
          import('maplibre-gl/dist/maplibre-gl-worker.mjs?url'),
          import('maplibre-gl/dist/maplibre-gl.css'),
        ]);
        ml.setWorkerUrl(workerUrl);

        if (!isMounted || !containerRef.current || mapRef.current) return;
        mlRef.current = ml;

        const isTouch =
          typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches;
        const prefersReduced =
          typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

        const map = new ml.Map({
          container: containerRef.current,
          style: OPENFREEMAP_DARK_STYLE,
          center: [12, 38],
          zoom: 1.8,
          minZoom: 1,
          maxZoom: 18,
          attributionControl: false,
          // Keep page scroll smooth on phones; full scroll-wheel zoom on desktop.
          cooperativeGestures: isTouch,
        });

        mapRef.current = map;

        map.addControl(
          new ml.NavigationControl({ showCompass: true, showZoom: true, visualizePitch: true }),
          'top-right',
        );
        map.addControl(
          new ml.AttributionControl({ compact: true }),
          'bottom-right',
        );

        map.on('error', (e: maplibregl.ErrorEvent) => {
          // Swallow transient tile/network hiccups so they never surface as uncaught page errors.
          if (e?.error) console.warn('MapLibre warning:', e.error);
        });

        map.on('style.load', () => {
          if (!isMounted) return;

          try {
            map.setProjection({ type: projectionRef.current });
            map.setSky({
              'sky-color': '#101014',
              'horizon-color': '#231936',
              'fog-color': '#16161b',
              'sky-horizon-blend': 0.5,
              'horizon-fog-blend': 0.6,
              'fog-ground-blend': 0.3,
              'atmosphere-blend': ['interpolate', ['linear'], ['zoom'], 0, 0.75, 5, 0.45, 7, 0],
            });
          } catch {
            /* globe/sky unsupported on fallback style */
          }

          const geojson: maplibregl.GeoJSONSourceSpecification['data'] = {
            type: 'FeatureCollection',
            features: validLocations.map((loc, idx) => ({
              type: 'Feature' as const,
              id: idx,
              geometry: { type: 'Point' as const, coordinates: [loc.lng, loc.lat] },
              properties: {
                name: loc.name,
                duration: loc.duration || '',
              },
            })),
          };

          if (map.getSource('travel-locations')) return;

          map.addSource('travel-locations', {
            type: 'geojson',
            data: geojson,
            cluster: true,
            clusterMaxZoom: 12,
            clusterRadius: 46,
          });

          // Soft violet outer halo behind clusters
          map.addLayer({
            id: 'clusters-halo',
            type: 'circle',
            source: 'travel-locations',
            filter: ['has', 'point_count'],
            paint: {
              'circle-color': CHANNEL_HEX.maps,
              'circle-opacity': 0.22,
              'circle-blur': 0.55,
              'circle-radius': ['step', ['get', 'point_count'], 22, 10, 27, 50, 33, 150, 39],
            },
          });

          // Rack-black cluster badge with crisp Channel Violet ring
          map.addLayer({
            id: 'clusters-circle',
            type: 'circle',
            source: 'travel-locations',
            filter: ['has', 'point_count'],
            paint: {
              'circle-color': '#1A1A1A',
              'circle-opacity': 0.92,
              'circle-stroke-width': 1.75,
              'circle-stroke-color': CHANNEL_HEX.maps,
              'circle-radius': ['step', ['get', 'point_count'], 15, 10, 19, 50, 23, 150, 28],
            },
          });

          // Cluster count label (uses Noto Sans Regular served by OpenFreeMap glyphs)
          map.addLayer({
            id: 'clusters-count',
            type: 'symbol',
            source: 'travel-locations',
            filter: ['has', 'point_count'],
            layout: {
              'text-field': ['get', 'point_count_abbreviated'],
              'text-font': ['Noto Sans Regular'],
              'text-size': ['step', ['get', 'point_count'], 11, 50, 12.5],
              'text-allow-overlap': true,
            },
            paint: {
              'text-color': '#FFFFFF',
            },
          });

          // Soft glow halo for individual visited places
          map.addLayer({
            id: 'unclustered-halo',
            type: 'circle',
            source: 'travel-locations',
            filter: ['!', ['has', 'point_count']],
            paint: {
              'circle-color': CHANNEL_HEX.maps,
              'circle-opacity': 0.3,
              'circle-blur': 0.7,
              'circle-radius': 11,
            },
          });

          // Crisp violet dot with bright edge
          map.addLayer({
            id: 'unclustered-point',
            type: 'circle',
            source: 'travel-locations',
            filter: ['!', ['has', 'point_count']],
            paint: {
              'circle-color': CHANNEL_HEX.maps,
              'circle-radius': 5.5,
              'circle-stroke-width': 1.75,
              'circle-stroke-color': 'rgba(255, 255, 255, 0.92)',
            },
          });

          // Click a cluster → smoothly zoom into its expansion level
          map.on('click', 'clusters-circle', async (e: maplibregl.MapLayerMouseEvent) => {
            const feature = e.features?.[0];
            if (!feature || feature.geometry.type !== 'Point') return;
            const clusterId = feature.properties?.cluster_id;
            const src = map.getSource('travel-locations') as maplibregl.GeoJSONSource | undefined;
            if (!src || clusterId === undefined) return;
            try {
              const zoom = await src.getClusterExpansionZoom(Number(clusterId));
              const [lng, lat] = feature.geometry.coordinates;
              map.easeTo({
                center: [lng, lat],
                zoom: Math.min(zoom + 0.5, 14),
                duration: prefersReduced ? 0 : 550,
              });
            } catch {
              /* ignore stale cluster id */
            }
          });

          hoverPopup = new ml.Popup({
            closeButton: false,
            closeOnClick: false,
            offset: 12,
            className: 'travel-map-popup',
          });

          clickPopup = new ml.Popup({
            closeButton: true,
            closeOnClick: true,
            offset: 12,
            className: 'travel-map-popup',
          });

          // Hover individual dot → quick tooltip
          map.on('mouseenter', 'unclustered-point', (e: maplibregl.MapLayerMouseEvent) => {
            map.getCanvas().style.cursor = 'pointer';
            const feature = e.features?.[0];
            if (!feature || feature.geometry.type !== 'Point') return;
            const [lng, lat] = feature.geometry.coordinates;
            const name = String(feature.properties?.name || '');
            const duration = String(feature.properties?.duration || '');
            hoverPopup?.setLngLat([lng, lat]).setHTML(buildPopupHtml(name, duration)).addTo(map);
          });

          map.on('mouseleave', 'unclustered-point', () => {
            map.getCanvas().style.cursor = '';
            hoverPopup?.remove();
          });

          // Click individual dot → pin popup & fly closer if zoomed out
          map.on('click', 'unclustered-point', (e: maplibregl.MapLayerMouseEvent) => {
            const feature = e.features?.[0];
            if (!feature || feature.geometry.type !== 'Point') return;
            const [lng, lat] = feature.geometry.coordinates;
            const name = String(feature.properties?.name || '');
            const duration = String(feature.properties?.duration || '');
            hoverPopup?.remove();
            clickPopup?.setLngLat([lng, lat]).setHTML(buildPopupHtml(name, duration)).addTo(map);
            if (map.getZoom() < 6) {
              map.easeTo({
                center: [lng, lat],
                zoom: 7.5,
                duration: prefersReduced ? 0 : 650,
              });
            }
          });

          map.on('mouseenter', 'clusters-circle', () => {
            map.getCanvas().style.cursor = 'pointer';
          });
          map.on('mouseleave', 'clusters-circle', () => {
            map.getCanvas().style.cursor = '';
          });

          fitToLocations(false);
          setIsLoading(false);
        });

        // Safety net: clear loading overlay even if external tiles are slow or offline
        window.setTimeout(() => {
          if (isMounted) setIsLoading(false);
        }, 4000);
      } catch (error) {
        console.error('Error initializing MapLibre travel map:', error);
        if (isMounted) {
          setMapError('Could not initialize interactive map.');
          setIsLoading(false);
        }
      }
    };

    initMap();

    return () => {
      isMounted = false;
      hoverPopup?.remove();
      clickPopup?.remove();
      if (mapRef.current) {
        mapRef.current.remove();
        mapRef.current = null;
      }
    };
  }, [validLocations, fitToLocations]);

  return (
    <div className="relative h-full w-full overflow-hidden rounded-md border border-signal-white/10 bg-[#0d0d10]">
      <style>{`
        .maplibregl-canvas { outline: none; }

        /* Controls — Rack Black studio chrome */
        .maplibregl-ctrl-group {
          background: rgba(26, 26, 26, 0.88) !important;
          border: 1px solid rgba(255, 255, 255, 0.12) !important;
          box-shadow: 0 4px 16px rgba(0, 0, 0, 0.45) !important;
          backdrop-filter: blur(8px);
        }
        .maplibregl-ctrl-group button {
          background: transparent !important;
          border-color: rgba(255, 255, 255, 0.08) !important;
        }
        .maplibregl-ctrl-group button:hover {
          background: rgba(168, 85, 247, 0.18) !important;
        }
        .maplibregl-ctrl-group button .maplibregl-ctrl-icon {
          filter: invert(1) opacity(0.82);
        }

        /* Compact attribution */
        .maplibregl-ctrl-attrib {
          background: rgba(26, 26, 26, 0.78) !important;
          color: rgba(255, 255, 255, 0.55) !important;
          border: 1px solid rgba(255, 255, 255, 0.08);
          font-size: 10px !important;
        }
        .maplibregl-ctrl-attrib a { color: rgba(255, 255, 255, 0.72) !important; }
        .maplibregl-ctrl-attrib-button {
          background-color: rgba(26, 26, 26, 0.85) !important;
          filter: invert(1) opacity(0.7);
        }

        /* Popups — Rack Black surface */
        .travel-map-popup .maplibregl-popup-content {
          background: rgba(26, 26, 26, 0.96);
          color: #FFFFFF;
          border: 1px solid rgba(168, 85, 247, 0.35);
          border-radius: 8px;
          padding: 8px 12px;
          box-shadow: 0 8px 24px rgba(0, 0, 0, 0.55);
          font-family: inherit;
        }
        .travel-map-popup .maplibregl-popup-close-button {
          color: rgba(255, 255, 255, 0.55);
          padding: 2px 6px;
          font-size: 14px;
        }
        .travel-map-popup .maplibregl-popup-close-button:hover {
          color: #FFFFFF;
          background: transparent;
        }
        .travel-map-popup.maplibregl-popup-anchor-bottom .maplibregl-popup-tip {
          border-top-color: rgba(26, 26, 26, 0.96);
        }
        .travel-map-popup.maplibregl-popup-anchor-top .maplibregl-popup-tip {
          border-bottom-color: rgba(26, 26, 26, 0.96);
        }
        .travel-map-popup.maplibregl-popup-anchor-left .maplibregl-popup-tip {
          border-right-color: rgba(26, 26, 26, 0.96);
        }
        .travel-map-popup.maplibregl-popup-anchor-right .maplibregl-popup-tip {
          border-left-color: rgba(26, 26, 26, 0.96);
        }
        .travel-popup-name {
          font-size: 0.8rem;
          font-weight: 500;
          line-height: 1.3;
          padding-right: 12px;
        }
        .travel-popup-meta {
          margin-top: 2px;
          font-family: "IBM Plex Mono", ui-monospace, monospace;
          font-size: 0.65rem;
          text-transform: uppercase;
          letter-spacing: 0.06em;
          color: rgba(168, 85, 247, 0.9);
        }
      `}</style>

      {/* Studio-console HUD: projection toggle, fit-all, place count */}
      {!mapError && (
        <div className="pointer-events-none absolute left-3 top-3 z-10 flex flex-wrap items-center gap-1.5">
          <div
            role="group"
            aria-label="Map projection"
            className="pointer-events-auto inline-flex items-center rounded-md border border-signal-white/15 bg-rack-black/85 p-0.5 backdrop-blur-md"
          >
            <button
              type="button"
              onClick={() => setProjection('globe')}
              aria-pressed={projection === 'globe'}
              className={
                'inline-flex items-center gap-1 rounded px-2 py-1 font-mono text-[10px] uppercase tracking-wider transition-colors ' +
                (projection === 'globe'
                  ? 'bg-channel-violet/25 text-signal-white'
                  : 'text-signal-white/55 hover:text-signal-white')
              }
            >
              <Globe className="size-3 text-channel-violet" aria-hidden="true" />
              Globe
            </button>
            <button
              type="button"
              onClick={() => setProjection('mercator')}
              aria-pressed={projection === 'mercator'}
              className={
                'inline-flex items-center gap-1 rounded px-2 py-1 font-mono text-[10px] uppercase tracking-wider transition-colors ' +
                (projection === 'mercator'
                  ? 'bg-channel-violet/25 text-signal-white'
                  : 'text-signal-white/55 hover:text-signal-white')
              }
            >
              <MapIcon className="size-3 text-channel-violet" aria-hidden="true" />
              Flat
            </button>
          </div>

          <button
            type="button"
            onClick={() => fitToLocations(true)}
            title="Reset map view to all places"
            aria-label="Reset map view to all places"
            className="pointer-events-auto inline-flex items-center gap-1 rounded-md border border-signal-white/15 bg-rack-black/85 px-2 py-1.5 font-mono text-[10px] uppercase tracking-wider text-signal-white/70 backdrop-blur-md transition-colors hover:border-channel-violet/40 hover:text-signal-white"
          >
            <RotateCcw className="size-3" aria-hidden="true" />
            <span className="hidden sm:inline">Fit all</span>
          </button>

          {validLocations.length > 0 && (
            <span className="hidden items-center rounded-md border border-signal-white/10 bg-rack-black/75 px-2 py-1.5 font-mono text-[10px] uppercase tracking-wider text-signal-white/55 backdrop-blur-md sm:inline-flex">
              {validLocations.length} places
            </span>
          )}
        </div>
      )}

      {isLoading && (
        <div className="absolute inset-0 z-20 flex items-center justify-center bg-rack-black/85">
          <p className="font-mono text-sm uppercase tracking-wider text-signal-white/60">Plotting the globe…</p>
        </div>
      )}

      {mapError && (
        <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 bg-rack-black/90 p-6 text-center">
          <p className="font-mono text-xs uppercase tracking-wider text-signal-white/70">{mapError}</p>
          <p className="font-mono text-[11px] text-signal-white/45">
            {validLocations.length} visited places tracked across the world.
          </p>
        </div>
      )}

      <div ref={containerRef} className="h-full w-full" />
    </div>
  );
}
