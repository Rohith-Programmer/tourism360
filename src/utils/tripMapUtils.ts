import { COMMUNITY_INITIATIVES } from '../data/communityEmpowerment';
import { POPULAR_DESTINATIONS } from '../data/destinations';
import { HIDDEN_INDIA_CULTURE } from '../data/hiddenIndia';
import { HIDDEN_INDIA_PLACES } from '../data/hiddenIndiaPlaces';
import { INDIAN_STATES_AND_UTS } from '../data/indianStates';
import type { TripPlan } from '../types/tourism';
import {
  buildOpenStreetMapDirectionsUrl,
  buildOpenStreetMapLocationUrl,
  buildOpenStreetMapSearchUrl,
} from './openStreetMap';

export type MapPinCategory =
  | 'origin'
  | 'destination'
  | 'saved_stop'
  | 'attraction'
  | 'hotel'
  | 'restaurant';

export interface LatLngPoint {
  lat: number;
  lng: number;
}

export interface TripMapCandidate {
  id: string;
  name: string;
  category: MapPinCategory;
  /** Query string used with the configured geocoding service when coordinates are missing. */
  searchQuery: string;
  /** Human-readable location/context string before geocoding. */
  locationHint: string;
  description: string;
  /** All itinerary day numbers associated with this place (empty for trip-level pins). */
  dayNumbers: number[];
  /** Verified coordinates from the catalog if already known; undefined means resolve by geocoding. */
  coordinates?: LatLngPoint;
  coordinateSource?: 'catalog' | 'geocoder';
  mapUrl?: string;
  priceHint?: string;
  /** Lower number = resolved earlier when capping automatic geocoding lookups. */
  priority: number;
}

export interface ResolvedTripMapMarker {
  id: string;
  name: string;
  category: MapPinCategory;
  position: LatLngPoint;
  locationLabel: string;
  description: string;
  dayNumbers: number[];
  mapUrl: string;
  rating?: number | null;
  priceHint?: string;
  source: 'catalog' | 'geocoder' | 'nearby';
}

/**
 * Validates that lat/lng are finite numbers within WGS84 bounds and not the null-island placeholder (0, 0).
 */
export function isValidLatLng(lat: unknown, lng: unknown): boolean {
  if (typeof lat !== 'number' || typeof lng !== 'number') return false;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return false;
  if (Math.abs(lat) < 0.0001 && Math.abs(lng) < 0.0001) return false;
  return true;
}

export function normalizePlaceKey(value: string): string {
  return (value || '')
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function sanitizeExternalUrl(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return u.toString();
  } catch {
    return null;
  }
}

export function buildPlaceSearchUrl(query: string): string {
  return buildOpenStreetMapSearchUrl(query);
}

export function buildDirectionsUrlForPoint(
  destination: LatLngPoint | string,
  origin?: LatLngPoint | string | null
): string {
  if (typeof destination === 'string') return buildPlaceSearchUrl(destination);
  if (!isValidLatLng(destination.lat, destination.lng)) return buildPlaceSearchUrl('India');
  if (origin && typeof origin !== 'string' && isValidLatLng(origin.lat, origin.lng)) {
    return buildOpenStreetMapDirectionsUrl(destination, origin);
  }
  return buildOpenStreetMapLocationUrl(destination);
}

export function buildMultiStopDirectionsUrl(
  stops: Array<{ position?: LatLngPoint; searchQuery?: string; name: string }>,
  travelMode?: 'DRIVING' | 'TWO_WHEELER' | 'TRANSIT' | 'WALKING'
): string {
  const points = stops
    .map((stop) => stop.position)
    .filter((point): point is LatLngPoint => Boolean(point && isValidLatLng(point.lat, point.lng)));
  if (points.length >= 2) {
    const route = points.map((point) => `${point.lat},${point.lng}`).join(';');
    return `https://www.openstreetmap.org/directions?engine=fossgis_osrm_car&route=${encodeURIComponent(route)}`;
  }
  if (stops.length > 0) return buildPlaceSearchUrl(stops[0].searchQuery || stops[0].name);
  return buildPlaceSearchUrl('India');
}

/**
 * Looks up verified coordinates from the app's curated destination/state catalogs.
 * Returns null when no genuine match exists — never falls back to a fake center-of-India pin.
 */
