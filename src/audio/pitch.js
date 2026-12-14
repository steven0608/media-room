// Microphone + pitch detection for karaoke.
// The mic is analysed here; hearing yourself through the speakers is audio/voice.js.
// Pitch uses the McLeod method (normalised autocorrelation): good for one singing voice,
// wrong now and then by an octave (the score ignores octaves) and unsure on breathy notes.
export class Mic {
  constructor(engine) {
    this.engine = engine;
    this.analyser = null;
    this.source = null; // one fixed node for the life of the page: a new microphone plugs in behind it
    this.track = null;
    this.onLost = () => {};
    this.buf = null;
    this.level = 0;
    this.error = '';
  }

  /** Is it really listening? The Quest ends the recording when another app takes over, so "opened once" isn't enough. */
  get ready() { return this.track?.readyState === 'live'; }

  /**
   * Ask for the microphone. Resolves true/false; one request at a time (asking twice while the
   * first question is still on screen would leave the second waiting forever). Inside VR the Quest
   * may not be able to show the question at all, so callers never wait on this for long.
   */
  open() {
    if (this.ready) return Promise.resolve(true);
    if (!this.pending) this.pending = this._open().finally(() => { this.pending = null; });
    return this.pending;
  }

  /** Ask again from a button press: forget a question that was never answered. */
  retry() {
    this.pending = null;
    this.error = '';
    return this.open();
  }

  /**
   * Back in the room after another app: check the microphone still hears, and replace it if not.
   * Only when it's already allowed, so this never asks. → 'fine' | 'back' | 'failed' | 'skipped'
   */
  async recover() {
    if (this.pending) return 'skipped';
    if (this.ready && this.track.muted) await new Promise((r) => setTimeout(r, 1500)); // often comes back by itself
    if (this.ready && !this.track.muted) return 'fine';
    if ((await this.permission()) !== 'granted') return 'skipped';
    if (this.pending || (this.ready && !this.track.muted)) return 'skipped'; // someone else got there first
    this._drop();
    return (await this.open()) ? 'back' : 'failed';
  }

  _drop() {
    if (this.track) { this.track.onended = null; this.track.stop(); }
    this.input?.disconnect();
    this.track = this.input = null;
    this.level = 0;
  }

  /** 'granted' | 'denied' | 'prompt' | 'unknown' — without asking. */
  async permission() {
    try { return (await navigator.permissions.query({ name: 'microphone' })).state; } catch { return 'unknown'; }
  }

  async _open() {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        // Echo cancellation on: with the Quest's open speakers the mic also hears the backing track.
        audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
      });
      const ctx = this.engine.unlock();
      if (!this.analyser) {
        this.analyser = ctx.createAnalyser();
        this.analyser.fftSize = 2048;
        this.source = ctx.createGain();
        this.source.connect(this.analyser);
        this.buf = new Float32Array(this.analyser.fftSize);
        this.sampleRate = ctx.sampleRate;
      }
      this._drop();
      this.input = ctx.createMediaStreamSource(stream);
      this.input.connect(this.source);
      const track = this.track = stream.getAudioTracks()[0];
      track.onended = () => { if (this.track === track) { this._drop(); this.onLost(); } };
      this.error = '';
      return true;
    } catch (e) {
      this.error = e.name === 'NotAllowedError' ? 'karaoke.micDenied' : 'karaoke.noMic'; // i18n keys
      return false;
    }
  }

  /** → { midi, clarity } or null when nobody is singing. */
  read() {
    if (!this.ready) return null;
    this.analyser.getFloatTimeDomainData(this.buf);
    let sum = 0;
    for (let i = 0; i < this.buf.length; i++) sum += this.buf[i] * this.buf[i];
    const rms = Math.sqrt(sum / this.buf.length);
    this.level += (Math.min(1, rms * 9) - this.level) * 0.3;
    if (rms < 0.012) return null;
    return detectPitch(this.buf, this.sampleRate);
  }
}

const half = new Float32Array(1024);
/** McLeod pitch method on a half-rate copy of the buffer (plenty for voices, 4× cheaper). */
export function detectPitch(buf, sampleRate) {
  const n = half.length;
  for (let i = 0; i < n; i++) half[i] = (buf[i * 2] + buf[i * 2 + 1]) * 0.5;
  const sr = sampleRate / 2;
  const minTau = Math.floor(sr / 1000); // highest note ~1000 Hz
  const maxTau = Math.min(n - 1, Math.floor(sr / 70)); // lowest ~70 Hz
  let best = -1, bestVal = 0, prev = 0, prevPrev = 0, rising = false;
  let firstPeakTau = -1, firstPeakVal = 0;
  let globalMax = 0;
  const nsdf = detectPitch.nsdf || (detectPitch.nsdf = new Float32Array(1024));
  for (let tau = minTau; tau <= maxTau; tau++) {
    let acf = 0, m = 0;
    for (let i = 0; i < n - tau; i++) {
      acf += half[i] * half[i + tau];
      m += half[i] * half[i] + half[i + tau] * half[i + tau];
    }
    const v = m > 0 ? (2 * acf) / m : 0;
    nsdf[tau] = v;
    if (v > globalMax) globalMax = v;
  }
  if (globalMax < 0.5) return null;
  const threshold = globalMax * 0.9;
  for (let tau = minTau + 1; tau < maxTau; tau++) {
    const v = nsdf[tau];
    if (v > nsdf[tau - 1] && v >= nsdf[tau + 1] && v >= threshold) { firstPeakTau = tau; firstPeakVal = v; break; }
  }
  void best; void bestVal; void prev; void prevPrev; void rising;
  if (firstPeakTau < 0) return null;
  // parabolic interpolation around the peak for sub-sample accuracy
  const a = nsdf[firstPeakTau - 1], b = nsdf[firstPeakTau], c = nsdf[firstPeakTau + 1];
  const shift = (a - c) / (2 * (a - 2 * b + c) || 1);
  const freq = sr / (firstPeakTau + shift);
  return { midi: 69 + 12 * Math.log2(freq / 440), clarity: firstPeakVal };
}
