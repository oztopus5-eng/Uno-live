// UNO rules engine (runs on the phone). The physical cards are the truth: this tracks what the
// discard pile implies (turns, direction, colour, effects) and *estimates* hand sizes.
//
// Fair-play rules (v4):
//  - A play is only applied if it is legal. An illegal reading/play throws IllegalPlay; the phone then
//    flags a violation (state.violation) that stays on the projector until it is corrected or resolved.
//  - Every player has a `sure` flag for their card count. It is lost when the engine has to guess
//    (a pass with no recorded draw, an unsure camera draw). UNO and WIN are only announced when the count
//    is sure; otherwise the engine asks for confirmation (uno_check event / 'confirm_win' status).
//  - Every confirmed play, correction, warning and override is written to an audit log that undo can't erase.
// Every state change is still undoable and everything can be overridden by hand – but never silently.
import { COLORS, ALL_VALUES, WILD_VALUES, LABELS } from './cards.js';

const MAX_HISTORY = 200, MAX_AUDIT = 600, PICKUP_MS = 2500;
const clone = (o) => JSON.parse(JSON.stringify(o));

export class GameError extends Error {}
export class IllegalPlay extends GameError {
  constructor(reason, card, check) { super(reason); this.card = card; this.check = check; }
}

export function normalizeCard(card) {
  if (!card || typeof card !== 'object') throw new GameError('Card must look like {color, value}');
  if (card.back) throw new GameError("That's the back of a card – turn it face up");
  let color = String(card.color || '').toLowerCase();
  const value = String(card.value ?? '').toLowerCase();
  if (!ALL_VALUES.includes(value)) throw new GameError(`Unknown card value '${value}'`);
  if (WILD_VALUES.includes(value)) color = 'wild';
  else if (!COLORS.includes(color)) throw new GameError(`Unknown card colour '${color}'`);
  return { color, value };
}

export function cardLabel(card) {
  if (!card) return '—';
  if (WILD_VALUES.includes(card.value)) return LABELS[card.value];
  return `${card.color[0].toUpperCase() + card.color.slice(1)} ${LABELS[card.value]}`;
}
const cap = (s) => s ? s[0].toUpperCase() + s.slice(1) : s;

const player = (name, i, n) => ({ id: i, name: String(name || '').trim().slice(0, 24) || `Player ${i + 1}`, cards: n, wins: 0, points: 0, ghost: false, sure: true, unsure_why: null });

// Ghost players (remote, no physical cards) get a private virtual hand dealt from a standard 108-card deck.
const DECK = (() => {
  const d = [];
  for (const c of COLORS) {
    d.push({ color: c, value: '0' });
    for (const v of ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'skip', 'reverse', 'draw2']) d.push({ color: c, value: v }, { color: c, value: v });
  }
  for (let k = 0; k < 4; k++) d.push({ color: 'wild', value: 'wild' }, { color: 'wild', value: 'wild4' });
  return d;
})();
export const randomCard = () => ({ ...DECK[Math.floor(Math.random() * DECK.length)] });
export const sameCard = (a, b) => !!(a && b && a.value === b.value && (WILD_VALUES.includes(a.value) || a.color === b.color));

