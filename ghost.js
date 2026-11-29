// UNO LIVE · ghost player. A remote seat at a physical table: this device dials the game engine on the
// host's phone (over the internet), gets its own private virtual hand, and plays through the engine.
// The projector shows this player's cards face down at their seat.
import { cardSVG, cardName, HEX, GLOW, COLORS, WILD_VALUES } from './cards.js';
import { PhoneLink, GHOST_SUFFIX } from './link.js';
import * as sfx from './sfx.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const LS = {
  get: (k, d) => { try { const v = localStorage.getItem('unolive.ghost.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem('unolive.ghost.' + k, JSON.stringify(v)); } catch {} },
};
let token = LS.get('token', null);
if (!token) { token = Array.from(crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, '0')).join(''); LS.set('token', token); }

let mySeat = null, G = null, hand = [], drew = false, online = {}, TM = null, joined = false, wantSeat = null;
let prevHand = [], prevCurrent = null, prevTop = null, rendered = false;

// ------------------------------------------------------------------ toasts + fx
function toast(msg, kind = '') {
  const t = document.createElement('div'); t.className = 'toast ' + kind; t.textContent = msg;
  $('toasts').appendChild(t); setTimeout(() => t.remove(), kind === 'bad' ? 3800 : 2600);
}
function boom(textHtml, color = '#b45cff', sparks = 26) {
  const el = document.createElement('div'); el.className = 'boom'; el.style.setProperty('--c', color); el.innerHTML = textHtml;
  $('fx').appendChild(el); setTimeout(() => el.remove(), 1400);
  burst(innerWidth / 2, innerHeight / 2, sparks, [color, '#fff']);
}
function burst(x, y, n, colors) {
  for (let i = 0; i < n; i++) {
    const s = document.createElement('i'); s.className = 'spark';
    const a = Math.random() * Math.PI * 2, d = 60 + Math.random() * 160;
    s.style.cssText = `left:${x}px;top:${y}px;--c:${colors[i % colors.length]};--dx:${Math.cos(a) * d}px;--dy:${Math.sin(a) * d}px`;
    $('fx').appendChild(s); setTimeout(() => s.remove(), 950);
  }
}
const buzz = (p) => { try { navigator.vibrate?.(p); } catch {} };

// ------------------------------------------------------------------ link
const link = new PhoneLink(GHOST_SUFFIX);
link.on('status', (s) => {
  const t = { idle: 'Offline', connecting: 'Connecting…', connected: 'Connected', reconnecting: 'Reconnecting…', 'no-table': 'Game not found', offline: 'No internet' }[s] || s;
  $('chip').className = 'chip ' + (s === 'connected' ? 'ok' : s === 'idle' ? '' : 'warn');
  $('chipText').textContent = t;
  if (s === 'no-table') $('joinMsg').textContent = "Can't find that game. Check the code, and make sure the host's UNO LIVE phone page is open and connected to the table.";
});
link.on('connected', () => { link.send({ type: 'join', token, name: $('nameIn').value.trim() || LS.get('name', ''), seat: wantSeat }); });
link.on('message', onMessage);

function onMessage(m) {
  if (!m || typeof m !== 'object') return;
  if (m.type === 'seats') {
    joined = false; showJoin();
    $('joinMsg').textContent = m.msg || '';
    $('seatList').innerHTML = (m.seats || []).map(s => `<button class="btn ${s.free ? 'primary' : ''}" data-seat="${s.seat}" ${s.free ? '' : 'disabled'}>👻 Seat ${s.seat + 1} · ${esc(s.name)}${s.free ? '' : ' (taken)'}</button>`).join('');
  } else if (m.type === 'welcome') {
    joined = true; mySeat = m.seat; wantSeat = null;
    $('seatList').innerHTML = ''; $('joinMsg').textContent = '';
    showGame(); toast(`You're in as ${m.name} 👻`, 'ok'); buzz(30);
  } else if (m.type === 'view') {
    mySeat = m.seat; G = m.game; hand = m.hand || []; drew = !!m.drew; online = m.online || {};
    TM = m.timer ? { ...m.timer, deadline: performance.now() + (m.timer.remaining_ms || 0) } : null;
    if (!joined) { joined = true; showGame(); }
    render();
  } else if (m.type === 'events') {
    (m.events || []).forEach(onEvent);
  } else if (m.type === 'error') {
    toast(m.msg, 'bad'); buzz([30, 40, 30]);
  } else if (m.type === 'kicked') {
    joined = false; mySeat = null; showJoin(); $('joinMsg').textContent = m.msg || 'You left the seat.';
  }
}
$('seatList').addEventListener('click', (e) => {
  const b = e.target.closest('[data-seat]'); if (!b) return;
  wantSeat = +b.dataset.seat; link.send({ type: 'join', token, name: $('nameIn').value.trim(), seat: wantSeat });
});

// ------------------------------------------------------------------ join screen
$('nameIn').value = LS.get('name', '');
{
  const fromHash = location.hash.replace('#', '').trim().toUpperCase();
  $('codeIn').value = fromHash || LS.get('code', '');
  if (fromHash) history.replaceState(null, '', location.pathname + location.search);
}
$('joinForm').onsubmit = (e) => {
  e.preventDefault(); sfx.unlock(); sfx.play('ui');
  const name = $('nameIn').value.trim(), code = $('codeIn').value.trim().toUpperCase();
  if (!name || !code) return;
  LS.set('name', name); LS.set('code', code);
  $('joinMsg').textContent = 'Connecting to the table…';
  if (link.code === code && link.status === 'connected') link.send({ type: 'join', token, name, seat: wantSeat });
  else link.connect(code);
};
function showJoin() { $('join').hidden = false; $('game').hidden = true; }
function showGame() { $('join').hidden = true; $('game').hidden = false; keepAwake(); }
// returning player: reconnect straight away
if (LS.get('name', '') && $('codeIn').value) link.connect($('codeIn').value);

let wake = null;
async function keepAwake() { try { wake = await navigator.wakeLock?.request('screen'); } catch {} }
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (joined) keepAwake();
  if (link.code && link.status !== 'connected') link.connect(link.code);   // phones drop sockets in the background
});
addEventListener('pointerdown', () => sfx.unlock(), { passive: true });

