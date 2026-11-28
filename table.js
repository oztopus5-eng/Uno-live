import { cardSVG, HEX, GLOW, COLORS, WILD_VALUES } from './cards.js';
import { cornerPinCSS, interfaceSize, shapePolygon, seatLayout, polygonToClipPath, isConvexQuad, shapeCenter } from './geometry.js';
import { TableHost, newCode } from './link.js';
import qrcode from './qrcode.mjs';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const PREVIEW = false;

const stage = $('stage');
let S = null;
let L = null;                // current layout (sizes, seats…)
let liveCorners = null;      // corners being dragged (instant feedback)
const W = 1600;              // stage design width in px; height follows the table's aspect ratio

// ================================================================ link to the phone
let code = localStorage.getItem('unolive.tablecode');
if (!code) { code = newCode(); localStorage.setItem('unolive.tablecode', code); }
const host = new TableHost(code);
const phoneUrl = new URL('phone.html', location.href);
phoneUrl.search = location.search;   // keep ?peer=… when testing with a self-hosted server
phoneUrl.hash = code;
$('pairCode').textContent = code;
$('pairUrl').textContent = phoneUrl.href.replace(/^https?:\/\//, '').replace(/#.*/, '');
{
  const q = qrcode(0, 'M'); q.addData(phoneUrl.href); q.make();
  $('pairQr').innerHTML = q.createSvgTag({ cellSize: 8, margin: 2, scalable: true });
}
host.on('status', (st) => {
  const txt = { starting: 'Starting…', waiting: 'Waiting for the phone…', connected: 'Phone connected', reconnecting: 'Reconnecting…', offline: 'No internet – needed once to connect' }[st] || st;
  $('pairStatus').textContent = txt;
  document.body.classList.toggle('linked', st === 'connected');
  $('linkBadge').hidden = st === 'connected' || !S;
  $('linkBadge').textContent = st === 'connected' ? '' : `Phone disconnected · code ${code}`;
});
host.on('connected', hello);
host.on('message', (m) => {
  if (m.type === 'state') {
    const prev = S; S = m.state;
    if (!dragging) liveCorners = null;
    document.body.classList.add('has-state');
    render(prev);
  } else if (m.type === 'events') {
    if (S) { S.game = m.game; render(S); }
    const drawn = new Set(m.events.filter(e => e.kind === 'draw' && e.forced).map(e => e.player));
    m.events.filter(e => !(e.kind === 'skip' && drawn.has(e.player))).forEach(playEvent);
  } else if (m.type === 'new_code') {
    localStorage.removeItem('unolive.tablecode'); location.reload();
  }
});
$('btnNewCode').onclick = () => { if (confirm('Make a new pairing code?')) { localStorage.removeItem('unolive.tablecode'); location.reload(); } };

function hello() { host.send({ type: 'hello', screen: [innerWidth, innerHeight] }); }
let rt = null;
addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => { hello(); render(S); }, 150); });

// ================================================================ layout
function activeColor() {
  const c = S?.game?.active_color;
  return c ? GLOW[c] : '#9a9ab8';
}

function computeLayout() {
  const t = S.settings.table, p = S.settings.projection, g = S.game;
  const [iw, ih] = interfaceSize(t);
  const H = Math.round(Math.max(200, Math.min(W * 4, W * ih / iw)));
  const minD = Math.min(W, H);
  const pxPerCm = W / (iw * (t.unit === 'in' ? 2.54 : 1));
  const scale = +p.ui_scale || 1;
  const size = (cm, lo, hi) => Math.max(minD * lo, Math.min(minD * hi, cm * pxPerCm * scale));
  const marginPx = (+p.margin / 100) * minD;
  const font = size(2.8, 0.024, 0.065);
  const ringR = size(10, 0.085, 0.2);
  const seats = seatLayout(t, W, H, g.players.length, {
    inset: marginPx + font * 1.5, offsetDeg: +p.seat_offset || 0, direction: +p.seat_direction || 1,
  });
  const center = shapeCenter(t, W, H);
  return { W, H, minD, font, ringR, marginPx, seats, center, table: t, proj: p };
}

function corners() { return liveCorners || S.settings.projection.corners; }

function applyTransform() {
  if (!L) return;
  const c = corners().map(([x, y]) => [x * innerWidth, y * innerHeight]);
  stage.style.transform = cornerPinCSS(L.W, L.H, c);
}

