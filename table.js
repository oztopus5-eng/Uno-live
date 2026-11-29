// UNO LIVE · table display (iPad → projector).
// Everything on the table is drawn on one low-resolution canvas that the browser scales up without
// smoothing, so it looks like a real pixel-art game. The phone runs the UNO engine; this page only
// draws what the engine says happened (state + events) – it never guesses.
import { cardSVG, HEX, GLOW, COLORS, WILD_VALUES } from './cards.js';
import { cornerPinCSS, interfaceSize, shapePolygon, seatLayout, polygonToClipPath, isConvexQuad, shapeCenter, pointInPolygon } from './geometry.js';
import { TableHost, newCode } from './link.js';
import { textSprite, measure } from './pixelfont.js';
import * as sfx from './sfx.js';
import qrcode from './qrcode.mjs';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const DEMO = params.has('demo');
const stage = $('stage'), cv = $('px'), ctx = cv.getContext('2d');
const W = 1600;                 // stage design width (px); height follows the table's aspect ratio
const P = 4;                    // one art pixel = 4 stage px
const PURPLE = '#b45cff', PURPLE_HI = '#e2b8ff', GOLD = '#ffd23f';

let S = null;                   // latest state from the phone: { game, settings, calibration_mode, timer }
let L = null;                   // layout derived from S
let liveCorners = null, dragging = -1;

// ================================================================ link to the phone
let code = localStorage.getItem('unolive.tablecode');
if (!code) { code = newCode(); localStorage.setItem('unolive.tablecode', code); }
let host = null;
if (!DEMO) {
  host = new TableHost(code);
  const phoneUrl = new URL('phone.html', location.href);
  phoneUrl.search = location.search; phoneUrl.hash = code;
  $('pairCode').textContent = code;
  $('pairUrl').textContent = phoneUrl.href.replace(/^https?:\/\//, '').replace(/#.*/, '');
  const q = qrcode(0, 'M'); q.addData(phoneUrl.href); q.make();
  $('pairQr').innerHTML = q.createSvgTag({ cellSize: 8, margin: 2, scalable: true });
  host.on('status', (st) => {
    const txt = { starting: 'Starting…', waiting: 'Waiting for the phone…', connected: 'Phone connected', reconnecting: 'Reconnecting…', offline: 'No internet – needed once to connect' }[st] || st;
    $('pairStatus').textContent = txt;
    document.body.classList.toggle('linked', st === 'connected');
    $('linkBadge').hidden = st === 'connected' || !S;
    $('linkBadge').textContent = st === 'connected' ? '' : `Phone disconnected · reconnecting · code ${code}`;
  });
  host.on('connected', hello);
  host.on('message', onMessage);
  $('btnNewCode').onclick = () => { sfx.play('ui'); if (confirm('Make a new pairing code?')) { localStorage.removeItem('unolive.tablecode'); location.reload(); } };
}
function hello() { host?.send({ type: 'hello', screen: [innerWidth, innerHeight] }); }
function send(m) { host?.send(m); }

function onMessage(m) {
  if (m.type === 'state') {
    const prev = S; S = m.state;
    if (S.timer) setTimer(S.timer);
    if (dragging < 0) liveCorners = null;
    document.body.classList.add('has-state');
    applySoundSettings();
    relayout(prev);
  } else if (m.type === 'events') {
    if (S) { S.game = m.game; relayout(S); }
    const drawn = new Set(m.events.filter(e => e.kind === 'draw' && e.forced).map(e => e.player));
    m.events.filter(e => !(e.kind === 'skip' && drawn.has(e.player))).forEach(onEvent);
  } else if (m.type === 'sound_test') {
    sfx.play('uno');
  } else if (m.type === 'new_code') {
    localStorage.removeItem('unolive.tablecode'); location.reload();
  }
}
let rt = null;
addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => { hello(); relayout(S); }, 150); });

function applySoundSettings() {
  const s = S?.settings?.sound; if (!s) return;
  sfx.setEnabled(s.enabled && !localMute); sfx.setVolume(s.volume ?? 0.7);
}
let localMute = false;

// ================================================================ timer (driven by the engine on the phone)
let TM = null, lastSec = null;
function setTimer(t) { TM = { ...t, deadline: performance.now() + (t.remaining_ms || 0), at: performance.now() }; }
function timerLeft(now) { if (!TM || !TM.running) return null; return TM.paused ? TM.remaining_ms : Math.max(0, TM.deadline - now); }

// ================================================================ layout
const rgb = (hex) => { const n = parseInt(hex.slice(1), 16); return [n >> 16 & 255, n >> 8 & 255, n & 255]; };
const hexOf = ([r, g, b]) => '#' + [r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
const activeHex = () => S?.game?.active_color ? GLOW[S.game.active_color] : '#8888aa';
const mode = () => S?.settings?.projection?.mode || 'game';
const minimal = () => mode() === 'minimal';

function relayout(prev) {
  if (!S) return;
  const calib = !!S.calibration_mode;
  document.body.classList.toggle('calib', calib);
  const t = S.settings.table, p = S.settings.projection, g = S.game;
  const [iw, ih] = interfaceSize(t);
  const H = Math.round(Math.max(200, Math.min(W * 4, W * ih / iw)));
  const minD = Math.min(W, H);
  const pxPerCm = W / (iw * (t.unit === 'in' ? 2.54 : 1));
  const scale = +p.ui_scale || 1;
  const size = (cm, lo, hi) => Math.max(minD * lo, Math.min(minD * hi, cm * pxPerCm * scale));
  const marginPx = (+p.margin / 100) * minD;
  const font = size(2.8, 0.024, 0.065);
  const ts = Math.max(1, Math.round(font / (P * 7)));          // text scale in art pixels
  const plateH = 7 * ts + 8;                                    // art px
  const round = t.shape === 'circle' || t.shape === 'oval';
  const seatInset = marginPx + font * 0.9 + (plateH / 2 + 7 + (round ? 8 : 0)) * P;   // curved edges come closer to a plate's ends
  const seatsStage = seatLayout(t, W, H, g.players.length, { inset: seatInset, offsetDeg: +p.seat_offset || 0, direction: +p.seat_direction || 1 });
  const centerStage = shapeCenter(t, W, H);
  const ringPoly = shapePolygon(t, W, H, marginPx + font * 0.9, 160).map(([x, y]) => [x / P, y / P]);
  L = {
    W, H, cw: Math.ceil(W / P), ch: Math.ceil(H / P), minD: minD / P, ts, plateH, calib,
    center: [centerStage[0] / P, centerStage[1] / P],
    R: Math.max(16, size(10, 0.085, 0.2) / P),
    seats: fitSeats(seatsStage.map(s => ({ ...s, x: s.x / P, y: s.y / P })), ringPoly, g.players, ts, plateH, centerStage.map(v => v / P)),
    outer: shapePolygon(t, W, H, 0).map(([x, y]) => [x / P, y / P]),
    outerStage: shapePolygon(t, W, H, 0), innerStage: shapePolygon(t, W, H, marginPx),
    ring: buildPath(ringPoly), seatDir: +p.seat_direction || 1, proj: p, table: t,
  };
  stage.style.width = W + 'px'; stage.style.height = H + 'px';
  if (cv.width !== L.cw || cv.height !== L.ch) { cv.width = L.cw; cv.height = L.ch; makeStars(); }
  stage.style.clipPath = calib ? 'none' : polygonToClipPath(L.outerStage, W, H);
  applyTransform();
  renderCalib(calib);
  drawHandles();
  // snap direction when it changed without a reverse event (undo, manual override)
  const sign = L.seatDir * (g.direction || 1);
  if (!REV && !pendingReverse && arrowSign !== sign) arrowSign = sign;
  const ac = activeHex(); if (ac !== lastActiveHex) { lastActiveHex = ac; targetColor = rgb(ac); }
  ensureDiscardRaster();
}

// Corners and concave bits can push a name plate past the arrow ring: slide it inward until it fits.
function fitSeats(seats, ringPoly, players, ts, plateH, center) {
  return seats.map((s, i) => {
    const w = measure(players[i]?.name || '', ts).w + 10 * ts + 30, h = plateH + 7 * ts + 10;
    const a = s.angle * Math.PI / 180, cos = Math.cos(a), sin = Math.sin(a);
    const pts = [[-w / 2, -h / 2 - 4], [w / 2, -h / 2 - 4], [w / 2, h / 2], [-w / 2, h / 2]].map(([u, v]) => [u * cos - v * sin, u * sin + v * cos]);
    let x = s.x, y = s.y;
    const dx = center[0] - x, dy = center[1] - y, len = Math.hypot(dx, dy) || 1;
    for (let k = 0; k < 80; k++) {
      if (pts.every(([u, v]) => pointInPolygon([x + u, y + v], ringPoly))) break;
      x += dx / len * 1.5; y += dy / len * 1.5;
      if (Math.hypot(center[0] - x, center[1] - y) < 20) break;
    }
    return { ...s, x, y };
  });
}

function buildPath(poly) {
  const cum = [0]; let total = 0;
  for (let i = 0; i < poly.length; i++) { const a = poly[i], b = poly[(i + 1) % poly.length]; total += Math.hypot(b[0] - a[0], b[1] - a[1]); cum.push(total); }
  // orientation (screen coords, y down): positive area = clockwise
  let area = 0; for (let i = 0; i < poly.length; i++) { const [x1, y1] = poly[i], [x2, y2] = poly[(i + 1) % poly.length]; area += x1 * y2 - x2 * y1; }
  return { poly, cum, total, area };
}
function pathAt(path, d) {
  const { poly, cum, total } = path; d = ((d % total) + total) % total;
  let lo = 0, hi = poly.length;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (cum[m] <= d) lo = m; else hi = m; }
  const a = poly[lo], b = poly[(lo + 1) % poly.length], seg = (cum[lo + 1] - cum[lo]) || 1, f = (d - cum[lo]) / seg;
  return { x: a[0] + (b[0] - a[0]) * f, y: a[1] + (b[1] - a[1]) * f, tx: (b[0] - a[0]) / seg, ty: (b[1] - a[1]) / seg };
}

