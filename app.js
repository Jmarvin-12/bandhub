/* Bandhub 2027: your band without drums, the original drummer's part, and a coach that hears you play. MIT licence. */
'use strict';
const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const todayKey = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const SR = 44100;
const SEC_ES = { intro: 'Intro', verse: 'Verso', 'pre-chorus': 'Pre-coro', chorus: 'Coro', 'post-chorus': 'Post-coro', bridge: 'Puente', solo: 'Solo', outro: 'Final', ending: 'Cierre', interlude: 'Interludio', instrumental: 'Instrumental', breakdown: 'Breakdown', break: 'Corte', tag: 'Tag', refrain: 'Estribillo', part: 'Parte', song: 'Canción' };
const SEC_COLORS = { intro: '#8b8bff', verse: '#3ad1c9', 'pre-chorus': '#f5b83d', chorus: '#ff4a6e', 'post-chorus': '#ff7aa0', bridge: '#b57bff', solo: '#ffd23f', outro: '#7f8aa3', ending: '#7f8aa3', interlude: '#62b6ff', instrumental: '#62b6ff', breakdown: '#ff8a3d', break: '#ff8a3d', tag: '#9ad35b', refrain: '#ff4a6e', part: '#a3a3a3' };
const secKey = (l) => String(l || 'part').toLowerCase();
const secName = (l) => SEC_ES[secKey(l)] || l;
const secColor = (l) => SEC_COLORS[secKey(l)] || '#a3a3a3';
let toastT = 0;
function toast(msg, ms = 2800) { const el = $('toast'); el.textContent = msg; el.classList.add('on'); clearTimeout(toastT); toastT = setTimeout(() => el.classList.remove('on'), ms); }
const norm = (x) => String(x).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '');

// ---------------- storage: songs, audio files, separated drums ----------------
const Store = (() => {
  let dbp = null; const mem = { songs: new Map(), blobs: new Map(), stems: new Map(), kv: new Map() };
  function open() {
    if (dbp) return dbp;
    dbp = new Promise((res) => {
      try {
        const r = indexedDB.open('bandhub2', 1);
        r.onupgradeneeded = () => { const d = r.result; for (const s of ['songs', 'blobs', 'stems']) d.createObjectStore(s); d.createObjectStore('kv'); };
        r.onsuccess = () => res(r.result); r.onerror = () => res(null); r.onblocked = () => res(null);
      } catch (e) { res(null); }
    });
    return dbp;
  }
  async function req(store, mode, fn) {
    const d = await open(); if (!d) return undefined;
    return new Promise((res) => { try { const tr = d.transaction(store, mode), r = fn(tr.objectStore(store)); tr.oncomplete = () => res(r ? r.result : undefined); tr.onerror = () => res(undefined); tr.onabort = () => res(undefined); } catch (e) { res(undefined); } });
  }
  try { navigator.storage && navigator.storage.persist && navigator.storage.persist(); } catch (e) {}
  const api = {};
  for (const s of ['songs', 'blobs', 'stems', 'kv']) {
    api[s] = {
      async get(k) { const r = await req(s, 'readonly', (o) => o.get(k)); return r !== undefined ? r : mem[s].get(k); },
      async put(k, v) { mem[s].set(k, v); await req(s, 'readwrite', (o) => o.put(v, k)); },
      async del(k) { mem[s].delete(k); await req(s, 'readwrite', (o) => o.delete(k)); },
      async all() { const r = await req(s, 'readonly', (o) => o.getAll()); return r || [...mem[s].values()]; },
    };
  }
  api.get = async (k, def) => { const v = await api.kv.get(k); return v === undefined || v === null ? def : v; };
  api.set = (k, v) => api.kv.put(k, v);
  return api;
})();

// ---------------- workers ----------------
function workerClient(url, opts) {
  let w = null, seq = 0; const pend = new Map();
  const get = () => {
    if (w) return w;
    w = new Worker(url, opts);
    w.onmessage = (e) => { const d = e.data; if (d.log) { console.log('[' + url + ']', d.log); return; } const p = pend.get(d.id); if (!p) return; if (d.progress != null && !d.done && !d.dl) { p.prog && p.prog(d.progress); return; } pend.delete(d.id); d.error ? p.rej(new Error(d.error)) : p.res(d); };
    w.onerror = (e) => { for (const p of pend.values()) p.rej(new Error(e.message || 'worker error')); pend.clear(); };
    return w;
  };
  return { run(msg, transfer, prog) { const ww = get(); const id = ++seq; return new Promise((res, rej) => { pend.set(id, { res, rej, prog }); ww.postMessage({ ...msg, id }, transfer || []); }); }, kill() { if (w) { w.terminate(); w = null; } for (const p of pend.values()) p.rej(new Error('aborted')); pend.clear(); } };
}
const Ana = workerClient('anal-worker.js');

// The AI that takes the drums out: one worker per core on the CPU, one on the GPU when the GPU checks out.
const Sep = {
  pool: [], ep: null, initP: null,
  async init() {
    if (this.initP) return this.initP;
    this.initP = (async () => {
      const first = workerClient('sep-worker.js', { type: 'module' });
      const want = await Store.get('sepWant', 'auto');
      const r = await first.run({ kind: 'init', model: 'models/drums.onnx', want });
      this.ep = r.ep; this.pool = [first];
      if (r.ep !== 'webgpu') {
        // each AI worker holds ~400 MB while it works; phones get two so the tab is never killed for memory
        const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
        const n = clamp((navigator.hardwareConcurrency || 4) - 1, 1, ios ? 2 : 3);
        for (let i = 1; i < n; i++) { const w = workerClient('sep-worker.js', { type: 'module' }); this.pool.push(w); }
        await Promise.all(this.pool.slice(1).map((w) => w.run({ kind: 'init', model: 'models/drums.onnx', want: 'wasm' })));
      }
      return this.ep;
    })();
    try { return await this.initP; } catch (e) { this.initP = null; throw e; }
  },
  // stop at once (a song the user added goes before the practice song)
  // frees the AI's memory when there is nothing left to process
  release() { for (const w of this.pool) w.kill(); this.pool = []; this.initP = null; },
  abort() { this.aborted = true; for (const w of this.pool) w.kill(); this.pool = []; this.initP = null; this.ep = null; },
  // left/right: Float32Array at 44.1 kHz. Returns drums {dl, dr}.
  async separate(left, right, onProgress) {
    this.aborted = false; await this.init();
    const jobs = splitSong(left, right, 128, this.pool.length * (this.ep === 'webgpu' ? 1 : 2));
    const N = left.length, dl = new Float32Array(N), dr = new Float32Array(N), prog = jobs.map(() => 0), weight = jobs.map((j) => j.n / N);
    const report = () => onProgress && onProgress(prog.reduce((s, p, i) => s + p * weight[i], 0));
    let next = 0;
    await Promise.all(this.pool.map(async (w) => {
      while (next < jobs.length && !this.aborted) {
        const k = next++, j = jobs[k];
        const r = await w.run({ kind: 'separate', xl: j.xl, xr: j.xr, n: j.n }, [j.xl.buffer, j.xr.buffer], (p) => { prog[k] = p; report(); });
        dl.set(r.dl, j.start); dr.set(r.dr, j.start); prog[k] = 1; report();
      }
    }));
    if (this.aborted) throw new Error('aborted');
    return { dl, dr };
  },
};
// same cut as sep-core.js splitSong (kept here so the main thread needs no module import)
function splitSong(left, right, dimT, parts) {
  const NFFT = 4096, HOP = 1024, chunk = HOP * (dimT - 1), trim = NFFT / 2, gen = chunk - 2 * trim, N = left.length;
  const nChunks = Math.ceil(N / gen), per = Math.ceil(nChunks / parts), jobs = [];
  for (let c0 = 0; c0 < nChunks; c0 += per) {
    const start = c0 * gen, n = Math.min(N, (c0 + per) * gen) - start, len = n + 2 * trim + chunk;
    const xl = new Float32Array(len), xr = new Float32Array(len);
    const a = start - trim, from = Math.max(0, a), to = Math.min(N, a + len);
    if (to > from) { xl.set(left.subarray(from, to), from - a); xr.set(right.subarray(from, to), from - a); }
    jobs.push({ start, n, xl, xr });
  }
  return jobs;
}

// ---------------- decoding at 44.1 kHz ----------------
async function decode44(ab) {
  const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const c = new OAC(2, SR, SR);
  let buf;
  try { buf = await new Promise((res, rej) => { const p = c.decodeAudioData(ab, res, rej); if (p && p.then) p.then(res, rej); }); }
  catch (e) { throw new Error('Este teléfono no puede leer el audio de ese archivo'); }
  const L = buf.getChannelData(0).slice(), R = (buf.numberOfChannels > 1 ? buf.getChannelData(1) : buf.getChannelData(0)).slice();
  return { L, R, sr: buf.sampleRate };
}
const toI16 = (f) => { const o = new Int16Array(f.length); for (let i = 0; i < f.length; i++) { const v = f[i] * 32767; o[i] = v > 32767 ? 32767 : v < -32768 ? -32768 : v; } return o; };
const toF32 = (s) => { const o = new Float32Array(s.length); for (let i = 0; i < s.length; i++) o[i] = s[i] / 32767; return o; };
async function hashBuf(ab) {
  try { const h = await crypto.subtle.digest('SHA-256', ab); return 's' + [...new Uint8Array(h)].slice(0, 10).map((b) => b.toString(16).padStart(2, '0')).join(''); }
  catch (e) { return 's' + ab.byteLength.toString(16) + Date.now().toString(36); }
}
// ---------------- screen stays on while playing ----------------
const Awake = {
  lock: null, want: false,
  async on() { this.want = true; try { if (navigator.wakeLock && !this.lock) { this.lock = await navigator.wakeLock.request('screen'); this.lock.addEventListener('release', () => { this.lock = null; }); } } catch (e) {} },
  off() { this.want = false; try { this.lock && this.lock.release(); } catch (e) {} this.lock = null; },
};
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && Awake.want) Awake.on(); });

