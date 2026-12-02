/**
 * Main Application Controller for heroox — NSR GeoAI 24x7
 * Coordinates Leaflet map, high-accuracy watchPosition, throttled Nominatim geocoding,
 * Stop Detection, Web Worker background timer, Screen Wake Lock, Web Speech API,
 * Gemini 2.5 Flash summarizer & agent tools, Alarms, and Export/Webhook sync.
 */

import {
  getLocalDayKey,
  openDB,
  addRecord,
  putRecord,
  deleteRecord,
  getAllRecords,
  getTodayRecords,
  clearAllDatabaseStores,
  loadSettings,
  saveSettings,
  loadSessionState,
  saveSessionState
} from './db.js';
import {
  haversineMeters,
  formatDistance,
  shouldReverseGeocode,
  shouldAcceptSegment,
  reverseGeocodeNominatim,
  searchPlaceNominatim,
  fetchApproximateIpLocation,
  StopDetector,
  getDemoWaypoint
} from './geo.js';
import { evaluateAlarms, AlarmAudioController } from './alarms.js';
import {
  escapeHtml,
  buildDailyExportPayload,
  downloadJsonExport,
  downloadGpxExport,
  downloadHtmlReport,
  renderDailyReportHtml,
  syncToAppsScriptWebhook
} from './export.js';
import { generateTimelineSummary, runAgentTurn } from './gemini.js';

const RING_CIRCUMFERENCE = 113.1;

const state = {
  settings: loadSettings(),
  session: loadSessionState(),
  points: [],
  places: [],
  stops: [],
  summaries: [],
  alarms: [],
  notes: [],
  pins: [],
  chatHistory: [],
  currentPos: null,
  lastGeocodeLat: null,
  lastGeocodeLng: null,
  lastGeocodeAtMs: 0,
  currentArea: 'Detecting your current location...',
  watchId: null,
  wakeLock: null,
  worker: null,
  fallbackTickTimer: null,
  stopDetector: new StopDetector({ radiusMeters: 50, minDurationMs: 5 * 60 * 1000 }),
  audioController: new AlarmAudioController(),
  ringingAlarm: null,
  alarmCheckInFlight: false,
  summaryInFlight: false,
  map: null,
  tileLayer: null,
  mapStyle: 'dark',
  polyline: null,
  currentMarker: null,
  accuracyCircle: null,
  followUser: true,
  pinLayerGroup: null,
  alarmLayerGroup: null,
  stopLayerGroup: null,
  speechRecognition: null,
  isListening: false,
  sheetStateIndex: 1, // 0: peek, 1: mid, 2: full
  lastExportPayload: null,
  lastReportMarkup: ''
};

// Cached DOM Elements
const dom = {};

function cacheDom() {
  const ids = [
    'map', 'map-fallback-overlay', 'map-fallback-coords', 'map-locate-fab',
    'map-search-form', 'map-search-input', 'map-search-btn',
    'gps-status-badge', 'gps-status-text', 'net-status-badge', 'wakelock-badge',
    'geocode-age-text', 'where-am-i-area', 'where-am-i-coords', 'locate-me-btn',
    'location-help-box', 'location-help-text',
    'countdown-ring-btn', 'summary-ring-progress', 'summary-ring-label',
    'open-settings-btn', 'toast-banner', 'bottom-sheet', 'sheet-toggle-btn',
    'stat-elapsed', 'stat-distance', 'stat-speed', 'stat-stops',
    'toggle-tracking-btn', 'toggle-tracking-label', 'center-map-btn', 'follow-toggle-btn', 'demo-route-btn',
    'quick-note-form', 'quick-note-input', 'points-count-badge', 'recent-stops-list',
    'pins-count-badge', 'pinned-places-list', 'notes-count-badge', 'field-notes-list',
    'generate-summary-btn', 'export-json-btn', 'export-gpx-btn', 'export-report-btn', 'sync-webhook-btn',
    'timeline-cards', 'next-summary-hint',
    'time-alarm-form', 'time-alarm-time', 'time-alarm-label',
    'geo-alarm-form', 'geo-alarm-place', 'geo-alarm-radius', 'alarms-list', 'test-chime-btn',
    'clear-chat-btn', 'agent-typing-indicator', 'agent-chat-feed', 'floating-agent-bar', 'voice-mic-btn', 'agent-chat-input',
    'settings-dialog', 'close-settings-btn', 'cancel-settings-btn', 'settings-form',
    'setting-gemini-key', 'setting-webhook-url', 'setting-summary-interval', 'clear-data-btn',
    'alarm-ring-dialog', 'alarm-ring-kind', 'alarm-ring-title', 'alarm-ring-detail',
    'snooze-alarm-btn', 'dismiss-alarm-btn',
    'report-preview-dialog', 'report-preview-body', 'download-html-report-btn',
    'print-report-btn', 'close-report-btn'
  ];
  for (const id of ids) {
    dom[id] = document.getElementById(id);
  }
  dom.tabs = Array.from(document.querySelectorAll('[role="tab"]'));
  dom.panels = Array.from(document.querySelectorAll('[role="tabpanel"]'));
  dom.chipButtons = Array.from(document.querySelectorAll('.chip-btn'));
  dom.mapStage = document.querySelector('.map-stage');
  dom.mapStyleButtons = Array.from(document.querySelectorAll('[data-map-style]'));
}

let toastTimer = null;
function showToast(msg) {
  if (!dom['toast-banner']) return;
  dom['toast-banner'].textContent = msg;
  dom['toast-banner'].hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    dom['toast-banner'].hidden = true;
  }, 3600);
}

function formatDurationHMS(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = String(Math.floor(totalSec / 3600)).padStart(2, '0');
  const m = String(Math.floor((totalSec % 3600) / 60)).padStart(2, '0');
  const s = String(totalSec % 60).padStart(2, '0');
  return `${h}:${m}:${s}`;
}

function formatCountdownMS(ms) {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const m = String(Math.floor(totalSec / 60)).padStart(2, '0');
  const s = String(totalSec % 60).padStart(2, '0');
  return `${m}:${s}`;
}

/* ---------------- LEAFLET MAP ---------------- */

function updateFollowButtonUI() {
  const btn = dom['follow-toggle-btn'];
  if (!btn) return;
  btn.textContent = state.followUser ? 'Follow: On' : 'Follow: Off';
  btn.setAttribute('aria-pressed', state.followUser ? 'true' : 'false');
}

function setMapStyle(styleKey) {
  state.mapStyle = styleKey;
  if (dom.mapStage) {
    dom.mapStage.classList.remove('style-dark', 'style-street', 'style-satellite');
    dom.mapStage.classList.add(`style-${styleKey}`);
  }
  for (const btn of dom.mapStyleButtons || []) {
    btn.classList.toggle('is-active', btn.dataset.mapStyle === styleKey);
  }
  if (!state.map || typeof L === 'undefined') return;
  if (state.tileLayer) {
    state.tileLayer.remove();
  }
  const isSat = styleKey === 'satellite';
  const tileUrl = isSat
    ? 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'
    : 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png';
  const attrib = isSat
    ? 'Tiles &copy; Esri'
    : '&copy; OpenStreetMap contributors';

  state.tileLayer = L.tileLayer(tileUrl, { maxZoom: 19, attribution: attrib }).addTo(state.map);
  state.tileLayer.on('tileerror', () => {
    if (!navigator.onLine && dom['map-fallback-overlay']) {
      dom['map-fallback-overlay'].hidden = false;
    }
  });
}

function initMap() {
  if (typeof L === 'undefined') {
    if (dom['map-fallback-overlay']) dom['map-fallback-overlay'].hidden = false;
    return;
  }

  const hasPoints = state.points.length > 0;
  const startCenter = hasPoints
    ? [state.points[state.points.length - 1].lat, state.points[state.points.length - 1].lng]
    : [22.5, 79.0];

  state.map = L.map(dom.map, {
    zoomControl: false,
    attributionControl: true
  }).setView(startCenter, hasPoints ? 15 : 5);

  L.control.zoom({ position: 'topright' }).addTo(state.map);
  setMapStyle(state.mapStyle || 'dark');

  state.map.on('dragstart', () => {
    state.followUser = false;
    updateFollowButtonUI();
  });

  state.polyline = L.polyline([], {
    color: '#FC4C02',
    weight: 4.5,
    opacity: 0.94,
    lineJoin: 'round'
  }).addTo(state.map);

  state.pinLayerGroup = L.layerGroup().addTo(state.map);
  state.alarmLayerGroup = L.layerGroup().addTo(state.map);
  state.stopLayerGroup = L.layerGroup().addTo(state.map);

  if (typeof ResizeObserver !== 'undefined' && dom.map) {
    const ro = new ResizeObserver(() => {
      state.map?.invalidateSize();
    });
    ro.observe(dom.map);
  }
}

