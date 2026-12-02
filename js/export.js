/**
 * JSON export, printable HTML/PDF daily report renderer,
 * and optional Google Apps Script webhook sync.
 */

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function buildDailyExportPayload({
  dayKey,
  session,
  points = [],
  places = [],
  stops = [],
  summaries = [],
  notes = [],
  pins = []
}) {
  return {
    appName: 'heroox — NSR GeoAI 24x7',
    exportedAt: new Date().toISOString(),
    dayKey,
    metrics: {
      totalDistanceKm: Number((session?.totalDistanceKm || 0).toFixed(3)),
      totalPoints: points.length,
      detectedPlacesCount: places.length,
      stopsCount: stops.length,
      aiSummariesCount: summaries.length
    },
    placesVisited: places,
    stopsDetected: stops,
    aiTimelineSummaries: summaries,
    fieldNotes: notes,
    pinnedLocations: pins,
    routePoints: points
  };
}

export function downloadJsonExport(payload) {
  const json = JSON.stringify(payload, null, 2);
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `heroox-nsr-geoai-${payload.dayKey || 'export'}.json`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Generates standard GPX 1.1 track + waypoints XML compatible with Strava/Google Earth/Garmin.
 */
export function buildGpxString(payload) {
  const name = escapeHtml(`heroox NSR GeoAI (${payload.dayKey || 'track'})`);
  const waypoints = (payload.pinnedLocations || [])
    .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng))
    .map(
      (p) =>
        `  <wpt lat="${Number(p.lat).toFixed(6)}" lon="${Number(p.lng).toFixed(6)}"><name>${escapeHtml(p.placeQuery || p.displayName)}</name></wpt>`
    )
    .join('\n');

  const trackPoints = (payload.routePoints || [])
    .filter((pt) => Number.isFinite(pt.lat) && Number.isFinite(pt.lng))
    .map((pt) => {
      const iso = pt.timestamp ? new Date(pt.timestamp).toISOString() : new Date().toISOString();
      return `      <trkpt lat="${Number(pt.lat).toFixed(6)}" lon="${Number(pt.lng).toFixed(6)}"><time>${iso}</time></trkpt>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="heroox NSR GeoAI 24x7" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata><name>${name}</name><time>${escapeHtml(payload.exportedAt || new Date().toISOString())}</time></metadata>
${waypoints ? `${waypoints}\n` : ''}  <trk>
    <name>${name}</name>
    <trkseg>
${trackPoints}
    </trkseg>
  </trk>
</gpx>`;
}

export function downloadGpxExport(payload) {
  const gpx = buildGpxString(payload);
  const blob = new Blob([gpx], { type: 'application/gpx+xml' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `heroox-nsr-geoai-${payload.dayKey || 'route'}.gpx`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function downloadHtmlReport(payload, reportMarkup) {
  const fullDoc = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>heroox — NSR GeoAI 24x7 Report (${escapeHtml(payload.dayKey)})</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; margin: 24px; color: #111827; background: #ffffff; }
    h1, h2 { color: #0B0D10; }
    .tag { display: inline-block; padding: 2px 8px; margin: 2px; border-radius: 9999px; background: #FFF0EB; border: 1px solid #FC4C02; color: #C23B00; font-size: 12px; font-weight: 700; }
    table { width: 100%; border-collapse: collapse; margin: 12px 0; font-size: 13px; }
    th, td { border: 1px solid #E5E7EB; padding: 6px 8px; text-align: left; }
    th { background: #F8FAFC; }
    .card { border: 1px solid #E5E7EB; border-radius: 10px; padding: 12px; margin-bottom: 10px; }
  </style>
</head>
<body>${reportMarkup}</body>
</html>`;
  const blob = new Blob([fullDoc], { type: 'text/html' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `heroox-nsr-geoai-report-${payload.dayKey || 'daily'}.html`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function renderDailyReportHtml(payload) {
  const m = payload.metrics || {};
  const summariesHtml = (payload.aiTimelineSummaries || []).length
    ? payload.aiTimelineSummaries
        .map((s) => {
          const tags = (s.keywords || [])
            .map((kw) => `<span class="tag inline-block px-2 py-0.5 mr-1 mb-1 rounded-full bg-[#FC4C02]/20 border border-[#FC4C02]/50 text-xs font-bold text-[#FDBA74] print:text-[#C23B00]">${escapeHtml(kw)}</span>`)
            .join('');
          const timeLabel = s.timestamp ? new Date(s.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
          return `
            <div class="card border border-slate-700/80 rounded-lg p-3 mb-2">
              <div class="text-xs opacity-75 mb-1">${escapeHtml(timeLabel)} &middot; ${Number(s.distanceKm || 0).toFixed(2)} km</div>
              <div class="mb-1.5">${tags}</div>
              <p class="text-sm leading-snug">${escapeHtml(s.summary || '')}</p>
            </div>
          `;
        })
        .join('')
    : '<p class="text-xs opacity-70">No AI timeline summaries generated for this day.</p>';

  const stopsHtml = (payload.stopsDetected || []).length
    ? `<table class="w-full text-xs border-collapse my-2">
        <thead><tr><th class="border border-slate-700 p-1.5 text-left">Place</th><th class="border border-slate-700 p-1.5 text-left">Duration</th><th class="border border-slate-700 p-1.5 text-left">Coords</th></tr></thead>
        <tbody>
          ${payload.stopsDetected.map((st) => `
            <tr>
              <td class="border border-slate-700 p-1.5">${escapeHtml(st.placeName)}</td>
              <td class="border border-slate-700 p-1.5">${Math.max(1, Math.round((st.durationMs || 0) / 60000))} min</td>
              <td class="border border-slate-700 p-1.5 font-mono">${Number(st.lat).toFixed(4)}, ${Number(st.lng).toFixed(4)}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>`
    : '<p class="text-xs opacity-70">No extended (&gt;5 min) stops detected.</p>';

  const placesHtml = (payload.placesVisited || []).length
    ? `<ul class="list-disc pl-5 text-xs space-y-1">
        ${payload.placesVisited.map((p) => `<li><strong>${escapeHtml(p.shortArea || p.placeName)}</strong> (${new Date(p.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})</li>`).join('')}
      </ul>`
    : '<p class="text-xs opacity-70">No reverse-geocoded places recorded yet.</p>';

  return `
    <div class="space-y-4">
      <div class="border-b border-slate-700 pb-2">
        <div class="text-xs font-bold uppercase tracking-wider text-[#FC4C02]">heroox &middot; NSR GeoAI 24x7</div>
        <h2 class="text-lg font-extrabold mt-0.5">Daily Route &amp; GeoAI Activity Report (${escapeHtml(payload.dayKey)})</h2>
        <p class="text-xs opacity-80">Distance: <strong>${Number(m.totalDistanceKm || 0).toFixed(2)} km</strong> &middot; GPS Logs: <strong>${m.totalPoints || 0}</strong> &middot; Places: <strong>${m.detectedPlacesCount || 0}</strong> &middot; Stops (&gt;5m): <strong>${m.stopsCount || 0}</strong></p>
      </div>
      <section>
        <h3 class="text-xs font-bold uppercase tracking-wider mb-1.5 text-[#FC4C02]">30-Min AI Timeline Keywords &amp; Summaries</h3>
        ${summariesHtml}
      </section>
      <section>
        <h3 class="text-xs font-bold uppercase tracking-wider mb-1.5 text-sky-400">Detected Stops (&gt;5 mins within 50m)</h3>
        ${stopsHtml}
      </section>
      <section>
        <h3 class="text-xs font-bold uppercase tracking-wider mb-1.5 text-slate-300">Reverse-Geocoded Places Visited</h3>
        ${placesHtml}
      </section>
    </div>
  `;
}

export async function syncToAppsScriptWebhook(webhookUrl, payload, fetchFn = fetch) {
  const url = String(webhookUrl || '').trim();
  if (!url) {
    return { ok: false, error: 'Missing Google Apps Script Webhook URL in Settings.' };
  }

  const body = JSON.stringify({
    source: 'heroox-nsr-geoai-24x7',
    syncedAt: new Date().toISOString(),
    ...payload
  });

  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body
    });
    if (res.ok) {
      return { ok: true, mode: 'cors', status: res.status };
    }
    return { ok: false, error: `Webhook returned HTTP ${res.status}` };
  } catch {
    // Google Apps Script often omits CORS preflight headers on custom deployments; retry opaque POST.
    try {
      await fetchFn(url, {
        method: 'POST',
        mode: 'no-cors',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body
      });
      return { ok: true, mode: 'no-cors-opaque', status: 0 };
    } catch (err) {
      return { ok: false, error: err?.message || 'Network failure syncing webhook.' };
    }
  }
}