export class Game {
  constructor(names = ['Player 1', 'Player 2'], startingCards = 7) {
    this.history = []; this.future = []; this.state = null; this.audit = []; this.auditSeq = 0;
    this.setup(names, startingCards, false);
  }
  static restore(saved) {
    const g = new Game();
    if (saved?.state?.players?.length >= 2) {
      g.state = saved.state;
      g.state.players.forEach(p => { if (p.sure == null) { p.sure = true; p.unsure_why = null; } });
      g.state.owed ||= {};
      if (g.state.violation === undefined) g.state.violation = null;
    }
    if (Array.isArray(saved?.audit)) { g.audit = saved.audit.slice(-MAX_AUDIT); g.auditSeq = g.audit.reduce((m, a) => Math.max(m, a.id || 0), 0); }
    return g;
  }
  serialize() { return { state: this.state, audit: this.audit }; }
  // ------------------------------------------------------------ helpers
  snap() { this.history.push(clone(this.state)); if (this.history.length > MAX_HISTORY) this.history.shift(); this.future = []; }
  get n() { return this.state.players.length; }
  nextIndex(i, steps = 1, dir = this.state.direction) { return ((i + dir * steps) % this.n + this.n) % this.n; }
  p(i) { if (!(i >= 0 && i < this.n)) throw new GameError('No such player'); return this.state.players[i]; }
  ev(kind, data = {}) {
    // every new turn gets a sequence number so a stale timer can never skip the wrong turn
    if (kind === 'turn') {
      this.state.turn_seq = (this.state.turn_seq || 0) + 1;
      if (this.state.owed?.[data.player]) delete this.state.owed[data.player];   // penalty cards are picked up by now
      if (this.state.pickup?.player === data.player) this.state.pickup = null;
    }
    const e = { kind, t: Date.now(), ...data }; if (kind === 'turn') e.seq = this.state.turn_seq; this.state.last_event = e; return e;
  }
  // permanent event history: survives undo, so corrections and warnings can always be reviewed
  log(kind, data = {}) {
    const s = this.state, e = { id: ++this.auditSeq, t: Date.now(), kind, round: s?.round, turn: s?.turns, ...data };
    if (e.card) e.card = { color: e.card.color, value: e.card.value };
    this.audit.push(e); if (this.audit.length > MAX_AUDIT) this.audit.splice(0, this.audit.length - MAX_AUDIT);
    return e;
  }
  auditLog() { return this.audit; }
  setCards(i, c) {
    const p = this.p(i); p.cards = Math.max(0, Math.round(c));
    if (p.ghost) {   // keep the virtual hand the same size as the card count
      p.hand ||= [];
      while (p.hand.length < p.cards) p.hand.push(randomCard());
      if (p.hand.length > p.cards) p.hand.length = p.cards;
    }
  }
  markSure(i) { const p = this.p(i); p.sure = true; p.unsure_why = null; }
  markUnsure(i, why) { const p = this.p(i); if (p.ghost) return; p.sure = false; p.unsure_why = why; this.log('count_unsure', { player: i, reason: why }); }
  countKnown(i) { const p = this.p(i); return !!(p.ghost || p.sure); }
  requirePlaying() {
    const st = this.state.status;
    if (st === 'awaiting_color') throw new GameError('Choose the wild colour first');
    if (st === 'confirm_win') throw new GameError('Confirm the winner first');
    if (st !== 'playing') throw new GameError(st === 'round_over' ? 'Start a new round first' : 'Waiting for the starting card');
  }
  isLegal(card) {
    const top = this.state.discard;
    if (WILD_VALUES.includes(card.value) || !top) return true;
    return card.color === this.state.active_color || card.value === top.value;
  }
  // full check of a play against the rules and the current game state, with a human-readable reason
  checkPlay(card) {
    let c; try { c = normalizeCard(card); } catch (e) { return { legal: false, reason: e.message, code: 'bad_card' }; }
    const s = this.state;
    if (s.status === 'awaiting_start_card') return c.value === 'wild4' ? { legal: false, code: 'bad_start', reason: "Wild Draw Four can't start the game – return it to the deck and flip another" } : { legal: true };
    if (s.status === 'awaiting_color') return { legal: false, code: 'color_pending', reason: `${s.players[s.pending_color?.player ?? s.current].name} must choose the wild colour before anyone plays` };
    if (s.status === 'confirm_win') return { legal: false, code: 'win_pending', reason: 'Confirm the winner first' };
    if (s.status === 'round_over') return { legal: false, code: 'round_over', reason: 'The round is over – start a new round' };
    if (this.isLegal(c)) return { legal: true };
    const top = s.discard, col = s.active_color;
    const onWild = WILD_VALUES.includes(top.value);
    return { legal: false, code: 'mismatch', reason: onWild
      ? `${cardLabel(c)} doesn't match – the colour is ${col}`
      : `${cardLabel(c)} can't go on ${cardLabel(top)} – needs ${col} or a ${LABELS[top.value]}${col !== top.color ? ` (colour is ${col})` : ''}` };
  }
  pushDiscard(card, by = null) { this.state.discard = card; this.state.discard_by = by; this.state.discard_history = [card, ...this.state.discard_history].slice(0, 12); }

