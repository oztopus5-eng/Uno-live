// UNO LIVE phone: camera + card reading + game engine + controls. Sends the game to the iPad table.
import { cardSVG, cardName, HEX, COLORS, WILD_VALUES, ALL_VALUES, LABELS } from './cards.js';
import { interfaceSize, fitCorners, rotateCorners, scaleCorners, moveCorners, isConvexQuad } from './geometry.js';
import { Game, GameError, IllegalPlay, normalizeCard, cardLabel } from './game.js';
import { PileWatcher, DrawWatcher } from './watch.js';
import { VoiceColor, voiceSupported } from './voice.js';
import { createVision } from './vision.js';
import { PhoneLink, GhostHub } from './link.js';
import qrcode from './qrcode.mjs';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const LS = {
  get: (k, d) => { try { const v = localStorage.getItem('unolive.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem('unolive.' + k, JSON.stringify(v)); } catch {} },
};
const merge = (a, b) => { const o = structuredClone(a); for (const [k, v] of Object.entries(b || {})) o[k] = (v && typeof v === 'object' && !Array.isArray(v) && o[k] && typeof o[k] === 'object') ? merge(o[k], v) : v; return o; };

// ======================================================================= persistent state
const DEFAULTS = {
  vision: { enabled: true, roi: null, draw_roi: null, draw_detect: true, instant: true, auto_apply: true, auto_threshold: 0.6, stable_frames: 3 },
  fair: { warn_illegal: 0.7, swap_window: 2.5 },
  voice: { enabled: false, lang: 'en-US' },
  table: { shape: 'rectangle', unit: 'cm', width: 150, length: 90, diameter: 110, interface_mode: 'table', interface_width: 100, interface_height: 60,
    custom_points: [[0.1, 0], [0.9, 0], [1, 0.5], [0.9, 1], [0.1, 1], [0, 0.5]] },
  projection: { corners: [[0.06, 0.08], [0.94, 0.08], [0.94, 0.92], [0.06, 0.92]], margin: 4, seat_offset: 0, seat_direction: 1, ui_scale: 1,
    hub: 'ring', show_shape_outline: true, screen: [1180, 820], mode: 'game', calib_pattern: 'grid' },
  timer: { enabled: true, seconds: 5, sound: true },
  ghost: { seconds: 20 },
  sound: { enabled: true, volume: 0.7 },
  camera: { facing: 'environment', res: 1280 },
};
const settings = merge(DEFAULTS, LS.get('settings', {}));
const saveSettings = () => LS.set('settings', settings);
// v2 scores readings differently (rules-assisted), so the old 75% default became too strict
if (!settings.vision.v3) { if (settings.vision.stable_frames === 4) settings.vision.stable_frames = 3; settings.vision.v3 = true; saveSettings(); }
if (!settings.vision.v2) { if (settings.vision.auto_threshold === 0.75) settings.vision.auto_threshold = 0.6; settings.vision.v2 = true; saveSettings(); }
let game = Game.restore(LS.get('game', null));
if (!LS.get('game', null)) game = new Game(['Player 1', 'Player 2', 'Player 3', 'Player 4']);
let gameVersion = 0;
const saveGame = () => LS.set('game', game.serialize());
const pile = new PileWatcher();
pile.sync(game.state.discard_history, game.state.active_color);
let camQuad = null;      // where the camera saw the card that is being played right now
let unoAsk = null;       // { player } – engine thinks this player is on 1 card but isn't sure
let proposal = null;
let calibrationMode = false;
const log = [];

// ======================================================================= UI helpers
function toast(msg, kind = '') {
  const t = document.createElement('div'); t.className = 'toast ' + kind; t.textContent = msg;
  $('toasts').appendChild(t); setTimeout(() => t.remove(), kind === 'bad' ? 5000 : 2800);
}
function setChip(id, state, html) { const c = $(id); c.querySelector('.dot').className = 'dot ' + state; c.querySelector('span:last-child').innerHTML = html; }

// ======================================================================= link to the iPad
const link = new PhoneLink();
link.on('status', (s) => {
  const t = { idle: 'No table', connecting: 'Connecting…', connected: 'Table ✓', reconnecting: 'Reconnecting…', 'no-table': 'Table not found', offline: 'No internet' }[s] || s;
  setChip('chipTable', s === 'connected' ? 'ok' : s === 'idle' || s === 'no-table' || s === 'offline' ? 'bad' : 'warn', t);
  $('linkInfo').textContent = link.code ? `Code ${link.code} – ${t}` : 'Scan the QR code on the iPad, or type its code.';
  if (s === 'no-table') $('linkInfo').textContent += ' · Is the iPad showing the table page?';
});
link.on('connected', () => { broadcast(); toast('Connected to the table', 'ok'); });
link.on('message', (m) => {
  if (m.type === 'hello' && Array.isArray(m.screen)) { settings.projection.screen = m.screen; saveSettings(); renderTable(); broadcast(); }
  if (m.type === 'corners' && Array.isArray(m.corners)) { settings.projection.corners = m.corners; saveSettings(); if (!dragging) { corners = m.corners.map(c => [...c]); drawHandles(); } broadcast(); }
});
function broadcast() {
  link.send({ type: 'state', state: { game: game.view(), settings: { table: settings.table, projection: settings.projection, timer: settings.timer, sound: settings.sound }, calibration_mode: calibrationMode, timer: timerView(), ghosts: ghostStatusMap(), voice: voiceState && game.state.status === 'awaiting_color' ? { state: voiceState.state, msg: voiceState.msg || '' } : null } });
  sendGhosts();
}
$('codeForm').onsubmit = (e) => { e.preventDefault(); const c = $('codeInput').value.trim(); if (c) { LS.set('code', c.toUpperCase()); link.connect(c); } };
$('chipTable').onclick = () => showTab('settings');

// ======================================================================= game actions
function afterGame(events = []) {
  gameVersion++;
  queueMicrotask(() => renderQuickPick());
  syncTimer(false);
  saveGame();
  events.forEach(addLog);
  pileAfter(events);
  voiceSync();
  link.send({ type: 'events', events, game: game.view() });
  pruneGhosts();
  if (events.length) for (const conn of ghostSeat.keys()) hub.send(conn, { type: 'events', events });
  broadcast();
  renderGame(); renderPlayersTab(); renderGhosts(); renderHistory();
}
function act(fn, okMsg) {
  try { const ev = fn(); afterGame(ev); if (okMsg) toast(okMsg, 'ok'); return true; }
  catch (e) { toast(e.message, 'bad'); return false; }
}
// a card played by hand: illegal cards need an explicit (logged) override
function playManual(card, source = 'manual') {
  try { afterGame(game.play(card, source)); return true; }
  catch (e) {
    if (e instanceof IllegalPlay) {
      if (!confirm(`⚠ Illegal play: ${e.message}\n\nPlay it anyway? It will be logged as a rules override.`)) return false;
      return act(() => game.play(card, source, null, { force: true }));
    }
    toast(e.message, 'bad'); return false;
  }
}
// keep the pile watcher in step with what the engine accepted
function pileAfter(events) {
  for (const e of events) {
    if (e.kind === 'play') { pile.pushed(e.card, { by: e.player, virtual: !!e.ghost, quad: e.source === 'camera' || e.source === 'amend' ? camQuad : null }); camQuad = null; }
    else if (e.kind === 'start') { pile.pushed(e.card, { by: null, quad: e.source === 'camera' ? camQuad : null }); camQuad = null; }
    else if (e.kind === 'amend') pile.stack.shift();     // the original card is replaced by the play that follows
    else if (['undo', 'redo', 'discard_set', 'new_round', 'setup'].includes(e.kind)) pile.sync(game.state.discard_history, game.state.active_color);
    else if (e.kind === 'uno_check') unoAsk = { player: e.player };
    else if (e.kind === 'violation_clear') pile.clearLifted();
  }
  if (unoAsk && (game.state.players[unoAsk.player]?.cards !== 1 || game.state.players[unoAsk.player]?.sure)) unoAsk = null;
  if (events.some(e => e.kind === 'new_round' || e.kind === 'setup')) { unoAsk = null; pile.sync([], null); }
  renderAlert();
}

// ======================================================================= ghost players (remote)
// A ghost is a seat with no physical cards. Their device dials this phone's engine directly (GhostHub);
// the engine deals them a private virtual hand, and only their own device ever receives it.
const hub = new GhostHub();
const ghostTokens = LS.get('ghostTokens', {});        // seat → token remembered on the remote device
const ghostSeat = new Map();                           // live connection → seat
const saveTokens = () => LS.set('ghostTokens', ghostTokens);
const ghostOnline = (i) => [...ghostSeat.values()].includes(+i);
function ghostStatusMap() { const o = {}; game.state.players.forEach((p, i) => { if (p.ghost) o[i] = ghostOnline(i); }); return o; }
const defaultName = (n, i) => !n || n === `Player ${i + 1}`;
function ghostUrl() { const u = new URL('ghost.html', location.href); const q = new URLSearchParams(location.search); q.delete('autostart'); u.search = q.toString(); u.hash = link.code || ''; return u.href; }
function ghostPacket(seat) {
  const g = game.state;
  return { type: 'view', seat, game: game.view(), hand: game.handOf(seat), timer: timerView(), drew: g.drew_seq === (g.turn_seq || 0), online: ghostStatusMap() };
}
function sendGhosts() { for (const [conn, seat] of ghostSeat) hub.send(conn, ghostPacket(seat)); }
function pruneGhosts() {
  const P = game.state.players;
  let changed = false;
  for (const k of Object.keys(ghostTokens)) if (!P[k]?.ghost) { delete ghostTokens[k]; changed = true; }
  if (changed) saveTokens();
  for (const [conn, seat] of ghostSeat) if (!P[seat]?.ghost) { hub.send(conn, { type: 'kicked', msg: 'The host turned your seat back into a table seat.' }); ghostSeat.delete(conn); }
}
function ghostLeft(seat) {
  if (seat == null || ghostOnline(seat)) return;
  link.send({ type: 'ghost', seat, online: false });
  toast(`👻 ${game.state.players[seat]?.name} disconnected – they can rejoin with the same link`, 'warn');
  broadcast(); renderGame(); renderGhosts();
}
hub.on('status', () => renderGhosts());
hub.on('close', (conn) => { const seat = ghostSeat.get(conn); ghostSeat.delete(conn); ghostLeft(seat); });
hub.on('message', ({ conn, msg: m }) => {
  if (!m || typeof m !== 'object') return;
  const P = game.state.players;
  if (m.type === 'join') {
    const token = String(m.token || '').slice(0, 64); if (!token) return;
    let seat = Object.keys(ghostTokens).map(Number).find(i => ghostTokens[i] === token && P[i]?.ghost);
    const free = P.map((p, i) => i).filter(i => P[i].ghost && !ghostTokens[i]);
    if (seat == null) {
      if (m.seat != null && free.includes(+m.seat)) seat = +m.seat;
      else if (free.length === 1 && m.seat == null) seat = free[0];
    }
    if (seat == null) {
      const seats = P.map((p, i) => ({ seat: i, name: p.name, free: free.includes(i) })).filter(x => P[x.seat].ghost);
      hub.send(conn, { type: 'seats', seats, msg: !seats.length ? "The host hasn't made a ghost seat yet – ask them to tick 👻 next to a seat on their phone." : !free.length ? 'Every ghost seat is taken. Ask the host to free yours (Players tab → Free seat).' : 'Pick your seat' });
      return;
    }
    for (const [c, s2] of ghostSeat) if (s2 === seat && c !== conn) { hub.send(c, { type: 'kicked', msg: 'You joined this seat from another device.' }); ghostSeat.delete(c); try { c.close(); } catch {} }
    const wasOnline = ghostOnline(seat);
    ghostTokens[seat] = token; saveTokens(); ghostSeat.set(conn, seat);
    const nm = String(m.name || '').trim().slice(0, 24);
    if (nm && defaultName(P[seat].name, seat)) { try { game.rename(seat, nm); } catch {} saveGame(); renderPlayersTab(); }
    hub.send(conn, { type: 'welcome', seat, name: P[seat].name });
    if (!wasOnline) { link.send({ type: 'ghost', seat, online: true }); toast(`👻 ${P[seat].name} joined remotely`, 'ok'); }
    broadcast(); renderGame(); renderGhosts();
    return;
  }
  if (m.type === 'ping') { hub.send(conn, { type: 'pong', t: m.t }); return; }
  const seat = ghostSeat.get(conn);
  if (seat == null) { hub.send(conn, { type: 'error', msg: 'Join a seat first' }); return; }
  const run = (fn) => {
    try { afterGame(fn()); }
    catch (e) { hub.send(conn, { type: 'error', msg: e.message }); hub.send(conn, ghostPacket(seat)); }
  };
  if (m.type === 'play') run(() => game.ghostPlay(seat, Math.floor(+m.index), m.color && COLORS.includes(m.color) ? m.color : null));
  else if (m.type === 'draw') run(() => game.ghostDraw(seat));
  else if (m.type === 'pass') run(() => game.ghostPass(seat));
  else if (m.type === 'color') run(() => game.ghostColor(seat, m.color));
  else if (m.type === 'uno') run(() => game.callUno(seat));
});
function renderGhosts() {
  const box = $('ghostInvite'); if (!box) return;
  const P = game.state.players, seats = P.map((p, i) => i).filter(i => P[i].ghost);
  if (!link.code) box.innerHTML = '<p class="muted small">Connect to the table first (Setup tab). Ghost players join with the same room code.</p>';
  else {
    const url = ghostUrl();
    if (box.dataset.url !== url) {
      const q = qrcode(0, 'M'); q.addData(url); q.make();
      box.dataset.url = url;
      box.innerHTML = `<div class="ghost-invite"><div class="ghost-qr">${q.createSvgTag({ cellSize: 6, margin: 2, scalable: true })}</div>
        <div><div class="muted small">Room code</div><div class="ghost-code">${esc(link.code)}</div><div class="muted small ghost-url">${esc(url.replace(/^https?:\/\//, ''))}</div>
        <div class="row"><button class="btn sm primary" id="btnGhostShare" type="button">Send invite</button><button class="btn sm" id="btnGhostCopy" type="button">Copy link</button></div></div></div>`;
      $('btnGhostShare').onclick = async () => { try { if (navigator.share) await navigator.share({ title: 'Join my UNO LIVE game', text: 'Join our UNO table as a ghost player 👻', url }); else throw 0; } catch (e) { if (e?.name !== 'AbortError') copyGhost(url); } };
      $('btnGhostCopy').onclick = () => copyGhost(url);
    }
  }
  $('ghostHub').textContent = !link.code ? '' : { ready: 'Open for remote players', reconnecting: 'Reconnecting…', off: 'Off' }[hub.status] || hub.status;
  $('ghostSeats').innerHTML = !seats.length ? '<p class="muted small">No ghost seats yet. Tick 👻 next to a seat above, then Start new game or Apply.</p>'
    : seats.map(i => { const on = ghostOnline(i), tok = !!ghostTokens[i];
      return `<div class="ghost-row"><span class="dot ${on ? 'ok' : tok ? 'warn' : 'bad'}"></span><b>${esc(P[i].name)}</b><span class="muted small">${on ? 'online' : tok ? 'offline – can rejoin' : 'waiting to join'} · ${P[i].cards} cards</span>${tok ? `<button class="btn sm ghost" data-free="${i}" type="button">Free seat</button>` : ''}</div>`; }).join('');
  if (document.activeElement !== $('gSeconds')) $('gSeconds').value = settings.ghost.seconds;
  $('gSecondsV').textContent = settings.ghost.seconds + ' s';
}
function copyGhost(url) { navigator.clipboard?.writeText(url).then(() => toast('Invite link copied', 'ok'), () => prompt('Copy this link', url)); }
$('ghostSeats').addEventListener('click', (e) => {
  const b = e.target.closest('[data-free]'); if (!b) return;
  const i = +b.dataset.free;
  if (!confirm(`Free ${game.state.players[i].name}'s seat so someone else (or a new device) can join it?`)) return;
  delete ghostTokens[i]; saveTokens();
  for (const [c, s2] of ghostSeat) if (s2 === i) { hub.send(c, { type: 'kicked', msg: 'The host freed your seat. Rejoin to take it again.' }); ghostSeat.delete(c); }
  ghostLeft(i); renderGhosts();
});
$('gSeconds').oninput = (e) => { settings.ghost.seconds = +e.target.value; saveSettings(); renderGhosts(); };
link.on('status', () => { hub.setCode(link.code); renderGhosts(); });

// ======================================================================= turn timer
// The countdown is run here, by the game engine – the table only draws it. When it reaches zero the
// engine skips the player (game.timeout), so the phone, the table and the undo history all agree.
// It pauses while a card is being read/confirmed so it can never skip someone who just played.
const T = { seq: -1, deadline: 0, total: 0, remaining: 0, paused: false, running: false, graceUntil: 0, timer: null };
function timerShouldRun() {
  const g = game.state;
  return !!settings.timer.enabled && g.status === 'playing' && !calibrationMode;
}
function timerHeld() {
  // a card is on its way: pending camera proposal, card picker open, or the camera sees movement / a settling card
  if (proposal && proposal.status === 'pending') return true;
  if (game.state.violation) return true;        // a warning is on the table: the game waits for it
  if (!$('picker')?.hidden) return true;
  return false;
}
function cardSettling() { return !!(detection && settings.vision.enabled && stream && (detection.moving || (detection.found && !detection.new_card && detection.stable > 0))); }
function timerView() {
  const now = Date.now();
  return { seq: T.seq, running: T.running, paused: T.paused, total_ms: T.total,
    remaining_ms: T.running ? (T.paused ? T.remaining : Math.max(0, T.deadline - now)) : 0, sound: !!settings.timer.sound };
}
function syncTimer(send = true) {
  const now = Date.now(), seq = game.state.turn_seq || 0;
  const run = timerShouldRun();
  if (!run) { T.running = false; T.paused = false; }
  else if (seq !== T.seq || !T.running) {        // new turn (or timer just switched on): start fresh
    const ghostTurn = !!game.state.players[game.state.current]?.ghost;   // remote players get longer turns
    T.seq = seq; T.total = Math.round(Math.max(1, ghostTurn ? (+settings.ghost.seconds || 20) : (+settings.timer.seconds || 5)) * 1000);
    T.deadline = now + T.total; T.running = true; T.paused = false; T.graceUntil = 0;
  }
  if (T.running) {
    const held = timerHeld();
    if (held && !T.paused) { T.paused = true; T.remaining = Math.max(0, T.deadline - now); }
    else if (!held && T.paused) { T.paused = false; T.deadline = now + Math.max(1500, T.remaining); }  // small grace after a cancelled read
  }
  clearTimeout(T.timer);
  if (T.running && !T.paused) T.timer = setTimeout(timerTick, Math.max(20, T.deadline - Date.now()));
  renderTimerChip();
  if (send) broadcast();
}
function timerTick() {
  if (!T.running || T.paused) return;
  const now = Date.now();
  if (now < T.deadline - 15) { syncTimer(false); return; }
  if (timerHeld()) { syncTimer(); return; }
  // the camera is watching a card settle onto the pile – give it up to 1.2 s before skipping
  if (cardSettling()) {
    if (!T.graceUntil) T.graceUntil = now + 1200;
    if (now < T.graceUntil) { clearTimeout(T.timer); T.timer = setTimeout(timerTick, 120); return; }
  }
  const seq = T.seq;
  T.running = false;
  try { afterGame(game.timeout(seq)); }
  catch { syncTimer(); }   // turn already changed – nothing to skip
}
function renderTimerChip() {
  const el = $('turnTimer'); if (!el) return;
  if (!T.running) { el.textContent = ''; return; }
  const ms = T.paused ? T.remaining : Math.max(0, T.deadline - Date.now());
  el.textContent = T.paused ? `⏸ ${Math.ceil(ms / 1000)}s` : `⏱ ${Math.ceil(ms / 1000)}s`;
  el.classList.toggle('low', !T.paused && ms <= 2000);
}
setInterval(renderTimerChip, 200);
new MutationObserver(() => syncTimer()).observe(document.getElementById('picker'), { attributes: true, attributeFilter: ['hidden'] });

// ======================================================================= camera + vision
const video = $('video'), overlay = $('overlay');
let stream = null, cv = null, vision = null, templates = null, detector = null, detection = null;
const work = document.createElement('canvas');
let wakeLock = null;

function loadOpenCV() {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'opencv.js'; s.async = true;
    s.onload = async () => {
      try {
        let c = window.cv;
        if (c instanceof Promise) c = await c;
        else if (!c.Mat) await new Promise(r => { c.onRuntimeInitialized = r; });
        resolve(c);
      } catch (e) { reject(e); }
    };
    s.onerror = () => reject(new Error('Could not load the vision engine'));
    document.head.appendChild(s);
  });
}
loadOpenCV().then((c) => {
  cv = c; vision = createVision(cv);
  templates = new vision.TemplateStore(LS.get('templates', []));
  detector = new vision.Detector(templates);
  $('cvStatus').textContent = 'Vision engine ready';
  renderTeach(); renderChips();
}).catch((e) => { $('cvStatus').textContent = e.message; toast(e.message, 'bad'); });
const saveTemplates = () => { LS.set('templates', templates.serialize()); renderTeach(); };

async function startCamera() {
  if (!navigator.mediaDevices?.getUserMedia) { toast('This browser cannot use the camera (open the https:// page in Safari or Chrome).', 'bad'); return; }
  stopCamera();
  const long = +settings.camera.res, short = Math.round(long * 9 / 16);
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: settings.camera.facing }, width: { ideal: long }, height: { ideal: short } } });
  } catch (e) {
    toast(e.name === 'NotAllowedError' ? 'Camera permission denied – allow it in the browser settings.' : `Camera error: ${e.message}`, 'bad'); return;
  }
  video.srcObject = stream; await video.play().catch(() => {});
  $('camEmpty').hidden = true; $('camTools').hidden = false;
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch {}
  stream.getVideoTracks()[0].addEventListener('ended', () => { if (stream) setTimeout(startCamera, 500); });
  applyTorch();
  loop();
}
function stopCamera() {
  stream?.getTracks().forEach(t => t.stop()); stream = null; video.srcObject = null;
  $('camEmpty').hidden = false; $('camTools').hidden = true;
  try { wakeLock?.release(); } catch {} wakeLock = null;
}
async function applyTorch() {
  const tr = stream?.getVideoTracks()[0]; if (!tr) return;
  try { if (tr.getCapabilities?.().torch) await tr.applyConstraints({ advanced: [{ torch: !!settings.camera.torch }] }); } catch {}
}
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState !== 'visible') return;
  if (stream && stream.getVideoTracks()[0]?.readyState !== 'live') await startCamera();
  if (stream) { try { wakeLock = await navigator.wakeLock?.request('screen'); } catch {} }
});
$('btnCamStart').onclick = startCamera;
$('btnCamStop').onclick = stopCamera;