function render(prev) {
  if (!S) return;
  const calib = !!S.calibration_mode;
  document.body.classList.toggle('calib', calib);
  L = computeLayout();
  stage.style.width = L.W + 'px'; stage.style.height = L.H + 'px';
  stage.style.setProperty('--active', activeColor());
  applyTransform();

  // table shape: clip everything outside the table (projection boundary)
  const outer = shapePolygon(L.table, L.W, L.H, 0);
  stage.style.clipPath = calib ? 'none' : polygonToClipPath(outer, L.W, L.H);
  const inner = shapePolygon(L.table, L.W, L.H, L.marginPx);
  const path = (poly) => 'M' + poly.map(p => p.map(v => v.toFixed(1)).join(',')).join('L') + 'Z';
  const showOutline = L.proj.show_shape_outline || calib;
  $('tableSvg').setAttribute('viewBox', `0 0 ${L.W} ${L.H}`);
  $('tableSvg').innerHTML = (showOutline ? `<path d="${path(outer)}" fill="none" stroke="${calib ? '#ffcf2e' : 'rgba(255,255,255,.22)'}" stroke-width="${calib ? 6 : 4}"/>` : '') +
    (calib ? `<path d="${path(inner)}" fill="none" stroke="#38d27a" stroke-width="3" stroke-dasharray="14 10"/>` : '');

  renderCalibGrid(calib);
  renderHub(prev);
  renderSeats();
  drawHandles();
}

function renderCalibGrid(on) {
  const g = $('calibGrid');
  if (!on) { g.innerHTML = ''; return; }
  const lines = [];
  for (let i = 1; i < 10; i++) {
    lines.push(`<div style="position:absolute;left:${i * 10}%;top:0;bottom:0;border-left:2px solid rgba(255,255,255,${i === 5 ? .7 : .25})"></div>`);
    lines.push(`<div style="position:absolute;top:${i * 10}%;left:0;right:0;border-top:2px solid rgba(255,255,255,${i === 5 ? .7 : .25})"></div>`);
  }
  const f = L.font;
  const lab = (txt, css, rot = 0) => `<div style="position:absolute;${css};transform:translate(-50%,-50%) rotate(${rot}deg);color:#ffcf2e;font:900 ${f}px var(--display);font-style:italic">${txt}</div>`;
  const t = L.table;
  const dims = t.shape === 'circle' ? `⌀ ${t.diameter} ${t.unit}` : `${interfaceSize(t).map(v => +v.toFixed(1)).join(' × ')} ${t.unit}`;
  g.innerHTML = `<div style="position:absolute;inset:0;border:6px solid #ffcf2e"></div>` + lines.join('') +
    lab('TOP', 'left:50%;top:6%') + lab('BOTTOM · SEAT 1 SIDE', 'left:50%;top:94%') + lab('LEFT', 'left:5%;top:50%', -90) + lab('RIGHT', 'left:95%;top:50%', 90) +
    lab(`${t.shape.toUpperCase()} · ${dims}`, 'left:50%;top:40%') +
    `<div style="position:absolute;left:50%;top:60%;transform:translate(-50%,-50%);color:#fff;font:700 ${f * 0.55}px var(--font);text-align:center;max-width:70%">Drag the yellow corners (on this screen or in the phone's Table tab) until this outline matches the table edges.<br>Green dashed line = safe area.</div>`;
}

// ---------------------------------------------------------------- hub
function arrowsSVG(r, color) {
  // three curved chevrons around a circle; CSS rotation animates direction
  let s = '';
  for (let i = 0; i < 3; i++) {
    const a0 = i * 120 + 10, a1 = a0 + 70;
    const p = (a) => [r * Math.cos(a * Math.PI / 180), r * Math.sin(a * Math.PI / 180)];
    const [x0, y0] = p(a0), [x1, y1] = p(a1), [xt, yt] = p(a1 + 14);
    const [xa, ya] = p(a1 - 4).map(v => v * 1.14), [xb, yb] = p(a1 - 4).map(v => v * 0.86);
    s += `<path d="M${x0},${y0} A${r},${r} 0 0 1 ${x1},${y1}" fill="none" stroke="${color}" stroke-width="7" stroke-linecap="round"/>`;
    s += `<path d="M${xa},${ya} L${xt},${yt} L${xb},${yb} Z" fill="${color}"/>`;
  }
  return s;
}