  // ------------------------------------------------------------ setup
  setup(names, startingCards = 7, record = true, ghosts = []) {
    names = names.map(String).slice(0, 10);
    if (names.length < 2) throw new GameError('UNO needs at least 2 players');
    if (record && this.state) this.snap();
    const sc = Math.max(1, Math.min(20, Math.round(startingCards) || 7));
    this.state = {
      players: names.map((n, i) => player(n, i, sc)), starting_cards: sc, current: 0, start_player: 0, direction: 1,
      active_color: null, discard: null, discard_history: [], status: 'awaiting_start_card', pending_color: null,
      winner: null, round: 1, turns: 0, message: 'Flip the first card onto the discard pile', last_event: null,
      violation: null, win_check: null, owed: {}, play_id: 0,
    };
    this.state.players.forEach((p, i) => { if (ghosts[i]) { p.ghost = true; p.hand = []; this.setCards(i, sc); } });
    this.log('setup', { players: names });
    return [this.ev('setup', { players: names })];
  }
  rename(i, name) { this.snap(); this.p(i).name = String(name || '').trim().slice(0, 24) || `Player ${i + 1}`; return []; }
  newRound() {
    this.snap();
    const s = this.state, over = s.status === 'round_over';
    if (over) { s.round += 1; s.start_player = (s.start_player + 1) % this.n; }
    s.players.forEach((p, i) => { if (p.ghost) p.hand = []; this.setCards(i, s.starting_cards); this.markSure(i); });
    Object.assign(s, { current: s.start_player, direction: 1, active_color: null, discard: null, discard_history: [],
      status: 'awaiting_start_card', pending_color: null, winner: null, turns: 0, message: 'Flip the first card onto the discard pile',
      violation: null, win_check: null, owed: {}, pickup: null });
    this.log('new_round', { round: s.round });
    return [this.ev('new_round', { round: s.round })];
  }
  resetScores() { this.snap(); this.state.players.forEach(p => { p.wins = 0; p.points = 0; }); return [this.ev('scores_reset')]; }