// ---------------- audio engine ----------------
const Eng = {
  ctx: null, stretch: null, master: null, music: null, drums: null, clickBus: null, voiceBus: null,
  buf: null, sr: 44100, duration: 0, sep: null, cues: {}, ready: false,
  playing: false, segCtx: 0, segSong: 0, rate: 1, loop: null,
  schedSong: 0, schedCtx: 0, timer: 0, scheduled: [], beatQueue: [],
  grid: null,        // {beats, beatsPerBar, downbeat}
  clickMode: 1,      // 0 off, 1 every beat, 2 on 2 and 4
  clickMask: null,   // function(barIdx, beatInBar) -> bool, used by the trainer
  voiceOn: true, countIn: 1, onBeatAt: null, takeStartBar: 0,

  async init() {
    if (this.initP) return this.initP;
    this.initP = (async () => {
      const AC = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AC({ latencyHint: 'interactive' });
      const c = this.ctx;
      this.master = c.createGain(); this.master.connect(c.destination);
      this.music = c.createGain(); this.drums = c.createGain(); this.clickBus = c.createGain(); this.voiceBus = c.createGain();
      this.music.connect(this.master); this.drums.connect(this.master); this.clickBus.connect(this.master); this.voiceBus.connect(this.master);
      this.voiceBus.gain.value = 0.9;
      this.makeClicks();
      this.loadCues();
      c.onstatechange = () => { if (c.state !== 'running' && this.playing && this.unlocked) this.interrupted(); };
      try {
        SignalsmithStretch.moduleUrl = new URL('stretch-worklet.js', location.href).href;
        this.stretch = await SignalsmithStretch(c, { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [4] });
        const split = c.createChannelSplitter(4), mH = c.createChannelMerger(2), mP = c.createChannelMerger(2);
        this.stretch.connect(split);
        split.connect(mH, 0, 0); split.connect(mH, 1, 1); split.connect(mP, 2, 0); split.connect(mP, 3, 1);
        mH.connect(this.music); mP.connect(this.drums);
        this.stretchOk = true;
      } catch (e) { console.error(e); this.stretchOk = false; toast('Este teléfono no puede cambiar el tempo'); }
    })();
    return this.initP;
  },
  unlock() {
    const c = this.ctx; if (!c) return;
    if (c.state !== 'running') c.resume();
    try { if (navigator.audioSession && !Mic.stream) navigator.audioSession.type = 'playback'; } catch (e) {}
    if (!this.unlocked) {
      this.unlocked = true;
      const b = c.createBuffer(1, 1, c.sampleRate), s = c.createBufferSource(); s.buffer = b; s.connect(c.destination); s.start();
      // an <audio> element playing silence moves iOS into "playback", so the ring/silent switch does not mute the app
      try {
        const n = 4410, wav = new ArrayBuffer(44 + n * 2), v = new DataView(wav); const w = (o, s) => [...s].forEach((ch, i) => v.setUint8(o + i, ch.charCodeAt(0)));
        w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 44100, true); v.setUint32(28, 88200, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, n * 2, true);
        const a = new Audio(URL.createObjectURL(new Blob([wav], { type: 'audio/wav' }))); a.loop = true; a.setAttribute('playsinline', ''); a.volume = 0.01; a.play().catch(() => {}); this.silentEl = a;
      } catch (e) {}
    }
  },
  interrupted() {
    // a phone call, Siri or leaving the app stops the audio clock; stop cleanly so nothing is out of sync when it comes back
    this.stop();
    Coach.onInterrupt();
    setPlayIcon();
  },
  makeClicks() {
    const c = this.ctx, mk = (f, dur, amp) => { const n = Math.round(c.sampleRate * dur), b = c.createBuffer(1, n, c.sampleRate), d = b.getChannelData(0); for (let i = 0; i < n; i++) { const tt = i / c.sampleRate; d[i] = amp * Math.exp(-tt * 60) * (Math.sin(2 * Math.PI * f * tt) + 0.35 * Math.sin(2 * Math.PI * f * 2.01 * tt)); } return b; };
    this.clickHi = mk(1760, 0.08, 0.9); this.clickLo = mk(1175, 0.07, 0.7);
  },
  async loadCues() {
    try {
      const j = await (await fetch('cues.json')).json();
      for (const [k, b64] of Object.entries(j)) {
        const bin = atob(b64), u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
        this.ctx.decodeAudioData(u.buffer).then((b) => { this.cues[k] = b; }).catch(() => {});
      }
    } catch (e) {}
  },
  outLat() { const c = this.ctx; return (c && (c.outputLatency || 0) + (c.baseLatency || 0)) || 0; },

  async setSong(buf) {
    this.stop();
    this.buf = buf; this.sr = buf.sampleRate; this.duration = buf.duration; this.sep = null;
    if (!this.stretchOk) return;
    await this.stretch.dropBuffers();
    // fresh arrays each time: the node hands them back on dropBuffers, and one array listed twice breaks that
    const L = buf.getChannelData(0).slice(), R = (buf.numberOfChannels > 1 ? buf.getChannelData(1) : buf.getChannelData(0)).slice();
    const Z1 = new Float32Array(L.length), Z2 = new Float32Array(L.length);
    await this.stretch.addBuffers([L, R, Z1, Z2], [L.buffer, R.buffer, Z1.buffer, Z2.buffer]);
  },
  async setSeparated(hl, hr, pl, pr) {
    if (!this.stretchOk) return;
    const pos = this.playing ? this.songNow(this.ctx.currentTime + 0.25) : null;
    await this.stretch.dropBuffers();
    await this.stretch.addBuffers([hl, hr, pl, pr], [hl.buffer, hr.buffer, pl.buffer, pr.buffer]);
    this.sep = true;
    if (pos != null && this.playing) this.restartAt(pos);
  },

  // song time heard at context time t (no latency compensation)
  songNow(tc) {
    if (!this.playing) return this.segSong;
    let s = this.segSong + (tc - this.segCtx) * this.rate;
    if (this.loop && this.segSong < this.loop[1] && s >= this.loop[1]) { const L = this.loop[1] - this.loop[0]; s = this.loop[0] + ((s - this.loop[0]) % L); }
    return s;
  },
  beatDurAt(tt) { const b = this.grid.beats; let i = this.beatIndex(tt); i = clamp(i, 0, b.length - 2); return b[i + 1] - b[i]; },
  beatIndex(tt) { const b = this.grid.beats; let lo = 0, hi = b.length - 1; if (tt < b[0]) return -1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (b[m] <= tt) lo = m; else hi = m - 1; } return lo; },

  play(from) {
    if (!this.ctx || !this.grid) return;
    this.unlock();
    this.stop(true);
    const c = this.ctx, t0 = c.currentTime + 0.2;
    let start = from != null ? from : this.segSong;
    const bpb = this.grid.beatsPerBar, beats = this.grid.beats;
    if (this.duration && start >= this.duration - 0.5) start = this.loop ? this.loop[0] : 0;
    const nCount = this.countIn * bpb;
    const bd = this.beatDurAt(Math.max(start, beats[0])) / this.rate;
    // a start just before a beat moves onto it, so the count-in lands musically
    const bi = this.beatIndex(start);
    if (bi >= 0 && bi + 1 < beats.length && beats[bi + 1] - start < 0.08) start = beats[bi + 1];
    const songCtx = t0 + nCount * bd;
    for (let k = 0; k < nCount; k++) {
      const when = t0 + k * bd, acc = k % bpb === 0;
      this.clickAt(when, acc, true);
      if (this.voiceOn && k >= nCount - bpb) this.voiceAt(['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'][k % bpb], when + 0.02);
      this.onBeatAt && this.onBeatAt(when, { count: true, beatInBar: k % bpb, n: k, click: true });
    }
    this.segCtx = songCtx; this.segSong = start; this.playing = true;
    this.countEnd = songCtx;
    if (this.buf && this.stretchOk) {
      const sch = { active: true, input: start, rate: this.rate, output: songCtx, semitones: 0 };
      if (this.loop) { sch.loopStart = this.loop[0]; sch.loopEnd = this.loop[1]; } else { sch.loopStart = 0; sch.loopEnd = 0; }
      this.stretch.schedule(sch);
    } else if (this.buf) {
      const s = c.createBufferSource(); s.buffer = this.buf; s.connect(this.music); s.start(songCtx, start); this.plain = s;
    }
    this.schedSong = start - 1e-6; this.schedCtx = songCtx;
    clearInterval(this.timer); this.timer = setInterval(() => this.tick(), 25); this.tick();
    Awake.on();
  },
  restartAt(pos) {
    const c = this.ctx, when = c.currentTime + 0.15;
    this.cancelScheduled();
    this.segCtx = when; this.segSong = pos; this.schedSong = pos - 1e-6; this.schedCtx = when; this.countEnd = when;
    if (this.buf && this.stretchOk) {
      const sch = { active: true, input: pos, rate: this.rate, output: when };
      if (this.loop) { sch.loopStart = this.loop[0]; sch.loopEnd = this.loop[1]; } else { sch.loopStart = 0; sch.loopEnd = 0; }
      this.stretch.schedule(sch);
    }
  },
  stop(keep) {
    if (!this.ctx) return;
    if (this.playing) this.segSong = clamp(this.songNow(this.ctx.currentTime), 0, this.duration || 1e9);
    this.playing = false;
    clearInterval(this.timer);
    this.cancelScheduled();
    // a stop dated in the past: the stretch library drops a stop at 'now' when a later start is added, then plays the start early
    if (this.stretchOk) this.stretch.schedule({ active: false, output: this.ctx.currentTime - 0.5 });
    if (this.plain) { try { this.plain.stop(); } catch (e) {} this.plain = null; }
    if (!keep) Awake.off();
  },
  cancelScheduled() { const now = this.ctx.currentTime; for (const n of this.scheduled) { if (n.when > now) { try { n.src.stop(); } catch (e) {} } } this.scheduled = []; this.beatQueue = []; },
  seek(pos) { pos = clamp(pos, 0, Math.max(0, this.duration - 0.05)); if (this.playing) this.restartAt(pos); else this.segSong = pos; App.overDirty = true; },
  setRate(r) { const was = this.playing; const pos = was ? this.songNow(this.ctx.currentTime + 0.15) : this.segSong; this.rate = r; if (was) this.restartAt(pos); },
  setLoop(l) { const was = this.playing; let pos = was ? this.songNow(this.ctx.currentTime + 0.15) : this.segSong; this.loop = l; if (l && (pos < l[0] || pos >= l[1])) pos = l[0]; if (was) this.restartAt(pos); else this.segSong = l ? l[0] : pos; App.overDirty = true; },

  clickAt(when, accent) {
    const c = this.ctx, s = c.createBufferSource(); s.buffer = accent ? this.clickHi : this.clickLo; s.connect(this.clickBus); s.start(Math.max(when, c.currentTime)); this.scheduled.push({ src: s, when });
  },
  voiceAt(name, when) {
    const b = this.cues[String(name).toLowerCase()] || this.cues.part; if (!b) return;
    const c = this.ctx, s = c.createBufferSource(); s.buffer = b; s.connect(this.voiceBus); s.start(Math.max(when, c.currentTime)); this.scheduled.push({ src: s, when });
  },
  tick() {
    if (!this.playing) return;
    const c = this.ctx, horizon = c.currentTime + 0.3, beats = this.grid.beats, bpb = this.grid.beatsPerBar, db = this.grid.downbeat;
    let guard = 0;
    while (guard++ < 64) {
      let i = this.beatIndex(this.schedSong) + 1;
      if (this.schedSong < beats[0]) i = 0;
      const bt = beats[i];
      if (this.loop && (bt == null || bt >= this.loop[1] - 1e-4) && this.schedSong < this.loop[1]) {
        this.schedCtx += (this.loop[1] - this.schedSong) / this.rate; this.schedSong = this.loop[0] - 1e-6;
        continue;
      }
      if (bt == null) { if (!this.loop && this.duration && c.currentTime > this.segCtx + (this.duration - this.segSong) / this.rate + 0.3) this.ended(); return; }
      const when = this.schedCtx + (bt - this.schedSong) / this.rate;
      if (when > horizon) return;
      this.schedSong = bt; this.schedCtx = when;
      const rel = i - db, bar = Math.floor(rel / bpb), inBar = ((rel % bpb) + bpb) % bpb;
      let on;
      if (this.clickMask) on = this.clickMask(bar - this.takeStartBar, inBar);
      else on = this.clickMode === 1 || (this.clickMode === 2 && inBar % 2 === 1);
      if (on && when >= c.currentTime - 0.01) this.clickAt(when, inBar === 0);
      if (this.voiceOn && this.sections && inBar === 0) {
        const sec = this.sections.find((s) => s.bar === bar + 1);
        if (sec && when >= c.currentTime - 0.01) this.voiceAt(sec.label, when + 0.03);
      }
      this.onBeatAt && this.onBeatAt(when, { beat: i, bar, beatInBar: inBar, click: on });
    }
  },
  ended() { this.stop(); this.segSong = this.loop ? this.loop[0] : 0; this.onEnded && this.onEnded(); },
};