// ------------------------------------------------------------------ rules (mirror of the engine, for highlighting only)
const myTurn = () => G && G.status === 'playing' && G.current === mySeat;
function legal(card) {
  if (!G || !G.discard || WILD_VALUES.includes(card.value)) return true;
  return card.color === G.active_color || card.value === G.discard.value;
}
const pname = (i) => i === mySeat ? 'You' : (G?.players?.[i]?.name ?? `Player ${i + 1}`);

// ------------------------------------------------------------------ render
function render() {
  if (!G) return;
  const P = G.players, mine = myTurn();
  document.body.classList.toggle('myturn', mine);
  // seats, in play order starting from me
  const order = P.map((_, i) => i);
  const dirArrow = G.direction === 1 ? '›' : '‹';
  $('seats').innerHTML = order.map((i, k) => {
    const p = P[i], cur = i === G.current && (G.status === 'playing' || G.status === 'awaiting_color');
    const cls = ['seat', i === mySeat && 'me', cur && 'cur', p.cards === 1 && 'uno', p.ghost && 'ghost', p.ghost && i !== mySeat && !online[i] && 'off', G.winner === i && 'win'].filter(Boolean).join(' ');
    return `${k ? `<span class="arrow">${dirArrow}</span>` : ''}<div class="${cls}" data-s="${i}">${cur ? '<span class="tag">TURN</span>' : i === mySeat ? '<span class="tag" style="background:#444">YOU</span>' : ''}<span class="nm">${esc(p.name)}</span><span class="ct"><i></i>${p.cards}</span></div>`;
  }).join('');
  // pile + active colour
  const top = G.discard;
  const topKey = top ? `${top.color}${top.value}|${G.turns}|${G.active_color}` : '';
  if (topKey !== prevTop) {
    const chosen = top && WILD_VALUES.includes(top.value) ? G.active_color : null;
    $('pile').innerHTML = top ? `<div class="cardbox ${prevTop ? 'land' : ''}">${cardSVG(top, { chosen })}</div><div class="by">${G.discard_by != null ? esc(pname(G.discard_by)) : ''}</div>` : '<div class="cardbox back" style="opacity:.25"></div>';
    if (!top) $('pile').querySelector('.back').innerHTML = cardSVG(null, { back: true });
    prevTop = topKey;
  }
  const ac = G.active_color ? GLOW[G.active_color] : '#555';
  $('ring').style.setProperty('--active', ac);
  $('ring').classList.toggle('rainbow', G.status === 'awaiting_color');
  // status text
  const t = $('turnText'), sub = $('subText');
  if (G.status === 'awaiting_start_card') { t.textContent = 'Waiting for the first card'; sub.textContent = 'Someone at the table flips it'; }
  else if (G.status === 'awaiting_color') { const pc = G.pending_color?.player; t.textContent = pc === mySeat ? 'Pick a colour!' : `${pname(pc)} is picking a colour`; sub.textContent = ''; if (pc === mySeat) openColor(null); }
  else if (G.status === 'confirm_win') { t.textContent = `Checking if ${pname(G.win_check?.player)} won…`; sub.textContent = 'The host is counting their cards'; }
  else if (G.violation) { t.textContent = `⚠ ${pname(G.violation.player)}: check the table`; sub.textContent = G.violation.reason || ''; }
  else if (G.status === 'round_over') { t.textContent = G.winner === mySeat ? 'YOU WIN! 🏆' : `${pname(G.winner)} won the round`; sub.textContent = 'Waiting for the next round…'; }
  else if (mine) { t.textContent = 'YOUR TURN!'; sub.textContent = drew ? 'Play a card or pass' : 'Tap a glowing card, or draw'; }
  else { t.textContent = `${pname(G.current)}'s turn`; sub.textContent = G.next === mySeat ? "You're next" : `Next: ${pname(G.next)}`; }
  if (prevCurrent !== null && prevCurrent !== G.current && mine && G.status === 'playing') { sfx.play('turn'); buzz([25, 50, 25]); boom('YOUR<br>TURN!', '#ffd23f', 14); }
  prevCurrent = G.current;
  // buttons
  $('btnDraw').disabled = !mine || drew;
  $('btnDraw').classList.toggle('ready', mine && !drew && !hand.some(legal));
  $('btnPass').disabled = !mine || !drew;
  $('btnUno').disabled = !(hand.length <= 2 && hand.length > 0);
  // hand (new cards fly in from the deck)
  const deckR = $('deck').getBoundingClientRect();
  const counts = {}; prevHand.forEach(c => { const k = c.color + c.value; counts[k] = (counts[k] || 0) + 1; });
  // shown sorted by colour then value; data-i keeps the engine's index
  const rank = (c) => (WILD_VALUES.includes(c.value) ? 4 : COLORS.indexOf(c.color)) * 20 + ['0','1','2','3','4','5','6','7','8','9','skip','reverse','draw2','wild','wild4'].indexOf(c.value);
  const order = hand.map((_, i) => i).sort((a, b) => rank(hand[a]) - rank(hand[b]));
  $('hand').innerHTML = order.map((i) => { const c = hand[i];
    const k = c.color + c.value, isNew = !(counts[k] > 0); if (!isNew) counts[k]--;
    const cls = ['card', mine && legal(c) ? 'legal' : mine ? 'dim' : '', isNew && rendered ? 'new' : ''].join(' ');
    return `<button class="${cls}" data-i="${i}" aria-label="${esc(cardName(c))}"><div class="cardbox">${cardSVG(c)}</div></button>`;
  }).join('');
  $('hand').querySelectorAll('.card.new').forEach((el, j) => {
    const r = el.getBoundingClientRect();
    el.style.setProperty('--fx', `${deckR.left - r.left}px`); el.style.setProperty('--fy', `${deckR.top - r.top}px`);
    el.style.animationDelay = `${j * 0.09}s`;
  });
  prevHand = hand.slice(); rendered = true;
  $('handLabel').textContent = `Your hand · ${hand.length}`;
  $('handHint').textContent = mine ? '' : 'Your cards are hidden from the table';
}

