// Background worker: separates the drums from a song with MDX-Net on the phone (WebGPU when it checks out, else CPU).
import { separatePart, DIMF } from './sep-core.js';
let ortP = null, sess = null, ep = null, ort = null;
const DIMT = 128;
async function loadOrt(kind) {
  ort = kind === 'webgpu' ? await import('./ort/ort.webgpu.min.mjs') : await import('./ort/ort.wasm.min.mjs');
  ort.env.wasm.wasmPaths = new URL('./ort/', self.location.href).href;
  ort.env.wasm.numThreads = 1; ort.env.wasm.proxy = false;
  return ort;
}
function snr(a, b) { let s = 0, e = 0; for (let i = 0; i < a.length; i++) { s += b[i] * b[i]; e += (a[i] - b[i]) ** 2; } return 10 * Math.log10(s / Math.max(e, 1e-20)); }
async function init(modelUrl, want) {
  const bytes = new Uint8Array(await (await fetch(modelUrl)).arrayBuffer());
  const probe = new Float32Array(4 * DIMF * DIMT); let seed = 7; for (let i = 0; i < probe.length; i++) { seed = (seed * 1103515245 + 12345) >>> 0; probe[i] = (seed / 4294967296 - 0.5) * 4; }
  if (want !== 'wasm' && self.navigator && navigator.gpu) {
    try {
      const o = await loadOrt('webgpu');
      const g = await o.InferenceSession.create(bytes, { executionProviders: ['webgpu'] });
      const c = await o.InferenceSession.create(bytes, { executionProviders: ['wasm'] });
      const t0 = performance.now(); const og = (await g.run({ input: new o.Tensor('float32', probe, [1, 4, DIMF, DIMT]) })).output.data; const tg = performance.now() - t0;
      const t1 = performance.now(); const oc = (await c.run({ input: new o.Tensor('float32', probe, [1, 4, DIMF, DIMT]) })).output.data; const tc = performance.now() - t1;
      const q = snr(og, oc);
      postMessage({ log: `webgpu check: ${q.toFixed(1)} dB, gpu ${tg.toFixed(0)} ms, cpu ${tc.toFixed(0)} ms` });
      if (q > 40 && tg < tc) { sess = g; ep = 'webgpu'; try { c.release(); } catch (e) {} return; }
      sess = c; ep = 'wasm'; try { g.release(); } catch (e) {} return;
    } catch (e) { postMessage({ log: 'webgpu unavailable: ' + (e && e.message) }); }
  }
  const o = await loadOrt('wasm');
  sess = await o.InferenceSession.create(bytes, { executionProviders: ['wasm'] }); ep = 'wasm';
}
onmessage = async (e) => {
  const d = e.data;
  try {
    if (d.kind === 'init') { if (!ortP) ortP = init(d.model, d.want); await ortP; postMessage({ id: d.id, ep }); return; }
    if (d.kind === 'separate') {
      await ortP;
      const t0 = performance.now();
      const r = await separatePart(d.xl, d.xr, d.n, DIMT, async (inp, T) => (await sess.run({ input: new ort.Tensor('float32', inp, [1, 4, DIMF, T]) })).output.data, (p) => postMessage({ id: d.id, progress: p }));
      postMessage({ id: d.id, dl: r.dl, dr: r.dr, ep, ms: performance.now() - t0 }, [r.dl.buffer, r.dr.buffer]);
    }
  } catch (err) { postMessage({ id: d.id, error: String(err && err.message || err) }); }
};
