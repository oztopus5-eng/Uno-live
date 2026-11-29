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
        return { action: 'takeback', player: top.by, original: top.card, couldBePlay };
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
  constructor(o = {}) {
    this.o = { thr: 6, startFrames: 2, settleFrames: 4, minMs: 250, maxMs: 6000, cooldownMs: 400, ...o };
    this.reset();
  }
  reset() { this.state = 'idle'; this.hot = 0; this.cold = 0; this.t0 = 0; this.tLast = 0; this.frames = 0; this.crossFrames = 0; this.peak = 0; this.coolUntil = 0; }
  // motion: mean abs frame difference in the draw zone (0..255); other: same for the discard zone
  frame({ motion, other = 0, t = Date.now() }) {
    const o = this.o, hot = motion > o.thr;
    if (this.state === 'idle') {
      if (t < this.coolUntil) return null;
      this.hot = hot ? this.hot + 1 : 0;
      if (this.hot >= o.startFrames) { this.state = 'active'; this.t0 = t; this.frames = this.hot; this.crossFrames = 0; this.peak = motion; this.cold = 0; }
      return null;
    }
    // active: a hand is in the draw area
    this.frames++; this.peak = Math.max(this.peak, motion);
    if (other > o.thr) this.crossFrames++;
    if (hot) { this.cold = 0; this.tLast = t; }
    else if (++this.cold >= o.settleFrames) {
      const dur = (this.tLast || t) - this.t0, cross = this.crossFrames / Math.max(1, this.frames);
      this.state = 'idle'; this.hot = 0; this.coolUntil = t + o.cooldownMs;
      if (dur < o.minMs || dur > o.maxMs) return { kind: 'ignored', dur, why: dur < o.minMs ? 'too quick – a brush past the deck' : 'too long – someone was shuffling or tidying' };
      // movement in the discard area at the same time = a hand passing over, not a clear draw
      let conf = 1;
      if (cross > 0.5) conf *= 0.45; else if (cross > 0.2) conf *= 0.75;
      if (dur > 3000) conf *= 0.7;
      return { kind: 'draw', dur, conf: +conf.toFixed(2), sure: conf >= 0.7 };
    }
    if (t - this.t0 > o.maxMs * 1.5) { this.state = 'idle'; this.hot = 0; this.coolUntil = t + o.cooldownMs; return { kind: 'ignored', why: 'movement never settled' }; }
    return null;
  }
}
