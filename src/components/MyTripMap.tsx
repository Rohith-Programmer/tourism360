import React, { useEffect, useMemo, useState } from 'react';
import { CircleMarker, Marker, Polyline, Popup, useMap } from 'react-leaflet';
import {
  AlertTriangle,
  Calendar,
  ExternalLink,
  Hotel,
  Loader2,
  MapPin,
  Navigation,
  Route,
  Sparkles,
  Utensils,
} from 'lucide-react';
import { OpenStreetMapView } from './OpenStreetMapView';
import { apiUrl } from '../lib/api';
import { createLeafletDotIcon } from '../lib/leafletIcons';
import { useLanguage } from '../i18n/LanguageContext';
import { TripPlan } from '../types/tourism';
import {
  LatLngPoint,
  MapPinCategory,
  ResolvedTripMapMarker,
  TripMapCandidate,
  buildDirectionsUrlForPoint,
  buildMultiStopDirectionsUrl,
  buildPlaceSearchUrl,
  buildTripMapCandidates,
  formatDayLabel,
  formatDuration,
  isValidLatLng,
  selectRouteWaypoints,
} from '../utils/tripMapUtils';

type TravelModeOption = 'DRIVING' | 'TWO_WHEELER' | 'TRANSIT' | 'WALKING';

interface ResolvedPlace {
  position: LatLngPoint;
  displayName?: string;
  notFound?: boolean;
}

interface NearbySpot {
  id: string;
  name: string;
  position: LatLngPoint;
  address?: string;
  mapUrl: string;
}

const PLACE_CACHE = new Map<string, ResolvedPlace | null>();
const IN_FLIGHT_LOOKUPS = new Map<string, Promise<ResolvedPlace | null>>();
const AUTO_LOOKUP_CAP = 14;
const DEFAULT_INDIA_VIEW: LatLngPoint = { lat: 22.9734, lng: 78.6569 };

const CATEGORY_META: Record<
  MapPinCategory,
  { label: string; color: string; badgeClass: string; glyph: string }
> = {
  origin: {
    label: 'Start',
    color: '#047857',
    badgeClass: 'bg-emerald-100 text-emerald-900 border-emerald-200',
    glyph: 'S',
  },
  destination: {
    label: 'Destination',
    color: '#EA580C',
    badgeClass: 'bg-orange-100 text-orange-900 border-orange-200',
    glyph: 'D',
  },
  saved_stop: {
    label: 'Saved Stop',
    color: '#0F766E',
    badgeClass: 'bg-teal-100 text-teal-900 border-teal-200',
    glyph: '★',
  },
  attraction: {
    label: 'Attraction',
    color: '#1E293B',
    badgeClass: 'bg-slate-100 text-slate-800 border-slate-200',
    glyph: '',
  },
  hotel: {
    label: 'Hotel',
    color: '#6D28D9',
    badgeClass: 'bg-purple-100 text-purple-900 border-purple-200',
    glyph: 'H',
  },
  restaurant: {
    label: 'Restaurant',
    color: '#D97706',
    badgeClass: 'bg-amber-100 text-amber-900 border-amber-200',
    glyph: 'R',
  },
};

function getGeocodedPlace(query: string): Promise<ResolvedPlace | null> {
  const key = query.trim().toLowerCase();
  const cached = PLACE_CACHE.get(key);
  if (cached !== undefined) return Promise.resolve(cached);

  const inFlight = IN_FLIGHT_LOOKUPS.get(key);
  if (inFlight) return inFlight;

  const request = fetch(`${apiUrl('/api/maps/geocode')}?q=${encodeURIComponent(query)}`)
    .then(async (response) => {
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error || 'Location lookup is temporarily unavailable.');
      }
      const body = (await response.json()) as {
        result?: { lat?: number; lng?: number; displayName?: string } | null;
      };
      const lat = body.result?.lat;
      const lng = body.result?.lng;
      if (typeof lat !== 'number' || typeof lng !== 'number' || !isValidLatLng(lat, lng)) {
        PLACE_CACHE.set(key, null);
        return null;
      }
      const result: ResolvedPlace = {
        position: { lat, lng },
        displayName: body.result?.displayName,
      };
      PLACE_CACHE.set(key, result);
      return result;
    })
    .catch((error: unknown) => {
      IN_FLIGHT_LOOKUPS.delete(key);
      throw error;
    })
    .finally(() => IN_FLIGHT_LOOKUPS.delete(key));

  IN_FLIGHT_LOOKUPS.set(key, request);
  return request;
}

