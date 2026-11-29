// node tests/vision.test.mjs – the card reader on synthetic table scenes (needs opencv.js next to the app files)
// Both piles in view, hands over the cards, a card hidden and seen again, a new card played, a messy pile.
import assert from 'node:assert/strict';
import { loadCV, makeSim, teach, setSeed } from './sim.mjs';
const cv = await loadCV(); globalThis.cv = cv;
const { DECK } = await import('../deck.js'); const { createVision } = await import('../vision.js');
setSeed(3);
const V = createVision(cv), S = makeSim(cv, DECK), tpl = new V.TemplateStore([]);
teach(cv, V, S, tpl, [['red', '7'], ['green', '7'], ['blue', '2'], ['yellow', '9']]);
const bg = S.table(480, 270), back = S.back(), F = {};
const face = (c, v) => (F[c + v] ||= S.face(v, c));
const DISCARD = [200, 150], DECKAT = [370, 140];
// scene: pile = [[color, value, angle, dx, dy]...] bottom→top; hands = [[x, y, size, angle]...]
function scene({ pile = [['red', '7', 12, 0, 0]], deck = true, hands = [] } = {}) {
  const sc = S.copy(bg);
  if (deck) { S.place(sc, back, DECKAT[0], DECKAT[1] + 2, 118, -4); S.place(sc, back, DECKAT[0] + 2, DECKAT[1], 118, -3); }
  for (const [c, v, a, dx = 0, dy = 0] of pile) S.place(sc, face(c, v), DISCARD[0] + dx, DISCARD[1] + dy, 120, a);
  for (const h of hands) S.hand(sc, ...h);
  S.noise(sc, 5); const rgba = S.toRGBA(sc); sc.delete(); return rgba;
}
const run = (det, frames, opts = {}) => frames.map(f => { const m = scene(f); const r = det.process(m, 3, 0.995, opts); m.delete(); return r; });
const still = (n, f = {}) => Array.from({ length: n }, () => f);
let n = 0; const t = (name, fn) => { fn(); n++; console.log('  ✓', name); };

t('both piles in view: the draw pile is never read as the discard pile, and is found on its own', () => {
  const det = new V.Detector(tpl), out = run(det, still(14));
  assert.ok(out.some(r => r.new_card && r.card.color === 'red' && r.card.value === '7'));
  assert.ok(!out.some(r => r.back || r.back_seen), 'never "a card back on the pile"');
  assert.ok(out.at(-1).deck, 'draw pile located');
  const [cx] = out.at(-1).deck.reduce((s, p) => [s[0] + p[0] / 4], [0]); assert.ok(cx > 0.65, 'and it is the deck on the right');
});

t('a marked draw pile area: nothing in it is ever taken for the discard pile', () => {
  const det = new V.Detector(tpl);
  const out = run(det, still(8, { pile: [], deck: false, hands: [] }).concat(still(8, { pile: [], deck: true })), { exclude: [[0.62, 0.1, 0.3, 0.8]] });
  assert.ok(!out.some(r => r.found), 'only the draw pile is in view: no card read');
});

t('a hand over part of the discard pile: no new card, no change', () => {
  const det = new V.Detector(tpl); run(det, still(6));
  const out = run(det, [...still(10, { hands: [[150, 190, 60, -60]] }), ...still(10, { hands: [[165, 175, 60, -60]] }), ...still(6)]);
  assert.ok(!out.some(r => r.new_card), 'never a new card');
  assert.ok(out.at(-1).same, 'the red 7 is recognised again afterwards');
});

t('the card is completely hidden and then seen again: same card, no event', () => {
  const det = new V.Detector(tpl); run(det, still(6));
  const out = run(det, [...still(8, { hands: [[200, 152, 110, -60]] }), ...still(6)]);
  assert.ok(out.some(r => r.hidden || r.occluded));
  assert.ok(!out.some(r => r.new_card)); assert.ok(out.at(-1).same);
});

t('a new card played on the pile (hand still leaving): exactly one new card, the right one', () => {
  const det = new V.Detector(tpl); run(det, still(6));
  const top = [['red', '7', 12, 0, 0], ['green', '7', 4, 6, 3]];
  const out = run(det, [{ hands: [[120, 240, 60, -50]] }, { pile: top, hands: [[170, 200, 60, -50]] }, { pile: top, hands: [[110, 250, 60, -50]] }, ...still(8, { pile: top })]);
  const news = out.filter(r => r.new_card);
  assert.equal(news.length, 1); assert.deepEqual(news[0].card, { color: 'green', value: '7' });
});

t('a messy pile (the card underneath still shows): the TOP card is the one read', () => {
  const det = new V.Detector(tpl); run(det, still(6, { pile: [['red', '7', 8, -30, 0]] }));
  const pile = [['red', '7', 8, -30, 0], ['blue', '2', -4, 38, 4]];
  const out = run(det, still(12, { pile }));
  assert.deepEqual(out.filter(r => r.new_card).map(r => r.card), [{ color: 'blue', value: '2' }]);
  assert.ok(out.at(-1).same && out.at(-1).card.color === 'blue');
});

t('a card partly under fingers is read without the fingers (or not at all) – never invented', () => {
  const det = new V.Detector(tpl);
  const out = run(det, still(10, { pile: [['yellow', '9', 6, 0, 0]], hands: [[262, 140, 40, 180]] }));
  for (const r of out.filter(r => r.found && !r.back)) assert.ok(r.card.value === '9' || r.confidence < 0.3, `read ${r.card.color} ${r.card.value} at ${r.confidence}`);
});

t('speed: frames with nothing new are cheap', () => {
  const det = new V.Detector(tpl); run(det, still(8));
  const t0 = performance.now(); const out = run(det, still(30)); const ms = (performance.now() - t0) / 30;
  console.log(`    ${ms.toFixed(1)} ms per still frame incl. drawing the scene (reader: ${out.filter(r => r.skipped).length}/30 frames skipped as unchanged)`);
  assert.ok(out.filter(r => r.skipped === 'still').length >= 15);
});

console.log(`vision tests passed (${n})`);
