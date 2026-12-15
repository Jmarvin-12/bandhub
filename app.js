/* bandhub phone app. MIT licence. */
{
'use strict';
const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const todayKey = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const LABELS = ['Intro', 'Verse', 'Pre-Chorus', 'Chorus', 'Post-Chorus', 'Bridge', 'Solo', 'Interlude', 'Break', 'Breakdown', 'Outro', 'Ending', 'Instrumental', 'Refrain', 'Tag', 'Part'];
const SEC_COLORS = { Intro: '#9b8ea0', Verse: '#5fc4d4', 'Pre-Chorus': '#e7b34a', Chorus: '#ff4a2b', 'Post-Chorus': '#ff8a6b', Bridge: '#b07cff', Solo: '#ffd23f', Interlude: '#7fd48f', Break: '#7f8c9a', Breakdown: '#c25b7a', Outro: '#9b8ea0', Ending: '#6f6370', Instrumental: '#7fd48f', Refrain: '#ff4a2b', Tag: '#ff8a6b', Part: '#a3a3a3', Song: '#a3a3a3' };
const secColor = (l) => SEC_COLORS[l] || '#a3a3a3';
const barsWord = (n) => t(n === 1 ? 'bar1' : 'barN');

let toastT = 0;
function toast(msg, ms = 2600) { const el = $('toast'); el.textContent = msg; el.classList.add('on'); clearTimeout(toastT); toastT = setTimeout(() => el.classList.remove('on'), ms); }

// ---------------- storage (IndexedDB, with localStorage and memory fallbacks) ----------------
const Store = (() => {
  let dbp = null; const mem = { songs: new Map(), kv: new Map() };
  function open() {
    if (dbp) return dbp;
    dbp = new Promise((res) => {
      try {
        const r = indexedDB.open('bandhub', 1);
        r.onupgradeneeded = () => { const d = r.result; d.createObjectStore('songs', { keyPath: 'id' }); d.createObjectStore('kv'); };
        r.onsuccess = () => res(r.result); r.onerror = () => res(null); r.onblocked = () => res(null);
      } catch (e) { res(null); }
    });
    return dbp;
  }
  async function tx(store, mode, fn) {
    const d = await open();
    if (!d) return fn(null);
    return new Promise((res) => { try { const tr = d.transaction(store, mode), s = tr.objectStore(store); const r = fn(s); tr.oncomplete = () => res(r && typeof IDBRequest !== 'undefined' && r instanceof IDBRequest ? r.result : undefined); tr.onerror = () => res(null); } catch (e) { res(null); } });
  }
  // ask the browser to keep this site's data (songs) instead of clearing it when space runs low
  try { navigator.storage && navigator.storage.persist && navigator.storage.persist(); } catch (e) {}
  return {
    async allSongs() { const r = await tx('songs', 'readonly', (s) => s ? s.getAll() : null); return r || [...mem.songs.values()]; },
    async putSong(v) { mem.songs.set(v.id, v); await tx('songs', 'readwrite', (s) => s && s.put(v)); },
    async getSong(id) { const r = await tx('songs', 'readonly', (s) => s ? s.get(id) : null); return r || mem.songs.get(id) || null; },
    async delSong(id) { mem.songs.delete(id); await tx('songs', 'readwrite', (s) => s && s.delete(id)); },
    async get(k, def) { let r = await tx('kv', 'readonly', (s) => s ? s.get(k) : null); if (r == null) { try { const ls = localStorage.getItem('bandhub:' + k); if (ls) r = JSON.parse(ls); } catch (e) {} } return r == null ? (mem.kv.has(k) ? mem.kv.get(k) : def) : r; },
    async set(k, v) { mem.kv.set(k, v); try { localStorage.setItem('bandhub:' + k, JSON.stringify(v)); } catch (e) {} await tx('kv', 'readwrite', (s) => s && s.put(v, k)); },
  };
})();

// ---------------- background worker ----------------
const Work = (() => {
  let w = null, seq = 0; const pend = new Map();
  async function get() {
    if (w) return w;
    const [a, b] = await Promise.all([fetch('dsp.js').then((r) => r.text()), fetch('worker.js').then((r) => r.text())]);
    const src = a + '\n' + b.replace("importScripts('dsp.js');", '');
    w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
    w.onmessage = (e) => { const p = pend.get(e.data.id); if (!p) return; if (e.data.progress != null) { p.prog && p.prog(e.data.progress); return; } pend.delete(e.data.id); e.data.error ? p.rej(new Error(e.data.error)) : p.res(e.data); };
    return w;
  }
  return { async run(msg, transfer, prog) { const ww = await get(); const id = ++seq; return new Promise((res, rej) => { pend.set(id, { res, rej, prog }); ww.postMessage({ ...msg, id }, transfer || []); }); } };
})();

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
      } catch (e) { console.error(e); this.stretchOk = false; toast(t('noTempo')); }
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
    if (T.running) finishTake(true);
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
    if (!this.supported()) { toast(t('micNone'), 4000); return false; }
    await Eng.init();
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 } });
    } catch (e) { console.warn(e); this.stream = null; toast(t(e && e.name === 'NotAllowedError' ? 'micDenied' : 'micNone'), 4500); return false; }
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

// ---------------- songs ----------------
let JAM = [];
const App = { song: null, songs: [], view: 'vSongs', idle: 'nothing' };

async function hashBuf(ab) {
  try { const h = await crypto.subtle.digest('SHA-256', ab); return [...new Uint8Array(h)].slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join(''); }
  catch (e) { return 'f' + ab.byteLength.toString(16) + '-' + Date.now().toString(36); }
}
function monoOf(buf) { const L = buf.getChannelData(0), R = buf.numberOfChannels > 1 ? buf.getChannelData(1) : L; const m = new Float32Array(L.length); for (let i = 0; i < m.length; i++) m[i] = 0.5 * (L[i] + R[i]); return m; }
async function analyzeBuffer(buf, prior, prog) { const mono = monoOf(buf); const r = await Work.run({ kind: 'analyze', mono, sr: buf.sampleRate, prior }, [mono.buffer], prog); return r.map; }
async function peaksOf(buf, cols) { const mono = monoOf(buf); return (await Work.run({ kind: 'peaks', mono, cols }, [mono.buffer])).peaks; }
function gridFromMap(map) { return { beats: map.beats.map((b) => b + (map.nudge || 0)), beatsPerBar: map.beatsPerBar, downbeat: map.downbeat }; }
function decode(ab) { return new Promise((res, rej) => { const p = Eng.ctx.decodeAudioData(ab, res, rej); if (p && p.then) p.then(res, rej); }); }

async function addFile(file, jamId) {
  await Eng.init(); Eng.unlock();
  $('addBusy').hidden = false; $('addMsg').textContent = t('reading'); setBar('addBar', 0.05);
  try {
    const ab = await file.arrayBuffer();
    const id = await hashBuf(ab);
    const buf = await decode(ab.slice(0));
    $('addMsg').textContent = t('finding');
    const norm = (x) => String(x).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '');
    if (!jamId) { const fn = norm(file.name); const hit = JAM.find((j) => norm(j.title).length > 3 && fn.includes(norm(j.title))); if (hit) jamId = hit.id; }
    const jam = jamId ? JAM.find((j) => j.id === jamId) : null;
    const prior = jam ? { bpm: jam.bpm, beatsPerBar: jam.beatsPerBar, sections: jam.sections } : {};
    const map = await analyzeBuffer(buf, prior, (p) => setBar('addBar', 0.1 + 0.85 * p));
    const name = file.name.replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').trim();
    map.confirmed = !!jam;
    const rec = { id, title: jam ? jam.title : name, artist: jam ? jam.artist : '', jam: jamId || null, blob: new Blob([ab], { type: file.type || 'audio/mpeg' }), map, added: Date.now() };
    await Store.putSong(rec);
    setBar('addBar', 1);
    await renderLibrary();
    show('vPlay');
    await openSong(rec, buf);
  } catch (e) {
    console.error(e); toast(t('fileFail'), 4000);
  } finally { setTimeout(() => { $('addBusy').hidden = true; }, 400); }
}
function setBar(id, f) { $(id).style.width = Math.round(clamp(f, 0, 1) * 100) + '%'; }

async function demoRecord() {
  const rec = await Store.getSong('demo');
  if (rec && rec.map && rec.map.version === 1) return rec;
  let map = null; try { map = await (await fetch('demo-map.json')).json(); } catch (e) {}
  if (map) map.confirmed = true;
  return { id: 'demo', title: "Let's Go Fishin'", artist: 'Karissa Hobbs', demo: true, map, added: 0 };
}