function corners() { return liveCorners || S.settings.projection.corners; }
function applyTransform() {
  if (!L) return;
  const c = corners().map(([x, y]) => [x * innerWidth, y * innerHeight]);
  stage.style.transform = cornerPinCSS(L.W, L.H, c);
}

// ================================================================ sprites
const canvasOf = (w, h) => { const c = document.createElement('canvas'); c.width = Math.max(1, Math.ceil(w)); c.height = Math.max(1, Math.ceil(h)); return c; };
const spriteCache = new Map();
function cached(key, make) { let s = spriteCache.get(key); if (!s) { s = make(); if (spriteCache.size > 600) spriteCache.clear(); spriteCache.set(key, s); } return s; }
function fromRows(rows, color, scale = 1) {
  const c = canvasOf(rows[0].length * scale, rows.length * scale), x = c.getContext('2d'); x.fillStyle = color;
  rows.forEach((r, j) => [...r].forEach((ch, i) => { if (ch !== '.') x.fillRect(i * scale, j * scale, scale, scale); }));
  return c;
}
const SKIP_ICON = (() => {
  const n = 23, r = 10.5, rows = [];
  for (let y = 0; y < n; y++) { let row = ''; for (let x = 0; x < n; x++) { const dx = x - 11, dy = y - 11, d = Math.hypot(dx, dy); const ring = d <= r && d >= r - 3; const slash = Math.abs(dx + dy) <= 1.6 && d < r - 1; row += ring || slash ? '#' : '.'; } rows.push(row); }
  return rows;
})();
const REV_ARROW = ['...#....', '...##...', '########', '#########', '########', '...##...', '...#....'];

// Shapes rasterised directly at any angle (pixel-perfect, unlike rotating a bitmap).
const segDist = (px, py, ax, ay, bx, by) => { const dx = bx - ax, dy = by - ay, t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy))); return Math.hypot(px - ax - t * dx, py - ay - t * dy); };
function rasterRot(key, size, angDeg, color, inside, buckets = 32) {
  const b = Math.round(((angDeg % 360) + 360) % 360 / (360 / buckets)) % buckets, a = b * (2 * Math.PI / buckets);
  return cached(`rr|${key}|${size}|${b}|${color}`, () => {
    const c = canvasOf(size, size), x = c.getContext('2d'), cos = Math.cos(-a), sin = Math.sin(-a), h = size / 2;
    x.fillStyle = color;
    for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) {
      const px = i + 0.5 - h, py = j + 0.5 - h, u = px * cos - py * sin, v = px * sin + py * cos;
      if (inside(u, v)) x.fillRect(i, j, 1, 1);
    }
    return c;
  });
}
const chevronAt = (ang, col) => rasterRot('chev', 9, ang, col, (u, v) => segDist(u, v, 2.6, 0, -1.6, -3.4) < 1.05 || segDist(u, v, 2.6, 0, -1.6, 3.4) < 1.05);
// purple turn arrow, tip at +x edge of a 25px square
const turnArrowAt = (ang, col) => rasterRot('turn', 25, ang, col, (u, v) => {
  if (u > 12 || u < -12) return false;
  if (u >= 2) return Math.abs(v) <= (12 - u) * 0.75;        // head
  return Math.abs(v) <= 2.6 && u >= -11;                     // shaft
}, 64);

function drawSprite(spr, x, y, angDeg = 0, scale = 1, alpha = 1, ax = 0.5, ay = 0.5) {
  if (!spr || alpha <= 0 || scale <= 0) return;
  ctx.save(); ctx.globalAlpha = Math.min(1, alpha);
  ctx.translate(Math.round(x), Math.round(y)); if (angDeg) ctx.rotate(angDeg * Math.PI / 180); if (scale !== 1) ctx.scale(scale, scale);
  ctx.drawImage(spr, -Math.round(spr.width * ax), -Math.round(spr.height * ay));
  ctx.restore();
}
const text = (str, scale, color, outline = '#000') => textSprite(str, scale, color, outline, 2);

// card art → small pixel raster
const rasters = new Map();
function cardRaster(card, chosen, w) {
  const key = `${card ? card.color + card.value : 'back'}|${chosen || ''}|${w}`;
  if (rasters.has(key)) return rasters.get(key);
  rasters.set(key, null);
  const img = new Image();
  img.onload = () => { const c = canvasOf(w, Math.round(w * 1.5)), x = c.getContext('2d'); x.imageSmoothingEnabled = true; x.drawImage(img, 0, 0, c.width, c.height); rasters.set(key, c); };
  img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(cardSVG(card, { chosen, back: !card }));
  return null;
}
function ensureDiscardRaster() {
  const g = S?.game; if (!g?.discard || !L) return;
  const chosen = WILD_VALUES.includes(g.discard.value) ? g.active_color : null;
  cardRaster(g.discard, chosen, Math.round(L.R * 1.1)); cardRaster(g.discard, chosen, 14); cardRaster(null, null, 10);
}

// ================================================================ animated state
let arrowSign = 1, arrowPhase = 0, curColor = rgb('#8888aa'), targetColor = curColor;
let REV = null;                           // reverse animation { t0, from, to }
let pendingReverse = 0, lastActiveHex = null, colorHold = false;
let WAVE = null;                          // wild colour takeover { t0, color, from }
let turnAng = null, turnDist = 0;         // purple arrow (polar around the centre)
let shakeUntil = 0, shakeAmp = 0;
const fx = [];                            // active effects { t0, dur, draw(t, k) }
const parts = [];                         // particles
const flyers = [];                        // cards flying to a seat
const hold = {};                          // seat → { base, landed } while drawn cards are still flying
const seatFx = {};                        // seat → { dim, knock, t0 } visual state of plates
const queue = [];                         // major effects waiting their turn
let queueFree = 0;                        // time the next major effect may start
let stars = [];

