// node tests/ghost.test.mjs – ghost player rules
import { Game } from '../game.js';
import assert from 'node:assert/strict';
const g = new Game(['A', 'B', 'GHOST', 'D'], 7);
g.setup(['A', 'B', 'GHOST', 'D'], 7, false, [false, false, true, false]);
assert.equal(g.state.players[2].hand.length, 7);
assert.equal(g.view().players[2].hand, undefined, 'view must not leak the hand');
assert.equal(g.view().players[2].ghost, true);
g.play({ color: 'red', value: '5' });                 // start card; A's turn
g.play({ color: 'red', value: '7' });                 // A → B
g.play({ color: 'red', value: '8' });                 // B → GHOST
assert.equal(g.state.current, 2);
assert.throws(() => g.ghostPass(2), /Draw a card first/);
// force a known hand
g.state.players[2].hand = [{ color: 'blue', value: '1' }, { color: 'red', value: '2' }, { color: 'wild', value: 'wild' }, { color: 'green', value: '3' }, { color: 'yellow', value: '4' }, { color: 'blue', value: '5' }, { color: 'blue', value: '6' }];
assert.throws(() => g.ghostPlay(2, 0), /can't be played/);
const ev = g.ghostPlay(2, 2, 'green');               // wild + colour in one go
assert.equal(g.state.active_color, 'green');
assert.equal(g.state.players[2].cards, 6);
assert.equal(g.state.players[2].hand.length, 6);
assert.ok(!g.state.players[2].hand.some(c => c.value === 'wild'));
assert.equal(g.state.discard_by, 2);
assert.ok(ev.some(e => e.kind === 'play' && e.ghost));
assert.equal(g.state.current, 3);
assert.throws(() => g.ghostDraw(2), /not your turn/);
// D plays +2 on ghost? direction 1: D → A. Make D draw2 on A, then A... simpler: set ghost as next and +2
g.setCurrent(1); g.play({ color: 'green', value: 'draw2' });   // B plays +2 on GHOST
assert.equal(g.state.players[2].hand.length, 8);
assert.equal(g.state.current, 3);
g.setCurrent(2);
g.ghostDraw(2);
assert.equal(g.state.players[2].hand.length, 9);
assert.throws(() => g.ghostDraw(2), /already drew/);
g.ghostPass(2);
assert.equal(g.state.current, 3);
g.undo(); assert.equal(g.state.players[2].hand.length, 9); assert.equal(g.state.current, 2);
g.newRound(); assert.equal(g.state.players[2].hand.length, 7);
g.setGhost(0, true); assert.equal(g.state.players[0].hand.length, 7);
g.setGhost(0, false); assert.equal(g.state.players[0].hand, undefined);
console.log('ghost tests passed');
