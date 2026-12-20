import React, { ReactNode, useEffect, useMemo } from 'react';
import { MapContainer, TileLayer, useMap } from 'react-leaflet';
import type { LatLngBoundsExpression, LatLngExpression } from 'leaflet';

interface OpenStreetMapViewProps {
  center: LatLngExpression;
  zoom: number;
  className: string;
  children?: ReactNode;
  fitPoints?: Array<[number, number]>;
}

function MapLayoutUpdater({ fitPoints }: { fitPoints: Array<[number, number]> }) {
  const map = useMap();
  const pointsKey = useMemo(() => fitPoints.map((point) => point.join(',')).join('|'), [fitPoints]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      map.invalidateSize();
      if (fitPoints.length > 1) {
        map.fitBounds(fitPoints as LatLngBoundsExpression, { padding: [32, 32], maxZoom: 13 });
      } else if (fitPoints.length === 1) {
        map.setView(fitPoints[0] as LatLngExpression, Math.max(map.getZoom(), 12));
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [map, pointsKey]);

  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => map.invalidateSize());
    observer.observe(map.getContainer());
    return () => observer.disconnect();
  }, [map]);

  return null;
}

export const OpenStreetMapView: React.FC<OpenStreetMapViewProps> = ({
  center,
  zoom,
  className,
  children,
  fitPoints = [],
}) => (
  <MapContainer
    center={center}
    zoom={zoom}
    scrollWheelZoom
    className={className}
    style={{ width: '100%', height: '100%' }}
  >
    <TileLayer
      url="https://tile.openstreetmap.org/{z}/{x}/{y}.png"
      attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>'
    />
    <MapLayoutUpdater fitPoints={fitPoints} />
    {children}
  </MapContainer>
);
