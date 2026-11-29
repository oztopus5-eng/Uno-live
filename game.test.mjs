// node tests/game.test.mjs – rules engine: legality, card-count certainty, UNO / winner gating, locked plays
import { Game, IllegalPlay, GameError } from './game.js';
import assert from 'node:assert/strict';

const R = (v) => ({ color: 'red', value: String(v) }), B = (v) => ({ color: 'blue', value: String(v) }), G = (v) => ({ color: 'green', value: String(v) });
const kinds = (ev) => ev.map(e => e.kind);
let n = 0; const t = (name, fn) => { fn(); n++; };

t('illegal plays are refused and never change the official state', () => {
  const g = new Game(['A', 'B', 'C'], 7);
  g.play(R(5));                              // start card
  const before = JSON.stringify(g.state);
  assert.throws(() => g.play(B(7)), (e) => e instanceof IllegalPlay && /needs red or a 5/.test(e.message));
  assert.equal(JSON.stringify(g.state), before, 'state untouched');
  assert.equal(g.state.players[0].cards, 7);
  // same number, other colour is fine
  g.play(B(5)); assert.equal(g.state.current, 1); assert.equal(g.state.active_color, 'blue');
  // after a wild the chosen colour rules
  g.play({ color: 'wild', value: 'wild' }); assert.throws(() => g.play(G(1)), /choose the wild colour/i);
  g.chooseColor('green');
  assert.throws(() => g.play(B(5)), (e) => e instanceof IllegalPlay && /colour is green/.test(e.message));
  g.play(G(9));
  // a human can override, and it is logged as an override
  g.play(B(1), 'manual', null, { force: true });
  assert.ok(g.auditLog().some(a => a.kind === 'override' && /Rules overridden/.test(a.note)));
});

t('violation flag: illegal card replaced by the same player clears it', () => {
  const g = new Game(['A', 'B'], 7); g.play(R(5));
  try { g.play(B(7), 'camera'); } catch (e) { g.flagViolation({ kind: 'illegal', player: 0, card: e.card, reason: e.message }); }
  assert.equal(g.state.violation.kind, 'illegal'); assert.equal(g.state.current, 0); assert.equal(g.state.players[0].cards, 7);
  const ev = g.play(R(2), 'camera');
  assert.ok(kinds(ev).includes('violation_clear')); assert.equal(g.state.violation, null); assert.equal(g.state.players[0].cards, 6);
});

t('switch / take-back warnings block camera plays until a human resolves them', () => {
  const g = new Game(['A', 'B', 'C'], 7); g.play(R(5)); g.play(R(7));    // A plays R7, B's turn
  g.flagViolation({ kind: 'switch', player: 0, card: R(2), original: R(7), reason: 'A swapped their card' });
  assert.throws(() => g.play(R(3), 'camera'), /Resolve the warning/);
  assert.throws(() => g.timeout(g.state.turn_seq), /resolve the warning/i);
  g.resolveViolation('put_back'); g.play(R(3), 'camera'); assert.equal(g.state.current, 2);
});

t('a confirmed play is locked: only an explicit, logged amendment can change it', () => {
  const g = new Game(['A', 'B', 'C'], 7); g.play(R(5)); g.play(R(7));
  const ev = g.amendLastPlay(R(2), 'A switched card, host allowed');
  assert.equal(ev[0].kind, 'amend'); assert.deepEqual(g.state.discard, R(2)); assert.equal(g.state.players[0].cards, 6); assert.equal(g.state.current, 1);
  assert.ok(g.auditLog().some(a => a.kind === 'amend' && a.original.value === '7'));
  // an illegal replacement keeps the original
  assert.throws(() => g.amendLastPlay(B(9)), IllegalPlay); assert.deepEqual(g.state.discard, R(2));
  assert.ok(g.auditLog().some(a => a.kind === 'amend_refused'));
  // after another move the play can't be amended any more
  g.play(R(8)); g.draw(1);
  assert.throws(() => g.amendLastPlay(R(1)), /Other moves happened/);
  // undo is still possible, but it is written to the history
  g.undo(); assert.ok(g.auditLog().some(a => a.kind === 'undo' && a.undid === 'draw'));
});

t('UNO is only announced at exactly one card with a sure count', () => {
  const g = new Game(['A', 'B'], 3); g.play(R(5));
  let ev = g.play(R(1)); assert.ok(!kinds(ev).includes('uno'));    // A: 2 left
  g.play(R(2));                                                    // B: 2 left
  ev = g.play(R(3)); assert.ok(kinds(ev).includes('uno'), 'A has 1 → UNO');
  assert.throws(() => g.callUno(1), /has 2 cards, not 1/);
});

