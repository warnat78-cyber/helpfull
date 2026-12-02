/**
 * Geo utilities, throttled OpenStreetMap Nominatim geocoding,
 * automatic stop detection (<= 50m for > 5 mins), and indoor demo route steps.
 */

const EARTH_RADIUS_M = 6371000;
const GEOCODE_MIN_DISTANCE_M = 150;
const GEOCODE_MAX_AGE_MS = 3 * 60 * 1000;
const NOMINATIM_MIN_SPACING_MS = 1200;

let lastNominatimCallMs = 0;

export function haversineMeters(lat1, lng1, lat2, lng2) {
  if (
    !Number.isFinite(lat1) ||
    !Number.isFinite(lng1) ||
    !Number.isFinite(lat2) ||
    !Number.isFinite(lng2)
  ) {
    return 0;
  }
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_M * c;
}

export function formatDistance(meters) {
  if (!Number.isFinite(meters) || meters < 0) return '0 m';
  if (meters < 1000) return `${Math.round(meters)} m`;
  return `${(meters / 1000).toFixed(2)} km`;
}

export function shouldReverseGeocode({
  lat,
  lng,
  nowMs = Date.now(),
  lastGeocodeLat = null,
  lastGeocodeLng = null,
  lastGeocodeAtMs = 0
}) {
  if (!lastGeocodeAtMs || lastGeocodeLat === null || lastGeocodeLng === null) {
    return true;
  }
  const elapsedMs = nowMs - lastGeocodeAtMs;
  if (elapsedMs < 4000) return false;
  const movedMeters = haversineMeters(lastGeocodeLat, lastGeocodeLng, lat, lng);
  return movedMeters > GEOCODE_MIN_DISTANCE_M || elapsedMs >= GEOCODE_MAX_AGE_MS;
}

function formatNominatimArea(data, lat, lng) {
  const addr = data?.address || {};
  const street = addr.road || addr.pedestrian || addr.footway || addr.neighbourhood || addr.suburb;
  const locality = addr.suburb || addr.city_district || addr.town || addr.city || addr.county || addr.state;
  const parts = [street, locality].filter((val, idx, arr) => val && arr.indexOf(val) === idx);
  const shortArea = parts.length > 0
    ? parts.join(', ')
    : (data?.name || data?.display_name?.split(',').slice(0, 2).join(',') || `${lat.toFixed(4)}, ${lng.toFixed(4)}`);
  const fullName = data?.display_name || shortArea;
  return {
    shortArea: shortArea.trim(),
    placeName: fullName.trim()
  };
}

export async function reverseGeocodeNominatim(lat, lng, fetchFn = fetch) {
  const now = Date.now();
  const waitMs = Math.max(0, NOMINATIM_MIN_SPACING_MS - (now - lastNominatimCallMs));
  if (waitMs > 0) {
    await new Promise((r) => setTimeout(r, waitMs));
  }
  lastNominatimCallMs = Date.now();

  const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lng)}&zoom=18&addressdetails=1`;
  try {
    const res = await fetchFn(url, {
      headers: { Accept: 'application/json' }
    });
    if (!res.ok) return null;
    const data = await res.json();
    return formatNominatimArea(data, lat, lng);
  } catch {
    return null;
  }
}

export async function searchPlaceNominatim(query, fetchFn = fetch) {
  const trimmed = String(query || '').trim();
  if (!trimmed) return null;

  const now = Date.now();
  const waitMs = Math.max(0, NOMINATIM_MIN_SPACING_MS - (now - lastNominatimCallMs));
  if (waitMs > 0) {
    await new Promise((r) => setTimeout(r, waitMs));
  }
  lastNominatimCallMs = Date.now();

  const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&addressdetails=1&q=${encodeURIComponent(trimmed)}`;
  try {
    const res = await fetchFn(url, {
      headers: { Accept: 'application/json' }
    });
    if (!res.ok) return null;
    const rows = await res.json();
    if (!Array.isArray(rows) || rows.length === 0) return null;
    const top = rows[0];
    const lat = Number(top.lat);
    const lng = Number(top.lon);
    const formatted = formatNominatimArea(top, lat, lng);
    return {
      query: trimmed,
      displayName: top.display_name || formatted.shortArea,
      shortArea: formatted.shortArea,
      lat,
      lng
    };
  } catch {
    return null;
  }
}