let looping = false, lastDebug = 0, frameTimes = [];
async function loop() {
  if (looping) return; looping = true;
  while (stream) {
    const t0 = performance.now();
    if (detector && settings.vision.enabled && video.readyState >= 2 && video.videoWidth) {
      try { analyse(); } catch (e) { console.error(e); }
    } else if (!settings.vision.enabled) { detection = null; renderOverlay(); }
    const spent = performance.now() - t0;
    await new Promise(r => setTimeout(r, Math.max(15, 55 - spent)));   // ~15+ reads/s on a recent phone
  }
  looping = false;
}
function analyse() {
  const vw = video.videoWidth, vh = video.videoHeight;
  const roi = settings.vision.roi || [0, 0, 1, 1];
  const sx = roi[0] * vw, sy = roi[1] * vh, sw = roi[2] * vw, sh = roi[3] * vh;
  const scale = Math.min(1, 480 / Math.max(sw, sh));
  work.width = Math.max(40, Math.round(sw * scale)); work.height = Math.max(40, Math.round(sh * scale));
  const ctx = work.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(video, sx, sy, sw, sh, 0, 0, work.width, work.height);
  const mat = cv.imread(work);
  const res = detector.process(mat, settings.vision.stable_frames, settings.vision.instant ? 0.995 : 0);   // 0.995 = shows as 100%
  mat.delete();
  if (res.found) res.quad = res.quad.map(([x, y]) => [roi[0] + x * roi[2], roi[1] + y * roi[3]]);
  detection = res;
  const now = performance.now(); frameTimes = frameTimes.filter(t => now - t < 2000).concat(now);
  renderOverlay();
  if (now - lastDebug > 350 || res.new_card) { lastDebug = now; renderAI(); renderChips(); }
  if (res.new_card) onNewCard(res, detector.lastSymbol ? Uint8Array.from(detector.lastSymbol) : null);
  if (res.back_seen && !backWarned) { backWarned = true; toast('A face-down card is on the pile – the camera ignores card backs', 'warn'); }
  if (res.found && !res.back) backWarned = false;
  watchDrawPile(res.motion || 0);
}
let backWarned = false;