// ------------------------------------------------------------------ timer bar
function tick() {
  requestAnimationFrame(tick);
  const el = $('timer');
  if (!TM || !TM.running || !G || G.status !== 'playing') { el.classList.remove('on'); return; }
  const left = TM.paused ? TM.remaining_ms : Math.max(0, TM.deadline - performance.now());
  el.classList.add('on'); el.classList.toggle('low', !TM.paused && left <= 3000 && myTurn());
  $('timerBar').style.width = `${Math.max(0, Math.min(100, left / Math.max(1, TM.total_ms) * 100))}%`;
}
requestAnimationFrame(tick);

// ------------------------------------------------------------------ actions
let pendingWild = null;
$('hand').addEventListener('click', (e) => {
  const b = e.target.closest('.card'); if (!b || !G) return;
  const i = +b.dataset.i, c = hand[i];
  if (!myTurn()) { b.classList.remove('nope'); void b.offsetWidth; b.classList.add('nope'); toast(G.status === 'playing' ? `Wait for your turn – it's ${pname(G.current)}'s` : 'Not now'); return; }
  if (!legal(c)) { b.classList.remove('nope'); void b.offsetWidth; b.classList.add('nope'); toast(`Needs ${G.active_color || 'the same'} colour or a ${cardName(G.discard).split(' ').pop()}`, 'bad'); buzz(40); return; }
  if (WILD_VALUES.includes(c.value)) { openColor(i); return; }
  playCard(i);
});
function playCard(i, color = null) {
  const el = $('hand').querySelector(`[data-i="${i}"]`);
  if (el) flyTo(el, $('pile'));
  sfx.play('play'); buzz(20);
  link.send({ type: 'play', index: i, color });
}
function flyTo(el, target) {
  const a = el.getBoundingClientRect(), b = target.getBoundingClientRect();
  const f = el.cloneNode(true); f.className = 'flyer';
  f.style.cssText = `left:${a.left}px;top:${a.top}px;width:${a.width}px`;
  document.body.appendChild(f); el.style.visibility = 'hidden';
  const dx = b.left + b.width / 2 - (a.left + a.width / 2), dy = b.top + b.height / 2 - (a.top + a.height / 2);
  f.animate([{ transform: 'translate(0,0) rotate(0) scale(1)' }, { transform: `translate(${dx * 0.55}px, ${dy * 0.55 - 60}px) rotate(200deg) scale(1.15)`, offset: 0.55 },
    { transform: `translate(${dx}px, ${dy}px) rotate(360deg) scale(${b.width / a.width})` }], { duration: 480, easing: 'cubic-bezier(.3,.1,.3,1)' }).onfinish = () => {
    f.remove(); burst(b.left + b.width / 2, b.top + b.height / 2, 18, [G?.active_color ? GLOW[G.active_color] : '#fff', '#fff']);
  };
}
$('btnDraw').onclick = () => { sfx.play('ui'); link.send({ type: 'draw' }); };
$('btnPass').onclick = () => { sfx.play('ui'); link.send({ type: 'pass' }); };
$('btnUno').onclick = () => { link.send({ type: 'uno' }); };