async function openSong(rec, decoded) {
  await Eng.init();
  Eng.stop(); Eng.loop = null; App.customLoop = null; App.selSec = null; $('btnLoop').setAttribute('aria-pressed', 'false');
  const token = (App.openToken = (App.openToken || 0) + 1);
  App.song = rec; App.peaks = null; App.secTimes = null; peakMax = 0;
  setHeader();
  setPlayEnabled(false);
  setIdle('loading');
  let buf = decoded;
  if (!buf) {
    const ab = rec.blob ? await rec.blob.arrayBuffer() : await (await fetch('demo.mp3')).arrayBuffer();
    buf = await decode(ab);
  }
  if (token !== App.openToken) return;
  if (!rec.map) {
    setIdle('listening');
    rec.map = await analyzeBuffer(buf, rec.demo ? { bpm: 89 } : {}, (p) => { if (App.idle === 'listening') $('nextLine').textContent = t('findingBeat', { p: Math.round(p * 100) }); });
    await Store.putSong(rec);
  }
  if (token !== App.openToken) return;
  App.buf = buf;
  await Eng.setSong(buf);
  applyMap();
  App.peaks = await peaksOf(buf, 1200);
  if (token !== App.openToken) return;
  Eng.segSong = 0;
  App.overDirty = true;
  setPlayEnabled(true);
  setIdle('ready');
  showPosition(0);
  Store.set('lastSong', rec.id);
  updateWith();
  separate(buf, rec.id);
}
async function openLast() {
  if (App.song || App.opening) return;
  App.opening = true;
  try {
    await Eng.init();
    const id = await Store.get('lastSong', 'demo');
    const rec = (id !== 'demo' && await Store.getSong(id)) || await demoRecord();
    await openSong(rec);
    if (rec.demo) { await Store.putSong(rec); renderLibrary(); }
  } catch (e) { console.error(e); toast(t('openFail')); } finally { App.opening = false; }
}

async function separate(buf, id) {
  $('rDrums').disabled = true; $('sepBusy').hidden = false; setBar('sepBar', 0);
  const L = buf.getChannelData(0), R = buf.numberOfChannels > 1 ? buf.getChannelData(1) : L;
  try {
    const r = await Work.run({ kind: 'separate', left: L.slice(), right: R.slice(), sr: buf.sampleRate }, null, (p) => setBar('sepBar', p));
    if (!App.song || App.song.id !== id) return;
    await Eng.setSeparated(r.hl, r.hr, r.pl, r.pr);
    $('rDrums').disabled = false; $('sepBusy').hidden = true;
    applyGains();
  } catch (e) { console.error(e); $('sepBusy').hidden = true; }
}

function applyMap() {
  const m = App.song.map;
  Eng.grid = gridFromMap(m);
  const bpb = m.beatsPerBar, beats = Eng.grid.beats;
  Eng.sections = m.sections;
  App.secTimes = m.sections.map((s) => {
    const a = beats[m.downbeat + s.bar * bpb], bi = m.downbeat + (s.bar + s.bars) * bpb;
    const b = beats[bi] != null ? beats[bi] : Eng.duration;
    return { ...s, t0: a != null ? a : 0, t1: b };
  });
  App.bpm = m.bpm;
  updateTempoLabel();
  renderChips();
  App.overDirty = true;
  mapInfo();
  setHeader();
  updateCheck();
  if (App.selSec != null && App.selSec >= m.sections.length) App.selSec = null;
}
function mapInfo() {
  const m = App.song && App.song.map; if (!m) return;
  $('fxMeter').textContent = t('meter', { n: m.beatsPerBar });
  $('fxInfo').textContent = t('mapInfo', { bpm: m.bpm.toFixed(1), n: m.sections.length, src: t(m.sectionSource === 'chart' ? 'fromChart' : 'byEar'), nudge: m.nudge ? t('nudged', { ms: Math.round(m.nudge * 1000) }) : '' });
}
async function saveMap() { if (App.song) { await Store.putSong(App.song); applyMap(); if (!Eng.playing) showPosition(Eng.segSong); } }

// ---------------- library view ----------------
async function renderLibrary() {
  const all = (await Store.allSongs()).filter((s) => !s.demo && s.id !== 'demo').sort((a, b) => b.added - a.added);
  App.songs = all;
  const demo = await demoRecord();
  const row = (s) => {
    const m = s.map; const info = m ? `${Math.round(m.bpm)} BPM · ${m.sections.length} ${t('parts')}` : t('practiceSong');
    const badge = s.demo ? `<span class="badge">${esc(t('demoBadge'))}</span>` : '';
    return `<div class="song"><div class="art">${esc((s.title || '?').slice(0, 1).toUpperCase())}</div><div><h3>${esc(s.title)}${badge}</h3><p>${esc(s.artist ? s.artist + ' · ' : '')}${esc(info)}</p></div><button class="primary" data-open="${esc(s.id)}">${esc(t('open'))}</button></div>`;
  };
  $('mySongs').innerHTML = [...all, demo].map(row).join('');
  const have = new Set(all.map((s) => s.jam).filter(Boolean));
  const missing = JAM.filter((j) => !have.has(j.id));
  $('jamHead').hidden = !missing.length;
  $('jamSongs').innerHTML = missing.map((j) => `<div class="song"><div class="art">${esc(j.title.slice(0, 1))}</div><div><h3>${esc(j.title)}</h3><p>${esc(j.artist)} · ~${Math.round(j.bpm)} BPM</p></div><button class="ghost" data-jam="${esc(j.id)}">${esc(t('addFile'))}</button></div>`).join('');
}
$('vSongs').addEventListener('click', async (e) => {
  const o = e.target.closest('[data-open]'), j = e.target.closest('[data-jam]');
  if (o) {
    await Eng.init(); Eng.unlock();
    const id = o.dataset.open;
    if (App.song && App.song.id === id && App.secTimes) { show('vPlay'); return; }
    const rec = id === 'demo' ? await demoRecord() : await Store.getSong(id);
    App.song = rec;
    show('vPlay');
    try { await openSong(rec); if (id === 'demo') { await Store.putSong(rec); renderLibrary(); } } catch (err) { console.error(err); toast(t('openFail')); }
  } else if (j) { App.pendingJam = j.dataset.jam; $('file').click(); }
});
$('btnAdd').addEventListener('click', () => { App.pendingJam = null; $('file').click(); });
$('file').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) addFile(f, App.pendingJam); });

// ---------------- play view ----------------
function setHeader() {
  const v = App.view;
  if (v === 'vPlay') { if (App.song) { $('hdTitle').textContent = App.song.title; $('hdSub').textContent = App.song.artist || t('yourFile'); } else { $('hdTitle').textContent = t('hdNothing'); $('hdSub').textContent = t('subNothing'); } }
  if (v === 'vTrain') { $('hdTitle').textContent = t('hdTrain'); $('hdSub').textContent = t('subTrain'); }
  if (v === 'vSongs') { $('hdTitle').textContent = t('hdSongs'); $('hdSub').textContent = t('subSongs'); }
  $('btnEdit').hidden = v !== 'vPlay' || !App.song || !App.secTimes;
}
function setIdle(k) {
  App.idle = k;
  if (Eng.playing) return;
  const map = { nothing: ['hdNothing', 'subNothing'], loading: ['loading', ''], listening: ['listening', ''], ready: ['ready', 'pressPlay'] }[k] || ['ready', 'pressPlay'];
  $('secName').textContent = t(map[0]); $('nextLine').textContent = map[1] ? t(map[1]) : '';
  setHeader();
}
function setPlayEnabled(on) { for (const id of ['btnPlay', 'btnBack', 'btnLoop', 'rTempo', 'tMinus', 'tPlus']) $(id).disabled = !on; }
function updateTempoLabel() { const p = Math.round(Eng.rate * 100); $('vTempo').textContent = `${p}% · ${Math.round((App.bpm || 120) * Eng.rate)} BPM`; }
function renderChips() {
  const ts = App.secTimes || [];
  $('chips').innerHTML = ts.map((s, i) => `<button class="chip${App.selSec === i && Eng.loop ? ' sel' : ''}" data-sec="${i}"><span class="sw" style="background:${secColor(s.label)}"></span>${esc(tl(s.label))}<span class="n">${s.bars}</span></button>`).join('');
}
$('chips').addEventListener('click', (e) => {
  const b = e.target.closest('[data-sec]'); if (!b) return;
  const i = +b.dataset.sec, s = App.secTimes[i];
  App.selSec = i; App.customLoop = null;
  if (Eng.loop) Eng.setLoop([s.t0, s.t1]);
  Eng.seek(s.t0);
  renderChips();
  if (!Eng.playing) showPosition(s.t0);
});
async function togglePlay() {
  await Eng.init(); Eng.unlock();
  if (T.running) finishTake(true);
  if (Eng.playing) { Eng.stop(); } else { Eng.clickMask = null; Eng.takeStartBar = 0; Eng.onBeatAt = playBeat; Eng.play(); }
  setPlayIcon();
}
$('btnPlay').addEventListener('click', togglePlay);
function setPlayIcon() { $('txtPlay').textContent = t(Eng.playing ? 'stop' : 'play'); $('icPlay').innerHTML = Eng.playing ? '<rect x="6" y="5" width="12" height="14" rx="2"/>' : '<path d="M7 4.5v15l13-7.5z"/>'; if (!Eng.playing && App.secTimes) showPosition(Eng.segSong); }
Eng.onEnded = () => setPlayIcon();
$('btnBack').addEventListener('click', () => {
  const tt = Eng.playing ? Eng.songNow(Eng.ctx.currentTime) : Eng.segSong;
  const ts = App.secTimes || []; let s = ts.findIndex((x) => tt >= x.t0 && tt < x.t1);
  if (s > 0 && tt - ts[s].t0 < 1.5) s--;
  const to = s >= 0 ? ts[s].t0 : 0;
  if (Eng.playing) { Eng.stop(true); Eng.play(to); setPlayIcon(); } else { Eng.seek(to); showPosition(to); }
});
$('btnLoop').addEventListener('click', () => {
  const on = $('btnLoop').getAttribute('aria-pressed') !== 'true';
  $('btnLoop').setAttribute('aria-pressed', on);
  if (on) {
    const tt = Eng.playing ? Eng.songNow(Eng.ctx.currentTime) : Eng.segSong;
    let i = App.selSec; if (i == null) { i = App.secTimes.findIndex((x) => tt >= x.t0 && tt < x.t1); if (i < 0) i = 0; }
    App.selSec = i; const s = App.secTimes[i]; Eng.setLoop(App.customLoop || [s.t0, s.t1]);
  } else { Eng.setLoop(null); App.customLoop = null; }
  renderChips();
  if (!Eng.playing) showPosition(Eng.segSong);
});
function fillRange(r) { r.style.setProperty('--p', ((r.value - r.min) / (r.max - r.min) * 100) + '%'); }
function bindRange(id, fn) { const r = $(id); r.addEventListener('input', () => { fillRange(r); fn(+r.value); }); fillRange(r); }
function setRange(id, v) { const r = $(id); r.value = v; fillRange(r); r.dispatchEvent(new Event('input')); }
bindRange('rTempo', (v) => { Eng.setRate(v / 100); updateTempoLabel(); Store.set('rate', v); });
$('tMinus').addEventListener('click', () => setRange('rTempo', clamp(Math.ceil(+$('rTempo').value / 5) * 5 - 5, 50, 125)));
$('tPlus').addEventListener('click', () => setRange('rTempo', clamp(Math.floor(+$('rTempo').value / 5) * 5 + 5, 50, 125)));
bindRange('rDrums', (v) => { $('vDrums').textContent = v + '%'; applyGains(); });
bindRange('rSong', (v) => { $('vSong').textContent = v + '%'; applyGains(); Store.set('song', v); });
bindRange('rClick', (v) => { $('vClick').textContent = v + '%'; applyGains(); Store.set('click', v); });
function applyGains() {
  if (!Eng.ctx) return;
  const song = +$('rSong').value / 100, drums = Eng.sep ? +$('rDrums').value / 100 : 1;
  Eng.music.gain.value = song ** 1.6; Eng.drums.gain.value = (song * drums) ** 1.6; Eng.clickBus.gain.value = (+$('rClick').value / 100) ** 1.6 * 1.2;
}
function bindSeg(id, val, fn) {
  const box = $(id); const set = (v) => { for (const b of box.children) b.setAttribute('aria-pressed', b.dataset.v === String(v)); };
  set(val); box.addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b || b.disabled) return; set(b.dataset.v); fn(b.dataset.v); });
  return set;
}
const setCount = bindSeg('segCount', 1, (v) => { Eng.countIn = +v; Store.set('count', +v); });
const setClickM = bindSeg('segClick', 1, (v) => { Eng.clickMode = +v; Store.set('clickMode', +v); });
const setVoice = bindSeg('segVoice', 1, (v) => { Eng.voiceOn = v === '1'; Store.set('voice', Eng.voiceOn); });
function updateOpts() { setCount(Eng.countIn); setClickM(Eng.clickMode); setVoice(Eng.voiceOn ? 1 : 0); }