// ---- draw pile: a hand reaching into the deck area = a card drawn
const drawWatch = new DrawWatcher();
const dz = document.createElement('canvas'); dz.width = 48; dz.height = 48;
let dzPrev = null, dzMotion = 0, lastDraw = null;
function watchDrawPile(otherMotion) {
  const r = settings.vision.draw_roi;
  if (!r || !settings.vision.draw_detect || !video.videoWidth) { dzPrev = null; return; }
  const vw = video.videoWidth, vh = video.videoHeight, ctx = dz.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(video, r[0] * vw, r[1] * vh, r[2] * vw, r[3] * vh, 0, 0, dz.width, dz.height);
  const d = ctx.getImageData(0, 0, dz.width, dz.height).data, N = dz.width * dz.height, g = new Float32Array(N);
  for (let i = 0; i < N; i++) g[i] = 0.3 * d[i * 4] + 0.59 * d[i * 4 + 1] + 0.11 * d[i * 4 + 2];
  if (dzPrev) { let sum = 0; for (let i = 0; i < N; i++) sum += Math.abs(g[i] - dzPrev[i]); dzMotion = sum / N; }
  dzPrev = g;
  const st = game.state.status;
  if (st !== 'playing' && st !== 'awaiting_color') return;
  const out = drawWatch.frame({ motion: dzMotion, other: otherMotion, t: Date.now() });
  if (out?.kind === 'draw') {
    const before = game.state.players.map(p => p.cards);
    if (act(() => game.cameraDraw({ sure: out.sure, conf: out.conf }))) {
      const who = game.state.players.findIndex((p, i) => p.cards !== before[i]);
      lastDraw = { t: Date.now(), version: gameVersion };
      toast(who >= 0 ? `📷 ${pname(who)} drew a card${out.sure ? '' : ' (not sure – check the count)'}` : '📷 Penalty card picked up', out.sure ? 'ok' : 'warn');
    }
  }
}

// ---- new card → auto-play, warn or ask
// The camera gives a colour reading and a ranked list of symbol matches. Rules may only help to break a
// near-tie between two readings – they must never turn a clear reading of an illegal card into a legal one,
// or an illegal play would be hidden. Clear readings then go through the pile watcher (switch / take-back
// detection) and the engine (legality). Anything uncertain is asked on the phone instead of announced.
const clamp01 = (x) => Math.max(0, Math.min(1, x));
const pname = (i) => game.state.players[i]?.name ?? `Player ${(+i) + 1}`;
function rankReading(res) {
  const st = game.state, col = res.card.color, isWild = col === 'wild';
  const alts = (res.alternatives || []).filter(a => a.score > 0.3);
  if (res.card.value != null && !alts.some(a => a.value === res.card.value)) alts.unshift({ value: res.card.value, score: 0.45 + 0.4 * (res.value_conf || 0) });
  const legal = (v) => { try { return st.status === 'awaiting_start_card' ? v !== 'wild4' : game.isLegal(normalizeCard({ color: col, value: v })); } catch { return false; } };
  const cands = alts.map(a => ({ value: a.value, score: a.score, legal: legal(a.value) }));
  const top = cands[0];
  if (!top) return { card: res.card, legal: false, conf: 0, assisted: false };
  // v3 card reader: correct reads score >= 0.88 with a lead >= 0.045 in 99% of held-out tests
  const confOf = (c, rival) => clamp01((c.score - 0.7) / 0.2) * clamp01((c.score - rival) * 8 + 0.35);
  let pickC = top, assisted = false;
  if (!top.legal) {
    // only swap to a legal reading when it is practically tied with the top one
    const alt = cands.find(c => c.legal);
    if (alt && top.score - alt.score < 0.03) { pickC = alt; assisted = true; }
  }
  const rival = cands.filter(c => c !== pickC)[0]?.score ?? 0;
  let vconf = confOf(pickC, rival);
  if (isWild && !alts.length) vconf = 0.45;
  if (assisted) vconf = Math.min(vconf, 0.55);   // rules-assisted reads are never "sure"
  const conf = Math.min(res.color_conf ?? 0, vconf) * (0.8 + 0.2 * clamp01(res.detect_conf ?? 1));
  return { card: { color: col, value: pickC.value }, legal: pickC.legal, conf, assisted };
}
function ask(card, conf, reason, symbol, extra = {}) {
  proposal = { card, confidence: conf, status: 'pending', reason, symbol, ...extra,
    name: card?.value != null ? cardLabel(card) : card?.color ? `${cap(card.color)} ?` : '?' };
}
const cap = (s) => s ? s[0].toUpperCase() + s.slice(1) : s;
function onNewCard(res, symbol) {
  const st = game.state;
  if (st.status === 'round_over') return;
  const complete = res.card.value != null || (res.alternatives || []).length > 0;
  const r = complete ? rankReading(res) : { card: res.card, legal: false, conf: 0 };
  const card = r.card, v = settings.vision;
  const sure = complete && r.conf >= v.auto_threshold;
  if (!sure || !v.auto_apply) {
    const reason = !complete ? "Couldn't read the symbol – teach it or pick the card" : !r.legal ? `Looks like an illegal play – ${game.checkPlay(card).reason || 'check the card'}`
      : st.status === 'awaiting_color' ? 'Choose the wild colour first' : !sure ? 'Not sure' : 'Confirm';
    ask(card, r.conf, reason, symbol, { assisted: r.assisted, quad: res.quad, illegal: !r.legal });
    renderProposal(); if (navigator.vibrate) navigator.vibrate([40, 60, 40]);
    return;
  }
  handleReading(card, r.conf, res.quad, symbol);
}
// a clear reading of the top of the pile
function handleReading(card, conf, quad, symbol) {
  const st = game.state, viol = st.violation;
  const d = pile.read({ card, quad, t: Date.now() }, { current: st.current, isLegal: (c) => { try { return game.isLegal(normalizeCard(c)); } catch { return false; } } });
  const n = (i) => pname(i);
  if (d.action === 'same') {
    if (viol?.kind === 'illegal' || viol?.kind === 'face_down') act(() => game.resolveViolation('corrected'));   // the illegal card was taken off again
    return;
  }
  if (d.action === 'putback') { act(() => game.resolveViolation('put_back')); toast(`${n(d.player)} put the ${cardLabel(d.card)} back`, 'ok'); return; }
  if (d.action === 'takeback') {
    act(() => game.flagViolation({ kind: 'takeback', player: d.player, original: d.original, card, could_be_play: d.couldBePlay,
      reason: `${n(d.player)} picked their ${cardLabel(d.original)} back up – put it back` }));
    if (navigator.vibrate) navigator.vibrate([80, 60, 80]);
    return;
  }
  if (d.action === 'switch') {
    act(() => game.flagViolation({ kind: 'switch', player: d.player, original: d.original, card, why: d.why,
      reason: `${n(d.player)} switched their ${cardLabel(d.original)} for ${cardLabel(card)} after it was played` }));
    if (navigator.vibrate) navigator.vibrate([120, 60, 120]);
    return;
  }
  if (d.action !== 'play') return;
  if (viol && viol.kind !== 'illegal' && viol.kind !== 'face_down') { toast('Resolve the warning first', 'warn'); return; }
  if (st.status === 'awaiting_color') {
    // a card landed before the colour was picked: hold it, the host applies it after the colour
    ask(card, conf, `${n(st.pending_color?.player ?? st.current)} must choose the colour first`, symbol, { quad });
    renderProposal(); return;
  }
  camQuad = quad;
  try {
    const ev = game.play(card, 'camera', null, { conf: +conf.toFixed(2) });
    proposal = { card, confidence: conf, status: 'applied', symbol, name: cardLabel(card), quad };
    afterGame(ev); proposal.version = gameVersion;
    renderProposal(); if (navigator.vibrate) navigator.vibrate(30);
  } catch (e) {
    camQuad = null;
    if (e instanceof IllegalPlay) {
      // a clear reading of an illegal card: warn at the player's seat; nothing changes until it's fixed
      if (conf >= (settings.fair.warn_illegal ?? 0.7)) act(() => game.flagViolation({ kind: 'illegal', player: st.current, card, reason: e.message }));
      ask(card, conf, `Illegal: ${e.message}`, symbol, { quad, illegal: true });
      renderProposal(); if (navigator.vibrate) navigator.vibrate([60, 40, 60, 40, 60]);
    } else { ask(card, conf, e.message, symbol, { quad }); renderProposal(); }
  }
}
function learn(symbol, label) {
  if (!symbol) return false;
  try { templates.add(label, symbol); saveTemplates(); return true; } catch { return false; }
}
// the host confirms (or corrects) what the camera saw
function acceptProposal(card) {
  const p = proposal; if (!p) return;
  card = normalizeCard(card || p.card);
  const learned = learn(p.symbol, card.value) && p.card?.value !== card.value;   // every confirmed card teaches the camera
  camQuad = p.quad || null;
  const ok = playManual(card, 'camera');
  if (ok) {
    Object.assign(p, { status: 'applied', card, name: cardLabel(card), version: gameVersion });
    if (learned) toast('Learned from your correction', 'ok');
  } else camQuad = null;
  renderProposal();
}
// "Wrong?" – the camera misread the card that was just played. This is a logged correction, not a silent change.
function fixLast(card) {
  const p = proposal;
  if (!p || p.status !== 'applied' || p.version !== gameVersion) { toast('Other things happened since – use Undo and play the right card', 'warn'); return; }
  card = normalizeCard(card);
  const learned = card.value !== p.card.value && learn(p.symbol, card.value);
  camQuad = p.quad || null;
  if (act(() => game.amendLastPlay(card, 'camera misread – corrected by host'))) { Object.assign(p, { card, name: cardLabel(card), version: gameVersion, reason: 'Corrected' }); if (learned) toast('Learned from your correction', 'ok'); }
  renderProposal();
}

