/* bandhub phone: background analysis. */
importScripts('dsp.js');
self.onmessage = (e) => {
  const { id, kind } = e.data;
  const progress = (p) => self.postMessage({ id, progress: p });
  try {
    if (kind === 'analyze') {
      const { mono, sr, prior } = e.data;
      const map = BandDSP.analyze(mono, sr, prior || {}, progress);
      self.postMessage({ id, done: true, map });
    } else if (kind === 'separate') {
      const { left, right, sr } = e.data;
      const mono = new Float32Array(left.length);
      for (let i = 0; i < mono.length; i++) mono[i] = 0.5 * (left[i] + right[i]);
      const masks = BandDSP.hpssMasks(mono, sr, (p) => progress(0.5 * p));
      const [hl, hr] = BandDSP.hpssApply([left, right], masks, (p) => progress(0.5 + 0.5 * p));
      const pl = new Float32Array(left.length), pr = new Float32Array(right.length);
      for (let i = 0; i < pl.length; i++) { pl[i] = left[i] - hl[i]; pr[i] = right[i] - hr[i]; }
      self.postMessage({ id, done: true, hl, hr, pl, pr }, [hl.buffer, hr.buffer, pl.buffer, pr.buffer]);
    } else if (kind === 'peaks') {
      const { mono, cols } = e.data;
      const per = mono.length / cols, out = new Float32Array(cols);
      for (let c = 0; c < cols; c++) {
        let s = 0; const a = Math.floor(c * per), b = Math.floor((c + 1) * per);
        for (let i = a; i < b; i++) s += mono[i] * mono[i];
        out[c] = Math.sqrt(s / Math.max(1, b - a));
      }
      self.postMessage({ id, done: true, peaks: out }, [out.buffer]);
    }
  } catch (err) {
    self.postMessage({ id, error: String(err && err.message || err) });
  }
};