function syncMapOverlays() {
  if (dom['map-fallback-coords'] && state.currentPos) {
    dom['map-fallback-coords'].textContent = `${state.currentPos.lat.toFixed(5)}, ${state.currentPos.lng.toFixed(5)} (${state.currentArea})`;
  }
  if (!state.map || typeof L === 'undefined') return;

  const latLngs = state.points.map((p) => [p.lat, p.lng]);
  state.polyline.setLatLngs(latLngs);

  const focusPos = state.currentPos || (state.points.length ? state.points[state.points.length - 1] : null);
  if (focusPos) {
    const accRadius = Math.max(12, Math.min(4500, Number(focusPos.accuracy) || 20));
    if (!state.accuracyCircle) {
      state.accuracyCircle = L.circle([focusPos.lat, focusPos.lng], {
        radius: accRadius,
        color: focusPos.isApproximate ? '#38BDF8' : '#FC4C02',
        weight: 1,
        fillColor: focusPos.isApproximate ? '#38BDF8' : '#FC4C02',
        fillOpacity: 0.1
      }).addTo(state.map);
    } else {
      state.accuracyCircle.setLatLng([focusPos.lat, focusPos.lng]);
      state.accuracyCircle.setRadius(accRadius);
      state.accuracyCircle.setStyle({
        color: focusPos.isApproximate ? '#38BDF8' : '#FC4C02',
        fillColor: focusPos.isApproximate ? '#38BDF8' : '#FC4C02'
      });
    }

    if (!state.currentMarker) {
      state.currentMarker = L.circleMarker([focusPos.lat, focusPos.lng], {
        radius: 8,
        color: '#FFFFFF',
        weight: 2.5,
        fillColor: focusPos.isApproximate ? '#38BDF8' : '#FC4C02',
        fillOpacity: 1
      }).addTo(state.map);
    } else {
      state.currentMarker.setLatLng([focusPos.lat, focusPos.lng]);
      state.currentMarker.setStyle({
        fillColor: focusPos.isApproximate ? '#38BDF8' : '#FC4C02'
      });
    }
  }

  state.stopLayerGroup.clearLayers();
  for (const stop of state.stops) {
    const mins = Math.max(1, Math.round((stop.durationMs || 0) / 60000));
    L.circleMarker([stop.lat, stop.lng], {
      radius: 7,
      color: '#FEF3C7',
      weight: 2,
      fillColor: '#F59E0B',
      fillOpacity: 0.9
    })
      .bindPopup(`<b>Stop (${mins}m)</b><br>${escapeHtml(stop.placeName)}`)
      .addTo(state.stopLayerGroup);
  }

  state.pinLayerGroup.clearLayers();
  for (const pin of state.pins) {
    const distLabel = Number.isFinite(pin.distanceMeters) ? ` (${formatDistance(pin.distanceMeters)} away)` : '';
    L.marker([pin.lat, pin.lng])
      .bindPopup(`<b>${escapeHtml(pin.placeQuery)}</b><br>${escapeHtml(pin.displayName)}${escapeHtml(distLabel)}`)
      .addTo(state.pinLayerGroup);
  }

  state.alarmLayerGroup.clearLayers();
  for (const alarm of state.alarms) {
    if (alarm.kind === 'geofence' && alarm.enabled && Number.isFinite(alarm.lat)) {
      L.circle([alarm.lat, alarm.lng], {
        radius: Number(alarm.radiusMeters) || 250,
        color: '#38BDF8',
        weight: 1.5,
        dashArray: '5 4',
        fillColor: '#38BDF8',
        fillOpacity: 0.12
      })
        .bindPopup(`<b>Geofence Alarm</b><br>${escapeHtml(alarm.placeQuery)} (${alarm.radiusMeters}m)`)
        .addTo(state.alarmLayerGroup);
    }
  }
}

/* ---------------- WAKE LOCK & WORKER ---------------- */

async function acquireWakeLock() {
  if (!('wakeLock' in navigator)) {
    if (dom['wakelock-badge']) dom['wakelock-badge'].textContent = 'Wake: N/A';
    return;
  }
  try {
    state.wakeLock = await navigator.wakeLock.request('screen');
    if (dom['wakelock-badge']) dom['wakelock-badge'].textContent = 'Wake: Active';
    state.wakeLock.addEventListener('release', () => {
      if (dom['wakelock-badge'] && !state.session.isTracking) {
        dom['wakelock-badge'].textContent = 'Wake: Off';
      }
    });
  } catch {
    if (dom['wakelock-badge']) dom['wakelock-badge'].textContent = 'Wake: Blocked';
  }
}

async function releaseWakeLock() {
  if (state.wakeLock) {
    try {
      await state.wakeLock.release();
    } catch {
      // Ignore
    }
    state.wakeLock = null;
  }
  if (dom['wakelock-badge']) dom['wakelock-badge'].textContent = 'Wake: Off';
}

function initClockWorker() {
  if (typeof Worker !== 'undefined') {
    try {
      state.worker = new Worker('./workers/ticker-worker.js');
      state.worker.addEventListener('message', (event) => {
        if (event.data?.type === 'TICK') {
          onClockTick(event.data.nowMs || Date.now());
        }
      });
      state.worker.postMessage({ type: 'START', intervalMs: 1000 });
      return;
    } catch {
      // Fall back to standard timer if Worker blocked
    }
  }
  state.fallbackTickTimer = setInterval(() => onClockTick(Date.now()), 1000);
}

function onClockTick(nowMs) {
  const intervalMs = (state.settings.summaryIntervalMinutes || 30) * 60 * 1000;

  if (state.session.isTracking) {
    if (!state.session.sessionStartMs) {
      state.session.sessionStartMs = nowMs;
      state.session.nextSummaryAtMs = nowMs + intervalMs;
      saveSessionState(state.session);
    }
    const elapsedMs = Math.max(0, nowMs - state.session.sessionStartMs);
    if (dom['stat-elapsed']) dom['stat-elapsed'].textContent = formatDurationHMS(elapsedMs);

    const remainingMs = Math.max(0, (state.session.nextSummaryAtMs || nowMs + intervalMs) - nowMs);
    if (dom['summary-ring-label']) dom['summary-ring-label'].textContent = formatCountdownMS(remainingMs);
    if (dom['summary-ring-progress']) {
      const ratio = Math.min(1, Math.max(0, remainingMs / intervalMs));
      dom['summary-ring-progress'].style.strokeDashoffset = String(RING_CIRCUMFERENCE * (1 - ratio));
    }

    if (nowMs >= state.session.nextSummaryAtMs && !state.summaryInFlight) {
      state.session.nextSummaryAtMs = nowMs + intervalMs;
      saveSessionState({ nextSummaryAtMs: state.session.nextSummaryAtMs });
      triggerAiSummary('auto');
    }
  } else {
    if (dom['summary-ring-label']) {
      dom['summary-ring-label'].textContent = `${String(state.settings.summaryIntervalMinutes).padStart(2, '0')}:00`;
    }
    if (dom['summary-ring-progress']) {
      dom['summary-ring-progress'].style.strokeDashoffset = '0';
    }
  }

  checkAndFireAlarms(nowMs);
}

/* ---------------- TELEMETRY & GEOCODING ---------------- */