  // ------------------------------------------------------------ play
  // opts.force: a human overrides the rules (logged). opts.conf: camera confidence (logged).
  play(card, source = 'manual', handIndex = null, opts = {}) {
    card = normalizeCard(card);
    const s0 = this.state, v0 = s0.violation;
    // a pending switch/take-back warning blocks the camera until a human resolves it
    if (v0 && v0.kind !== 'illegal' && source === 'camera' && !opts.force) throw new GameError('Resolve the warning on the table first');
    if (s0.status === 'awaiting_start_card') return this.startingCard(card, source);   // Wild +4 is refused in there
    const chk = this.checkPlay(card);
    if (!chk.legal && !(opts.force && chk.code === 'mismatch')) {
      if (chk.code === 'mismatch') throw new IllegalPlay(chk.reason, card, chk);
      throw new GameError(chk.reason);
    }
    this.snap();
    const s = this.state, p = s.current, legal = chk.legal;
    const pre = [];
    if (s.violation) {   // the current player fixed their own illegal card (or a human played over a warning)
      pre.push(...this.resolveViolation(source === 'camera' ? 'corrected' : 'replaced', true));
    }
    s.play_id = (s.play_id || 0) + 1;
    const events = [...pre, this.ev('play', { player: p, card, legal, source, ghost: !!s.players[p].ghost, play_id: s.play_id })];
    this.log(opts.force && !legal ? 'override' : 'play', { player: p, card, source, legal, locked: true, play_id: s.play_id, conf: opts.conf, note: opts.force && !legal ? `Rules overridden: ${chk.reason}` : undefined });
    s.last_play = { play_id: s.play_id, player: p, card, hist: this.history.length - 1, source };
    this.pushDiscard(card, p);
    const pl = s.players[p];
    if (pl.ghost && pl.hand?.length) {   // take the played card out of the ghost's virtual hand
      let k = handIndex != null && sameCard(pl.hand[handIndex], card) ? handIndex : pl.hand.findIndex(h => sameCard(h, card));
      if (k < 0) k = pl.hand.length - 1;
      pl.hand.splice(k, 1);
    }
    this.setCards(p, pl.cards - 1);
    s.turns += 1;
    if (!WILD_VALUES.includes(card.value)) s.active_color = card.color;
    const v = card.value, nxt = this.nextIndex(p);
    if (v === 'skip') { events.push(this.ev('skip', { player: nxt })); s.current = this.nextIndex(nxt); }
    else if (v === 'reverse') {
      s.direction *= -1; events.push(this.ev('reverse', { direction: s.direction }));
      if (this.n === 2) { events.push(this.ev('skip', { player: nxt })); s.current = p; } else s.current = this.nextIndex(p);
    } else if (v === 'draw2') {
      this.forcedDraw(nxt, 2, events);
      s.current = this.nextIndex(nxt);
    } else if (v === 'wild4') {
      this.forcedDraw(nxt, 4, events);
      s.pending_color = { player: p, then: this.nextIndex(nxt) };
    } else if (v === 'wild') s.pending_color = { player: p, then: nxt };
    else s.current = nxt;

    if (pl.cards === 0) {
      if (this.countKnown(p)) return events.concat(this.win(p));
      // the engine thinks this was their last card, but it isn't sure of the count: ask before crowning anyone
      s.win_check = { player: p, resume: s.pending_color ? 'awaiting_color' : 'playing' };
      s.status = 'confirm_win'; s.message = `Did ${pl.name} just play their last card?`;
      this.log('win_check', { player: p, reason: pl.unsure_why });
      events.push(this.ev('win_check', { player: p }));
      return events;
    }
    if (pl.cards === 1) events.push(...this.unoEvents(p));
    return events.concat(this.continueTurn(p));
  }
  forcedDraw(i, n, events) {
    this.setCards(i, this.state.players[i].cards + n);
    this.state.owed ||= {}; this.state.owed[i] = (this.state.owed[i] || 0) + n;   // the camera will see them pick these up
    events.push(this.ev('draw', { player: i, n, forced: true }), this.ev('skip', { player: i }));
  }
  unoEvents(p) {
    if (this.countKnown(p)) return [this.ev('uno', { player: p })];
    this.log('uno_check', { player: p, reason: this.state.players[p].unsure_why });
    return [this.ev('uno_check', { player: p })];   // phone asks; the projector stays quiet
  }
  continueTurn(p) {
    const s = this.state;
    if (s.pending_color) {
      s.status = 'awaiting_color'; s.message = `${s.players[p].name}: choose a colour`;
      return [this.ev('choose_color', { player: p })];
    }
    s.status = 'playing'; s.message = '';
    return [this.ev('turn', { player: s.current })];
  }
  startingCard(card, source) {
    this.snap();
    const s = this.state, first = s.start_player, v = card.value;
    if (v === 'wild4') { s.message = "Wild Draw Four can't start the game – return it to the deck and flip another"; this.log('bad_start', { card, source }); return [this.ev('bad_start', { card })]; }
    this.pushDiscard(card); s.status = 'playing'; s.current = first;
    s.play_id = (s.play_id || 0) + 1;
    this.log('start', { card, source, locked: true, play_id: s.play_id });
    s.last_play = { play_id: s.play_id, player: null, card, hist: this.history.length - 1, source, start: true };
    const events = [this.ev('start', { card, source })];
    if (!WILD_VALUES.includes(v)) s.active_color = card.color;
    if (v === 'skip') { events.push(this.ev('skip', { player: first })); s.current = this.nextIndex(first); }
    else if (v === 'reverse') { s.direction = -1; events.push(this.ev('reverse', { direction: -1 })); s.current = (first - 1 + this.n) % this.n; }
    else if (v === 'draw2') {
      this.forcedDraw(first, 2, events);
      s.current = this.nextIndex(first);
    } else if (v === 'wild') {
      s.pending_color = { player: first, then: first }; s.status = 'awaiting_color';
      s.message = `${s.players[first].name}: choose the starting colour`;
      events.push(this.ev('choose_color', { player: first })); return events;
    }
    s.message = ''; events.push(this.ev('turn', { player: s.current }));
    return events;
  }
  chooseColor(color, source = 'manual') {
    color = String(color).toLowerCase();
    if (!COLORS.includes(color)) throw new GameError('Pick red, yellow, green or blue');
    const s = this.state;
    if (s.status !== 'awaiting_color' || !s.pending_color) throw new GameError('No wild card is waiting for a colour');
    this.snap();
    const by = s.pending_color.player;
    s.active_color = color; s.current = s.pending_color.then; s.pending_color = null; s.status = 'playing'; s.message = '';
    this.log('color', { player: by, color, source });
    return [this.ev('color', { color, player: by, source }), this.ev('turn', { player: s.current })];
  }
  // opts.source: 'manual' | 'camera' | 'ghost'; opts.sure: false when the camera isn't certain it was a draw
  draw(n = 1, who = null, opts = {}) {
    const src = opts.source || 'manual';
    const i = who == null ? this.state.current : +who;
    this.p(i); n = Math.max(1, +n || 1);
    const s = this.state; s.owed ||= {};
    // picking up cards that a +2/+4 already counted: no change to the count.
    // People usually grab all the penalty cards in ONE reach, so the first reach clears everything owed;
    // further quick reaches by the same player (within a short window) are still penalty pick-ups.
    const now = opts.t ?? Date.now();
    if (src === 'camera' && s.owed[i] > 0) {
      const used = s.owed[i]; delete s.owed[i];
      s.pickup = { player: i, until: now + PICKUP_MS, left: used - 1 };
      this.log('draw_seen', { player: i, n: used, source: src, note: 'penalty cards picked up (already counted)' });
      return [{ kind: 'draw_seen', t: now, player: i, n: used }];
    }
    if (src === 'camera' && s.pickup && s.pickup.left > 0 && now < s.pickup.until) {
      const pi = s.pickup.player; s.pickup.left--; s.pickup.until = now + PICKUP_MS;
      this.log('draw_seen', { player: pi, n: 1, source: src, note: 'another reach for the penalty cards (already counted)' });
      return [{ kind: 'draw_seen', t: now, player: pi, n: 1 }];
    }
    this.snap();
    this.setCards(i, this.p(i).cards + n);
    if (opts.sure === false) this.markUnsure(i, opts.why || 'a camera draw it was not sure about');
    if (i === s.current) s.drew_seq = s.turn_seq || 0;
    this.log('draw', { player: i, n, source: src, sure: opts.sure !== false, conf: opts.conf });
    return [this.ev('draw', { player: i, n, forced: false, source: src })];
  }