// ---- overlay + play-area selection
let selecting = false, dragStart = null, dragNow = null;
function selectArea(kind) {
  selecting = selecting === kind ? false : kind;
  $('btnArea').classList.toggle('on', selecting === 'play'); $('btnDrawArea').classList.toggle('on', selecting === 'draw');
  $('camHint').hidden = !selecting; $('camHint').textContent = selecting === 'draw' ? 'Drag a box around the draw pile (face-down deck)' : 'Drag a box around the discard pile';
}
$('btnArea').onclick = () => selectArea('play');
$('btnDrawArea').onclick = () => selectArea('draw');
$('btnRescan').onclick = () => { if (detector) { detector.committed = null; toast('Reading the top card again…'); } };
const npos = (e) => { const r = overlay.getBoundingClientRect(); return [Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), Math.min(1, Math.max(0, (e.clientY - r.top) / r.height))]; };
overlay.addEventListener('pointerdown', (e) => { if (!selecting) return; dragStart = dragNow = npos(e); overlay.setPointerCapture(e.pointerId); });
overlay.addEventListener('pointermove', (e) => { if (dragStart) { dragNow = npos(e); renderOverlay(); } });
overlay.addEventListener('pointerup', () => {
  if (!dragStart) return;
  const roi = [Math.min(dragStart[0], dragNow[0]), Math.min(dragStart[1], dragNow[1]), Math.abs(dragNow[0] - dragStart[0]), Math.abs(dragNow[1] - dragStart[1])];
  const kind = selecting;
  dragStart = null; selecting = false; $('btnArea').classList.remove('on'); $('btnDrawArea').classList.remove('on'); $('camHint').hidden = true;
  const tiny = roi[2] < 0.06 || roi[3] < 0.06;
  if (kind === 'draw') {
    if (tiny) { settings.vision.draw_roi = null; toast('Draw pile watching off'); }
    else {
      settings.vision.draw_roi = roi.map(v => +v.toFixed(4)); drawWatch.reset(); dzPrev = null;
      const p = settings.vision.roi;
      const overlap = p && !(roi[0] > p[0] + p[2] || roi[0] + roi[2] < p[0] || roi[1] > p[1] + p[3] || roi[1] + roi[3] < p[1]);
      toast(overlap ? 'Draw pile area saved – it overlaps the play area, move the piles apart for reliable reads' : 'Draw pile area saved', overlap ? 'warn' : 'ok');
    }
  } else {
    if (tiny) { settings.vision.roi = null; toast('Using the whole camera view'); }
    else { settings.vision.roi = roi.map(v => +v.toFixed(4)); toast('Play area saved', 'ok'); }
    detector?.reset();
  }
  saveSettings(); renderOverlay();
});
const confClass = (c) => c >= 0.75 ? 'ok' : c >= 0.45 ? 'mid' : 'low';
const CONF_COLOR = { ok: '#2fd27a', mid: '#ffb020', low: '#ff4d5a' };
function renderOverlay() {
  if (video.videoWidth) $('cam').style.aspectRatio = `${video.videoWidth} / ${video.videoHeight}`;
  const dpr = devicePixelRatio || 1, W = overlay.clientWidth, H = overlay.clientHeight;
  if (overlay.width !== Math.round(W * dpr)) { overlay.width = Math.round(W * dpr); overlay.height = Math.round(H * dpr); }
  const ctx = overlay.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);
  const roi = settings.vision.roi;
  if (roi) {
    const [x, y, w, h] = roi;
    ctx.fillStyle = 'rgba(0,0,0,.45)'; ctx.beginPath(); ctx.rect(0, 0, W, H); ctx.rect(x * W, y * H, w * W, h * H); ctx.fill('evenodd');
    ctx.setLineDash([7, 5]); ctx.strokeStyle = '#ffcf2e'; ctx.lineWidth = 2; ctx.strokeRect(x * W, y * H, w * W, h * H); ctx.setLineDash([]);
  }
  const dr = settings.vision.draw_roi;
  if (dr) {
    const [x, y, w, h] = dr, hot = drawWatch.state === 'active';
    ctx.setLineDash([4, 4]); ctx.strokeStyle = hot ? '#38d27a' : '#3fd0ff'; ctx.lineWidth = 2; ctx.strokeRect(x * W, y * H, w * W, h * H); ctx.setLineDash([]);
    ctx.font = '800 11px system-ui'; ctx.fillStyle = hot ? '#38d27a' : '#3fd0ff'; ctx.fillText(hot ? 'DRAW PILE · hand in' : 'DRAW PILE', x * W + 4, y * H + 13);
  }
  if (dragStart && dragNow) { ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.strokeRect(dragStart[0] * W, dragStart[1] * H, (dragNow[0] - dragStart[0]) * W, (dragNow[1] - dragStart[1]) * H); }
  const d = detection;
  if (d?.found) {
    const col = d.back ? '#8888aa' : CONF_COLOR[confClass(d.confidence)];
    ctx.strokeStyle = col; ctx.lineWidth = 3; ctx.beginPath();
    d.quad.forEach(([x, y], i) => (i ? ctx.lineTo(x * W, y * H) : ctx.moveTo(x * W, y * H))); ctx.closePath(); ctx.stroke();
    const label = d.back ? 'CARD BACK – ignored' : `${cardName(d.card)} ${Math.round(d.confidence * 100)}%`;
    ctx.font = '800 12px system-ui'; const tw = ctx.measureText(label).width;
    const [lx, ly] = d.quad[0];
    ctx.fillStyle = col; ctx.fillRect(lx * W, Math.max(0, ly * H - 20), tw + 10, 18); ctx.fillStyle = '#000'; ctx.fillText(label, lx * W + 5, Math.max(13, ly * H - 7));
  }
  $('camStats').textContent = stream ? `${video.videoWidth}×${video.videoHeight} · vision ${(frameTimes.length / 2).toFixed(1)} fps${d ? ` · ${d.ms} ms` : ''}${d?.moving ? ' · movement…' : ''}` : '';
}
new ResizeObserver(renderOverlay).observe(overlay);

function setMeter(id, v) { const el = $(id), pct = v == null ? 0 : Math.round(v * 100); el.style.width = pct + '%'; el.className = v == null || confClass(v) === 'ok' ? '' : confClass(v); $(id + 'V').textContent = v == null ? '–' : pct + '%'; }
function renderAI() {
  const d = detection;
  if (!d?.found) { $('aiName').textContent = d?.partial ? 'Card only partly in view – ignored' : d?.moving ? 'Waiting for stillness…' : 'No card visible'; ['mColor', 'mValue', 'mAll'].forEach(i => setMeter(i, null)); $('aiAlt').textContent = ''; return; }
  if (d.back) { $('aiName').textContent = 'Card back (face down) – not a playable card'; ['mColor', 'mValue', 'mAll'].forEach(i => setMeter(i, null)); $('aiAlt').textContent = `Back match ${Math.round((d.back_conf || 0) * 100)}%`; detector.renderCard($('aiCard')); return; }
  $('aiName').textContent = cardName(d.card);
  setMeter('mColor', d.color_conf); setMeter('mValue', d.value_conf); setMeter('mAll', d.confidence);
  detector.renderCard($('aiCard'));
  if (!detector.renderSymbol($('aiSym'))) $('aiSym').getContext('2d').clearRect(0, 0, 99, 99);
  const alt = (d.alternatives || []).map(a => `${LABELS[a.value]} ${Math.round(a.score * 100)}`).join(' · ');
  $('aiAlt').textContent = d.card.value == null ? `Symbol not recognised${alt ? ' – closest: ' + alt : ''}` : alt ? 'Matches: ' + alt : '';
}
function renderChips() {
  const fps = frameTimes.length / 2;
  setChip('chipVision', !cv ? 'warn' : !stream ? 'bad' : !settings.vision.enabled ? 'bad' : 'ok', !cv ? 'Loading…' : !stream ? 'Camera off' : !settings.vision.enabled ? 'Vision off' : `${fps.toFixed(0)} fps`);
}
setInterval(renderChips, 1000);

// ---- teach
function renderTeach() {
  if (!templates) return;
  const c = templates.counts(), n = ALL_VALUES.filter(v => c[v]).length;
  $('teachProgress').textContent = `${n}/15 learned`;
  $('teachGrid').innerHTML = [...ALL_VALUES, 'back'].map(v => {
    const s = { skip: '⊘', reverse: '⇄', draw2: '+2', wild: 'W', wild4: '+4', back: 'BACK' }[v] ?? v;
    return `<button class="teach-btn ${c[v] ? 'learned' : ''}" data-teach="${v}">${s}${c[v] ? `<span class="n">${c[v]}</span>` : ''}</button>`;
  }).join('');
}
$('teachGrid').addEventListener('click', (e) => {
  const b = e.target.closest('[data-teach]'); if (!b || !detector) return;
  try { detector.teach(b.dataset.teach); saveTemplates(); toast(`Learned “${LABELS[b.dataset.teach] || 'card back'}”`, 'ok'); if (navigator.vibrate) navigator.vibrate(20); }
  catch (err) { toast(err.message, 'bad'); }
});
$('btnClearTpl').onclick = () => { if (templates && confirm('Forget the symbols you taught? The built-in deck stays.')) { templates.clear(); saveTemplates(); } };

// ---- proposal banner
function renderProposal() {
  queueMicrotask(() => { syncTimer(); renderQuickPick(); });
  const p = proposal, el = $('proposal');
  if (!p) { el.hidden = true; return; }
  el.hidden = false; el.className = 'proposal' + (p.status === 'applied' ? ' applied' : '');
  const pct = Math.round(p.confidence * 100), cardHtml = p.card?.value ? cardSVG(p.card) : cardSVG(null, { back: true });
  el.innerHTML = p.status === 'applied'
    ? `<div class="p-card">${cardHtml}</div><div class="p-text"><b>Played ${esc(p.name)}</b><span class="muted">${p.reason === 'Corrected' ? 'Corrected' : `Read automatically · ${pct}%`}</span></div>
       <div class="p-actions"><button class="btn sm" data-p="fix">Wrong?</button><button class="btn sm ghost" data-p="x">✕</button></div>`
    : `<div class="p-card">${cardHtml}</div><div class="p-text"><b>${esc(p.name)}?</b><span class="muted">${esc(p.reason || '')} · ${pct}%</span></div>
       <div class="p-actions">${p.card?.value ? '<button class="btn sm primary" data-p="ok">✓ Play</button>' : ''}<button class="btn sm" data-p="pick">Pick…</button><button class="btn sm ghost" data-p="x">✕</button></div>`;
}
$('proposal').addEventListener('click', (e) => {
  const b = e.target.closest('[data-p]'); if (!b) return;
  const a = b.dataset.p;
  if (a === 'ok') acceptProposal();
  if (a === 'x') { proposal = null; renderProposal(); }
  if (a === 'pick') openPicker('correct', proposal.card);
  if (a === 'fix') openPicker('fix', proposal.card);
});

