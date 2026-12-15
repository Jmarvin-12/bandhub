/* Bandhub: song analysis off the main thread: beat grid and parts (dsp.js), the original drummer's hits (drumhits.js), waveform peaks. */
importScripts('dsp.js', 'drumhits.js');
function peaks(x, cols) { const per = x.length / cols, out = new Float32Array(cols); for (let c = 0; c < cols; c++) { let s = 0; const a = Math.floor(c * per), b = Math.floor((c + 1) * per); for (let i = a; i < b; i++) s += x[i] * x[i]; out[c] = Math.sqrt(s / Math.max(1, b - a)); } return out; }
self.onmessage = (e) => {
  const d = e.data, progress = (p) => self.postMessage({ id: d.id, progress: p });
  try {
    if (d.kind === 'analyze') {
      const { L, R, dl, dr, sr, prior } = d, n = L.length;
      const mono = new Float32Array(n), dm = new Float32Array(n);
      for (let i = 0; i < n; i++) { mono[i] = 0.5 * (L[i] + R[i]); dm[i] = 0.5 * (dl[i] + dr[i]); }
      const hits = drumHits(dm, sr, (p) => progress(0.4 * p));
      const map = BandDSP.analyze(mono, sr, prior || {}, (p) => progress(0.4 + 0.55 * p));
      const band = new Float32Array(n); for (let i = 0; i < n; i++) band[i] = mono[i] - dm[i];
      const pk = { band: peaks(band, 1200), drums: peaks(dm, 1200) };
      self.postMessage({ id: d.id, done: true, map, hits, peaks: pk });
    }
  } catch (err) { self.postMessage({ id: d.id, error: String(err && err.message || err) }); }
};