// beat events from the scheduler -> visual queue
function playBeat(when, info) { Eng.beatQueue.push({ when, info }); }

// ---------------- drawing ----------------
function sizeCanvas(cv) { const r = cv.getBoundingClientRect(), d = Math.min(3, window.devicePixelRatio || 1); const w = Math.max(1, Math.round(r.width * d)), h = Math.max(1, Math.round(r.height * d)); if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; } return { w, h, d }; }
const cssCache = {}; let cssProbe = null;
function css(n) {
  if (cssCache[n]) return cssCache[n];
  if (!cssProbe) { cssProbe = document.createElement('i'); cssProbe.style.display = 'none'; document.body.appendChild(cssProbe); }
  cssProbe.style.color = `var(${n})`; return (cssCache[n] = getComputedStyle(cssProbe).color);
}
let peakMax = 0;
function drawOverview(pos) {
  const cv = $('over'); if (!cv.offsetParent) return;
  const { w, h, d } = sizeCanvas(cv), g = cv.getContext('2d');
  g.clearRect(0, 0, w, h);
  g.fillStyle = css('--bg2'); g.beginPath(); g.roundRect ? g.roundRect(0, 0, w, h, 14 * d) : g.rect(0, 0, w, h); g.fill();
  if (!App.peaks || !Eng.duration) return;
  const dur = Eng.duration, px = (tt) => (tt / dur) * w;
  const L = App.dragLoop || Eng.loop;
  if (L) { g.fillStyle = 'rgba(255,74,43,.2)'; g.fillRect(px(L[0]), 0, px(L[1]) - px(L[0]), h); g.fillStyle = '#ff4a2b'; g.fillRect(px(L[0]), 0, 2 * d, h); g.fillRect(px(L[1]) - 2 * d, 0, 2 * d, h); }
  const step = 5 * d, cols = Math.floor(w / step), P = App.peaks; if (!peakMax) for (const v of P) peakMax = Math.max(peakMax, v);
  const ts = App.secTimes || [];
  for (let c = 0; c < cols; c++) {
    const tt = (c + 0.5) / cols * dur, v = P[Math.min(P.length - 1, Math.floor(tt / dur * P.length))] / (peakMax || 1);
    const sec = ts.find((s) => tt >= s.t0 && tt < s.t1), col = sec ? secColor(sec.label) : css('--ink3');
    const n = Math.max(1, Math.round(v * (h / step - 2)));
    g.fillStyle = col; g.globalAlpha = pos != null && tt <= pos ? 1 : 0.42;
    for (let k = 0; k < n; k++) { const y = h / 2 + (k - (n - 1) / 2) * step; g.beginPath(); g.arc(c * step + step / 2, y, step * 0.34, 0, 6.283); g.fill(); }
  }
  g.globalAlpha = 1;
  if (pos != null) { g.fillStyle = css('--ink'); g.fillRect(px(pos) - d, 0, 2 * d, h); }
}
// tap to jump, drag to set a loop
(() => {
  const cv = $('over'); let x0 = null, t0 = 0;
  const tAt = (e) => { const r = cv.getBoundingClientRect(); return clamp((e.clientX - r.left) / r.width, 0, 1) * Eng.duration; };
  cv.addEventListener('pointerdown', (e) => { if (!Eng.duration || !App.secTimes) return; x0 = e.clientX; t0 = tAt(e); try { cv.setPointerCapture(e.pointerId); } catch (er) {} });
  cv.addEventListener('pointermove', (e) => { if (x0 == null || Math.abs(e.clientX - x0) < 12) return; const a = Math.min(t0, tAt(e)), b = Math.max(t0, tAt(e)); App.dragLoop = snapLoop(a, b); App.overDirty = true; });
  const up = (e) => {
    if (x0 == null) return; const moved = Math.abs(e.clientX - x0) >= 12; x0 = null;
    if (moved && App.dragLoop) { App.customLoop = App.dragLoop; App.dragLoop = null; App.selSec = null; $('btnLoop').setAttribute('aria-pressed', 'true'); Eng.setLoop(App.customLoop); Eng.seek(App.customLoop[0]); renderChips(); toast(t('loopPick')); }
    else { App.dragLoop = null; Eng.seek(snapBeat(tAt(e))); }
    if (!Eng.playing) showPosition(Eng.segSong);
    App.overDirty = true;
  };
  cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', () => { x0 = null; App.dragLoop = null; App.overDirty = true; });
})();
function snapBeat(tt) { const g = Eng.grid; if (!g) return tt; const i = clamp(Eng.beatIndex(tt), 0, g.beats.length - 1); return g.beats[i]; }
function snapLoop(a, b) {
  const g = Eng.grid, bpb = g.beatsPerBar, db = g.downbeat, B = g.beats;
  const bars = []; for (let i = db; i < B.length; i += bpb) bars.push(B[i]);
  let ia = 0, ib = bars.length - 1; for (let i = 0; i < bars.length; i++) { if (bars[i] <= a) ia = i; }
  for (let i = bars.length - 1; i >= 0; i--) { if (bars[i] >= b) ib = i; }
  if (ib <= ia) ib = Math.min(bars.length - 1, ia + 1);
  return [bars[ia], bars[ib]];
}

