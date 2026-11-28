// UNO rules engine (runs on the phone). The physical cards are the truth: this tracks what the
// discard pile implies (turns, direction, colour, effects) and *estimates* hand sizes.
// Every action is undoable and everything can be overridden by hand.
import { COLORS, ALL_VALUES, WILD_VALUES, LABELS } from './cards.js';

const MAX_HISTORY = 200;
const clone = (o) => JSON.parse(JSON.stringify(o));

export class GameError extends Error {}

export function normalizeCard(card) {
  if (!card || typeof card !== 'object') throw new GameError('Card must look like {color, value}');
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

const player = (name, i, n) => ({ id: i, name: String(name || '').trim().slice(0, 24) || `Player ${i + 1}`, cards: n, wins: 0, points: 0 });

export class Game {
  constructor(names = ['Player 1', 'Player 2'], startingCards = 7) {
    this.history = []; this.future = []; this.state = null;
    this.setup(names, startingCards, false);
  }
  static restore(saved) {
    const g = new Game();
    if (saved?.state?.players?.length >= 2) g.state = saved.state;
    return g;
  }
  // ------------------------------------------------------------ helpers
  snap() { this.history.push(clone(this.state)); if (this.history.length > MAX_HISTORY) this.history.shift(); this.future = []; }
  get n() { return this.state.players.length; }
  nextIndex(i, steps = 1, dir = this.state.direction) { return ((i + dir * steps) % this.n + this.n) % this.n; }
  p(i) { if (!(i >= 0 && i < this.n)) throw new GameError('No such player'); return this.state.players[i]; }
  ev(kind, data = {}) {
    // every new turn gets a sequence number so a stale timer can never skip the wrong turn
    if (kind === 'turn') this.state.turn_seq = (this.state.turn_seq || 0) + 1;
    const e = { kind, t: Date.now(), ...data }; if (kind === 'turn') e.seq = this.state.turn_seq; this.state.last_event = e; return e;
  }
  setCards(i, c) { this.p(i).cards = Math.max(0, Math.round(c)); }
  requirePlaying() {
    const st = this.state.status;
    if (st === 'awaiting_color') throw new GameError('Choose the wild colour first');
    if (st !== 'playing') throw new GameError(st === 'round_over' ? 'Start a new round first' : 'Waiting for the starting card');
  }
  isLegal(card) {
    const top = this.state.discard;
    if (WILD_VALUES.includes(card.value) || !top) return true;
    return card.color === this.state.active_color || card.value === top.value;
  }
  pushDiscard(card) { this.state.discard = card; this.state.discard_history = [card, ...this.state.discard_history].slice(0, 12); }

  // ------------------------------------------------------------ setup
  setup(names, startingCards = 7, record = true) {
    names = names.map(String).slice(0, 10);
    if (names.length < 2) throw new GameError('UNO needs at least 2 players');
    if (record && this.state) this.snap();
    const sc = Math.max(1, Math.min(20, Math.round(startingCards) || 7));
    this.state = {
      players: names.map((n, i) => player(n, i, sc)), starting_cards: sc, current: 0, start_player: 0, direction: 1,
      active_color: null, discard: null, discard_history: [], status: 'awaiting_start_card', pending_color: null,
      winner: null, round: 1, turns: 0, message: 'Flip the first card onto the discard pile', last_event: null,
    };
    return [this.ev('setup', { players: names })];
  }
  rename(i, name) { this.snap(); this.p(i).name = String(name || '').trim().slice(0, 24) || `Player ${i + 1}`; return []; }
  newRound() {
    this.snap();
    const s = this.state, over = s.status === 'round_over';
    if (over) { s.round += 1; s.start_player = (s.start_player + 1) % this.n; }
    s.players.forEach((_, i) => this.setCards(i, s.starting_cards));
    Object.assign(s, { current: s.start_player, direction: 1, active_color: null, discard: null, discard_history: [],
      status: 'awaiting_start_card', pending_color: null, winner: null, turns: 0, message: 'Flip the first card onto the discard pile' });
    return [this.ev('new_round', { round: s.round })];
  }
  resetScores() { this.snap(); this.state.players.forEach(p => { p.wins = 0; p.points = 0; }); return [this.ev('scores_reset')]; }

  // ------------------------------------------------------------ play
  play(card, source = 'manual') {
    card = normalizeCard(card);
    if (this.state.status === 'awaiting_start_card') return this.startingCard(card, source);
    this.requirePlaying();
    this.snap();
    const s = this.state, p = s.current, legal = this.isLegal(card);
    const events = [this.ev('play', { player: p, card, legal, source })];
    this.pushDiscard(card);
    this.setCards(p, s.players[p].cards - 1);
    s.turns += 1;
    if (!WILD_VALUES.includes(card.value)) s.active_color = card.color;
    const v = card.value, nxt = this.nextIndex(p);
    if (v === 'skip') { events.push(this.ev('skip', { player: nxt })); s.current = this.nextIndex(nxt); }
    else if (v === 'reverse') {
      s.direction *= -1; events.push(this.ev('reverse', { direction: s.direction }));
      if (this.n === 2) { events.push(this.ev('skip', { player: nxt })); s.current = p; } else s.current = this.nextIndex(p);
    } else if (v === 'draw2') {
      this.setCards(nxt, s.players[nxt].cards + 2);
      events.push(this.ev('draw', { player: nxt, n: 2, forced: true }), this.ev('skip', { player: nxt }));
      s.current = this.nextIndex(nxt);
    } else if (v === 'wild4') {
      this.setCards(nxt, s.players[nxt].cards + 4);
      events.push(this.ev('draw', { player: nxt, n: 4, forced: true }), this.ev('skip', { player: nxt }));
      s.pending_color = { player: p, then: this.nextIndex(nxt) };
    } else if (v === 'wild') s.pending_color = { player: p, then: nxt };
    else s.current = nxt;

    if (s.players[p].cards === 0) return events.concat(this.win(p));
    if (s.players[p].cards === 1) events.push(this.ev('uno', { player: p }));
    if (s.pending_color) {
      s.status = 'awaiting_color'; s.message = `${s.players[p].name}: choose a colour`;
      events.push(this.ev('choose_color', { player: p }));
    } else { s.message = ''; events.push(this.ev('turn', { player: s.current })); }
    return events;
  }
  startingCard(card, source) {
    this.snap();
    const s = this.state, first = s.start_player, v = card.value;
    if (v === 'wild4') { s.message = "Wild Draw Four can't start the game – return it to the deck and flip another card"; return [this.ev('bad_start', { card })]; }
    this.pushDiscard(card); s.status = 'playing'; s.current = first;
    const events = [this.ev('start', { card, source })];
    if (!WILD_VALUES.includes(v)) s.active_color = card.color;
    if (v === 'skip') { events.push(this.ev('skip', { player: first })); s.current = this.nextIndex(first); }
    else if (v === 'reverse') { s.direction = -1; events.push(this.ev('reverse', { direction: -1 })); s.current = (first - 1 + this.n) % this.n; }
    else if (v === 'draw2') {
      this.setCards(first, s.players[first].cards + 2);
      events.push(this.ev('draw', { player: first, n: 2, forced: true }), this.ev('skip', { player: first }));
      s.current = this.nextIndex(first);
    } else if (v === 'wild') {
      s.pending_color = { player: first, then: first }; s.status = 'awaiting_color';
      s.message = `${s.players[first].name}: choose the starting colour`;
      events.push(this.ev('choose_color', { player: first })); return events;
    }
    s.message = ''; events.push(this.ev('turn', { player: s.current }));
    return events;
  }
  chooseColor(color) {
    color = String(color).toLowerCase();
    if (!COLORS.includes(color)) throw new GameError('Pick red, yellow, green or blue');
    const s = this.state;
    if (s.status !== 'awaiting_color' || !s.pending_color) throw new GameError('No wild card is waiting for a colour');
    this.snap();
    s.active_color = color; s.current = s.pending_color.then; s.pending_color = null; s.status = 'playing'; s.message = '';
    return [this.ev('color', { color }), this.ev('turn', { player: s.current })];
  }
  draw(n = 1, who = null) {
    this.snap();
    const i = who == null ? this.state.current : +who;
    this.setCards(i, this.p(i).cards + Math.max(1, +n));
    return [this.ev('draw', { player: i, n: +n, forced: false })];
  }
  // Turn timer ran out: skip the current player. `seq` must match the turn that was being timed.
  timeout(seq) {
    this.requirePlaying();
    const s = this.state;
    if (seq != null && seq !== (s.turn_seq || 0)) throw new GameError('Turn already changed');
    this.snap();
    const p = s.current; s.current = this.nextIndex(p); s.turns += 1; s.message = '';
    return [this.ev('timeout', { player: p }), this.ev('turn', { player: s.current })];
  }
  pass() { this.requirePlaying(); this.snap(); const s = this.state; s.current = this.nextIndex(s.current); s.turns += 1; return [this.ev('turn', { player: s.current })]; }
  callUno(i) { this.p(i); return [this.ev('uno', { player: +i })]; }
  win(i, points = 0) {
    const s = this.state, p = s.players[i];
    s.status = 'round_over'; s.winner = i; s.pending_color = null; p.wins += 1; if (points) p.points += +points;
    s.message = `${p.name} wins round ${s.round}!`;
    return [this.ev('win', { player: i, round: s.round })];
  }
  declareWinner(i, points = 0) { this.p(i); this.snap(); this.setCards(+i, 0); return this.win(+i, points); }

  // ------------------------------------------------------------ overrides
  setCurrent(i) { this.p(i); this.snap(); this.state.current = +i; return [this.ev('turn', { player: +i })]; }
  setDirection(d) {
    this.snap(); d = +d >= 0 ? 1 : -1;
    const changed = d !== this.state.direction; this.state.direction = d;
    return changed ? [this.ev('reverse', { direction: d })] : [];
  }
  setColor(color) {
    color = String(color).toLowerCase();
    if (!COLORS.includes(color)) throw new GameError('Pick red, yellow, green or blue');
    if (this.state.status === 'awaiting_color') return this.chooseColor(color);
    this.snap(); this.state.active_color = color; return [this.ev('color', { color })];
  }
  setDiscard(card) {
    card = normalizeCard(card); this.snap();
    const s = this.state;
    if (s.discard_history.length) s.discard_history[0] = card; else s.discard_history = [card];
    s.discard = card;
    if (!WILD_VALUES.includes(card.value)) s.active_color = card.color;
    if (s.status === 'awaiting_start_card') { s.status = 'playing'; s.message = ''; }
    return [this.ev('discard_set', { card })];
  }
  adjustCards(i, delta) { this.p(i); this.snap(); this.setCards(i, this.p(i).cards + +delta); return []; }
  addPoints(i, pts) { this.p(i); this.snap(); const p = this.p(i); p.points = Math.max(0, p.points + Math.round(+pts)); return []; }

  undo() { if (!this.history.length) throw new GameError('Nothing to undo'); this.future.push(clone(this.state)); this.state = this.history.pop(); return [{ kind: 'undo', t: Date.now() }]; }
  redo() { if (!this.future.length) throw new GameError('Nothing to redo'); this.history.push(clone(this.state)); this.state = this.future.pop(); return [{ kind: 'redo', t: Date.now() }]; }

  view() {
    const s = clone(this.state);
    s.next = this.nextIndex(s.current);
    s.can_undo = this.history.length > 0; s.can_redo = this.future.length > 0;
    return s;
  }
}
