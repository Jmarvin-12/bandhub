/* bandhub: finds drum hits in the microphone signal, with the audio clock time of each one. MIT licence. */
class BhOnset extends AudioWorkletProcessor {
  constructor() {
    super();
    const sr = sampleRate;
    this.a = Math.exp(-2 * Math.PI * 80 / sr);          // 80 Hz high-pass: no rumble or handling noise
    this.xp = 0; this.yp = 0;
    this.fast = 0; this.slow = 0;
    this.relFast = Math.exp(-1 / (0.006 * sr));          // 6 ms release
    this.kSlow = 1 - Math.exp(-1 / (0.14 * sr));          // 140 ms follower
    this.ratio = 3.2; this.minLevel = 0.012;
    this.refr = Math.round(0.065 * sr); this.since = 1e9;
    this.peakLeft = 0; this.peak = 0; this.onsetT = 0; this.lastPeak = 0;
    this.win = Math.round(0.005 * sr);
    this.meter = 0; this.meterN = 0; this.meterEvery = Math.round(0.05 * sr);
    this.on = true;
    this.port.onmessage = (e) => { const d = e.data || {}; if (d.ratio) this.ratio = d.ratio; if (d.minLevel != null) this.minLevel = d.minLevel; if (d.on != null) this.on = d.on; };
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch || !this.on) return true;
    const n = ch.length, t0 = currentTime, sr = sampleRate;
    for (let i = 0; i < n; i++) {
      const x = ch[i], y = this.a * (this.yp + x - this.xp); this.xp = x; this.yp = y;
      const r = y < 0 ? -y : y;
      if (r > this.fast) this.fast = r; else this.fast *= this.relFast;
      const before = this.slow;
      this.slow += (this.fast - this.slow) * this.kSlow;
      if (this.fast > this.meter) this.meter = this.fast;
      this.since++;
      if (this.peakLeft > 0) {
        if (this.fast > this.peak) this.peak = this.fast;
        if (--this.peakLeft === 0) { this.port.postMessage({ hit: this.onsetT, peak: this.peak }); this.lastPeak = this.peak; }
      } else if (this.since > this.refr && this.fast > this.minLevel && this.fast > this.ratio * before) {
        this.since = 0; this.onsetT = t0 + i / sr; this.peak = this.fast; this.peakLeft = this.win;
      } else if (this.since <= this.refr && this.lastPeak && this.fast > 3 * this.lastPeak && this.fast > this.minLevel && this.fast > 1.5 * before) {
        // a much louder hit right after a quiet one (a drum hit just after the click bleed): report it too
        this.since = 0; this.onsetT = t0 + i / sr; this.peak = this.fast; this.peakLeft = this.win;
      }
      if (++this.meterN >= this.meterEvery) { this.port.postMessage({ level: this.meter }); this.meter = 0; this.meterN = 0; }
    }
    return true;
  }
}
registerProcessor('bh-onset', BhOnset);