// live view: dots around the playhead, beat lines light up
function drawLive(pos) {
  const cv = $('live'); if (!cv.offsetParent) return;
  const { w, h, d } = sizeCanvas(cv), g = cv.getContext('2d');
  g.clearRect(0, 0, w, h);
  if (!App.peaks || !Eng.grid) return;
  const bd = 60 / (App.bpm || 120), span = bd * Eng.grid.beatsPerBar * 2, dur = Eng.duration, t0 = clamp(pos - span * 0.35, 0, Math.max(0, dur - span));
  const P = App.peaks; if (!peakMax) for (const v of P) peakMax = Math.max(peakMax, v);
  const step = 6 * d, cols = Math.floor(w / step);
  const ink = css('--ink'), dim = css('--ink3');
  for (let c = 0; c < cols; c++) {
    const tt = t0 + (c + 0.5) / cols * span; if (tt < 0 || tt > dur) continue;
    const v = P[Math.min(P.length - 1, Math.floor(tt / dur * P.length))] / (peakMax || 1);
    const n = Math.max(1, Math.round(v * (h / step - 1)));
    const past = tt <= pos;
    g.fillStyle = past ? ink : dim; g.globalAlpha = past ? 0.9 : 0.35;
    for (let k = 0; k < n; k++) { const y = h / 2 + (k - (n - 1) / 2) * step; g.beginPath(); g.arc(c * step + step / 2, y, step * (past ? 0.36 : 0.3), 0, 6.283); g.fill(); }
  }
  g.globalAlpha = 1;
  const B = Eng.grid.beats, bpb = Eng.grid.beatsPerBar, db = Eng.grid.downbeat;
  for (let i = Math.max(0, Eng.beatIndex(t0)); i < B.length && B[i] <= t0 + span; i++) {
    const x = (B[i] - t0) / span * w, isDown = ((i - db) % bpb + bpb) % bpb === 0, age = Eng.playing ? pos - B[i] : -1;
    const lit = age >= 0 && age < 0.25;
    g.fillStyle = lit ? '#ff4a2b' : (isDown ? ink : dim);
    g.globalAlpha = lit ? 1 : (isDown ? 0.7 : 0.35);
    const bw = (lit ? 4 : isDown ? 2 : 1.2) * d;
    g.fillRect(x - bw / 2, isDown ? 0 : h * 0.2, bw, isDown ? h : h * 0.6);
    if (lit) { g.globalAlpha = 0.35 * (1 - age / 0.25); g.beginPath(); g.arc(x, h / 2, 26 * d * (0.5 + age * 2), 0, 6.283); g.fill(); }
  }
  g.globalAlpha = 1;
  const px = (pos - t0) / span * w; g.fillStyle = '#ff4a2b'; g.fillRect(px - 1.5 * d, 0, 3 * d, h);
}

function buildDots(n) { $('dots').innerHTML = '<i></i>'.repeat(n); }
function showPosition(pos) {
  // stage text for a position while stopped
  if (!Eng.grid || !App.secTimes || Eng.playing) return;
  const bpb = Eng.grid.beatsPerBar, i = Math.max(0, Eng.beatIndex(pos)), rel = i - Eng.grid.downbeat, bar = Math.floor(rel / bpb), inBar = ((rel % bpb) + bpb) % bpb;
  $('barBeat').textContent = `${Math.max(1, bar + 1)}·${inBar + 1}`;
  const s = currentSection(pos);
  $('secName').textContent = s ? tl(s.label) : t('ready');
  $('nextLine').textContent = t('pressPlay');
  for (const el of $('dots').children) el.classList.remove('on', 'd');
  const si = (App.secTimes || []).indexOf(s);
  [...$('chips').children].forEach((c, k) => c.classList.toggle('cur', k === si));
  App.overDirty = true;
}
function frame() {
  requestAnimationFrame(frame);
  if (!Eng.ctx || App.view !== 'vPlay') return;
  const now = Eng.ctx.currentTime - Eng.outLat();
  const pos = Eng.playing ? Eng.songNow(Math.max(now, Eng.segCtx)) : Eng.segSong;
  let fired = null;
  while (Eng.beatQueue.length && Eng.beatQueue[0].when <= now) fired = Eng.beatQueue.shift();
  const bpb = Eng.grid ? Eng.grid.beatsPerBar : 4;
  if ($('dots').children.length !== bpb) buildDots(bpb);
  if (fired) {
    const f = $('flash'); f.classList.remove('hit', 'down'); void f.offsetWidth; f.classList.add(fired.info.beatInBar === 0 ? 'down' : 'hit'); requestAnimationFrame(() => f.classList.remove('hit', 'down'));
    [...$('dots').children].forEach((el, i) => { el.classList.toggle('on', i === fired.info.beatInBar); el.classList.toggle('d', fired.info.beatInBar === 0); });
    if (fired.info.count) { $('barBeat').textContent = `${fired.info.beatInBar + 1}`; $('secName').textContent = t('countIn'); const s = currentSection(Eng.segSong); $('nextLine').innerHTML = t('afterCount', { s: esc(tl((s || {}).label || 'Song')) }); }
  }
  if (Eng.playing && Eng.grid && now >= Eng.countEnd) {
    const i = Eng.beatIndex(pos), db = Eng.grid.downbeat;
    if (i >= 0) {
      const rel = i - db, bar = Math.floor(rel / bpb), inBar = ((rel % bpb) + bpb) % bpb;
      $('barBeat').textContent = `${Math.max(1, bar + 1)}·${inBar + 1}`;
      const s = currentSection(pos), si = (App.secTimes || []).indexOf(s);
      $('secName').textContent = s ? tl(s.label) : tl('Song');
      const nx = App.secTimes && App.secTimes[si + 1];
      if (Eng.loop && pos >= Eng.loop[0] - 0.05 && pos < Eng.loop[1]) { const end = Eng.beatIndex(Eng.loop[1] - 0.01), left = Math.max(1, Math.ceil((end - i + 1) / bpb)); $('nextLine').innerHTML = t('loopAgain', { n: left, bars: barsWord(left) }); }
      else if (nx) { const barsLeft = Math.max(1, nx.bar - bar); $('nextLine').innerHTML = t('nextIn', { s: esc(tl(nx.label)), n: barsLeft, bars: barsWord(barsLeft) }); }
      else $('nextLine').textContent = t('lastPart');
      [...$('chips').children].forEach((c, k) => c.classList.toggle('cur', k === si));
    }
  }
  drawLive(pos);
  if (Eng.playing || App.overDirty) { drawOverview(pos); App.overDirty = false; }
}
function currentSection(tt) { const ts = App.secTimes || []; return ts.find((s) => tt >= s.t0 && tt < s.t1) || (ts.length && tt < ts[0].t0 ? ts[0] : ts.length && tt >= ts[ts.length - 1].t1 ? ts[ts.length - 1] : null); }

