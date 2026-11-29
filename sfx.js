// Original chiptune sound effects, synthesised live with Web Audio (no audio files, nothing to license).
// iPad Safari only allows sound after a tap, so call unlock() from a tap handler.
let ctx = null, master = null, comp = null;
let volume = 0.7, enabled = true;
let lastLoud = 0;

function ensure() {
  if (ctx) return ctx;
  const AC = window.AudioContext || window.webkitAudioContext; if (!AC) return null;
  ctx = new AC();
  comp = ctx.createDynamicsCompressor();            // keeps stacked sounds from clipping
  comp.threshold.value = -16; comp.ratio.value = 6; comp.attack.value = 0.003; comp.release.value = 0.15;
  master = ctx.createGain(); master.gain.value = volume;
  master.connect(comp); comp.connect(ctx.destination);
  return ctx;
}
export function unlock() {
  const c = ensure(); if (!c) return;
  if (c.state === 'suspended') c.resume();
  // play one silent sample: required by older iOS versions
  const b = c.createBuffer(1, 1, 22050), s = c.createBufferSource(); s.buffer = b; s.connect(c.destination); s.start(0);
}
export function setVolume(v) { volume = Math.max(0, Math.min(1, +v)); if (master) master.gain.value = volume; }
export function setEnabled(on) { enabled = !!on; }
export function isEnabled() { return enabled; }

function tone({ type = 'square', f0, f1 = f0, t = 0, dur = 0.1, vol = 0.3, slide = 'exp' }) {
  const c = ctx, now = c.currentTime + t;
  const o = c.createOscillator(), g = c.createGain();
  o.type = type; o.frequency.setValueAtTime(f0, now);
  if (f1 !== f0) (slide === 'lin' ? o.frequency.linearRampToValueAtTime(f1, now + dur) : o.frequency.exponentialRampToValueAtTime(Math.max(20, f1), now + dur));
  g.gain.setValueAtTime(0.0001, now); g.gain.exponentialRampToValueAtTime(vol, now + 0.006); g.gain.exponentialRampToValueAtTime(0.0001, now + dur);
  o.connect(g); g.connect(master); o.start(now); o.stop(now + dur + 0.02);
}
let noiseBuf = null;
function noise({ t = 0, dur = 0.3, vol = 0.3, f0 = 3000, f1 = 300, q = 0.8 }) {
  const c = ctx, now = c.currentTime + t;
  if (!noiseBuf) { noiseBuf = c.createBuffer(1, c.sampleRate, c.sampleRate); const d = noiseBuf.getChannelData(0); let v = 0; for (let i = 0; i < d.length; i++) { if (i % 3 === 0) v = Math.random() * 2 - 1; d[i] = v; } }
  const s = c.createBufferSource(), f = c.createBiquadFilter(), g = c.createGain();
  s.buffer = noiseBuf; f.type = 'lowpass'; f.Q.value = q;
  f.frequency.setValueAtTime(f0, now); f.frequency.exponentialRampToValueAtTime(Math.max(40, f1), now + dur);
  g.gain.setValueAtTime(vol, now); g.gain.exponentialRampToValueAtTime(0.0001, now + dur);
  s.connect(f); f.connect(g); g.connect(master); s.start(now); s.stop(now + dur + 0.02);
}
const arp = (notes, step, opt = {}) => notes.forEach((f, i) => tone({ f0: f, dur: step * 1.6, t: (opt.t || 0) + i * step, vol: opt.vol ?? 0.22, type: opt.type || 'square' }));
const N = (semi) => 440 * Math.pow(2, (semi - 9) / 12);   // semitones from C4-ish

