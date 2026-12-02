/**
 * Background Web Worker clock ticker for heroox — NSR GeoAI 24x7.
 * Sends wall-clock ticks every intervalMs so the 24-hr session timer and
 * 30-min Gemini auto-summarizer resist main-thread background throttling.
 */

let timerId = null;
let seq = 0;

self.addEventListener('message', (event) => {
  const msg = event.data || {};
  if (msg.type === 'START') {
    const intervalMs = Math.max(250, Number(msg.intervalMs) || 1000);
    if (timerId !== null) clearInterval(timerId);
    seq += 1;
    self.postMessage({ type: 'TICK', nowMs: Date.now(), seq });
    timerId = setInterval(() => {
      seq += 1;
      self.postMessage({ type: 'TICK', nowMs: Date.now(), seq });
    }, intervalMs);
  } else if (msg.type === 'STOP') {
    if (timerId !== null) {
      clearInterval(timerId);
      timerId = null;
    }
    self.postMessage({ type: 'STOPPED', nowMs: Date.now() });
  } else if (msg.type === 'PING') {
    self.postMessage({ type: 'TICK', nowMs: Date.now(), seq });
  }
});