// ======================================================================= game panel
const EVENT_TEXT = {
  play: (e, n) => `${n(e.player)} played ${cardName(e.card)}${e.source === 'camera' ? ' 📷' : ''}${e.legal === false ? ' ⚠' : ''}`,
  start: (e) => `Starting card: ${cardName(e.card)}`, bad_start: () => "Wild Draw Four can't start – flip another",
  skip: (e, n) => `${n(e.player)} is skipped`, reverse: (e) => `Direction: ${e.direction === 1 ? 'clockwise' : 'counter-clockwise'}`,
  draw: (e, n) => `${n(e.player)} draws ${e.n}${e.source === 'camera' ? ' 📷' : ''}`, color: (e) => `Colour → ${e.color}${e.source === 'voice' ? ' 🎤' : ''}`, uno: (e, n) => `${n(e.player)}: UNO!`,
  win: (e, n) => `🏆 ${n(e.player)} wins`, new_round: (e) => `Round ${e.round}`, setup: () => 'New game', undo: () => 'Undo', redo: () => 'Redo',
  discard_set: (e) => `Top card set to ${cardName(e.card)}`,
  violation: (e, n) => `⚠ ${e.violation.reason}`, violation_clear: (e, n) => `✓ Warning cleared (${{ corrected: 'fixed on the table', put_back: 'card put back', dismissed: 'dismissed', allowed: 'allowed by host', replaced: 'replaced' }[e.how] || e.how})`,
  uno_check: (e, n) => `${n(e.player)} might be on 1 card – check`, win_check: (e, n) => `${n(e.player)} may have played their last card – confirm`,
  pass: (e, n) => `${n(e.player)} passed${e.drew ? '' : ' (no draw recorded)'}`, count_set: (e, n) => `${n(e.player)}: ${e.cards} cards ✓`,
  amend: (e, n) => `✎ ${n(e.player)}'s ${cardName(e.original)} changed to ${cardName(e.card)}`, draw_seen: (e, n) => `📷 ${n(e.player)} picked up a penalty card`, ghost: (e, n) => `👻 ${n(e.player)} is ${e.on ? 'now a remote seat' : 'back at the table'}`, timeout: (e, n) => `⏱ ${n(e.player)} ran out of time – skipped`,
};
function addLog(e) {
  const f = EVENT_TEXT[e.kind]; if (!f || e.test) return;
  log.unshift(f(e, (i) => game.state.players[i]?.name ?? `Player ${i + 1}`)); log.length = Math.min(log.length, 25);
  $('log').innerHTML = log.map(t => `<li>${esc(t)}</li>`).join('');
}
function renderGame() {
  const g = game.view(), P = g.players, b = $('statusBanner');
  b.className = 'status-banner';
  if (g.status === 'awaiting_start_card') b.innerHTML = `<div>Flip the first card<span class="sub">${esc(g.message || 'The camera reads it – or tap Play card…')}</span></div>`;
  else if (g.status === 'playing') b.innerHTML = `<div>${esc(P[g.current].name)}'s turn <span id="turnTimer" class="turn-timer"></span><span class="sub">Next: ${esc(P[g.next].name)}</span></div>`;
  else if (g.status === 'awaiting_color') {
    b.className += ' choose';
    b.innerHTML = `<div>${esc(P[g.pending_color?.player ?? g.current].name)}: pick a colour</div><div class="wild-btns">${COLORS.map(c => `<button class="wild-btn" style="background:${HEX[c]}" data-wild="${c}">${c.toUpperCase()}</button>`).join('')}</div>`;
  } else if (g.status === 'confirm_win') {
    const w = g.win_check?.player;
    b.className += ' choose';
    b.innerHTML = `<div>Did ${esc(P[w]?.name)} just play their last card?<span class="sub">The count was a guess${P[w]?.unsure_why ? ` (${esc(P[w].unsure_why)})` : ''} – check their hand before anyone is crowned.</span></div>
      <div class="row"><button class="btn primary" data-winyes>Yes – ${esc(P[w]?.name)} wins</button><button class="btn" data-winno>No, they have cards</button></div>`;
  } else if (g.status === 'round_over') b.innerHTML = `<div>🏆 ${esc(P[g.winner]?.name)} wins!</div><button class="btn primary" data-nr>Next round</button>`;
  $('discard').innerHTML = g.discard ? cardSVG(g.discard, { chosen: WILD_VALUES.includes(g.discard.value) ? g.active_color : null }) : '<div class="empty">No card yet</div>';
  $('colorRow').innerHTML = COLORS.map(c => `<button class="color-btn ${g.active_color === c ? 'active' : ''}" style="background:${HEX[c]};color:${HEX[c]}" data-col="${c}"></button>`).join('');
  $('dirIcon').textContent = g.direction === 1 ? '↻' : '↺'; $('dirText').textContent = g.direction === 1 ? 'Clockwise' : 'Counter-clockwise';
  $('roundInfo').textContent = `Round ${g.round}${g.turns ? ` · ${g.turns} turns` : ''}`;
  $('players').innerHTML = P.map((p, i) => `<div class="prow ${i === g.current && g.status !== 'round_over' ? 'current' : ''} ${g.winner === i ? 'winner' : ''}">
    <div class="seat" data-turn="${i}">${i + 1}</div>
    <div class="pname" data-turn="${i}">${p.ghost ? `<span class="ghost-badge ${ghostOnline(i) ? 'on' : ''}" title="Remote ghost player">👻</span>` : ''}${esc(p.name)}${p.cards === 1 && (p.sure || p.ghost) ? '<span class="uno-badge">UNO</span>' : ''}${g.violation?.player === i ? '<span class="warn-badge">⚠</span>' : ''}<small>${p.wins} 🏆${i === g.next && g.status === 'playing' ? ' · next' : ''}</small></div>
    <div class="pctl"><button class="mini" data-adj="${i}" data-d="-1">−</button>${p.sure || p.ghost ? `<b>${p.cards}</b>` : `<b class="unsure" data-sure="${i}" title="${esc(p.unsure_why || 'count is a guess')} – tap to confirm">${p.cards}?</b>`}<button class="mini" data-adj="${i}" data-d="1">+</button><button class="mini" data-uno="${i}">UNO</button><button class="mini" data-win="${i}">🏆</button></div></div>`).join('');
  $('btnUndo').disabled = !g.can_undo; $('btnRedo').disabled = !g.can_redo; $('btnPass').disabled = g.status !== 'playing';
}
$('statusBanner').addEventListener('click', (e) => {
  const w = e.target.closest('[data-wild]'); if (w) act(() => game.chooseColor(w.dataset.wild));
  if (e.target.closest('[data-nr]')) newRound();
  if (e.target.closest('[data-winyes]')) act(() => game.confirmWin());
  if (e.target.closest('[data-winno]')) { const v = prompt(`How many cards does ${pname(game.state.win_check?.player)} still have?`, '1'); if (v != null) act(() => game.rejectWin(+v || 1)); }
});
$('colorRow').addEventListener('click', (e) => { const b = e.target.closest('[data-col]'); if (b) act(() => game.setColor(b.dataset.col)); });
$('btnDir').onclick = () => act(() => game.setDirection(-game.state.direction));
$('players').addEventListener('click', (e) => {
  const t = e.target.closest('[data-turn],[data-adj],[data-uno],[data-win],[data-sure]'); if (!t) return;
  if (t.dataset.adj) act(() => game.adjustCards(+t.dataset.adj, +t.dataset.d));
  else if (t.dataset.sure) {
    const i = +t.dataset.sure, v = prompt(`How many cards does ${pname(i)} have? (count their hand)`, String(game.state.players[i].cards));
    if (v != null && v.trim() !== '' && +v >= 0) act(() => game.confirmCount(i, Math.round(+v)));
  }
  else if (t.dataset.uno) {
    const i = +t.dataset.uno, p = game.state.players[i];
    if (p.cards === 1) act(() => game.callUno(i));
    else if (confirm(`${p.name} has ${p.cards} cards here. Do they really have exactly 1? (sets the count to 1 and calls UNO)`)) act(() => game.callUno(i, true));
  }
  else if (t.dataset.win) { if (confirm(`${game.state.players[+t.dataset.win].name} won this round?`)) act(() => game.declareWinner(+t.dataset.win)); }
  else if (t.dataset.turn) act(() => game.setCurrent(+t.dataset.turn));
});
function newRound() { proposal = null; renderProposal(); detector?.markCommittedCurrent(); act(() => game.newRound()); }
$('btnDraw').onclick = () => act(() => game.draw(1));
$('btnPass').onclick = () => {
  const g = game.state, p = g.players[g.current];
  if (g.status === 'playing' && !game.drewThisTurn() && !p.ghost) {
    // official rules: draw first, then pass. If nobody saw a draw, ask instead of guessing.
    if (confirm(`No draw was recorded for ${p.name}. Did they take a card before passing?\n\nOK = add 1 card and pass · Cancel = pass without a card`)) { if (act(() => game.draw(1))) act(() => game.pass()); return; }
  }
  act(() => game.pass());
};
$('btnPlay').onclick = () => openPicker('play');
$('btnUndo').onclick = () => act(() => game.undo());
$('btnRedo').onclick = () => act(() => game.redo());
$('btnNewRound').onclick = () => { if (game.state.status === 'round_over' || confirm('Abandon this round?')) newRound(); };

// ---- card picker
let pick = { mode: 'play', color: 'red', value: null };
function openPicker(mode, initial) {
  pick = { mode, color: initial?.color && initial.color !== 'wild' ? initial.color : (game.state.active_color || 'red'), value: initial?.value ?? null };
  $('pickerTitle').textContent = { play: `Play for ${game.state.players[game.state.current].name}`, correct: 'Which card was it?', fix: 'Correct the last card' }[mode];
  renderPicker(); $('picker').hidden = false;
}
const picked = () => !pick.value ? null : WILD_VALUES.includes(pick.value) ? { color: 'wild', value: pick.value } : { color: pick.color, value: pick.value };
function renderPicker() {
  $('pickerColors').innerHTML = COLORS.map(c => `<button style="background:${HEX[c]}" class="${pick.color === c ? 'on' : ''}" data-pc="${c}">${c.toUpperCase()}</button>`).join('');
  $('pickerGrid').innerHTML = ALL_VALUES.map(v => `<button class="${pick.value === v ? 'on' : ''}" data-pv="${v}">${cardSVG(WILD_VALUES.includes(v) ? { color: 'wild', value: v } : { color: pick.color, value: v })}</button>`).join('');
  const c = picked(), dis = c ? '' : 'disabled';
  $('pickerFoot').innerHTML = `<span class="sel">${esc(c ? cardName(c) : 'Pick a card')}</span>` + {
    play: `<button class="btn" data-pa="discard" ${dis}>Set top card only</button><button class="btn primary" data-pa="play" ${dis}>Play</button>`,
    correct: `<button class="btn primary" data-pa="accept" ${dis}>Play this</button>`,
    fix: `<button class="btn primary" data-pa="fix" ${dis}>Replace</button>` }[pick.mode];
}
$('picker').addEventListener('click', (e) => {
  if (e.target === $('picker') || e.target.closest('[data-close]')) { $('picker').hidden = true; return; }
  const c = e.target.closest('[data-pc]'); if (c) { pick.color = c.dataset.pc; renderPicker(); return; }
  const v = e.target.closest('[data-pv]'); if (v) { pick.value = v.dataset.pv; renderPicker(); return; }
  const a = e.target.closest('[data-pa]'); const card = picked(); if (!a || !card) return;
  if (a.dataset.pa === 'play') { if (playManual(card)) $('picker').hidden = true; }
  if (a.dataset.pa === 'discard') { if (act(() => game.setDiscard(card), 'Top card corrected')) $('picker').hidden = true; }
  if (a.dataset.pa === 'accept') { acceptProposal(card); $('picker').hidden = true; }
  if (a.dataset.pa === 'fix') { fixLast(card); $('picker').hidden = true; }
});