let lastDiscardKey = '';
function renderHub(prev) {
  const g = S.game, R = L.ringR, hubMode = L.proj.hub;
  $('hub').style.left = L.center[0] + 'px'; $('hub').style.top = L.center[1] + 'px';
  const ring = $('ring');
  ring.style.width = ring.style.height = (R * 2) + 'px';
  ring.style.setProperty('--ringw', Math.max(6, R * 0.08) + 'px');
  const orbitSize = R * 2.9;
  const orbit = $('orbit');
  orbit.style.width = orbit.style.height = orbitSize + 'px';
  orbit.style.left = orbit.style.top = (-orbitSize / 2) + 'px';
  orbit.innerHTML = arrowsSVG(80, activeColor());
  orbit.classList.toggle('ccw', g.direction === -1);

  const pointer = $('pointer');
  const showPointer = g.status === 'playing' || g.status === 'awaiting_color';
  pointer.style.display = showPointer && L.seats[g.current] ? 'block' : 'none';
  if (L.seats[g.current]) {
    const s = L.seats[g.current];
    const ang = Math.atan2(s.y - L.center[1], s.x - L.center[0]) * 180 / Math.PI - 90;
    // shortest rotation path for smooth turning
    const prevAng = parseFloat(pointer.dataset.ang || ang);
    let next = ang; while (next - prevAng > 180) next -= 360; while (next - prevAng < -180) next += 360;
    pointer.dataset.ang = next;
    pointer.style.rotate = next + 'deg';
    const beam = pointer.querySelector('.beam');
    beam.style.top = (R * 1.55) + 'px';
    beam.style.setProperty('--bw', (R * 0.22) + 'px');
    beam.style.setProperty('--bl', (R * 0.42) + 'px');
  }

  const hc = $('hubCard');
  const discardKey = g.discard ? `${g.discard.color}-${g.discard.value}-${g.turns}` : '';
  if (hubMode === 'card' && g.discard) {
    hc.style.width = (R * 1.15) + 'px';
    hc.innerHTML = cardSVG(g.discard, { chosen: WILD_VALUES.includes(g.discard.value) ? g.active_color : null });
    hc.hidden = false;
    if (discardKey !== lastDiscardKey && lastDiscardKey) { hc.classList.remove('slam'); void hc.offsetWidth; hc.classList.add('slam'); }
  } else hc.hidden = true;
  if (g.status === 'awaiting_color') {
    hc.hidden = false; hc.style.width = (R * 1.2) + 'px';
    hc.innerHTML = `<svg viewBox="-50 -50 100 100" class="card-svg wheel">${COLORS.map((c, i) => `<path d="M0,0 L${50 * Math.cos(i * Math.PI / 2)},${50 * Math.sin(i * Math.PI / 2)} A50,50 0 0 1 ${50 * Math.cos((i + 1) * Math.PI / 2)},${50 * Math.sin((i + 1) * Math.PI / 2)} Z" fill="${HEX[c]}"/>`).join('')}</svg>`;
  }
  lastDiscardKey = discardKey;

  // messages on two opposite sides so everyone can read one of them
  const msg = statusMessage();
  const mini = g.discard && hubMode === 'ring' ? `<div class="mini">${cardSVG(g.discard, { chosen: WILD_VALUES.includes(g.discard.value) ? g.active_color : null })}</div>` : '';
  const fs = L.font * 0.95, off = R * 2.05;
  const side = (rot) => `<div class="side" style="font-size:${fs}px;transform:rotate(${rot}deg) translate(-50%, ${off}px) ;transform-origin:0 0">${mini}<span class="msg">${esc(msg)}</span></div>`;
  $('hubLabels').innerHTML = (msg || mini) ? side(0) + side(180) : '';
}

function statusMessage() {
  const g = S.game, p = g.players;
  if (g.status === 'awaiting_start_card') return g.message?.startsWith('Wild Draw Four') ? 'Flip another card!' : 'Flip the first card';
  if (g.status === 'awaiting_color') return `${p[g.pending_color?.player ?? g.current]?.name}: pick a colour`;
  if (g.status === 'round_over') return `${p[g.winner]?.name} wins!`;
  if (g.status === 'playing') return `${p[g.current]?.name}'s turn`;
  return '';
}

// ---------------------------------------------------------------- seats
function renderSeats() {
  const g = S.game, box = $('seats');
  while (box.children.length > L.seats.length) box.lastChild.remove();
  while (box.children.length < L.seats.length) {
    const d = document.createElement('div'); d.className = 'seat';
    d.innerHTML = `<div class="plate"><div class="turn-tag">YOUR TURN</div><span class="badge"></span><span class="name"></span><span class="uno" hidden>UNO</span><span class="cards"><i></i><b></b></span><span class="wins"></span></div>`;
    box.appendChild(d);
  }
  L.seats.forEach((s, i) => {
    const el = box.children[i], p = g.players[i];
    el.style.transform = `translate(${s.x}px, ${s.y}px) rotate(${s.angle}deg)`;
    el.style.fontSize = L.font + 'px';
    el.classList.toggle('current', i === g.current && (g.status === 'playing' || g.status === 'awaiting_color'));
    el.classList.toggle('next', i === g.next && g.status === 'playing');
    el.classList.toggle('winner', g.status === 'round_over' && g.winner === i);
    el.querySelector('.badge').textContent = i + 1;
    el.querySelector('.name').textContent = p.name;
    el.querySelector('.cards b').textContent = p.cards;
    el.querySelector('.uno').hidden = p.cards !== 1;
    el.querySelector('.wins').textContent = p.wins ? `🏆${p.wins}` : '';
  });
}

