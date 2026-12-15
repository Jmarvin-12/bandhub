/* bandhub phone: signal processing (beats, sections, drum separation).
   Runs in a Web Worker, and in Node for tests. MIT licence. */
(function (root) {
  'use strict';

  // ---------- FFT (radix-2, in place) ----------
  const fftCache = new Map();
  function fftTables(n) {
    let t = fftCache.get(n);
    if (t) return t;
    const rev = new Uint32Array(n);
    const bits = Math.log2(n) | 0;
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      rev[i] = r;
    }
    const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos(-2 * Math.PI * i / n); sin[i] = Math.sin(-2 * Math.PI * i / n); }
    t = { rev, cos, sin };
    fftCache.set(n, t);
    return t;
  }
  function fft(re, im, inverse) {
    const n = re.length, { rev, cos, sin } = fftTables(n);
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    const sgn = inverse ? -1 : 1;
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1, step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let k = 0; k < half; k++) {
          const wr = cos[k * step], wi = sgn * sin[k * step];
          const a = i + k, b = a + half;
          const tr = re[b] * wr - im[b] * wi, ti = re[b] * wi + im[b] * wr;
          re[b] = re[a] - tr; im[b] = im[a] - ti;
          re[a] += tr; im[a] += ti;
        }
      }
    }
    if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  }

  function hann(n, sqrt) {
    const w = new Float64Array(n);
    for (let i = 0; i < n; i++) { const v = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n); w[i] = sqrt ? Math.sqrt(v) : v; }
    return w;
  }

  // ---------- resampling ----------
  // Halve the sample rate with a windowed-sinc low-pass (cutoff 0.45 of the new Nyquist band edge).
  function halve(x) {
    const taps = 63, h = new Float64Array(taps), c = (taps - 1) / 2;
    let s = 0;
    for (let i = 0; i < taps; i++) {
      const t = i - c, fc = 0.225;
      const sinc = t === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * t) / (Math.PI * t);
      h[i] = sinc * (0.42 - 0.5 * Math.cos(2 * Math.PI * i / (taps - 1)) + 0.08 * Math.cos(4 * Math.PI * i / (taps - 1)));
      s += h[i];
    }
    for (let i = 0; i < taps; i++) h[i] /= s;
    const out = new Float32Array(Math.floor(x.length / 2));
    for (let o = 0; o < out.length; o++) {
      const m = 2 * o; let acc = 0;
      for (let i = 0; i < taps; i++) { const k = m + i - c; if (k >= 0 && k < x.length) acc += x[k] * h[i]; }
      out[o] = acc;
    }
    return out;
  }
  // Linear resample (used only for the analysis signal, which is low-passed first).
  function resampleLinear(x, from, to) {
    if (from === to) return Float32Array.from(x);
    let y = x, f = from;
    while (f / 2 >= to * 0.999 && f / 2 >= 16000) { y = halve(y); f /= 2; }
    if (Math.abs(f - to) < 1) return y;
    const n = Math.floor(y.length * to / f), out = new Float32Array(n), r = f / to;
    for (let i = 0; i < n; i++) {
      const p = i * r, k = Math.floor(p), a = p - k;
      out[i] = (y[k] || 0) * (1 - a) + (y[k + 1] || 0) * a;
    }
    return out;
  }

  // ---------- spectrogram features ----------
  function melFilters(sr, nfft, nmels, fmin, fmax) {
    const hz2mel = f => 2595 * Math.log10(1 + f / 700), mel2hz = m => 700 * (10 ** (m / 2595) - 1);
    const nb = nfft / 2 + 1, lo = hz2mel(fmin), hi = hz2mel(fmax), pts = [];
    for (let i = 0; i < nmels + 2; i++) pts.push(mel2hz(lo + (hi - lo) * i / (nmels + 1)));
    const fb = [];
    for (let m = 0; m < nmels; m++) {
      const a = pts[m], b = pts[m + 1], c = pts[m + 2], w = new Float32Array(nb), norm = 2 / (c - a);
      let first = -1, last = -1;
      for (let k = 0; k < nb; k++) {
        const f = k * sr / nfft;
        let v = 0;
        if (f > a && f <= b) v = (f - a) / (b - a); else if (f > b && f < c) v = (c - f) / (c - b);
        w[k] = v * norm;
        if (v > 0) { if (first < 0) first = k; last = k; }
      }
      fb.push({ w, first: Math.max(first, 0), last: Math.max(last, 0) });
    }
    return fb;
  }

  // One pass over the analysis signal: onset envelope, low-band onset, chroma, mel energies.
  function features(x, sr, opts) {
    opts = opts || {};
    const nfft = 2048, hop = 256, nb = nfft / 2 + 1;
    const nframes = 1 + Math.floor(x.length / hop);
    const win = hann(nfft), re = new Float64Array(nfft), im = new Float64Array(nfft);
    const nmels = 64, fb = melFilters(sr, nfft, nmels, 30, Math.min(8000, sr / 2));
    const ntimb = 20, fbT = melFilters(sr, nfft, ntimb, 40, Math.min(10000, sr / 2));
    const melDb = new Float32Array(nframes * nmels);
    const lowE = new Float32Array(nframes);
    const chroma = new Float32Array(nframes * 12);
    const timb = new Float32Array(nframes * ntimb);
    const rms = new Float32Array(nframes);
    const pc = new Int8Array(nb), binHz = sr / nfft;
    for (let k = 0; k < nb; k++) {
      const f = k * binHz;
      pc[k] = (f >= 60 && f <= 4200) ? (((Math.round(12 * Math.log2(f / 440)) + 69) % 12) + 12) % 12 : -1;
    }
    const lowLo = Math.round(30 / binHz), lowHi = Math.round(160 / binHz);
    const pw = new Float64Array(nb);
    let maxDb = -Infinity;
    for (let t = 0; t < nframes; t++) {
      const c = t * hop - nfft / 2;
      let e = 0;
      for (let i = 0; i < nfft; i++) { const k = c + i; const v = (k >= 0 && k < x.length) ? x[k] : 0; re[i] = v * win[i]; im[i] = 0; e += v * v; }
      rms[t] = Math.sqrt(e / nfft);
      fft(re, im, false);
      for (let k = 0; k < nb; k++) pw[k] = re[k] * re[k] + im[k] * im[k];
      for (let m = 0; m < nmels; m++) {
        const f = fb[m]; let s = 0;
        for (let k = f.first; k <= f.last; k++) s += f.w[k] * pw[k];
        const d = 10 * Math.log10(Math.max(s, 1e-10));
        melDb[t * nmels + m] = d; if (d > maxDb) maxDb = d;
      }
      let le = 0;
      for (let k = lowLo; k <= lowHi; k++) le += pw[k];
      lowE[t] = 10 * Math.log10(Math.max(le, 1e-10));
      for (let k = 0; k < nb; k++) if (pc[k] >= 0) chroma[t * 12 + pc[k]] += Math.sqrt(pw[k]);
      for (let m = 0; m < ntimb; m++) {
        const f = fbT[m]; let s = 0;
        for (let k = f.first; k <= f.last; k++) s += f.w[k] * pw[k];
        timb[t * ntimb + m] = Math.log10(Math.max(s, 1e-10));
      }
      if (opts.progress && (t & 1023) === 0) opts.progress(t / nframes);
    }
    // onset strength: mean positive change of log-mel (top 80 dB)
    const floor = maxDb - 80;
    const onset = new Float32Array(nframes), lowOn = new Float32Array(nframes);
    for (let t = 1; t < nframes; t++) {
      let s = 0;
      for (let m = 0; m < nmels; m++) {
        const a = Math.max(melDb[t * nmels + m], floor), b = Math.max(melDb[(t - 1) * nmels + m], floor);
        if (a > b) s += a - b;
      }
      onset[t] = s / nmels;
      const d = lowE[t] - lowE[t - 1];
      lowOn[t] = d > 0 ? d : 0;
    }
    return { sr, hop, fps: sr / hop, nframes, onset, lowOn, chroma, timb, ntimb, rms };
  }

  // Fine onset envelope (2.9 ms hops) used to place each beat on the actual attack.
  function fineOnset(x, sr) {
    const nfft = 512, hop = 64, nb = nfft / 2 + 1, nm = 40;
    const n = 1 + Math.floor(x.length / hop), win = hann(nfft), re = new Float64Array(nfft), im = new Float64Array(nfft);
    const fb = melFilters(sr, nfft, nm, 40, Math.min(10000, sr / 2));
    const prev = new Float64Array(nm), out = new Float32Array(n);
    for (let t = 0; t < n; t++) {
      const c = t * hop - nfft / 2;
      for (let i = 0; i < nfft; i++) { const k = c + i; re[i] = (k >= 0 && k < x.length ? x[k] : 0) * win[i]; im[i] = 0; }
      fft(re, im, false);
      let s = 0;
      for (let m = 0; m < nm; m++) {
        const f = fb[m]; let e = 0;
        for (let k = f.first; k <= f.last; k++) e += f.w[k] * (re[k] * re[k] + im[k] * im[k]);
        const d = Math.log10(e + 1e-9);
        if (t > 0 && d > prev[m]) s += d - prev[m];
        prev[m] = d;
      }
      out[t] = s;
    }
    return { env: out, fps: sr / hop };
  }
  // Move each coarse beat onto the attack seen in the fine envelope.
  function attackBeats(coarse, fine) {
    return coarse.map(tb => {
      const c = tb + COARSE_BIAS_S, a = Math.floor((c - 0.05) * fine.fps), b = Math.ceil((c + 0.05) * fine.fps);
      let best = -1, arg = -1;
      for (let k = Math.max(1, a); k <= b && k < fine.env.length - 1; k++) {
        const w = Math.exp(-0.5 * (((k / fine.fps) - c) / 0.03) ** 2), v = fine.env[k] * w;
        if (v > best) { best = v; arg = k; }
      }
      if (arg < 0) return c;
      const p = fine.env[arg - 1], q = fine.env[arg], r = fine.env[arg + 1], den = p - 2 * q + r;
      const kk = den < 0 ? arg + 0.5 * (p - r) / den : arg;
      return kk / fine.fps + ONSET_OFFSET_S;
    });
  }

  // ---------- tempo ----------
  function estimateTempo(onset, fps, prior) {
    const minBpm = 40, maxBpm = 240;
    const maxLag = Math.ceil(fps * 60 / minBpm), minLag = Math.floor(fps * 60 / maxBpm);
    const win = Math.round(8 * fps), hopW = Math.round(win / 4), n = onset.length;
    const acc = new Float64Array(maxLag + 2);
    let windows = 0;
    for (let s = 0; s + win <= n || (s === 0); s += hopW) {
      const e = Math.min(n, s + win);
      let mean = 0; for (let i = s; i < e; i++) mean += onset[i]; mean /= (e - s);
      const seg = new Float64Array(e - s); for (let i = s; i < e; i++) seg[i - s] = onset[i] - mean;
      let z = 0; for (let i = 0; i < seg.length; i++) z += seg[i] * seg[i];
      if (z <= 1e-9) { if (e >= n) break; continue; }
      for (let lag = minLag; lag <= maxLag && lag < seg.length; lag++) {
        let a = 0; for (let i = 0; i + lag < seg.length; i++) a += seg[i] * seg[i + lag];
        acc[lag] += a / z;
      }
      windows++;
      if (e >= n) break;
    }
    const center = prior && prior.bpm ? prior.bpm : 120, sd = prior && prior.bpm ? 0.2 : 1.0;
    let best = -Infinity, bestLag = minLag;
    const score = new Float64Array(maxLag + 2);
    for (let lag = minLag; lag <= maxLag; lag++) {
      const bpm = 60 * fps / lag;
      const w = Math.exp(-0.5 * ((Math.log2(bpm) - Math.log2(center)) / sd) ** 2);
      score[lag] = Math.max(acc[lag], 0) * w;
      if (score[lag] > best) { best = score[lag]; bestLag = lag; }
    }
    let lag = bestLag;
    if (bestLag > minLag && bestLag < maxLag) {
      const a = score[bestLag - 1], b = score[bestLag], c = score[bestLag + 1], den = a - 2 * b + c;
      if (den < 0) lag = bestLag + 0.5 * (a - c) / den;
    }
    return { bpm: 60 * fps / lag, period: lag, strength: windows ? best / windows : 0 };
  }

  // ---------- beat tracking (dynamic programming, Ellis 2007) ----------
  function trackBeats(onset, fps, bpm, tightness) {
    tightness = tightness || 100;
    const n = onset.length, period = 60 * fps / bpm;
    let mean = 0; for (let i = 0; i < n; i++) mean += onset[i]; mean /= n;
    let sd = 0; for (let i = 0; i < n; i++) sd += (onset[i] - mean) ** 2; sd = Math.sqrt(sd / Math.max(1, n - 1)) || 1;
    const on = new Float64Array(n); for (let i = 0; i < n; i++) on[i] = onset[i] / sd;
    // local score: onset smoothed with a gaussian of width period/32
    const half = Math.round(period), g = new Float64Array(2 * half + 1);
    for (let i = -half; i <= half; i++) g[i + half] = Math.exp(-0.5 * (i * 32 / period) ** 2);
    const local = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let j = -half; j <= half; j++) { const k = i + j; if (k >= 0 && k < n) s += on[k] * g[j + half]; }
      local[i] = s;
    }
    const cum = new Float64Array(n), back = new Int32Array(n).fill(-1);
    const lo = Math.round(2 * period), hi = Math.round(period / 2);
    const txw = new Float64Array(lo - hi + 1);
    for (let d = hi; d <= lo; d++) txw[d - hi] = -tightness * Math.log(d / period) ** 2;
    let maxLocal = 0; for (let i = 0; i < n; i++) if (local[i] > maxLocal) maxLocal = local[i];
    let first = true;
    for (let i = 0; i < n; i++) {
      let best = -Infinity, arg = -1;
      for (let d = hi; d <= lo; d++) {
        const k = i - d; if (k < 0) break;
        const v = cum[k] + txw[d - hi];
        if (v > best) { best = v; arg = k; }
      }
      if (first || arg < 0) { cum[i] = local[i]; back[i] = -1; if (local[i] > 0.01 * maxLocal) first = false; }
      else { cum[i] = local[i] + best; back[i] = arg; }
    }
    // last beat: last local max of cum above half the median of maxima
    const maxima = [];
    for (let i = 1; i < n - 1; i++) if (cum[i] > cum[i - 1] && cum[i] >= cum[i + 1]) maxima.push(i);
    if (!maxima.length) return [];
    const vals = maxima.map(i => cum[i]).sort((a, b) => a - b), med = vals[vals.length >> 1];
    let last = maxima[maxima.length - 1];
    for (let j = maxima.length - 1; j >= 0; j--) if (cum[maxima[j]] >= 0.5 * med) { last = maxima[j]; break; }
    const beats = [];
    for (let i = last; i >= 0; i = back[i]) beats.push(i);
    beats.reverse();
    // trim weak beats at both ends
    const bl = beats.map(b => local[b]);
    const sm = bl.map((_, i) => { let s = 0, w = 0; for (let j = -2; j <= 2; j++) { const v = bl[i + j]; if (v !== undefined) { const ww = 0.5 - 0.5 * Math.cos(2 * Math.PI * (j + 3) / 6); s += v * ww; w += ww; } } return s / w; });
    let rmsL = 0; for (const v of sm) rmsL += v * v; rmsL = Math.sqrt(rmsL / Math.max(1, sm.length));
    let a = 0, b = beats.length - 1;
    const own = beats.map(f => { let m = 0; for (let j = -2; j <= 2; j++) { const v = on[f + j]; if (v > m) m = v; } return m; });
    const medOwn = median(own.slice());
    while (a < b && (sm[a] <= 0.5 * rmsL || own[a] < 0.15 * medOwn)) a++;
    while (b > a && (sm[b] <= 0.5 * rmsL || own[b] < 0.15 * medOwn)) b--;
    return beats.slice(a, b + 1);
  }

  // Sub-frame position of each beat (parabolic peak of the onset envelope within +-2 frames).
  function refineBeats(beats, onset) {
    return beats.map(b => {
      let k = b, best = onset[b];
      for (let j = -2; j <= 2; j++) { const v = onset[b + j]; if (v !== undefined && v > best) { best = v; k = b + j; } }
      const a = onset[k - 1], c = onset[k + 1];
      if (a === undefined || c === undefined) return k;
      const den = a - 2 * best + c;
      return den < 0 ? k + 0.5 * (a - c) / den : k;
    });
  }

  // A steady grid that still follows a live band: robust local line fit over +-4 beats.
  function smoothBeats(times) {
    const n = times.length, out = new Float64Array(n);
    if (n < 4) return Array.from(times);
    for (let i = 0; i < n; i++) {
      const lo = Math.max(0, i - 4), hi = Math.min(n - 1, i + 4);
      let w = [];
      for (let j = lo; j <= hi; j++) w.push(1);
      for (let it = 0; it < 3; it++) {
        let sw = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
        for (let j = lo; j <= hi; j++) { const ww = w[j - lo], x = j - i; sw += ww; sx += ww * x; sy += ww * times[j]; sxx += ww * x * x; sxy += ww * x * times[j]; }
        const den = sw * sxx - sx * sx, slope = den ? (sw * sxy - sx * sy) / den : 0, icpt = (sy - slope * sx) / sw;
        out[i] = icpt;
        const res = [];
        for (let j = lo; j <= hi; j++) res.push(Math.abs(times[j] - (icpt + slope * (j - i))));
        const s = Math.max(0.004, median(res.slice()) * 1.5);
        w = res.map(r => r <= s ? 1 : s / r);
      }
    }
    return Array.from(out);
  }

  function median(a) { if (!a.length) return 0; a.sort((x, y) => x - y); const m = a.length >> 1; return a.length % 2 ? a[m] : 0.5 * (a[m - 1] + a[m]); }
  function zscore(a) {
    let m = 0; for (const v of a) m += v; m /= a.length || 1;
    let s = 0; for (const v of a) s += (v - m) ** 2; s = Math.sqrt(s / (a.length || 1)) || 1;
    return a.map(v => (v - m) / s);
  }
  function frameVal(arr, f) { const k = Math.round(f); return arr[Math.min(arr.length - 1, Math.max(0, k))] || 0; }
  function windowMax(arr, f, r) { let m = 0; for (let j = -r; j <= r; j++) { const v = arr[Math.round(f) + j]; if (v > m) m = v; } return m; }

  // ---------- downbeats ----------
  function chooseDownbeat(beatFrames, feat, beatsPerBar) {
    const n = beatFrames.length;
    if (n < beatsPerBar * 2) return 0;
    const low = zscore(beatFrames.map(f => windowMax(feat.lowOn, f, 2)));
    // harmonic change between the beat before and the beat after
    const ch = beatFrames.map((f, i) => {
      if (i === 0) return 0;
      const a = beatChroma(feat, beatFrames[i - 1], f), b = beatChroma(feat, f, beatFrames[i + 1] || f + (f - beatFrames[i - 1]));
      return 1 - cosine(a, b);
    });
    const chz = zscore(ch);
    let best = -Infinity, arg = 0;
    for (let k = 0; k < beatsPerBar; k++) {
      let s = 0, c = 0;
      for (let i = k; i < n; i += beatsPerBar) { s += low[i] + chz[i]; c++; }
      const v = s / c;
      if (v > best) { best = v; arg = k; }
    }
    return arg;
  }
  function beatChroma(feat, f0, f1) {
    const v = new Float64Array(12), a = Math.max(0, Math.round(f0)), b = Math.min(feat.nframes, Math.max(a + 1, Math.round(f1)));
    for (let t = a; t < b; t++) for (let p = 0; p < 12; p++) v[p] += feat.chroma[t * 12 + p];
    return v;
  }
  function cosine(a, b) {
    let ab = 0, aa = 0, bb = 0;
    for (let i = 0; i < a.length; i++) { ab += a[i] * b[i]; aa += a[i] * a[i]; bb += b[i] * b[i]; }
    return aa && bb ? ab / Math.sqrt(aa * bb) : 0;
  }

  // ---------- sections ----------
  function barFeatures(feat, barFrames) {
    const nb = barFrames.length - 1, out = [], energy = [];
    const timbAll = [];
    for (let i = 0; i < nb; i++) {
      const a = Math.round(barFrames[i]), b = Math.max(a + 1, Math.round(barFrames[i + 1]));
      const c = new Float64Array(12), tm = new Float64Array(feat.ntimb); let e = 0, cnt = 0;
      for (let t = a; t < b && t < feat.nframes; t++) {
        for (let p = 0; p < 12; p++) c[p] += feat.chroma[t * 12 + p];
        for (let m = 0; m < feat.ntimb; m++) tm[m] += feat.timb[t * feat.ntimb + m];
        e += feat.rms[t] * feat.rms[t]; cnt++;
      }
      let mx = 0; for (let p = 0; p < 12; p++) mx = Math.max(mx, c[p]);
      for (let p = 0; p < 12; p++) c[p] = mx ? c[p] / mx : 0;
      for (let m = 0; m < feat.ntimb; m++) tm[m] /= Math.max(1, cnt);
      out.push(c); timbAll.push(tm); energy.push(Math.sqrt(e / Math.max(1, cnt)));
    }
    // standardise timbre per band across bars
    for (let m = 0; m < feat.ntimb; m++) {
      const col = zscore(timbAll.map(v => v[m]));
      timbAll.forEach((v, i) => { v[m] = col[i]; });
    }
    return out.map((c, i) => {
      const v = new Float64Array(12 + feat.ntimb);
      let cn = 0; for (let p = 0; p < 12; p++) cn += c[p] * c[p]; cn = Math.sqrt(cn) || 1;
      let tn = 0; for (let m = 0; m < feat.ntimb; m++) tn += timbAll[i][m] ** 2; tn = Math.sqrt(tn) || 1;
      for (let p = 0; p < 12; p++) v[p] = c[p] / cn;
      for (let m = 0; m < feat.ntimb; m++) v[12 + m] = 0.8 * timbAll[i][m] / tn;
      return v;
    }).map((v, i) => ({ v, e: energy[i] }));
  }

  function findSections(bars, opts) {
    const n = bars.length;
    if (n < 8) return [{ start: 0, end: n, label: 'Song', group: 0 }];
    const m = 4; // a section is a repeating progression: compare 4-bar windows
    const emb = bars.map((_, i) => { const parts = []; for (let j = 0; j < m; j++) parts.push(bars[Math.min(n - 1, i + j)].v); const v = new Float64Array(parts.length * parts[0].length); parts.forEach((p, j) => v.set(p, j * p.length)); return v; });
    const R = [];
    for (let i = 0; i < n; i++) { R.push(new Float64Array(n)); for (let j = 0; j < n; j++) R[i][j] = cosine(emb[i], emb[j]); }
    // structure features: circular time-lag rows, smoothed over time
    const lag = [];
    for (let i = 0; i < n; i++) { const r = new Float64Array(n); for (let l = 0; l < n; l++) r[l] = Math.max(0, R[i][(i + l) % n]) ** 2; lag.push(r); }
    const P = [];
    for (let i = 0; i < n; i++) {
      const r = new Float64Array(n); let w = 0;
      for (let d = -2; d <= 2; d++) { const k = i + d; if (k < 0 || k >= n) continue; const g = Math.exp(-0.5 * (d / 1.2) ** 2); w += g; for (let l = 0; l < n; l++) r[l] += g * lag[k][l]; }
      for (let l = 0; l < n; l++) r[l] /= w;
      P.push(r);
    }
    const nov = new Float64Array(n);
    for (let i = 1; i < n; i++) { let d = 0; for (let l = 0; l < n; l++) d += (P[i][l] - P[i - 1][l]) ** 2; nov[i] = Math.sqrt(d / n); }
    // texture (timbre + loudness) changes, from a plain bar similarity checkerboard
    const T = [];
    for (let i = 0; i < n; i++) { T.push(new Float64Array(n)); for (let j = 0; j < n; j++) T[i][j] = cosine(bars[i].v.subarray(12), bars[j].v.subarray(12)); }
    const tex = new Float64Array(n), L = 4;
    for (let i = 1; i < n; i++) {
      let s = 0, w = 0;
      for (let a = -L; a < L; a++) for (let b = -L; b < L; b++) {
        const x = i + a, y = i + b; if (x < 0 || y < 0 || x >= n || y >= n) continue;
        const g = Math.exp(-((a + 0.5) ** 2 + (b + 0.5) ** 2) / (L * L));
        s += (((a < 0) === (b < 0)) ? 1 : -1) * g * T[x][y]; w += g;
      }
      tex[i] = Math.max(0, s / w);
    }
    const en = bars.map(b => Math.log(b.e + 1e-6)), enj = new Float64Array(n);
    for (let i = 1; i < n; i++) { let a = 0, b = 0, ca = 0, cb = 0; for (let j = 1; j <= 2; j++) { if (i - j >= 0) { a += en[i - j]; ca++; } if (i + j - 1 < n) { b += en[i + j - 1]; cb++; } } enj[i] = Math.abs(b / cb - a / ca); }
    const z = a => { const v = Array.from(a).slice(2, Math.max(3, n - 2)), mu = v.reduce((s, x) => s + x, 0) / v.length, sd = Math.sqrt(v.reduce((s, x) => s + (x - mu) ** 2, 0) / v.length) || 1; return Array.from(a).map((x, i) => i ? (x - mu) / sd : 0); };
    // harmonic changes: checkerboard over the 4-bar-window similarity
    const har = new Float64Array(n);
    for (let i = 1; i < n; i++) {
      let s = 0, w = 0;
      for (let a = -L; a < L; a++) for (let b = -L; b < L; b++) {
        const x = i + a, y = i + b; if (x < 0 || y < 0 || x >= n || y >= n) continue;
        const g = Math.exp(-((a + 0.5) ** 2 + (b + 0.5) ** 2) / (L * L));
        s += (((a < 0) === (b < 0)) ? 1 : -1) * g * R[x][y]; w += g;
      }
      har[i] = Math.max(0, s / w);
    }
    const zs = z(nov), zt = z(tex), ze = z(enj), zh = z(har);
    const c = zs.map((v, i) => 0.6 * v + 0.6 * zt[i] + 0.3 * ze[i] + 0.8 * zh[i]);
    if (opts && opts.debug) opts.debug({ nov: zs, tex: zt, en: ze, har: zh, c });
    const minLen = (opts && opts.minBars) || 4;
    const peaks = [];
    for (let i = 2; i < n - 1; i++) {
      let isMax = true;
      for (let j = -2; j <= 2; j++) if (j && c[i + j] !== undefined && c[i + j] > c[i]) isMax = false;
      if (isMax && c[i] > 0.8) peaks.push(i);
    }
    peaks.sort((a, b) => c[b] - c[a]);
    const chosen = [];
    for (let p of peaks) {
      const g = Math.round(p / 4) * 4;
      if (g !== p && Math.abs(g - p) <= 1 && g > 0 && g < n && c[g] >= 0.6 * c[p]) p = g;
      if (chosen.every(q => Math.abs(q - p) >= minLen) && p >= 2 && n - p >= 2) chosen.push(p);
    }
    chosen.sort((a, b) => a - b);
    const bounds = [0, ...chosen, n], secs = [];
    for (let i = 0; i < bounds.length - 1; i++) secs.push({ start: bounds[i], end: bounds[i + 1] });
    return labelSections(secs, R, bars);
  }

  function segSim(S, a, b) {
    const la = a.end - a.start, lb = b.end - b.start, len = Math.min(la, lb);
    let best = -1;
    for (let off = -1; off <= 1; off++) {
      let s = 0, c = 0;
      for (let i = 0; i < len; i++) { const x = a.start + i, y = b.start + i + off; if (y < b.start || y >= b.end) continue; s += S[x][y]; c++; }
      if (c) best = Math.max(best, s / c);
    }
    return best * Math.min(1, 0.6 + 0.4 * len / Math.max(la, lb));
  }

  function labelSections(secs, S, bars) {
    const k = secs.length, group = new Array(k).fill(-1);
    const sims = [];
    for (let i = 0; i < k; i++) for (let j = i + 1; j < k; j++) sims.push(segSim(S, secs[i], secs[j]));
    const sorted = sims.slice().sort((a, b) => a - b);
    const thr = Math.max(0.8, sorted.length ? sorted[Math.floor(sorted.length * 0.6)] : 0.8);
    let g = 0;
    for (let i = 0; i < k; i++) {
      if (group[i] >= 0) continue;
      group[i] = g;
      for (let j = i + 1; j < k; j++) if (group[j] < 0 && segSim(S, secs[i], secs[j]) >= thr) group[j] = g;
      g++;
    }
    const energy = secs.map(s => { let e = 0; for (let i = s.start; i < s.end; i++) e += bars[i].e; return e / (s.end - s.start); });
    const groups = [];
    for (let i = 0; i < g; i++) {
      const members = secs.map((_, j) => j).filter(j => group[j] === i);
      groups.push({ id: i, members, energy: members.reduce((s, j) => s + energy[j], 0) / members.length });
    }
    const repeated = groups.filter(x => x.members.length >= 2).sort((a, b) => b.energy - a.energy);
    const names = new Array(k).fill(null);
    if (repeated.length) {
      repeated[0].members.forEach(j => { names[j] = 'Chorus'; });
      if (repeated[1]) repeated[1].members.forEach(j => { names[j] = repeated[1].members[0] < repeated[0].members[0] ? 'Verse' : 'Verse'; });
      // when the louder repeated group comes first, it is more likely the verse-chorus order is reversed
      if (repeated[1] && repeated[0].members[0] < repeated[1].members[0] && repeated[0].members[0] > 0) {
        repeated[0].members.forEach(j => { names[j] = 'Chorus'; });
      }
      for (let r = 2; r < repeated.length; r++) repeated[r].members.forEach(j => { names[j] = 'Pre-Chorus'; });
    }
    const maxE = Math.max(...energy);
    // middle parts that repeat nothing: one is a bridge at most; with no repeats at all,
    // fall back to the common verse/chorus alternation by loudness (the map stays editable)
    const mid = []; for (let i = 1; i < k - 1; i++) if (!names[i]) mid.push(i);
    const medE = mid.length ? mid.map(i => energy[i]).sort((x, y) => x - y)[mid.length >> 1] : 0;
    let bridgeUsed = repeated.length === 0;
    for (let i = 0; i < k; i++) {
      if (names[i]) continue;
      if (i === 0 && k > 2) names[i] = 'Intro';
      else if (i === k - 1 && k > 2) names[i] = 'Outro';
      else if (energy[i] < 0.6 * maxE) names[i] = 'Break';
      else if (!bridgeUsed && i > k / 2) { names[i] = 'Bridge'; bridgeUsed = true; }
      else names[i] = energy[i] >= medE ? 'Chorus' : 'Verse';
    }
    return secs.map((s, i) => ({ start: s.start, end: s.end, label: names[i], group: group[i] }));
  }

  // ---------- whole-song analysis ----------
  // x: mono samples, sr: their rate. prior: {bpm, beatsPerBar, sections:[{label,bars}]}
  function analyze(x, sr, prior, progress) {
    prior = prior || {};
    const y = resampleLinear(x, sr, 22050);
    const feat = features(y, 22050, { progress: p => progress && progress(0.7 * p) });
    const tempo = estimateTempo(feat.onset, feat.fps, prior);
    if (progress) progress(0.75);
    const beatFrames = trackBeats(feat.onset, feat.fps, tempo.bpm, 100);
    if (progress) progress(0.85);
    const refined = refineBeats(beatFrames, feat.onset);
    const fine = fineOnset(y, 22050);
    const raw = attackBeats(refined.map(f => f / feat.fps), fine);
    const beats = smoothBeats(raw);
    const bpb = prior.beatsPerBar || 4;
    const phase = chooseDownbeat(refined, feat, bpb);
    // bar lines in frames (extend one bar past the last beat)
    const barStartsIdx = [];
    for (let i = phase; i < beats.length; i += bpb) barStartsIdx.push(i);
    const barFrames = barStartsIdx.map(i => refined[i]);
    const lastBeatGap = refined.length > 1 ? refined[refined.length - 1] - refined[refined.length - 2] : feat.fps / 2;
    barFrames.push(Math.min(feat.nframes - 1, refined[refined.length - 1] + lastBeatGap));
    const bars = barFeatures(feat, barFrames);
    let sections = findSections(bars, { minBars: 4 });
    let sectionSource = 'heard';
    if (prior.sections && prior.sections.length) {
      const total = prior.sections.reduce((s, v) => s + v.bars, 0);
      if (Math.abs(total - bars.length) <= Math.max(2, 0.08 * bars.length)) {
        sections = []; let b = 0;
        for (const s of prior.sections) { const e = Math.min(bars.length, b + s.bars); if (e > b) sections.push({ start: b, end: e, label: s.label }); b = e; }
        if (b < bars.length && sections.length) sections[sections.length - 1].end = bars.length;
        sectionSource = 'chart';
      } else if (prior.sections.length === sections.length) {
        sections = sections.map((s, i) => ({ ...s, label: prior.sections[i].label }));
        sectionSource = 'heard+chart';
      }
    }
    if (progress) progress(1);
    const ivals = []; for (let i = 1; i < beats.length; i++) ivals.push(beats[i] - beats[i - 1]);
    return {
      version: 1,
      bpm: 60 / median(ivals.slice()),
      tempoEstimate: tempo.bpm,
      beats,                         // seconds, every beat
      beatsPerBar: bpb,
      downbeat: phase,               // index into beats of the first bar line
      sections: sections.map(s => ({ label: s.label, bar: s.start, bars: s.end - s.start })),
      sectionSource,
      confidence: Math.max(0, Math.min(1, tempo.strength * 3)),
    };
  }
  // Onset-flux peaks sit slightly after the true attack; measured on synthetic clicks.
  let ONSET_OFFSET_S = 0.0087;
  // Coarse (93 ms window) flux peaks come before the attack; measured on synthetic drums.
  const COARSE_BIAS_S = 0.029;

  // ---------- drum separation (harmonic/percussive median filtering) ----------
  // Two passes: masks from a half-rate mono analysis with a 31-frame ring buffer,
  // then the full-rate stereo resynthesis. Returns harmonic channels; percussive = input - harmonic.
  function sortedInsert(arr, n, v) { let i = n; while (i > 0 && arr[i - 1] > v) { arr[i] = arr[i - 1]; i--; } arr[i] = v; }
  function sortedRemove(arr, n, v) { let i = 0; while (i < n && arr[i] !== v) i++; for (; i < n - 1; i++) arr[i] = arr[i + 1]; }

  function hpssMasks(mono, sr, progress) {
    // analysis at half rate when the source is >= 32 kHz, so frames line up with the full-rate pass
    const factor = sr >= 32000 ? 2 : 1;
    const x = factor === 2 ? halve(mono) : mono;
    const nfft = 2048, hop = 512, nb = nfft / 2 + 1, K = 31, H = (K - 1) / 2;
    const nframes = 1 + Math.floor(x.length / hop);
    const win = hann(nfft), re = new Float64Array(nfft), im = new Float64Array(nfft);
    const ring = []; for (let i = 0; i < K; i++) ring.push(new Float32Array(nb));
    // per-bin sorted windows for the time-direction median
    const sortedW = []; for (let k = 0; k < nb; k++) sortedW.push(new Float32Array(K));
    const counts = new Int32Array(nb);
    const mask = new Uint8Array(nframes * nb);
    const tmp = new Float32Array(nb), pbuf = new Float32Array(K);
    function spectrum(t, out) {
      if (t < 0 || t >= nframes) { out.fill(0); return; }
      const c = t * hop - nfft / 2;
      for (let i = 0; i < nfft; i++) { const k = c + i; re[i] = (k >= 0 && k < x.length ? x[k] : 0) * win[i]; im[i] = 0; }
      fft(re, im, false);
      for (let k = 0; k < nb; k++) out[k] = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
    }
    // prime: frames -H..H
    for (let t = -H; t <= H; t++) {
      const slot = ((t % K) + K) % K;
      spectrum(t, ring[slot]);
      for (let k = 0; k < nb; k++) { sortedInsert(sortedW[k], counts[k], ring[slot][k]); counts[k]++; }
    }
    for (let t = 0; t < nframes; t++) {
      const cur = ring[((t % K) + K) % K];
      // percussive: median across frequency within this frame
      for (let k = 0; k < nb; k++) {
        let n = 0;
        for (let j = -H; j <= H; j++) { const q = k + j; pbuf[n++] = (q >= 0 && q < nb) ? cur[q] : 0; }
        // partial selection for median of K values
        const arr = pbuf.subarray(0, n);
        tmp[k] = quickMedian(arr);
      }
      for (let k = 0; k < nb; k++) {
        const h = sortedW[k][H], p = tmp[k];
        const hh = h * h, pp = p * p, s = hh + pp;
        mask[t * nb + k] = s > 0 ? Math.round(255 * hh / s) : 128;
      }
      // slide the window: drop frame t-H, add frame t+H+1
      const outSlot = (((t - H) % K) + K) % K;
      for (let k = 0; k < nb; k++) sortedRemove(sortedW[k], K, ring[outSlot][k]);
      spectrum(t + H + 1, ring[outSlot]);
      for (let k = 0; k < nb; k++) sortedInsert(sortedW[k], K - 1, ring[outSlot][k]);
      if (progress && (t & 255) === 0) progress(t / nframes);
    }
    return { mask, nframes, nb, hop: hop * factor, nfft: nfft * factor, factor };
  }
  function quickMedian(a) {
    const n = a.length, k = n >> 1;
    let lo = 0, hi = n - 1;
    while (lo < hi) {
      const piv = a[(lo + hi) >> 1]; let i = lo, j = hi;
      while (i <= j) { while (a[i] < piv) i++; while (a[j] > piv) j--; if (i <= j) { const t = a[i]; a[i] = a[j]; a[j] = t; i++; j--; } }
      if (k <= j) hi = j; else if (k >= i) lo = i; else break;
    }
    return a[k];
  }

  function hpssApply(channels, M, progress) {
    const { mask, nframes, nb, hop, nfft } = M;
    const fullNb = nfft / 2 + 1, win = hann(nfft, true);
    const out = channels.map(c => new Float32Array(c.length));
    const norm = new Float32Array(channels[0].length);
    const re = new Float64Array(nfft), im = new Float64Array(nfft), g = new Float64Array(fullNb);
    for (let t = 0; t < nframes; t++) {
      // gain per full-rate bin
      let hiMean = 0, cnt = 0;
      for (let k = 0; k < fullNb; k++) {
        if (k < nb) { g[k] = mask[t * nb + k] / 255; if (k > nb * 0.75) { hiMean += g[k]; cnt++; } }
        else g[k] = cnt ? hiMean / cnt : 0.5;
      }
      const c0 = t * hop - nfft / 2;
      for (let ch = 0; ch < channels.length; ch++) {
        const x = channels[ch], y = out[ch];
        for (let i = 0; i < nfft; i++) { const k = c0 + i; re[i] = (k >= 0 && k < x.length ? x[k] : 0) * win[i]; im[i] = 0; }
        fft(re, im, false);
        for (let k = 0; k < fullNb; k++) { re[k] *= g[k]; im[k] *= g[k]; }
        for (let k = 1; k < nfft / 2; k++) { re[nfft - k] = re[k]; im[nfft - k] = -im[k]; }
        fft(re, im, true);
        for (let i = 0; i < nfft; i++) { const k = c0 + i; if (k >= 0 && k < y.length) y[k] += re[i] * win[i]; }
      }
      for (let i = 0; i < nfft; i++) { const k = c0 + i; if (k >= 0 && k < norm.length) norm[k] += win[i] * win[i]; }
      if (progress && (t & 255) === 0) progress(t / nframes);
    }
    for (const y of out) for (let i = 0; i < y.length; i++) y[i] = norm[i] > 1e-6 ? y[i] / norm[i] : 0;
    return out;
  }

  const api = { fft, hann, halve, resampleLinear, features, estimateTempo, trackBeats, refineBeats, fineOnset, attackBeats, smoothBeats,
    chooseDownbeat, barFeatures, findSections, analyze, hpssMasks, hpssApply, median,
    setOnsetOffset(v) { ONSET_OFFSET_S = v; }, get onsetOffset() { return ONSET_OFFSET_S; } };
  if (typeof module === 'object' && module.exports) module.exports = api; else root.BandDSP = api;
})(typeof self !== 'undefined' ? self : this);