function makeStars() {
  stars = Array.from({ length: 55 }, () => ({ x: Math.random() * L.cw, y: Math.random() * L.ch, p: Math.random() * 6.28, s: 0.4 + Math.random() }));
}
function burst(x, y, n, colors, speed = 60, life = 0.9, size = 1, gravity = 0) {
  if (minimal()) n = Math.round(n * 0.25);
  for (let i = 0; i < n; i++) {
    const a = Math.random() * Math.PI * 2, v = speed * (0.35 + Math.random() * 0.8);
    parts.push({ x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v, g: gravity, life: life * (0.6 + Math.random() * 0.6), t: 0, c: colors[(Math.random() * colors.length) | 0], s: size + (Math.random() < 0.3 ? 1 : 0) });
  }
}
function addFx(dur, draw, delay = 0) { fx.push({ t0: performance.now() / 1000 + delay, dur, draw }); }
function major(lead, fn) {
  const now = performance.now() / 1000, start = Math.max(now, queueFree);
  queueFree = start + lead;
  if (start <= now + 0.001) fn(); else queue.push({ at: start, fn });
}
function shake(amp, ms) { if (minimal()) return; shakeAmp = amp; shakeUntil = performance.now() + ms; }

// seat helpers (art px)
const seat = (i) => L?.seats[i] || { x: L.center[0], y: L.center[1], angle: 0, nx: 0, ny: 1 };
const inward = (s, d) => [s.x - s.nx * d, s.y - s.ny * d];
const ease = (k) => k < 0 ? 0 : k > 1 ? 1 : k * k * (3 - 2 * k);
const easeOutBack = (k) => { const c = 1.9; k = Math.min(1, Math.max(0, k)); return 1 + (c + 1) * Math.pow(k - 1, 3) + c * Math.pow(k - 1, 2); };
const popAlpha = (k, inT = 0.1, outT = 0.2) => k < inT ? k / inT : k > 1 - outT ? (1 - k) / outT : 1;
const name = (i) => S?.game?.players?.[i]?.name ?? `Player ${(+i) + 1}`;

// ================================================================ events → effects
function onEvent(e) {
  if (!S || !L) return;
  const g = S.game;
  switch (e.kind) {
    case 'play': {
      if (TM) TM.running = false;                  // stop the countdown the moment a card lands
      sfx.play('play');
      const col = e.card && !WILD_VALUES.includes(e.card.value) ? GLOW[e.card.color] : '#ffffff';
      ringKick = performance.now();
      const [cx, cy] = L.center;
      burst(cx, cy, 26, [col, '#fff'], 70, 0.6);
      break;
    }
    case 'skip': major(1.0, () => fxSkip(e.player)); break;
    case 'timeout': major(1.1, () => fxTimeout(e.player)); break;
    case 'draw': {
      const n = Math.max(1, e.n || 1), cards = g.players[e.player]?.cards ?? n;
      if (!e.test) hold[e.player] = { base: Math.max(0, cards - n), landed: 0 };
      if (e.forced || n > 1) major(n >= 4 ? 1.5 : 1.1, () => fxDraw(e.player, n, e.forced !== false));
      else fxDraw(e.player, n, false);
      break;
    }
    case 'reverse': pendingReverse++; major(1.1, () => { pendingReverse = Math.max(0, pendingReverse - 1); fxReverse(e.direction); }); break;
    case 'color': colorHold = true; major(1.4, () => fxWild(e.color)); break;
    case 'uno': major(1.0, () => fxUno(e.player)); break;
    case 'win': major(4.5, () => fxWin(e.player)); break;
    case 'start': case 'new_round': major(1.0, () => fxBanner(e.kind === 'start' ? "LET'S PLAY!" : `ROUND ${e.round ?? ''}`, '#ffffff', 'start')); break;
    case 'turn': if (!minimal()) sfx.play('turn'); break;
  }
}

function seatText(i, str, scale, color, dur, { dist = 0, cls = 'stamp', outline = '#000', cycle = null } = {}) {
  addFx(dur, (t, k) => {
    const s = seat(i), [x, y] = inward(s, dist || (L.plateH + 10 + 7 * scale / 2));
    let sc = 1, a = popAlpha(k, 0.08, 0.22), rot = s.angle;
    if (cls === 'stamp') sc = k < 0.12 ? 2.4 - 1.4 * ease(k / 0.12) : 1;
    if (cls === 'pop') sc = easeOutBack(k / 0.25);
    if (cls === 'shake') { sc = easeOutBack(k / 0.2); rot += Math.sin(t * 40) * 7 * Math.max(0, 1 - k * 1.6); }
    const col = cycle ? cycle[Math.floor(t * 12) % cycle.length] : color;
    drawSprite(text(str, scale, col, outline), x, y, rot, sc, a);
  });
}

function fxSkip(i) {
  sfx.play('skip');
  const s = seat(i), [x, y] = inward(s, L.plateH + 22);
  seatFx[i] = { dim: performance.now() + 1600 };
  const icon = cached('skipicon', () => fromRows(SKIP_ICON, '#ff4d5a'));
  addFx(1.6, (t, k) => {
    const sc = k < 0.14 ? 3 - 2 * ease(k / 0.14) : 1 + Math.sin(t * 9) * 0.04;
    drawSprite(icon, x, y, s.angle, sc, popAlpha(k, 0.05, 0.2));
  });
  seatText(i, 'SKIP!', L.ts + 1, '#ff4d5a', 1.6, { dist: L.plateH + 22 + 17 + 4 * (L.ts + 1), cls: 'pop' });
  burst(x, y, 40, ['#ff4d5a', '#ffffff', '#ff9aa2'], 80, 0.8);
}

function fxTimeout(i) {
  sfx.play('timeout');
  seatFx[i] = { dim: performance.now() + 1800 };
  seatText(i, "TIME'S UP!", L.ts + 1, '#ff6a3d', 1.9, { cls: 'shake', cycle: ['#ff4d5a', '#ffd23f', '#ff6a3d'] });
  const s = seat(i), [x, y] = inward(s, L.plateH + 14);
  burst(x, y, 34, ['#ff4d5a', '#ffd23f', '#777799'], 70, 0.9);
  shake(1.5, 250);
}

function fxDraw(i, n, big) {
  const s = seat(i), [cx, cy] = L.center, [tx, ty] = inward(s, L.plateH * 0.2);
  const step = n >= 4 ? 0.11 : 0.14, flight = 0.48, now = performance.now() / 1000;
  for (let k = 0; k < Math.min(n, 8); k++) {
    flyers.push({ t0: now + k * step, dur: flight, x0: cx, y0: cy, x1: tx + (k - n / 2) * 2, y1: ty, rot0: Math.random() * 90 - 45, rot1: s.angle, seat: i, last: k === Math.min(n, 8) - 1 });
  }
  if (!big) return;
  const landAt = (Math.min(n, 8) - 1) * step + flight;
  setTimeout(() => {
    const [x, y] = inward(s, L.plateH + 16);
    if (n >= 4) {
      sfx.play('draw4');
      shake(3, 450);
      seatFx[i] = { knock: performance.now(), dim: 0 };
      // comic starburst
      addFx(1.3, (t, k) => {
        const r = 6 + 34 * easeOutBack(k / 0.35), a = popAlpha(k, 0.02, 0.35);
        starburst(x, y, r, 14, t * 2, ['#ffd23f', '#ff6a3d', '#ff4d5a'], a);
      });
      burst(x, y, 90, ['#ffd23f', '#ff6a3d', '#ff4d5a', '#ffffff', '#c47cff'], 130, 1.1, 1);
      seatText(i, '+4', L.ts + 3, '#ffffff', 1.7, { dist: L.plateH + 16, cls: 'shake', outline: '#5a0080' });
      seatText(i, 'KA-BLAM!', L.ts, '#ffd23f', 1.4, { dist: L.plateH + 40 + 7 * (L.ts + 3) / 2, cls: 'pop' });
    } else {
      sfx.play('draw2');
      shake(1.2, 200);
      seatFx[i] = { knock: performance.now(), soft: true, dim: 0 };
      addFx(0.7, (t, k) => ringBurst(x, y, 4 + 22 * ease(k), '#ffd23f', 1 - k));
      burst(x, y, 40, ['#ffd23f', '#ffffff', '#ff9a3d'], 90, 0.8);
      seatText(i, '+2', L.ts + 2, '#ffd23f', 1.5, { dist: L.plateH + 16, cls: 'stamp' });
    }
  }, landAt * 1000);
}