// ======================================================================= quick-pick pad
// Colour, then card: one tap plays it. If the camera saw a card, its colour is pre-selected and its best
// guess is outlined. "Fix last card" swaps the card the camera auto-played for the one you tap.
const QP_VALUES = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'skip', 'reverse', 'draw2'];
const QP_LABEL = { skip: '⊘', reverse: '⇄', draw2: '+2', wild: 'WILD', wild4: '+4' };
let qpColor = null, qpFix = false;
function renderQuickPick() {
  const g = game.state, p = proposal, box = $('quickPick'); if (!box) return;
  const pending = p && p.status === 'pending';
  const canFix = p && p.status === 'applied' && p.version === gameVersion;
  if (!canFix) qpFix = false;
  const camColor = pending && COLORS.includes(p.card?.color) ? p.card.color : null;
  const color = qpColor || camColor || g.active_color || 'red';
  const guess = (pending || qpFix) && p.card ? p.card : null;
  box.className = 'qp' + (qpFix ? ' fix' : '') + (g.status === 'round_over' || g.status === 'awaiting_color' ? ' off' : '');
  $('qpTitle').textContent = qpFix ? `Replace ${p.name} with…` : pending ? `Camera saw ${p.name} – tap the real card` : g.status === 'awaiting_start_card' ? 'Tap the first card' : `Tap ${g.players[g.current]?.name}'s card`;
  $('qpFix').hidden = !canFix; $('qpFix').textContent = qpFix ? 'Cancel' : 'Fix last card';
  $('qpColors').innerHTML = COLORS.map(c => `<button data-qc="${c}" class="${c === color ? 'on' : ''}" style="background:${HEX[c]}">${c[0].toUpperCase() + c.slice(1)}${c === camColor ? '<span class="qp-cam">📷</span>' : ''}</button>`).join('');
  const isGuess = (v, col) => guess && guess.value === v && (WILD_VALUES.includes(v) || guess.color === col);
  $('qpGrid').innerHTML = QP_VALUES.map(v => `<button data-qv="${v}" class="${isGuess(v, color) ? 'guess' : ''}" style="background:${HEX[color]}">${QP_LABEL[v] || v}</button>`).join('') +
    WILD_VALUES.map(v => `<button data-qv="${v}" class="wild sm${isGuess(v) ? ' guess' : ''}">${QP_LABEL[v]}</button>`).join('');
}
$('quickPick').addEventListener('click', (e) => {
  const c = e.target.closest('[data-qc]'); if (c) { qpColor = c.dataset.qc; renderQuickPick(); return; }
  const v = e.target.closest('[data-qv]'); if (!v) return;
  const val = v.dataset.qv, color = WILD_VALUES.includes(val) ? 'wild' : ($('qpColors').querySelector('.on')?.dataset.qc || 'red');
  const card = { color, value: val };
  if (navigator.vibrate) navigator.vibrate(15);
  if (qpFix) fixLast(card);
  else if (proposal && proposal.status === 'pending') acceptProposal(card);
  else playManual(card);
  qpColor = null; qpFix = false; renderQuickPick();
});
$('qpFix').onclick = () => { qpFix = !qpFix; renderQuickPick(); };

// ======================================================================= players tab
function renderPlayersTab() {
  const g = game.state;
  if (!document.activeElement?.closest('#nameInputs') && document.activeElement !== $('numPlayers')) { $('numPlayers').value = g.players.length; renderNameInputs(g.players.map(p => p.name), g.players.map(p => !!p.ghost)); }
  if (document.activeElement !== $('startCards')) $('startCards').value = g.starting_cards;
  $('scoreBody').innerHTML = g.players.map((p, i) => `<tr><td><b>${esc(p.name)}</b></td><td>${p.wins}</td><td>${p.points}</td><td><input type="number" data-pts="${i}" placeholder="+0"><button class="btn sm" data-addpts="${i}">Add</button></td></tr>`).join('');
}
function renderNameInputs(names, ghosts) {
  const n = Math.max(2, Math.min(10, +$('numPlayers').value || 2));
  const cur = [...document.querySelectorAll('#nameInputs input.nm')].map(i => i.value);
  const curG = ghostsChosen();
  $('nameInputs').innerHTML = Array.from({ length: n }, (_, i) => `<div class="name-row"><input class="nm" maxlength="24" placeholder="Player ${i + 1}" value="${esc((names || cur)[i] ?? '')}">` +
    `<label class="ghost-tog" title="Remote ghost player"><input type="checkbox" data-ghostchk ${(ghosts || curG)[i] ? 'checked' : ''}><span>👻</span></label></div>`).join('');
}
const ghostsChosen = () => [...document.querySelectorAll('#nameInputs [data-ghostchk]')].map(c => c.checked);
$('numPlayers').oninput = () => renderNameInputs();
const names = () => [...document.querySelectorAll('#nameInputs input.nm')].map((i, k) => i.value.trim() || `Player ${k + 1}`);
$('btnStartGame').onclick = () => {
  if (game.state.turns > 0 && !confirm('Start a new game? Scores reset.')) return;
  proposal = null; renderProposal(); detector?.markCommittedCurrent();
  if (act(() => game.setup(names(), +$('startCards').value || 7, true, ghostsChosen()), 'New game – flip the first card')) showTab('play');
};
$('btnRename').onclick = () => {
  const n = names(); if (n.length !== game.state.players.length) { toast('Changing the number of players needs a new game', 'warn'); return; }
  n.forEach((name, i) => { if (name !== game.state.players[i].name) act(() => game.rename(i, name)); });
  ghostsChosen().forEach((on, i) => { if (on !== !!game.state.players[i].ghost) act(() => game.setGhost(i, on)); });
  toast('Players updated', 'ok');
};
$('scoreBody').addEventListener('click', (e) => {
  const b = e.target.closest('[data-addpts]'); if (!b) return;
  const v = parseInt(document.querySelector(`[data-pts="${b.dataset.addpts}"]`).value, 10); if (v) act(() => game.addPoints(+b.dataset.addpts, v));
});
$('btnResetScores').onclick = () => { if (confirm('Reset all scores?')) act(() => game.resetScores()); };

// ======================================================================= table tab
const notFocused = (el) => document.activeElement !== el;
function setTable(v) { Object.assign(settings.table, v); saveSettings(); renderTable(); broadcast(); }
function setProj(v) { Object.assign(settings.projection, v); saveSettings(); renderTable(); broadcast(); }
function renderTable() {
  const t = settings.table, p = settings.projection;
  document.querySelectorAll('#shapeRow button').forEach(b => b.classList.toggle('on', b.dataset.shape === t.shape));
  const circle = t.shape === 'circle', square = t.shape === 'square';
  $('lblDiameter').hidden = !circle; $('lblWidth').hidden = circle; $('lblLength').hidden = circle || square;
  $('lblWidth').firstChild.textContent = square ? 'Side ' : 'Width ';
  for (const [id, v] of [['unit', t.unit], ['tWidth', t.width], ['tLength', t.length], ['tDiameter', t.diameter], ['ifaceMode', t.interface_mode], ['iWidth', t.interface_width], ['iHeight', t.interface_height]]) if (notFocused($(id))) $(id).value = v;
  $('lblIw').hidden = $('lblIh').hidden = t.interface_mode !== 'custom';
  $('customEditor').hidden = t.shape !== 'custom'; if (t.shape === 'custom') drawCustom();
  $('calibMode').checked = calibrationMode;
  for (const [id, v, f] of [['pMargin', p.margin, x => x + '%'], ['pSeatOff', p.seat_offset, x => x + '°'], ['pScale', p.ui_scale, x => '×' + (+x).toFixed(2)]]) { if (notFocused($(id))) $(id).value = v; $(id + 'V').textContent = f(v); }
  $('pSeatDir').value = String(p.seat_direction); $('pHub').value = p.hub; $('pOutline').checked = p.show_shape_outline;
  $('pPattern').value = p.calib_pattern || 'grid'; $('pMode').value = p.mode || 'game';
  $('calibBox').style.aspectRatio = `${p.screen[0]} / ${p.screen[1]}`;
  if (!dragging) corners = p.corners.map(c => [...c]);
  drawHandles();
}
$('shapeRow').addEventListener('click', (e) => { const b = e.target.closest('[data-shape]'); if (b) setTable(b.dataset.shape === 'square' ? { shape: 'square', length: settings.table.width } : { shape: b.dataset.shape }); });
$('unit').onchange = (e) => {
  const t = settings.table, f = e.target.value === 'in' && t.unit === 'cm' ? 1 / 2.54 : e.target.value === 'cm' && t.unit === 'in' ? 2.54 : 1, r = x => Math.round(x * f * 10) / 10;
  setTable({ unit: e.target.value, width: r(t.width), length: r(t.length), diameter: r(t.diameter), interface_width: r(t.interface_width), interface_height: r(t.interface_height) });
};
for (const [id, key] of [['tWidth', 'width'], ['tLength', 'length'], ['tDiameter', 'diameter'], ['iWidth', 'interface_width'], ['iHeight', 'interface_height']]) {
  $(id).onchange = (e) => { const v = parseFloat(e.target.value); if (!(v >= 10 && v <= 2000)) { toast('Enter a size between 10 and 2000', 'warn'); renderTable(); return; } const o = { [key]: v }; if (key === 'width' && settings.table.shape === 'square') o.length = v; setTable(o); };
}
$('ifaceMode').onchange = (e) => setTable({ interface_mode: e.target.value });
$('calibMode').onchange = (e) => { calibrationMode = e.target.checked; syncTimer(); };
$('pPattern').onchange = (e) => setProj({ calib_pattern: e.target.value });
$('pMode').onchange = (e) => setProj({ mode: e.target.value });
$('pMargin').oninput = (e) => setProj({ margin: +e.target.value });
$('pSeatOff').oninput = (e) => setProj({ seat_offset: +e.target.value });
$('pScale').oninput = (e) => setProj({ ui_scale: +e.target.value });
$('pSeatDir').onchange = (e) => setProj({ seat_direction: +e.target.value });
$('pHub').onchange = (e) => setProj({ hub: e.target.value });
$('pOutline').onchange = (e) => setProj({ show_shape_outline: e.target.checked });
document.querySelectorAll('[data-anim]').forEach(b => b.onclick = () => {
  const g = game.state, k = b.dataset.anim, p = (g.current + 1) % g.players.length;
  const col = COLORS[(COLORS.indexOf(g.active_color) + 1) % 4] || 'blue';
  const evs = k === 'draw2' ? [{ kind: 'draw', n: 2, forced: true }] : k === 'draw4' ? [{ kind: 'draw', n: 4, forced: true }]
    : k === 'color' ? [{ kind: 'color', color: col }] : k === 'wild4' ? [{ kind: 'draw', n: 4, forced: true }, { kind: 'color', color: col }]
    : k === 'reverse' ? [{ kind: 'reverse', direction: -g.direction }] : [{ kind: k }];
  if (!link.send({ type: 'events', events: evs.map(ev => ({ ...ev, player: p, test: true, t: Date.now() })), game: game.view() })) toast('Connect to the table first', 'warn');
});