function MapFocus({ point }: { point: LatLngPoint | null }) {
  const map = useMap();
  useEffect(() => {
    if (point) map.setView([point.lat, point.lng], Math.max(map.getZoom(), 12));
  }, [map, point?.lat, point?.lng]);
  return null;
}

interface MyTripMapProps {
  trip: TripPlan;
  selectedDay?: number | null;
  onSelectDay?: (day: number | null) => void;
}

export const MyTripMap: React.FC<MyTripMapProps> = ({
  trip,
  selectedDay: controlledSelectedDay,
  onSelectDay,
}) => {
  const { t } = useLanguage();
  const [internalSelectedDay, setInternalSelectedDay] = useState<number | null>(null);
  const selectedDay = controlledSelectedDay !== undefined ? controlledSelectedDay : internalSelectedDay;
  const [travelMode, setTravelMode] = useState<TravelModeOption>(() =>
    trip.transportationPreference === 'Bike Rental' ? 'TWO_WHEELER' : 'DRIVING'
  );
  const [resolvedPlaces, setResolvedPlaces] = useState<Record<string, ResolvedPlace | null>>({});
  const [lookupLimit, setLookupLimit] = useState(AUTO_LOOKUP_CAP);
  const [resolving, setResolving] = useState(false);
  const [geocodeError, setGeocodeError] = useState<string | null>(null);
  const [routeLine, setRouteLine] = useState<LatLngPoint[]>([]);
  const [routeSummary, setRouteSummary] = useState<{ distanceKm: number; durationMinutes: number } | null>(null);
  const [routeError, setRouteError] = useState<string | null>(null);
  const [routeLoading, setRouteLoading] = useState(false);
  const [nearbySpots, setNearbySpots] = useState<NearbySpot[]>([]);
  const [nearbyLoading, setNearbyLoading] = useState(false);
  const [nearbyError, setNearbyError] = useState<string | null>(null);
  const [nearbyRequestCount, setNearbyRequestCount] = useState(0);
  const [selectedMarkerId, setSelectedMarkerId] = useState<string | null>(null);
  const [focusPoint, setFocusPoint] = useState<LatLngPoint | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);

  useEffect(() => {
    setResolvedPlaces({});
    setLookupLimit(AUTO_LOOKUP_CAP);
    setGeocodeError(null);
    setRouteSummary(null);
    setRouteError(null);
    setRouteLine([]);
    setNearbySpots([]);
    setNearbyError(null);
    setNearbyRequestCount(0);
    setSelectedMarkerId(null);
    setFocusPoint(null);
    if (controlledSelectedDay === undefined) setInternalSelectedDay(null);
  }, [trip.id, controlledSelectedDay]);

  const availableDays = useMemo(
    () => Array.from(new Set((trip.itinerary || []).map((day) => Number(day.day)).filter((day) => day > 0))).sort((a, b) => a - b),
    [trip.itinerary]
  );
  const candidates = useMemo(() => buildTripMapCandidates(trip), [trip]);

  const { resolvedMarkers, unresolvedCandidates } = useMemo(() => {
    const resolved: ResolvedTripMapMarker[] = [];
    const unresolved: TripMapCandidate[] = [];

    for (const candidate of candidates) {
      if (candidate.coordinates && isValidLatLng(candidate.coordinates.lat, candidate.coordinates.lng)) {
        resolved.push({
          id: candidate.id,
          name: candidate.name,
          category: candidate.category,
          position: candidate.coordinates,
          locationLabel: candidate.locationHint,
          description: candidate.description,
          dayNumbers: candidate.dayNumbers,
          mapUrl: candidate.mapUrl || buildPlaceSearchUrl(candidate.searchQuery),
          priceHint: candidate.priceHint,
          source: 'catalog',
        });
        continue;
      }

      const geocoded = resolvedPlaces[candidate.searchQuery] ??
        PLACE_CACHE.get(candidate.searchQuery.toLowerCase());
      if (geocoded?.position && isValidLatLng(geocoded.position.lat, geocoded.position.lng)) {
        resolved.push({
          id: candidate.id,
          name: candidate.name,
          category: candidate.category,
          position: geocoded.position,
          locationLabel: geocoded.displayName || candidate.locationHint,
          description: candidate.description,
          dayNumbers: candidate.dayNumbers,
          mapUrl: buildPlaceSearchUrl(candidate.searchQuery),
          priceHint: candidate.priceHint,
          source: 'geocoder',
        });
      } else {
        unresolved.push(candidate);
      }
    }

    return { resolvedMarkers: resolved, unresolvedCandidates: unresolved };
  }, [candidates, resolvedPlaces]);

  const unresolvedKey = unresolvedCandidates.map((candidate) => candidate.searchQuery).join('|');
  useEffect(() => {
    const pending = unresolvedCandidates
      .filter((candidate) => !PLACE_CACHE.has(candidate.searchQuery.toLowerCase()))
      .slice(0, lookupLimit);
    if (pending.length === 0) {
      setResolving(false);
      return;
    }

    let cancelled = false;
    setResolving(true);
    setGeocodeError(null);
    void (async () => {
      let updates = 0;
      let failure: string | null = null;
      for (let index = 0; index < pending.length; index += 1) {
        if (cancelled) return;
        if (index > 0) await new Promise((resolve) => window.setTimeout(resolve, 1100));
        if (cancelled) return;
        const candidate = pending[index];
        try {
          const place = await getGeocodedPlace(candidate.searchQuery);
          if (!cancelled) {
            setResolvedPlaces((current) => ({ ...current, [candidate.searchQuery]: place }));
            updates += 1;
          }
        } catch (error) {
          failure = error instanceof Error ? error.message : 'Some locations could not be looked up.';
          PLACE_CACHE.set(candidate.searchQuery.toLowerCase(), null);
        }
      }
      if (!cancelled) {
        setResolving(false);
        if (failure) setGeocodeError(failure);
        else if (updates === 0 && unresolvedCandidates.length > 0) {
          setGeocodeError('No matching OpenStreetMap locations were found for some trip stops.');
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [unresolvedKey, lookupLimit, retryNonce]);

  const routeWaypoints = useMemo(
    () => selectRouteWaypoints(resolvedMarkers, selectedDay),
    [resolvedMarkers, selectedDay]
  );
  const routeKey = routeWaypoints.map((point) => `${point.position.lat.toFixed(5)},${point.position.lng.toFixed(5)}`).join(';');

  useEffect(() => {
    if (routeWaypoints.length < 2) {
      setRouteLine([]);
      setRouteSummary(null);
      setRouteError(null);
      setRouteLoading(false);
      return;
    }

    const straightLine = routeWaypoints.map((point) => point.position);
    setRouteLine(straightLine);
    setRouteSummary(null);

    if (travelMode === 'TRANSIT') {
      setRouteError('Public transit routing is not provided by the configured road router; showing stop connections.');
      return;
    }

    const controller = new AbortController();
    setRouteLoading(true);
    setRouteError(null);
    const profile = travelMode === 'TWO_WHEELER' ? 'cycling' : travelMode === 'WALKING' ? 'walking' : 'driving';

    void fetch(apiUrl('/api/maps/route'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        profile,
        coordinates: routeWaypoints.map((point) => point.position),
      }),
      signal: controller.signal,
    })
      .then(async (response) => {
        const body = (await response.json()) as {
          coordinates?: Array<[number, number]>;
          distanceMeters?: number;
          durationSeconds?: number;
          error?: string;
        };
        if (!response.ok) throw new Error(body.error || 'Road route is unavailable.');
        if (!body.coordinates?.length) throw new Error('The routing service returned no route geometry.');
        setRouteLine(body.coordinates.map(([lng, lat]) => ({ lat, lng })));
        setRouteSummary({
          distanceKm: Math.round((body.distanceMeters || 0) / 100) / 10,
          durationMinutes: Math.round((body.durationSeconds || 0) / 60),
        });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setRouteError(error instanceof Error ? `${error.message} Showing direct stop connections instead.` : 'Road routing is unavailable. Showing direct stop connections instead.');
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setRouteLoading(false);
      });

    return () => controller.abort();
  }, [routeKey, travelMode, selectedDay]);

  useEffect(() => {
    if (nearbyRequestCount === 0 || resolvedMarkers.length === 0) return;
    const anchor = resolvedMarkers.find((marker) => marker.category === 'destination') || resolvedMarkers[0];
    const controller = new AbortController();
    setNearbyLoading(true);
    setNearbyError(null);
    void fetch(apiUrl('/api/maps/nearby'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ latitude: anchor.position.lat, longitude: anchor.position.lng, radiusMeters: 15000 }),
      signal: controller.signal,
    })
      .then(async (response) => {
        const body = (await response.json()) as {
          places?: NearbySpot[];
          error?: string;
        };
        if (!response.ok) throw new Error(body.error || 'Could not fetch nearby attractions.');
        setNearbySpots(body.places || []);
        if (!body.places?.length) setNearbyError('No additional mapped attractions found nearby.');
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setNearbyError(error instanceof Error ? error.message : 'Could not fetch nearby attractions right now.');
      })
      .finally(() => {
        if (!controller.signal.aborted) setNearbyLoading(false);
      });
    return () => controller.abort();
  }, [nearbyRequestCount, trip.id]);

  const activeMarker = resolvedMarkers.find((marker) => marker.id === selectedMarkerId) || null;
  const activeNearby = nearbySpots.find((spot) => spot.id === selectedMarkerId) || null;
  const originPoint = resolvedMarkers.find((marker) => marker.category === 'origin')?.position || null;
  const externalFullRouteUrl = buildMultiStopDirectionsUrl(
    routeWaypoints.length >= 2
      ? routeWaypoints
      : [
          { name: trip.startingPoint || 'India' },
          ...(trip.itinerary || []).flatMap((day) => (day.places || []).slice(0, 2).map((name) => ({ name }))),
          { name: trip.endingPoint || 'India' },
        ],
    travelMode
  );
  const visibleMarkers = selectedDay === null
    ? resolvedMarkers
    : resolvedMarkers.filter((marker) =>
        marker.dayNumbers.includes(selectedDay) ||
        marker.category === 'hotel' ||
        marker.category === 'origin' ||
        marker.category === 'destination'
      );
  const initialCenter = resolvedMarkers[0]?.position || DEFAULT_INDIA_VIEW;
  const fitPoints: Array<[number, number]> = visibleMarkers.map((marker) => [marker.position.lat, marker.position.lng]);

  const selectDay = (day: number | null) => {
    if (onSelectDay) onSelectDay(day);
    else setInternalSelectedDay(day);
    setSelectedMarkerId(null);
  };

  const handleSelectMarker = (marker: ResolvedTripMapMarker) => {
    setSelectedMarkerId(marker.id);
    setFocusPoint(marker.position);
  };

  const handleRetryGeocoding = () => {
    unresolvedCandidates.forEach((candidate) => PLACE_CACHE.delete(candidate.searchQuery.toLowerCase()));
    setResolvedPlaces({});
    setGeocodeError(null);
    setRetryNonce((value) => value + 1);
  };

  return (
    <div className="space-y-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2 text-sm text-slate-700 min-w-0">
          <Route className="w-4 h-4 text-emerald-700 shrink-0" />
          <span className="font-semibold text-slate-900">{t.liveMapTitle}</span>
          {routeLoading && (
            <span className="inline-flex items-center gap-1 text-xs text-slate-500">
              <Loader2 className="w-3 h-3 animate-spin" />
              Routing…
            </span>
          )}
          {!routeLoading && routeSummary && (
            <span className="font-mono-tabular text-xs font-medium text-emerald-800">
              · {routeSummary.distanceKm} km
              {routeSummary.durationMinutes > 0 ? ` · ~${formatDuration(routeSummary.durationMinutes)}` : ''}
            </span>
          )}
        </div>
        <a
          href={externalFullRouteUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-orange-600 hover:bg-orange-700 text-white text-xs font-semibold rounded-lg transition-colors whitespace-nowrap"
        >
          <Navigation className="w-3.5 h-3.5" />
          <span>Open in OpenStreetMap</span>
          <ExternalLink className="w-3.5 h-3.5" />
        </a>
      </div>

      {(availableDays.length > 0 || routeWaypoints.length >= 2) && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {availableDays.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter map by itinerary day">
              <button
                type="button"
                onClick={() => selectDay(null)}
                className={`px-2.5 py-1 rounded-md text-xs font-semibold transition-colors border ${
                  selectedDay === null
                    ? 'bg-emerald-700 text-white border-emerald-700'
                    : 'bg-white text-slate-700 border-slate-200 hover:bg-emerald-50'
                }`}
              >
                All Days
              </button>
              {availableDays.map((day) => (
                <button
                  key={day}
                  type="button"
                  onClick={() => selectDay(day)}
                  className={`px-2.5 py-1 rounded-md text-xs font-semibold transition-colors border ${
                    selectedDay === day
                      ? 'bg-orange-600 text-white border-orange-600'
                      : 'bg-white text-slate-700 border-slate-200 hover:bg-orange-50'
                  }`}
                >
                  {t.dayLabel} {day}
                </button>
              ))}
            </div>
          ) : <div />}

          {routeWaypoints.length >= 2 && (
            <div className="flex items-center gap-1 text-[11px]" role="group" aria-label="Route travel mode">
              {([
                { id: 'DRIVING', label: 'Drive' },
                { id: 'TWO_WHEELER', label: '2-Wheel' },
                { id: 'TRANSIT', label: 'Transit' },
                { id: 'WALKING', label: 'Walk' },
              ] as const).map((mode) => (
                <button
                  key={mode.id}
                  type="button"
                  onClick={() => setTravelMode(mode.id)}
                  className={`px-2 py-1 rounded font-medium transition-colors ${
                    travelMode === mode.id
                      ? 'bg-slate-900 text-white'
                      : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                  }`}
                >
                  {mode.label}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {geocodeError && (
        <div role="status" className="flex items-start gap-2 text-xs text-amber-900 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
          <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
          <span>{geocodeError}</span>
        </div>
      )}
      {routeError && (
        <p className="text-xs text-slate-700 bg-emerald-50/70 border border-emerald-200 rounded-lg px-3 py-2">
          {routeError}
        </p>
      )}

      <div
        data-testid="trip-openstreetmap-container"
        className="relative w-full h-[400px] min-h-[380px] rounded-xl overflow-hidden border border-emerald-200 bg-emerald-50/40"
      >
        {resolving && (
          <div className="absolute top-2.5 left-2.5 z-[1000] inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-white/95 border border-emerald-200 shadow-sm text-[11px] font-medium text-emerald-900">
            <Loader2 className="w-3 h-3 animate-spin text-emerald-700" />
            Resolving itinerary locations…
          </div>
        )}
        <OpenStreetMapView
          key={trip.id}
          center={[initialCenter.lat, initialCenter.lng]}
          zoom={resolvedMarkers.length > 1 ? 6 : 11}
          className="z-0"
          fitPoints={fitPoints}
        >
          <MapFocus point={focusPoint} />
          {routeLine.length > 1 && (
            <Polyline
              positions={routeLine.map((point) => [point.lat, point.lng])}
              pathOptions={{
                color: selectedDay !== null ? '#EA580C' : '#047857',
                weight: 5,
                opacity: 0.85,
                dashArray: routeSummary ? undefined : '8 8',
              }}
            />
          )}
          {visibleMarkers.map((marker) => {
            const meta = CATEGORY_META[marker.category];
            const highlighted = selectedDay !== null && marker.dayNumbers.includes(selectedDay);
            const glyph = meta.glyph || (marker.dayNumbers.length > 0 ? String(marker.dayNumbers[0]) : '');
            return (
              <Marker
                key={marker.id}
                position={[marker.position.lat, marker.position.lng]}
                icon={createLeafletDotIcon(highlighted ? '#EA580C' : meta.color, glyph)}
                eventHandlers={{ click: () => handleSelectMarker(marker) }}
              >
                <Popup>
                  <div className="max-w-[240px] space-y-1.5 text-slate-900">
                    <div className="flex flex-wrap items-center gap-1">
                      <span className={`inline-block text-[10px] font-semibold px-1.5 py-0.5 rounded border ${meta.badgeClass}`}>
                        {meta.label}
                      </span>
                      {marker.dayNumbers.length > 0 && (
                        <span className="inline-flex items-center gap-0.5 text-[10px] font-semibold text-orange-800 bg-orange-50 border border-orange-200 px-1.5 py-0.5 rounded">
                          <Calendar className="w-2.5 h-2.5" />
                          {formatDayLabel(marker.dayNumbers)}
                        </span>
                      )}
                    </div>
                    <p className="text-xs font-semibold leading-snug">{marker.name}</p>
                    <p className="text-[11px] text-slate-600 leading-snug">{marker.locationLabel}</p>
                    {marker.description && <p className="text-[11px] text-slate-700 leading-snug">{marker.description}</p>}
                    <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-slate-100">
                      <a
                        href={buildDirectionsUrlForPoint(marker.position, marker.category === 'origin' ? null : originPoint)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-[11px] font-semibold text-orange-700 hover:underline"
                      >
                        <Navigation className="w-3 h-3" />
                        Directions
                      </a>
                      <a
                        href={marker.mapUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-800 hover:underline"
                      >
                        <ExternalLink className="w-3 h-3" />
                        View Place
                      </a>
                    </div>
                  </div>
                </Popup>
              </Marker>
            );
          })}
          {nearbySpots.map((spot) => (
            <CircleMarker
              key={spot.id}
              center={[spot.position.lat, spot.position.lng]}
              radius={8}
              pathOptions={{ color: '#fff', weight: 2, fillColor: '#0EA5E9', fillOpacity: 1 }}
            >
              <Popup>
                <div className="max-w-[230px] space-y-1 text-slate-900">
                  <p className="text-xs font-semibold">{spot.name}</p>
                  {spot.address && <p className="text-[11px] text-slate-600">{spot.address}</p>}
                  <a
                    href={buildDirectionsUrlForPoint(spot.position, originPoint)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-[11px] font-semibold text-orange-700 hover:underline"
                  >
                    <Navigation className="w-3 h-3" />
                    Directions
                  </a>
                </div>
              </Popup>
            </CircleMarker>
          ))}
        </OpenStreetMapView>
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-600">
        {Object.entries(CATEGORY_META).map(([category, meta]) => (
          <span key={category} className="inline-flex items-center gap-1">
            <span className="w-2.5 h-2.5 rounded-full inline-block" style={{ backgroundColor: meta.color }} />
            {category === 'destination' ? 'Destination / Selected Day' : category === 'attraction' ? 'Attractions' : category === 'restaurant' ? 'Dining' : meta.label}
          </span>
        ))}
        <span className="text-slate-500">© OpenStreetMap contributors</span>
      </div>

      <div className="bg-emerald-50/60 border border-emerald-100 rounded-lg p-3 space-y-2 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="font-semibold text-emerald-950">
            {selectedDay !== null ? `${t.dayLabel} ${selectedDay} Route Sequence` : t.routeWaypointsTitle} ({routeWaypoints.length})
          </p>
          <span className="text-[11px] text-slate-600">{resolvedMarkers.length} of {candidates.length} mapped</span>
        </div>
        {routeWaypoints.length > 0 ? (
          <div className="space-y-1.5 max-h-48 overflow-y-auto pr-1">
            {routeWaypoints.map((waypoint, index) => (
              <div key={waypoint.id} className="flex items-center justify-between gap-2 text-slate-700 bg-white/80 border border-emerald-100 rounded-md px-2.5 py-1.5">
                <button
                  type="button"
                  onClick={() => handleSelectMarker(waypoint)}
                  className="flex items-center gap-2 min-w-0 text-left hover:text-emerald-900"
                >
                  <span className="w-4 h-4 rounded-full bg-emerald-700 text-white text-[10px] font-bold flex items-center justify-center shrink-0">
                    {index + 1}
                  </span>
                  <span className="truncate font-medium">{waypoint.name}</span>
                  {waypoint.dayNumbers.length > 0 && (
                    <span className="text-[10px] text-orange-700 font-semibold shrink-0">{formatDayLabel(waypoint.dayNumbers)}</span>
                  )}
                </button>
                <a
                  href={buildDirectionsUrlForPoint(waypoint.position, index > 0 ? routeWaypoints[index - 1].position : null)}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={`Directions to ${waypoint.name}`}
                  className="text-orange-700 hover:text-orange-800 shrink-0"
                >
                  <Navigation className="w-3.5 h-3.5" />
                </a>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-slate-600">Add destinations or generate an itinerary to view ordered route stops.</p>
        )}

        {resolvedMarkers.some((marker) => marker.category === 'hotel' || marker.category === 'restaurant') && (
          <div className="pt-2 border-t border-emerald-100 space-y-1">
            <p className="text-[11px] font-semibold text-slate-700">Hotels & Dining on Map</p>
            <div className="flex flex-wrap gap-1.5">
              {resolvedMarkers
                .filter((marker) => marker.category === 'hotel' || marker.category === 'restaurant')
                .map((marker) => (
                  <button
                    key={marker.id}
                    type="button"
                    onClick={() => handleSelectMarker(marker)}
                    className={`inline-flex items-center gap-1 text-[11px] px-2 py-1 rounded-md border transition-colors ${
                      marker.category === 'hotel'
                        ? 'bg-purple-50 text-purple-900 border-purple-200 hover:bg-purple-100'
                        : 'bg-amber-50 text-amber-900 border-amber-200 hover:bg-amber-100'
                    }`}
                  >
                    {marker.category === 'hotel' ? <Hotel className="w-3 h-3 shrink-0" /> : <Utensils className="w-3 h-3 shrink-0" />}
                    <span className="truncate max-w-[160px]">{marker.name}</span>
                  </button>
                ))}
            </div>
          </div>
        )}
      </div>

      {unresolvedCandidates.length > 0 && (
        <div className="bg-slate-50 border border-slate-200 rounded-lg p-3 space-y-1.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="font-semibold text-slate-800">Other Trip Places ({unresolvedCandidates.length})</p>
            {!resolving && unresolvedCandidates.some((candidate) => !PLACE_CACHE.has(candidate.searchQuery.toLowerCase())) && (
              <button
                type="button"
                onClick={() => setLookupLimit((limit) => limit + 10)}
                className="text-[11px] font-semibold text-emerald-700 hover:underline"
              >
                Locate more on map
              </button>
            )}
            {geocodeError && (
              <button type="button" onClick={handleRetryGeocoding} className="text-[11px] font-semibold text-emerald-700 hover:underline">
                Retry location lookup
              </button>
            )}
          </div>
          <p className="text-[11px] text-slate-600">
            Places without verified coordinates are not placed on the map. Search them on OpenStreetMap:
          </p>
          <div className="flex flex-wrap gap-1.5 pt-0.5">
            {unresolvedCandidates.slice(0, 8).map((candidate) => (
              <a
                key={candidate.id}
                href={candidate.mapUrl || buildPlaceSearchUrl(candidate.searchQuery)}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 bg-white border border-slate-200 rounded text-slate-700 hover:border-emerald-300 hover:text-emerald-800"
              >
                <MapPin className="w-2.5 h-2.5 shrink-0" />
                <span className="truncate max-w-[140px]">{candidate.name}</span>
                <ExternalLink className="w-2.5 h-2.5 shrink-0" />
              </a>
            ))}
          </div>
        </div>
      )}

      <div className="bg-orange-50/60 border border-orange-100 rounded-lg p-3 space-y-1.5 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="font-semibold text-orange-950">
            {t.nearbyAttractionsMapTitle} {nearbySpots.length > 0 ? `(${nearbySpots.length})` : ''}
          </p>
          <button
            type="button"
            disabled={nearbyLoading || resolvedMarkers.length === 0}
            onClick={() => setNearbyRequestCount((count) => count + 1)}
            className="inline-flex items-center gap-1 text-[11px] font-semibold text-orange-700 hover:text-orange-900 disabled:opacity-50"
          >
            {nearbyLoading ? <Loader2 className="w-3 h-3 animate-spin" /> : <Sparkles className="w-3 h-3" />}
            {nearbySpots.length > 0 ? 'Refresh' : 'Find Nearby'}
          </button>
        </div>
        <p className="text-[11px] text-slate-500">Nearby places are from OpenStreetMap contributors; coverage varies by area.</p>
        {nearbyError && <p className="text-[11px] text-slate-600">{nearbyError}</p>}
        {nearbySpots.length > 0 && (
          <div className="space-y-1">
            {nearbySpots.map((spot) => (
              <div key={spot.id} className="flex items-center justify-between gap-2 text-slate-700">
                <button
                  type="button"
                  onClick={() => {
                    setSelectedMarkerId(spot.id);
                    setFocusPoint(spot.position);
                  }}
                  className="truncate text-left hover:text-orange-800"
                >
                  {spot.name}
                </button>
                <a
                  href={buildDirectionsUrlForPoint(spot.position, originPoint)}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={`Directions to ${spot.name}`}
                  className="text-orange-700 hover:text-orange-900"
                >
                  <Navigation className="w-3 h-3" />
                </a>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