function fxReverse(dir) {
  sfx.play('reverse');
  const to = L.seatDir * (dir || 1);
  REV = { t0: performance.now() / 1000, from: arrowSign, to };
  const [cx, cy] = L.center, R = L.R, col = activeHex();
  const spr = cached('rev' + col, () => fromRows(REV_ARROW, col, 2));
  addFx(1.6, (t, k) => {
    const rotSign = to * (L.ring.area > 0 ? 1 : -1);          // +1 = clockwise on screen
    const a = popAlpha(k, 0.08, 0.25), spin = t * 5 * rotSign;
    for (let j = 0; j < 2; j++) {
      const ang = spin + j * Math.PI, r = R + 9;
      const x = cx + Math.cos(ang) * r, y = cy + Math.sin(ang) * r;
      const tangent = ang * 180 / Math.PI + 90 * rotSign;
      drawSprite(spr, x, y, tangent, 1 + 0.3 * Math.sin(k * Math.PI), a);
    }
  });
  [0, 180].forEach(rot => addFx(1.5, (t, k) => { const off = R + 26; drawSprite(text('REVERSE!', L.ts + 1, col), cx, cy + (rot ? -off : off), rot, easeOutBack(k / 0.25), popAlpha(k)); }));
  for (let j = 0; j < 12; j++) { const a = j / 12 * Math.PI * 2; burst(cx + Math.cos(a) * R, cy + Math.sin(a) * R, 3, [col, '#fff'], 50, 0.7); }
}

function fxWild(color) {
  sfx.play('wild');
  const [cx, cy] = L.center, R = L.R, col = GLOW[color] || '#fff';
  const now = performance.now() / 1000;
  // four colours orbit the centre, the chosen one wins…
  addFx(1.0, (t, k) => {
    COLORS.forEach((c, j) => {
      const chosen = c === color, a = j * Math.PI / 2 + t * 7 * (1 - k * 0.6);
      const r = (R + 10) * (chosen || k < 0.55 ? 1 : 1 - ease((k - 0.55) / 0.3));
      const sz = chosen && k > 0.55 ? 6 + 4 * Math.sin(t * 30) : 6;
      ctx.globalAlpha = popAlpha(k, 0.1, 0.1); ctx.fillStyle = GLOW[c];
      ctx.fillRect(Math.round(cx + Math.cos(a) * r - sz / 2), Math.round(cy + Math.sin(a) * r - sz / 2), Math.round(sz), Math.round(sz));
      ctx.globalAlpha = 1;
    });
  });
  // …then its colour washes out over the table and takes over the arrows
  colorHold = false;
  WAVE = { t0: now + 0.75, color: rgb(col), from: [...curColor], maxR: Math.hypot(L.cw, L.ch) * 0.7 };
  addFx(1.1, (t, k) => { const r = WAVE ? 6 + (WAVE.maxR) * ease(k) : 0; ringBurst(cx, cy, r, col, 1 - k * 0.9, 2); }, 0.75);
  setTimeout(() => {
    for (let j = 0; j < 24; j++) { const a = j / 24 * Math.PI * 2; burst(cx + Math.cos(a) * (R + 4), cy + Math.sin(a) * (R + 4), 3, [col, '#fff', ...COLORS.map(c => GLOW[c])], 90, 0.9); }
  }, 750);
  [0, 180].forEach(rot => addFx(1.4, (t, k) => { const off = R + 26; drawSprite(text(String(color).toUpperCase() + '!', L.ts + 1, col), cx, cy + (rot ? -off : off), rot, easeOutBack(k / 0.25), popAlpha(k)); }, 0.75));
}

function fxUno(i) {
  sfx.play('uno');
  const cyc = COLORS.map(c => GLOW[c]);
  seatText(i, 'UNO!', L.ts + 2, '#ff4d5a', 1.7, { cls: 'shake', cycle: cyc });
  const [x, y] = inward(seat(i), L.plateH + 16);
  burst(x, y, 50, [...cyc, '#fff'], 90, 0.9);
}

function fxBanner(str, color, sound) {
  if (sound) sfx.play(sound);
  const [cx, cy] = L.center, off = L.R + 40;
  [0, 180].forEach(rot => addFx(1.6, (t, k) => drawSprite(text(str, L.ts + 1, color), cx, cy + (rot ? -off : off), rot, easeOutBack(k / 0.25), popAlpha(k))));
}

function fxWin(i) {
  sfx.play('win');
  const g = S.game, [cx, cy] = L.center;
  const wins = g.players[i]?.wins ?? 1, bigS = L.ts + (L.minD > 300 ? 2 : 1);
  const result = `ROUND ${g.round} · ${wins} WIN${wins === 1 ? '' : 'S'}`;
  [0, 180].forEach(rot => addFx(5.5, (t, k) => {
    const a = popAlpha(k, 0.05, 0.12), sc = easeOutBack(k / 0.12), sgn = rot ? -1 : 1;
    const big = text(`${name(i)} WINS!`, bigS, ['#ffd23f', '#ffffff'][Math.floor(t * 4) % 2]);
    drawSprite(big, cx, cy + sgn * (L.R + 8 + big.height / 2), rot, sc, a);
    drawSprite(text(result.replace('·', '-'), L.ts, '#ffffff'), cx, cy + sgn * (L.R + 14 + big.height + 4 * L.ts), rot, 1, a * ease((k - 0.08) / 0.05));
  }));
  const s = seat(i), [sx, sy] = inward(s, L.plateH);
  burst(sx, sy, 60, [GOLD, '#fff'], 90, 1.2);
  // pixel fireworks
  if (!minimal()) for (let n = 0; n < 9; n++) setTimeout(() => rocket(), 250 + n * 420);
  confettiOn = performance.now() + 4200;
}
function rocket() {
  if (!L) return;
  const [cx, cy] = L.center, a = Math.random() * Math.PI * 2, r = L.minD * (0.18 + Math.random() * 0.22);
  const x1 = cx + Math.cos(a) * r, y1 = cy + Math.sin(a) * r, col = [...COLORS.map(c => GLOW[c]), GOLD, '#ffffff'][(Math.random() * 6) | 0];
  const x0 = cx + Math.cos(a) * L.minD * 0.05, y0 = cy + Math.sin(a) * L.minD * 0.05;
  addFx(0.45, (t, k) => { ctx.fillStyle = '#fff'; ctx.fillRect(Math.round(x0 + (x1 - x0) * k), Math.round(y0 + (y1 - y0) * k), 1, 2); });
  setTimeout(() => { burst(x1, y1, 55, [col, '#fff'], 75, 1.2, 1, 25); sfx.play('tick'); }, 450);
}
let confettiOn = 0;

function starburst(x, y, r, spikes, rot, cols, alpha) {
  ctx.globalAlpha = alpha;
  cols.forEach((c, n) => {
    const rr = r * (1 - n * 0.28); if (rr <= 1) return;
    ctx.fillStyle = c; ctx.beginPath();
    for (let j = 0; j < spikes * 2; j++) { const a = rot + j * Math.PI / spikes, d = j % 2 ? rr * 0.55 : rr; ctx.lineTo(Math.round(x + Math.cos(a) * d), Math.round(y + Math.sin(a) * d)); }
    ctx.closePath(); ctx.fill();
  });
  ctx.globalAlpha = 1;
}
function ringBurst(x, y, r, col, alpha, th = 1) {
  if (alpha <= 0 || r <= 0) return;
  ctx.globalAlpha = Math.min(1, alpha); ctx.fillStyle = col;
  const n = Math.max(12, Math.ceil(r * 2 * Math.PI * 0.9));
  for (let j = 0; j < n; j++) { const a = j / n * Math.PI * 2; ctx.fillRect(Math.round(x + Math.cos(a) * r), Math.round(y + Math.sin(a) * r), th, th); }
  ctx.globalAlpha = 1;
}
function pixelRing(x, y, r, th, colorAt) {
  const n = Math.max(24, Math.ceil(r * 2 * Math.PI * 1.2));
  for (let j = 0; j < n; j++) {
    const a = j / n * Math.PI * 2, c = colorAt(a, j / n); if (!c) continue;
    ctx.fillStyle = c; ctx.fillRect(Math.round(x + Math.cos(a) * r - th / 2), Math.round(y + Math.sin(a) * r - th / 2), th, th);
  }
}

// ================================================================ frame
let ringKick = 0, lastT = performance.now();
const bloomA = document.createElement('canvas'), bloomB = document.createElement('canvas');