  // the camera saw a hand take a card from the draw pile. Penalty cards still to be picked up (+2/+4) are
  // matched first – they were counted when the card was played – otherwise it's the current player's draw.
  // who / seq: the player whose turn it was when the hand went INTO the deck (the turn may have moved on while
  // the reach was being checked – the card still belongs to the player who reached).
  cameraDraw({ sure = true, conf, who = null, seq = null, t = null } = {}) {
    if (this.state.status === 'round_over' || this.state.status === 'awaiting_start_card') return [];
    const s = this.state;
    const owed = Object.entries(s.owed || {}).filter(([, k]) => k > 0).map(([i]) => +i);
    const sameTurn = seq == null || seq === (s.turn_seq || 0);
    const reacher = who != null && who >= 0 && who < this.n ? +who : s.current;
    const p = owed.length ? owed[0] : reacher;
    // a second reach into the deck on the same turn (no penalty to pick up) is allowed by some house rules,
    // but it's also what tidying the deck looks like: count it, but don't trust the count
    const again = !owed.length && p === s.current && sameTurn && this.drewThisTurn();
    return this.draw(1, p, { source: 'camera', sure: sure && owed.length <= 1 && !again, conf, t: t ?? undefined,
      why: again ? 'a second draw on the same turn – check it' : 'a draw the camera was not sure about' });
  }

