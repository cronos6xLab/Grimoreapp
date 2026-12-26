/**
 * Synthesizes a subtle gothic cathedral bell chime using Web Audio API
 * when an alarm or countdown timer triggers while the app tab is open.
 * Gracefully no-ops if AudioContext is unavailable or blocked by autoplay policy.
 */
export function playGothicAlarmChime(): void {
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;

    const ctx = new AudioCtx();
    const now = ctx.currentTime;

    // Harmonic minor cathedral bell chord (D4 -> A4 -> F5)
    const notes = [
      { freq: 293.66, delay: 0, duration: 1.1, gain: 0.14 },
      { freq: 440.0, delay: 0.18, duration: 1.0, gain: 0.11 },
      { freq: 587.33, delay: 0.36, duration: 1.2, gain: 0.1 },
    ];

    for (const note of notes) {
      const osc = ctx.createOscillator();
      const gainNode = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(note.freq, now + note.delay);

      gainNode.gain.setValueAtTime(0.0001, now + note.delay);
      gainNode.gain.exponentialRampToValueAtTime(note.gain, now + note.delay + 0.03);
      gainNode.gain.exponentialRampToValueAtTime(0.0001, now + note.delay + note.duration);

      osc.connect(gainNode);
      gainNode.connect(ctx.destination);
      osc.start(now + note.delay);
      osc.stop(now + note.delay + note.duration + 0.05);
    }

    setTimeout(() => {
      void ctx.close().catch(() => {});
    }, 2000);
  } catch {
    // Silently ignore if browser blocks audio before user gesture
  }
}
