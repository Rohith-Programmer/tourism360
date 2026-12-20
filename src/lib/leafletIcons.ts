import L from 'leaflet';
import markerIcon2x from 'leaflet/dist/images/marker-icon-2x.png';
import markerIcon from 'leaflet/dist/images/marker-icon.png';
import markerShadow from 'leaflet/dist/images/marker-shadow.png';

export const defaultLeafletIcon = L.icon({
  iconRetinaUrl: markerIcon2x,
  iconUrl: markerIcon,
  shadowUrl: markerShadow,
  iconSize: [25, 41],
  iconAnchor: [12, 41],
  popupAnchor: [1, -34],
  shadowSize: [41, 41],
});

L.Marker.prototype.options.icon = defaultLeafletIcon;

export function createLeafletDotIcon(color: string, label?: string, scale = 1): L.DivIcon {
  const safeLabel = (label || '').replace(/[&<>"]/g, '');
  const size = Math.round(32 * scale);
  return L.divIcon({
    className: 'tourism-map-marker',
    html: `<span style="display:flex;align-items:center;justify-content:center;width:${size}px;height:${size}px;border:2px solid #fff;border-radius:50%;background:${color};color:#fff;font:700 12px/1 sans-serif;box-shadow:0 2px 6px #0005">${safeLabel}</span>`,
    iconSize: [size, size],
    iconAnchor: [size / 2, size / 2],
    popupAnchor: [0, -size / 2],
  });
}
