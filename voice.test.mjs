// node tests/voice.test.mjs – spoken colour for wild cards
import { parseColor, VoiceColor, shortAnswer } from '../voice.js';
import assert from 'node:assert/strict';

assert.deepEqual(parseColor('Blue'), { color: 'blue' });
assert.deepEqual(parseColor("I'll go with green!"), { color: 'green' });
assert.deepEqual(parseColor('read'), { color: 'red' });
assert.equal(parseColor('I read the rules'), null, '"read" inside a sentence is not a colour');
assert.deepEqual(parseColor('red no wait blue'), { ambiguous: ['red', 'blue'] });
assert.deepEqual(parseColor('yellow yellow'), { color: 'yellow' });
assert.equal(parseColor('uh which one'), null);
assert.equal(parseColor('bluetooth'), null, 'whole words only');
assert.deepEqual(parseColor('Azul'), { color: 'blue' });

// fake browser speech recognition
const recs = [];
class FakeRec { constructor() { recs.push(this); } start() { this.started = true; } abort() { this.aborted = true; } }
globalThis.window = { SpeechRecognition: FakeRec };
const say = (rec, ...alts) => rec.onresult({ resultIndex: 0, results: [Object.assign(alts.map(([transcript, confidence = 0.9]) => ({ transcript, confidence })), { isFinal: true })] });

let picked = null; const updates = [];
const v = new VoiceColor({ onColor: (c, text, tok) => { picked = [c, tok]; }, onUpdate: (u) => updates.push(u) });
v.start(7); say(recs.at(-1), ['blue']);
assert.deepEqual(picked, ['blue', 7]); assert.equal(v.active, false);

// two colours → ask again, never guess
picked = null; v.start(8); say(recs.at(-1), ['red or green']);
assert.equal(picked, null); assert.equal(updates.at(-1).state, 'repeat'); assert.match(updates.at(-1).msg, /red and green/);
// alternatives that disagree → ask again
await new Promise(r => setTimeout(r, 450));
say(recs.at(-1), ['red', 0.6], ['bread', 0.5], ['green', 0.4]);
assert.equal(picked, null); assert.equal(updates.at(-1).state, 'repeat');
await new Promise(r => setTimeout(r, 450));
say(recs.at(-1), ['yellow']); assert.deepEqual(picked, ['yellow', 8]);
// low confidence → ask again
picked = null; v.start(9); say(recs.at(-1), ['green', 0.1]); assert.equal(picked, null); assert.equal(updates.at(-1).state, 'repeat');
v.stop();
// mic blocked → error, falls back to tapping
v.start(10); recs.at(-1).onerror({ error: 'not-allowed' }); assert.equal(updates.at(-1).state, 'error'); assert.equal(v.active, false);

// ---- v5: iPhone Safari often never sends a "final" result while listening – a short, settled answer counts
const interim = (rec, text) => { const r = [{ transcript: text, confidence: 0 }]; r.isFinal = false; rec.onresult({ resultIndex: 0, results: [r] }); };
{
  let got = null; const u = [];
  const w = new VoiceColor({ settleMs: 120, onColor: (c) => { got = c; }, onUpdate: (x) => u.push(x) });
  w.start(20); interim(recs.at(-1), 'Blue');
  assert.equal(got, null, 'not straight away – the word may still change');
  await new Promise(r => setTimeout(r, 200));
  assert.equal(got, 'blue', 'a settled one-word answer is accepted');
  // "red ... no, blue": the interim text keeps changing and ends with two colours – never guessed
  got = null; w.start(21); interim(recs.at(-1), 'red'); await new Promise(r => setTimeout(r, 60));
  interim(recs.at(-1), 'red no'); await new Promise(r => setTimeout(r, 60)); interim(recs.at(-1), 'red no blue');
  await new Promise(r => setTimeout(r, 250));
  assert.equal(got, null, 'changing / two-colour speech waits for the final result');
  // a long sentence is never taken from interim results
  got = null; w.start(22); interim(recs.at(-1), 'I think I will go with blue this time'); await new Promise(r => setTimeout(r, 250));
  assert.equal(got, null);
  assert.ok(shortAnswer('make it green') && !shortAnswer('green or blue') && !shortAnswer('the green one was nice'));
  w.stop();
}
// the listening window is measured from the wild, not restarted every time the speech engine restarts itself
{
  const u = []; const w = new VoiceColor({ timeoutMs: 300, onUpdate: (x) => u.push(x) });
  w.start(30); for (let i = 0; i < 4; i++) { await new Promise(r => setTimeout(r, 120)); recs.at(-1).onend?.(); }
  assert.ok(u.some(x => x.state === 'repeat'), 'asks again after the window even though the engine kept restarting');
  w.stop();
}
// no internet (Chrome sends speech to a server) → clear message + status, tap fallback
{
  const u = [], st = []; const w = new VoiceColor({ onUpdate: (x) => u.push(x), onStatus: (s) => st.push(s) });
  w.start(40); recs.at(-1).onerror({ error: 'network' });
  assert.equal(u.at(-1).state, 'error'); assert.match(u.at(-1).msg, /internet/); assert.equal(st.at(-1), 'offline');
}
console.log('voice tests passed');
process.exit(0);