// ---------------- fix-the-map sheet ----------------
function openSheet() { renderSecRows(); $('sheet').classList.add('on'); }
function closeSheet() { $('sheet').classList.remove('on'); }
$('btnEdit').addEventListener('click', openSheet);
$('fxDone').addEventListener('click', closeSheet);
$('sheet').addEventListener('click', (e) => { if (e.target === $('sheet')) closeSheet(); });
function mapEdit(fn) { const m = App.song.map; if (fn(m) === false) return; saveMap(); renderSecRows(); }
function rebar(m, newBeats, newDown) {
  // sections keep their time positions when the beat grid changes
  const bpb = m.beatsPerBar, oldT = m.sections.map((s) => m.beats[m.downbeat + s.bar * bpb] ?? 0);
  m.beats = newBeats; m.downbeat = newDown;
  const bars = []; for (let i = newDown; i < newBeats.length; i += bpb) bars.push(newBeats[i]);
  const total = bars.length;
  const starts = oldT.map((tt) => { let k = 0; for (let i = 0; i < bars.length; i++) if (Math.abs(bars[i] - tt) < Math.abs(bars[k] - tt)) k = i; return k; });
  starts[0] = 0;
  const out = [];
  for (let i = 0; i < starts.length; i++) { const a = starts[i], b = i + 1 < starts.length ? starts[i + 1] : total; if (b > a) out.push({ label: m.sections[i].label, bar: a, bars: b - a }); }
  m.sections = out.length ? out : [{ label: 'Song', bar: 0, bars: total }];
  const iv = []; for (let i = 1; i < newBeats.length; i++) iv.push(newBeats[i] - newBeats[i - 1]); iv.sort((a, b) => a - b); m.bpm = 60 / iv[iv.length >> 1];
}
$('fxHalf').addEventListener('click', () => mapEdit((m) => { const nb = m.beats.filter((_, i) => (i - m.downbeat) % 2 === 0); rebar(m, nb, Math.floor(m.downbeat / 2) % m.beatsPerBar); }));
$('fxDouble').addEventListener('click', () => mapEdit((m) => { const nb = []; for (let i = 0; i < m.beats.length; i++) { nb.push(m.beats[i]); if (i + 1 < m.beats.length) nb.push((m.beats[i] + m.beats[i + 1]) / 2); } rebar(m, nb, m.downbeat * 2); }));
$('fxShiftL').addEventListener('click', () => mapEdit((m) => { m.downbeat = (m.downbeat + m.beatsPerBar - 1) % m.beatsPerBar; }));
$('fxShiftR').addEventListener('click', () => mapEdit((m) => { m.downbeat = (m.downbeat + 1) % m.beatsPerBar; }));
$('fxEarly').addEventListener('click', () => mapEdit((m) => { m.nudge = Math.round(((m.nudge || 0) - 0.01) * 1000) / 1000; }));
$('fxLate').addEventListener('click', () => mapEdit((m) => { m.nudge = Math.round(((m.nudge || 0) + 0.01) * 1000) / 1000; }));
$('fxMeter').addEventListener('click', () => mapEdit((m) => { const opts = [4, 3, 6, 2]; const nx = opts[(opts.indexOf(m.beatsPerBar) + 1) % opts.length]; const tt = m.sections.map((s) => m.beats[m.downbeat + s.bar * m.beatsPerBar] ?? 0); m.beatsPerBar = nx; m.downbeat = m.downbeat % nx; const bars = []; for (let i = m.downbeat; i < m.beats.length; i += nx) bars.push(m.beats[i]); const st = tt.map((x) => { let k = 0; for (let i = 0; i < bars.length; i++) if (Math.abs(bars[i] - x) < Math.abs(bars[k] - x)) k = i; return k; }); st[0] = 0; m.sections = m.sections.map((s, i) => ({ label: s.label, bar: st[i], bars: (i + 1 < st.length ? st[i + 1] : bars.length) - st[i] })).filter((s) => s.bars > 0); }));
$('fxRedetect').addEventListener('click', async () => {
  if (!App.buf) return; toast(t('listeningAgain'));
  const jam = App.song.jam ? JAM.find((j) => j.id === App.song.jam) : null;
  App.song.map = await analyzeBuffer(App.buf, jam ? { bpm: jam.bpm, beatsPerBar: jam.beatsPerBar, sections: jam.sections } : App.song.demo ? { bpm: 89 } : {});
  await saveMap(); renderSecRows(); toast(t('doneT'));
});
// tap along: 8 taps while playing move the click onto your feel
$('fxTap').addEventListener('click', () => {
  if (!Eng.playing) { toast(t('tapFirst')); return; }
  App.tapAlong = []; closeSheet(); toast(t('tap8'), 3000);
});
document.addEventListener('pointerdown', (e) => {
  if (!App.tapAlong || !Eng.playing || e.target.closest('button,input,select,.sheet,#over')) return;
  if (Eng.ctx.currentTime < Eng.countEnd) return;
  App.tapAlong.push(Eng.songNow(eventCtxTime(e) - Eng.outLat()));
  if (App.tapAlong.length < 8) { toast(t('ofEight', { n: App.tapAlong.length }), 700); return; }
  const taps = App.tapAlong; App.tapAlong = null;
  fromTaps(taps);
}, true);
// 8 taps on the beat fix the click: a wrong tempo is found again around the tapped one, a small offset is moved
async function fromTaps(taps) {
  const iv = []; for (let i = 1; i < taps.length; i++) { const d = taps[i] - taps[i - 1]; if (d > 0.2 && d < 2) iv.push(d); }
  if (iv.length < 5) { toast(t('tapFar')); return; }
  const tapBpm = 60 / median(iv), m = App.song.map;
  if (Math.abs(tapBpm / m.bpm - 1) > 0.06) {
    toast(t('listeningAgain'), 4000);
    const pos = Eng.songNow(Eng.ctx.currentTime + 0.2);
    const nm = await analyzeBuffer(App.buf, { bpm: tapBpm, beatsPerBar: m.beatsPerBar });
    nm.confirmed = true; App.song.map = nm;
    await saveMap();
    if (Eng.playing) Eng.restartAt(pos);
  }
  const g = gridFromMap(App.song.map), B = g.beats;
  const off = taps.map((x) => { const i = clamp(Eng.beatIndex(x), 0, B.length - 2); return (x - B[i]) < (B[i + 1] - x) ? x - B[i] : x - B[i + 1]; }).sort((a, b) => a - b);
  const med = off[off.length >> 1];
  mapEdit((mm) => { mm.confirmed = true; if (Math.abs(med) <= 0.15) mm.nudge = (mm.nudge || 0) + med; });
  updateCheck();
  toast(t('tapSet', { bpm: Math.round(App.song.map.bpm) }), 3000);
}
function updateCheck() { const m = App.song && App.song.map; $('check').hidden = !(m && App.secTimes && !m.confirmed && !App.song.demo); }
$('ckYes').addEventListener('click', () => { if (App.song && App.song.map) { App.song.map.confirmed = true; Store.putSong(App.song); } updateCheck(); });
$('ckTap').addEventListener('click', async () => {
  if (!Eng.playing) await togglePlay();
  App.tapAlong = []; toast(t('tap8'), 3500);
});
function renderSecRows() {
  const m = App.song && App.song.map; if (!m) return;
  $('secRows').innerHTML = m.sections.map((s, i) => `<div class="secrow"><select data-i="${i}" aria-label="${i + 1}">${LABELS.concat(LABELS.includes(s.label) ? [] : [s.label]).map((l) => `<option value="${esc(l)}"${l === s.label ? ' selected' : ''}>${esc(tl(l))}</option>`).join('')}</select><div class="n">${s.bars}</div><button class="ghost" data-merge="${i}" ${i === m.sections.length - 1 ? 'disabled' : ''} aria-label="${esc(t('joinNext'))}">+</button></div>`).join('');
  mapInfo();
}
$('secRows').addEventListener('change', (e) => { const s = e.target.closest('select'); if (s) mapEdit((m) => { m.sections[+s.dataset.i].label = s.value; }); });
$('secRows').addEventListener('click', (e) => { const b = e.target.closest('[data-merge]'); if (b) mapEdit((m) => { const i = +b.dataset.merge; m.sections[i].bars += m.sections[i + 1].bars; m.sections.splice(i + 1, 1); }); });
$('fxSplit').addEventListener('click', () => {
  const tt = Eng.playing ? Eng.songNow(Eng.ctx.currentTime) : Eng.segSong;
  mapEdit((m) => {
    const bpb = m.beatsPerBar, i = Eng.beatIndex(tt), bar = Math.round((i - m.downbeat) / bpb);
    const k = m.sections.findIndex((s) => bar > s.bar && bar < s.bar + s.bars);
    if (k < 0) { toast(t('splitInside')); return false; }
    const s = m.sections[k], first = bar - s.bar;
    m.sections.splice(k, 1, { label: s.label, bar: s.bar, bars: first }, { label: 'Part', bar, bars: s.bars - first });
  });
});

// ---------------- trainer ----------------
const LEVELS = [
  { mask: () => true },
  { mask: (bar, b) => b % 2 === 1 },
  { mask: (bar, b) => b === 0 },
  { mask: (bar) => gapOn(bar, 2, 2, 1, 8) },
  { mask: (bar) => bar < 0 || bar % 8 === 0 },
];
function gapOn(bar, on, off, grow, max) { if (bar < 0) return true; let b = bar, o = off; while (true) { if (b < on) return true; b -= on; if (b < o) return false; b -= o; o = Math.min(max, o + grow); } }
const T = { level: 0, bars: 32, withSong: false, input: 'tap', hits: [], byBeat: new Map(), running: false, cal: 0, mode: null, bpm: 100 };
function renderLevels() {
  $('levels').innerHTML = LEVELS.map((l, i) => `<button data-l="${i}" aria-pressed="${i === T.level}"><span class="num">${i + 1}</span>${esc(t('lv' + i + 's'))}</button>`).join('');
  $('lvName').textContent = t('lv' + T.level); $('lvHint').textContent = t('lv' + T.level + 'h');
}
$('levels').addEventListener('click', (e) => { const b = e.target.closest('[data-l]'); if (!b || T.running) return; T.level = +b.dataset.l; Store.set('level', T.level); renderLevels(); drawHistory(); });
bindRange('rBpm', (v) => { $('vBpm').textContent = v + ' BPM'; Store.set('tbpm', v); });
$('bMinus').addEventListener('click', () => setRange('rBpm', clamp(+$('rBpm').value - 1, 50, 220)));
$('bPlus').addEventListener('click', () => setRange('rBpm', clamp(+$('rBpm').value + 1, 50, 220)));
const setLen = bindSeg('segLen', 32, (v) => { T.bars = +v; Store.set('tlen', +v); });
const setWith = bindSeg('segWith', 0, (v) => { T.withSong = v === '1'; updateWith(); });
function updateWith() {
  const song = T.withSong && App.song && App.secTimes;
  $('vWith').textContent = T.withSong ? (App.song ? App.song.title : t('openFirst')) : t('clickOnly');
  $('rBpm').disabled = $('bMinus').disabled = $('bPlus').disabled = !!song;
  if (song) $('vBpm').textContent = Math.round(App.bpm * Eng.rate) + ' BPM'; else $('vBpm').textContent = $('rBpm').value + ' BPM';
}
const setIn = bindSeg('segIn', 'tap', async (v) => {
  if (T.running) { setIn(T.input); return; }
  T.input = v;
  if (v === 'mic') { const ok = await Mic.start(); if (!ok) { T.input = 'tap'; setIn('tap'); } }
  else Mic.stop();
  padIdle();
});
function padIdle() { $('padMsg').textContent = t(T.input === 'mic' ? 'padMic' : 'padTap'); $('meter').hidden = T.input !== 'mic'; $('btnCal').textContent = t('calibrate'); }

function synthGrid(bpm, bars, bpb) { const bd = 60 / bpm, beats = []; for (let i = 0; i < (bars + 2) * bpb + 1; i++) beats.push(i * bd); return { beats, beatsPerBar: bpb, downbeat: 0 }; }

function eventCtxTime(e) {
  const c = Eng.ctx;
  const pn = performance.now();
  // some WebKit builds report performanceTime on another clock; only trust it when it is close to now
  if (c.getOutputTimestamp) { const o = c.getOutputTimestamp(); if (o && o.performanceTime && Math.abs(pn - o.performanceTime) < 300) return o.contextTime + (e.timeStamp - o.performanceTime) / 1000 + Eng.outLat(); }
  const ts = e.timeStamp > 0 && Math.abs(pn - e.timeStamp) < 2000 ? e.timeStamp : pn;
  return c.currentTime - (pn - ts) / 1000;
}