// ================================================================ effects
function fxAt(x, y, rot, html, cls, ms, size, dy = 0) {
  const d = document.createElement('div');
  d.className = 'fx';
  d.style.transform = `translate(${x}px, ${y}px) rotate(${rot}deg) translate(0, ${dy}px)`;
  d.innerHTML = `<div class="fx-inner ${cls}" style="${size ? `width:${size}px;height:${size}px;` : ''}">${html}</div>`;
  $('fx').appendChild(d);
  setTimeout(() => d.remove(), ms);
  return d;
}
const seatPos = (i) => L.seats[i] || { x: L.center[0], y: L.center[1], angle: 0, nx: 0, ny: 1 };
const C = () => L.center;

const SKIP_SVG = `<svg viewBox="-50 -50 100 100"><circle r="40" fill="none" stroke="#ff4d5a" stroke-width="12"/><line x1="-28" y1="28" x2="28" y2="-28" stroke="#ff4d5a" stroke-width="12" stroke-linecap="round"/></svg>`;
const REV_SVG = (c) => `<svg viewBox="-50 -50 100 100"><g fill="${c}"><path d="M-32 8 L8 -32 L8 -46 L38 -16 L8 14 L8 0 L-18 26 Z"/><path d="M32 -8 L-8 32 L-8 46 L-38 16 L-8 -14 L-8 0 L18 -26 Z"/></g></svg>`;

function playEvent(e) {
  if (!S || !L) return;
  const f = L.font;
  switch (e.kind) {
    case 'play': {
      const ring = $('ring');
      ring.classList.remove('pulse'); void ring.offsetWidth; ring.classList.add('pulse');
      break;
    }
    case 'skip': {
      const s = seatPos(e.player);
      const px = s.x - s.nx * f * 3.2, py = s.y - s.ny * f * 3.2;
      fxAt(px, py, s.angle, SKIP_SVG, 'stamp', 1900, f * 5);
      fxAt(px, py, s.angle, `<div class="fx-text" style="font-size:${f * 1.4}px;color:#ff4d5a">SKIPPED</div>`, 'burst', 1700, 0, f * 3.4);
      break;
    }
    case 'reverse': {
      const o = $('orbit'); o.classList.remove('flip'); void o.offsetWidth; o.classList.add('flip');
      const [cx, cy] = C();
      fxAt(cx, cy, 0, REV_SVG(activeColor()), 'stamp', 1900, L.ringR * 1.6);
      [0, 180].forEach(r => fxAt(cx, cy, r, `<div class="fx-text" style="font-size:${f * 1.2}px;color:${activeColor()}">${e.direction === 1 ? 'CLOCKWISE ↻' : 'REVERSE ↺'}</div>`, 'burst', 1700, 0, L.ringR * 1.75));
      break;
    }
    case 'draw': {
      const s = seatPos(e.player), [cx, cy] = C();
      const n = Math.min(e.n || 1, 8);
      const tx = s.x - s.nx * f * 2.8, ty = s.y - s.ny * f * 2.8;
      for (let i = 0; i < n; i++) {
        setTimeout(() => {
          const d = document.createElement('div');
          d.className = 'fly';
          d.style.width = (f * 2.2) + 'px';
          d.style.setProperty('--x0', cx + 'px'); d.style.setProperty('--y0', cy + 'px');
          d.style.setProperty('--x1', (tx + (i - n / 2) * f * 0.5) + 'px'); d.style.setProperty('--y1', ty + 'px');
          d.style.setProperty('--r', (s.angle + (i - n / 2) * 8) + 'deg');
          d.innerHTML = cardSVG(null, { back: true });
          $('fx').appendChild(d);
          setTimeout(() => d.remove(), 800);
        }, i * 140);
      }
      if (e.n > 1 || e.forced) {
        setTimeout(() => fxAt(tx, ty, s.angle, `<div class="fx-text" style="font-size:${f * 3}px;color:${e.n >= 4 ? '#c47cff' : '#ffd23f'}">+${e.n}</div>`, 'burst', 1700), n * 140 + 300);
      }
      break;
    }
    case 'color': {
      const [cx, cy] = C(), col = GLOW[e.color] || '#fff';
      for (let i = 0; i < 3; i++) setTimeout(() => {
        const r = document.createElement('div'); r.className = 'ripple';
        r.style.left = cx + 'px'; r.style.top = cy + 'px';
        r.style.setProperty('--c', col); r.style.setProperty('--s', Math.max(L.W, L.H) * 1.2 + 'px');
        $('fx').appendChild(r); setTimeout(() => r.remove(), 1500);
      }, i * 220);
      [0, 180].forEach(rot => fxAt(cx, cy, rot, `<div class="fx-text" style="font-size:${f * 1.8}px;color:${col}">${String(e.color).toUpperCase()}!</div>`, 'burst', 1700, 0, L.ringR * 1.85));
      break;
    }
    case 'uno': {
      const s = seatPos(e.player);
      fxAt(s.x - s.nx * f * 3, s.y - s.ny * f * 3, s.angle, `<div class="fx-text" style="font-size:${f * 2.6}px;color:#ff4d5a">UNO!</div>`, 'shake', 1900);
      break;
    }
    case 'win': {
      const [cx, cy] = C(), name = S.game.players[e.player]?.name ?? 'Winner';
      [0, 180].forEach(rot => fxAt(cx, cy, rot, `<div class="fx-text" style="font-size:${f * 2.2}px;color:#ffd23f">🏆 ${esc(name)} WINS!</div>`, 'banner', 4600, 0, L.ringR * 1.45 + f * 1.2));
      confetti();
      break;
    }
    case 'start': case 'new_round': {
      const [cx, cy] = C();
      [0, 180].forEach(rot => fxAt(cx, cy, rot, `<div class="fx-text" style="font-size:${f * 1.6}px;color:#fff">${e.kind === 'start' ? "LET'S PLAY!" : 'NEW ROUND'}</div>`, 'burst', 1700, 0, L.ringR * 1.5));
      break;
    }
  }
}