async function ingestGpsCoordinate({
  lat,
  lng,
  accuracy = 12,
  speedKmh = null,
  timestamp = Date.now(),
  overridePlaceName = '',
  modeLabel = 'Live GPS'
}) {
  const dayKey = getLocalDayKey(timestamp);
  const prev = state.points[state.points.length - 1];
  const isSim = modeLabel === 'Sim Walk' || modeLabel === 'Sim Route';
  const segCheck = shouldAcceptSegment({
    prevPoint: prev,
    lat,
    lng,
    accuracy,
    timestamp,
    isSimulated: isSim
  });

  if (!segCheck.acceptPoint) return;

  const segmentDistM = segCheck.addDistanceMeters;
  let computedSpeed = speedKmh;

  if (prev) {
    const deltaHours = Math.max(0.0005, (timestamp - prev.timestamp) / 3600000);
    if (computedSpeed === null) {
      computedSpeed = segmentDistM === 0 ? 0 : Math.min(180, (segmentDistM / 1000) / deltaHours);
    }
    state.session.totalDistanceKm = (state.session.totalDistanceKm || 0) + (segmentDistM / 1000);
  } else if (computedSpeed === null) {
    computedSpeed = 0;
  }

  state.session.lastSpeedKmh = Number(computedSpeed) || 0;
  state.currentPos = { lat, lng, accuracy, timestamp };

  const pointRecord = await addRecord('gpsPoints', {
    lat,
    lng,
    accuracy,
    speedKmh: state.session.lastSpeedKmh,
    timestamp,
    dayKey
  });
  state.points.push(pointRecord);
  saveSessionState({
    totalDistanceKm: state.session.totalDistanceKm,
    lastSpeedKmh: state.session.lastSpeedKmh
  });

  // Update Top Pill Immediately
  if (dom['where-am-i-coords']) {
    dom['where-am-i-coords'].textContent = `${lat.toFixed(5)}, ${lng.toFixed(5)} · ±${Math.round(accuracy)}m`;
  }
  if (dom['gps-status-badge'] && dom['gps-status-text']) {
    dom['gps-status-badge'].className = `status-badge ${modeLabel === 'Sim Route' ? 'status-demo' : 'status-live'}`;
    dom['gps-status-text'].textContent = modeLabel;
  }

  // Smart Reverse Geocode: > 150m moved OR every 3 minutes (throttled for Nominatim)
  let resolvedPlaceName = overridePlaceName || state.currentArea;
  if (overridePlaceName) {
    state.currentArea = overridePlaceName;
    state.lastGeocodeLat = lat;
    state.lastGeocodeLng = lng;
    state.lastGeocodeAtMs = timestamp;
    const visit = await addRecord('placeVisits', {
      placeName: overridePlaceName,
      shortArea: overridePlaceName,
      lat,
      lng,
      timestamp,
      dayKey,
      source: 'demo'
    });
    state.places.push(visit);
    if (dom['where-am-i-area']) dom['where-am-i-area'].textContent = overridePlaceName;
    if (dom['geocode-age-text']) dom['geocode-age-text'].textContent = 'Pinned / Sim';
  } else if (
    shouldReverseGeocode({
      lat,
      lng,
      nowMs: timestamp,
      lastGeocodeLat: state.lastGeocodeLat,
      lastGeocodeLng: state.lastGeocodeLng,
      lastGeocodeAtMs: state.lastGeocodeAtMs
    })
  ) {
    state.lastGeocodeLat = lat;
    state.lastGeocodeLng = lng;
    state.lastGeocodeAtMs = timestamp;
    if (dom['geocode-age-text']) dom['geocode-age-text'].textContent = 'Resolving place...';

    const geo = await reverseGeocodeNominatim(lat, lng);
    if (geo) {
      resolvedPlaceName = geo.shortArea;
      state.currentArea = geo.shortArea;
      const visit = await addRecord('placeVisits', {
        placeName: geo.placeName,
        shortArea: geo.shortArea,
        lat,
        lng,
        timestamp,
        dayKey,
        source: 'nominatim'
      });
      state.places.push(visit);
      if (dom['where-am-i-area']) dom['where-am-i-area'].textContent = geo.shortArea;
      if (dom['geocode-age-text']) {
        dom['geocode-age-text'].textContent = `Verified ${new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
      }
    } else if (dom['geocode-age-text']) {
      dom['geocode-age-text'].textContent = 'Offline Coords';
    }
  }

  // Automatic Stop Detection: <= 50m for > 5 mins
  const stopResult = state.stopDetector.ingestPoint({
    lat,
    lng,
    timestamp,
    placeName: resolvedPlaceName
  });

  if (stopResult.event === 'STOP_STARTED' && stopResult.stop) {
    const saved = await addRecord('stops', { ...stopResult.stop, dayKey });
    stopResult.stop.id = saved.id;
    state.stops.push(saved);
    showToast(`Stopped at ${saved.placeName}`);
  } else if (stopResult.event === 'STOP_ENDED' && stopResult.completedStop) {
    const target = state.stops.find((s) => s.startedAt === stopResult.completedStop.startedAt);
    if (target) {
      target.endedAt = stopResult.completedStop.endedAt;
      target.durationMs = stopResult.completedStop.durationMs;
      await putRecord('stops', target);
    }
  }

  renderDashboard();
  syncMapOverlays();
  if (state.map && state.followUser) {
    if (state.points.length <= 1) state.map.setView([lat, lng], 16);
    else state.map.panTo([lat, lng], { animate: true });
  }
  await checkAndFireAlarms(timestamp);
}

async function locateCurrentUser({ quiet = false } = {}) {
  const locateBtn = dom['locate-me-btn'];
  if (locateBtn) {
    locateBtn.disabled = true;
    locateBtn.textContent = 'Locating...';
  }
  if (dom['gps-status-text']) dom['gps-status-text'].textContent = 'Locating...';
  if (dom['geocode-age-text']) dom['geocode-age-text'].textContent = 'Checking GPS';

  const restoreLocateBtn = () => {
    if (locateBtn) {
      locateBtn.disabled = false;
      locateBtn.textContent = 'Locate Me';
    }
  };

  const applyResolvedPosition = async ({ lat, lng, accuracy, areaLabel = '', isApproximate = false }) => {
    state.followUser = true;
    updateFollowButtonUI();
    state.currentPos = { lat, lng, accuracy, timestamp: Date.now(), isApproximate };
    renderDashboard();

    if (dom['location-help-box']) {
      dom['location-help-box'].hidden = !isApproximate;
    }

    if (dom['gps-status-badge'] && dom['gps-status-text']) {
      if (isApproximate) {
        dom['gps-status-badge'].className = 'status-badge status-approx';
        dom['gps-status-text'].textContent = 'City Approx';
      } else {
        dom['gps-status-badge'].className = 'status-badge status-live';
        dom['gps-status-text'].textContent = state.session.isTracking ? 'Live GPS' : 'GPS Ready';
      }
    }

    if (dom['where-am-i-coords']) {
      dom['where-am-i-coords'].textContent = `${lat.toFixed(5)}, ${lng.toFixed(5)} · ±${Math.round(accuracy)}m`;
    }

    if (state.map) {
      state.map.setView([lat, lng], isApproximate ? 12 : 16, { animate: true });
    }
    syncMapOverlays();

    if (areaLabel) {
      state.currentArea = areaLabel;
      if (dom['where-am-i-area']) dom['where-am-i-area'].textContent = areaLabel;
      if (dom['geocode-age-text']) dom['geocode-age-text'].textContent = isApproximate ? 'IP City Fallback' : 'Detected';
    } else if (navigator.onLine) {
      if (dom['geocode-age-text']) dom['geocode-age-text'].textContent = 'Finding street...';
      const geo = await reverseGeocodeNominatim(lat, lng);
      if (geo) {
        state.currentArea = geo.shortArea;
        if (dom['where-am-i-area']) dom['where-am-i-area'].textContent = geo.shortArea;
        if (dom['geocode-age-text']) {
          dom['geocode-age-text'].textContent = `Live ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
        }
      } else {
        state.currentArea = `${lat.toFixed(4)}, ${lng.toFixed(4)}`;
        if (dom['where-am-i-area']) dom['where-am-i-area'].textContent = state.currentArea;
        if (dom['geocode-age-text']) dom['geocode-age-text'].textContent = 'GPS Coords';
      }
    }
  };

  try {
    if ('geolocation' in navigator) {
      const gpsPos = await new Promise((resolve) => {
        navigator.geolocation.getCurrentPosition(
          (pos) => resolve({ ok: true, pos }),
          (err) => resolve({ ok: false, err }),
          { enableHighAccuracy: true, timeout: 9000, maximumAge: 30000 }
        );
      });

      if (gpsPos.ok) {
        await applyResolvedPosition({
          lat: gpsPos.pos.coords.latitude,
          lng: gpsPos.pos.coords.longitude,
          accuracy: gpsPos.pos.coords.accuracy || 20,
          isApproximate: false
        });
        if (!quiet) showToast(`Located: ${state.currentArea}`);
        return;
      }

      if (dom['location-help-text'] && gpsPos.err?.code === 1) {
        dom['location-help-text'].innerHTML = 'Location permission blocked. Allow <strong>Location</strong> in browser address bar, then click <strong>Locate Me</strong>.';
      } else if (dom['location-help-text']) {
        dom['location-help-text'].innerHTML = 'Exact browser GPS unavailable/timed out. Showing approximate city — enable Location Services and click <strong>Locate Me</strong> for street GPS.';
      }
    }

    const ipLoc = await fetchApproximateIpLocation();
    if (ipLoc) {
      await applyResolvedPosition({
        lat: ipLoc.lat,
        lng: ipLoc.lng,
        accuracy: ipLoc.accuracy,
        areaLabel: ipLoc.shortArea,
        isApproximate: true
      });
      if (!quiet) showToast(`Centered near ${ipLoc.shortArea}`);
      return;
    }

    if (dom['gps-status-badge'] && dom['gps-status-text']) {
      dom['gps-status-badge'].className = 'status-badge status-idle';
      dom['gps-status-text'].textContent = 'Location Off';
    }
    if (dom['location-help-box']) dom['location-help-box'].hidden = false;
    if (!state.points.length && dom['where-am-i-area']) {
      dom['where-am-i-area'].textContent = 'Allow browser Location or click Locate Me';
    }
    if (!quiet) showToast('Could not detect location — allow Location permission in browser.');
  } finally {
    restoreLocateBtn();
  }
}