// ---------------- microphone: hears real drum hits ----------------
const Mic = {
  stream: null, node: null, src: null, lat: null, clickPeak: 0, onHit: null, level: 0,
  supported() { return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.AudioWorkletNode); },
  async start() {
    if (this.stream) return true;
    if (!this.supported()) { toast('Este navegador no deja usar el micrófono', 4000); return false; }
    await Eng.init();
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 } });
    } catch (e) { console.warn(e); this.stream = null; toast(e && e.name === 'NotAllowedError' ? 'Permite el micrófono en Ajustes para que el coach te oiga' : 'No se pudo abrir el micrófono', 4500); return false; }
    try { if (navigator.audioSession) navigator.audioSession.type = 'play-and-record'; } catch (e) {}
    const c = Eng.ctx;
    if (!this.modP) this.modP = c.audioWorklet.addModule(new URL('mic-worklet.js', location.href).href);
    await this.modP;
    this.src = c.createMediaStreamSource(this.stream);
    this.node = new AudioWorkletNode(c, 'bh-onset', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
    const mute = c.createGain(); mute.gain.value = 0; this.node.connect(mute); mute.connect(c.destination); this.mute = mute;
    this.src.connect(this.node);
    this.node.port.onmessage = (e) => { const d = e.data; if (d.level != null) this.level = d.level; else if (d.hit != null) this.onHit && this.onHit(d.hit, d.peak); };
    return true;
  },
  stop() {
    if (!this.stream) return;
    try { this.stream.getTracks().forEach((tr) => tr.stop()); } catch (e) {}
    try { this.src.disconnect(); this.node.disconnect(); this.mute.disconnect(); } catch (e) {}
    this.stream = null; this.node = null; this.src = null; this.level = 0;
    try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (e) {}
  },
};


// ---------------- engine additions for stems ----------------
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[s.length >> 1] : 0; };
Eng.clickAt = function (when, accent, count) {
  const c = this.ctx, s = c.createBufferSource(); s.buffer = accent ? this.clickHi : this.clickLo;
  // the count-in is always heard, even with the click fader down
  s.connect(count ? this.voiceBus : this.clickBus); s.start(Math.max(when, c.currentTime)); this.scheduled.push({ src: s, when });
  if (!count && Coach.on) Coach.clickLog.push(when);
};
Eng.setStems = async function (bl, br, dl, dr, sr) {
  this.stop(); this.sr = sr; this.duration = bl.length / sr; this.segSong = 0; this.loop = null;
  if (this.stretchOk) {
    await this.stretch.dropBuffers();
    await this.stretch.addBuffers([bl, br, dl, dr], [bl.buffer, br.buffer, dl.buffer, dr.buffer]);
    this.buf = { duration: this.duration, sampleRate: sr }; this.sep = true;
  } else {
    const b = this.ctx.createBuffer(2, bl.length, sr); b.copyToChannel(bl, 0); b.copyToChannel(br, 1); this.buf = b;
  }
};
Eng.meters = function () {
  if (!this.ctx) return null;
  if (!this.an) {
    this.an = {}; this.anBuf = new Float32Array(1024);
    for (const k of ['music', 'drums', 'clickBus']) { const a = this.ctx.createAnalyser(); a.fftSize = 1024; this[k].connect(a); this.an[k] = a; }
  }
  const out = {};
  for (const [k, a] of Object.entries(this.an)) { a.getFloatTimeDomainData(this.anBuf); let m = 0; for (let i = 0; i < 1024; i += 2) { const v = Math.abs(this.anBuf[i]); if (v > m) m = v; } out[k] = m; }
  return out;
};

// ---------------- the jam list and the songs on this phone ----------------
let JAM = [];
const App = { view: 'vLib', song: null, songs: [], over: null, selSec: null, overDirty: true, secTimes: [], hitT: null, hitK: null };
const ART = ['#ff3d5a', '#ff8a3d', '#ffc53d', '#34e1c8', '#62b6ff', '#8b8bff', '#ff7aa0'];

// ID3v2 title and artist, so a file named "track 03.mp3" still finds its place in the jam list
function id3(ab) {
  try {
    const u = new Uint8Array(ab, 0, Math.min(ab.byteLength, 262144));
    if (u[0] !== 0x49 || u[1] !== 0x44 || u[2] !== 0x33) return {};
    const ver = u[3], size = (u[6] << 21) | (u[7] << 14) | (u[8] << 7) | u[9], out = {};
    let p = 10; const end = Math.min(u.length, 10 + size);
    const txt = (a, b) => { const enc = u[a]; const body = u.subarray(a + 1, b); let s; if (enc === 1 || enc === 2) s = new TextDecoder(enc === 2 ? 'utf-16be' : 'utf-16').decode(body); else if (enc === 3) s = new TextDecoder('utf-8').decode(body); else s = new TextDecoder('latin1').decode(body); return s.replace(/\0+$/g, '').replace(/\0/g, ' ').trim(); };
    while (p + 10 < end) {
      const id = String.fromCharCode(u[p], u[p + 1], u[p + 2], u[p + 3]);
      if (!/^[A-Z0-9]{4}$/.test(id)) break;
      const sz = ver === 4 ? (u[p + 4] << 21) | (u[p + 5] << 14) | (u[p + 6] << 7) | u[p + 7] : (u[p + 4] << 24) | (u[p + 5] << 16) | (u[p + 6] << 8) | u[p + 7];
      if (sz <= 0 || p + 10 + sz > end) break;
      if (id === 'TIT2') out.title = txt(p + 10, p + 10 + sz);
      if (id === 'TPE1') out.artist = txt(p + 10, p + 10 + sz);
      p += 10 + sz;
    }
    return out;
  } catch (e) { return {}; }
}
function matchJam(...names) {
  let best = null;
  for (const n of names) { if (!n) continue; const fn = norm(n); for (const j of JAM) { const t = norm(j.title); if (t.length > 3 && fn.includes(t) && (!best || t.length > norm(best.title).length)) best = j; } }
  return best;
}
const jamPrior = (jam) => jam ? { bpm: jam.bpm, beatsPerBar: jam.beatsPerBar, sections: jam.sections } : null;

// ---------------- the pipeline: every song that comes in is processed by itself ----------------
const Pipe = {
  busy: false, cur: null, stage: '', prog: 0, t0: 0, rtf: null,
  async addFiles(files, jamId) {
    const list = [...files]; if (!list.length) return;
    let added = 0, again = 0;
    for (const f of list) {
      try {
        const ab = await f.arrayBuffer();
        const id = await hashBuf(ab), old = await Store.songs.get(id);
        if (old && old.status !== 'error') { again++; continue; }
        const tag = id3(ab);
        const jam = jamId ? JAM.find((j) => j.id === jamId) : matchJam(tag.title, f.name);
        const fname = f.name.replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').trim();
        // a song already processed for the same jam slot is replaced by the new file
        if (jam) for (const s of App.songs) if (s.jam === jam.id && s.id !== id) await removeSong(s.id);
        await Store.blobs.put(id, new Blob([ab], { type: f.type || 'audio/mpeg' }));
        await Store.songs.put(id, { id, title: jam ? jam.title : (tag.title || fname), artist: jam ? jam.artist : (tag.artist || ''), jam: jam ? jam.id : null, file: f.name, added: Date.now() + added, status: 'queued' });
        added++;
      } catch (e) { console.warn(e); toast('No pude leer ' + f.name, 4000); }
    }
    // the practice song steps aside for his songs
    if (added && this.cur && this.cur.demo) { this.preempt = true; Sep.abort(); }
    if (again) toast(again === 1 ? 'Esa canción ya estaba lista' : `${again} ya estaban listas`);
    await renderLib();
    this.kick();
  },
  async next() {
    const all = (await Store.songs.all()).filter((s) => s.status === 'queued');
    // jam songs first, the practice song last
    all.sort((a, b) => (a.demo ? 1 : 0) - (b.demo ? 1 : 0) || (a.jam ? 0 : 1) - (b.jam ? 0 : 1) || a.added - b.added);
    return all[0] || null;
  },
  async kick() {
    if (this.busy) return; this.busy = true; Awake.on();
    try {
      for (let rec; (rec = await this.next());) await this.process(rec);
    } finally {
      this.busy = false; this.cur = null; Sep.release(); if (!Eng.playing) Awake.off(); renderWork(); renderLib();
    }
  },
  set(stage, p) { this.stage = stage; this.prog = p; renderWork(); },
  async process(rec) {
    this.cur = rec; rec.status = 'working'; await Store.songs.put(rec.id, rec); renderLib();
    this.t0 = performance.now();
    try {
      this.set('Leyendo el audio', 0.01);
      const blob = await Store.blobs.get(rec.id);
      const { L, R } = await decode44(await blob.arrayBuffer());
      const dur = L.length / SR;
      this.dur = dur;
      this.set('Sacando la batería', 0.05);
      const ts = performance.now();
      const { dl, dr } = await Sep.separate(L, R, (p) => this.set('Sacando la batería', 0.05 + 0.8 * p));
      this.rtf = (performance.now() - ts) / 1000 / dur;
      await Store.stems.put(rec.id, { dl: toI16(dl), dr: toI16(dr) });
      this.set('Aprendiendo cada golpe del baterista', 0.86);
      const jam = rec.jam ? JAM.find((j) => j.id === rec.jam) : null;
      const prior = jamPrior(jam) || rec.prior || {};
      const r = await Ana.run({ kind: 'analyze', L, R, dl, dr, sr: SR, prior }, [L.buffer, R.buffer, dl.buffer, dr.buffer], (p) => this.set('Aprendiendo cada golpe del baterista', 0.86 + 0.13 * p));
      const h = r.hits;
      rec.map = r.map; rec.peaks = r.peaks; rec.dur = dur; rec.ep = Sep.ep;
      rec.hits = { t: Float64Array.from(h, (x) => x.t), k: Uint8Array.from(h, (x) => x.k), v: Float32Array.from(h, (x) => x.v) };
      rec.ms = Math.round(performance.now() - this.t0);
      rec.status = 'ready'; delete rec.err;
      await Store.songs.put(rec.id, rec);
      this.set('Lista', 1);
    } catch (e) {
      if (this.preempt) { this.preempt = false; rec.status = 'queued'; await Store.songs.put(rec.id, rec); return; }
      console.error(e);
      rec.status = 'error'; rec.err = String(e && e.message || e).slice(0, 140);
      await Store.songs.put(rec.id, rec);
      toast('No pude procesar ' + rec.title, 4500);
    }
    this.preempt = false;
    await renderLib();
  },
  eta() {
    if (!this.cur || this.prog <= 0.06) return '';
    const el = (performance.now() - this.t0) / 1000, left = el / this.prog * (1 - this.prog);
    return left < 50 ? 'menos de 1 min' : `≈ ${Math.round(left / 60)} min`;
  },
};
async function removeSong(id) { await Store.songs.del(id); await Store.blobs.del(id); await Store.stems.del(id); }