export function resolveCatalogCoordinates(placeText: string): LatLngPoint | null {
  const q = normalizePlaceKey(placeText);
  if (!q) return null;

  // 1. Exact/strong match against Popular Destinations
  const destMatch = POPULAR_DESTINATIONS.find((d) => {
    const name = normalizePlaceKey(d.name);
    const city = normalizePlaceKey(d.city);
    const loc = normalizePlaceKey(d.location);
    return (
      (name.length >= 3 && (q === name || q.includes(name) || name.includes(q))) ||
      (city.length >= 3 && (q === city || q.includes(city))) ||
      (loc.length >= 4 && q.includes(loc))
    );
  });
  if (destMatch && isValidLatLng(destMatch.coordinates.lat, destMatch.coordinates.lng)) {
    return { lat: destMatch.coordinates.lat, lng: destMatch.coordinates.lng };
  }

  // 2. Hidden India places that explicitly carry verified coordinates
  const hiddenMatch = HIDDEN_INDIA_PLACES.find((p) => {
    if (!p.coordinates || !isValidLatLng(p.coordinates.lat, p.coordinates.lng)) return false;
    const name = normalizePlaceKey(p.name);
    return name.length >= 4 && (q === name || q.includes(name));
  });
  if (hiddenMatch?.coordinates) {
    return { lat: hiddenMatch.coordinates.lat, lng: hiddenMatch.coordinates.lng };
  }

  // 3. State capitals / state names (only when input genuinely names that capital or state)
  const stateMatch = INDIAN_STATES_AND_UTS.find((s) => {
    const capital = normalizePlaceKey(s.capital);
    const stateName = normalizePlaceKey(s.name);
    return (
      (capital.length >= 3 && q.includes(capital)) ||
      (stateName.length >= 4 && q === stateName)
    );
  });
  if (stateMatch && isValidLatLng(stateMatch.coordinates.lat, stateMatch.coordinates.lng)) {
    return { lat: stateMatch.coordinates.lat, lng: stateMatch.coordinates.lng };
  }

  return null;
}

/**
 * Extracts explicit short restaurant/cafe/eatery names from a day's foodAndRestaurants note.
 * Avoids emitting generic prose sentences as bogus map searches.
 */