function startGeolocationWatch() {
  if (!('geolocation' in navigator) || state.watchId !== null) return;
  try {
    state.watchId = navigator.geolocation.watchPosition(
      (pos) => {
        if (dom['location-help-box']) dom['location-help-box'].hidden = true;
        const speedKmh = Number.isFinite(pos.coords.speed) && pos.coords.speed !== null
          ? Math.max(0, pos.coords.speed * 3.6)
          : null;
        ingestGpsCoordinate({
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          accuracy: pos.coords.accuracy || 15,
          speedKmh,
          timestamp: pos.timestamp || Date.now(),
          modeLabel: 'Live GPS'
        });
      },
      (err) => {
        if (dom['gps-status-text']) dom['gps-status-text'].textContent = err.code === 1 ? 'GPS Denied' : 'GPS Search';
        if (dom['location-help-box']) dom['location-help-box'].hidden = false;
        showToast('GPS signal unavailable — allow browser Location or check device GPS.');
      },
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 }
    );
  } catch {
    showToast('Geolocation unavailable in this browser.');
  }
}

function startTracking() {
  state.audioController.unlock();
  if (state.session.isTracking && state.session.gpsWatchEnabled) return;

  const now = Date.now();
  const intervalMs = (state.settings.summaryIntervalMinutes || 30) * 60 * 1000;
  state.session.isTracking = true;
  state.session.gpsWatchEnabled = true;
  if (!state.session.sessionStartMs) state.session.sessionStartMs = now;
  state.session.nextSummaryAtMs = now + intervalMs;
  saveSessionState(state.session);

  acquireWakeLock();
  updateTrackingButtonUI();
  startGeolocationWatch();
  showToast('24h Continuous Tracking started');
}

function stopTracking() {
  state.session.isTracking = false;
  state.session.gpsWatchEnabled = false;
  saveSessionState({ isTracking: false, gpsWatchEnabled: false });

  if (state.watchId !== null && 'geolocation' in navigator) {
    navigator.geolocation.clearWatch(state.watchId);
    state.watchId = null;
  }
  releaseWakeLock();
  updateTrackingButtonUI();
  if (dom['gps-status-badge'] && dom['gps-status-text']) {
    dom['gps-status-badge'].className = 'status-badge status-idle';
    dom['gps-status-text'].textContent = 'Paused';
  }
  showToast('Tracking paused');
}

function updateTrackingButtonUI() {
  const btn = dom['toggle-tracking-btn'];
  const lbl = dom['toggle-tracking-label'];
  if (!btn || !lbl) return;
  if (state.session.isTracking) {
    btn.classList.add('is-recording');
    lbl.textContent = 'Stop 24h Tracking';
  } else {
    btn.classList.remove('is-recording');
    lbl.textContent = 'Start 24h Tracking';
  }
}

async function runDemoStep() {
  state.audioController.unlock();
  if (!state.session.isTracking) {
    const now = Date.now();
    const intervalMs = (state.settings.summaryIntervalMinutes || 30) * 60 * 1000;
    state.session.isTracking = true;
    if (!state.session.sessionStartMs) state.session.sessionStartMs = now;
    if (!state.session.nextSummaryAtMs) state.session.nextSummaryAtMs = now + intervalMs;
    updateTrackingButtonUI();
  }

  let anchorLat = state.session.demoAnchorLat;
  let anchorLng = state.session.demoAnchorLng;
  if (!anchorLat || !anchorLng) {
    anchorLat = state.currentPos?.lat ?? 28.6139;
    anchorLng = state.currentPos?.lng ?? 77.2090;
  }

  const stepIdx = state.session.demoStepIndex || 0;
  const wp = getDemoWaypoint(stepIdx, anchorLat, anchorLng);
  state.session.demoStepIndex = stepIdx + 1;
  state.session.demoAnchorLat = anchorLat;
  state.session.demoAnchorLng = anchorLng;
  saveSessionState({
    demoStepIndex: state.session.demoStepIndex,
    demoAnchorLat: anchorLat,
    demoAnchorLng: anchorLng,
    isTracking: true
  });

  state.followUser = true;
  const now = Date.now();
  if (wp.simDwellMs && state.stopDetector.anchorPoint) {
    state.stopDetector.anchorPoint.timestamp = now - wp.simDwellMs;
  }

  await ingestGpsCoordinate({
    lat: wp.lat,
    lng: wp.lng,
    accuracy: 6,
    speedKmh: wp.speedKmh,
    timestamp: now,
    overridePlaceName: wp.label,
    modeLabel: 'Sim Walk'
  });

  if (state.map) state.map.setView([wp.lat, wp.lng], Math.max(state.map.getZoom(), 15));
}

/* ---------------- SUMMARIES ---------------- */

async function triggerAiSummary(origin = 'manual') {
  if (state.summaryInFlight) return null;
  state.summaryInFlight = true;
  const btn = dom['generate-summary-btn'];
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Summarizing...';
  }

  try {
    const now = Date.now();
    const windowMs = (state.settings.summaryIntervalMinutes || 30) * 60 * 1000;
    const windowStart = now - windowMs;

    const recentPlaces = state.places.filter((p) => p.timestamp >= windowStart);
    const recentStops = state.stops.filter((s) => s.startedAt >= windowStart || (s.endedAt && s.endedAt >= windowStart));
    const recentNotes = state.notes.filter((n) => n.timestamp >= windowStart);

    const aiRes = await generateTimelineSummary({
      apiKey: state.settings.geminiApiKey,
      contextData: {
        windowStartIso: new Date(windowStart).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        windowEndIso: new Date(now).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        distanceKm: state.session.totalDistanceKm || 0,
        recentPlaces: recentPlaces.length ? recentPlaces : state.places.slice(-4),
        recentStops: recentStops.length ? recentStops : state.stops.slice(-3),
        recentNotes: recentNotes.length ? recentNotes : state.notes.slice(-3)
      }
    });

    const summaryRecord = await addRecord('summaries', {
      windowStart,
      windowEnd: now,
      keywords: aiRes.keywords,
      summary: aiRes.summary,
      distanceKm: state.session.totalDistanceKm || 0,
      placesCount: state.places.length,
      source: aiRes.source,
      timestamp: now,
      dayKey: getLocalDayKey(now)
    });

    state.summaries.unshift(summaryRecord);
    renderTimeline();
    showToast(origin === 'auto' ? '30-min AI Timeline summary added' : 'AI Timeline summary generated');
    return summaryRecord;
  } finally {
    state.summaryInFlight = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Generate AI Summary Now';
    }
  }
}

/* ---------------- ALARMS ENGINE ---------------- */

async function checkAndFireAlarms(nowMs) {
  if (state.ringingAlarm || state.alarmCheckInFlight) return;
  const hits = evaluateAlarms(state.alarms, {
    nowMs,
    currentLat: state.currentPos?.lat ?? null,
    currentLng: state.currentPos?.lng ?? null
  });

  if (hits.length === 0) return;

  state.alarmCheckInFlight = true;
  try {
    const firstHit = hits[0];
    firstHit.alarm.triggered = true;
    firstHit.alarm.lastTriggeredAt = nowMs;
    state.ringingAlarm = firstHit.alarm;
    await putRecord('alarms', firstHit.alarm);
    renderAlarms();

    if (dom['alarm-ring-kind']) {
      dom['alarm-ring-kind'].textContent = firstHit.alarm.kind === 'geofence' ? 'Geofence Triggered' : 'Time Alarm Triggered';
    }
    if (dom['alarm-ring-title']) {
      dom['alarm-ring-title'].textContent = firstHit.alarm.label || firstHit.alarm.placeQuery || 'Alarm';
    }
    if (dom['alarm-ring-detail']) {
      dom['alarm-ring-detail'].textContent = firstHit.reasonDetail;
    }

    state.audioController.startRinging();
    if (dom['alarm-ring-dialog'] && !dom['alarm-ring-dialog'].open) {
      dom['alarm-ring-dialog'].showModal();
    }
  } finally {
    state.alarmCheckInFlight = false;
  }
}

/* ---------------- GEMINI 5-TOOL AGENT HANDLERS ---------------- */