function frame(nowMs) {
  requestAnimationFrame(frame);
  const dt = Math.min(0.05, (nowMs - lastT) / 1000); lastT = nowMs;
  const now = nowMs / 1000;
  if (!S || !L) return;
  const g = S.game, calib = L.calib, pattern = S.settings.projection.calib_pattern || 'grid';
  while (queue.length && queue[0].at <= now) queue.shift().fn();

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.imageSmoothingEnabled = false;
  ctx.fillStyle = '#000'; ctx.fillRect(0, 0, L.cw, L.ch);
  if (calib && pattern !== 'seats') return;
  if (nowMs < shakeUntil) ctx.setTransform(1, 0, 0, 1, Math.round((Math.random() - 0.5) * 2 * shakeAmp), Math.round((Math.random() - 0.5) * 2 * shakeAmp));

  // --- background twinkle + outline
  if (!minimal()) for (const s of stars) { const a = 0.08 + 0.1 * Math.sin(now * s.s * 1.7 + s.p); if (a > 0.1) { ctx.globalAlpha = a; ctx.fillStyle = '#8f8fd0'; ctx.fillRect(s.x | 0, s.y | 0, 1, 1); } }
  ctx.globalAlpha = 1;
  if (S.settings.projection.show_shape_outline || calib) {
    ctx.fillStyle = calib ? '#ffcf2e' : '#2c2c4a';
    const path = buildPathCache(); for (let d = 0; d < path.total; d += 4) { const p = pathAt(path, d); ctx.fillRect(Math.round(p.x), Math.round(p.y), 2, 1); }
  }

  drawArrowRing(now, dt);
  drawHub(now);
  drawTurnArrow(now, dt);
  drawSeats(now);

  // --- effects
  for (let i = 0; i < fx.length; i++) {          // oldest first, so newer effects draw on top
    const f = fx[i], t = now - f.t0; if (t < 0) continue;
    const k = t / f.dur; if (k >= 1) { fx.splice(i--, 1); continue; }
    try { f.draw(t, k); } catch (e) { console.warn(e); fx.splice(i--, 1); }
  }
  drawFlyers(now);
  if (nowMs < confettiOn && !minimal() && Math.random() < 0.6) { const [cx, cy] = L.center; burst(cx + (Math.random() - 0.5) * L.cw * 0.6, cy + (Math.random() - 0.5) * L.ch * 0.6, 2, [...COLORS.map(c => GLOW[c]), '#fff'], 25, 1.4); }
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i]; p.t += dt; if (p.t >= p.life) { parts.splice(i, 1); continue; }
    p.vx *= 1 - 2.2 * dt; p.vy = p.vy * (1 - 2.2 * dt) + p.g * dt; p.x += p.vx * dt; p.y += p.vy * dt;
    ctx.globalAlpha = p.t > p.life * 0.6 ? 1 - (p.t - p.life * 0.6) / (p.life * 0.4) : 1;
    ctx.fillStyle = p.c; ctx.fillRect(Math.round(p.x), Math.round(p.y), p.s, p.s);
  }
  ctx.globalAlpha = 1;

  // --- pixel bloom (glow): blur a tiny copy and add it back
  if (!minimal()) bloom();

  // keep the discard pile dark so projector light doesn't confuse the camera
  if ((S.settings.projection.hub || 'ring') === 'ring' && !calib) {
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.fillStyle = '#000';
    ctx.beginPath(); ctx.arc(L.center[0], L.center[1], Math.max(4, L.R - 3), 0, Math.PI * 2); ctx.fill();
  }
}
let pathCacheKey = null, pathCache = null;
function buildPathCache() { if (pathCacheKey !== L) { pathCacheKey = L; pathCache = buildPath(L.outer); } return pathCache; }

function bloom() {
  const w1 = Math.ceil(L.cw / 3), h1 = Math.ceil(L.ch / 3), w2 = Math.ceil(L.cw / 8), h2 = Math.ceil(L.ch / 8);
  if (bloomA.width !== w1 || bloomA.height !== h1) { bloomA.width = w1; bloomA.height = h1; }
  if (bloomB.width !== w2 || bloomB.height !== h2) { bloomB.width = w2; bloomB.height = h2; }
  const a = bloomA.getContext('2d'), b = bloomB.getContext('2d');
  a.imageSmoothingEnabled = b.imageSmoothingEnabled = true;
  a.clearRect(0, 0, w1, h1); a.drawImage(cv, 0, 0, w1, h1);
  b.clearRect(0, 0, w2, h2); b.drawImage(bloomA, 0, 0, w2, h2);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.save(); ctx.imageSmoothingEnabled = true; ctx.globalCompositeOperation = 'lighter';
  ctx.globalAlpha = 0.55; ctx.drawImage(bloomA, 0, 0, L.cw, L.ch);
  ctx.globalAlpha = 0.5; ctx.drawImage(bloomB, 0, 0, L.cw, L.ch);
  ctx.restore();
}

// ---------------------------------------------------------------- perimeter arrows (colour + direction)
function drawArrowRing(now, dt) {
  const g = S.game, path = L.ring;
  // colour: smooth fade, or a wave washing out from the centre after a wild card
  if (WAVE && now > WAVE.t0 + 1.15) { curColor = WAVE.color; WAVE = null; }
  if (!WAVE && !colorHold) { const k = 1 - Math.exp(-dt * 5); curColor = curColor.map((v, i) => v + (targetColor[i] - v) * k); }
  // speed + direction (reverse: slow down, stop, flip, speed up the other way)
  let sign = arrowSign, speedK = 1, flash = 0;
  if (REV) {
    const t = now - REV.t0;
    if (t < 0.45) { sign = REV.from; speedK = 1 - ease(t / 0.45); }
    else if (t < 0.65) { sign = REV.to; speedK = 0; flash = 1 - Math.abs(t - 0.55) / 0.1; }
    else if (t < 1.2) { sign = REV.to; speedK = ease((t - 0.65) / 0.55); }
    else { arrowSign = REV.to; REV = null; sign = arrowSign; }
  }
  const awaitingColor = g.status === 'awaiting_color';
  const playing = g.status !== 'awaiting_start_card' || g.discard;
  const pathSign = sign;   // seats are numbered along the outline's own winding, and so is the ring
  const base = minimal() ? 14 : 22;
  arrowPhase += pathSign * base * speedK * dt;
  const spacing = 9, n = Math.max(8, Math.floor(path.total / spacing)), step = path.total / n;
  const [cx, cy] = L.center;
  const hexCur = hexOf(curColor.map(v => Math.round(v / 8) * 8));
  for (let i = 0; i < n; i++) {
    const d = i * step + arrowPhase, p = pathAt(path, d);
    let col = hexCur;
    if (WAVE) { const r = (WAVE.maxR) * ease((now - WAVE.t0) / 1.1); col = Math.hypot(p.x - cx, p.y - cy) < r ? hexOf(WAVE.color) : hexOf(WAVE.from.map(v => Math.round(v / 8) * 8)); }
    if (awaitingColor) col = GLOW[COLORS[(Math.floor(i / 3) + Math.floor(now * 6)) % 4]];
    if (!playing) col = '#55557a';
    // a bright "comet" runs along the ring in the direction of play
    const wave = Math.pow(Math.max(0, Math.cos(((d / path.total) * 4 - now * 0.6 * Math.sign(pathSign || 1)) * Math.PI * 2)), 6);
    const alpha = Math.min(1, 0.5 + 0.5 * wave + flash);
    const ang = Math.atan2(p.ty, p.tx) * 180 / Math.PI + (pathSign < 0 ? 180 : 0);
    drawSprite(chevronAt(ang, col), p.x, p.y, 0, 1 + flash * 0.4, alpha);
  }
}

