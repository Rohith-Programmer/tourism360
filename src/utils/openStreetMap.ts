import type { LatLngPoint } from './tripMapUtils';

export function buildOpenStreetMapSearchUrl(query: string): string {
  const search = (query || '').trim() || 'India';
  return `https://www.openstreetmap.org/search?query=${encodeURIComponent(search)}`;
}

export function buildOpenStreetMapLocationUrl(point: LatLngPoint, zoom = 16): string {
  return `https://www.openstreetmap.org/?mlat=${point.lat.toFixed(6)}&mlon=${point.lng.toFixed(6)}#map=${zoom}/${point.lat.toFixed(6)}/${point.lng.toFixed(6)}`;
}

export function buildOpenStreetMapDirectionsUrl(
  destination: LatLngPoint,
  origin?: LatLngPoint | null
): string {
  const route = origin
    ? `${origin.lat},${origin.lng};${destination.lat},${destination.lng}`
    : `${destination.lat},${destination.lng}`;
  return `https://www.openstreetmap.org/directions?engine=fossgis_osrm_car&route=${encodeURIComponent(route)}`;
}