export function extractRestaurantMentions(text?: string): string[] {
  if (!text || typeof text !== 'string') return [];
  const trimmed = text.trim();
  if (!trimmed) return [];

  // Split by common separators and keep concise venue-like fragments
  const rawParts = trimmed
    .split(/[\n;|•]+|(?:\s+and\s+)/i)
    .flatMap((chunk) => chunk.split(','))
    .map((s) =>
      s
        .replace(/^(breakfast|lunch|dinner|snacks?|try|visit|eat at|dine at|lunch at|dinner at|breakfast at|meal at|food)\s*[:\-–]?\s*/i, '')
        .replace(/\([^)]*\)/g, '')
        .replace(/[.!?]+$/g, '')
        .trim()
    )
    .filter(Boolean);

  const venueKeywordRe =
    /\b(restaurant|cafe|café|dhaba|kitchen|bhojanalaya|bhojnalaya|bhavan|bhawan|sweets|sweet shop|misthan|bhandar|bakery|halwai|house|palace|hotel|mess|tiffins?|tiffin|darbar|mahal|lassi|chaat|chai|paratha|biryani|bistro|eatery|canteen|garden)\b/i;
  const genericSkipRe =
    /^(local|traditional|authentic|street food|vegetarian|non-veg|veg|home-?cooked|regional|seasonal|south indian|north indian|breakfast|lunch|dinner|snacks?|tea|coffee|fresh|budget|mid-range|meals?)\b/i;

  const seen = new Set<string>();
  const results: string[] = [];

  for (const part of rawParts) {
    if (part.length < 4 || part.length > 56) continue;
    const words = part.split(/\s+/);
    if (words.length > 7) continue;
    if (genericSkipRe.test(part) && !venueKeywordRe.test(part)) continue;
    // Require either a venue keyword or Title-Cased proper noun style (at least 2 capitalized words)
    const capWords = words.filter((w) => /^[A-Z][a-z'’\-]+/.test(w)).length;
    if (!venueKeywordRe.test(part) && capWords < 2) continue;

    const key = normalizePlaceKey(part);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    results.push(part);
    if (results.length >= 2) break;
  }

  return results;
}

function shortenText(text: string | undefined, maxLen = 150): string {
  const clean = (text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

function getCatalogEntryById(id: string): {
  name: string;
  location: string;
  state: string;
  description: string;
  category: string;
  coordinates?: LatLngPoint;
  mapUrl?: string;
} | null {
  const pop = POPULAR_DESTINATIONS.find((d) => d.id === id);
  if (pop) {
    return {
      name: pop.name,
      location: pop.location,
      state: pop.state,
      description: pop.description,
      category: pop.category,
      coordinates: isValidLatLng(pop.coordinates.lat, pop.coordinates.lng)
        ? { lat: pop.coordinates.lat, lng: pop.coordinates.lng }
        : undefined,
      mapUrl: pop.coordinates
        ? buildOpenStreetMapLocationUrl(pop.coordinates)
        : buildPlaceSearchUrl(`${pop.name}, ${pop.location}`),
    };
  }

  const hidden = HIDDEN_INDIA_PLACES.find((p) => p.id === id);
  if (hidden) {
    return {
      name: hidden.name,
      location: hidden.location,
      state: hidden.state,
      description: hidden.description,
      category: hidden.subcategory,
      coordinates:
        hidden.coordinates && isValidLatLng(hidden.coordinates.lat, hidden.coordinates.lng)
          ? { lat: hidden.coordinates.lat, lng: hidden.coordinates.lng }
          : undefined,
      mapUrl: hidden.coordinates
        ? buildOpenStreetMapLocationUrl(hidden.coordinates)
        : buildPlaceSearchUrl(`${hidden.name}, ${hidden.location}`),
    };
  }

  const community = COMMUNITY_INITIATIVES.find((c) => c.id === id);
  if (community) {
    return {
      name: community.name,
      location: community.location,
      state: community.state,
      description: community.description,
      category: community.category,
      mapUrl: buildPlaceSearchUrl(`${community.name} ${community.location} ${community.state}`),
    };
  }

  const culture = HIDDEN_INDIA_CULTURE.find((h) => h.id === id);
  if (culture) {
    return {
      name: culture.title,
      location: culture.location,
      state: culture.state,
      description: culture.description,
      category: culture.category,
      mapUrl: buildPlaceSearchUrl(`${culture.title} ${culture.location} ${culture.state}`),
    };
  }

  return null;
}

/**
 * Builds an ordered, deduplicated list of real map candidates from a TripPlan:
 * origin, destination, saved stops, day-wise itinerary attractions, recommended hotels,
 * and explicit dining mentions.
 */
export function buildTripMapCandidates(trip: TripPlan): TripMapCandidate[] {
  const candidates: TripMapCandidate[] = [];
  const byNormalizedName: Record<string, TripMapCandidate> = {};

  const destinationContext = (trip.endingPoint || '').trim() || 'India';

  const addOrMerge = (candidate: TripMapCandidate) => {
    const key = normalizePlaceKey(candidate.name);
    if (!key) return;
    const existing = byNormalizedName[key];
    if (existing) {
      for (const d of candidate.dayNumbers) {
        if (!existing.dayNumbers.includes(d)) {
          existing.dayNumbers.push(d);
        }
      }
      existing.dayNumbers.sort((a, b) => a - b);
      if (!existing.coordinates && candidate.coordinates) {
        existing.coordinates = candidate.coordinates;
        existing.coordinateSource = candidate.coordinateSource;
      }
      if (!existing.description && candidate.description) {
        existing.description = candidate.description;
      }
      if (!existing.priceHint && candidate.priceHint) {
        existing.priceHint = candidate.priceHint;
      }
      if (candidate.priority < existing.priority) {
        existing.priority = candidate.priority;
      }
      return;
    }
    byNormalizedName[key] = candidate;
    candidates.push(candidate);
  };

  // 1. Origin
  if (trip.startingPoint?.trim()) {
    const originText = trip.startingPoint.trim();
    const coords = resolveCatalogCoordinates(originText);
    addOrMerge({
      id: 'origin',
      name: originText,
      category: 'origin',
      searchQuery: `${originText}, India`,
      locationHint: originText,
      description: 'Trip starting point',
      dayNumbers: [],
      coordinates: coords ?? undefined,
      coordinateSource: coords ? 'catalog' : undefined,
      mapUrl: buildPlaceSearchUrl(`${originText}, India`),
      priority: 1,
    });
  }

  // 2. Saved stops / experiences from Popular Destinations, Hidden India, Community Empowerment
  const savedById: Record<string, NonNullable<TripPlan['savedExperiences']>[number]> = {};
  for (const exp of trip.savedExperiences || []) {
    if (exp?.id) savedById[exp.id] = exp;
  }

  const allStopIds = Array.from(
    new Set([
      ...(trip.selectedDestinationIds || []),
      ...Object.keys(savedById),
    ])
  );

  for (const id of allStopIds) {
    const catalog = getCatalogEntryById(id);
    const saved = savedById[id];
    const name = saved?.name || catalog?.name;
    if (!name) continue;
    const loc = saved?.location || catalog?.location || '';
    const state = saved?.state || catalog?.state || '';
    const locHint = [loc, state].filter(Boolean).join(', ') || destinationContext;
    const coords = catalog?.coordinates;
    addOrMerge({
      id: `stop-${id}`,
      name,
      category: 'saved_stop',
      searchQuery: `${name}, ${locHint}, India`,
      locationHint: locHint,
      description: shortenText(saved?.description || catalog?.description || saved?.category || catalog?.category),
      dayNumbers: [],
      coordinates: coords,
      coordinateSource: coords ? 'catalog' : undefined,
      mapUrl: buildPlaceSearchUrl(`${name} ${locHint}`),
      priceHint: saved?.estimatedPrice,
      priority: 2,
    });
  }

  // 3. Day-wise itinerary attractions
  for (const day of trip.itinerary || []) {
    const dayNum = Number(day.day) || 0;
    const daySummary = shortenText(day.highlights || day.title || day.timings, 140);
    for (let i = 0; i < (day.places || []).length; i++) {
      const rawPlace = (day.places[i] || '').trim();
      if (!rawPlace) continue;
      // Only reuse catalog coordinates if the place matches a known destination/hidden place closely
      const exactCatalog = POPULAR_DESTINATIONS.find(
        (d) => normalizePlaceKey(d.name) === normalizePlaceKey(rawPlace)
      );
      const exactHidden = HIDDEN_INDIA_PLACES.find(
        (p) =>
          p.coordinates &&
          isValidLatLng(p.coordinates.lat, p.coordinates.lng) &&
          normalizePlaceKey(p.name) === normalizePlaceKey(rawPlace)
      );
      const coords = exactCatalog?.coordinates
        ? { lat: exactCatalog.coordinates.lat, lng: exactCatalog.coordinates.lng }
        : exactHidden?.coordinates
          ? { lat: exactHidden.coordinates.lat, lng: exactHidden.coordinates.lng }
          : undefined;

      addOrMerge({
        id: `day-${dayNum}-place-${i}`,
        name: rawPlace,
        category: 'attraction',
        searchQuery: `${rawPlace}, ${destinationContext}, India`,
        locationHint: destinationContext,
        description: daySummary || `Planned stop for Day ${dayNum}`,
        dayNumbers: dayNum > 0 ? [dayNum] : [],
        coordinates: coords,
        coordinateSource: coords ? 'catalog' : undefined,
        mapUrl: buildPlaceSearchUrl(`${rawPlace} ${destinationContext}`),
        priority: 3 + Math.min(dayNum, 10) * 0.05,
      });
    }
  }

  // 4. Primary destination (endingPoint)
  if (trip.endingPoint?.trim()) {
    const destText = trip.endingPoint.trim();
    const coords = resolveCatalogCoordinates(destText);
    const sameAsOrigin =
      trip.startingPoint && normalizePlaceKey(trip.startingPoint) === normalizePlaceKey(destText);
    if (!sameAsOrigin) {
      addOrMerge({
        id: 'destination',
        name: destText,
        category: 'destination',
        searchQuery: `${destText}, India`,
        locationHint: destText,
        description: 'Primary trip destination',
        dayNumbers: [],
        coordinates: coords ?? undefined,
        coordinateSource: coords ? 'catalog' : undefined,
        mapUrl: buildPlaceSearchUrl(`${destText}, India`),
        priority: 1.5,
      });
    }
  }

  // 5. Recommended hotels
  for (let i = 0; i < (trip.recommendedHotels || []).length; i++) {
    const h = trip.recommendedHotels?.[i];
    if (!h?.name?.trim()) continue;
    const areaText = (h.area || '').trim();
    const locHint = areaText ? `${areaText}, ${destinationContext}` : destinationContext;
    addOrMerge({
      id: `hotel-${i}`,
      name: h.name.trim(),
      category: 'hotel',
      searchQuery: `${h.name.trim()}, ${locHint}, India`,
      locationHint: locHint,
      description: shortenText([h.type, h.approxPricePerNight].filter(Boolean).join(' · ')),
      dayNumbers: [],
      mapUrl: buildPlaceSearchUrl(`${h.name.trim()} ${locHint}`),
      priceHint: h.approxPricePerNight,
      priority: 5,
    });
  }

  // 6. Explicit restaurant / eatery mentions from itinerary days
  for (const day of trip.itinerary || []) {
    const dayNum = Number(day.day) || 0;
    const mentions = extractRestaurantMentions(day.foodAndRestaurants);
    for (let i = 0; i < mentions.length; i++) {
      const restName = mentions[i];
      addOrMerge({
        id: `rest-${dayNum}-${i}`,
        name: restName,
        category: 'restaurant',
        searchQuery: `${restName}, ${destinationContext}, India`,
        locationHint: destinationContext,
        description: shortenText(`Suggested dining for Day ${dayNum}`),
        dayNumbers: dayNum > 0 ? [dayNum] : [],
        mapUrl: buildPlaceSearchUrl(`${restName} ${destinationContext}`),
        priority: 6,
      });
    }
  }

  return candidates;
}

/**
 * Selects ordered route waypoints for either the full trip or a specific selected day.
 * Capped to keep route-provider requests bounded.
 */
export function selectRouteWaypoints(
  markers: ResolvedTripMapMarker[],
  selectedDay: number | null
): ResolvedTripMapMarker[] {
  if (markers.length === 0) return [];

  if (selectedDay !== null) {
    const dayMarkers = markers.filter(
      (m) =>
        m.dayNumbers.includes(selectedDay) &&
        (m.category === 'attraction' || m.category === 'restaurant' || m.category === 'saved_stop')
    );
    if (dayMarkers.length >= 2) {
      return dayMarkers.slice(0, 25);
    }
    if (dayMarkers.length === 1) {
      const anchor =
        markers.find((m) => m.category === 'destination') ||
        markers.find((m) => m.category === 'origin');
      if (anchor && anchor.id !== dayMarkers[0].id) {
        return [anchor, dayMarkers[0]];
      }
      return dayMarkers;
    }
  }

  const origin = markers.find((m) => m.category === 'origin');
  const destination = markers.find((m) => m.category === 'destination');
  const stops = markers.filter(
    (m) => m.category === 'saved_stop' || m.category === 'attraction'
  );

  // Deduplicate waypoints that share nearly identical coordinates for a clean route line.
  const ordered: ResolvedTripMapMarker[] = [];
  const pushUniqueCoord = (m: ResolvedTripMapMarker | undefined) => {
    if (!m) return;
    const isDup = ordered.some(
      (existing) =>
        Math.abs(existing.position.lat - m.position.lat) < 0.0005 &&
        Math.abs(existing.position.lng - m.position.lng) < 0.0005
    );
    if (!isDup) ordered.push(m);
  };

  pushUniqueCoord(origin);
  for (const s of stops) {
    if (ordered.length >= 24) break;
    pushUniqueCoord(s);
  }
  pushUniqueCoord(destination);

  return ordered.slice(0, 25);
}

export function buildRouteRequestKey(
  waypoints: ResolvedTripMapMarker[],
  travelMode: string
): string {
  if (waypoints.length < 2) return '';
  const coords = waypoints
    .map((w) => `${w.position.lat.toFixed(4)},${w.position.lng.toFixed(4)}`)
    .join('|');
  return `${travelMode}::${coords}`;
}

export function formatDayLabel(dayNumbers: number[]): string {
  if (dayNumbers.length === 0) return '';
  const sorted = Array.from(new Set(dayNumbers)).sort((a, b) => a - b);
  if (sorted.length === 1) return `Day ${sorted[0]}`;
  return `Days ${sorted.join(', ')}`;
}

export function formatDuration(durationMinutes: number): string {
  const mins = Math.max(0, Math.round(durationMinutes));
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