// ---------------------------------------------------------------- centre (discard + active colour)
function drawHub(now) {
  const g = S.game, [cx, cy] = L.center, R = L.R, hubMode = S.settings.projection.hub || 'ring';
  const kick = Math.max(0, 1 - (performance.now() - ringKick) / 450);
  const r = R + kick * 5, active = activeHex();
  if (g.status === 'awaiting_color') pixelRing(cx, cy, r, 3, (a) => GLOW[COLORS[Math.floor(((a + now * 3) / (Math.PI / 2)) % 4 + 4) % 4]]);
  else if (g.discard) pixelRing(cx, cy, r, 2, (a, f) => (Math.floor(f * 48 + now * 4) % 6 === 0) ? '#ffffff' : active);
  else pixelRing(cx, cy, r, 1, (a, f) => (Math.floor(f * 40 + now * 3) % 2 ? '#55557a' : null));

  const chosen = g.discard && WILD_VALUES.includes(g.discard.value) ? g.active_color : null;
  if (hubMode === 'card' && g.discard) {
    const spr = cardRaster(g.discard, chosen, Math.round(R * 1.1));
    if (spr) drawSprite(spr, cx, cy + Math.sin(now * 2) * 1.2, 0, 1 + kick * 0.25, 1);
    if (!minimal() && Math.random() < 0.15) burst(cx + (Math.random() - 0.5) * R * 1.2, cy + (Math.random() - 0.5) * R * 1.6, 1, [active, '#fff'], 8, 0.7);
  }
  // mini discard + status on two opposite sides so everyone can read one
  const msg = statusMessage();
  const mini = g.discard && hubMode === 'ring' ? cardRaster(g.discard, chosen, 14) : null;
  // minis sit at right angles to the purple arrow so they never collide with it
  const base = turnAng ?? Math.PI / 2;
  [base + Math.PI / 2, base - Math.PI / 2].forEach(a => {
    const deg = Math.round((a * 180 / Math.PI - 90) / 90) * 90;
    if (mini) drawSprite(mini, cx + Math.cos(a) * (R + 15), cy + Math.sin(a) * (R + 15), deg, 1, 1);
    if (msg) {   // message reads outward from the same two sides
      const t = text(msg.text, L.ts, msg.color), d = R + (mini ? 30 : 12) + t.height / 2;
      drawSprite(t, cx + Math.cos(a) * d, cy + Math.sin(a) * d, deg, 1, 0.7 + 0.3 * Math.sin(now * 4));
    }
  });
}
function statusMessage() {
  const g = S.game, p = g.players;
  if (g.status === 'awaiting_start_card') return { text: g.message?.startsWith('Wild Draw Four') ? 'FLIP ANOTHER CARD!' : 'FLIP THE FIRST CARD', color: '#ffffff' };
  if (g.status === 'awaiting_color') return { text: `${p[g.pending_color?.player ?? g.current]?.name}: PICK A COLOUR`, color: '#ffffff' };
  return null;
}

// ---------------------------------------------------------------- purple turn arrow + countdown
function drawTurnArrow(now, dt) {
  const g = S.game;
  const show = (g.status === 'playing' || g.status === 'awaiting_color') && L.seats[g.current];
  if (!show) { turnAng = null; return; }
  const s = L.seats[g.current], [cx, cy] = L.center;
  const tAng = Math.atan2(s.y - cy, s.x - cx), dist = Math.hypot(s.x - cx, s.y - cy);
  const tagH = 7 * Math.max(1, L.ts - 1) + 4;                      // "YOUR TURN" label above the plate
  const tipTarget = Math.max(L.R + 30, dist - L.plateH / 2 - tagH - 3);
  if (turnAng == null) { turnAng = tAng; turnDist = tipTarget; }
  let dA = tAng - turnAng; while (dA > Math.PI) dA -= 2 * Math.PI; while (dA < -Math.PI) dA += 2 * Math.PI;
  const k = 1 - Math.exp(-dt * 7);
  turnAng += dA * k; turnDist += (tipTarget - turnDist) * k;
  const bob = Math.sin(now * 6) * 1.5;
  const spr = turnArrowAt(turnAng * 180 / Math.PI, PURPLE), hi = turnArrowAt(turnAng * 180 / Math.PI, PURPLE_HI);
  const tipX = cx + Math.cos(turnAng) * (turnDist + bob), tipY = cy + Math.sin(turnAng) * (turnDist + bob);
  const ang = turnAng * 180 / Math.PI;
  // pixel trail behind the arrow
  for (let j = 1; j <= 3; j++) { const d = turnDist - 24 - j * 4 + bob; ctx.globalAlpha = 0.5 - j * 0.12; ctx.fillStyle = PURPLE; ctx.fillRect(Math.round(cx + Math.cos(turnAng) * d) - 1, Math.round(cy + Math.sin(turnAng) * d) - 1, 2, 2); }
  ctx.globalAlpha = 1;
  const left = timerLeft(performance.now()), low = left != null && !TM.paused && left <= 2000;
  const flick = low && Math.floor(now * 8) % 2 === 0;
  // sprite is centred; shift so the tip lands on (tipX, tipY)
  drawSprite(flick ? hi : spr, tipX - Math.cos(turnAng) * 12, tipY - Math.sin(turnAng) * 12, 0, 1, 1);

  // countdown, behind the arrow, upright for the current player
  if (left == null || g.status !== 'playing') { lastSec = null; return; }
  const sec = Math.ceil(left / 1000), total = Math.max(1, TM.total_ms || 5000);
  if (lastSec != null && sec < lastSec && !TM.paused && sec > 0 && TM.sound) sfx.play(sec <= 2 ? 'tock' : 'tick');
  lastSec = sec;
  // badge beside the arrow (to the player's right), so it never crowds the centre
  const mid = turnDist - 12, side = 17 + 2 * L.ts, pa = turnAng - Math.PI / 2;
  const x = cx + Math.cos(turnAng) * mid + Math.cos(pa) * side, y = cy + Math.sin(turnAng) * mid + Math.sin(pa) * side;
  const frac = left / total, sub = (left % 1000) / 1000;
  const col = TM.paused ? '#8888aa' : sec <= 1 ? '#ff4d5a' : sec <= 2 ? '#ff9a3d' : sec <= 3 ? '#ffd23f' : '#ffffff';
  // shrinking pixel ring
  pixelRing(x, y, 11, 2, (a) => { const f = ((a + Math.PI / 2) / (2 * Math.PI) + 1) % 1; return f <= frac ? col : '#26263c'; });
  const pop = TM.paused ? 1 : 1 + (sec <= 2 ? 0.5 : 0.25) * Math.max(0, sub - 0.75) * 4;
  const label = TM.paused ? '⏸' : String(sec);
  drawSprite(text(label, L.ts + 1, col), x, y, s.angle, pop, 1);
}

