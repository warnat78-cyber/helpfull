/**
 * Deep Gemini 2.5 Flash API integration:
 * 1) 30-Minute Structured JSON Summarizer (responseMimeType + responseSchema)
 * 2) 5-Tool Agentic Function Calling loop + offline deterministic fallback
 */

const GEMINI_ENDPOINT =
  'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent';

export const AGENT_TOOL_DECLARATIONS = [
  {
    name: 'searchAndPinLocation',
    description: 'Finds any place or address on the map via OpenStreetMap Nominatim, drops a pin, and computes distance from current location.',
    parameters: {
      type: 'OBJECT',
      properties: {
        placeQuery: {
          type: 'STRING',
          description: 'Place, landmark, street, or city name to search and pin.'
        }
      },
      required: ['placeQuery']
    }
  },
  {
    name: 'setTimeAlarm',
    description: 'Creates a 24-hour clock Web Audio + vibration alarm.',
    parameters: {
      type: 'OBJECT',
      properties: {
        time24h: {
          type: 'STRING',
          description: '24-hour clock string formatted as HH:MM, e.g., 14:30 or 06:00.'
        },
        label: {
          type: 'STRING',
          description: 'Short label for the alarm.'
        }
      },
      required: ['time24h', 'label']
    }
  },
  {
    name: 'setLocationAlarm',
    description: 'Creates a geofence alarm that rings and vibrates when the user enters radiusMeters around placeQuery.',
    parameters: {
      type: 'OBJECT',
      properties: {
        placeQuery: {
          type: 'STRING',
          description: 'Destination place name to geocode and monitor.'
        },
        radiusMeters: {
          type: 'NUMBER',
          description: 'Trigger radius in meters, typically between 100 and 1000.'
        }
      },
      required: ['placeQuery', 'radiusMeters']
    }
  },
  {
    name: 'queryLocationHistory',
    description: "Reads today's 24-hour IndexedDB location visits, stops, distance, notes, and AI keyword logs to answer history questions.",
    parameters: {
      type: 'OBJECT',
      properties: {
        question: {
          type: 'STRING',
          description: "The user's question about today's location history or timeline."
        }
      },
      required: ['question']
    }
  },
  {
    name: 'controlTracker',
    description: 'Starts tracking, stops tracking, or triggers an immediate AI keyword timeline summary.',
    parameters: {
      type: 'OBJECT',
      properties: {
        action: {
          type: 'STRING',
          description: "One of: 'start', 'stop', or 'summarize_now'."
        }
      },
      required: ['action']
    }
  }
];

function buildFallbackTimelineSummary(contextData) {
  const places = contextData.recentPlaces || [];
  const stops = contextData.recentStops || [];
  const notes = contextData.recentNotes || [];
  const distanceKm = Number(contextData.distanceKm || 0);

  const rawKeywords = [];
  if (distanceKm >= 2) rawKeywords.push('Active Transit');
  else if (distanceKm > 0.1) rawKeywords.push('Local Move');
  else rawKeywords.push('Stationary');

  for (const p of places.slice(-2)) {
    const token = String(p.shortArea || p.placeName || '').split(',')[0].trim();
    if (token && !rawKeywords.includes(token)) rawKeywords.push(token);
  }
  for (const st of stops.slice(-1)) {
    const token = `Stop: ${String(st.placeName || 'Zone').split(',')[0].trim()}`;
    if (!rawKeywords.includes(token)) rawKeywords.push(token);
  }
  if (notes.length > 0) rawKeywords.push('Field Notes');
  if (rawKeywords.length < 4) rawKeywords.push('GPS Logged');
  if (rawKeywords.length < 4) rawKeywords.push('24x7 Monitor');

  const keywords = rawKeywords.slice(0, 5);
  const placeNames = places.map((p) => p.shortArea || p.placeName).filter(Boolean);
  const uniquePlaces = [...new Set(placeNames)].slice(0, 3);
  const placeSummary = uniquePlaces.length
    ? `Visited ${uniquePlaces.join(' -> ')}`
    : 'GPS telemetry active cleanly without external place changes';
  const noteSnippet = notes.length ? ` Noted: "${notes[notes.length - 1].text}".` : '';
  const summary = `${placeSummary} covering ${distanceKm.toFixed(2)} km across ${stops.length} stop(s).${noteSnippet}`;

  return {
    keywords,
    summary,
    source: 'local-fallback'
  };
}

/**
 * Generates a structured 30-min summary (4-5 keyword tags + 2-line summary) using Gemini 2.5 Flash.
 */
