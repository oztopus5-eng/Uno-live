// Fair-play watchers (pure logic, no camera code – tested in tests/watch.test.mjs).
//
// PileWatcher – decides what a new, steady camera reading of the discard pile means:
//   'same'      the official top card (re-read, or a card put back after a take-back)
//   'putback'   a lifted card was put back – clears the take-back warning
//   'takeback'  the card UNDER the top card is showing again: the last card was lifted off the pile
//   'switch'    a different card replaced a card that was already confirmed (after a take-back, or a very
//               fast swap whose new card only fits the card underneath)
//   'back'      a face-down card – never a play
//   'play'      a new card on top: a play by the current player (the engine still checks it is legal)
//
// DrawWatcher – watches movement in the draw-pile area. A hand reaching in, staying a moment and leaving
// = one card taken from the deck. It returns a confidence; unsure draws make the player's count unsure.
// It only decides once the deck area looks like the deck again (a hand resting on the deck is "covered", not a draw).
//
// SuspicionGate – nothing is ever announced as cheating from one camera frame. A take-back / switch / illegal
// reading must be seen again and again, clearly, for a while. Weak or short-lived evidence ends as 'uncertain'
// (logged for the host to review) – never as an accusation on the table.
import { WILD_VALUES } from './cards.js';

export const sameCard = (a, b) => !!(a && b && a.value === b.value && (WILD_VALUES.includes(a.value) || a.color === b.color));

function quadCentre(q) { return q.reduce((s, p) => [s[0] + p[0] / 4, s[1] + p[1] / 4], [0, 0]); }
// similar position (normalised camera coords)? null = unknown
export function samePlace(a, b) {
  if (!a || !b) return null;
  const [ax, ay] = quadCentre(a), [bx, by] = quadCentre(b);
  const size = Math.hypot(a[0][0] - a[2][0], a[0][1] - a[2][1]) || 0.1;
  return Math.hypot(ax - bx, ay - by) / size < 0.25;
}
// would `card` have been a legal play on `under` (approximate: ignores a wild's chosen colour)
function fitsOn(card, under, underColor) {
  if (!under) return false;
  if (WILD_VALUES.includes(card.value)) return true;
  if (WILD_VALUES.includes(under.value)) return underColor ? card.color === underColor : false;
  return card.color === under.color || card.value === under.value;
}

export class PileWatcher {
  constructor({ swapWindowMs = 2500 } = {}) { this.swapWindowMs = swapWindowMs; this.reset(); }
  reset() { this.stack = []; this.lifted = null; }
  // the engine accepted `card` onto the pile (by: seat that played it, null for the starting card)
  // virtual: a ghost player's card – it isn't on the real pile, so the camera never sees it
  pushed(card, { quad = null, by = null, t = Date.now(), color = null, virtual = false } = {}) {
    this.stack.unshift({ card: { color: card.color, value: card.value }, quad, by, t, color, virtual });
    this.stack.length = Math.min(this.stack.length, 8);
    if (!virtual) this.lifted = null;
  }
  // keep in step with the engine after undo / redo / manual top-card changes / new rounds
  sync(discardHistory = [], activeColor = null) {
    const old = this.stack;
    let k = 0;
    this.stack = discardHistory.slice(0, 8).map((c) => {
      let j = old.findIndex((s, m) => m >= k && sameCard(s.card, c)); if (j < 0) j = -1; else k = j + 1;
      const o = j >= 0 ? old[j] : null;
      return { card: { color: c.color, value: c.value }, quad: o?.quad || null, by: o?.by ?? null, t: o?.t || 0, color: o?.color || null, virtual: !!o?.virtual };
    });
    if (this.stack[0] && activeColor) this.stack[0].color = activeColor;
    if (this.lifted && !sameCard(this.lifted.card, this.top?.card)) this.lifted = null;
  }
  // the camera only ever sees real cards
  get real() { return this.stack.filter(s => !s.virtual); }
  get top() { return this.real[0] || null; }
  get under() { return this.real[1] || null; }