// ---------------- library ----------------
function ring(p) { const r = 22, c = 2 * Math.PI * r; return `<svg class="ring" viewBox="0 0 52 52"><circle cx="26" cy="26" r="${r}" fill="none" stroke="rgb(255 255 255/.18)" stroke-width="4"/><circle cx="26" cy="26" r="${r}" fill="none" stroke="#34e1c8" stroke-width="4" stroke-linecap="round" stroke-dasharray="${c}" stroke-dashoffset="${c * (1 - p)}" transform="rotate(-90 26 26)"/></svg>`; }
async function bestOf(id) { const h = await Store.get('hist:' + id, []); return h.length ? Math.max(...h.map((x) => x.score)) : null; }
async function songRow(s, jam, i) {
  const color = ART[i % ART.length];
  const title = esc(jam ? jam.title : s.title), artist = esc(jam ? jam.artist : s.artist || '');
  const letter = esc((jam ? jam.title : s.title || '?').trim()[0] || '?').toUpperCase();
  let sub, btn = '', art = `<span class="art" style="background:linear-gradient(135deg,${color},${color}88)">${letter}</span>`, data = '';
  if (!s) { sub = `${artist} · <span style="color:var(--ink3)">falta el archivo</span>`; btn = `<span class="go pill">Cargar</span>`; data = `data-load="${jam.id}"`; }
  else if (s.status === 'ready') {
    const best = await bestOf(s.id);
    sub = `${artist ? artist + ' · ' : ''}${Math.round(s.map.bpm)} BPM${best != null ? ` · <b>mejor ${best}%</b>` : ''}`;
    btn = `<span class="pill ok">Lista</span>`; data = `data-open="${s.id}"`;
  } else if (s.status === 'working') {
    const p = Pipe.cur && Pipe.cur.id === s.id ? Pipe.prog : 0;
    art = `<span class="art" style="background:var(--s3)">${ring(p)}<span style="position:relative;font-size:13px;font-family:Inter">${Math.round(p * 100)}%</span></span>`;
    sub = esc(Pipe.cur && Pipe.cur.id === s.id ? Pipe.stage : 'Procesando');
  } else if (s.status === 'queued') { sub = `${artist ? artist + ' · ' : ''}en fila, va sola`; btn = `<span class="pill">En fila</span>`; }
  else { sub = `<span style="color:var(--bad)">${esc(s.err && !/^(null|undefined)$/.test(s.err) ? s.err : 'No se pudo procesar')}</span>`; btn = `<span class="go pill">Reintentar</span>`; data = `data-retry="${s.id}"`; }
  return `<button class="song" ${data} ${s ? `data-id="${s.id}"` : ''}>${art}<span><h3>${title}</h3><p>${sub}</p></span>${btn}</button>`;
}
let libGen = 0;
async function renderLib() {
  const gen = ++libGen;
  const songs = (await Store.songs.all()).sort((a, b) => a.added - b.added);
  if (gen !== libGen) return;
  App.songs = songs;
  const rows = []; let have = 0;
  for (let i = 0; i < JAM.length; i++) { const j = JAM[i], s = songs.find((x) => x.jam === j.id); if (s && s.status === 'ready') have++; rows.push(await songRow(s, j, i)); }
  const others = songs.filter((s) => !s.jam);
  const orows = []; for (let i = 0; i < others.length; i++) orows.push(await songRow(others[i], null, i + 3));
  if (gen !== libGen) return;
  $('jamList').innerHTML = rows.join('');
  $('otherList').innerHTML = orows.join('');
  $('otherHead').hidden = !others.length;
  $('jamCount').textContent = `${have} de ${JAM.length} listas`;
  const pending = songs.filter((s) => s.status === 'queued' || s.status === 'working').length;
  $('libSub').textContent = pending ? `Procesando ${pending} ${pending === 1 ? 'canción' : 'canciones'}. Deja Bandhub abierto.` : have === JAM.length ? 'Las 7 del jam, listas para tocar.' : 'Tu banda, sin la batería. Tú la tocas.';
  $('hero').querySelector('h2').textContent = have ? 'Agrega más canciones' : 'Carga tus canciones';
  $('hero').classList.toggle('compact', songs.some((s) => !s.demo));
  renderWork();
}
let workT = 0;
function renderWork() {
  const on = !!Pipe.cur; $('work').hidden = !on; if (!on) return;
  $('wkTitle').textContent = Pipe.cur.title; $('wkPct').textContent = Math.round(Pipe.prog * 100) + '%';
  const queued = App.songs.filter((s) => s.status === 'queued').length;
  $('wkStage').textContent = `${Pipe.stage}${Pipe.eta() ? ' · ' + Pipe.eta() : ''}${queued ? ` · después ${queued} más` : ''}`;
  $('wkBar').style.width = (Pipe.prog * 100).toFixed(1) + '%';
  // the ring on the row moves too, at most a few times a second
  if (performance.now() - workT > 400) { workT = performance.now(); const row = document.querySelector(`.song[data-id="${Pipe.cur.id}"] .art`); if (row) row.innerHTML = `${ring(Pipe.prog)}<span style="position:relative;font-size:13px;font-family:Inter">${Math.round(Pipe.prog * 100)}%</span>`; const p = document.querySelector(`.song[data-id="${Pipe.cur.id}"] p`); if (p) p.textContent = Pipe.stage; }
}
let loadSlot = null;
$('btnAdd').addEventListener('click', () => { loadSlot = null; $('file').value = ''; $('file').click(); });
$('file').addEventListener('change', (e) => { const fs = e.target.files; if (fs && fs.length) Pipe.addFiles(fs, loadSlot); loadSlot = null; });
$('vLib').addEventListener('click', async (e) => {
  const b = e.target.closest('.song'); if (!b) return;
  if (b.dataset.load) { loadSlot = b.dataset.load; $('file').value = ''; $('file').removeAttribute('multiple'); $('file').click(); setTimeout(() => $('file').setAttribute('multiple', ''), 500); return; }
  if (b.dataset.retry) { const s = await Store.songs.get(b.dataset.retry); s.status = 'queued'; await Store.songs.put(s.id, s); await renderLib(); Pipe.kick(); return; }
  if (b.dataset.open) openSong(b.dataset.open);
  else if (b.dataset.id) toast(Pipe.cur && Pipe.cur.id === b.dataset.id ? 'Se está procesando. Ya casi.' : 'En fila: se procesa sola cuando termine la anterior');
});

