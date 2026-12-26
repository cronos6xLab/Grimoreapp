/**
 * Lightweight background-resilient 1-second ticker using an inline Web Worker.
 * Browsers aggressively throttle main-thread setInterval in background tabs,
 * whereas a dedicated Worker keeps firing reliably so alarm ticks stay on time.
 */
export function createBackgroundTicker(onTick: () => void, intervalMs = 1000): () => void {
  if (typeof window !== 'undefined' && typeof Worker !== 'undefined' && typeof Blob !== 'undefined') {
    try {
      const workerSource = `
        const ms = ${Math.max(250, Math.round(intervalMs))};
        const id = setInterval(() => self.postMessage('tick'), ms);
        self.onmessage = (e) => { if (e.data === 'stop') clearInterval(id); };
      `;
      const blob = new Blob([workerSource], { type: 'application/javascript' });
      const blobUrl = URL.createObjectURL(blob);
      const worker = new Worker(blobUrl);
      worker.onmessage = () => onTick();
      return () => {
        try {
          worker.postMessage('stop');
          worker.terminate();
        } catch {
          // Ignore worker shutdown errors
        }
        URL.revokeObjectURL(blobUrl);
      };
    } catch {
      // Fall back to regular interval if CSP/environment blocks blob workers
    }
  }

  const handle = setInterval(onTick, intervalMs);
  return () => clearInterval(handle);
}
