// Drum separation core: MDX-Net (KUIELab, MIT) drums model through onnxruntime-web.
// Mirrors KUIELab's mdx-net inference: n_fft 4096, hop 1024, periodic Hann, centered reflect STFT per chunk,
// the lower 2048 bins as [L.re, L.im, R.re, R.im] in, the drums' spectrogram out.
const NFFT = 4096, HOP = 1024, DIMF = 2048, NB = NFFT / 2 + 1;
const WIN = new Float32Array(NFFT); for (let i = 0; i < NFFT; i++) WIN[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / NFFT);
// iterative radix-2 complex FFT, in place on re/im (Float64Array), size NFFT
const LOG = 12, REV = new Uint16Array(NFFT), COS = new Float64Array(NFFT / 2), SIN = new Float64Array(NFFT / 2);
for (let i = 0; i < NFFT; i++) { let r = 0; for (let b = 0; b < LOG; b++) r |= ((i >> b) & 1) << (LOG - 1 - b); REV[i] = r; }
for (let i = 0; i < NFFT / 2; i++) { COS[i] = Math.cos(2 * Math.PI * i / NFFT); SIN[i] = -Math.sin(2 * Math.PI * i / NFFT); }
function fft(re, im, inv) {
  for (let i = 0; i < NFFT; i++) { const j = REV[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
  const sg = inv ? -1 : 1;
  for (let size = 2; size <= NFFT; size <<= 1) {
    const half = size >> 1, step = NFFT / size;
    for (let st = 0; st < NFFT; st += size) {
      for (let k = 0; k < half; k++) {
        const wr = COS[k * step], wi = sg * SIN[k * step], a = st + k, b = a + half;
        const tr = re[b] * wr - im[b] * wi, ti = re[b] * wi + im[b] * wr;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
      }
    }
  }
}
const fre = new Float64Array(NFFT), fim = new Float64Array(NFFT);
// STFT of one channel segment x (length L) into out (Float32Array [4][DIMF][T]) at channel offsets cre/cim
function stftInto(x, out, T, cre, cim) {
  const L = x.length, P = NFFT / 2;
  const at = (i) => { // centered reflect padding
    let j = i - P; if (j < 0) j = -j; if (j >= L) j = 2 * (L - 1) - j; return x[j];
  };
  for (let t = 0; t < T; t++) {
    const s = t * HOP;
    for (let i = 0; i < NFFT; i++) { fre[i] = at(s + i) * WIN[i]; fim[i] = 0; }
    fft(fre, fim, false);
    for (let f = 0; f < DIMF; f++) { out[(cre * DIMF + f) * T + t] = fre[f]; out[(cim * DIMF + f) * T + t] = fim[f]; }
  }
}
// iSTFT of model output channels (cre, cim) back to length L
function istftFrom(o, T, cre, cim, L) {
  const P = NFFT / 2, n = NFFT + HOP * (T - 1), y = new Float64Array(n), w = new Float64Array(n);
  for (let t = 0; t < T; t++) {
    for (let f = 0; f < NFFT; f++) { fre[f] = 0; fim[f] = 0; }
    for (let f = 0; f < DIMF; f++) { const r = o[(cre * DIMF + f) * T + t], i = o[(cim * DIMF + f) * T + t]; fre[f] = r; fim[f] = i; if (f > 0) { fre[NFFT - f] = r; fim[NFFT - f] = -i; } }
    fft(fre, fim, true);
    const s = t * HOP;
    for (let i = 0; i < NFFT; i++) { const v = fre[i] / NFFT * WIN[i]; y[s + i] += v; w[s + i] += WIN[i] * WIN[i]; }
  }
  const r = new Float32Array(L); for (let i = 0; i < L; i++) { const k = i + P; r[i] = y[k] / Math.max(w[k], 1e-8); } return r;
}
// Geometry: chunks of HOP*(dimT-1) samples; each keeps its middle `gen` samples (TRIM cut at both ends).
function geometry(dimT) { const chunk = HOP * (dimT - 1), trim = NFFT / 2; return { chunk, trim, gen: chunk - 2 * trim }; }
// Separate a part of a song. xl/xr hold song samples [start - trim, start + n + pad) (zeros outside the song);
// returns the drums for song samples [start, start + n). start must be a multiple of gen for results identical to one pass.
async function separatePart(xl, xr, n, dimT, run, onProgress) {
  const { chunk, trim, gen } = geometry(dimT);
  const dl = new Float32Array(n), dr = new Float32Array(n);
  const nChunks = Math.ceil(n / gen);
  const segL = new Float32Array(chunk), segR = new Float32Array(chunk);
  for (let c = 0; c < nChunks; c++) {
    const i0 = c * gen;
    for (let i = 0; i < chunk; i++) { const k = i0 + i; segL[i] = k < xl.length ? xl[k] : 0; segR[i] = k < xr.length ? xr[k] : 0; }
    const inp = new Float32Array(4 * DIMF * dimT);
    stftInto(segL, inp, dimT, 0, 1); stftInto(segR, inp, dimT, 2, 3);
    const o = await run(inp, dimT);
    const yl = istftFrom(o, dimT, 0, 1, chunk), yr = istftFrom(o, dimT, 2, 3, chunk);
    for (let i = trim; i < chunk - trim; i++) { const k = i0 + i - trim; if (k < n) { dl[k] = yl[i]; dr[k] = yr[i]; } }
    onProgress && onProgress((c + 1) / nChunks);
  }
  return { dl, dr };
}
// Cut a song into `parts` jobs at chunk boundaries: [{start, n, xl, xr}]
function splitSong(left, right, dimT, parts) {
  const { chunk, trim, gen } = geometry(dimT), N = left.length;
  const nChunks = Math.ceil(N / gen), per = Math.ceil(nChunks / parts), jobs = [];
  for (let c0 = 0; c0 < nChunks; c0 += per) {
    const start = c0 * gen, n = Math.min(N, (c0 + per) * gen) - start, len = n + 2 * trim + chunk;
    const xl = new Float32Array(len), xr = new Float32Array(len);
    for (let i = 0; i < len; i++) { const k = start - trim + i; if (k >= 0 && k < N) { xl[i] = left[k]; xr[i] = right[k]; } }
    jobs.push({ start, n, xl, xr });
  }
  return jobs;
}
async function separateDrums(left, right, dimT, run, onProgress) {
  const [j] = splitSong(left, right, dimT, 1); return separatePart(j.xl, j.xr, j.n, dimT, run, onProgress);
}
export { separateDrums, separatePart, splitSong, geometry, DIMF };