// ---------------------------------------------------------------- confetti
function confetti() {
  const cv = $('confetti'), ctx = cv.getContext('2d');
  cv.width = L.W; cv.height = L.H;
  const cols = Object.values(GLOW).concat(['#fff']);
  const parts = Array.from({ length: 260 }, () => ({
    x: L.center[0], y: L.center[1], vx: (Math.random() - .5) * 70, vy: (Math.random() - .5) * 70,
    s: 8 + Math.random() * 14, r: Math.random() * 6, vr: (Math.random() - .5) * .4, c: cols[(Math.random() * cols.length) | 0],
  }));
  const t0 = performance.now();
  (function step(t) {
    const k = (t - t0) / 1000;
    ctx.clearRect(0, 0, cv.width, cv.height);
    parts.forEach(p => {
      p.x += p.vx; p.y += p.vy; p.vx *= 0.975; p.vy *= 0.975; p.r += p.vr;
      ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(p.r); ctx.globalAlpha = Math.max(0, 1 - k / 4);
      ctx.fillStyle = p.c; ctx.fillRect(-p.s / 2, -p.s / 4, p.s, p.s / 2); ctx.restore();
    });
    if (k < 4.2) requestAnimationFrame(step); else ctx.clearRect(0, 0, cv.width, cv.height);
  })(t0);
}

// ================================================================ calibration handles (on the projector itself)
let dragging = -1;
function drawHandles() {
  if (PREVIEW || !S?.calibration_mode) return;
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
  pushT = setTimeout(() => host.send({ type: 'corners', corners: liveCorners.map(([x, y]) => [+x.toFixed(4), +y.toFixed(4)]) }), 80);
});
$('handles').addEventListener('pointerup', () => { dragging = -1; });

// ================================================================ start, fullscreen, wake lock
let wake = null;
async function keepAwake() { try { wake = await navigator.wakeLock?.request('screen'); } catch {} }
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') keepAwake(); });
async function goFullscreen() {
  const el = document.documentElement;
  try {
    if (el.requestFullscreen) await el.requestFullscreen({ navigationUI: 'hide' });
    else if (el.webkitRequestFullscreen) el.webkitRequestFullscreen();
  } catch {}
}
$('btnFs').onclick = (e) => { e.stopPropagation(); goFullscreen(); keepAwake(); document.body.classList.add('dismissed'); };
$('fsPrompt').onclick = () => { keepAwake(); document.body.classList.add('dismissed'); };
document.addEventListener('fullscreenchange', () => { document.body.classList.toggle('fs', !!document.fullscreenElement); setTimeout(() => { hello(); render(S); }, 200); });
addEventListener('keydown', (e) => { if (e.key.toLowerCase() === 'f') goFullscreen(); });