// ---------------------------------------------------------------- players around the table
function drawSeats(now) {
  const g = S.game, nowMs = performance.now();
  const left = timerLeft(nowMs), total = Math.max(1, TM?.total_ms || 5000);
  L.seats.forEach((s, i) => {
    const p = g.players[i]; if (!p) return;
    const h = hold[i], cards = h ? h.base + h.landed : p.cards;
    const current = i === g.current && (g.status === 'playing' || g.status === 'awaiting_color');
    const winner = g.status === 'round_over' && g.winner === i;
    const sf = seatFx[i] || {};
    const dim = sf.dim && nowMs < sf.dim;
    let segs = null;
    if (current && left != null && g.status === 'playing') {
      const nSeg = Math.min(10, Math.max(3, Math.round(total / 1000)));
      segs = { n: nSeg, lit: Math.ceil((left / total) * nSeg), low: !TM.paused && left <= 2000, blink: Math.floor(now * 8) % 2 };
    }
    const unoBlink = p.cards === 1 ? Math.floor(now * 3) % 2 : 0;
    const spr = platesSprite(p.name, cards, { current, winner, dim, segs, uno: p.cards === 1, unoBlink, pulse: current ? Math.floor(now * 3) % 2 : 0 });
    let x = s.x, y = s.y, rot = s.angle;
    if (sf.knock) {  // "blasted" plates fly back and wobble
      const t = (nowMs - sf.knock) / 1000, amp = sf.soft ? 3 : 9;
      if (t < 1.2) { const e = Math.exp(-t * 4.5) * Math.cos(t * 18); x += s.nx * amp * e; y += s.ny * amp * e; rot += (sf.soft ? 4 : 16) * Math.exp(-t * 4) * Math.sin(t * 22); }
    }
    drawSprite(spr.c, x, y, rot, 1, dim ? 0.45 : 1, spr.ax, spr.ay);
  });
}
function platesSprite(nm, cards, o) {
  const key = `${nm}|${cards}|${o.current}|${o.winner}|${o.dim}|${o.uno}|${o.unoBlink}|${o.pulse}|${o.segs ? o.segs.n + ':' + o.segs.lit + ':' + (o.segs.low && o.segs.blink) : ''}|${L.ts}`;
  return cached('plate' + key, () => {
    const ts = L.ts, nameS = text(nm, ts, o.winner ? GOLD : '#ffffff', null);
    const countS = text(String(cards), ts, '#ffffff', null);
    const icon = 4 * ts, gap = 3;
    const unoS = o.uno ? text('UNO', ts, o.unoBlink ? '#ffffff' : '#ff4d5a', null) : null;
    const innerW = nameS.width + gap + icon + 1 + countS.width + (unoS ? gap + unoS.width + 2 : 0);
    const pw = innerW + 8, ph = L.plateH;
    const tagS = o.current ? text('YOUR TURN', Math.max(1, ts - 1 || 1), PURPLE_HI, null) : o.winner ? text('WINNER!', Math.max(1, ts), GOLD, null) : null;
    const tagH = tagS ? tagS.height + 1 : 0, barH = o.segs ? 5 : 0;
    const w = Math.max(pw, tagS ? tagS.width : 0) + 6, hgt = tagH + ph + barH + 4;
    const c = canvasOf(w, hgt), x = c.getContext('2d');
    const px = Math.round((w - pw) / 2), py = tagH + 2;
    const border = o.winner ? GOLD : o.current ? (o.pulse ? PURPLE_HI : PURPLE) : '#4a4a6e';
    // plate with clipped (pixel-rounded) corners
    x.fillStyle = border; x.fillRect(px + 1, py, pw - 2, ph); x.fillRect(px, py + 1, pw, ph - 2);
    const bw = o.current || o.winner ? 2 : 1;
    x.fillStyle = '#000'; x.fillRect(px + bw, py + bw, pw - 2 * bw, ph - 2 * bw);
    if (o.current) { x.fillStyle = 'rgba(180,92,255,0.25)'; x.fillRect(px + bw, py + bw, pw - 2 * bw, ph - 2 * bw); }
    let cx = px + 4; const cy = py + Math.round((ph - nameS.height) / 2);
    x.drawImage(nameS, cx - 2, cy); cx += nameS.width - 4 + gap;
    // little card icon
    x.fillStyle = '#ffffff'; x.fillRect(cx + 1, py + Math.round(ph / 2 - 3 * ts) , icon - 1, 6 * ts);
    x.fillStyle = '#888'; x.fillRect(cx, py + Math.round(ph / 2 - 3 * ts) + 1, 1, 6 * ts);
    cx += icon + 1; x.drawImage(countS, cx - 2, cy); cx += countS.width - 4;
    if (unoS) { cx += gap; x.fillStyle = o.unoBlink ? '#ff4d5a' : '#000'; x.fillRect(cx, py + 2, unoS.width, ph - 4); x.drawImage(unoS, cx, cy); }
    if (tagS) x.drawImage(tagS, Math.round((w - tagS.width) / 2), 0);
    if (o.segs) {
      const { n, lit, low, blink } = o.segs, sw = Math.max(2, Math.floor((pw - 4 - (n - 1)) / n));
      const total = n * sw + (n - 1), sx = px + Math.round((pw - total) / 2), sy = py + ph + 2;
      for (let j = 0; j < n; j++) { x.fillStyle = j < lit ? (low ? (blink ? '#ff4d5a' : '#ffd23f') : PURPLE) : '#26263c'; x.fillRect(sx + j * (sw + 1), sy, sw, 2); }
    }
    return { c, ax: (px + pw / 2) / w, ay: (py + ph / 2) / hgt };
  });
}

// ---------------------------------------------------------------- flying cards
function drawFlyers(now) {
  for (let i = flyers.length - 1; i >= 0; i--) {
    const f = flyers[i], t = (now - f.t0) / f.dur; if (t < 0) continue;
    if (t >= 1) {
      flyers.splice(i, 1);
      const h = hold[f.seat]; if (h) { h.landed++; if (f.last) setTimeout(() => { delete hold[f.seat]; }, 60); }
      burst(f.x1, f.y1, 6, ['#ffffff', '#c47cff'], 35, 0.4);
      if (!minimal()) sfx.play('tick');
      continue;
    }
    const k = ease(t), arc = Math.sin(t * Math.PI) * 14;
    const dx = f.x1 - f.x0, dy = f.y1 - f.y0, len = Math.hypot(dx, dy) || 1;
    const x = f.x0 + dx * k - (dy / len) * arc, y = f.y0 + dy * k + (dx / len) * arc;
    const back = cardRaster(null, null, 10);
    if (back) drawSprite(back, x, y, f.rot0 + (f.rot1 - f.rot0) * k + t * 360, 0.7 + 0.3 * t, Math.min(1, t * 6));
  }
}

// ================================================================ calibration (DOM overlay on the stage)
function renderCalib(on) {
  const g = $('calibGrid'), svg = $('tableSvg');
  if (!on) { g.innerHTML = ''; svg.innerHTML = ''; return; }
  const pat = S.settings.projection.calib_pattern || 'grid';
  const path = (poly) => 'M' + poly.map(p => p.map(v => v.toFixed(1)).join(',')).join('L') + 'Z';
  svg.setAttribute('viewBox', `0 0 ${L.W} ${L.H}`);
  svg.innerHTML = `<path d="${path(L.outerStage)}" fill="none" stroke="#ffcf2e" stroke-width="6"/><path d="${path(L.innerStage)}" fill="none" stroke="#38d27a" stroke-width="3" stroke-dasharray="14 10"/>`;
  const f = Math.max(20, L.minD * P * 0.04);
  const lab = (txt, css, rot = 0) => `<div style="position:absolute;${css};transform:translate(-50%,-50%) rotate(${rot}deg);color:#ffcf2e;font:900 ${f}px var(--display);font-style:italic;white-space:nowrap">${txt}</div>`;
  const t = L.table;
  const dims = t.shape === 'circle' ? `⌀ ${t.diameter} ${t.unit}` : `${interfaceSize(t).map(v => +v.toFixed(1)).join(' × ')} ${t.unit}`;
  if (pat === 'white') { g.innerHTML = `<div style="position:absolute;inset:0;background:#fff"></div>`; return; }
  if (pat === 'seats') { g.innerHTML = lab('Seats + arrow path – check the names sit in front of each player', 'left:50%;top:50%'); return; }
  if (pat === 'bars') {
    const bars = ['#ED2939', '#FFC20E', '#22A65A', '#1C6FE8', '#b45cff', '#ffffff'].map((c, i) => `<div style="position:absolute;left:${i * 100 / 6}%;width:${100 / 6}%;top:0;height:40%;background:${c}"></div>`).join('');
    const ramp = Array.from({ length: 8 }, (_, i) => `<div style="position:absolute;left:${i * 12.5}%;width:12.5%;top:40%;height:20%;background:rgb(${i * 36},${i * 36},${i * 36})"></div>`).join('');
    const checker = `<div style="position:absolute;left:0;right:0;top:60%;bottom:0;background:repeating-conic-gradient(#fff 0 25%,#000 0 50%) 0 0/16px 16px"></div>`;
    g.innerHTML = bars + ramp + checker + lab('Colours · brightness steps · focus check (sharpen until the squares are crisp)', 'left:50%;top:80%;background:#000;padding:.2em .5em');
    return;
  }
  const lines = [];
  for (let i = 1; i < 10; i++) {
    lines.push(`<div style="position:absolute;left:${i * 10}%;top:0;bottom:0;border-left:2px solid rgba(255,255,255,${i === 5 ? .7 : .25})"></div>`);
    lines.push(`<div style="position:absolute;top:${i * 10}%;left:0;right:0;border-top:2px solid rgba(255,255,255,${i === 5 ? .7 : .25})"></div>`);
  }
  g.innerHTML = `<div style="position:absolute;inset:0;border:6px solid #ffcf2e"></div>` + lines.join('') +
    lab('TOP', 'left:50%;top:6%') + lab('BOTTOM · SEAT 1 SIDE', 'left:50%;top:94%') + lab('LEFT', 'left:5%;top:50%', -90) + lab('RIGHT', 'left:95%;top:50%', 90) +
    lab(`${t.shape.toUpperCase()} · ${dims}`, 'left:50%;top:40%') +
    `<div style="position:absolute;left:50%;top:60%;transform:translate(-50%,-50%);color:#fff;font:700 ${f * 0.55}px var(--font);text-align:center;max-width:70%">Drag the yellow corners (here or in the phone's Table tab) until this outline matches the table edges.<br>Green dashed line = safe area.</div>`;
}