// mode: 'take' | 'cal' (taps with the click) | 'micCal' (the phone hears its own click)
async function startTake(mode) {
  await Eng.init(); Eng.unlock();
  if (T.running) { finishTake(true); return; }
  if (Eng.playing) { Eng.stop(); setPlayIcon(); }
  if (T.input === 'mic') {
    if (!(await Mic.start())) { T.input = 'tap'; setIn('tap'); padIdle(); return; }
    if (mode === 'cal') mode = 'micCal';
    if (mode === 'take' && Mic.lat == null) { T.afterCal = true; toast(t('micNeedCal'), 3000); mode = 'micCal'; }
  }
  const useSong = T.withSong && App.song && App.song.map && App.buf && mode === 'take';
  T.mode = mode; T.hits = []; T.byBeat = new Map(); T.beatLog = []; T.clickLog = []; T.micDet = []; T.running = true; T.ending = false;
  Eng.stop();
  T.keepRate = Eng.rate; T.keepCount = Eng.countIn; T.keepVoice = Eng.voiceOn;
  Eng.countIn = 1; Eng.onBeatAt = trainBeat;
  Eng.clickMask = mode === 'take' ? LEVELS[T.level].mask : () => true;
  if (mode === 'micCal') Eng.voiceOn = false;
  if (useSong) {
    Eng.grid = gridFromMap(App.song.map); Eng.sections = App.song.map.sections;
    const startAt = Eng.segSong || 0, bi = Math.max(Eng.beatIndex(startAt), Eng.grid.downbeat);
    const bpb = Eng.grid.beatsPerBar, barIdx = Math.floor((bi - Eng.grid.downbeat) / bpb);
    Eng.takeStartBar = barIdx; T.endBar = T.bars; T.bpm = Math.round(App.bpm * Eng.rate);
    applyGains();
    Eng.play(Eng.grid.beats[Eng.grid.downbeat + barIdx * bpb]);
  } else {
    const bpm = mode === 'take' ? +$('rBpm').value : mode === 'micCal' ? 120 : 100, bars = mode === 'take' ? T.bars : mode === 'micCal' ? 3 : 6;
    T.keepBuf = Eng.buf; T.keepDur = Eng.duration; T.keepSeg = Eng.segSong; T.keepLoop = Eng.loop;
    Eng.buf = null; Eng.rate = 1; Eng.loop = null;
    Eng.grid = synthGrid(bpm, bars, 4); Eng.sections = null; Eng.takeStartBar = 0; T.endBar = bars; T.bpm = bpm;
    Eng.duration = Eng.grid.beats[Eng.grid.beats.length - 1] + 0.5;
    Eng.play(0);
  }
  $('padMsg').textContent = t(mode === 'micCal' ? 'padMicCal' : mode === 'cal' ? 'padCal' : T.input === 'mic' ? 'padMic' : 'padTapGo');
  $('btnTake').textContent = t('stopTake'); $('result').hidden = true; $('pad').classList.add('live');
  $('btnCal').disabled = true;
  $('pad').focus({ preventScroll: true });
}
function trainBeat(when, info) {
  if (info.click) T.clickLog.push(when);
  if (info.count) return;
  const bar = info.bar - Eng.takeStartBar;
  if (bar >= T.endBar) { if (!T.ending) { T.ending = true; const delay = Math.max(0, (when - Eng.ctx.currentTime) * 1000 + 250); setTimeout(() => { if (T.running && T.ending) finishTake(false); }, delay); } return; }
  T.beatLog.push({ when, bar, inBar: info.beatInBar, click: info.click, idx: T.beatLog.length });
}
// a hit at audio clock time tc, matched to the nearest beat; one hit per beat, the closest one wins
function scoreHit(tc, win) {
  let best = null;
  for (const b of T.beatLog) { const d = tc - b.when; if (!best || Math.abs(d) < Math.abs(best.d)) best = { d, b }; }
  if (!best) return;
  const bl = T.beatLog, bd = bl.length > 1 ? bl[1].when - bl[0].when : 60 / T.bpm;
  if (Math.abs(best.d) > win * bd) return;
  const silent = !T.beatLog.some((x) => x.bar === best.b.bar && x.click);
  const h = { t: tc, err: best.d, bar: best.b.bar, inBar: best.b.inBar, when: best.b.when, silent, beat: best.b.idx };
  const prev = T.byBeat.get(h.beat);
  if (prev && Math.abs(prev.err) <= Math.abs(h.err)) return;
  T.byBeat.set(h.beat, h);
  if (prev) T.hits.splice(T.hits.indexOf(prev), 1);
  T.hits.push(h);
}
function registerTap(e) {
  if (!T.running || T.input === 'mic' || T.mode === 'micCal') return;
  e.preventDefault();
  scoreHit(eventCtxTime(e) - Eng.outLat() - (T.mode === 'cal' ? 0 : T.cal), 0.45);
}
Mic.onHit = (tDet, peak) => {
  if (!T.running) return;
  if (T.mode === 'micCal') { T.micDet.push({ t: tDet, peak }); return; }
  const tc = tDet - Mic.lat;
  // the phone also hears its own click: a quiet onset right where the click lands is the click, not a hit
  if (Mic.clickPeak && peak < Mic.clickPeak * 3) { for (const c of T.clickLog) if (Math.abs(tc - c) < 0.025) return; }
  scoreHit(tc, 0.22);
};
$('pad').addEventListener('pointerdown', registerTap);
document.addEventListener('keydown', (e) => { if (App.view === 'vTrain' && T.running && !e.repeat && !e.metaKey && !e.ctrlKey) registerTap(e); });
$('btnTake').addEventListener('click', () => startTake('take'));
$('btnCal').addEventListener('click', () => { if (!T.running) startTake('cal'); });

function stats(xs) { const n = xs.length; if (!n) return { mean: 0, sd: 0, rms: 0 }; const m = xs.reduce((a, b) => a + b, 0) / n; const sd = Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / n); const rms = Math.sqrt(xs.reduce((a, b) => a + b * b, 0) / n); return { mean: m, sd, rms }; }
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[s.length >> 1] : 0; };
async function finishTake(aborted) {
  const mode = T.mode;
  T.running = false; T.ending = false; Eng.stop(); Eng.clickMask = null; Eng.onBeatAt = playBeat;
  if (T.keepBuf !== undefined) { Eng.buf = T.keepBuf; Eng.duration = T.keepDur; Eng.segSong = T.keepSeg || 0; Eng.loop = T.keepLoop || null; T.keepBuf = undefined; }
  Eng.rate = T.keepRate || Eng.rate; Eng.countIn = T.keepCount ?? Eng.countIn; Eng.voiceOn = T.keepVoice ?? Eng.voiceOn;
  if (App.song && App.song.map) { Eng.grid = gridFromMap(App.song.map); Eng.sections = App.song.map.sections; }
  $('btnTake').textContent = t('start'); $('pad').classList.remove('live'); $('btnCal').disabled = false; padIdle();
  const hits = T.hits;
  if (mode === 'micCal') {
    // each click the phone played, matched to the first sound the mic heard after it
    const ds = [], ps = [];
    for (const c of T.clickLog) { const m = T.micDet.find((x) => x.t - c > -0.005 && x.t - c < 0.35); if (m) { ds.push(m.t - c); ps.push(m.peak); } }
    const afterCal = T.afterCal; T.afterCal = false;
    if (ds.length < 6 || aborted) { if (!aborted) toast(t('micCalFail'), 4500); return; }
    Mic.lat = median(ds); Mic.clickPeak = median(ps);
    await Store.set('micLat', Mic.lat); await Store.set('micClick', Mic.clickPeak);
    toast(t('micCalDone', { ms: Math.round(Mic.lat * 1000) }), 3000);
    if (afterCal) setTimeout(() => { if (!T.running) startTake('take'); }, 1200);
    return;
  }
  if (mode === 'cal') {
    if (hits.length < 8) { toast(t('calFew')); return; }
    T.cal = median(hits.map((h) => h.err));
    await Store.set('cal', T.cal); toast(t('calDone', { ms: Math.abs(Math.round(T.cal * 1000)), dir: t(T.cal > 0 ? 'after' : 'before') }), 4000);
    return;
  }
  if (hits.length < 8) { if (!aborted) toast(t('fewHits')); return; }
  hits.sort((a, b) => a.t - b.t);
  const all = stats(hits.map((h) => h.err * 1000));
  // tempo drift in silent runs: slope of the error against time
  const runs = []; let cur = [];
  for (const h of hits) { if (h.silent) cur.push(h); else { if (cur.length >= 4) runs.push(cur); cur = []; } }
  if (cur.length >= 4) runs.push(cur);
  let drift = null;
  if (runs.length) {
    const ds = runs.map((r) => { const xs = r.map((h) => h.when), ys = r.map((h) => h.err); const mx = xs.reduce((a, b) => a + b, 0) / xs.length, my = ys.reduce((a, b) => a + b, 0) / ys.length; let num = 0, den = 0; for (let i = 0; i < xs.length; i++) { num += (xs[i] - mx) * (ys[i] - my); den += (xs[i] - mx) ** 2; } return den ? num / den : 0; });
    drift = -100 * ds.reduce((a, b) => a + b, 0) / ds.length; // + means you sped up
  }
  const score = Math.round(100 * Math.exp(-all.rms / 40));
  const take = { ts: Date.now(), day: todayKey(), level: T.level, bpm: T.bpm, score, bias: Math.round(all.mean), spread: Math.round(all.sd), drift: drift == null ? null : +drift.toFixed(2), hits: hits.length, input: T.input, song: T.withSong && App.song ? App.song.title : null };
  const hist = await Store.get('takes', []); hist.push(take); await Store.set('takes', hist);
  T.last = take;
  renderResult(hist);
  drawHistory();
  $('result').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}