$('colorBtns').innerHTML = COLORS.map(c => `<button data-c="${c}" style="background:${HEX[c]}">${c.toUpperCase()}</button>`).join('');
function openColor(i) { pendingWild = i; $('colorSheet').hidden = false; }
$('colorBtns').addEventListener('click', (e) => {
  const b = e.target.closest('[data-c]'); if (!b) return;
  $('colorSheet').hidden = true;
  if (pendingWild != null) playCard(pendingWild, b.dataset.c);
  else link.send({ type: 'color', color: b.dataset.c });
  pendingWild = null;
});
$('colorCancel').onclick = () => { $('colorSheet').hidden = true; pendingWild = null; };

// ------------------------------------------------------------------ game events → effects on this screen
function seatEl(i) { return $('seats').querySelector(`[data-s="${i}"]`); }
function hitSeat(i) { const el = seatEl(i); if (el) { el.classList.remove('hit'); void el.offsetWidth; el.classList.add('hit'); el.scrollIntoView({ inline: 'center', behavior: 'smooth', block: 'nearest' }); } }
function onEvent(e) {
  const me = e.player === mySeat, who = pname(e.player);
  switch (e.kind) {
    case 'play': if (e.player !== mySeat) sfx.play('play'); break;
    case 'skip': hitSeat(e.player); boom(me ? 'SKIPPED!' : `SKIP!<small>${esc(who)}</small>`, '#ff4d5a'); if (me) buzz([60, 40, 60]); sfx.play('skip'); break;
    case 'draw':
      if (e.forced) { hitSeat(e.player); boom(`+${e.n}<small>${me ? 'you draw ' + e.n : esc(who)}</small>`, e.n >= 4 ? '#ff6a3d' : '#ffd23f', e.n >= 4 ? 60 : 30); if (me) buzz(e.n >= 4 ? [80, 40, 80, 40, 120] : [60, 40, 60]); sfx.play(e.n >= 4 ? 'draw4' : 'draw2'); }
      break;
    case 'reverse': boom('⇄<small>reverse</small>', '#3b8bff'); sfx.play('reverse'); break;
    case 'color': {
      const b = $('board'); b.style.setProperty('--wash', `radial-gradient(circle, ${GLOW[e.color]}, transparent 70%)`); b.classList.add('washing');
      setTimeout(() => b.classList.remove('washing'), 900);
      boom(String(e.color).toUpperCase() + '!', GLOW[e.color]); sfx.play('wild'); break;
    }
    case 'uno': boom(`UNO!<small>${esc(who)}</small>`, '#ff4d5a', 50); sfx.play('uno'); break;
    case 'timeout': boom(me ? "TIME'S UP!" : `TIME'S UP<small>${esc(who)}</small>`, '#ff6a3d'); if (me) buzz(200); sfx.play('timeout'); break;
    case 'win': boom(me ? 'YOU WIN!' : `${esc(who)}<small>wins!</small>`, '#ffd23f', 90); sfx.play('win'); if (me) buzz([100, 60, 100, 60, 300]); break;
    case 'new_round': case 'setup': prevHand = []; boom(e.kind === 'setup' ? 'NEW GAME!' : `ROUND ${e.round ?? ''}`, '#b45cff'); break;
    case 'start': boom("LET'S PLAY!", '#b45cff'); break;
  }
}