// ---------------- player ----------------
function show(v) { App.view = v; for (const el of document.querySelectorAll('.view')) el.classList.toggle('on', el.id === v); if (v === 'vLib') renderLib(); }
const gridFromMap = (m) => ({ beats: m.beats, beatsPerBar: m.beatsPerBar, downbeat: m.downbeat });
async function resampleTo(x, from, to) {
  const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const n = Math.ceil(x[0].length * to / from), c = new OAC(2, n, to), b = c.createBuffer(2, x[0].length, from);
  b.copyToChannel(x[0], 0); b.copyToChannel(x[1], 1);
  const s = c.createBufferSource(); s.buffer = b; s.connect(c.destination); s.start();
  const r = await (c.startRendering.length ? new Promise((res) => { c.oncomplete = (e) => res(e.renderedBuffer); c.startRendering(); }) : c.startRendering());
  return [r.getChannelData(0).slice(), r.getChannelData(1).slice()];
}
let openGen = 0;
async function openSong(id) {
  const gen = ++openGen;
  const rec = await Store.songs.get(id); if (!rec || rec.status !== 'ready') return;
  await Eng.init(); Eng.unlock(); Coach.stopTake(true);
  App.song = rec; App.selSec = null; App.ready = false;
  $('pTitle').textContent = rec.title; $('pSub').textContent = 'Abriendo…';
  $('secName').textContent = 'Abriendo'; $('barBeat').textContent = ''; $('nextLine').textContent = '';
  show('vPlay'); setPlayEnabled(false);
  try {
    const blob = await Store.blobs.get(id), st = await Store.stems.get(id);
    const { L, R } = await decode44(await blob.arrayBuffer());
    const n = Math.min(L.length, st.dl.length);
    let dl = toF32(st.dl.subarray(0, n)), dr = toF32(st.dr.subarray(0, n));
    let bl = new Float32Array(n), br = new Float32Array(n);
    for (let i = 0; i < n; i++) { bl[i] = L[i] - dl[i]; br[i] = R[i] - dr[i]; }
    let sr = SR;
    const csr = Eng.ctx.sampleRate;
    if (csr !== SR) { [bl, br] = await resampleTo([bl, br], SR, csr); [dl, dr] = await resampleTo([dl, dr], SR, csr); sr = csr; }
    if (gen !== openGen) return;
    await Eng.setStems(bl, br, dl, dr, sr);
    const m = rec.map;
    Eng.grid = gridFromMap(m); Eng.sections = m.sections;
    App.secTimes = m.sections.map((s) => m.beats[m.downbeat + s.bar * m.beatsPerBar] ?? 0);
    App.secTimes[0] = Math.min(App.secTimes[0], 0);
    App.hitT = rec.hits.t; App.hitK = rec.hits.k;
    Eng.setLoop(null); $('btnLoop').setAttribute('aria-pressed', 'false');
    $('pSub').textContent = `${rec.artist ? rec.artist + ' · ' : ''}${Math.round(m.bpm)} BPM · ${rec.hits.t.length} golpes`;
    App.ready = true; App.overDirty = true; App.lastPos = 0;
    Coach.prepare(rec);
    renderChips(); updateTempoLabel(); setPlayEnabled(true);
    await Store.set('last', id);
  } catch (e) { console.error(e); toast('No pude abrir la canción', 4000); show('vLib'); }
}
function setPlayEnabled(on) { for (const id of ['btnPlay', 'btnBack', 'btnLoop', 'btnCoach']) $(id).disabled = !on; }
function setPlayIcon() {
  const p = Eng.playing;
  $('icPlay').innerHTML = p ? '<rect x="6" y="5" width="4.5" height="14" rx="1.2"/><rect x="13.5" y="5" width="4.5" height="14" rx="1.2"/>' : '<path d="M7 4.5v15l13-7.5z"/>';
  $('txtPlay').textContent = p ? 'Parar' : 'Tocar';
}
const posNow = () => Eng.playing ? Eng.songNow(Eng.ctx.currentTime - Eng.outLat()) : Eng.segSong;
function secAt(t) { const st = App.secTimes; let k = 0; for (let i = 0; i < st.length; i++) if (st[i] <= t + 1e-3) k = i; return k; }
function secEnd(k) { return k + 1 < App.secTimes.length ? App.secTimes[k + 1] : Eng.duration; }
function renderChips() {
  const m = App.song.map, sc = Coach.lastSecs || [];
  $('chips').innerHTML = m.sections.map((s, i) => `<button class="chip${App.selSec === i ? ' sel' : ''}" data-i="${i}"><span class="sw" style="background:${secColor(s.label)}"></span>${esc(secName(s.label))}${sc[i] != null ? ` <span class="sc">${sc[i]}%</span>` : ''}</button>`).join('');
}
$('chips').addEventListener('click', (e) => {
  const b = e.target.closest('.chip'); if (!b) return;
  const i = +b.dataset.i;
  App.selSec = App.selSec === i && !Eng.loop ? null : i;
  if (Eng.loop) Eng.setLoop(App.selSec != null ? [App.secTimes[App.selSec], secEnd(App.selSec)] : null);
  if (App.selSec != null) Eng.seek(Math.max(0, App.secTimes[i]));
  if (!Eng.loop && App.selSec == null) $('btnLoop').setAttribute('aria-pressed', 'false');
  renderChips();
});
async function togglePlay() {
  if (!App.ready) return;
  await Eng.init(); Eng.unlock();
  if (Eng.playing) { Eng.stop(); Coach.endTake(); }
  else { Coach.startRun(); Eng.play(); }
  setPlayIcon();
}
$('btnPlay').addEventListener('click', togglePlay);
$('btnBack').addEventListener('click', () => {
  const p = posNow(), k = secAt(p), st = App.secTimes[k];
  // tapping near the start of a part goes to the previous part
  const to = p - st < 1.5 && k > 0 ? App.secTimes[k - 1] : st;
  Eng.seek(Math.max(0, to)); Coach.jumped();
});
$('btnLoop').addEventListener('click', () => {
  if (Eng.loop) { Eng.setLoop(null); $('btnLoop').setAttribute('aria-pressed', 'false'); toast('Sin repetir'); return; }
  const k = App.selSec != null ? App.selSec : secAt(posNow()); App.selSec = k;
  Eng.setLoop([Math.max(0, App.secTimes[k]), secEnd(k)]); $('btnLoop').setAttribute('aria-pressed', 'true');
  renderChips(); toast(`Repitiendo ${secName(App.song.map.sections[k].label)}`);
});
$('btnBackLib').addEventListener('click', () => { if (Eng.playing) { Eng.stop(); Coach.endTake(); setPlayIcon(); } show('vLib'); });
Eng.onEnded = () => { Coach.endTake(); setPlayIcon(); };
Eng.onBeatAt = null;

// ---------------- mixer ----------------
const Mix = { band: 1, drums: 0, click: 0 };
function applyGains() {
  if (!Eng.ctx) return; const t = Eng.ctx.currentTime;
  const g = (v) => v * v;
  Eng.music.gain.setTargetAtTime(g(Mix.band), t, 0.02); Eng.drums.gain.setTargetAtTime(g(Mix.drums), t, 0.02); Eng.clickBus.gain.setTargetAtTime(g(Mix.click) * 0.9, t, 0.02);
}
function drawFaders() {
  for (const f of document.querySelectorAll('.fader')) { const v = Mix[f.dataset.f]; f.querySelector('.lvl').style.height = (v * 100).toFixed(1) + '%'; f.querySelector('small').textContent = Math.round(v * 100) + '%'; f.classList.toggle('muted', v < 0.01); }
  $('mixNote').textContent = Mix.drums < 0.05 ? 'Batería original apagada: la tocas tú' : 'Arrastra arriba o abajo';
}
for (const f of document.querySelectorAll('.fader')) {
  let y0 = 0, v0 = 0, moved = false, id = null;
  f.addEventListener('pointerdown', (e) => { id = e.pointerId; f.setPointerCapture(id); y0 = e.clientY; v0 = Mix[f.dataset.f]; moved = false; });
  f.addEventListener('pointermove', (e) => { if (e.pointerId !== id) return; const dy = y0 - e.clientY; if (Math.abs(dy) > 3) moved = true; if (!moved) return; Mix[f.dataset.f] = clamp(v0 + dy / 120, 0, 1); applyGains(); drawFaders(); });
  const up = (e) => { if (e.pointerId !== id) return; id = null; if (!moved) { const k = f.dataset.f; Mix[k] = Mix[k] > 0.05 ? 0 : (k === 'band' ? 1 : 0.8); applyGains(); drawFaders(); } Store.set('mix', { ...Mix }); };
  f.addEventListener('pointerup', up); f.addEventListener('pointercancel', up);
}

// ---------------- tempo, count-in, voice ----------------
function fillRange(r) { r.style.setProperty('--p', ((r.value - r.min) / (r.max - r.min) * 100) + '%'); }
function updateTempoLabel() { const v = +$('rTempo').value; const bpm = App.song && App.song.map ? Math.round(App.song.map.bpm * v / 100) : null; $('vTempo').textContent = `${v}%${bpm ? ' · ' + bpm + ' BPM' : ''}`; fillRange($('rTempo')); }
function setTempo(v) { v = clamp(Math.round(v), 50, 120); $('rTempo').value = v; Eng.setRate(v / 100); updateTempoLabel(); Store.set('rate', v); }
$('rTempo').addEventListener('input', (e) => setTempo(+e.target.value));
$('tMinus').addEventListener('click', () => setTempo(+$('rTempo').value - 5));
$('tPlus').addEventListener('click', () => setTempo(+$('rTempo').value + 5));
function segSet(id, v) { for (const b of $(id).querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.v === String(v))); }
$('segCount').addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; Eng.countIn = +b.dataset.v; segSet('segCount', Eng.countIn); Store.set('count', Eng.countIn); });
$('segVoice').addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; Coach.voice = +b.dataset.v; Eng.voiceOn = Coach.voice === 2; segSet('segVoice', Coach.voice); Store.set('voiceLvl', Coach.voice); });