function buildToolHandlers() {
  return {
    async searchAndPinLocation({ placeQuery }) {
      const geo = await searchPlaceNominatim(placeQuery, {
        nearLat: state.currentPos?.lat,
        nearLng: state.currentPos?.lng
      });
      let resolved = geo;
      if (!resolved) {
        const baseLat = state.currentPos?.lat ?? 28.6315;
        const baseLng = state.currentPos?.lng ?? 77.2167;
        resolved = {
          query: placeQuery,
          displayName: `${placeQuery} (Offline Approximate Pin)`,
          shortArea: placeQuery,
          lat: baseLat + 0.008,
          lng: baseLng + 0.006
        };
      }
      const distMeters = state.currentPos
        ? haversineMeters(state.currentPos.lat, state.currentPos.lng, resolved.lat, resolved.lng)
        : null;

      const pin = await addRecord('pins', {
        placeQuery,
        displayName: resolved.displayName,
        lat: resolved.lat,
        lng: resolved.lng,
        distanceMeters: distMeters,
        createdAt: Date.now()
      });
      state.pins.push(pin);
      state.followUser = false;
      updateFollowButtonUI();
      renderDashboard();
      syncMapOverlays();
      if (state.map) state.map.setView([resolved.lat, resolved.lng], 15, { animate: true });

      const distText = distMeters !== null ? `${formatDistance(distMeters)} from current location` : 'no active GPS fix yet';
      return {
        ok: true,
        pin,
        message: `Pinned "${placeQuery}" (${resolved.shortArea}) — ${distText}.`
      };
    },

    async setTimeAlarm({ time24h, label }) {
      const cleanTime = String(time24h || '').trim();
      if (!/^\d{1,2}:\d{2}$/.test(cleanTime)) {
        return { ok: false, error: 'Invalid time24h format, expected HH:MM' };
      }
      const [h, m] = cleanTime.split(':');
      const normalizedTime = `${h.padStart(2, '0')}:${m}`;
      const alarm = await addRecord('alarms', {
        kind: 'time',
        time24h: normalizedTime,
        label: String(label || `Alarm ${normalizedTime}`).trim(),
        enabled: true,
        triggered: false,
        lastTriggeredAt: 0,
        createdAt: Date.now()
      });
      state.alarms.push(alarm);
      renderAlarms();
      return {
        ok: true,
        alarm,
        message: `Time alarm set for ${normalizedTime} ("${alarm.label}").`
      };
    },

    async setLocationAlarm({ placeQuery, radiusMeters = 250 }) {
      const geo = await searchPlaceNominatim(placeQuery, {
        nearLat: state.currentPos?.lat,
        nearLng: state.currentPos?.lng
      });
      const radius = Math.max(50, Math.min(5000, Number(radiusMeters) || 250));
      const lat = geo?.lat ?? (state.currentPos?.lat ?? 28.6139);
      const lng = geo?.lng ?? (state.currentPos?.lng ?? 77.2090);
      const alarm = await addRecord('alarms', {
        kind: 'geofence',
        placeQuery,
        label: `Arrive: ${placeQuery}`,
        lat,
        lng,
        radiusMeters: radius,
        enabled: true,
        triggered: false,
        lastTriggeredAt: 0,
        createdAt: Date.now()
      });
      state.alarms.push(alarm);
      renderAlarms();
      syncMapOverlays();
      return {
        ok: true,
        alarm,
        message: `Geofence alarm armed around "${geo?.shortArea || placeQuery}" within ${radius}m.`
      };
    },

    async queryLocationHistory({ question }) {
      const places = state.places.map((p) => ({
        area: p.shortArea || p.placeName,
        time: new Date(p.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      }));
      const stops = state.stops.map((s) => ({
        place: s.placeName,
        minutes: Math.max(1, Math.round((s.durationMs || 0) / 60000)),
        at: new Date(s.startedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      }));
      const latestKeywords = state.summaries[0]?.keywords || [];
      const dist = Number(state.session.totalDistanceKm || 0).toFixed(2);
      const areaList = places.slice(-4).map((p) => `${p.area} (${p.time})`).join(', ') || state.currentArea;

      return {
        ok: true,
        question,
        totalDistanceKm: dist,
        pointsCount: state.points.length,
        places,
        stops,
        notes: state.notes.map((n) => n.text),
        latestKeywords,
        answer: `Today's log: ${dist} km across ${state.points.length} GPS point(s), ${stops.length} stop(s). Recent places: ${areaList}.`
      };
    },

    async controlTracker({ action }) {
      const act = String(action || '').toLowerCase();
      if (act === 'start') {
        startTracking();
        return { ok: true, action: 'start', message: '24-hour GPS tracking started.' };
      }
      if (act === 'stop') {
        stopTracking();
        return { ok: true, action: 'stop', message: '24-hour GPS tracking paused.' };
      }
      if (act === 'summarize_now') {
        const card = await triggerAiSummary('agent');
        return {
          ok: true,
          action: 'summarize_now',
          keywords: card?.keywords || [],
          message: `Generated AI summary with keywords: ${(card?.keywords || []).join(', ')}.`
        };
      }
      return { ok: false, error: `Unsupported action: ${action}` };
    }
  };
}

async function handleAgentPrompt(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return;

  selectTab('agent');
  if (state.sheetStateIndex === 0) cycleSheetHeight(1);

  const userEntry = await addRecord('chatHistory', {
    role: 'user',
    text,
    toolCalls: [],
    timestamp: Date.now()
  });
  state.chatHistory.push(userEntry);
  renderChatFeed();

  if (dom['agent-typing-indicator']) dom['agent-typing-indicator'].hidden = false;
  try {
    const handlers = buildToolHandlers();
    const res = await runAgentTurn({
      apiKey: state.settings.geminiApiKey,
      userText: text,
      history: state.chatHistory.slice(-8),
      toolHandlers: handlers
    });

    const botEntry = await addRecord('chatHistory', {
      role: 'assistant',
      text: res.text,
      toolCalls: (res.toolTraces || []).map((t) => ({ name: t.name, args: t.args })),
      timestamp: Date.now()
    });
    state.chatHistory.push(botEntry);
    renderChatFeed();
  } finally {
    if (dom['agent-typing-indicator']) dom['agent-typing-indicator'].hidden = true;
  }
}

/* ---------------- RENDERERS ---------------- */

function renderDashboard() {
  if (dom['stat-distance']) dom['stat-distance'].textContent = `${(state.session.totalDistanceKm || 0).toFixed(2)} km`;
  if (dom['stat-speed']) dom['stat-speed'].textContent = `${(state.session.lastSpeedKmh || 0).toFixed(1)} km/h`;
  if (dom['stat-stops']) dom['stat-stops'].textContent = String(state.stops.length);
  if (dom['points-count-badge']) dom['points-count-badge'].textContent = `${state.points.length} pts`;
  if (dom['pins-count-badge']) dom['pins-count-badge'].textContent = `${state.pins.length} pins`;
  if (dom['notes-count-badge']) dom['notes-count-badge'].textContent = `${state.notes.length} notes`;

  if (dom['pinned-places-list']) {
    if (!state.pins.length) {
      dom['pinned-places-list'].innerHTML = '<li class="empty-hint">Use the map search bar or AI Agent to pin a place and track distance.</li>';
    } else {
      dom['pinned-places-list'].innerHTML = [...state.pins]
        .reverse()
        .map((pin) => {
          const liveDist = state.currentPos
            ? haversineMeters(state.currentPos.lat, state.currentPos.lng, pin.lat, pin.lng)
            : pin.distanceMeters;
          const distLabel = Number.isFinite(liveDist) ? formatDistance(liveDist) : '--';
          return `
            <li class="p-2 rounded-lg bg-sky-500/10 border border-sky-500/25 flex items-center justify-between gap-2">
              <div class="min-w-0 flex-1">
                <p class="font-bold text-sky-200 truncate">${escapeHtml(pin.placeQuery)}</p>
                <p class="text-[11px] text-slate-400 truncate">${escapeHtml(distLabel)} &middot; ${escapeHtml(pin.displayName)}</p>
              </div>
              <div class="flex items-center gap-1 shrink-0">
                <button type="button" data-pin-fly="${pin.id}" class="btn-secondary text-[10px] px-2 py-1" title="Center map on pin">Fly</button>
                <button type="button" data-pin-alarm="${pin.id}" class="btn-secondary text-[10px] px-2 py-1 text-sky-300" title="Set 250m geofence alert">+Alert</button>
                <button type="button" data-pin-delete="${pin.id}" class="btn-danger-outline text-[10px] px-2 py-1" aria-label="Delete pin">✕</button>
              </div>
            </li>
          `;
        })
        .join('');
    }
  }

  if (dom['field-notes-list']) {
    if (!state.notes.length) {
      dom['field-notes-list'].innerHTML = '<li class="empty-hint">No field notes saved yet.</li>';
    } else {
      dom['field-notes-list'].innerHTML = [...state.notes]
        .reverse()
        .slice(0, 6)
        .map((n) => {
          const t = n.timestamp ? new Date(n.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
          return `
            <li class="p-2 rounded-lg bg-emerald-500/10 border border-emerald-500/25 flex items-center justify-between gap-2">
              <div class="min-w-0 flex-1">
                <p class="text-slate-100 text-xs">${escapeHtml(n.text)}</p>
                <p class="text-[10px] text-slate-400">${escapeHtml(t)}${n.placeName ? ` &middot; ${escapeHtml(n.placeName)}` : ''}</p>
              </div>
              <button type="button" data-note-delete="${n.id}" class="btn-danger-outline text-[10px] px-2 py-1 shrink-0" aria-label="Delete field note">✕</button>
            </li>
          `;
        })
        .join('');
    }
  }

  const list = dom['recent-stops-list'];
  if (!list) return;

  const items = [];
  for (const stop of [...state.stops].reverse().slice(0, 4)) {
    const mins = Math.max(1, Math.round((stop.durationMs || 0) / 60000));
    const timeStr = new Date(stop.startedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    items.push(`
      <li class="p-2 rounded-lg bg-amber-500/10 border border-amber-500/30 flex items-center justify-between gap-2">
        <div>
          <span class="font-bold text-amber-300">Stopped at ${escapeHtml(stop.placeName)}</span>
          <div class="text-[11px] text-slate-400">Started ${escapeHtml(timeStr)} &middot; ${mins} min stay</div>
        </div>
        <span class="text-[10px] font-bold uppercase px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-200">Stop</span>
      </li>
    `);
  }

  for (const place of [...state.places].reverse().slice(0, 5)) {
    const timeStr = new Date(place.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    items.push(`
      <li class="p-2 rounded-lg bg-white/5 border border-white/10 flex items-center justify-between gap-2">
        <div class="min-w-0">
          <p class="font-semibold text-slate-100 truncate">${escapeHtml(place.shortArea || place.placeName)}</p>
          <p class="text-[11px] text-slate-400 font-mono">${Number(place.lat).toFixed(4)}, ${Number(place.lng).toFixed(4)}</p>
        </div>
        <span class="text-[11px] text-slate-400 shrink-0">${escapeHtml(timeStr)}</span>
      </li>
    `);
  }

  list.innerHTML = items.length
    ? items.join('')
    : '<li class="empty-hint">Start tracking to record your live route, detected places, and &gt;5 min stops.</li>';
}

function renderTimeline() {
  const container = dom['timeline-cards'];
  if (!container) return;

  if (dom['next-summary-hint']) {
    dom['next-summary-hint'].textContent = `Auto-runs every ${state.settings.summaryIntervalMinutes || 30} min · Gemini 2.5 Flash JSON`;
  }

  if (!state.summaries.length) {
    container.innerHTML = '<div class="empty-hint">No 30-minute AI summaries yet. Click &ldquo;Generate AI Summary Now&rdquo; after logging movement or notes.</div>';
    return;
  }

  container.innerHTML = state.summaries
    .map((s) => {
      const timeStr = new Date(s.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      const tags = (s.keywords || [])
        .map((kw) => `<span class="keyword-pill">${escapeHtml(kw)}</span>`)
        .join(' ');
      return `
        <article class="section-box space-y-2">
          <div class="flex items-center justify-between gap-2 text-[11px] text-slate-400">
            <span class="font-mono font-semibold text-slate-300">${escapeHtml(timeStr)}</span>
            <span>${Number(s.distanceKm || 0).toFixed(2)} km &middot; ${escapeHtml(s.source || 'ai')}</span>
          </div>
          <div class="flex flex-wrap gap-1.5">${tags}</div>
          <p class="text-xs text-slate-200 leading-relaxed">${escapeHtml(s.summary)}</p>
        </article>
      `;
    })
    .join('');
}

function renderAlarms() {
  const list = dom['alarms-list'];
  if (!list) return;

  if (!state.alarms.length) {
    list.innerHTML = '<li class="empty-hint">No time or geofence alarms set. Ask the AI Agent or create one above.</li>';
    return;
  }

  list.innerHTML = state.alarms
    .map((a) => {
      const badge = a.kind === 'geofence'
        ? `<span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-sky-500/20 text-sky-300">Geofence ${a.radiusMeters || 250}m</span>`
        : `<span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-[#FC4C02]/20 text-orange-300">${escapeHtml(a.time24h)}</span>`;
      const statusText = a.triggered ? 'Triggered' : a.enabled ? 'Armed' : 'Paused';
      return `
        <li class="p-2.5 rounded-xl bg-white/5 border border-white/10 flex items-center justify-between gap-2">
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-1.5 flex-wrap">
              ${badge}
              <span class="font-bold text-slate-100 truncate">${escapeHtml(a.label || a.placeQuery)}</span>
            </div>
            <p class="text-[11px] text-slate-400 mt-0.5">${escapeHtml(statusText)}</p>
          </div>
          <div class="flex items-center gap-1.5 shrink-0">
            <button type="button" data-alarm-toggle="${a.id}" class="btn-secondary text-[11px] px-2 py-1">${a.enabled ? 'Disable' : 'Arm'}</button>
            <button type="button" data-alarm-delete="${a.id}" class="btn-danger-outline text-[11px] px-2 py-1" aria-label="Delete alarm">✕</button>
          </div>
        </li>
      `;
    })
    .join('');
}

function renderChatFeed() {
  const feed = dom['agent-chat-feed'];
  if (!feed) return;

  if (!state.chatHistory.length) {
    feed.innerHTML = `
      <div class="chat-msg chat-assistant">
        <p class="text-[10px] font-bold uppercase tracking-wider text-[#FC4C02] mb-0.5">NSR GeoAI Agent</p>
        <p>Ready with 5 map &amp; memory tools (<code>searchAndPinLocation</code>, <code>setTimeAlarm</code>, <code>setLocationAlarm</code>, <code>queryLocationHistory</code>, <code>controlTracker</code>). Tap the mic or ask anything below.</p>
      </div>
    `;
    return;
  }

  feed.innerHTML = state.chatHistory
    .map((msg) => {
      const isUser = msg.role === 'user';
      const tracesHtml = Array.isArray(msg.toolCalls) && msg.toolCalls.length
        ? `<div class="mb-1">${msg.toolCalls.map((t) => `<span class="tool-trace-badge">⚡ ${escapeHtml(t.name)}</span>`).join('')}</div>`
        : '';
      return `
        <div class="chat-msg ${isUser ? 'chat-user' : 'chat-assistant'}">
          ${!isUser ? '<p class="text-[10px] font-bold uppercase tracking-wider text-[#FC4C02] mb-0.5">NSR GeoAI Agent</p>' : ''}
          ${tracesHtml}
          <p>${escapeHtml(msg.text)}</p>
        </div>
      `;
    })
    .join('');

  feed.scrollTop = feed.scrollHeight;
}

/* ---------------- SHEET & TABS ---------------- */

function selectTab(tabKey) {
  for (const tab of dom.tabs) {
    const selected = tab.dataset.tab === tabKey;
    tab.setAttribute('aria-selected', selected ? 'true' : 'false');
    tab.setAttribute('tabindex', selected ? '0' : '-1');
    if (selected && typeof tab.scrollIntoView === 'function') {
      tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }
  for (const panel of dom.panels) {
    const targetId = `panel-${tabKey}`;
    const active = panel.id === targetId;
    panel.hidden = !active;
    if (active) panel.setAttribute('tabindex', '0');
    else panel.removeAttribute('tabindex');
  }
  if (tabKey === 'map' && state.map) {
    setTimeout(() => state.map.invalidateSize(), 60);
  }
}

function cycleSheetHeight(forceIndex = null) {
  const classes = ['sheet-peek', 'sheet-mid', 'sheet-full'];
  state.sheetStateIndex = forceIndex !== null ? forceIndex : (state.sheetStateIndex + 1) % classes.length;
  const sheet = dom['bottom-sheet'];
  if (!sheet) return;
  sheet.classList.remove(...classes);
  sheet.classList.add(classes[state.sheetStateIndex]);
  if (dom['sheet-toggle-btn']) {
    dom['sheet-toggle-btn'].setAttribute('aria-expanded', state.sheetStateIndex === 2 ? 'true' : 'false');
  }
  if (state.map) setTimeout(() => state.map.invalidateSize(), 260);
}

/* ---------------- VOICE INPUT ---------------- */

function toggleVoiceInput() {
  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRec) {
    showToast('Speech input unsupported in this browser — type in the command bar.');
    dom['agent-chat-input']?.focus();
    return;
  }

  if (state.isListening && state.speechRecognition) {
    state.speechRecognition.stop();
    return;
  }

  const rec = new SpeechRec();
  rec.lang = 'en-US';
  rec.interimResults = false;
  rec.maxAlternatives = 1;
  state.speechRecognition = rec;
  state.isListening = true;
  dom['voice-mic-btn']?.classList.add('is-listening');

  rec.onresult = (event) => {
    const transcript = event.results?.[0]?.[0]?.transcript || '';
    if (dom['agent-chat-input'] && transcript) {
      dom['agent-chat-input'].value = transcript;
      handleAgentPrompt(transcript);
      dom['agent-chat-input'].value = '';
    }
  };
  rec.onerror = () => {
    showToast('Could not capture speech clearly — try typing or tap mic again.');
  };
  rec.onend = () => {
    state.isListening = false;
    dom['voice-mic-btn']?.classList.remove('is-listening');
  };
  rec.start();
}

/* ---------------- EVENT BINDINGS & DIALOGS ---------------- */

function installDialogPolyfillGuards() {
  for (const dlg of document.querySelectorAll('dialog')) {
    dlg.addEventListener('close', () => {
      dlg.returnValue = '';
    });
  }
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const isOutside = (e, dialog) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    for (const dlg of document.querySelectorAll('dialog[closedby="any"]')) {
      let pressedOutside = false;
      dlg.addEventListener('pointerdown', (e) => { pressedOutside = isOutside(e, dlg); });
      dlg.addEventListener('pointerup', (e) => { if (pressedOutside && isOutside(e, dlg)) dlg.close(); });
    }
  }
}

function bindEvents() {
  installDialogPolyfillGuards();

  // Sheet height & accessible tablist keyboard navigation
  dom['sheet-toggle-btn']?.addEventListener('click', () => cycleSheetHeight());
  dom['countdown-ring-btn']?.addEventListener('click', () => selectTab('timeline'));

  dom.tabs.forEach((tab, idx) => {
    tab.addEventListener('click', () => selectTab(tab.dataset.tab));
    tab.addEventListener('keydown', (e) => {
      let nextIdx = null;
      if (e.key === 'ArrowRight') nextIdx = (idx + 1) % dom.tabs.length;
      else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + dom.tabs.length) % dom.tabs.length;
      if (nextIdx !== null) {
        e.preventDefault();
        dom.tabs[nextIdx].focus();
        selectTab(dom.tabs[nextIdx].dataset.tab);
      }
    });
  });

  // Tracking & Map Controls
  dom['toggle-tracking-btn']?.addEventListener('click', () => {
    if (state.session.isTracking) stopTracking();
    else startTracking();
  });

  const handleLocateAction = () => {
    state.followUser = true;
    updateFollowButtonUI();
    locateCurrentUser({ quiet: false });
  };
  dom['locate-me-btn']?.addEventListener('click', handleLocateAction);
  dom['map-locate-fab']?.addEventListener('click', handleLocateAction);

  dom['follow-toggle-btn']?.addEventListener('click', () => {
    state.followUser = !state.followUser;
    updateFollowButtonUI();
    if (state.followUser && state.currentPos && state.map) {
      state.map.panTo([state.currentPos.lat, state.currentPos.lng], { animate: true });
    }
    showToast(state.followUser ? 'Auto-Follow enabled' : 'Auto-Follow paused while browsing map');
  });

  dom['center-map-btn']?.addEventListener('click', () => {
    state.followUser = true;
    updateFollowButtonUI();
    if (state.currentPos && state.map) {
      state.map.setView([state.currentPos.lat, state.currentPos.lng], state.currentPos.isApproximate ? 13 : 16, { animate: true });
      showToast(`Centered at ${state.currentArea}`);
      return;
    }
    if (state.points.length && state.map) {
      const last = state.points[state.points.length - 1];
      state.map.setView([last.lat, last.lng], 16, { animate: true });
      return;
    }
    locateCurrentUser({ quiet: false });
  });

  // Map Toolbar Search & Map Style Layer Switcher
  dom['map-search-form']?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const query = dom['map-search-input']?.value.trim();
    if (!query) return;
    const btn = dom['map-search-btn'];
    if (btn) {
      btn.disabled = true;
      btn.textContent = '...';
    }
    try {
      const res = await buildToolHandlers().searchAndPinLocation({ placeQuery: query });
      dom['map-search-input'].value = '';
      showToast(res.message);
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Pin';
      }
    }
  });

  for (const styleBtn of dom.mapStyleButtons || []) {
    styleBtn.addEventListener('click', () => {
      setMapStyle(styleBtn.dataset.mapStyle || 'dark');
    });
  }

  dom['demo-route-btn']?.addEventListener('click', () => runDemoStep());

  // Pinned Places Delegation (Fly / +Alert 250m / Delete)
  dom['pinned-places-list']?.addEventListener('click', async (e) => {
    const flyBtn = e.target.closest('[data-pin-fly]');
    const alarmBtn = e.target.closest('[data-pin-alarm]');
    const delBtn = e.target.closest('[data-pin-delete]');

    if (flyBtn) {
      const pin = state.pins.find((p) => p.id === Number(flyBtn.dataset.pinFly));
      if (pin && state.map) {
        state.followUser = false;
        updateFollowButtonUI();
        state.map.setView([pin.lat, pin.lng], 16, { animate: true });
        showToast(`Viewing ${pin.placeQuery}`);
      }
    } else if (alarmBtn) {
      const pin = state.pins.find((p) => p.id === Number(alarmBtn.dataset.pinAlarm));
      if (pin) {
        const alarm = await addRecord('alarms', {
          kind: 'geofence',
          placeQuery: pin.placeQuery,
          label: `Arrive: ${pin.placeQuery}`,
          lat: pin.lat,
          lng: pin.lng,
          radiusMeters: 250,
          enabled: true,
          triggered: false,
          lastTriggeredAt: 0,
          createdAt: Date.now()
        });
        state.alarms.push(alarm);
        renderAlarms();
        syncMapOverlays();
        showToast(`250m geofence armed for "${pin.placeQuery}"`);
      }
    } else if (delBtn) {
      const id = Number(delBtn.dataset.pinDelete);
      await deleteRecord('pins', id);
      state.pins = state.pins.filter((p) => p.id !== id);
      renderDashboard();
      syncMapOverlays();
      showToast('Removed pin');
    }
  });

  // Field Note Form & Delete Delegation
  dom['quick-note-form']?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const val = dom['quick-note-input']?.value.trim();
    if (!val) return;
    const note = await addRecord('notes', {
      text: val,
      lat: state.currentPos?.lat ?? null,
      lng: state.currentPos?.lng ?? null,
      placeName: state.currentArea,
      timestamp: Date.now(),
      dayKey: getLocalDayKey()
    });
    state.notes.push(note);
    dom['quick-note-input'].value = '';
    renderDashboard();
    showToast('Field note saved for next 30-min AI summary');
  });

  dom['field-notes-list']?.addEventListener('click', async (e) => {
    const delBtn = e.target.closest('[data-note-delete]');
    if (!delBtn) return;
    const id = Number(delBtn.dataset.noteDelete);
    await deleteRecord('notes', id);
    state.notes = state.notes.filter((n) => n.id !== id);
    renderDashboard();
    showToast('Deleted field note');
  });

  // Timeline & Export Actions
  dom['generate-summary-btn']?.addEventListener('click', () => triggerAiSummary('manual'));

  dom['export-json-btn']?.addEventListener('click', () => {
    const payload = buildDailyExportPayload({
      dayKey: getLocalDayKey(),
      session: state.session,
      points: state.points,
      places: state.places,
      stops: state.stops,
      summaries: state.summaries,
      notes: state.notes,
      pins: state.pins
    });
    downloadJsonExport(payload);
    showToast('Downloaded JSON route & AI export');
  });

  dom['export-gpx-btn']?.addEventListener('click', () => {
    const payload = buildDailyExportPayload({
      dayKey: getLocalDayKey(),
      session: state.session,
      points: state.points,
      places: state.places,
      stops: state.stops,
      summaries: state.summaries,
      notes: state.notes,
      pins: state.pins
    });
    downloadGpxExport(payload);
    showToast('Downloaded GPX route track (.gpx)');
  });

  dom['export-report-btn']?.addEventListener('click', () => {
    const payload = buildDailyExportPayload({
      dayKey: getLocalDayKey(),
      session: state.session,
      points: state.points,
      places: state.places,
      stops: state.stops,
      summaries: state.summaries,
      notes: state.notes,
      pins: state.pins
    });
    state.lastExportPayload = payload;
    state.lastReportMarkup = renderDailyReportHtml(payload);
    if (dom['report-preview-body']) dom['report-preview-body'].innerHTML = state.lastReportMarkup;
    dom['report-preview-dialog']?.showModal();
  });

  dom['download-html-report-btn']?.addEventListener('click', () => {
    if (state.lastExportPayload && state.lastReportMarkup) {
      downloadHtmlReport(state.lastExportPayload, state.lastReportMarkup);
    }
  });
  dom['print-report-btn']?.addEventListener('click', () => window.print());
  dom['close-report-btn']?.addEventListener('click', () => dom['report-preview-dialog']?.close());

  dom['sync-webhook-btn']?.addEventListener('click', async () => {
    const payload = buildDailyExportPayload({
      dayKey: getLocalDayKey(),
      session: state.session,
      points: state.points,
      places: state.places,
      stops: state.stops,
      summaries: state.summaries,
      notes: state.notes,
      pins: state.pins
    });
    const res = await syncToAppsScriptWebhook(state.settings.webhookUrl, payload);
    showToast(res.ok ? `Synced to Webhook (${res.mode})` : res.error);
  });

  // Alarms Forms & List Delegation
  dom['time-alarm-form']?.addEventListener('submit', async (e) => {
    e.preventDefault();
    state.audioController.unlock();
    const time24h = dom['time-alarm-time']?.value;
    const label = dom['time-alarm-label']?.value.trim() || `Alarm ${time24h}`;
    if (!time24h) return;
    await buildToolHandlers().setTimeAlarm({ time24h, label });
    dom['time-alarm-form'].reset();
    showToast(`Time alarm armed for ${time24h}`);
  });

  dom['geo-alarm-form']?.addEventListener('submit', async (e) => {
    e.preventDefault();
    state.audioController.unlock();
    const placeQuery = dom['geo-alarm-place']?.value.trim();
    const radiusMeters = Number(dom['geo-alarm-radius']?.value) || 250;
    if (!placeQuery) return;
    const res = await buildToolHandlers().setLocationAlarm({ placeQuery, radiusMeters });
    dom['geo-alarm-form'].reset();
    if (dom['geo-alarm-radius']) dom['geo-alarm-radius'].value = '250';
    showToast(res.message);
  });

  dom['alarms-list']?.addEventListener('click', async (e) => {
    const toggleBtn = e.target.closest('[data-alarm-toggle]');
    const deleteBtn = e.target.closest('[data-alarm-delete]');
    if (toggleBtn) {
      const id = Number(toggleBtn.dataset.alarmToggle);
      const target = state.alarms.find((a) => a.id === id);
      if (target) {
        target.enabled = !target.enabled;
        if (target.enabled) target.triggered = false;
        await putRecord('alarms', target);
        renderAlarms();
        syncMapOverlays();
      }
    } else if (deleteBtn) {
      const id = Number(deleteBtn.dataset.alarmDelete);
      await deleteRecord('alarms', id);
      state.alarms = state.alarms.filter((a) => a.id !== id);
      renderAlarms();
      syncMapOverlays();
    }
  });

  dom['test-chime-btn']?.addEventListener('click', () => {
    state.audioController.playChimeOnce();
    showToast('Tested Web Audio chime & vibration');
  });

  // Ringing Alarm Dialog Controls
  dom['dismiss-alarm-btn']?.addEventListener('click', () => {
    state.audioController.stopRinging();
    state.ringingAlarm = null;
    dom['alarm-ring-dialog']?.close();
  });

  dom['snooze-alarm-btn']?.addEventListener('click', async () => {
    state.audioController.stopRinging();
    if (state.ringingAlarm) {
      state.ringingAlarm.triggered = false;
      state.ringingAlarm.snoozeUntil = Date.now() + 5 * 60 * 1000;
      await putRecord('alarms', state.ringingAlarm);
      renderAlarms();
    }
    state.ringingAlarm = null;
    dom['alarm-ring-dialog']?.close();
    showToast('Alarm snoozed for 5 minutes');
  });

  // AI Agent Voice + Chat Bar + Quick Chips
  dom['voice-mic-btn']?.addEventListener('click', toggleVoiceInput);
  dom['floating-agent-bar']?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const val = dom['agent-chat-input']?.value.trim();
    if (!val) return;
    dom['agent-chat-input'].value = '';
    await handleAgentPrompt(val);
  });

  dom.chipButtons.forEach((chip) => {
    chip.addEventListener('click', () => handleAgentPrompt(chip.dataset.prompt || chip.textContent));
  });

  dom['clear-chat-btn']?.addEventListener('click', async () => {
    const db = await openDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction('chatHistory', 'readwrite');
      tx.objectStore('chatHistory').clear();
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
    state.chatHistory = [];
    renderChatFeed();
    showToast('Cleared agent chat history');
  });

  // Settings Modal
  dom['open-settings-btn']?.addEventListener('click', () => {
    state.settings = loadSettings();
    if (dom['setting-gemini-key']) dom['setting-gemini-key'].value = state.settings.geminiApiKey;
    if (dom['setting-webhook-url']) dom['setting-webhook-url'].value = state.settings.webhookUrl;
    if (dom['setting-summary-interval']) dom['setting-summary-interval'].value = String(state.settings.summaryIntervalMinutes);
    dom['settings-dialog']?.showModal();
  });
  dom['close-settings-btn']?.addEventListener('click', () => dom['settings-dialog']?.close());
  dom['cancel-settings-btn']?.addEventListener('click', () => dom['settings-dialog']?.close());

  dom['settings-form']?.addEventListener('submit', (e) => {
    e.preventDefault();
    const saved = saveSettings({
      geminiApiKey: dom['setting-gemini-key']?.value.trim() || '',
      webhookUrl: dom['setting-webhook-url']?.value.trim() || '',
      summaryIntervalMinutes: Number(dom['setting-summary-interval']?.value) || 30
    });
    state.settings = saved;
    renderTimeline();
    dom['settings-dialog']?.close();
    showToast('Settings saved locally');
  });

  let clearArmed = false;
  dom['clear-data-btn']?.addEventListener('click', async () => {
    if (!clearArmed) {
      clearArmed = true;
      dom['clear-data-btn'].textContent = 'Confirm Clear All Data?';
      setTimeout(() => {
        clearArmed = false;
        if (dom['clear-data-btn']) dom['clear-data-btn'].textContent = "Reset Today's Data";
      }, 4000);
      return;
    }
    clearArmed = false;
    stopTracking();
    await clearAllDatabaseStores();
    state.points = [];
    state.places = [];
    state.stops = [];
    state.summaries = [];
    state.alarms = [];
    state.notes = [];
    state.pins = [];
    state.chatHistory = [];
    state.session = saveSessionState({
      isTracking: false,
      gpsWatchEnabled: false,
      sessionStartMs: 0,
      nextSummaryAtMs: 0,
      totalDistanceKm: 0,
      lastSpeedKmh: 0,
      demoStepIndex: 0,
      demoAnchorLat: 0,
      demoAnchorLng: 0
    });
    state.stopDetector.reset();
    state.followUser = true;
    updateFollowButtonUI();
    state.currentPos = null;
    state.accuracyCircle?.remove();
    state.accuracyCircle = null;
    state.currentMarker?.remove();
    state.currentMarker = null;
    state.currentArea = 'Detecting your current location...';
    if (dom['where-am-i-area']) dom['where-am-i-area'].textContent = state.currentArea;
    if (dom['where-am-i-coords']) dom['where-am-i-coords'].textContent = 'Waiting for coordinates...';
    if (dom['stat-elapsed']) dom['stat-elapsed'].textContent = '00:00:00';
    renderDashboard();
    renderTimeline();
    renderAlarms();
    renderChatFeed();
    syncMapOverlays();
    dom['clear-data-btn'].textContent = "Reset Today's Data";
    dom['settings-dialog']?.close();
    showToast('All local IndexedDB logs cleared');
    locateCurrentUser({ quiet: true });
  });

  // Visibility & Online / Offline Listeners
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      state.worker?.postMessage({ type: 'PING' });
      if (state.session.isTracking) acquireWakeLock();
    }
  });

  const updateNetStatus = () => {
    if (!dom['net-status-badge']) return;
    const online = navigator.onLine;
    dom['net-status-badge'].textContent = online ? 'Online' : 'Offline';
    dom['net-status-badge'].style.color = online ? '#86EFAC' : '#FDBA74';
  };
  window.addEventListener('online', updateNetStatus);
  window.addEventListener('offline', updateNetStatus);
  updateNetStatus();
}