function drawHandles() {
  if (!S?.calibration_mode) return;
  const svg = $('handles'), Wp = innerWidth, Hp = innerHeight;
  svg.setAttribute('viewBox', `0 0 ${Wp} ${Hp}`);
  const pts = corners().map(([x, y]) => [x * Wp, y * Hp]);
  const names = ['TOP-LEFT', 'TOP-RIGHT', 'BOTTOM-RIGHT', 'BOTTOM-LEFT'];
  svg.innerHTML = pts.map(([x, y], i) => `<circle class="h" data-h="${i}" cx="${x}" cy="${y}" r="22"/><text class="calib-label" x="${i === 1 || i === 2 ? x - 30 : x + 30}" y="${i < 2 ? y + 46 : y - 30}" text-anchor="${i === 1 || i === 2 ? 'end' : 'start'}">${names[i]}</text>`).join('');
}
$('handles').addEventListener('pointerdown', (e) => {
  const h = e.target.closest('[data-h]'); if (!h) return;
  dragging = +h.dataset.h; liveCorners = corners().map(c => [...c]);
  $('handles').setPointerCapture(e.pointerId);
});
let pushT = null;
$('handles').addEventListener('pointermove', (e) => {
  if (dragging < 0) return;
  const next = liveCorners.map(c => [...c]);
  next[dragging] = [e.clientX / innerWidth, e.clientY / innerHeight];
  if (!isConvexQuad(next)) return;
  liveCorners = next; applyTransform(); drawHandles();
  clearTimeout(pushT);
  pushT = setTimeout(() => send({ type: 'corners', corners: liveCorners.map(([x, y]) => [+x.toFixed(4), +y.toFixed(4)]) }), 80);
});
$('handles').addEventListener('pointerup', () => { dragging = -1; });

// ================================================================ start, fullscreen, wake lock, keys
let wake = null;
async function keepAwake() { try { wake = await navigator.wakeLock?.request('screen'); } catch {} }
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') keepAwake(); });
async function goFullscreen() {
  const el = document.documentElement;
  try { if (el.requestFullscreen) await el.requestFullscreen({ navigationUI: 'hide' }); else if (el.webkitRequestFullscreen) el.webkitRequestFullscreen(); } catch {}
}
$('btnFs').onclick = (e) => { e.stopPropagation(); sfx.unlock(); sfx.play('ui'); goFullscreen(); keepAwake(); document.body.classList.add('dismissed'); };
$('fsPrompt').onclick = () => { sfx.unlock(); keepAwake(); document.body.classList.add('dismissed'); };
addEventListener('pointerdown', () => sfx.unlock(), { passive: true });
document.addEventListener('fullscreenchange', () => { document.body.classList.toggle('fs', !!document.fullscreenElement); setTimeout(() => { hello(); relayout(S); }, 200); });
addEventListener('keydown', (e) => {
  const k = e.key.toLowerCase();
  if (k === 'f') goFullscreen();
  if (k === 'm') { localMute = !localMute; applySoundSettings(); if (!S) sfx.setEnabled(!localMute); }
});
requestAnimationFrame(frame);

// ================================================================ demo mode (table.html?demo) – runs the REAL engine locally, for testing without a phone
if (DEMO) {
  document.body.classList.add('demo', 'dismissed');
  const { Game } = await import('./game.js');
  const shape = params.get('shape') || 'rectangle', n = Math.max(2, Math.min(10, +params.get('players') || 4));
  const names = ['OZ', 'MAYA', 'LEO', 'SAM', 'ZOE', 'MAX', 'AVA', 'KAI', 'NOA', 'ELI'].slice(0, n);
  const game = new Game(names);
  const settings = {
    table: { shape, unit: 'cm', width: +params.get('w') || 150, length: +params.get('l') || 90, diameter: 110, interface_mode: 'table', interface_width: 100, interface_height: 60,
      custom_points: [[0, 0], [.55, 0], [.55, .5], [1, .5], [1, 1], [0, 1]] },
    projection: { corners: [[0.02, 0.02], [0.98, 0.02], [0.98, 0.98], [0.02, 0.98]], margin: 3, seat_offset: 0, seat_direction: 1, ui_scale: +params.get('scale') || 1,
      hub: params.get('hub') || 'ring', show_shape_outline: true, screen: [innerWidth, innerHeight], mode: params.get('mode') || 'game', calib_pattern: params.get('pattern') || 'grid' },
    timer: { enabled: params.get('timer') !== '0', seconds: +params.get('seconds') || 5, sound: true }, sound: { enabled: true, volume: 0.6 },
  };
  if (params.get('fit') !== '0') {   // fit interface to the window
    const [iw, ih] = interfaceSize(settings.table), a = iw / ih, sa = innerWidth / innerHeight;
    let w = 0.96, h = w * sa / a; if (h > 0.96) { h = 0.96; w = h * a / sa; }
    settings.projection.corners = [[(1 - w) / 2, (1 - h) / 2], [(1 + w) / 2, (1 - h) / 2], [(1 + w) / 2, (1 + h) / 2], [(1 - w) / 2, (1 + h) / 2]];
  }
  const T = { seq: -1, deadline: 0, running: false, total: 0 };
  const timerView = () => ({ seq: T.seq, running: T.running, paused: false, total_ms: T.total, remaining_ms: T.running ? Math.max(0, T.deadline - Date.now()) : 0, sound: settings.timer.sound });
  const push = (events) => {
    const st = game.state, seq = st.turn_seq || 0;
    if (settings.timer.enabled && st.status === 'playing') { if (seq !== T.seq || !T.running) { T.seq = seq; T.total = settings.timer.seconds * 1000; T.deadline = Date.now() + T.total; T.running = true; } }
    else T.running = false;
    if (events) onMessage({ type: 'events', events, game: game.view() });
    onMessage({ type: 'state', state: { game: game.view(), settings, calibration_mode: params.has('calib'), timer: timerView() } });
  };
  const doIt = (fn) => { try { push(fn()); } catch (e) { console.warn(e.message); } };
  setInterval(() => { if (T.running && Date.now() >= T.deadline) doIt(() => game.timeout(T.seq)); }, 100);
  window.unoDemo = {
    game, settings, push,
    play: (color, value) => doIt(() => game.play({ color, value })),
    color: (c) => doIt(() => game.chooseColor(c)),
    timeout: () => doIt(() => game.timeout(game.state.turn_seq)),
    win: (i) => doIt(() => game.declareWinner(i)),
    set: (o) => { Object.assign(settings.projection, o.projection || {}); Object.assign(settings.table, o.table || {}); Object.assign(settings.timer, o.timer || {}); push(); },
  };
  push();
  if (!params.has('noauto')) {
    // autoplay a random game with the real rules
    const pool = () => { const c = COLORS[(Math.random() * 4) | 0]; const r = Math.random(); const v = r < 0.6 ? String((Math.random() * 10) | 0) : r < 0.7 ? 'skip' : r < 0.78 ? 'reverse' : r < 0.86 ? 'draw2' : r < 0.93 ? 'wild' : 'wild4'; return { color: c, value: v }; };
    setTimeout(() => doIt(() => game.play({ color: 'red', value: '5' })), 800);
    setInterval(() => {
      const st = game.state;
      if (st.status === 'awaiting_color') return doIt(() => game.chooseColor(COLORS[(Math.random() * 4) | 0]));
      if (st.status === 'round_over') return doIt(() => game.newRound());
      if (st.status === 'awaiting_start_card') return doIt(() => game.play({ color: 'blue', value: '3' }));
      if (Math.random() < 0.2) return;            // let some timers run out
      let c; for (let k = 0; k < 30; k++) { c = pool(); if (game.isLegal({ color: WILD_VALUES.includes(c.value) ? 'wild' : c.color, value: c.value })) break; }
      doIt(() => game.play(c));
    }, 3200);
  }
}