// ---------------- coach: hears every hit and compares it with the original drummer ----------------
const NAIL = 0.030;           // within 30 ms counts as nailed
const LAG = 0.16;             // a hit is judged this long after it passes, so late hits still arrive
Mic.inLat = null;
const micLat = () => (Mic.inLat != null ? Mic.inLat : 0.012) + Eng.outLat();
const Coach = {
  on: false, voice: 2, rec: null, take: null, ptr: 0, matched: new Map(), res: null, mine: [], recent: [], streak: 0, bestStreak: 0,
  lastSecs: [], clickLog: [], lastPos: 0, lastSec: -1, pass: null, flash: null, heardAny: 0,
  prepare(rec) {
    this.rec = rec; const t = rec.hits.t, st = App.secTimes;
    this.hitSec = new Uint8Array(t.length); let k = 0; for (let i = 0; i < t.length; i++) { while (k + 1 < st.length && t[i] >= st[k + 1]) k++; this.hitSec[i] = k; }
    this.res = new Float32Array(t.length).fill(NaN);
    this.lastSecs = []; this.take = null; this.reset();
    Store.get('hist:' + rec.id, []).then((h) => { const last = h[h.length - 1]; if (last && App.song === rec) { this.lastSecs = []; for (const s of last.secs) if (s.i != null) this.lastSecs[s.i] = s.pct; renderChips(); } });
    this.show();
  },
  reset() { this.matched.clear(); this.mine = []; this.recent = []; this.streak = 0; this.flash = null; this.res && this.res.fill(NaN); },
  newTake() {
    const n = App.song.map.sections.length;
    this.take = { t0: Date.now(), rate: Eng.rate, secs: Array.from({ length: n }, () => ({ due: 0, hit: 0, nail: 0, errs: [] })), played: 0 };
    this.bestStreak = 0;
  },
  lb(x) { const t = App.hitT; let lo = 0, hi = t.length; while (lo < hi) { const m = (lo + hi) >> 1; if (t[m] < x) lo = m + 1; else hi = m; } return lo; },
  startRun() { if (!App.song) return; if (!this.take) this.newTake(); this.ptr = this.lb(Eng.segSong); this.lastPos = Eng.segSong; this.lastSec = secAt(Eng.segSong); this.pass = this.newPass(); this.clickLog = []; this.runStart = Date.now(); },
  newPass() { return { due: 0, hit: 0, nail: 0, errs: [] }; },
  jumped() { const p = posNow(); this.ptr = this.lb(p); this.matched.clear(); this.lastPos = p; this.lastSec = secAt(p); this.pass = this.newPass(); this.res && this.res.fill(NaN); this.mine = []; },
  listening() { return this.on && Eng.playing && Eng.ctx.currentTime > (Eng.countEnd || 0); },
  // a hit the microphone heard at audio-clock time tDet
  hit(tDet, peak) {
    if (!this.listening() || !App.hitT) return;
    const tc = tDet - micLat();
    if (tc < Eng.countEnd - 0.02) return;
    // the phone also hears its own click: a quiet onset right on a click is the click
    if (Mix.click > 0.05 && Mic.clickPeak && peak < Mic.clickPeak * 3) { for (const c of this.clickLog) if (Math.abs(tc - c) < 0.025) return; }
    const s = Eng.songNow(tc), t = App.hitT;
    this.heardAny++;
    let j = this.lb(s); if (j >= t.length || (j > 0 && s - t[j - 1] < t[j] - s)) j--;
    if (j < 0) return;
    const prev = j > 0 ? t[j] - t[j - 1] : 1, nxt = j + 1 < t.length ? t[j + 1] - t[j] : 1;
    const w = Math.min(0.06, 0.45 * Math.min(prev, nxt)), d = s - t[j];
    const me = { s, err: Math.abs(d) <= w ? d : null, j, at: performance.now() };
    if (me.err != null) {
      const old = this.matched.get(j);
      if (old == null || Math.abs(d) < Math.abs(old)) this.matched.set(j, d); else me.err = null;
    }
    this.mine.push(me); if (this.mine.length > 200) this.mine.splice(0, 60);
    if (me.err != null) this.flash = me;
  },
  // runs every frame: judges the original hits that just passed
  frame(pos) {
    if (!App.song || !App.hitT) return;
    const t = App.hitT, playing = Eng.playing;
    // a jump (seek, loop wrap) restarts the judging at the new place
    if (playing && (pos < this.lastPos - 0.3 || pos > this.lastPos + 1.0)) {
      const wrapped = Eng.loop && this.lastPos > Eng.loop[1] - 0.6 && pos < Eng.loop[0] + 0.6;
      if (wrapped) { this.flush(Eng.loop[1] + 1); this.sectionDone(this.lastSec); }
      this.ptr = this.lb(pos); this.matched.clear(); this.res.fill(NaN); this.mine = []; this.pass = this.newPass(); this.lastSec = secAt(pos);
    }
    if (playing) {
      this.flush(pos - LAG);
      const k = secAt(pos - LAG);
      if (k !== this.lastSec) { if (this.lastSec >= 0 && k === this.lastSec + 1) this.sectionDone(this.lastSec); this.lastSec = k; this.pass = this.newPass(); }
    }
    this.lastPos = pos;
  },
  flush(until) {
    const t = App.hitT, on = this.listening();
    while (this.ptr < t.length && t[this.ptr] < until) {
      const j = this.ptr++;
      if (!on) continue;
      const k = this.hitSec[j], S = this.take && this.take.secs[k], err = this.matched.get(j);
      this.matched.delete(j);
      const P = this.pass;
      if (S) S.due++; P.due++;
      if (err != null) {
        const nail = Math.abs(err) <= NAIL;
        if (S) { S.hit++; S.errs.push(err); if (nail) S.nail++; } P.hit++; P.errs.push(err); if (nail) P.nail++;
        this.res[j] = err; this.recent.push(err);
        if (nail) { this.streak++; this.bestStreak = Math.max(this.bestStreak, this.streak); } else this.streak = 0;
      } else { this.res[j] = Infinity; this.recent.push(null); this.streak = 0; }
      if (this.recent.length > 48) this.recent.shift();
    }
  },
  sectionDone(k) {
    const P = this.pass; if (!P || P.due < 4 || P.hit < 3 || !this.on) return;
    const pct = Math.round(100 * P.nail / P.due), mean = P.errs.reduce((a, b) => a + b, 0) / P.errs.length * 1000;
    this.lastSecs[k] = pct; renderChips();
    if (this.voice >= 1) {
      const name = secName(App.song.map.sections[k].label);
      const dir = Math.abs(mean) < 8 ? 'Pulso clavado.' : `Vas ${Math.round(Math.abs(mean))} milisegundos ${mean < 0 ? 'adelantado' : 'atrasado'}.`;
      Voice.say(`${name}: ${pct} por ciento. ${dir}`, 650);
    }
  },
  live() {
    const r = this.recent, n = r.length; if (n < 4) return null;
    let nail = 0, s = 0, m = 0; for (const e of r) if (e != null) { m++; s += e; if (Math.abs(e) <= NAIL) nail++; }
    return { pct: Math.round(100 * nail / n), mean: m ? s / m * 1000 : 0 };
  },
  show() {
    const L = this.live();
    $('vAcc').textContent = L ? L.pct + '%' : '–';
    $('vPush').textContent = L ? (Math.abs(L.mean) < 1 ? '0' : (L.mean > 0 ? '+' : '−') + Math.round(Math.abs(L.mean))) : '–';
    $('lPush').textContent = !L ? 'Pulso, ms' : Math.abs(L.mean) < 8 ? 'En el pulso' : L.mean < 0 ? 'Adelantado' : 'Atrasado';
    $('vStreak').textContent = this.streak;
    for (const id of ['stAcc', 'stPush', 'stStreak']) $(id).classList.toggle('live', this.listening());
  },
  async toggle() {
    if (this.on) { this.on = false; Mic.stop(); this.updateBtn(); return; }
    await Eng.init(); Eng.unlock(); Voice.prime();
    const ok = await Mic.start(); if (!ok) return;
    Mic.onHit = (t, p) => this.hit(t, p);
    this.on = true; this.updateBtn();
    if (Mic.inLat == null) toast('Tip: calibra el micrófono en Ajustes para medir al milisegundo', 4000);
    if (Eng.playing) { this.newTake(); this.jumped(); }
  },
  updateBtn() {
    $('btnCoach').setAttribute('aria-pressed', String(this.on)); $('meter').hidden = !this.on;
    $('coachTx').textContent = this.on ? 'Te estoy oyendo. Toca con la canción y te digo cómo vas en cada parte.' : 'Te escucha tocar y te dice si vas adelantado, atrasado o clavado';
  },
  stopTake() { this.take = null; this.reset(); },
  async endTake() {
    const T = this.take; this.take = null;
    if (!T || !App.song) { this.reset(); return; }
    const secs = T.secs.map((s, i) => ({ ...s, i })).filter((s) => s.due >= 4);
    const due = secs.reduce((a, s) => a + s.due, 0), hit = secs.reduce((a, s) => a + s.hit, 0), nail = secs.reduce((a, s) => a + s.nail, 0);
    if (hit < 8) { if (this.on && Date.now() - (this.runStart || 0) > 8000) toast(this.heardAny ? 'Muy pocos golpes junto al original para darte nota' : 'No oí la batería. Acerca el teléfono al kit.', 4000); this.reset(); return; }
    const score = Math.round(100 * nail / due);
    const errsAll = secs.flatMap((s) => s.errs), mean = errsAll.reduce((a, b) => a + b, 0) / errsAll.length * 1000;
    const rows = secs.map((s) => ({ i: s.i, label: App.song.map.sections[s.i].label, pct: Math.round(100 * s.nail / s.due), mean: s.errs.length ? Math.round(s.errs.reduce((a, b) => a + b, 0) / s.errs.length * 1000) : 0, due: s.due }));
    const key = 'hist:' + App.song.id, hist = await Store.get(key, []);
    const today = todayKey(), before = hist.filter((h) => h.day !== today);
    const prevBest = before.length ? Math.max(...before.map((h) => h.score)) : null;
    const entry = { ts: Date.now(), day: today, score, mean: Math.round(mean), rate: T.rate, streak: this.bestStreak, secs: rows };
    hist.push(entry); if (hist.length > 300) hist.splice(0, hist.length - 300);
    await Store.set(key, hist);
    for (const r of rows) this.lastSecs[r.i] = r.pct; renderChips();
    Results.open(entry, prevBest);
    this.reset();
  },
  onInterrupt() { this.endTake(); },
};

// ---------------- the voice ----------------
const Voice = {
  v: null,
  pick() { try { const vs = speechSynthesis.getVoices(); this.v = vs.find((x) => /es[-_](MX|US|419)/i.test(x.lang)) || vs.find((x) => /^es/i.test(x.lang)) || null; } catch (e) {} },
  prime() { try { if (!window.speechSynthesis) return; this.pick(); const u = new SpeechSynthesisUtterance(' '); u.volume = 0; speechSynthesis.speak(u); } catch (e) {} },
  say(text, delay = 0) {
    if (!window.speechSynthesis) return;
    setTimeout(() => { try { if (!this.v) this.pick(); const u = new SpeechSynthesisUtterance(text); u.lang = this.v ? this.v.lang : 'es-MX'; if (this.v) u.voice = this.v; u.rate = 1.06; speechSynthesis.cancel(); speechSynthesis.speak(u); } catch (e) {} }, delay);
  },
};
try { speechSynthesis.onvoiceschanged = () => Voice.pick(); } catch (e) {}

// ---------------- results and progress ----------------
const fmtMs = (m) => Math.abs(m) < 1 ? '0 ms' : `${m > 0 ? '+' : '−'}${Math.abs(m)} ms`;
function openSheet(id) { $(id).classList.add('on'); }
function closeSheet(id) { $(id).classList.remove('on'); }
for (const id of ['shRes', 'shHist', 'shSet']) $(id).addEventListener('click', (e) => { if (e.target.id === id) closeSheet(id); });
const Results = {
  open(e, prevBest) {
    const s = App.song;
    $('resTitle').textContent = 'Tu toma';
    $('resSub').textContent = `${s.title} · tempo ${Math.round(e.rate * 100)}% · mejor racha ${e.streak}`;
    $('resScore').textContent = e.score + '%';
    const d = prevBest == null ? null : e.score - prevBest;
    $('resDelta').innerHTML = d == null ? 'Primera toma de esta canción.<br>Mañana, 1% mejor.' : d > 0 ? `<b>+${d}%</b> sobre tu mejor día.<br>Así se sube.` : d === 0 ? 'Igual que tu mejor día.<br>Uno más y lo pasas.' : `${d}% bajo tu mejor día (${prevBest}%).<br>Repite la parte más floja.`;
    $('resDelta').insertAdjacentHTML('beforeend', `<br>Pulso: ${Math.abs(e.mean) < 8 ? 'clavado' : fmtMs(e.mean) + (e.mean < 0 ? ', adelantado' : ', atrasado')}`);
    $('resSecs').innerHTML = e.secs.map((r) => `<div class="srow"><span>${esc(secName(r.label))}</span><span class="b"><i style="width:${r.pct}%;background:${r.pct >= 85 ? 'var(--ok)' : r.pct >= 65 ? 'var(--warn)' : 'var(--bad)'}"></i></span><span class="n">${r.pct}%</span><span class="m">${fmtMs(r.mean)}</span></div>`).join('');
    const weak = [...e.secs].sort((a, b) => a.pct - b.pct)[0];
    this.weak = weak && weak.pct < 90 ? weak : null;
    $('resTip').textContent = this.weak ? `Lo que más suma: repetir ${secName(this.weak.label)} a 85% hasta pasar de 90.` : 'Todas las partes sobre 90%. Sube el tempo.';
    $('resOk').textContent = this.weak ? `Practicar ${secName(this.weak.label)}` : 'Otra vez';
    openSheet('shRes');
    const say = `${e.score} por ciento.` + (this.weak ? ` Lo más flojo: ${secName(this.weak.label)}.` : ' Todo arriba de noventa.');
    if (Coach.voice >= 1) Voice.say(say, 300);
    Gemini.coach(e).then((txt) => { if (txt && $('shRes').classList.contains('on')) { $('resTip').textContent = txt; if (Coach.voice >= 1) Voice.say(txt, 200); } });
  },
};
$('resOk').addEventListener('click', () => {
  closeSheet('shRes');
  const w = Results.weak;
  if (w) { App.selSec = w.i; Eng.setLoop([Math.max(0, App.secTimes[w.i]), secEnd(w.i)]); $('btnLoop').setAttribute('aria-pressed', 'true'); setTempo(85); renderChips(); }
  else { Eng.seek(0); }
});
$('btnHist').addEventListener('click', async () => {
  if (!App.song) return;
  const h = await Store.get('hist:' + App.song.id, []);
  const days = new Map(); for (const e of h) days.set(e.day, Math.max(days.get(e.day) ?? 0, e.score));
  const pts = [...days.entries()].slice(-30);
  $('histSub').textContent = h.length ? `${App.song.title} · ${h.length} ${h.length === 1 ? 'toma' : 'tomas'} · ${days.size} ${days.size === 1 ? 'día' : 'días'}` : `${App.song.title}: aún no hay tomas. Prende el coach y toca.`;
  openSheet('shHist');
  requestAnimationFrame(() => drawHist(pts));
  const last = h[h.length - 1];
  $('histSecs').innerHTML = last ? last.secs.map((r) => `<div class="srow"><span>${esc(secName(r.label))}</span><span class="b"><i style="width:${r.pct}%;background:${r.pct >= 85 ? 'var(--ok)' : r.pct >= 65 ? 'var(--warn)' : 'var(--bad)'}"></i></span><span class="n">${r.pct}%</span><span class="m">${fmtMs(r.mean)}</span></div>`).join('') : '';
});
$('histOk').addEventListener('click', () => closeSheet('shHist'));
function drawHist(pts) {
  const cv = $('histCv'), d = devicePixelRatio || 1, w = cv.clientWidth * d, h = cv.clientHeight * d; cv.width = w; cv.height = h;
  const g = cv.getContext('2d'); g.clearRect(0, 0, w, h);
  g.strokeStyle = 'rgb(255 255 255/.08)'; g.lineWidth = d; g.fillStyle = '#6c6c7c'; g.font = `${11 * d}px Inter`;
  for (const v of [50, 75, 100]) { const y = h - 16 * d - (v / 100) * (h - 30 * d); g.beginPath(); g.moveTo(28 * d, y); g.lineTo(w, y); g.stroke(); g.fillText(v + '%', 0, y + 4 * d); }
  if (!pts.length) return;
  const x = (i) => 34 * d + (pts.length === 1 ? (w - 40 * d) / 2 : i * (w - 44 * d) / (pts.length - 1)), y = (v) => h - 16 * d - (v / 100) * (h - 30 * d);
  const gr = g.createLinearGradient(0, 0, w, 0); gr.addColorStop(0, '#ff3d5a'); gr.addColorStop(1, '#ff8a3d');
  g.strokeStyle = gr; g.lineWidth = 3 * d; g.lineJoin = 'round'; g.beginPath(); pts.forEach(([, v], i) => (i ? g.lineTo(x(i), y(v)) : g.moveTo(x(i), y(v)))); g.stroke();
  g.fillStyle = '#fff'; pts.forEach(([, v], i) => { g.beginPath(); g.arc(x(i), y(v), 4 * d, 0, 7); g.fill(); });
  const [lastDay, lastV] = pts[pts.length - 1]; g.fillStyle = '#f4f4f7'; g.font = `700 ${13 * d}px Inter`; g.textAlign = 'right'; g.fillText(`${lastV}% · ${lastDay.slice(5).replace('-', '/')}`, w - 2 * d, y(lastV) - 10 * d);
}