const SOUNDS = {
  ui: () => tone({ f0: 1200, f1: 1600, dur: 0.05, vol: 0.12 }),
  play: () => { tone({ f0: 300, f1: 90, dur: 0.12, vol: 0.35, type: 'triangle' }); noise({ dur: 0.08, vol: 0.18, f0: 5000, f1: 800 }); },
  turn: () => tone({ f0: N(19), f1: N(24), dur: 0.07, vol: 0.1, type: 'triangle' }),
  skip: () => { tone({ f0: 900, f1: 200, dur: 0.25, vol: 0.28 }); tone({ f0: 180, dur: 0.12, t: 0.22, vol: 0.3 }); },
  draw2: () => { arp([N(12), N(16)], 0.08, { vol: 0.2 }); tone({ f0: 220, f1: 60, dur: 0.22, t: 0.2, vol: 0.32, type: 'triangle' }); noise({ t: 0.2, dur: 0.2, vol: 0.2, f0: 2000, f1: 200 }); },
  draw4: () => {
    arp([N(12), N(16), N(19), N(24)], 0.07, { vol: 0.18 });
    noise({ t: 0.3, dur: 0.7, vol: 0.45, f0: 4000, f1: 60, q: 1.2 });
    tone({ f0: 160, f1: 35, dur: 0.6, t: 0.3, vol: 0.45, type: 'sawtooth' });
  },
  reverse: () => { tone({ f0: 300, f1: 900, dur: 0.18, vol: 0.2 }); tone({ f0: 900, f1: 300, dur: 0.18, t: 0.18, vol: 0.2 }); },
  wild: () => arp([N(12), N(16), N(19), N(23), N(24), N(28)], 0.055, { vol: 0.16, type: 'triangle' }),
  uno: () => { arp([N(24), N(28), N(31)], 0.07, { vol: 0.2 }); tone({ f0: N(36), dur: 0.3, t: 0.22, vol: 0.2 }); },
  win: () => {
    const mel = [N(12), N(16), N(19), N(24), N(19), N(24), N(28), N(31)];
    mel.forEach((f, i) => tone({ f0: f, dur: 0.16, t: i * 0.12, vol: 0.2 }));
    tone({ f0: N(36), dur: 0.7, t: mel.length * 0.12, vol: 0.22, type: 'triangle' });
    [1.4, 1.9, 2.3].forEach(t => noise({ t, dur: 0.5, vol: 0.25, f0: 6000, f1: 300 }));
  },
  tick: () => tone({ f0: 1800, dur: 0.025, vol: 0.1, type: 'square' }),
  warn: () => { for (let k = 0; k < 3; k++) tone({ f0: 140, dur: 0.12, t: k * 0.16, vol: 0.3, type: 'square' }); },
  ok: () => arp([N(19), N(24)], 0.07, { vol: 0.14, type: 'triangle' }),
  tock: () => { tone({ f0: 1400, f1: 1300, dur: 0.06, vol: 0.18 }); tone({ f0: 700, dur: 0.05, vol: 0.1, t: 0.005 }); },
  timeout: () => { tone({ f0: 220, dur: 0.18, vol: 0.3, type: 'sawtooth' }); tone({ f0: 165, dur: 0.4, t: 0.2, vol: 0.32, type: 'sawtooth' }); },
  start: () => arp([N(12), N(19), N(24)], 0.09, { vol: 0.2 }),
};
const LOUD = new Set(['skip', 'draw2', 'draw4', 'reverse', 'wild', 'uno', 'win', 'timeout', 'start']);

export function play(name) {
  if (!enabled || !SOUNDS[name]) return;
  const c = ensure(); if (!c || c.state !== 'running') return;
  const now = performance.now();
  // don't pile loud effects on top of each other: a second loud one within 350 ms is played softer
  if (LOUD.has(name)) {
    if (now - lastLoud < 350) { master.gain.setTargetAtTime(volume * 0.55, c.currentTime, 0.01); master.gain.setTargetAtTime(volume, c.currentTime + 0.4, 0.1); }
    lastLoud = now;
  }
  try { SOUNDS[name](); } catch (e) { console.warn(e); }
}