  // A fair-play check the camera wasn't sure about. Logged for the host to review – never shown as a warning on
  // the table and never pauses the game. v: { kind, player, card?, original?, reason }
  noteCheck(v) {
    const { kind: vkind, ...rest } = v;
    this.log('check', { ...rest, vkind, card: v.card ? { color: v.card.color, value: v.card.value } : undefined, original: v.original ? { color: v.original.color, value: v.original.value } : undefined });
    return [];
  }
  // the host reviewed an unsure check: 'fine' (nothing wrong) or 'flagged'
  reviewCheck(v, how) { this.log('check_reviewed', { vkind: v.kind, player: v.player, how }); return []; }

  // ------------------------------------------------------------ winner / UNO confirmation
  confirmWin() {
    const s = this.state;
    if (s.status !== 'confirm_win' || !s.win_check) throw new GameError('Nobody is waiting to be confirmed as the winner');
    this.snap();
    const i = s.win_check.player; s.win_check = null; this.markSure(i);
    this.log('win_confirmed', { player: i });
    return this.win(i);
  }
  // they still have cards: set the real count and carry on with the turn
  rejectWin(count = 1) {
    const s = this.state;
    if (s.status !== 'confirm_win' || !s.win_check) throw new GameError('Nobody is waiting to be confirmed as the winner');
    count = Math.max(1, Math.round(+count) || 1);
    this.snap();
    const { player: i, resume } = s.win_check; s.win_check = null;
    this.setCards(i, count); this.markSure(i);
    this.log('win_rejected', { player: i, cards: count });
    s.status = resume;
    const ev = [this.ev('count_set', { player: i, cards: count })];
    if (count === 1) ev.push(this.ev('uno', { player: i }));
    return ev.concat(this.continueTurn(i));
  }
  // the player really has exactly one card: make the count sure and announce UNO
  confirmUno(i) {
    this.p(i); this.snap(); this.setCards(i, 1); this.markSure(i);
    this.log('uno_confirmed', { player: +i });
    return [this.ev('uno', { player: +i })];
  }
  confirmCount(i, n = null) {
    this.p(i); this.snap(); if (n != null) this.setCards(i, n); this.markSure(i);
    this.log('count_confirmed', { player: +i, cards: this.p(i).cards });
    return [this.ev('count_set', { player: +i, cards: this.p(i).cards })];
  }

  // ------------------------------------------------------------ violations (warnings shown on the table)
  // v: { kind: 'illegal'|'switch'|'takeback'|'face_down'|'early', player, card?, original?, reason }
  flagViolation(v) {
    const s = this.state;
    const id = (s.violation?.id || 0) + 1;
    s.violation = { id, t: Date.now(), ...v, card: v.card ? { color: v.card.color, value: v.card.value } : undefined,
      original: v.original ? { color: v.original.color, value: v.original.value } : undefined };
    const { kind: vkind, ...rest } = v; this.log('violation', { ...rest, vkind });
    return [this.ev('violation', { violation: s.violation })];
  }
  // how: 'corrected' (camera saw it fixed), 'put_back', 'dismissed' (host), 'allowed' (host overrode), 'replaced'
  resolveViolation(how = 'dismissed', silentLog = false) {
    const s = this.state, v = s.violation; if (!v) return [];
    s.violation = null;
    this.log('violation_resolved', { how, vkind: v.kind, player: v.player, card: v.card });
    return [this.ev('violation_clear', { how, player: v.player, vkind: v.kind })];
  }
  // A confirmed play is locked. The only way to change it is this explicit, logged amendment, and only while
  // nothing else has happened since (otherwise undo step by step).
  amendLastPlay(card, reason = 'host correction') {
    card = normalizeCard(card);
    const s = this.state, lp = s.last_play;
    if (!lp) throw new GameError('No play to change');
    if (lp.hist !== this.history.length - 1 && !(this.history.length - 2 === lp.hist && this.history[this.history.length - 1]?.status === 'awaiting_color')) {
      throw new GameError('Other moves happened since – use Undo step by step');
    }
    const before = this.history[lp.hist];
    if (!before) throw new GameError('That play is too old to change');
    const old = lp.card, saved = { state: s, history: this.history.slice(), future: this.future.slice() };
    // roll back to just before the play (recorded as a correction, never silently)
    this.future = []; this.history.length = lp.hist; this.state = clone(before);
    if (s.violation) this.state.violation = clone(s.violation);   // keep the warning until the new play is applied
    try {
      const ev = this.play(card, 'amend');
      this.log('amend', { player: lp.player, card, original: old, reason });
      return [{ kind: 'amend', t: Date.now(), player: lp.player, card, original: old }, ...ev];
    } catch (e) {
      // the replacement isn't allowed: the original play stays in force
      Object.assign(this, saved);
      this.log('amend_refused', { player: lp.player, card, original: old, reason: e.message });
      throw e;
    }
  }