// ---------------- optional: Gemini writes the coaching line ----------------
const Gemini = {
  key: '', model: '',
  async models(key) {
    const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200&key=' + encodeURIComponent(key));
    if (!r.ok) throw new Error(r.status === 400 || r.status === 403 ? 'La clave no sirve' : 'Google respondió ' + r.status);
    const j = await r.json(), names = (j.models || []).filter((m) => (m.supportedGenerationMethods || []).includes('generateContent')).map((m) => m.name.replace('models/', ''));
    const score = (n) => { const v = parseFloat((n.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || 0); return v * 10 + (/flash/.test(n) ? 3 : 0) - (/lite|image|tts|live|audio|exp|preview|thinking/.test(n) ? 5 : 0); };
    names.sort((a, b) => score(b) - score(a));
    return names[0];
  },
  async ask(prompt, ms = 9000) {
    if (!this.key || !this.model) return null;
    const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), ms);
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${this.model}:generateContent?key=${encodeURIComponent(this.key)}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { temperature: 0.6, maxOutputTokens: 120 } }), signal: ctl.signal });
      if (!r.ok) return null;
      const j = await r.json(); return ((j.candidates || [])[0]?.content?.parts || []).map((p) => p.text || '').join('').trim() || null;
    } catch (e) { return null; } finally { clearTimeout(to); }
  },
  coach(e) {
    if (!this.key) return Promise.resolve(null);
    const s = App.song;
    const data = { cancion: s.title, artista: s.artist, bpm: Math.round(s.map.bpm), tempoPracticado: Math.round(e.rate * 100) + '%', nota: e.score, pulsoMedioMs: e.mean, mejorRacha: e.streak, partes: e.secs.map((r) => ({ parte: secName(r.label), clavados: r.pct + '%', pulsoMs: r.mean })) };
    return this.ask(`Eres el coach de batería de un baterista que practica tocando sobre la canción sin la batería original. "clavados" es el porcentaje de golpes del baterista original que tocó a menos de 30 ms; pulsoMs negativo es adelantado, positivo atrasado. Con estos datos, dile en español, en máximo dos frases cortas y directas, qué practicar ahora y cómo. Sin saludos ni elogios vacíos.\n${JSON.stringify(data)}`);
  },
};
$('btnGem').addEventListener('click', async () => {
  const key = $('gemKey').value.trim();
  if (!key) { Gemini.key = ''; Gemini.model = ''; await Store.set('gemKey', ''); $('gemInfo').textContent = 'Apagado'; toast('Gemini apagado'); return; }
  $('gemInfo').textContent = 'Probando…';
  try {
    const m = await Gemini.models(key); if (!m) throw new Error('Sin modelos disponibles');
    Gemini.key = key; Gemini.model = m;
    const r = await Gemini.ask('Responde solo con la palabra: listo');
    if (!r) throw new Error('Gemini no respondió');
    await Store.set('gemKey', key); await Store.set('gemModel', m);
    $('gemInfo').textContent = m; toast('Gemini conectado');
  } catch (e) { Gemini.key = ''; $('gemInfo').textContent = 'No funcionó'; toast(e.message || 'No funcionó', 4000); }
});

// ---------------- settings: microphone calibration, AI engine ----------------
$('btnSet').addEventListener('click', () => { renderSettings(); openSheet('shSet'); });
$('setOk').addEventListener('click', () => closeSheet('shSet'));
function renderSettings() {
  $('calInfo').textContent = Mic.inLat == null ? 'Sin calibrar' : `${Math.round(micLat() * 1000)} ms medidos`;
  $('epInfo').textContent = Sep.ep ? (Sep.ep === 'webgpu' ? 'GPU' : 'CPU' + (Sep.pool.length ? ` × ${Sep.pool.length}` : '')) : 'Se elige solo';
  Store.get('sepWant', 'auto').then((v) => segSet('segEp', v));
  $('gemInfo').textContent = Gemini.key ? Gemini.model : 'Apagado';
}
$('segEp').addEventListener('click', async (e) => {
  const b = e.target.closest('button'); if (!b) return;
  await Store.set('sepWant', b.dataset.v); segSet('segEp', b.dataset.v);
  if (!Pipe.busy) { for (const w of Sep.pool) w.kill(); Sep.pool = []; Sep.initP = null; Sep.ep = null; }
  toast(b.dataset.v === 'auto' ? 'Usa la GPU si pasa la prueba' : 'Solo CPU');
});
$('btnCal').addEventListener('click', async () => {
  const btn = $('btnCal'); btn.disabled = true; btn.textContent = 'Escuchando…';
  try {
    await Eng.init(); Eng.unlock();
    const had = !!Mic.stream; if (!(await Mic.start())) return;
    const c = Eng.ctx, det = [], prev = Mic.onHit; Mic.onHit = (t, p) => det.push({ t, p });
    const t0 = c.currentTime + 0.6, clicks = [], g = c.createGain(); g.gain.value = 1; g.connect(c.destination);
    for (let i = 0; i < 8; i++) { const s = c.createBufferSource(); s.buffer = Eng.clickHi; s.connect(g); s.start(t0 + i * 0.5); clicks.push(t0 + i * 0.5); }
    await new Promise((r) => setTimeout(r, 5200));
    Mic.onHit = prev; if (!had && !Coach.on) Mic.stop();
    const ds = [], ps = [];
    for (const k of clicks) { const m = det.find((x) => x.t - k > -0.005 && x.t - k < 0.35); if (m) { ds.push(m.t - k); ps.push(m.p); } }
    if (ds.length < 5) { toast('No oí los clics. Sube el volumen, sin audífonos, y prueba otra vez.', 5000); return; }
    Mic.inLat = Math.max(0, median(ds) - Eng.outLat()); Mic.clickPeak = median(ps);
    await Store.set('micIn', Mic.inLat); await Store.set('micClick', Mic.clickPeak);
    toast(`Listo: ${Math.round(median(ds) * 1000)} ms de ida y vuelta`, 3500);
  } finally { btn.disabled = false; btn.textContent = 'Calibrar (5 s)'; renderSettings(); }
});
$('btnCoach').addEventListener('click', () => Coach.toggle());

