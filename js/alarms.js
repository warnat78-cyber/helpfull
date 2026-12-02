/**
 * Time & Geofence Alarm Engine + Web Audio API chime + Vibration feedback.
 */

import { haversineMeters } from './geo.js';

export function formatTime24h(ms = Date.now()) {
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

/**
 * Evaluates all enabled alarms against current wall-clock time and GPS coordinates.
 */
export function evaluateAlarms(alarms, { nowMs = Date.now(), currentLat = null, currentLng = null } = {}) {
  const currentHHMM = formatTime24h(nowMs);
  const triggeredList = [];

  for (const alarm of alarms || []) {
    if (!alarm || !alarm.enabled || alarm.triggered) continue;
    if (alarm.snoozeUntil && nowMs < alarm.snoozeUntil) continue;

    if (alarm.kind === 'time') {
      const recentlyFired = alarm.lastTriggeredAt && (nowMs - alarm.lastTriggeredAt) < 65000;
      if (!recentlyFired && alarm.time24h === currentHHMM) {
        triggeredList.push({
          alarm,
          reasonDetail: `Scheduled time reached (${alarm.time24h})`
        });
      }
    } else if (
      alarm.kind === 'geofence' &&
      Number.isFinite(currentLat) &&
      Number.isFinite(currentLng) &&
      Number.isFinite(alarm.lat) &&
      Number.isFinite(alarm.lng)
    ) {
      const dist = haversineMeters(currentLat, currentLng, alarm.lat, alarm.lng);
      const radius = Number(alarm.radiusMeters) || 250;
      if (dist <= radius) {
        triggeredList.push({
          alarm,
          reasonDetail: `Entered ${alarm.placeQuery || alarm.label} (${Math.round(dist)}m <= ${radius}m radius)`
        });
      }
    }
  }

  return triggeredList;
}

export class AlarmAudioController {
  constructor() {
    this.ctx = null;
    this.intervalId = null;
    this.isRinging = false;
  }

  unlock() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      if (!this.ctx) this.ctx = new AudioCtx();
      if (this.ctx.state === 'suspended') {
        this.ctx.resume().catch(() => {});
      }
    } catch {
      // Ignore autoplay restrictions safely
    }
  }

  playChimeOnce() {
    try {
      this.unlock();
      if (!this.ctx) return;

      const now = this.ctx.currentTime;
      const notes = [880, 1174.66, 1396.91];
      notes.forEach((freq, idx) => {
        const osc = this.ctx.createOscillator();
        const gain = this.ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(freq, now + idx * 0.14);

        gain.gain.setValueAtTime(0.0001, now + idx * 0.14);
        gain.gain.exponentialRampToValueAtTime(0.24, now + idx * 0.14 + 0.03);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.14 + 0.34);

        osc.connect(gain);
        gain.connect(this.ctx.destination);
        osc.start(now + idx * 0.14);
        osc.stop(now + idx * 0.14 + 0.36);
      });
    } catch {
      // Audio unavailable in headless / restricted contexts
    }

    try {
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        navigator.vibrate([260, 120, 260, 120, 420]);
      }
    } catch {
      // Vibration ignored cleanly
    }
  }

  startRinging() {
    this.stopRinging();
    this.isRinging = true;
    this.playChimeOnce();
    this.intervalId = setInterval(() => {
      if (this.isRinging) this.playChimeOnce();
    }, 2000);
  }

  stopRinging() {
    this.isRinging = false;
    if (this.intervalId !== null) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        navigator.vibrate(0);
      }
    } catch {
      // Ignore
    }
  }
}