  // ------------------------------------------------------------ ghost players
  setGhost(i, on) {
    const p = this.p(i); this.snap();
    p.ghost = !!on;
    if (p.ghost) { p.hand = []; this.setCards(i, p.cards); this.markSure(i); } else delete p.hand;
    return [this.ev('ghost', { player: +i, on: p.ghost })];
  }
  handOf(i) { const p = this.state.players[i]; return p?.ghost ? clone(p.hand || []) : []; }
  ghostCheck(i) {
    const p = this.p(i);
    if (!p.ghost) throw new GameError('That seat is not a ghost seat');
    this.requirePlaying();
    if (this.state.current !== i) throw new GameError("It's not your turn");
    return p;
  }
  ghostPlay(i, idx, color = null) {
    const p = this.ghostCheck(i), card = p.hand?.[idx];
    if (!card) throw new GameError('That card is not in your hand');
    if (!this.isLegal(card)) throw new GameError("That card can't be played on this one");
    let events = this.play(card, 'ghost', idx);
    if (color && this.state.status === 'awaiting_color' && this.state.pending_color?.player === i) events = events.concat(this.chooseColor(color, 'ghost'));
    return events;
  }
  ghostDraw(i) {
    this.ghostCheck(i);
    if (this.state.drew_seq === (this.state.turn_seq || 0)) throw new GameError('You already drew – play it or pass');
    return this.draw(1, i, { source: 'ghost' });
  }
  ghostPass(i) {
    this.ghostCheck(i);
    if (this.state.drew_seq !== (this.state.turn_seq || 0)) throw new GameError('Draw a card first');
    return this.pass();
  }
  ghostColor(i, color) {
    if (this.state.status !== 'awaiting_color' || this.state.pending_color?.player !== i) throw new GameError('No colour to choose');
    return this.chooseColor(color, 'ghost');
  }
  drewThisTurn() { return this.state.drew_seq === (this.state.turn_seq || 0); }
  // Turn timer ran out: skip the current player. `seq` must match the turn that was being timed.
  timeout(seq) {
    this.requirePlaying();
    const s = this.state;
    if (seq != null && seq !== (s.turn_seq || 0)) throw new GameError('Turn already changed');
    if (s.violation) throw new GameError('Paused – resolve the warning first');
    this.snap();
    const p = s.current; s.current = this.nextIndex(p); s.turns += 1; s.message = '';
    this.log('timeout', { player: p });
    return [this.ev('timeout', { player: p }), this.ev('turn', { player: s.current })];
  }
  pass() {
    this.requirePlaying();
    if (this.state.violation) throw new GameError('Paused – resolve the warning on the table first');
    this.snap(); const s = this.state, p = s.current;
    // official rules: you only pass after drawing. If no draw was recorded, their count is a guess now.
    const drew = this.drewThisTurn();
    if (!drew) this.markUnsure(p, 'passed without a recorded draw');
    s.current = this.nextIndex(p); s.turns += 1;
    this.log('pass', { player: p, drew });
    return [this.ev('pass', { player: p, drew }), this.ev('turn', { player: s.current })];
  }
  // a human calls UNO for a player. Only allowed at exactly one card (force: set the count to 1 first).
  callUno(i, force = false) {
    const p = this.p(i);
    if (p.cards !== 1 && !force) throw new GameError(`${p.name} has ${p.cards} cards, not 1`);
    if (force || !p.sure) return this.confirmUno(i);
    this.log('uno_called', { player: +i });
    return [this.ev('uno', { player: +i })];
  }
  win(i, points = 0) {
    const s = this.state, p = s.players[i];
    s.status = 'round_over'; s.winner = i; s.pending_color = null; s.win_check = null; s.violation = null; p.wins += 1; if (points) p.points += +points;
    s.message = `${p.name} wins round ${s.round}!`;
    this.log('win', { player: i, round: s.round });
    return [this.ev('win', { player: i, round: s.round })];
  }
  declareWinner(i, points = 0) { this.p(i); this.snap(); this.setCards(+i, 0); this.markSure(+i); this.log('win_manual', { player: +i }); return this.win(+i, points); }