function renderResult(hist) {
  const take = T.last; if (!take) return;
  $('result').hidden = false;
  $('scBig').textContent = take.score;
  $('scHead').textContent = t('takeHead', { lv: t('lv' + take.level), bpm: take.bpm });
  const days = dayScores(hist, take.level), today = days[days.length - 1], before = days[days.length - 2];
  $('scSub').textContent = before && today && today.day === todayKey() ? t('todayVs', { a: today.v, b: before.v, pct: `${today.v >= before.v ? '+' : ''}${((today.v - before.v) / Math.max(1, before.v) * 100).toFixed(0)}%` }) : t('hitsScored', { n: take.hits });
  $('fBias').textContent = Math.abs(take.bias); $('fBiasL').textContent = t(take.bias < 0 ? 'msEarlyAvg' : 'msLateAvg');
  $('fSpread').textContent = take.spread;
  $('fDrift').textContent = take.drift == null ? '–' : `${take.drift > 0 ? '+' : ''}${take.drift.toFixed(1)}%`;
  $('fDriftL').textContent = t(take.drift == null ? 'noSilent' : take.drift > 0 ? 'faster' : 'slower');
}
function dayScores(hist, level) { const by = new Map(); for (const x of hist) if (x.level === level) by.set(x.day, Math.max(by.get(x.day) || 0, x.score)); return [...by.entries()].sort((a, b) => a[0] < b[0] ? -1 : 1).map(([day, v]) => ({ day, v })); }
async function drawHistory() {
  const cv = $('hist'); if (!cv.offsetParent) return;
  const { w, h, d } = sizeCanvas(cv), g = cv.getContext('2d'); g.clearRect(0, 0, w, h);
  const hist = await Store.get('takes', []), pts = dayScores(hist, T.level).slice(-30);
  const ink = css('--ink'), dim = css('--ink3');
  g.font = `${12 * d}px Inter, sans-serif`; g.fillStyle = dim;
  if (!pts.length) { g.textAlign = 'center'; g.fillText(t('histEmpty'), w / 2, h / 2); $('histNote').textContent = ''; return; }
  const pad = 22 * d, x = (i) => pad + (pts.length === 1 ? (w - 2 * pad) / 2 : i / (pts.length - 1) * (w - 2 * pad)), y = (v) => h - pad - v / 100 * (h - 2 * pad);
  g.strokeStyle = dim; g.globalAlpha = 0.3; for (const v of [0, 50, 100]) { g.beginPath(); g.moveTo(pad, y(v)); g.lineTo(w - pad, y(v)); g.stroke(); } g.globalAlpha = 1;
  g.textAlign = 'left'; g.fillText('100', 0, y(100) + 4 * d); g.fillText('50', 0, y(50) + 4 * d);
  g.strokeStyle = '#ff4a2b'; g.lineWidth = 3 * d; g.lineJoin = 'round'; g.beginPath(); pts.forEach((p, i) => i ? g.lineTo(x(i), y(p.v)) : g.moveTo(x(i), y(p.v))); g.stroke();
  g.fillStyle = '#ff4a2b'; pts.forEach((p, i) => { g.beginPath(); g.arc(x(i), y(p.v), 4 * d, 0, 6.283); g.fill(); });
  g.fillStyle = ink; g.textAlign = 'center'; const last = pts[pts.length - 1]; g.fillText(String(last.v), x(pts.length - 1), y(last.v) - 10 * d);
  $('histNote').textContent = t('daysNote', { n: pts.length, d: t(pts.length === 1 ? 'day1' : 'dayN'), l: T.level + 1 });
}
// live hit dots: left early, right late, newest at the top
function drawPad() {
  const cv = $('padCv'); if (!cv.offsetParent) return;
  const { w, h, d } = sizeCanvas(cv), g = cv.getContext('2d'); g.clearRect(0, 0, w, h);
  const cx = w / 2, range = 0.1, xs = (err) => cx + clamp(err / range, -1, 1) * (w / 2 - 20 * d);
  g.fillStyle = 'rgba(127,212,143,.12)'; g.fillRect(xs(-0.015), 44 * d, xs(0.015) - xs(-0.015), h - 74 * d);
  g.strokeStyle = css('--ink3'); g.globalAlpha = 0.5; g.setLineDash([4 * d, 6 * d]); for (const v of [-0.05, 0.05]) { g.beginPath(); g.moveTo(xs(v), 0); g.lineTo(xs(v), h); g.stroke(); } g.setLineDash([]); g.globalAlpha = 1;
  const now = Eng.ctx ? Eng.ctx.currentTime - Eng.outLat() : 0;
  let pulse = 0; if (T.running && T.clickLog) for (const c of T.clickLog) { const a = now - c; if (a >= 0 && a < 0.2) pulse = Math.max(pulse, 1 - a / 0.2); }
  g.fillStyle = pulse ? '#ff4a2b' : css('--ink'); g.globalAlpha = 0.5 + 0.5 * pulse; g.fillRect(cx - (2 + 4 * pulse) * d, 44 * d, (4 + 8 * pulse) * d, h - 74 * d); g.globalAlpha = 1;
  const hits = [...(T.hits || [])].sort((a, b) => a.t - b.t), top = 52 * d, rowH = 9 * d;
  for (let i = hits.length - 1, k = 0; i >= 0 && k < (h - top - 24 * d) / rowH; i--, k++) {
    const hh = hits[i], age = now - hh.t;
    g.globalAlpha = Math.max(0.15, 1 - k / ((h - top) / rowH));
    g.fillStyle = hh.silent ? css('--cool') : '#ff4a2b';
    const r = (k === 0 && age < 0.25 ? 10 + 10 * (1 - age / 0.25) : 7) * d;
    g.beginPath(); g.arc(xs(hh.err), top + k * rowH, r, 0, 6.283); g.fill();
  }
  g.globalAlpha = 1;
  if (T.running && hits.length && T.mode !== 'micCal') { const last = hits[hits.length - 1]; g.fillStyle = css('--ink'); g.font = `700 ${18 * d}px Archivo, sans-serif`; g.textAlign = 'center'; const ms = Math.round(last.err * 1000); g.fillText(ms === 0 ? t('onIt') : t(ms < 0 ? 'msEarly' : 'msLate', { ms: Math.abs(ms) }), cx, h - 30 * d); }
  if (T.input === 'mic') $('meterI').style.height = Math.round(clamp(Math.log10(1 + 60 * Mic.level) / Math.log10(61), 0, 1) * 100) + '%';
}
function trainFrame() { requestAnimationFrame(trainFrame); if (App.view === 'vTrain') drawPad(); }