// ---- calibration corners
let corners = settings.projection.corners.map(c => [...c]), dragging = -1;
function drawHandles() {
  const svg = $('calibSvg'), W = svg.clientWidth, H = svg.clientHeight; if (!W) return;
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  const pts = corners.map(([x, y]) => [x * W, y * H]), L = ['TL', 'TR', 'BR', 'BL'];
  svg.innerHTML = `<polygon points="${pts.map(p => p.join(',')).join(' ')}" fill="rgba(255,207,46,.08)" stroke="#ffcf2e" stroke-width="2" stroke-dasharray="6 4"/>` +
    pts.map(([x, y], i) => `<circle class="handle" data-h="${i}" cx="${x}" cy="${y}" r="15"/><text x="${x}" y="${y + 4}" text-anchor="middle" font-size="10" font-weight="800" pointer-events="none">${L[i]}</text>`).join('');
}
new ResizeObserver(drawHandles).observe($('calibSvg'));
$('calibSvg').addEventListener('pointerdown', (e) => { const h = e.target.closest('[data-h]'); if (h) { dragging = +h.dataset.h; $('calibSvg').setPointerCapture(e.pointerId); } });
let cTimer = null;
$('calibSvg').addEventListener('pointermove', (e) => {
  if (dragging < 0) return;
  const r = $('calibSvg').getBoundingClientRect(), next = corners.map(c => [...c]);
  next[dragging] = [Math.min(1.2, Math.max(-0.2, (e.clientX - r.left) / r.width)), Math.min(1.2, Math.max(-0.2, (e.clientY - r.top) / r.height))];
  if (!isConvexQuad(next)) return;
  corners = next; drawHandles();
  clearTimeout(cTimer); cTimer = setTimeout(pushCorners, 50);
});
$('calibSvg').addEventListener('pointerup', () => { if (dragging >= 0) { dragging = -1; pushCorners(); } });
function pushCorners() { settings.projection.corners = corners.map(([x, y]) => [+x.toFixed(4), +y.toFixed(4)]); saveSettings(); broadcast(); }
const scr = () => settings.projection.screen;
const iAspect = () => { const [w, h] = interfaceSize(settings.table); return w / h; };
$('cFit').onclick = () => { corners = fitCorners(iAspect(), scr()[0] / scr()[1], 0.03); drawHandles(); pushCorners(); };
$('cReset').onclick = () => { corners = fitCorners(iAspect(), scr()[0] / scr()[1], 0.12); drawHandles(); pushCorners(); };
document.querySelectorAll('[data-move]').forEach(b => b.onclick = () => { const [dx, dy] = b.dataset.move.split(',').map(Number); corners = moveCorners(corners, dx * 0.005, dy * 0.005); drawHandles(); pushCorners(); });
document.querySelectorAll('[data-scale]').forEach(b => b.onclick = () => { corners = scaleCorners(corners, +b.dataset.scale); drawHandles(); pushCorners(); });
document.querySelectorAll('[data-rot]').forEach(b => b.onclick = () => { corners = rotateCorners(corners, +b.dataset.rot, scr()[0] / scr()[1]); drawHandles(); pushCorners(); });

// ---- custom shape editor
const cc = $('customCanvas'); let cDrag = -1, lastTap = 0;
function cBox() { const t = settings.table, W = cc.width, H = cc.height, a = Math.max(0.2, Math.min(5, t.width / t.length)), pad = 22; let w = W - 2 * pad, h = w / a; if (h > H - 2 * pad) { h = H - 2 * pad; w = h * a; } return { x: (W - w) / 2, y: (H - h) / 2, w, h }; }
function drawCustom() {
  const ctx = cc.getContext('2d'), b = cBox(), pts = settings.table.custom_points;
  ctx.clearRect(0, 0, cc.width, cc.height); ctx.strokeStyle = '#33334d'; ctx.setLineDash([4, 4]); ctx.strokeRect(b.x, b.y, b.w, b.h); ctx.setLineDash([]);
  ctx.beginPath(); pts.forEach(([x, y], i) => i ? ctx.lineTo(b.x + x * b.w, b.y + y * b.h) : ctx.moveTo(b.x + x * b.w, b.y + y * b.h)); ctx.closePath();
  ctx.fillStyle = 'rgba(34,166,90,.25)'; ctx.fill(); ctx.strokeStyle = '#38d27a'; ctx.lineWidth = 2; ctx.stroke();
  pts.forEach(([x, y]) => { ctx.beginPath(); ctx.arc(b.x + x * b.w, b.y + y * b.h, 9, 0, 7); ctx.fillStyle = '#ffcf2e'; ctx.fill(); });
}
const cPos = (e) => { const r = cc.getBoundingClientRect(), b = cBox(), px = (e.clientX - r.left) * cc.width / r.width, py = (e.clientY - r.top) * cc.height / r.height; return [(px - b.x) / b.w, (py - b.y) / b.h, px, py]; };
const nearest = (e) => { const [, , px, py] = cPos(e), b = cBox(); let best = -1, bd = 22; settings.table.custom_points.forEach(([x, y], i) => { const d = Math.hypot(b.x + x * b.w - px, b.y + y * b.h - py); if (d < bd) { bd = d; best = i; } }); return best; };
cc.addEventListener('pointerdown', (e) => {
  const now = Date.now(), dbl = now - lastTap < 320; lastTap = now;
  const pts = settings.table.custom_points, i = nearest(e);
  if (dbl) {
    if (i >= 0 && pts.length > 3) pts.splice(i, 1);
    else if (i < 0) { const [x, y] = cPos(e); let best = 0, bd = Infinity; pts.forEach((a, k) => { const b2 = pts[(k + 1) % pts.length], dx = b2[0] - a[0], dy = b2[1] - a[1], L = dx * dx + dy * dy || 1, t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / L)), d = Math.hypot(x - a[0] - t * dx, y - a[1] - t * dy); if (d < bd) { bd = d; best = k; } }); pts.splice(best + 1, 0, [+x.toFixed(3), +y.toFixed(3)]); }
    setTable({ custom_points: pts }); return;
  }
  cDrag = i; if (i >= 0) cc.setPointerCapture(e.pointerId);
});
cc.addEventListener('pointermove', (e) => { if (cDrag < 0) return; const [x, y] = cPos(e); settings.table.custom_points[cDrag] = [Math.min(1, Math.max(0, +x.toFixed(3))), Math.min(1, Math.max(0, +y.toFixed(3)))]; drawCustom(); });
cc.addEventListener('pointerup', () => { if (cDrag >= 0) { cDrag = -1; setTable({ custom_points: settings.table.custom_points }); } });
const PRESETS = { hex: [[.25, 0], [.75, 0], [1, .5], [.75, 1], [.25, 1], [0, .5]], oct: [[.3, 0], [.7, 0], [1, .3], [1, .7], [.7, 1], [.3, 1], [0, .7], [0, .3]],
  l: [[0, 0], [.55, 0], [.55, .5], [1, .5], [1, 1], [0, 1]], d: [[0, 0], [.6, 0], [.8, .05], [.95, .2], [1, .5], [.95, .8], [.8, .95], [.6, 1], [0, 1]] };
document.querySelectorAll('[data-preset]').forEach(b => b.onclick = () => setTable({ custom_points: PRESETS[b.dataset.preset] }));

// ======================================================================= settings tab
function renderSettings() {
  const v = settings.vision;
  $('vEnabled').checked = v.enabled; $('vAuto').checked = v.auto_apply;
  $('vThresh').value = v.auto_threshold; $('vThreshV').textContent = Math.round(v.auto_threshold * 100) + '%';
  $('vStable').value = v.stable_frames; $('vStableV').textContent = v.stable_frames;
  $('tEnabled').checked = !!settings.timer.enabled; $('tSeconds').value = settings.timer.seconds; $('tSecondsV').textContent = settings.timer.seconds + ' s';
  $('tSound').checked = !!settings.timer.sound; $('sEnabled').checked = !!settings.sound.enabled;
  $('sVolume').value = settings.sound.volume; $('sVolumeV').textContent = Math.round(settings.sound.volume * 100) + '%';
  $('vInstant').checked = v.instant !== false; $('vDraw').checked = !!v.draw_detect; $('vDrawInfo').textContent = v.draw_roi ? 'Draw pile area set' : 'Set it with “▦ Draw pile” on the camera view';
  $('selFacing').value = settings.camera.facing; $('selRes').value = String(settings.camera.res); $('chkTorch').checked = !!settings.camera.torch;
}
const setVision = (o) => { Object.assign(settings.vision, o); saveSettings(); renderSettings(); };
$('vEnabled').onchange = (e) => setVision({ enabled: e.target.checked });
$('vAuto').onchange = (e) => setVision({ auto_apply: e.target.checked });
$('vThresh').oninput = (e) => setVision({ auto_threshold: +e.target.value });
$('vStable').oninput = (e) => setVision({ stable_frames: +e.target.value });
$('vDraw').onchange = (e) => setVision({ draw_detect: e.target.checked });
$('vInstant').onchange = (e) => setVision({ instant: e.target.checked });
const setTimerS = (o) => { Object.assign(settings.timer, o); saveSettings(); renderSettings(); syncTimer(); };
const setSound = (o) => { Object.assign(settings.sound, o); saveSettings(); renderSettings(); broadcast(); };
$('tEnabled').onchange = (e) => setTimerS({ enabled: e.target.checked });
$('tSeconds').oninput = (e) => setTimerS({ seconds: +e.target.value });   // applies from the next turn
$('tSound').onchange = (e) => setTimerS({ sound: e.target.checked });
$('sEnabled').onchange = (e) => setSound({ enabled: e.target.checked });
$('sVolume').oninput = (e) => setSound({ volume: +e.target.value });
$('btnSoundTest').onclick = () => { if (!link.send({ type: 'sound_test' })) toast('Connect to the table first', 'warn'); };
$('selFacing').onchange = (e) => { settings.camera.facing = e.target.value; saveSettings(); if (stream) startCamera(); };
$('selRes').onchange = (e) => { settings.camera.res = +e.target.value; saveSettings(); if (stream) startCamera(); };
$('chkTorch').onchange = (e) => { settings.camera.torch = e.target.checked; saveSettings(); applyTorch(); };
$('btnResetAll').onclick = () => { if (confirm('Erase settings, game, learned symbols and pairing on this phone?')) { Object.keys(localStorage).filter(k => k.startsWith('unolive.')).forEach(k => localStorage.removeItem(k)); location.reload(); } };