/**
 * Automatic Stop Detector:
 * Logs a stop whenever user stays within 50 meters of anchor point for > 5 minutes.
 */
export class StopDetector {
  constructor({ radiusMeters = 50, minDurationMs = 5 * 60 * 1000 } = {}) {
    this.radiusMeters = radiusMeters;
    this.minDurationMs = minDurationMs;
    this.anchorPoint = null;
    this.activeStop = null;
  }

  ingestPoint({ lat, lng, timestamp = Date.now(), placeName = '' }) {
    if (!this.anchorPoint) {
      this.anchorPoint = {
        lat,
        lng,
        timestamp,
        placeName: placeName || 'Current Location'
      };
      return { event: 'ANCHOR_SET', stop: null, completedStop: null };
    }

    const dist = haversineMeters(this.anchorPoint.lat, this.anchorPoint.lng, lat, lng);

    if (dist <= this.radiusMeters) {
      if (placeName) this.anchorPoint.placeName = placeName;
      const dwellMs = Math.max(0, timestamp - this.anchorPoint.timestamp);

      if (dwellMs > this.minDurationMs) {
        if (!this.activeStop) {
          this.activeStop = {
            placeName: this.anchorPoint.placeName || 'Detected Location',
            lat: this.anchorPoint.lat,
            lng: this.anchorPoint.lng,
            startedAt: this.anchorPoint.timestamp,
            endedAt: timestamp,
            durationMs: dwellMs
          };
          return { event: 'STOP_STARTED', stop: { ...this.activeStop }, completedStop: null };
        }
        this.activeStop.endedAt = timestamp;
        this.activeStop.durationMs = dwellMs;
        if (placeName) this.activeStop.placeName = placeName;
        return { event: 'STOP_UPDATED', stop: { ...this.activeStop }, completedStop: null };
      }

      return { event: 'DWELLING', dwellMs, stop: null, completedStop: null };
    }

    // Left the 50m radius -> close active stop if one was recorded and move anchor.
    let completedStop = null;
    if (this.activeStop) {
      this.activeStop.endedAt = timestamp;
      this.activeStop.durationMs = Math.max(this.activeStop.durationMs, timestamp - this.activeStop.startedAt);
      completedStop = { ...this.activeStop };
    }

    this.anchorPoint = {
      lat,
      lng,
      timestamp,
      placeName: placeName || 'Detected Location'
    };
    this.activeStop = null;

    return {
      event: completedStop ? 'STOP_ENDED' : 'MOVED',
      stop: null,
      completedStop
    };
  }

  reset() {
    this.anchorPoint = null;
    this.activeStop = null;
  }
}

// Realistic New Delhi route loop for indoor/browser simulator testing
const DEMO_WAYPOINTS = [
  { lat: 28.6129, lng: 77.2295, label: 'India Gate Circle, New Delhi', speedKmh: 6.4 },
  { lat: 28.6147, lng: 77.2226, label: 'Kartavya Path East, New Delhi', speedKmh: 9.2 },
  { lat: 28.6164, lng: 77.2155, label: 'Rafi Marg Crossing, New Delhi', speedKmh: 11.8 },
  { lat: 28.6165, lng: 77.2156, label: 'Central Vista Lawn Stop, New Delhi', speedKmh: 0.4, simDwellMs: 360000 },
  { lat: 28.6229, lng: 77.2141, label: 'Janpath Market Lane, New Delhi', speedKmh: 10.5 },
  { lat: 28.6315, lng: 77.2167, label: 'Connaught Place Outer Circle, New Delhi', speedKmh: 13.4 }
];

export function getDemoWaypoint(stepIndex) {
  const idx = Math.abs(stepIndex) % DEMO_WAYPOINTS.length;
  return { ...DEMO_WAYPOINTS[idx], stepIndex: idx };
}