  // reading: { card:{color,value} | null, back?:bool, quad?, t? } – only steady, confident readings
  // ctx: { current, isLegal(card) } from the game engine
  read(reading, ctx) {
    const t = reading.t || Date.now(), top = this.top, under = this.under;
    if (reading.back) return { action: 'back' };
    const card = reading.card;
    if (!card || card.value == null) return { action: 'unknown' };
    if (!top) return { action: 'play', card };
    if (sameCard(card, top.card)) {
      if (this.lifted) { const l = this.lifted; this.lifted = null; return { action: 'putback', player: l.by, card }; }
      return { action: 'same' };
    }
    // the card underneath the top card is showing again → the top card was picked back up
    if (under && sameCard(card, under.card) && top.by != null && !this.lifted) {
      const place = samePlace(reading.quad, under.quad);
      // an identical card could also be a genuine new play – the phone offers that as a choice
      const couldBePlay = !!ctx?.isLegal?.(card);
      if (place !== false || !couldBePlay) {
        this.lifted = { card: top.card, by: top.by, t };
        // placeKnown: the card under was seen at this very spot. Without that it can't be more than "unsure"
        return { action: 'takeback', player: top.by, original: top.card, couldBePlay, placeKnown: place === true };
      }
    }
    if (this.lifted) {
      const l = this.lifted;
      return { action: 'switch', player: l.by, original: l.card, card, why: 'lifted' };
    }
    // very fast replacement: the new card doesn't fit the top card but does fit the card under it,
    // i.e. it looks like the last card was swapped rather than played on
    const fast = t - top.t < this.swapWindowMs;
    if (fast && top.by != null && top.by !== ctx?.current && ctx?.isLegal && !ctx.isLegal(card) && fitsOn(card, under?.card, under?.color)) {
      return { action: 'switch', player: top.by, original: top.card, card, why: 'fast' };
    }
    return { action: 'play', card };
  }
  // a human resolved a take-back/switch warning
  clearLifted() { this.lifted = null; }
}

export class DrawWatcher {
  // thr: motion level (mean abs difference 0..255) that means "a hand is in the deck area"
  // settleMs: how long the area must be quiet before deciding; coverThr: how different from the empty deck the
  // area may still look once it is quiet (more = a hand is still resting on the deck, or the deck was moved)
  constructor(o = {}) {
    this.o = { thr: 6, startFrames: 2, settleFrames: 4, settleMs: 200, minMs: 250, maxMs: 6000, cooldownMs: 400, coverThr: 16, maxCoverMs: 5000, ...o };
    this.reset();
  }
  reset() { this.state = 'idle'; this.hot = 0; this.cold = 0; this.t0 = 0; this.tLast = 0; this.frames = 0; this.crossFrames = 0; this.peak = 0; this.coolUntil = 0; this.coveredSince = 0; }
  // motion: mean abs frame difference in the draw zone (0..255); other: same for the discard pile
  // base (optional): mean abs difference between the draw zone now and the zone when nobody touched it
  frame({ motion, other = 0, t = Date.now(), base = null }) {
    const o = this.o, hot = motion > o.thr;
    if (this.state === 'idle') {
      if (t < this.coolUntil) return null;
      this.hot = hot ? this.hot + 1 : 0;
      if (this.hot >= o.startFrames) { this.state = 'active'; this.t0 = t; this.tLast = t; this.frames = this.hot; this.crossFrames = 0; this.peak = motion; this.cold = 0; this.coveredSince = 0; this.coveredMs = 0; }
      return null;
    }
    // active: a hand is in the draw area
    this.frames++; this.peak = Math.max(this.peak, motion);
    if (other > o.thr) this.crossFrames++;
    if (hot) { this.cold = 0; this.tLast = t; this.coveredSince = 0; return this.tooLong(t); }
    if (++this.cold < o.settleFrames || t - this.tLast < o.settleMs) return this.tooLong(t);
    // quiet – but is the deck uncovered again? A hand resting on the deck is quiet too.
    if (base != null && base > o.coverThr) {
      if (!this.coveredSince) this.coveredSince = t;
      this.coveredMs = Math.max(this.coveredMs || 0, t - this.coveredSince);
      if (t - this.coveredSince < o.maxCoverMs) { this.state = 'covered'; return null; }
      // it never went back to looking like the deck: the deck was moved or tidied – not a draw anyone can be sure of
      this.end(t);
      return { kind: 'ignored', why: 'the deck area changed and stayed changed (deck moved?)', rebase: true };
    }
    const dur = (this.tLast || t) - this.t0, cross = this.crossFrames / Math.max(1, this.frames);
    this.end(t);
    if (dur < o.minMs) return { kind: 'ignored', dur, why: 'too quick – a brush past the deck' };
    if (dur > o.maxMs) return { kind: 'ignored', dur, why: 'too long – someone was shuffling or tidying' };
    // movement on the discard pile at the same time = a hand passing over, not a clear draw
    let conf = 1;
    if (cross > 0.5) conf *= 0.45; else if (cross > 0.2) conf *= 0.75;
    if (dur > 3000) conf *= 0.7;
    // the hand rested on the deck for a while: maybe it took a card, maybe it was just resting there
    if (this.coveredMs >= 1000) conf *= 0.6;
    return { kind: 'draw', dur, t0: this.t0, covered: this.coveredMs, conf: +conf.toFixed(2), sure: conf >= 0.7 };
  }
  tooLong(t) {
    if (t - this.t0 > this.o.maxMs * 1.5) { this.end(t); return { kind: 'ignored', why: 'movement never settled' }; }
    return null;
  }
  end(t) { this.state = 'idle'; this.hot = 0; this.cold = 0; this.coveredSince = 0; this.coolUntil = t + this.o.cooldownMs; }
  get busy() { return this.state !== 'idle'; }
}