  // ------------------------------------------------------------ overrides
  setCurrent(i) { this.p(i); this.snap(); this.state.current = +i; this.log('set_turn', { player: +i }); return [this.ev('turn', { player: +i })]; }
  setDirection(d) {
    this.snap(); d = +d >= 0 ? 1 : -1;
    const changed = d !== this.state.direction; this.state.direction = d;
    if (changed) this.log('set_direction', { direction: d });
    return changed ? [this.ev('reverse', { direction: d })] : [];
  }
  setColor(color) {
    color = String(color).toLowerCase();
    if (!COLORS.includes(color)) throw new GameError('Pick red, yellow, green or blue');
    if (this.state.status === 'awaiting_color') return this.chooseColor(color);
    this.snap(); this.state.active_color = color; this.log('set_color', { color }); return [this.ev('color', { color })];
  }
  setDiscard(card) {
    card = normalizeCard(card); this.snap();
    const s = this.state;
    if (s.discard_history.length) s.discard_history[0] = card; else s.discard_history = [card];
    s.discard = card; s.discard_by = null;
    if (!WILD_VALUES.includes(card.value)) s.active_color = card.color;
    if (s.status === 'awaiting_start_card') { s.status = 'playing'; s.message = ''; }
    this.log('set_top_card', { card });
    return [this.ev('discard_set', { card })];
  }
  adjustCards(i, delta) { this.p(i); this.snap(); this.setCards(i, this.p(i).cards + +delta); this.markSure(i); this.log('adjust_cards', { player: +i, delta: +delta, cards: this.p(i).cards }); return [this.ev('count_set', { player: +i, cards: this.p(i).cards })]; }
  addPoints(i, pts) { this.p(i); this.snap(); const p = this.p(i); p.points = Math.max(0, p.points + Math.round(+pts)); return []; }

  undo() {
    if (!this.history.length) throw new GameError('Nothing to undo');
    const undone = this.state.last_event;
    this.future.push(clone(this.state)); this.state = this.history.pop();
    this.log('undo', { undid: undone?.kind, player: undone?.player, card: undone?.card });
    return [{ kind: 'undo', t: Date.now() }];
  }
  redo() {
    if (!this.future.length) throw new GameError('Nothing to redo');
    this.history.push(clone(this.state)); this.state = this.future.pop();
    this.log('redo', { redid: this.state.last_event?.kind });
    return [{ kind: 'redo', t: Date.now() }];
  }

  view() {
    const s = clone(this.state);
    s.players.forEach(p => { delete p.hand; });   // ghost hands are private: only their owner gets them
    s.next = this.nextIndex(s.current);
    s.can_undo = this.history.length > 0; s.can_redo = this.future.length > 0;
    delete s.last_play;
    return s;
  }
}