/* ---------------- BOOTSTRAP ---------------- */

async function bootstrap() {
  cacheDom();
  bindEvents();

  try {
    await openDB();
    const today = getLocalDayKey();
    const [points, places, stops, summaries, alarms, notes, pins, chatHistory] = await Promise.all([
      getTodayRecords('gpsPoints', today),
      getTodayRecords('placeVisits', today),
      getTodayRecords('stops', today),
      getTodayRecords('summaries', today),
      getAllRecords('alarms'),
      getTodayRecords('notes', today),
      getAllRecords('pins'),
      getAllRecords('chatHistory')
    ]);
    state.points = points;
    state.places = places;
    state.stops = stops;
    state.summaries = summaries.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
    state.alarms = alarms;
    state.notes = notes;
    state.pins = pins;
    state.chatHistory = chatHistory.slice(-24);

    if (places.length) {
      state.currentArea = places[places.length - 1].shortArea || places[places.length - 1].placeName;
      if (dom['where-am-i-area']) dom['where-am-i-area'].textContent = state.currentArea;
    }
    if (points.length) {
      const last = points[points.length - 1];
      state.currentPos = last;
      if (dom['where-am-i-coords']) {
        dom['where-am-i-coords'].textContent = `${last.lat.toFixed(5)}, ${last.lng.toFixed(5)} · ±${Math.round(last.accuracy || 10)}m`;
      }
      // Seed StopDetector cleanly from recent trailing points so >5m dwell carries over reloads
      for (const pt of points.slice(-6)) {
        state.stopDetector.ingestPoint({
          lat: pt.lat,
          lng: pt.lng,
          timestamp: pt.timestamp,
          placeName: state.currentArea
        });
      }
    }
  } catch (err) {
    showToast(`Storage warning: ${err?.message || 'IndexedDB unavailable'}`);
  }

  initMap();
  renderDashboard();
  renderTimeline();
  renderAlarms();
  renderChatFeed();
  syncMapOverlays();
  updateTrackingButtonUI();
  updateFollowButtonUI();
  initClockWorker();

  if (state.session.isTracking) {
    acquireWakeLock();
    if (state.session.gpsWatchEnabled) startGeolocationWatch();
    onClockTick(Date.now());
  }

  // Always auto-locate user's real position on startup if no route points recorded today
  if (!state.points.length) {
    void locateCurrentUser({ quiet: true });
  }

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

document.addEventListener('DOMContentLoaded', bootstrap);
