/**
 * IndexedDB & localStorage persistence layer for heroox — NSR GeoAI 24x7.
 */

const DB_NAME = 'nsr_geoai_24x7';
const DB_VERSION = 1;
const SETTINGS_KEY = 'nsr_geoai_settings_v1';
const SESSION_KEY = 'nsr_geoai_session_v1';

export const STORE_NAMES = [
  'gpsPoints',
  'placeVisits',
  'stops',
  'summaries',
  'alarms',
  'notes',
  'pins',
  'chatHistory'
];

let dbPromise = null;

export function getLocalDayKey(ms = Date.now()) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function openDB() {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is not supported in this environment'));
      return;
    }

    const req = indexedDB.open(DB_NAME, DB_VERSION);

    req.onupgradeneeded = (event) => {
      const db = event.target.result;
      for (const storeName of STORE_NAMES) {
        if (!db.objectStoreNames.contains(storeName)) {
          const store = db.createObjectStore(storeName, {
            keyPath: 'id',
            autoIncrement: true
          });
          if (storeName !== 'alarms' && storeName !== 'pins' && storeName !== 'chatHistory') {
            store.createIndex('dayKey', 'dayKey', { unique: false });
          }
          store.createIndex('timestamp', 'timestamp', { unique: false });
        }
      }
    };

    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };

    req.onerror = () => {
      dbPromise = null;
      reject(req.error || new Error('Failed to open IndexedDB'));
    };
  });

  return dbPromise;
}

export async function addRecord(storeName, item) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    const store = tx.objectStore(storeName);
    const payload = { ...item };
    if (payload.id === undefined) delete payload.id;
    const req = store.add(payload);
    req.onsuccess = () => resolve({ ...payload, id: req.result });
    req.onerror = () => reject(req.error);
  });
}

export async function putRecord(storeName, item) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    const store = tx.objectStore(storeName);
    const req = store.put(item);
    req.onsuccess = () => resolve({ ...item, id: req.result });
    req.onerror = () => reject(req.error);
  });
}

export async function deleteRecord(storeName, id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    const req = tx.objectStore(storeName).delete(id);
    req.onsuccess = () => resolve(true);
    req.onerror = () => reject(req.error);
  });
}

export async function getAllRecords(storeName) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

export async function getTodayRecords(storeName, dayKey = getLocalDayKey()) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const store = tx.objectStore(storeName);
    if (!store.indexNames.contains('dayKey')) {
      const req = store.getAll();
      req.onsuccess = () => {
        const list = (req.result || []).filter((item) => !item.dayKey || item.dayKey === dayKey);
        resolve(list);
      };
      req.onerror = () => reject(req.error);
      return;
    }
    const req = store.index('dayKey').getAll(dayKey);
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

export async function clearAllDatabaseStores() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAMES, 'readwrite');
    for (const storeName of STORE_NAMES) {
      tx.objectStore(storeName).clear();
    }
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}

export function loadSettings() {
  const defaults = {
    geminiApiKey: '',
    webhookUrl: '',
    summaryIntervalMinutes: 30
  };
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw);
    return {
      geminiApiKey: typeof parsed.geminiApiKey === 'string' ? parsed.geminiApiKey.trim() : '',
      webhookUrl: typeof parsed.webhookUrl === 'string' ? parsed.webhookUrl.trim() : '',
      summaryIntervalMinutes: [5, 15, 30].includes(Number(parsed.summaryIntervalMinutes))
        ? Number(parsed.summaryIntervalMinutes)
        : 30
    };
  } catch {
    return defaults;
  }
}

export function saveSettings(partial) {
  const merged = { ...loadSettings(), ...partial };
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(merged));
  } catch {
    // Ignore storage quota errors gracefully
  }
  return merged;
}

export function loadSessionState() {
  const today = getLocalDayKey();
  const defaults = {
    dayKey: today,
    isTracking: false,
    gpsWatchEnabled: false,
    sessionStartMs: 0,
    nextSummaryAtMs: 0,
    totalDistanceKm: 0,
    lastSpeedKmh: 0,
    demoStepIndex: 0,
    demoAnchorLat: 0,
    demoAnchorLng: 0
  };
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw);
    if (parsed.dayKey !== today) return defaults;
    return { ...defaults, ...parsed };
  } catch {
    return defaults;
  }
}

export function saveSessionState(partial) {
  const current = loadSessionState();
  const merged = { ...current, ...partial, dayKey: getLocalDayKey() };
  try {
    localStorage.setItem(SESSION_KEY, JSON.stringify(merged));
  } catch {
    // Ignore storage quota errors
  }
  return merged;
}