// Collects evidence for one suspicious reading (take-back, switched card, illegal card) over time.
//   start(s)  s: { kind, card, conf, t, placeKnown }
//   see(reading)  every camera frame: { card, conf, t, hidden?, weak? } – the same card again adds evidence;
//                 the official top card showing again means it was a misread / a hand in the way: 'cancel'
//   → null (still collecting) | { status: 'confirm' | 'uncertain' | 'cancel', ...summary }
export class SuspicionGate {
  constructor(o = {}) { this.o = { holdMs: 1500, minReads: 4, minConf: 0.85, giveUpMs: 4500, ...o }; this.s = null; }
  get active() { return !!this.s; }
  start(s) {
    this.s = { ...s, t0: s.t, reads: 1, confs: [s.conf], lastSeen: s.t };
    return this.check(s.t);
  }
  see({ card, conf = 0, t = Date.now(), top = null, weak = false }) {
    const s = this.s; if (!s) return null;
    if (card && sameCard(card, s.card) && !weak) { s.reads++; s.confs.push(conf); s.lastSeen = t; }
    else if (card && top && sameCard(card, top) && !weak && conf >= 0.6) { return this.finish('cancel', t, 'the official top card is showing again'); }
    return this.check(t);
  }
  check(t) {
    const s = this.s, o = this.o; if (!s) return null;
    const age = t - s.t0, mean = s.confs.reduce((a, b) => a + b, 0) / s.confs.length, low = Math.min(...s.confs);
    const strong = s.reads >= o.minReads && mean >= o.minConf && low >= o.minConf - 0.15;
    if (age >= o.holdMs && strong && s.placeKnown !== false) return this.finish('confirm', t);
    if (age >= o.giveUpMs) {
      // a couple of fair sightings: worth a look by the host. Hardly anything: a misread, not an event at all.
      if (s.reads < 2 || mean < 0.6) return this.finish('cancel', t, 'never seen clearly – a misread or a hand in the way');
      return this.finish('uncertain', t, !strong ? 'the camera never saw it clearly enough' : 'the camera could not tell where the card came from');
    }
    return null;
  }
  finish(status, t, why = '') {
    const s = this.s; this.s = null;
    const mean = s.confs.reduce((a, b) => a + b, 0) / s.confs.length;
    return { status, why, kind: s.kind, card: s.card, d: s.d, reads: s.reads, conf: +mean.toFixed(2), ms: t - s.t0 };
  }
  cancel() { this.s = null; }
}
