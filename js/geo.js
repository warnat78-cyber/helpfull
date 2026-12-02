/**
 * Geo utilities, throttled OpenStreetMap Nominatim geocoding,
 * IP-based city fallback (for desktops without GPS), automatic stop detection
 * (<= 50m for > 5 mins), and relative demo route steps near user location.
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

export function shouldAcceptSegment({
  prevPoint = null,
  lat,
  lng,
  accuracy = 15,
  timestamp = Date.now(),
  isSimulated = false
}) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return { acceptPoint: false, addDistanceMeters: 0 };
  }
  if (!prevPoint) {
    return { acceptPoint: true, addDistanceMeters: 0 };
  }

  const distM = haversineMeters(prevPoint.lat, prevPoint.lng, lat, lng);
  if (isSimulated) {
    return { acceptPoint: true, addDistanceMeters: distM };
  }

  // Reject coarse accuracy spikes (>150m) if previous fix was already much sharper
  if (accuracy > 150 && (prevPoint.accuracy || 50) <= 60) {
    return { acceptPoint: false, addDistanceMeters: 0 };
  }

  // Filter out stationary indoor GPS jitter (< max(5m, 30% of accuracy capped at 18m))
  const jitterFloorM = Math.max(5, Math.min(18, (accuracy || 12) * 0.3));
  const dtSec = Math.max(0.5, (timestamp - (prevPoint.timestamp || timestamp)) / 1000);
  const impliedSpeedMs = distM / dtSec;

  // Reject impossible teleport glitch (> 90 m/s = 324 km/h) on live GPS
  if (impliedSpeedMs > 90) {
    return { acceptPoint: false, addDistanceMeters: 0 };
  }

  return {
    acceptPoint: true,
    addDistanceMeters: distM >= jitterFloorM ? distM : 0
  };
}

export async function searchPlaceNominatim(query, fetchOrOpts = fetch, maybeFetch = fetch) {
  let fetchFn = typeof fetchOrOpts === 'function' ? fetchOrOpts : maybeFetch;
  let nearLat = null;
  let nearLng = null;
  if (fetchOrOpts && typeof fetchOrOpts === 'object') {
    nearLat = Number.isFinite(fetchOrOpts.nearLat) ? fetchOrOpts.nearLat : null;
    nearLng = Number.isFinite(fetchOrOpts.nearLng) ? fetchOrOpts.nearLng : null;
    if (typeof fetchOrOpts.fetchFn === 'function') fetchFn = fetchOrOpts.fetchFn;
  }

  const trimmed = String(query || '').trim();
  if (!trimmed) return null;

  const now = Date.now();
  const waitMs = Math.max(0, NOMINATIM_MIN_SPACING_MS - (now - lastNominatimCallMs));
  if (waitMs > 0) {
    await new Promise((r) => setTimeout(r, waitMs));
  }
  lastNominatimCallMs = Date.now();

  let biasParam = '';
  if (nearLat !== null && nearLng !== null) {
    // Prefer places near user's current city (~0.35 deg viewbox, non-exclusive)
    const box = [nearLng - 0.35, nearLat + 0.35, nearLng + 0.35, nearLat - 0.35]
      .map((n) => n.toFixed(4))
      .join(',');
    biasParam = `&viewbox=${encodeURIComponent(box)}&bounded=0`;
  }

  const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&addressdetails=1${biasParam}&q=${encodeURIComponent(trimmed)}`;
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
 * Fallback city/region locator for laptops where OS/browser Location permission
 * is disabled or timed out indoors. Never overrides high-accuracy GPS.
 */
export async function fetchApproximateIpLocation(fetchFn = fetch) {
  const tryFetchJson = async (url) => {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeoutId = controller ? setTimeout(() => controller.abort(), 4500) : null;
    try {
      const res = await fetchFn(url, {
        headers: { Accept: 'application/json' },
        signal: controller?.signal
      });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  };

  const d1 = await tryFetchJson('https://ipwho.is/');
  if (d1 && d1.success !== false && Number.isFinite(Number(d1.latitude)) && Number.isFinite(Number(d1.longitude))) {
    const parts = [d1.city, d1.region, d1.country].filter(Boolean);
    const area = parts.slice(0, 2).join(', ') || 'Approximate City';
    return {
      lat: Number(d1.latitude),
      lng: Number(d1.longitude),
      accuracy: 4500,
      shortArea: `${area} (Approx IP)`,
      placeName: parts.join(', '),
      isApproximate: true
    };
  }

  const d2 = await tryFetchJson('https://get.geojs.io/v1/ip/geo.json');
  if (d2 && Number.isFinite(Number(d2.latitude)) && Number.isFinite(Number(d2.longitude))) {
    const parts = [d2.city, d2.region, d2.country].filter(Boolean);
    const area = parts.slice(0, 2).join(', ') || 'Approximate City';
    return {
      lat: Number(d2.latitude),
      lng: Number(d2.longitude),
      accuracy: 5000,
      shortArea: `${area} (Approx IP)`,
      placeName: parts.join(', '),
      isApproximate: true
    };
  }

  return null;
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

// Relative offsets (~250m-500m per leg) anchored around whatever city/lat/lng the user is currently in
const DEMO_RELATIVE_STEPS = [
  { dLat: 0.0000, dLng: 0.0000, label: 'Start Point (Near You)', speedKmh: 5.8 },
  { dLat: 0.0022, dLng: 0.0028, label: 'East Block Walk (Demo)', speedKmh: 7.4 },
  { dLat: 0.0044, dLng: 0.0008, label: 'North Turn Junction (Demo)', speedKmh: 9.6 },
  { dLat: 0.0045, dLng: 0.0009, label: 'Rest Stop Zone (Demo >5m)', speedKmh: 0.3, simDwellMs: 360000 },
  { dLat: 0.0018, dLng: -0.0024, label: 'West Return Lane (Demo)', speedKmh: 10.2 },
  { dLat: 0.0001, dLng: -0.0002, label: 'Finish Near Origin (Demo)', speedKmh: 6.1 }
];

export function getDemoWaypoint(stepIndex, anchorLat = 28.6139, anchorLng = 77.2090) {
  const baseLat = Number.isFinite(anchorLat) ? anchorLat : 28.6139;
  const baseLng = Number.isFinite(anchorLng) ? anchorLng : 77.2090;
  const idx = Math.abs(stepIndex) % DEMO_RELATIVE_STEPS.length;
  const step = DEMO_RELATIVE_STEPS[idx];
  return {
    lat: Number((baseLat + step.dLat).toFixed(6)),
    lng: Number((baseLng + step.dLng).toFixed(6)),
    label: step.label,
    speedKmh: step.speedKmh,
    simDwellMs: step.simDwellMs || 0,
    stepIndex: idx
  };
}
