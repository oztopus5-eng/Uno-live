// node tests/watch.test.mjs – card switching / take-backs on the pile, and draw-pile watching
import { PileWatcher, DrawWatcher } from '../watch.js';
import { Game } from '../game.js';
import assert from 'node:assert/strict';

const R = (v) => ({ color: 'red', value: String(v) }), B = (v) => ({ color: 'blue', value: String(v) }), Y = (v) => ({ color: 'yellow', value: String(v) });
const Q = (x, y) => [[x - .05, y - .08], [x + .05, y - .08], [x + .05, y + .08], [x - .05, y + .08]];
const ctx = (g) => ({ current: g.state.current, isLegal: (c) => g.isLegal(c) });
let n = 0; const t = (name, fn) => { fn(); n++; };

// play a camera card through the engine + watcher the way phone.js does
function camPlay(g, w, card, quad, t0) {
  const d = w.read({ card, quad, t: t0 }, ctx(g));
  if (d.action === 'play') { const by = g.state.status === 'awaiting_start_card' ? null : g.state.current; g.play(card, 'camera'); w.pushed(card, { quad, by, t: t0 }); }
  return d;
}

t('normal plays, re-reads and a put-back', () => {
  const g = new Game(['A', 'B', 'C']), w = new PileWatcher();
  assert.equal(camPlay(g, w, R(5), Q(.5, .5), 0).action, 'play');
  assert.equal(camPlay(g, w, R(7), Q(.52, .5), 10000).action, 'play');
  assert.equal(w.read({ card: R(7), quad: Q(.52, .5), t: 11000 }, ctx(g)).action, 'same');
  assert.equal(g.state.current, 1);
});

t('A lifts their confirmed card after B\'s turn begins, then puts it back', () => {
  const g = new Game(['A', 'B', 'C']), w = new PileWatcher();
  camPlay(g, w, R(5), Q(.5, .5), 0); camPlay(g, w, R(7), Q(.55, .5), 10000);
  const d = w.read({ card: R(5), quad: Q(.5, .5), t: 13000 }, ctx(g));
  assert.equal(d.action, 'takeback'); assert.equal(d.player, 0); assert.deepEqual(d.original, R(7));
  assert.equal(w.read({ card: R(7), quad: Q(.55, .5), t: 14000 }, ctx(g)).action, 'putback');
  assert.equal(g.state.players[0].cards, 6, 'confirmed play untouched');
});

t('A lifts their card and swaps in a different one → switch (not a play by B)', () => {
  const g = new Game(['A', 'B', 'C']), w = new PileWatcher();
  camPlay(g, w, R(5), Q(.5, .5), 0); camPlay(g, w, R(7), Q(.55, .5), 10000);
  w.read({ card: R(5), quad: Q(.5, .5), t: 13000 }, ctx(g));
  const d = w.read({ card: Y(5), quad: Q(.55, .5), t: 14000 }, ctx(g));
  assert.equal(d.action, 'switch'); assert.equal(d.player, 0); assert.deepEqual(d.card, Y(5)); assert.deepEqual(d.original, R(7));
  assert.equal(g.state.current, 1); assert.equal(g.state.players[1].cards, 7, "B didn't play");
});

t('very fast swap without the card underneath showing', () => {
  const g = new Game(['A', 'B', 'C']), w = new PileWatcher();
  camPlay(g, w, R(5), Q(.5, .5), 0); camPlay(g, w, R(7), Q(.5, .5), 10000);
  // 1.2 s later a Yellow 5 sits there: illegal on Red 7, but fits the Red 5 underneath
  const d = w.read({ card: Y(5), quad: Q(.5, .5), t: 11200 }, ctx(g));
  assert.equal(d.action, 'switch'); assert.equal(d.why, 'fast');
  // the same card played slowly by B is just an (illegal) play for the engine to flag
  assert.equal(w.read({ card: Y(5), quad: Q(.5, .5), t: 19000 }, ctx(g)).action, 'play');
});

t('B genuinely plays a card identical to the one under the top card', () => {
  const g = new Game(['A', 'B', 'C']), w = new PileWatcher();
  camPlay(g, w, R(5), Q(.5, .5), 0); camPlay(g, w, R(7), Q(.5, .5), 10000);
  // lands somewhere else → treated as a play
  assert.equal(w.read({ card: R(5), quad: Q(.7, .3), t: 15000 }, ctx(g)).action, 'play');
  // same place → reported as a take-back, but flagged as possibly a play so the host can choose
  const d = w.read({ card: R(5), quad: Q(.5, .5), t: 15000 }, ctx(g));
  assert.equal(d.action, 'takeback'); assert.equal(d.couldBePlay, true);
});

t('card backs are never plays; sync follows undo', () => {
  const g = new Game(['A', 'B']), w = new PileWatcher();
  camPlay(g, w, R(5), Q(.5, .5), 0);
  assert.equal(w.read({ back: true, t: 5 }, ctx(g)).action, 'back');
  camPlay(g, w, R(7), Q(.5, .5), 10000); g.undo(); w.sync(g.state.discard_history, g.state.active_color);
  assert.deepEqual(w.top.card, R(5)); assert.equal(w.read({ card: R(5), t: 20000 }, ctx(g)).action, 'same');
});

t('a ghost card is virtual: the camera still sees the real card underneath without a false take-back', () => {
  const g = new Game(['A', 'GHOST', 'C']), w = new PileWatcher();
  camPlay(g, w, R(5), Q(.5, .5), 0); camPlay(g, w, R(7), Q(.5, .5), 10000);   // A → ghost's turn
  g.play(R(9), 'ghost'); w.pushed(R(9), { by: 1, virtual: true, t: 12000 });
  assert.equal(w.read({ card: R(7), quad: Q(.5, .5), t: 13000 }, ctx(g)).action, 'same');
  assert.equal(camPlay(g, w, R(2), Q(.5, .5), 20000).action, 'play'); assert.equal(g.state.current, 0);
  w.sync(g.state.discard_history, g.state.active_color); assert.equal(w.stack[1].virtual, true, 'sync keeps the virtual flag');
});

t('draw watcher: a reach into the deck = 1 draw; brushes and crossings are not sure', () => {
  const dw = new DrawWatcher();
  const run = (frames) => { let out = null; frames.forEach(([m, o = 0], k) => { const r = dw.frame({ motion: m, other: o, t: k * 60 }); if (r) out = r; }); return out; };
  // still, hand in for ~0.6 s, still again
  let r = run([[1], [1], [20], [25], [30], [22], [18], [20], [15], [12], [20], [2], [1], [1], [1], [1], [1]]);
  assert.equal(r.kind, 'draw'); assert.equal(r.sure, true);
  dw.reset(); r = run([[1], [20], [20], [2], [1], [1], [1], [1]]);
  assert.equal(r.kind, 'ignored');
  dw.reset(); r = run([[1], [20, 30], [25, 30], [30, 30], [22, 30], [18, 30], [20, 30], [15, 30], [12, 30], [20, 30], [2], [1], [1], [1], [1]]);
  assert.equal(r.kind, 'draw'); assert.equal(r.sure, false, 'hand crossing over the pile');
});

t('draws feed the engine: penalty pick-ups absorbed, own draw counted', () => {
  const g = new Game(['A', 'B', 'C'], 7); g.play(R(5)); g.play({ color: 'red', value: 'draw2' });
  g.cameraDraw(); g.cameraDraw(); g.cameraDraw();
  assert.deepEqual(g.state.players.map(p => p.cards), [6, 9, 8]);
});

console.log(`watch tests passed (${n})`);
