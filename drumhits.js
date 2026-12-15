/* Bandhub: the original drummer's hits, found in the separated drum track. Each hit: time (s), kind (0 kick, 1 snare/toms, 2 cymbals/hats), strength 0..1. MIT licence. */
(function (G) {
  function fftR(re, im) { // in-place radix-2 complex FFT, n power of two
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) { let b = n >> 1; for (; j & b; b >>= 1) j ^= b; j ^= b; if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
    for (let len = 2; len <= n; len <<= 1) {
      const a = -2 * Math.PI / len, wr = Math.cos(a), wi = Math.sin(a), h = len >> 1;
      for (let i = 0; i < n; i += len) { let cr = 1, ci = 0; for (let k = 0; k < h; k++) { const p = i + k, q = p + h, tr = re[q] * cr - im[q] * ci, ti = re[q] * ci + im[q] * cr; re[q] = re[p] - tr; im[q] = im[p] - ti; re[p] += tr; im[p] += ti; const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr; } }
    }
  }
  function drumHits(x, sr, onProgress, mix) {
    const N = 2048, H = 128, nf = Math.max(0, Math.floor((x.length - N) / H) + 1);
    const win = new Float32Array(N); for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N);
    const bands = [[35, 140], [160, 4000], [6000, 16000]].map(([a, b]) => [Math.max(1, Math.round(a * N / sr)), Math.min(N / 2, Math.round(b * N / sr))]);
    const ldb = bands.map(() => new Float32Array(nf));
    const re = new Float64Array(N), im = new Float64Array(N);
    for (let f = 0; f < nf; f++) {
      const s = f * H; for (let i = 0; i < N; i++) { re[i] = x[s + i] * win[i]; im[i] = 0; }
      fftR(re, im);
      for (let b = 0; b < bands.length; b++) { const [lo, hi] = bands[b]; let e = 0; for (let k = lo; k < hi; k++) e += re[k] * re[k] + im[k] * im[k]; ldb[b][f] = 10 * Math.log10(e + 1e-12); }
      if (onProgress && (f & 1023) === 0) onProgress(f / nf);
    }
    const LAG = Math.max(2, Math.round(0.012 * sr / H)), perBand = [];
    for (let b = 0; b < bands.length; b++) {
      const L = ldb[b], sorted = Float32Array.from(L).sort(), top = sorted[Math.floor(sorted.length * 0.99)];
      const o = new Float32Array(nf);
      for (let f = LAG; f < nf; f++) { let mn = L[f - 1]; for (let k = 2; k <= LAG; k++) if (L[f - k] < mn) mn = L[f - k]; o[f] = Math.max(0, L[f] - mn); }
      const out = [], refr = Math.round(0.045 * sr / H); let last = -1e9;
      for (let f = 1; f < nf - LAG; f++) {
        if (o[f] < 5 || !(o[f] >= o[f - 1] && o[f] > o[f + 1])) continue;
        let pk = L[f]; for (let k = 1; k <= LAG; k++) if (L[f + k] > pk) pk = L[f + k];
        if (pk < top - 28) continue;
        if (f - last < refr) continue;
        last = f; out.push({ f: f - 1, v: Math.min(1, Math.max(0, (pk - (top - 28)) / 28)) * Math.min(1, o[f] / 15) });
      }
      perBand.push(out);
    }
    // merge bands: hits within 30 ms are one hit, its kind the band with the largest relative strength
    const all = [];
    for (let b = 0; b < 3; b++) for (const p of perBand[b]) all.push({ f: p.f, v: p.v, b });
    all.sort((a, c) => a.f - c.f);
    const hits = [], gap = Math.round(0.03 * sr / H);
    for (const p of all) {
      const last = hits[hits.length - 1];
      if (last && p.f - last.f0 <= gap) { if (p.v > last.v) { last.v = p.v; last.b = p.b; } if (p.b === 0 || last.b === 0) last.kick = true; continue; }
      hits.push({ f0: p.f, f: p.f, v: p.v, b: p.b, kick: p.b === 0 });
    }
    // time of each hit: the 1.5 ms block with the steepest rise in energy near the frame's centre
    const B = 64;
    return hits.map((h) => {
      const c = h.f0 * H + N / 2, s0 = Math.max(B * 4, Math.round(c + 0.15 * N)), s1 = Math.min(x.length - B, Math.round(c + 0.6 * N));
      let best = c, bv = -1e9; const e = [];
      const y = mix || x; for (let i = s0 - 4 * B; i < s1; i += B) { let v = 0; for (let k = 0; k < B; k++) v += y[i + k] * y[i + k]; e.push({ i, v: 10 * Math.log10(v / B + 1e-12) }); }
      for (let j = 4; j < e.length; j++) { const d = e[j].v - Math.max(e[j - 1].v, e[j - 2].v, e[j - 3].v); if (d > bv) { bv = d; best = e[j].i; } }
      return { t: +(best / sr).toFixed(4), k: h.kick ? 0 : h.b, v: +Math.min(1, h.v).toFixed(2) };
    });
  }
  G.drumHits = drumHits;
})(typeof self !== 'undefined' ? self : globalThis);