// ======================================================================= fair play: warnings, checks, history
// One alert box under the camera for anything that needs a human: a warning on the table (illegal play,
// switched card, take-back) or a card count the engine isn't sure about.
function renderAlert() {
  const el = $('alert'); if (!el) return;
  const g = game.state, v = g.violation;
  if (v) {
    const card = v.card ? cardSVG(v.card) : '', orig = v.original ? cardSVG(v.original) : '';
    const btns = {
      illegal: `<button class="btn sm" data-al="taken">Card taken back</button><button class="btn sm" data-al="misread">Misread – pick card</button><button class="btn sm" data-al="allow">Allow anyway</button>`,
      takeback: `<button class="btn sm primary" data-al="putback">It's back ✓</button>${v.could_be_play ? `<button class="btn sm" data-al="isplay">No – ${esc(pname(g.current))} played ${esc(cardLabel(v.card))}</button>` : ''}<button class="btn sm" data-al="dismiss">Dismiss</button>`,
      switch: `<button class="btn sm primary" data-al="putback">Original put back ✓</button><button class="btn sm" data-al="amend">Allow the change</button><button class="btn sm" data-al="dismiss">Keep original</button>`,
    }[v.kind] || `<button class="btn sm" data-al="dismiss">Dismiss</button>`;
    const title = { illegal: 'Illegal play', takeback: 'Card taken back', switch: 'Card switched' }[v.kind] || 'Check the table';
    el.hidden = false; el.className = 'alert bad';
    el.innerHTML = `<div class="al-cards">${orig}${orig && card ? '<span>→</span>' : ''}${card}</div><div class="al-text"><b>⚠ ${title} · ${esc(pname(v.player))}</b><span>${esc(v.reason)}</span><span class="muted small">Shown on the table until it's fixed. The game is paused.</span></div><div class="al-actions">${btns}</div>`;
    return;
  }
  if (unoAsk) {
    const p = g.players[unoAsk.player];
    el.hidden = false; el.className = 'alert warn';
    el.innerHTML = `<div class="al-text"><b>Is ${esc(p?.name)} down to 1 card?</b><span>Their count is a guess${p?.unsure_why ? ` (${esc(p.unsure_why)})` : ''}, so UNO wasn't announced.</span></div>
      <div class="al-actions"><button class="btn sm primary" data-al="unoyes">Yes – UNO!</button><button class="btn sm" data-al="unono">No – set count</button><button class="btn sm ghost" data-al="unox">✕</button></div>`;
    return;
  }
  el.hidden = true; el.innerHTML = '';
}
$('alert').addEventListener('click', (e) => {
  const b = e.target.closest('[data-al]'); if (!b) return;
  const a = b.dataset.al, v = game.state.violation;
  if (a === 'taken' || a === 'dismiss') act(() => game.resolveViolation(a === 'taken' ? 'corrected' : 'dismissed'));
  else if (a === 'putback') act(() => game.resolveViolation('put_back'));
  else if (a === 'misread') { const c = v?.card; act(() => game.resolveViolation('dismissed')); openPicker('play', c); }
  else if (a === 'allow' && v?.card) { if (confirm(`Allow ${cardLabel(v.card)} even though it breaks the rules? This is logged as an override.`)) { camQuad = proposal?.quad || null; act(() => game.play(v.card, 'camera', null, { force: true })); } }
  else if (a === 'isplay' && v?.card) { const c = v.card; act(() => game.resolveViolation('dismissed')); pile.clearLifted(); camQuad = proposal?.quad || null; playManual(c, 'camera'); }
  else if (a === 'amend' && v?.card) {
    if (!confirm(`Replace ${pname(v.player)}'s ${cardLabel(v.original)} with ${cardLabel(v.card)}? This is logged.`)) return;
    try { afterGame(game.amendLastPlay(v.card, 'player switched card – allowed by host')); }
    catch (err) { toast(err instanceof IllegalPlay ? `Can't allow it: ${err.message}` : err.message, 'bad'); }
  }
  else if (a === 'unoyes') { const i = unoAsk.player; unoAsk = null; act(() => game.confirmUno(i)); }
  else if (a === 'unono') { const i = unoAsk.player, n = prompt(`How many cards does ${pname(i)} have?`, '2'); if (n != null) { unoAsk = null; act(() => game.confirmCount(i, Math.max(0, Math.round(+n) || 0))); } }
  else if (a === 'unox') { unoAsk = null; renderAlert(); }
  syncTimer();
});

// ---- permanent event history (survives undo; corrections and warnings can be reviewed)
const AUDIT_TEXT = {
  play: (a, n) => `${n(a.player)} played ${cardName(a.card)}${a.source === 'camera' ? ' 📷' : a.source === 'ghost' ? ' 👻' : ''}${a.conf != null ? ` · ${Math.round(a.conf * 100)}%` : ''} 🔒`,
  start: (a) => `Starting card ${cardName(a.card)} 🔒`, override: (a, n) => `⚠ OVERRIDE: ${n(a.player)} played ${cardName(a.card)} – ${a.note}`,
  violation: (a) => `⚠ ${a.reason}`, violation_resolved: (a, n) => `✓ ${{ illegal: 'Illegal play', takeback: 'Take-back', switch: 'Switch' }[a.vkind] || 'Warning'} (${n(a.player)}) – ${a.how.replace('_', ' ')}`,
  amend: (a, n) => `✎ ${n(a.player)}'s ${cardName(a.original)} → ${cardName(a.card)} (${a.reason})`, amend_refused: (a, n) => `✎ Change refused: ${a.reason}`,
  draw: (a, n) => `${n(a.player)} drew ${a.n}${a.source === 'camera' ? ` 📷${a.sure ? '' : ' (unsure)'}` : ''}`, draw_seen: (a, n) => `📷 ${n(a.player)} picked up ${a.n} penalty card${a.n > 1 ? 's' : ''}`,
  count_unsure: (a, n) => `? ${n(a.player)}'s count is a guess – ${a.reason}`, count_confirmed: (a, n) => `✓ ${n(a.player)} has ${a.cards} cards (checked)`,
  adjust_cards: (a, n) => `${n(a.player)} set to ${a.cards} cards`, uno_check: (a, n) => `? ${n(a.player)} might be on UNO`, uno_confirmed: (a, n) => `UNO confirmed for ${n(a.player)}`,
  uno_called: (a, n) => `UNO called for ${n(a.player)}`, win_check: (a, n) => `? ${n(a.player)} might have won – asked`, win_confirmed: (a, n) => `✓ ${n(a.player)} confirmed winner`,
  win_rejected: (a, n) => `✗ ${n(a.player)} still had ${a.cards} card${a.cards > 1 ? 's' : ''}`, win: (a, n) => `🏆 ${n(a.player)} won round ${a.round}`, win_manual: (a, n) => `🏆 ${n(a.player)} declared winner by hand`,
  color: (a, n) => `Colour ${a.color}${a.source === 'voice' ? ' 🎤' : ''}`, pass: (a, n) => `${n(a.player)} passed${a.drew ? '' : ' without a recorded draw'}`, timeout: (a, n) => `⏱ ${n(a.player)} timed out`,
  undo: (a) => `↶ Undo${a.undid ? ` (${a.undid}${a.card ? ' ' + cardName(a.card) : ''})` : ''}`, redo: () => '↷ Redo', set_turn: (a, n) => `Turn set to ${n(a.player)}`,
  set_top_card: (a) => `Top card set to ${cardName(a.card)}`, set_color: (a) => `Colour set to ${a.color}`, new_round: (a) => `— Round ${a.round} —`, setup: () => '— New game —', bad_start: () => 'Wild +4 flipped as first card – reflip',
};
const WARN_KINDS = new Set(['override', 'violation', 'violation_resolved', 'amend', 'amend_refused', 'count_unsure', 'uno_check', 'win_check', 'win_rejected', 'undo', 'redo', 'set_turn', 'set_top_card', 'adjust_cards', 'win_manual']);
let historyWarnOnly = false;
function renderHistory() {
  const box = $('history'); if (!box || $('historyCard').hidden) return;
  const n = (i) => i == null ? 'Table' : pname(i);
  const rows = game.auditLog().slice().reverse().filter(a => AUDIT_TEXT[a.kind] && (!historyWarnOnly || WARN_KINDS.has(a.kind))).slice(0, 120);
  box.innerHTML = rows.map(a => `<li class="${WARN_KINDS.has(a.kind) ? 'w' : ''}"><time>${new Date(a.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</time>${esc(AUDIT_TEXT[a.kind](a, n))}</li>`).join('') || '<li class="muted">Nothing yet</li>';
}
$('btnHistory').onclick = () => { $('historyCard').hidden = !$('historyCard').hidden; $('btnHistory').classList.toggle('on', !$('historyCard').hidden); renderHistory(); };
$('histWarn').onchange = (e) => { historyWarnOnly = e.target.checked; renderHistory(); };

// ======================================================================= voice colour for wild cards
let voiceState = null;    // { state, text, msg } – shown on the phone and the table
const voice = new VoiceColor({
  lang: settings.voice.lang,
  onColor: (color, text, tok) => {
    const g = game.state;
    if (g.status !== 'awaiting_color' || tok !== voiceToken()) return;   // a late answer for an old wild
    if (act(() => game.chooseColor(color, 'voice'))) toast(`🎤 Heard “${text}” → ${color.toUpperCase()}`, 'ok');
  },
  onUpdate: (u) => { voiceState = u; renderVoice(); broadcastSoon(); },
});
const voiceToken = () => `${game.state.round}:${game.state.play_id}`;
function voiceSync() {
  const g = game.state, chooser = g.players[g.pending_color?.player];
  const want = settings.voice.enabled && g.status === 'awaiting_color' && chooser && !chooser.ghost;
  if (want) { if (!voice.active || voice.token !== voiceToken()) { voiceState = { state: 'listening', text: '' }; voice.start(voiceToken()); } }
  else if (voice.active || voiceState) { voice.stop(); voiceState = null; }
  renderVoice();
}
function renderVoice() {
  const el = $('voiceLive'); if (!el) return;
  const g = game.state;
  if (!voiceState || g.status !== 'awaiting_color') { el.hidden = true; return; }
  el.hidden = false;
  el.className = 'voice-live ' + voiceState.state;
  el.innerHTML = `🎤 ${voiceState.state === 'listening' ? `Listening for a colour…${voiceState.text ? ` <i>“${esc(voiceState.text)}”</i>` : ''}` : voiceState.state === 'heard' ? `Heard ${esc(voiceState.color)}` : esc(voiceState.msg || '')}`;
}
let bcT = null; const broadcastSoon = () => { clearTimeout(bcT); bcT = setTimeout(broadcast, 60); };
function renderVoiceSettings() {
  const ok = voiceSupported();
  $('voEnabled').checked = !!settings.voice.enabled; $('voEnabled').disabled = !ok; $('voLang').value = settings.voice.lang;
  $('voSupport').textContent = ok ? (settings.voice.enabled ? 'On – listens only while a wild colour is being chosen.' : 'Off') : "This browser has no speech recognition. iPhone: Settings → Siri → turn on Siri / Dictation, use Safari. Android: Chrome.";
}
$('voEnabled').onchange = async (e) => {
  if (e.target.checked) {
    try { await voice.permit(); } catch { toast('Microphone permission denied – allow it in the browser settings', 'bad'); e.target.checked = false; return; }
  }
  settings.voice.enabled = e.target.checked; saveSettings(); renderVoiceSettings(); voiceSync();
};
$('voLang').onchange = (e) => { settings.voice.lang = e.target.value; voice.lang = e.target.value; saveSettings(); };
$('btnVoiceTest').onclick = async () => {
  if (!voiceSupported()) { toast('No speech recognition in this browser', 'bad'); return; }
  try { await voice.permit(); } catch { toast('Microphone permission denied', 'bad'); return; }
  const t = new VoiceColor({ lang: settings.voice.lang, onColor: (c, text) => { $('voTest').textContent = `Heard “${text}” → ${c.toUpperCase()} ✓`; },
    onUpdate: (u) => { if (u.state !== 'heard') $('voTest').textContent = u.state === 'listening' ? `Listening… ${u.text || ''}` : (u.msg || ''); } });
  t.start('test'); setTimeout(() => t.stop(), 9000);
};

// ======================================================================= tabs + boot
function showTab(name) {
  document.querySelectorAll('#tabbar button').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('.pane').forEach(p => (p.hidden = p.dataset.pane !== name));
  if (name === 'table') requestAnimationFrame(() => { renderTable(); });
  if (name === 'teach') renderAI();
}
$('tabbar').addEventListener('click', (e) => { const b = e.target.closest('[data-tab]'); if (b) showTab(b.dataset.tab); });

renderGame(); renderPlayersTab(); renderTable(); renderSettings(); renderChips(); syncTimer(false); renderQuickPick(); renderGhosts(); renderAlert(); renderVoiceSettings();
{
  const fromHash = location.hash.replace('#', '').trim();
  const code = fromHash || LS.get('code', '');
  if (fromHash) { LS.set('code', fromHash.toUpperCase()); history.replaceState(null, '', location.pathname + location.search); }
  if (code) { $('codeInput').value = code; link.connect(code); } else { link.setStatus('idle'); showTab('settings'); }
}
if (new URLSearchParams(location.search).get('autostart') === '1') startCamera();
window.__unoBooted = true;   // tells the boot guard in phone.html that every button is wired up
export { game, settings, handleReading, onNewCard };   // handy for debugging and the browser tests