export async function generateTimelineSummary({ apiKey, contextData, fetchFn = fetch }) {
  const key = String(apiKey || '').trim();
  const canCallApi = key.length > 10 && (typeof navigator === 'undefined' || navigator.onLine !== false);

  if (!canCallApi) {
    return buildFallbackTimelineSummary(contextData);
  }

  const prompt = [
    'Analyze this 30-minute GPS movement & note log for a mobile activity tracker.',
    'Produce 4 to 5 punchy keyword tags and a concise 2-line factual summary.',
    `Window: ${contextData.windowStartIso} to ${contextData.windowEndIso}`,
    `Distance in window/day: ${Number(contextData.distanceKm || 0).toFixed(2)} km`,
    `Places: ${JSON.stringify((contextData.recentPlaces || []).map((p) => ({ area: p.shortArea || p.placeName, at: new Date(p.timestamp).toLocaleTimeString() })))}`,
    `Stops (>5 min): ${JSON.stringify((contextData.recentStops || []).map((s) => ({ place: s.placeName, minutes: Math.max(1, Math.round((s.durationMs || 0) / 60000)) })))}`,
    `Notes: ${JSON.stringify((contextData.recentNotes || []).map((n) => n.text))}`
  ].join('\n');

  const payload = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.3,
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          keywords: {
            type: 'ARRAY',
            items: { type: 'STRING' },
            description: '4 to 5 concise bold keyword tags'
          },
          summary: {
            type: 'STRING',
            description: 'Concise 2-line activity summary'
          }
        },
        required: ['keywords', 'summary']
      }
    }
  };

  try {
    const res = await fetchFn(`${GEMINI_ENDPOINT}?key=${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      throw new Error(`Gemini HTTP ${res.status}`);
    }
    const json = await res.json();
    const rawText = json?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const parsed = JSON.parse(rawText);
    const keywords = Array.isArray(parsed.keywords) && parsed.keywords.length
      ? parsed.keywords.slice(0, 5).map((k) => String(k).trim()).filter(Boolean)
      : ['GeoAI', 'Route Log', 'Telemetry', '24x7'];
    const summary = String(parsed.summary || '').trim() || buildFallbackTimelineSummary(contextData).summary;

    return {
      keywords,
      summary,
      source: 'gemini-2.5-flash'
    };
  } catch {
    return buildFallbackTimelineSummary(contextData);
  }
}

/**
 * Offline / missing-key deterministic intent router so all 5 agent tools
 * can still be exercised safely and tested cleanly offline.
 */
export async function runLocalAgentFallback(userText, toolHandlers) {
  const q = String(userText || '').trim();
  const lower = q.toLowerCase();
  const toolTraces = [];

  // 1) Time alarm detection (e.g., "set alarm 21:30 Stretch" or "7:05 alarm")
  const timeMatch = q.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/);
  if (timeMatch && (lower.includes('alarm') || lower.includes('remind') || lower.includes('wake'))) {
    const hh = timeMatch[1].padStart(2, '0');
    const mm = timeMatch[2];
    const time24h = `${hh}:${mm}`;
    const labelPart = q
      .replace(timeMatch[0], '')
      .replace(/set\s+(a\s+)?(time\s+)?alarm(\s+for)?/i, '')
      .replace(/labeled|called|for|at/gi, ' ')
      .trim() || 'Scheduled Alert';
    const result = await toolHandlers.setTimeAlarm({ time24h, label: labelPart });
    toolTraces.push({ name: 'setTimeAlarm', args: { time24h, label: labelPart }, result });
    return {
      text: result.message || `Time alarm set for ${time24h} (${labelPart}).`,
      toolTraces,
      mode: 'local-agent'
    };
  }

  // 2) Geofence / location alarm detection
  if (
    (lower.includes('geofence') || lower.includes('location alarm') || lower.includes('alert me at') || lower.includes('ring when')) &&
    !lower.includes('history')
  ) {
    const radiusMatch = q.match(/(\d{2,4})\s*m\b/i);
    const radiusMeters = radiusMatch ? Number(radiusMatch[1]) : 250;
    const placeQuery = q
      .replace(/set\s+(a\s+)?(geofence|location)\s+alarm(\s+(for|at|around))?/i, '')
      .replace(/alert me when i (reach|arrive at)|alert me at|ring when (near|at)/i, '')
      .replace(/(\d{2,4})\s*m(eters?)?\b/i, '')
      .replace(/\b(the|nearest|closest)\b/gi, '')
      .trim() || 'Current Destination';
    const result = await toolHandlers.setLocationAlarm({ placeQuery, radiusMeters });
    toolTraces.push({ name: 'setLocationAlarm', args: { placeQuery, radiusMeters }, result });
    return {
      text: result.message || `Geofence alarm processed for ${placeQuery}.`,
      toolTraces,
      mode: 'local-agent'
    };
  }

  // 3) Control tracker commands
  if (
    lower.includes('start tracking') ||
    lower.includes('stop tracking') ||
    lower.includes('pause tracking') ||
    lower.includes('run summary') ||
    lower.includes('trigger an immediate') ||
    lower.includes('generate summary now')
  ) {
    let action = 'summarize_now';
    if (lower.includes('start tracking')) action = 'start';
    else if (lower.includes('stop tracking') || lower.includes('pause tracking')) action = 'stop';
    const result = await toolHandlers.controlTracker({ action });
    toolTraces.push({ name: 'controlTracker', args: { action }, result });
    return {
      text: result.message || `Tracker action "${action}" completed.`,
      toolTraces,
      mode: 'local-agent'
    };
  }

  // 4) Search & Pin Location (guard against "where am i")
  if (
    (lower.startsWith('pin ') || lower.includes('find and pin') || lower.includes('locate ') || lower.includes('search ')) &&
    !lower.includes('where am i')
  ) {
    const placeQuery = q
      .replace(/^(please\s+)?(find\s+and\s+pin|pin|find|locate|search(\s+for)?)\s+/i, '')
      .replace(/\s+on(\s+the)?\s+map$/i, '')
      .replace(/\bthe\s+/gi, '')
      .trim();
    const result = await toolHandlers.searchAndPinLocation({ placeQuery: placeQuery || 'City Center' });
    toolTraces.push({ name: 'searchAndPinLocation', args: { placeQuery }, result });
    return {
      text: result.message || `Searched for ${placeQuery}.`,
      toolTraces,
      mode: 'local-agent'
    };
  }

  // 5) Default: query today's IndexedDB location history
  const result = await toolHandlers.queryLocationHistory({ question: q });
  toolTraces.push({ name: 'queryLocationHistory', args: { question: q }, result });
  return {
    text: result.answer || result.message || 'Checked today’s 24-hour location logs.',
    toolTraces,
    mode: 'local-agent'
  };
}

/**
 * Executes a full multi-turn Gemini 2.5 Flash function-calling conversation turn.
 */
export async function runAgentTurn({ apiKey, userText, history = [], toolHandlers, fetchFn = fetch }) {
  const key = String(apiKey || '').trim();
  const canCallApi = key.length > 10 && (typeof navigator === 'undefined' || navigator.onLine !== false);

  if (!canCallApi) {
    return runLocalAgentFallback(userText, toolHandlers);
  }

  const contents = [
    ...history.slice(-6).map((item) => ({
      role: item.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: String(item.text || '') }]
    })),
    {
      role: 'user',
      parts: [{ text: userText }]
    }
  ];

  const systemInstruction = {
    parts: [
      {
        text: [
          'You are heroox NSR GeoAI 24x7, an ultra-concise mobile spatial & time assistant.',
          `Current local timestamp: ${new Date().toLocaleString()}.`,
          'Always use the provided tools to answer location history queries, pin places, set time/geofence alarms, or control the tracker.',
          'Respond clearly in 1-3 short sentences with real data returned by the tools.'
        ].join(' ')
      }
    ]
  };

  const toolTraces = [];

  try {
    for (let step = 0; step < 4; step += 1) {
      const payload = {
        systemInstruction,
        contents,
        tools: [{ functionDeclarations: AGENT_TOOL_DECLARATIONS }]
      };

      const res = await fetchFn(`${GEMINI_ENDPOINT}?key=${encodeURIComponent(key)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });

      if (!res.ok) {
        throw new Error(`Gemini HTTP ${res.status}`);
      }

      const data = await res.json();
      const candidateContent = data?.candidates?.[0]?.content;
      const parts = candidateContent?.parts || [];
      const functionCalls = parts.filter((p) => p.functionCall);

      if (functionCalls.length === 0) {
        const finalText = parts
          .map((p) => p.text || '')
          .join('\n')
          .trim();
        return {
          text: finalText || 'Done.',
          toolTraces,
          mode: 'gemini-2.5-flash'
        };
      }

      contents.push({
        role: 'model',
        parts
      });

      const responseParts = [];
      for (const callPart of functionCalls) {
        const { name, args = {} } = callPart.functionCall;
        const handler = toolHandlers?.[name];
        let result;
        if (typeof handler === 'function') {
          result = await handler(args);
        } else {
          result = { ok: false, error: `Unknown tool: ${name}` };
        }
        toolTraces.push({ name, args, result });
        responseParts.push({
          functionResponse: {
            name,
            response: { output: result }
          }
        });
      }

      contents.push({
        role: 'user',
        parts: responseParts
      });
    }

    return {
      text: 'Completed tool actions.',
      toolTraces,
      mode: 'gemini-2.5-flash'
    };
  } catch (err) {
    // Graceful fallback if API fails or quota exhausted mid-session
    const fallback = await runLocalAgentFallback(userText, toolHandlers);
    return {
      ...fallback,
      text: `${fallback.text} (Offline/local agent used: ${err?.message || 'API unavailable'})`
    };
  }
}