// ---------------- first-run walkthrough: plays the song and points at each control ----------------
const Tour = {
  on: false, step: -1, el: null, raf: 0, timers: [],
  steps() {
    return [
      { el: () => document.querySelector('.stage'), k: 'tour1', ms: 3400 },
      { el: () => $('chips'), k: 'tour2', ms: 3400, act: () => { const i = Tour.loopIdx; if (i != null && $('chips').children[i]) { $('chips').children[i].click(); if ($('btnLoop').getAttribute('aria-pressed') !== 'true') $('btnLoop').click(); } } },
      { el: () => $('rTempo').closest('.card'), k: 'tour3', ms: 3400, act: () => slideTo('rTempo', 80, 900) },
      { el: () => $('rSong').closest('.card'), k: Eng.sep ? 'tour4' : 'tour4b', ms: 3400, act: () => { if (Eng.sep) slideTo('rDrums', 0, 900); else slideTo('rSong', 45, 900); slideTo('rClick', 100, 900); } },
      { el: () => document.querySelector('nav.tabs [data-v=vTrain]'), k: 'tour5', ms: 3000 },
    ];
  },
  async intro() {
    $('tour').hidden = false; $('tIntro').hidden = false; $('tRing').hidden = true; $('tBub').hidden = true;
    $('tIntroTxt').textContent = t('tourIntro');
  },
  async run() {
    await Eng.init(); Eng.unlock(); applyGains();
    show('vPlay');
    $('tour').hidden = false; $('tIntro').hidden = true; $('tRing').hidden = false; $('tBub').hidden = false;
    this.on = true; this.step = -1;
    this.el = document.querySelector('.stage'); $('tStep').textContent = ''; $('tTxt').textContent = t('loading');
    this.raf = requestAnimationFrame(() => this.place());
    const t0 = performance.now();
    while (!(App.secTimes && App.peaks && Eng.grid && App.song && App.buf) && performance.now() - t0 < 30000) { if (!this.on) return; await new Promise((r) => setTimeout(r, 120)); if (!App.song && !App.opening) openLast(); }
    if (!this.on) return;
    if (!App.secTimes) { this.end(); return; }
    this.keep = { rate: +$('rTempo').value, song: +$('rSong').value, drums: +$('rDrums').value, click: +$('rClick').value };
    const ts = App.secTimes; let i = ts.findIndex((x) => /Chorus|Refrain/.test(x.label)); if (i < 0) i = Math.min(1, ts.length - 1);
    this.loopIdx = i;
    if (Eng.playing) Eng.stop();
    Eng.clickMask = null; Eng.takeStartBar = 0; Eng.onBeatAt = playBeat;
    Eng.play(ts[i].t0); setPlayIcon();
    const steps = this.steps(), total = steps.reduce((a, b) => a + b.ms, 0); let at = 0;
    $('tProg').style.transition = 'none'; $('tProg').style.width = '0';
    requestAnimationFrame(() => { $('tProg').style.transition = `width ${total}ms linear`; $('tProg').style.width = '100%'; });
    steps.forEach((st, n) => { this.timers.push(setTimeout(() => this.go(n, st), at)); at += st.ms; });
    this.timers.push(setTimeout(() => this.end(true), at));
  },
  go(n, st) {
    if (!this.on) return;
    this.step = n; this.el = st.el();
    if (this.el && this.el.closest('main')) this.el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    $('tStep').textContent = `${n + 1} / 5`; $('tTxt').textContent = t(st.k);
    if (st.act) setTimeout(() => { if (this.on) st.act(); }, 500);
  },
  place() {
    if (!this.on) return;
    this.raf = requestAnimationFrame(() => this.place());
    const el = this.el; if (!el) return;
    const r = el.getBoundingClientRect(), pad = 6, ring = $('tRing'), bub = $('tBub');
    Object.assign(ring.style, { left: r.left - pad + 'px', top: r.top - pad + 'px', width: r.width + 2 * pad + 'px', height: r.height + 2 * pad + 'px' });
    const bh = bub.offsetHeight, vh = innerHeight, below = r.bottom + pad + 14;
    bub.style.top = (below + bh < vh - 90 ? below : Math.max(12, r.top - pad - 14 - bh)) + 'px';
  },
  end(done) {
    if (!this.on && $('tour').hidden) return;
    this.on = false; this.timers.forEach(clearTimeout); this.timers = []; cancelAnimationFrame(this.raf);
    const k = this.keep; this.keep = null;
    const finish = () => {
      if (Eng.playing) { Eng.stop(); setPlayIcon(); }
      if ($('btnLoop').getAttribute('aria-pressed') === 'true') $('btnLoop').click();
      if (k) { setRange('rTempo', k.rate); setRange('rSong', k.song); setRange('rDrums', k.drums); setRange('rClick', k.click); }
      if (App.secTimes) { Eng.seek(0); App.selSec = null; renderChips(); showPosition(0); }
      $('tour').hidden = true; $('main').scrollTop = 0;
      Store.set('toured', true);
      if (isIOS && !standalone()) setTimeout(() => toast(t('installIos'), 7000), 400);
    };
    if (done) { this.el = null; $('tRing').style.boxShadow = '0 0 0 9999px rgb(5 4 4/.72)'; $('tStep').textContent = ''; $('tTxt').textContent = t('tourDone'); const b = $('tBub'); b.style.top = (innerHeight / 2 - b.offsetHeight / 2) + 'px'; setTimeout(() => { $('tRing').style.boxShadow = ''; finish(); }, 1600); }
    else finish();
  },
};
function slideTo(id, to, ms) {
  const r = $(id), from = +r.value, t0 = performance.now();
  const stp = () => { const f = Math.min(1, (performance.now() - t0) / ms), v = Math.round(from + (to - from) * f); r.value = v; fillRange(r); if (id !== 'rTempo') r.dispatchEvent(new Event('input')); if (f < 1) requestAnimationFrame(stp); else r.dispatchEvent(new Event('input')); };
  requestAnimationFrame(stp);
}
$('tGo').addEventListener('click', () => Tour.run());
$('tSkip').addEventListener('click', () => Tour.end(false));
$('btnHelp').addEventListener('click', () => { if (T.running) finishTake(true); Tour.run(); });

// ---------------- navigation, language, install, start-up ----------------
function show(v) {
  App.view = v;
  for (const s of document.querySelectorAll('.view')) s.classList.toggle('on', s.id === v);
  for (const b of document.querySelectorAll('nav.tabs button')) b.setAttribute('aria-current', b.dataset.v === v ? 'page' : 'false');
  $('main').scrollTop = 0;
  setHeader();
  if (v === 'vPlay') { App.overDirty = true; if (!App.song) openLast(); else if (!Eng.playing && App.secTimes) showPosition(Eng.segSong); }
  if (v === 'vTrain') { requestAnimationFrame(drawHistory); setWith(T.withSong ? 1 : 0); updateWith(); }
  if (v !== 'vTrain' && !T.running && Mic.stream) { Mic.stop(); T.input = 'tap'; setIn('tap'); padIdle(); }
  try { history.replaceState(null, '', '#' + (v === 'vSongs' ? 'songs' : v === 'vPlay' ? 'play' : 'train')); } catch (e) {}
}
document.querySelector('nav.tabs').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) show(b.dataset.v); });
window.addEventListener('resize', () => { App.overDirty = true; drawHistory(); });

function relabel() {
  applyI18n();
  $('btnLang').textContent = t('lang');
  renderLibrary(); renderChips(); renderLevels(); updateOpts(); setPlayIcon(); updateWith(); padIdle(); setHeader(); installUI();
  if (App.song && App.song.map) { mapInfo(); if ($('sheet').classList.contains('on')) renderSecRows(); }
  if (!Eng.playing) { if (App.secTimes) showPosition(Eng.segSong); else setIdle(App.idle); }
  $('btnTake').textContent = t(T.running ? 'stopTake' : 'start');
  Store.get('takes', []).then((h) => { if (!$('result').hidden) renderResult(h); drawHistory(); });
}
$('btnLang').addEventListener('click', () => { LANG = LANG === 'es' ? 'en' : 'es'; try { localStorage.setItem('bandhub:lang', JSON.stringify(LANG)); } catch (e) {} relabel(); });

const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
let installEvt = null;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; installUI(); });
window.addEventListener('appinstalled', () => { installEvt = null; Store.set('installHide', true); installUI(); });
async function installUI() {
  const hide = await Store.get('installHide', false);
  const ios = isIOS && !standalone() && window.top === window;
  $('install').hidden = hide || standalone() || (!installEvt && !ios);
  $('installTxt').textContent = installEvt ? t('offline') : t('installIos');
  $('btnInstall').hidden = !installEvt;
}
$('btnInstall').addEventListener('click', async () => { if (!installEvt) return; installEvt.prompt(); try { await installEvt.userChoice; } catch (e) {} installEvt = null; installUI(); });
$('btnInstallX').addEventListener('click', () => { Store.set('installHide', true); $('install').hidden = true; });

function registerSW() {
  if (!('serviceWorker' in navigator) || window.top !== window) return;
  if (!(location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) return;
  navigator.serviceWorker.register('sw.js').then((reg) => {
    reg.addEventListener('updatefound', () => { const nw = reg.installing; nw && nw.addEventListener('statechange', () => { if (nw.state === 'installed' && navigator.serviceWorker.controller) toast(t('updated'), 4000); }); });
  }).catch((e) => console.warn('sw', e));
}

(async function boot() {
  applyI18n(); $('btnLang').textContent = t('lang');
  try { JAM = await (await fetch('jam.json')).json(); } catch (e) { JAM = []; }
  const rate = await Store.get('rate', 100); $('rTempo').value = rate; fillRange($('rTempo')); Eng.rate = rate / 100;
  const sv = await Store.get('song', 90), cv = await Store.get('click', 80); $('rSong').value = sv; $('rClick').value = cv; $('vSong').textContent = sv + '%'; $('vClick').textContent = cv + '%'; fillRange($('rSong')); fillRange($('rClick')); fillRange($('rDrums'));
  Eng.countIn = await Store.get('count', 1); Eng.voiceOn = await Store.get('voice', true); Eng.clickMode = await Store.get('clickMode', 1);
  T.level = await Store.get('level', 0); T.cal = await Store.get('cal', 0); T.bars = await Store.get('tlen', 32);
  Mic.lat = await Store.get('micLat', null); Mic.clickPeak = await Store.get('micClick', 0);
  const tb = await Store.get('tbpm', 100); $('rBpm').value = tb; fillRange($('rBpm')); $('vBpm').textContent = tb + ' BPM';
  renderLevels(); setLen(T.bars); setIn('tap'); padIdle(); updateOpts(); setPlayIcon(); updateTempoLabel();
  setPlayEnabled(false); buildDots(4); setIdle('nothing');
  await renderLibrary();
  installUI();
  const h = location.hash.replace('#', '');
  show(h === 'train' ? 'vTrain' : h === 'songs' ? 'vSongs' : 'vPlay');
  if (!(await Store.get('toured', false))) Tour.intro();
  requestAnimationFrame(frame); requestAnimationFrame(trainFrame);
  // first touch anywhere starts the audio engine (browsers need a tap before sound)
  const first = async () => { await Eng.init(); Eng.unlock(); applyGains(); };
  document.addEventListener('pointerdown', first, { once: true, capture: true });
  document.addEventListener('keydown', first, { once: true, capture: true });
  $('splash').classList.add('off'); setTimeout(() => $('splash').remove(), 400);
  registerSW();
  window.BandApp = { Eng, App, T, Mic, Store, Work, Tour, show, openSong, demoRecord, addFile, finishTake, startTake, relabel };
})();
}