// ---------------- drawing ----------------
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const LANE = [{ n: 'BOMBO', c: '#ff8a3d' }, { n: 'CAJA', c: '#ff3d5a' }, { n: 'PLATOS', c: '#ffc53d' }];
function fitCanvas(cv) { const d = devicePixelRatio || 1, w = Math.round(cv.clientWidth * d), h = Math.round(cv.clientHeight * d); if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; return true; } return false; }
function errColor(e) { const a = Math.abs(e); return a <= NAIL ? '#5ef08a' : a <= 0.05 ? '#ffc53d' : '#ff5a5a'; }
function drawHighway(pos) {
  const cv = $('hw'); fitCanvas(cv); const g = cv.getContext('2d'), d = devicePixelRatio || 1, w = cv.width, h = cv.height;
  g.clearRect(0, 0, w, h);
  if (!App.song) return;
  const ahead = 2.6 * Math.max(0.6, Eng.rate), behind = 0.7 * Math.max(0.6, Eng.rate), nowX = w * 0.2, px = (w - nowX) / ahead;
  const X = (t) => nowX + (t - pos) * px, top = 10 * d, laneH = (h - top - 8 * d) / 3, laneY = (k) => top + (2 - k) * laneH + laneH / 2;
  // lanes
  for (let k = 0; k < 3; k++) { g.fillStyle = k % 2 ? 'rgb(255 255 255/.025)' : 'rgb(255 255 255/.045)'; g.fillRect(0, top + (2 - k) * laneH, w, laneH); }
  // beats and bars
  const m = App.song.map, b = m.beats, bpb = m.beatsPerBar;
  let i0 = Math.max(0, Eng.beatIndex(pos - behind)); for (let i = i0; i < b.length && b[i] < pos + ahead; i++) {
    const x = X(b[i]), bar = ((i - m.downbeat) % bpb + bpb) % bpb === 0;
    g.fillStyle = bar ? 'rgb(255 255 255/.22)' : 'rgb(255 255 255/.07)'; g.fillRect(x - (bar ? d : d / 2), top, bar ? 2 * d : d, h - top - 8 * d);
  }
  // section starts
  g.font = `700 ${11 * d}px Inter`; g.textBaseline = 'top';
  App.secTimes.forEach((st, k) => { const x = X(st); if (x > -40 * d && x < w) { g.fillStyle = secColor(m.sections[k].label); g.fillRect(x - d, 0, 2 * d, h); g.fillText(secName(m.sections[k].label).toUpperCase(), x + 5 * d, 2 * d); } });
  // the original drummer's hits
  const t = App.hitT, kk = App.hitK, res = Coach.res;
  let j = Coach.lb(pos - behind);
  const r = Math.min(laneH * 0.32, 9 * d);
  for (; j < t.length && t[j] < pos + ahead; j++) {
    const x = X(t[j]), y = laneY(kk[j]), e = res ? res[j] : NaN, past = t[j] < pos;
    g.globalAlpha = past && isNaN(e) ? 0.35 : 1;
    if (!isNaN(e) && e !== Infinity) { g.fillStyle = errColor(e); }
    else if (e === Infinity) { g.fillStyle = 'rgb(255 90 90/.35)'; }
    else g.fillStyle = LANE[kk[j]].c;
    g.beginPath(); g.roundRect ? g.roundRect(x - r * 0.55, y - r, r * 1.1, r * 2, r * 0.5) : g.rect(x - r * 0.55, y - r, r * 1.1, r * 2); g.fill();
  }
  g.globalAlpha = 1;
  // your hits: a dot where you hit, on the lane of the hit it matched
  for (const me of Coach.mine) {
    const x = X(me.s); if (x < -10 || x > w) continue;
    if (me.err != null) { const y = laneY(kk[me.j]); g.strokeStyle = '#fff'; g.lineWidth = 2 * d; g.beginPath(); g.arc(x, y, r * 0.55, 0, 7); g.stroke(); g.fillStyle = errColor(me.err); g.beginPath(); g.arc(x, y, r * 0.42, 0, 7); g.fill(); }
    else { g.fillStyle = 'rgb(255 255 255/.45)'; g.fillRect(x - d, h - 14 * d, 2 * d, 10 * d); }
  }
  // now line
  g.fillStyle = '#34e1c8'; g.fillRect(nowX - 1.5 * d, 0, 3 * d, h);
  // lane names over a fade, so passing hits never cover them
  const fd = g.createLinearGradient(0, 0, 58 * d, 0); fd.addColorStop(0, 'rgb(17 17 23/.95)'); fd.addColorStop(0.75, 'rgb(17 17 23/.7)'); fd.addColorStop(1, 'rgb(17 17 23/0)');
  g.fillStyle = fd; g.fillRect(0, top, 58 * d, h - top);
  g.font = `700 ${9.5 * d}px Inter`; g.textBaseline = 'middle'; g.fillStyle = 'rgb(255 255 255/.4)';
  for (let k = 0; k < 3; k++) g.fillText(LANE[k].n, 6 * d, laneY(k));
  // the last hit, in words
  const f = Coach.flash;
  if (f && performance.now() - f.at < 700 && Coach.listening()) {
    const ms = Math.round(f.err * 1000); g.font = `800 ${20 * d}px Archivo, Inter`; g.textAlign = 'center'; g.textBaseline = 'alphabetic';
    g.fillStyle = errColor(f.err); g.fillText(Math.abs(ms) <= 5 ? 'Clavado' : ms < 0 ? `${-ms} ms antes` : `${ms} ms tarde`, nowX + (w - nowX) * 0.42, h - 12 * d); g.textAlign = 'left';
  }
}
let overImg = null;
function drawOver(pos) {
  const cv = $('over'), resized = fitCanvas(cv), w = cv.width, h = cv.height, d = devicePixelRatio || 1, s = App.song;
  if (!s) return;
  if (resized || App.overDirty || !overImg) {
    App.overDirty = false;
    overImg = document.createElement('canvas'); overImg.width = w; overImg.height = h;
    const g = overImg.getContext('2d'), pb = s.peaks.band, pd = s.peaks.drums, n = pb.length, mid = h * 0.45;
    let mx = 1e-6; for (let i = 0; i < n; i++) mx = Math.max(mx, pb[i], pd[i]);
    g.fillStyle = '#18181f'; g.beginPath(); g.roundRect ? g.roundRect(0, 0, w, h, 16 * d) : g.rect(0, 0, w, h); g.fill();
    for (let i = 0; i < n; i++) { const x = i / n * w, bw = Math.max(1, w / n); const a = pb[i] / mx * mid * 0.95, b = pd[i] / mx * (h - mid - 8 * d) * 0.95; g.fillStyle = 'rgb(139 139 255/.75)'; g.fillRect(x, mid - a, bw, a); g.fillStyle = 'rgb(255 61 90/.8)'; g.fillRect(x, mid + 1, bw, b); }
    const dur = s.dur;
    App.secTimes.forEach((st, k) => { const x0 = Math.max(0, st) / dur * w, x1 = secEnd(k) / dur * w; g.fillStyle = secColor(s.map.sections[k].label); g.fillRect(x0 + d, h - 5 * d, x1 - x0 - 2 * d, 4 * d); });
  }
  const g = cv.getContext('2d'); g.clearRect(0, 0, w, h); g.drawImage(overImg, 0, 0);
  if (Eng.loop) { g.fillStyle = 'rgb(52 225 200/.16)'; g.fillRect(Eng.loop[0] / s.dur * w, 0, (Eng.loop[1] - Eng.loop[0]) / s.dur * w, h); }
  const x = pos / s.dur * w; g.fillStyle = '#fff'; g.fillRect(x - d, 0, 2 * d, h);
}
(() => { const cv = $('over'); let id = null; const seek = (e) => { if (!App.ready) return; const r = cv.getBoundingClientRect(), to = clamp((e.clientX - r.left) / r.width, 0, 1) * App.song.dur;
    // a tap outside the repeated part ends the repeat
    if (Eng.loop && (to < Eng.loop[0] - 0.5 || to > Eng.loop[1])) { Eng.setLoop(null); App.selSec = null; $('btnLoop').setAttribute('aria-pressed', 'false'); renderChips(); }
    Eng.seek(to); Coach.jumped(); };
  cv.addEventListener('pointerdown', (e) => { id = e.pointerId; cv.setPointerCapture(id); seek(e); });
  cv.addEventListener('pointermove', (e) => { if (e.pointerId === id && !Eng.playing) seek(e); });
  cv.addEventListener('pointerup', (e) => { if (e.pointerId === id) { id = null; if (Eng.playing) seek(e); } }); })();
let lastSecShown = -2;
function frame() {
  requestAnimationFrame(frame);
  if (App.view !== 'vPlay' || !App.ready) return;
  const pos = posNow(), m = App.song.map;
  Coach.frame(pos);
  const counting = Eng.playing && Eng.ctx.currentTime < Eng.countEnd;
  const k = secAt(pos);
  if (counting) { $('secName').textContent = 'Cuenta'; const bd = (Eng.countEnd - Eng.ctx.currentTime); $('barBeat').textContent = Math.max(1, Math.ceil(bd / (60 / m.bpm / Eng.rate))); lastSecShown = -2; }
  else {
    if (k !== lastSecShown) { $('secName').textContent = secName(m.sections[k].label); $('secName').style.color = secColor(m.sections[k].label); lastSecShown = k; document.querySelectorAll('.chip').forEach((c, i) => c.classList.toggle('cur', i === k)); }
    const bi = Eng.beatIndex(pos), rel = bi - m.downbeat;
    $('barBeat').textContent = bi < 0 ? '0·0' : `${Math.floor(rel / m.beatsPerBar) + 1}·${((rel % m.beatsPerBar) + m.beatsPerBar) % m.beatsPerBar + 1}`;
  }
  if (k + 1 < m.sections.length) { const bpb = m.beatsPerBar, bi = Math.max(0, Eng.beatIndex(pos)), nb = m.downbeat + m.sections[k + 1].bar * bpb, bars = Math.max(0, Math.ceil((nb - bi) / bpb)); $('nextLine').innerHTML = `Sigue <b>${esc(secName(m.sections[k + 1].label))}</b> en ${bars} ${bars === 1 ? 'compás' : 'compases'}`; }
  else $('nextLine').textContent = 'Última parte';
  drawHighway(pos); drawOver(pos); Coach.show();
  const mt = Eng.meters(); if (mt) { const set = (f, v) => { const el = document.querySelector(`.fader[data-f="${f}"] .vu`); if (el) el.style.height = Math.min(100, v * 140).toFixed(0) + '%'; }; set('band', mt.music); set('drums', mt.drums); set('click', mt.clickBus); }
  if (Coach.on) $('meterI').style.height = Math.min(100, Mic.level * 400).toFixed(0) + '%';
}

// ---------------- start ----------------
function registerSW() {
  if (!('serviceWorker' in navigator) || window.top !== window || location.hostname === '127.0.0.1') return;
  navigator.serviceWorker.register('sw.js').catch((e) => console.warn('sw', e));
}
(async function boot() {
  try { JAM = await (await fetch('jam.json')).json(); } catch (e) { JAM = []; }
  Object.assign(Mix, await Store.get('mix', {})); drawFaders();
  const rate = await Store.get('rate', 100); $('rTempo').value = rate; Eng.rate = rate / 100; updateTempoLabel();
  Eng.countIn = await Store.get('count', 1); segSet('segCount', Eng.countIn);
  Coach.voice = await Store.get('voiceLvl', 2); Eng.voiceOn = Coach.voice === 2; segSet('segVoice', Coach.voice);
  Eng.clickMode = 1;
  Mic.inLat = await Store.get('micIn', null); Mic.clickPeak = await Store.get('micClick', 0);
  Gemini.key = await Store.get('gemKey', ''); Gemini.model = await Store.get('gemModel', ''); $('gemKey').value = Gemini.key;
  // work cut short (the app was closed) goes back in line
  for (const s of await Store.songs.all()) if (s.status === 'working') { s.status = 'queued'; await Store.songs.put(s.id, s); }
  if (!(await Store.get('seeded', false))) {
    try {
      const blob = await (await fetch('demo.mp3')).blob();
      await Store.blobs.put('demo', blob);
      await Store.songs.put('demo', { id: 'demo', title: 'Let’s Go Fishin’', artist: 'Karissa Hobbs · canción de prueba', jam: null, demo: true, prior: { bpm: 89 }, file: 'demo.mp3', added: 0, status: 'queued' });
      await Store.set('seeded', true);
    } catch (e) { console.warn(e); }
  }
  await renderLib();
  $('splash').classList.add('off'); setTimeout(() => $('splash').remove(), 400);
  const first = async () => { await Eng.init(); Eng.unlock(); applyGains(); };
  document.addEventListener('pointerdown', first, { once: true, capture: true });
  requestAnimationFrame(frame);
  registerSW();
  Pipe.kick();
  window.BandApp = { Eng, App, Mic, Store, Sep, Pipe, Coach, Voice, Gemini, Results, openSong, show, renderLib };
})();