t('uncertain counts ask for confirmation instead of announcing UNO / WIN', () => {
  const g = new Game(['A', 'B'], 2); g.play(R(5));
  g.pass();                                    // A passes without a recorded draw → A's count is a guess
  assert.equal(g.state.players[0].sure, false);
  g.play(R(6));                                // B: 1 card, sure → UNO
  let ev = g.play(R(7));                       // A: engine says 1, unsure → no UNO on the table
  assert.ok(!kinds(ev).includes('uno')); assert.ok(kinds(ev).includes('uno_check'));
  ev = g.play(R(8));                           // B plays last card (sure) → wins
  assert.ok(kinds(ev).includes('win')); assert.equal(g.state.winner, 1);

  const h = new Game(['A', 'B'], 1); h.play(R(5));
  h.state.players[0].sure = false;
  ev = h.play(R(1));                           // engine count hits 0 but isn't sure
  assert.ok(!kinds(ev).includes('win')); assert.equal(h.state.status, 'confirm_win'); assert.equal(h.state.winner, null);
  assert.throws(() => h.play(R(2)), /Confirm the winner/);
  ev = h.rejectWin(2);                         // they still have 2: game carries on, B's turn
  assert.equal(h.state.status, 'playing'); assert.equal(h.state.players[0].cards, 2); assert.equal(h.state.players[0].sure, true); assert.equal(h.state.current, 1);
  h.state.players[0].sure = false; h.state.players[0].cards = 1; h.state.current = 0;
  h.play(R(3)); assert.equal(h.state.status, 'confirm_win');
  ev = h.confirmWin(); assert.ok(kinds(ev).includes('win')); assert.equal(h.state.winner, 0);
});

t('wild as a last card with an unsure count resumes into the colour pick if rejected', () => {
  const g = new Game(['A', 'B', 'C'], 1); g.play(R(5)); g.state.players[0].sure = false;
  g.play({ color: 'wild', value: 'wild' }); assert.equal(g.state.status, 'confirm_win');
  const ev = g.rejectWin(1); assert.equal(g.state.status, 'awaiting_color'); assert.ok(kinds(ev).includes('uno'));
  g.chooseColor('blue'); assert.equal(g.state.current, 1);
});

t('draws: camera pick-ups of +2/+4 penalty cards are not counted twice', () => {
  const g = new Game(['A', 'B', 'C'], 7); g.play(R(5));
  g.play({ color: 'red', value: 'draw2' });          // B gets +2 → 9, C's turn
  assert.equal(g.state.players[1].cards, 9); assert.equal(g.state.owed[1], 2);
  g.draw(1, 1, { source: 'camera' }); g.draw(1, 1, { source: 'camera' });
  assert.equal(g.state.players[1].cards, 9, 'still 9');
  g.draw(1, null, { source: 'camera' });              // a third pick-up is C's own draw
  assert.equal(g.state.players[2].cards, 8); assert.ok(g.drewThisTurn());
  g.pass(); assert.equal(g.state.players[2].sure, true, 'drew before passing → still sure');
  // unsure camera draw makes the count unsure
  g.draw(1, null, { source: 'camera', sure: false }); assert.equal(g.state.players[0].sure, false);
  g.adjustCards(0, 0); assert.equal(g.state.players[0].sure, true, 'a human setting the count makes it sure');
});

t('owed penalty cards expire when that player gets the turn', () => {
  const g = new Game(['A', 'B'], 7); g.play(R(5));
  g.play({ color: 'red', value: 'draw2' });          // 2 players: B draws 2, turn back to A
  assert.equal(g.state.current, 0); assert.equal(g.state.owed[1], 2);
  g.play(R(4)); assert.equal(g.state.owed[1], undefined);
});

t('one reach picks up ALL +2/+4 penalty cards; the next player own draw is still counted', () => {
  const g = new Game(['A', 'B', 'C'], 7); g.play(R(5));
  g.play({ color: 'red', value: 'draw2' });          // B +2 → 9, C's turn
  const t0 = 1e6;
  g.cameraDraw({ t: t0 });                            // B grabs both cards in one go
  assert.equal(g.state.players[1].cards, 9); assert.equal(g.state.owed[1], undefined);
  g.cameraDraw({ t: t0 + 4000 });                     // later: C draws
  assert.equal(g.state.players[2].cards, 8, 'C drew one');
  assert.equal(g.state.players[1].cards, 9, 'B unchanged');
});

t('a draw is credited to the player who reached, even if the turn moved on meanwhile', () => {
  const g = new Game(['A', 'B', 'C'], 7); g.play(R(5));   // A's turn
  const seq = g.state.turn_seq, who = g.state.current;
  g.timeout(seq);                                       // turn moves to B while A's reach is being checked
  g.cameraDraw({ who, seq });
  assert.equal(g.state.players[0].cards, 8, 'A got the card');
  assert.equal(g.state.players[1].cards, 7, 'B did not');
});

t('timeouts stay safe and starting rules hold', () => {
  const g = new Game(['A', 'B'], 7);
  let ev = g.play({ color: 'wild', value: 'wild4' }); assert.equal(ev[0].kind, 'bad_start'); assert.equal(g.state.status, 'awaiting_start_card');
  g.play(R(5)); const seq = g.state.turn_seq; g.timeout(seq);
  assert.throws(() => g.timeout(seq), /Turn already changed/);
  assert.equal(g.state.players[0].sure, true);
});

t('restore keeps the audit log and upgrades old saves', () => {
  const g = new Game(['A', 'B'], 7); g.play(R(5)); g.play(R(6));
  const old = JSON.parse(JSON.stringify(g.serialize())); old.state.players.forEach(p => { delete p.sure; });
  const r = Game.restore(old); assert.equal(r.state.players[0].sure, true); assert.equal(r.auditLog().length, g.auditLog().length);
  r.play(R(7)); assert.ok(r.auditLog().at(-1).id > g.auditLog().at(-1).id);
});

console.log(`game tests passed (${n})`);
