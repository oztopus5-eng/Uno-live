// UNO card detection with OpenCV.js – runs entirely on the phone.
// Pipeline (v3 – trained on photos of Oz's own deck, all 60 card faces x 4 photos):
//  1. auto white-balance / brightness from the whitest pixels (card borders)
//  2. motion check – only read a card once the scene has been still for a few frames
//  3. find the card: its face is the hole inside the closed white border (the oval line on this deck
//     touches the border, so the face shows up as 1–4 holes that are re-joined). Falls back to the old
//     colour-blob finder.
//  4. warp the card flat, read the colour: a coloured card is >=95% one hue, a wild is a mix
//  4b. card backs (v4): a black card with a red oval and no green/blue is a BACK – never a playable card;
//     cards cut off by the edge of the view are ignored
//  5. read the value: compare a 24x36 "whiteness" fingerprint of the whole card (big symbol, corner
//     indices, underlines) with the built-in deck (deck.js) + anything the user taught, both ways up
// Held-out accuracy on the training photos: colour 100%, value 100% (1428/1428, any scale/orientation).
// Every result carries a confidence so the app can ask a human when unsure.
import { COLORED_VALUES, WILD_VALUES } from './cards.js';
import { DECK } from './deck.js';

export const CARD_W = 200, CARD_H = 310, SYM_W = 40, SYM_H = 60, FW = 24, FH = 36;
const FACE_ASPECT = 1.62;
const CLASS_HUES = { red: [[0, 12], [158, 180]], yellow: [[10, 38]], green: [[34, 92]], blue: [[88, 135]] };

export function createVision(cv) {
  const kernel = (n) => cv.Mat.ones(n, n, cv.CV_8U);
  const K3 = kernel(3);
  const del = (...ms) => ms.forEach(m => m && !m.isDeleted() && m.delete());

  function toHSV(rgb) { const hsv = new cv.Mat(); cv.cvtColor(rgb, hsv, cv.COLOR_RGB2HSV); return hsv; }
  function emptyMask(rows, cols) { return cv.Mat.zeros(rows, cols, cv.CV_8UC1); }
  function percentileFromHist(hist, total, p) {
    const target = total * p; let acc = 0;
    for (let i = 0; i < hist.length; i++) { acc += hist[i]; if (acc >= target) return i; }
    return hist.length - 1;
  }

  function orderQuad(pts) {
    const c = pts.reduce((a, p) => [a[0] + p[0] / 4, a[1] + p[1] / 4], [0, 0]);
    let q = [...pts].sort((a, b) => Math.atan2(a[1] - c[1], a[0] - c[0]) - Math.atan2(b[1] - c[1], b[0] - c[0]));
    let s = 0; q.forEach((p, i) => { if (p[0] + p[1] < q[s][0] + q[s][1]) s = i; });
    q = q.slice(s).concat(q.slice(0, s));
    const w = Math.hypot(q[1][0] - q[0][0], q[1][1] - q[0][1]), h = Math.hypot(q[3][0] - q[0][0], q[3][1] - q[0][1]);
    if (w > h) q = q.slice(1).concat(q.slice(0, 1));
    return q;
  }

  // ------------------------------------------------------------ lighting
  function normalizeLight(rgb) {
    // white reference = the brightest 10% of not-too-saturated pixels. Warm (tungsten/projector) light makes
    // white card borders look cream (saturation ~80), so allow up to 120 and pick by brightness.
    const hsv = toHSV(rgb), d = hsv.data, N = rgb.rows * rgb.cols, px = rgb.data;
    const vh = new Array(256).fill(0); let nc = 0;
    for (let i = 0; i < N; i++) if (d[i * 3 + 1] < 120) { vh[d[i * 3 + 2]]++; nc++; }
    const out = rgb.clone();
    if (nc >= 30) {
      const thr = Math.max(90, percentileFromHist(vh, nc, 0.9));
      let r = 0, g = 0, b = 0, n = 0;
      for (let i = 0; i < N; i++) if (d[i * 3 + 1] < 120 && d[i * 3 + 2] >= thr) { r += px[i * 3]; g += px[i * 3 + 1]; b += px[i * 3 + 2]; n++; }
      if (n >= 30) {
        let gains = [r / n, g / n, b / n].map(m => Math.min(3, Math.max(0.8, 235 / Math.max(m, 1))));
        const gmin = Math.min(...gains); gains = gains.map(x => gmin * Math.min(x / gmin, 2.0));
        const o = out.data;
        for (let i = 0; i < N; i++) for (let k = 0; k < 3; k++) o[i * 3 + k] = Math.min(255, px[i * 3 + k] * gains[k]);
      }
    }
    del(hsv);
    return out;
  }

  function whiteBalance(card) {
    const hsv = toHSV(card), d = hsv.data, N = card.rows * card.cols, px = card.data;
    const vh = new Array(256).fill(0); let nc = 0;
    for (let i = 0; i < N; i++) if (d[i * 3 + 1] < 100 && d[i * 3 + 2] > 120) { vh[d[i * 3 + 2]]++; nc++; }
    const out = card.clone();
    if (nc >= 150) {
      const thr = percentileFromHist(vh, nc, 0.85);
      let r = 0, g = 0, b = 0, n = 0;
      for (let i = 0; i < N; i++) if (d[i * 3 + 1] < 100 && d[i * 3 + 2] >= thr) { r += px[i * 3]; g += px[i * 3 + 1]; b += px[i * 3 + 2]; n++; }
      if (n >= 100) {
        const mean = [r / n, g / n, b / n], target = Math.max(...mean);
        const gains = mean.map(m => Math.min(1.8, Math.max(0.6, target / Math.max(m, 1))));
        const stretch = target < 200 ? 235 / Math.max(target, 1) : 1;
        const o = out.data;
        for (let i = 0; i < N; i++) for (let k = 0; k < 3; k++) o[i * 3 + k] = Math.min(255, px[i * 3 + k] * gains[k] * stretch);
      }
    }
    del(hsv);
    return out;
  }

  // ------------------------------------------------------------ card finding
  function classMasks(work) {
    const hsv = toHSV(work), d = hsv.data, R = work.rows, C = work.cols, N = R * C;
    const masks = {}; for (const k of ['red', 'yellow', 'green', 'blue', 'dark']) masks[k] = emptyMask(R, C);
    const white = emptyMask(R, C), sat = emptyMask(R, C);
    const hueIn = (h, ranges) => ranges.some(([lo, hi]) => h >= lo && h <= hi);
    for (let i = 0; i < N; i++) {
      const h = d[i * 3], s = d[i * 3 + 1], v = d[i * 3 + 2];
      const isSat = s > 90 && v > 60;
      if (isSat) {
        sat.data[i] = 255;
        for (const k of ['red', 'yellow', 'green', 'blue']) if (hueIn(h, CLASS_HUES[k])) masks[k].data[i] = 255;
      }
      if (v < 70) masks.dark.data[i] = 255;
      if (s < 70 && v > 150) white.data[i] = 255;
    }
    del(hsv);
    return { masks, white, sat };
  }

  function rectQuad(rect) {
    return orderQuad(cv.RotatedRect.points(rect).map(p => [p.x, p.y]));
  }

  function verify(quad, cls, white) {
    const gw = 48, gh = 78, pad = 5, W2 = gw + 2 * pad, H2 = gh + 2 * pad;
    const ux = [(quad[1][0] - quad[0][0]) / gw, (quad[1][1] - quad[0][1]) / gw];
    const uy = [(quad[3][0] - quad[0][0]) / gh, (quad[3][1] - quad[0][1]) / gh];
    const big = [
      [quad[0][0] - pad * ux[0] - pad * uy[0], quad[0][1] - pad * ux[1] - pad * uy[1]],
      [quad[1][0] + pad * ux[0] - pad * uy[0], quad[1][1] + pad * ux[1] - pad * uy[1]],
      [quad[2][0] + pad * ux[0] + pad * uy[0], quad[2][1] + pad * ux[1] + pad * uy[1]],
      [quad[3][0] - pad * ux[0] + pad * uy[0], quad[3][1] - pad * ux[1] + pad * uy[1]],
    ];
    const src = cv.matFromArray(4, 1, cv.CV_32FC2, big.flat());
    const dst = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, W2, 0, W2, H2, 0, H2]);
    const M = cv.getPerspectiveTransform(src, dst);
    const wc = new cv.Mat(), ww = new cv.Mat(), size = new cv.Size(W2, H2);
    cv.warpPerspective(cls, wc, M, size, cv.INTER_NEAREST);
    cv.warpPerspective(white, ww, M, size, cv.INTER_NEAREST);
    let inN = 0, inHit = 0, bandN = 0, bandW = 0, ringN = 0, ringHit = 0;
    for (let y = 0; y < H2; y++) for (let x = 0; x < W2; x++) {
      const i = y * W2 + x, c = wc.data[i] > 0, w = ww.data[i] > 0;
      const inner = x >= pad + 1 && x < W2 - pad - 1 && y >= pad + 1 && y < H2 - pad - 1;
      if (inner) {
        inN++; if (c || w) inHit++;
        const deep = x >= pad + 5 && x < W2 - pad - 5 && y >= pad + 5 && y < H2 - pad - 5;
        if (!deep) { ringN++; if (c) ringHit++; }
      }
      const inBand = x >= 1 && x < W2 - 1 && y >= 1 && y < H2 - 1 && !(x >= pad - 1 && x < W2 - pad + 1 && y >= pad - 1 && y < H2 - pad + 1);
      if (inBand) { bandN++; if (w) bandW++; }
    }
    del(src, dst, M, wc, ww);
    return [inHit / inN, bandW / bandN, ringHit / ringN];
  }

  function findCard(work) {
    const H = work.rows, W = work.cols, total = H * W;
    const { masks, white, sat } = classMasks(work);
    const found = [];
    for (const [name, raw] of Object.entries(masks)) {
      const m = new cv.Mat(); cv.morphologyEx(raw, m, cv.MORPH_OPEN, K3);
      let inside = m;
      if (name === 'dark') { inside = new cv.Mat(); cv.bitwise_or(m, sat, inside); }
      const labels = new cv.Mat(), stats = new cv.Mat(), cents = new cv.Mat();
      const n = cv.connectedComponentsWithStats(m, labels, stats, cents, 8, cv.CV_32S);
      const st = stats.data32S;
      let comps = [];
      for (let i = 1; i < n; i++) { const a = st[i * 5 + 4]; if (a > total * 0.002 && a < total * 0.6) comps.push(i); }
      comps.sort((a, b) => st[b * 5 + 4] - st[a * 5 + 4]); comps = comps.slice(0, 7);
      // convex hull of each component (minAreaRect of a union == minAreaRect of the union of hulls)
      const hulls = {};
      const L = labels.data32S;
      for (const ci of comps) {
        const x0 = st[ci * 5], y0 = st[ci * 5 + 1], w = st[ci * 5 + 2], h = st[ci * 5 + 3];
        const pts = [];
        for (let y = y0; y < y0 + h; y++) {
          let first = -1, last = -1;
          for (let x = x0; x < x0 + w; x++) if (L[y * W + x] === ci) { if (first < 0) first = x; last = x; }
          if (first >= 0) { pts.push(first, y); if (last !== first) pts.push(last, y); }
        }
        const pm = cv.matFromArray(pts.length / 2, 1, cv.CV_32SC2, pts), hull = new cv.Mat();
        cv.convexHull(pm, hull, false, true);
        hulls[ci] = Array.from(hull.data32S);
        del(pm, hull);
      }
      const groups = comps.map(c => [c]);
      for (let a = 0; a < comps.length; a++) for (let b = a + 1; b < comps.length; b++) groups.push([comps[a], comps[b]]);
      for (const g of groups) {
        const P = g.flatMap(c => hulls[c]);
        const pm = cv.matFromArray(P.length / 2, 1, cv.CV_32SC2, P);
        const rect = cv.minAreaRect(pm); del(pm);
        const rw = rect.size.width, rh = rect.size.height;
        if (Math.min(rw, rh) < 16) continue;
        const frac = (rw * rh) / total;
        if (frac < 0.008 || frac > 0.7) continue;
        const aspect = Math.max(rw, rh) / Math.max(Math.min(rw, rh), 1e-3);
        if (aspect < 1.3 || aspect > 1.95) continue;
        const quad = rectQuad(rect);
        const [inFill, border, edge] = verify(quad, inside, white);
        if (inFill < 0.8 || border < 0.45 || edge < 0.6) continue;
        const aspectScore = Math.exp(-(((aspect - FACE_ASPECT) / 0.2) ** 2));
        let score = inFill ** 2 * edge ** 2 * Math.min(1, border / 0.8) * (0.6 + 0.4 * aspectScore);
        if (name === 'dark') score *= 0.95;
        found.push({ quad, score, source: name, frac });
      }
      if (inside !== m) del(inside);
      del(m, labels, stats, cents);
    }
    Object.values(masks).forEach(m => del(m)); del(white, sat);
    found.sort((a, b) => (b.score + 0.06 * Math.min(1, b.frac / 0.05)) - (a.score + 0.06 * Math.min(1, a.frac / 0.05)));
    return found[0] || null;
  }

  function combos(n, k, start = 0, cur = [], out = []) {
    if (cur.length === k) { out.push([...cur]); return out; }
    for (let i = start; i < n; i++) { cur.push(i); combos(n, k, i + 1, cur, out); cur.pop(); }
    return out;
  }
  function findCardBorder(work, opts = {}) {
    const H = work.rows, W = work.cols, total = H * W;
    const hsv = new cv.Mat(); cv.cvtColor(work, hsv, cv.COLOR_RGB2HSV);
    const d = hsv.data, white = cv.Mat.zeros(H, W, cv.CV_8UC1);
    let vmax = 0; for (let i = 0; i < total; i++) if (d[i * 3 + 1] < 60 && d[i * 3 + 2] > vmax) vmax = d[i * 3 + 2];
    const vthr = Math.max(110, Math.min(170, vmax * (opts.vk || 0.68)));
    for (let i = 0; i < total; i++) if (d[i * 3 + 1] < 75 && d[i * 3 + 2] > vthr) white.data[i] = 255;
    hsv.delete();
    const cl = new cv.Mat(); cv.morphologyEx(white, cl, cv.MORPH_CLOSE, K3); white.delete();
    const cs = new cv.MatVector(), hier = new cv.Mat();
    cv.findContours(cl, cs, hier, cv.RETR_CCOMP, cv.CHAIN_APPROX_SIMPLE);
    const wm = cl.data;
    // how much of a thin band just outside the quad is white (the card's border)
    const band = (q, off) => { const c = q.reduce((a, p) => [a[0] + p[0] / 4, a[1] + p[1] / 4], [0, 0]); let n = 0, hit = 0;
      for (let e = 0; e < 4; e++) { const p = q[e], r = q[(e + 1) % 4]; for (let t = 0.08; t < 0.93; t += 0.05) {
        const x = p[0] + (r[0] - p[0]) * t, y = p[1] + (r[1] - p[1]) * t, dx = x - c[0], dy = y - c[1], L = Math.hypot(dx, dy) || 1;
        const X = Math.round(x + dx / L * off), Y = Math.round(y + dy / L * off); if (X < 0 || Y < 0 || X >= W || Y >= H) continue; n++; if (wm[Y * W + X]) hit++; } }
      return n ? hit / n : 0; };
    const byParent = new Map();
    for (let i = 0; i < cs.size(); i++) {
      const parent = hier.data32S[i * 4 + 3]; if (parent < 0) continue;
      const c = cs.get(i), a = cv.contourArea(c);
      if (a < total * 0.0015) { c.delete(); continue; }
      const hull = new cv.Mat(); cv.convexHull(c, hull, false, true); c.delete();
      const pts = Array.from(hull.data32S); hull.delete();
      if (!byParent.has(parent)) byParent.set(parent, []);
      byParent.get(parent).push({ a, pts });
    }
    cs.delete(); hier.delete();
    const found = [];
    for (const holes of byParent.values()) {
      holes.sort((x, y) => y.a - x.a); const hs = holes.slice(0, 7);
      for (let k = 1; k <= Math.min(4, hs.length); k++) for (const g of combos(hs.length, k)) {
        const P = g.flatMap(i => hs[i].pts), area = g.reduce((s, i) => s + hs[i].a, 0);
        const pm = cv.matFromArray(P.length / 2, 1, cv.CV_32SC2, P), hull = new cv.Mat(); cv.convexHull(pm, hull, false, true);
        const ha = cv.contourArea(hull), rect = cv.minAreaRect(hull); pm.delete(); hull.delete();
        const rw = Math.min(rect.size.width, rect.size.height), rh = Math.max(rect.size.width, rect.size.height);
        if (rw < 14) continue;
        const frac = rw * rh / total; if (frac < 0.006 || frac > 0.85) continue;
        const aspect = rh / rw; if (aspect < 1.35 || aspect > 1.95) continue;
        const rectness = ha / (rw * rh), cover = area / (rw * rh);
        if (rectness < 0.88 || cover < 0.3) continue;
        const quad = orderQuad(cv.RotatedRect.points(rect).map(p => [p.x, p.y]));
        const border = band(quad, Math.max(2, rw * 0.035));
        if (border < 0.55 || (cover < 0.6 && border < 0.8)) continue;
        const aspectScore = Math.exp(-(((aspect - 1.62) / 0.15) ** 2));
        const score = rectness ** 2 * Math.min(1, cover / 0.85) ** 0.5 * Math.min(1, border / 0.85) * (0.4 + 0.6 * aspectScore);
        found.push({ quad, score, border, frac, cover, rectness, aspect, source: 'border' });
      }
    }
    cl.delete();
    found.sort((a, b) => (b.score + 0.3 * Math.min(1, b.frac / 0.1)) - (a.score + 0.3 * Math.min(1, a.frac / 0.1)));
    return found[0] || null;
  }

  // ------------------------------------------------------------ colour (v2)
  const HR = { red: [[0, 9], [165, 180]], yellow: [[16, 38]], green: [[39, 90]], blue: [[91, 135]] };
  function classifyColor(card) {
    const W = card.cols, H = card.rows, mx = Math.round(W * 0.05), my = Math.round(H * 0.04);
    const hsv = toHSV(card), d = hsv.data; let n = 0, dark = 0; const cnt = { red: 0, yellow: 0, green: 0, blue: 0 };
    for (let y = my; y < H - my; y++) for (let x = mx; x < W - mx; x++) {
      const i = (y * W + x) * 3, h = d[i], s = d[i + 1], v = d[i + 2]; n++;
      if (v < 70) { dark++; continue; }
      if (s > 42 && v > 60) for (const k in HR) if (HR[k].some(([a, b]) => h >= a && h <= b)) { cnt[k]++; break; }
    }
    del(hsv);
    const fr = Object.entries(cnt).map(([k, v]) => [k, v / n]).sort((a, b) => b[1] - a[1]);
    const [k, f] = fr[0], sum = fr.reduce((a, b) => a + b[1], 0), purity = sum > 0.01 ? f / sum : 0;
    const cl = (x) => Math.max(0, Math.min(1, x));
    // measured on this deck: coloured cards are >=95% one hue (>=24% of the card); wilds are <=76% one hue
    if (purity >= 0.86 && f >= 0.12) return { color: k, confidence: cl((purity - 0.8) / 0.14) * cl(f / 0.3) };
    return { color: 'wild', confidence: f < 0.08 ? cl(0.6 + (dark / n) * 3) : cl((0.9 - purity) / 0.2) };
  }

  // ------------------------------------------------------------ card backs (v4)
  // The back of this deck is black with a big red oval and a yellow logo: lots of dark + red, some yellow,
  // and almost no green or blue. Wild faces are also black but always show all four colours (the Wild oval,
  // the four mini cards on a Wild +4), which is what tells them apart.
  function backScore(card) {
    const W = card.cols, H = card.rows, mx = Math.round(W * 0.07), my = Math.round(H * 0.06);
    const hsv = toHSV(card), d = hsv.data; let n = 0; const c = { dark: 0, red: 0, yellow: 0, green: 0, blue: 0, white: 0 };
    // "dark" is relative to the card's own white border: under warm projector light the black print turns a dim orange
    const vh = new Array(256).fill(0); for (let i = 0; i < W * H; i++) vh[d[i * 3 + 2]]++;
    const darkV = Math.max(70, 0.45 * percentileFromHist(vh, W * H, 0.97));
    for (let y = my; y < H - my; y++) for (let x = mx; x < W - mx; x++) {
      const i = (y * W + x) * 3, h = d[i], s = d[i + 1], v = d[i + 2]; n++;
      if (v < darkV) { c.dark++; continue; }
      if (s < 60 && v > 150) { c.white++; continue; }
      if (s > 60) for (const k in HR) if (HR[k].some(([a, b]) => h >= a && h <= b)) { c[k]++; break; }
    }
    del(hsv);
    const f = Object.fromEntries(Object.entries(c).map(([k, v]) => [k, v / n]));
    const gb = f.green + f.blue, cl = (x) => Math.max(0, Math.min(1, x));
    // each term is 1 when it looks exactly like a back and falls to 0 when it clearly doesn't
    const score = cl((f.dark - 0.12) / 0.18) * cl((f.red - 0.08) / 0.12) * cl((0.05 - gb) / 0.03) * cl((0.35 - f.white) / 0.15);
    return { score, f };
  }

  // ------------------------------------------------------------ value fingerprint (v3)
  // whiteness relative to this card (glare on a blue card is "whiter than blue" but far less than the print),
  // 24x36, colour-independent. Includes the corner indices and the 6/9 underlines.
  function fingerprint(card) {
    const W = card.cols, H = card.rows, mx = Math.round(W * 0.04), my = Math.round(H * 0.035);
    const roi = card.roi(new cv.Rect(mx, my, W - 2 * mx, H - 2 * my));
    const hsv = toHSV(roi); del(roi);
    const N = hsv.rows * hsv.cols, d = hsv.data, wv = new Float32Array(N);
    for (let i = 0; i < N; i++) { const s = d[i * 3 + 1] / 255, v = d[i * 3 + 2] / 255; wv[i] = v * (1 - s) * (1 - s); }
    const srt = Float32Array.from(wv).sort(), lo = srt[Math.floor(N * 0.30)], hi = srt[Math.floor(N * 0.985)];
    const m = emptyMask(hsv.rows, hsv.cols);
    for (let i = 0; i < N; i++) m.data[i] = Math.max(0, Math.min(255, Math.round((wv[i] - lo) / Math.max(0.05, hi - lo) * 255)));
    const sm = new cv.Mat(); cv.resize(m, sm, new cv.Size(FW, FH), 0, 0, cv.INTER_AREA);
    const out = Uint8Array.from(sm.data); del(hsv, m, sm);
    return out;
  }
  function normVec(f) {
    const v = new Float32Array(f.length); let m = 0; for (let i = 0; i < f.length; i++) m += f[i]; m /= f.length;
    let s = 0; for (let i = 0; i < f.length; i++) { v[i] = f[i] - m; s += v[i] * v[i]; } s = Math.sqrt(s) || 1;
    for (let i = 0; i < v.length; i++) v[i] /= s; return v;
  }
  const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
  const b64ToBytes = (b) => Uint8Array.from(atob(b), c => c.charCodeAt(0));
  const BUILTIN = (DECK.items || []).map(([label, b]) => ({ label, v: normVec(b64ToBytes(b)) }));

  function warpCard(work, quad) {
    const src = cv.matFromArray(4, 1, cv.CV_32FC2, quad.flat());
    const dst = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, CARD_W - 1, 0, CARD_W - 1, CARD_H - 1, 0, CARD_H - 1]);
    const M = cv.getPerspectiveTransform(src, dst), out = new cv.Mat();
    cv.warpPerspective(work, out, M, new cv.Size(CARD_W, CARD_H), cv.INTER_LINEAR, cv.BORDER_REPLICATE);
    del(src, dst, M);
    return out;
  }

  // ------------------------------------------------------------ templates
  // user-taught fingerprints (on top of the built-in deck). Old v1 symbol templates are dropped.
  class TemplateStore {
    constructor(saved = []) {
      this.items = [];
      for (const it of saved || []) { try { const data = b64ToBytes(it.b64); if (data.length === FW * FH && it.v === 3) this.items.push({ id: it.id, label: it.label, data }); } catch {} }
      this.cache = new Map();
    }
    add(label, data) {
      if (!COLORED_VALUES.includes(label) && !WILD_VALUES.includes(label) && label !== 'back') throw new Error('Unknown label');
      if (!data || data.length !== FW * FH) throw new Error('No card fingerprint');
      this.items.push({ id: Math.random().toString(36).slice(2, 10), label, data: Uint8Array.from(data) });
      const same = this.items.filter(i => i.label === label);
      for (const old of same.slice(0, -10)) this.items.splice(this.items.indexOf(old), 1);
    }
    removeLabel(label) { this.items = this.items.filter(i => i.label !== label); }
    clear() { this.items = []; this.cache.clear(); }
    // best match against card backs the user taught (0 when none were taught)
    backMatch(fp) {
      const a = normVec(fp), b = Float32Array.from(a).reverse(); let best = 0;
      for (const it of this.items) if (it.label === 'back') best = Math.max(best, dot(a, this.prepped(it)), dot(b, this.prepped(it)));
      return best;
    }
    builtinCounts() { const c = {}; for (const b of BUILTIN) c[b.label] = (c[b.label] || 0) + 1; return c; }
    userCounts() { const c = {}; for (const i of this.items) c[i.label] = (c[i.label] || 0) + 1; return c; }
    counts() { const c = this.builtinCounts(); for (const [k, v] of Object.entries(this.userCounts())) c[k] = (c[k] || 0) + v; return c; }
    serialize() { return this.items.map(({ id, label, data }) => ({ id, label, v: 3, b64: btoa(String.fromCharCode(...data)) })); }
    prepped(it) { if (!this.cache.has(it.id)) this.cache.set(it.id, normVec(it.data)); return this.cache.get(it.id); }
    // best score per label, checking the card both ways up
    match(fp, wild) {
      const allowed = wild ? WILD_VALUES : COLORED_VALUES;
      const a = normVec(fp), b = Float32Array.from(a).reverse();
      const best = {};
      const consider = (label, v) => { if (!allowed.includes(label)) return; const sc = Math.max(dot(a, v), dot(b, v)); if (!(label in best) || sc > best[label]) best[label] = sc; };
      for (const t of BUILTIN) consider(t.label, t.v);
      for (const it of this.items) consider(it.label, this.prepped(it));
      return Object.entries(best).sort((x, y) => y[1] - x[1]);
    }
  }

  // ------------------------------------------------------------ stateful detector
  class Detector {
    constructor(templates) { this.templates = templates; this.reset(); }
    reset() {
      if (this.prevSmall) del(this.prevSmall);
      if (this.lastCard) del(this.lastCard);
      Object.assign(this, { prevSmall: null, stable: 0, consistent: 0, hadMotion: true, committed: null, last: null, lastCard: null, lastSymbol: null, lastIsWild: false, lastIsBack: false });
    }
    markCommittedCurrent() { if (this.last?.found) this.committed = this.last; }

    // rgba: cv.Mat (RGBA) of the play area, already scaled to <= ~480 px on its long side
    // instant: a single frame at or above this confidence is played straight away (no waiting for stillness)
    process(rgba, stableFrames = 4, instant = 0) {
      const t0 = performance.now();
      const rgb = new cv.Mat(); cv.cvtColor(rgba, rgb, cv.COLOR_RGBA2RGB);
      const work = normalizeLight(rgb); del(rgb);
      // motion
      const sw = 96, sh = Math.max(1, Math.round(96 * work.rows / work.cols));
      const small = new cv.Mat(), gray = new cv.Mat();
      cv.resize(work, small, new cv.Size(sw, sh), 0, 0, cv.INTER_AREA);
      cv.cvtColor(small, gray, cv.COLOR_RGB2GRAY); cv.GaussianBlur(gray, gray, new cv.Size(5, 5), 0); del(small);
      let motion = 0;
      if (this.prevSmall && this.prevSmall.rows === gray.rows && this.prevSmall.cols === gray.cols) {
        const diff = new cv.Mat(); cv.absdiff(gray, this.prevSmall, diff); motion = cv.mean(diff)[0]; del(diff);
      }
      if (this.prevSmall) del(this.prevSmall);
      this.prevSmall = gray;
      const moving = motion > 5;
      if (moving) { this.stable = 0; this.hadMotion = true; } else this.stable++;

      const res = { found: false, motion: +motion.toFixed(2), moving, stable: this.stable, t: Date.now() };
      const best = findCardBorder(work) || findCard(work);
      // a card cut off by the edge of the camera view is only partly visible: never read it
      const edge = 3, partial = best && best.quad.some(([x, y]) => x < edge || y < edge || x > work.cols - 1 - edge || y > work.rows - 1 - edge);
      if (best && partial) {
        Object.assign(res, { found: false, partial: true });
        this.lastSymbol = null; this.consistent = 0;
      } else if (best) {
        const warped = warpCard(work, best.quad), card = whiteBalance(warped); del(warped);
        const sym = fingerprint(card);
        const bk = backScore(card), taught = this.templates.backMatch(sym);
        const det = best.source === 'border' ? 0.75 + 0.25 * Math.min(1, best.score / 0.7) : 0.6 + 0.4 * Math.min(1, best.score / 0.45);
        const isBack = bk.score >= 0.5 || taught >= 0.9 || (taught >= 0.8 && bk.score >= 0.2);
        if (isBack) {
          // the back of a card: never a number, colour or action card
          Object.assign(res, { found: true, back: true, quad: best.quad.map(([x, y]) => [x / work.cols, y / work.rows]), source: best.source,
            card: null, back_conf: Math.max(bk.score, taught), detect_conf: det, confidence: 0, color_conf: 0, value_conf: 0, alternatives: [] });
          if (this.lastCard) del(this.lastCard);
          this.lastCard = card; this.lastSymbol = sym; this.lastIsWild = false; this.lastIsBack = true;
          const prev = this.last;
          this.consistent = prev?.found && prev.back && !moved(prev.quad, res.quad) ? this.consistent + 1 : 1;
          if (this.stable >= stableFrames && this.consistent >= stableFrames) res.back_seen = true;
          del(work); this.last = res; res.ms = +(performance.now() - t0).toFixed(1);
          return res;
        }
        this.lastIsBack = false;
        const col = classifyColor(card), isWild = col.color === 'wild';
        const matches = this.templates.match(sym, isWild);
        const [value, vconf, alt] = decideValue(matches, isWild);
        Object.assign(res, {
          found: true, quad: best.quad.map(([x, y]) => [x / work.cols, y / work.rows]), source: best.source,
          card: { color: col.color, value }, color_conf: col.confidence, value_conf: vconf, detect_conf: det,
          confidence: det * col.confidence * vconf, alternatives: alt, has_symbol: !!sym, back_score: +bk.score.toFixed(2),
        });
        if (this.lastCard) del(this.lastCard);
        this.lastCard = card; this.lastSymbol = sym; this.lastIsWild = isWild;
        // new card = the same reading held steady for a few still frames and differs from the last one used
        const prev = this.last;
        const same = prev?.found && !prev.back && prev.card.color === res.card.color && prev.card.value === res.card.value && !moved(prev.quad, res.quad);
        this.consistent = same ? this.consistent + 1 : 1;
        if (this.stable >= stableFrames && this.consistent >= stableFrames && this.isNew(res)) { res.new_card = true; this.committed = res; }
        // 100% sure on this frame: don't wait for the card to settle
        else if (instant > 0 && res.confidence >= instant && this.isNew(res)) { res.new_card = true; res.instant = true; this.committed = res; }
      } else { this.lastSymbol = null; this.consistent = 0; }
      del(work);
      this.last = res;
      res.ms = +(performance.now() - t0).toFixed(1);
      return res;
    }
    isNew(res) {
      const prev = this.committed;
      if (!prev?.found || prev.back) return true;
      if (prev.card.color !== res.card.color || prev.card.value !== res.card.value) return true;
      return moved(prev.quad, res.quad);
    }
    teach(label) {
      if (!this.lastSymbol) throw new Error('No card symbol is visible right now');
      if (label === 'back' && !this.lastIsBack && !this.lastIsWild) throw new Error("That looks like a coloured card face, not a card back");
      if (label !== 'back' && this.lastIsBack) throw new Error("That's the back of a card – tap BACK to teach it, or turn the card face up");
      if (label !== 'back' && this.lastIsWild !== WILD_VALUES.includes(label)) throw new Error("That label doesn't match the card's colour (wild vs coloured)");
      if (this.lastSymbol.length !== FW * FH) throw new Error('No card fingerprint yet');
      this.templates.add(label, this.lastSymbol);
    }
    renderCard(canvas) { if (this.lastCard) cv.imshow(canvas, this.lastCard); }
    renderSymbol(canvas) {
      if (!this.lastSymbol) return false;
      const m = cv.matFromArray(FH, FW, cv.CV_8UC1, Array.from(this.lastSymbol)), big = new cv.Mat();
      cv.resize(m, big, new cv.Size(canvas.width || SYM_W, canvas.height || SYM_H), 0, 0, cv.INTER_NEAREST); cv.imshow(canvas, big); del(m, big); return true;
    }
  }

  function moved(a, b) {
    const mean = (q) => q.reduce((s, p) => [s[0] + p[0] / 4, s[1] + p[1] / 4], [0, 0]);
    const size = Math.hypot(a[0][0] - a[2][0], a[0][1] - a[2][1]);
    const [ma, mb] = [mean(a), mean(b)];
    const shift = Math.hypot(ma[0] - mb[0], ma[1] - mb[1]) / Math.max(size, 1e-6);
    const ang = (q) => Math.atan2(q[1][1] - q[0][1], q[1][0] - q[0][0]) * 180 / Math.PI;
    let rot = Math.abs(ang(a) - ang(b)); rot = Math.min(rot, 360 - rot);
    return shift > 0.08 || rot > 6;
  }

  // scores are normalised correlations. Held-out on the training photos: correct reads have score >= 0.88
  // and a lead >= 0.045 over the runner-up in 99% of cases (median 0.98 / 0.16).
  function decideValue(matches, isWild) {
    const alt = matches.slice(0, 4).map(([value, score]) => ({ value, score: +score.toFixed(3) }));
    if (matches.length) {
      const [l1, s1] = matches[0], s2 = matches[1]?.[1] ?? 0;
      if (s1 >= 0.6) {
        const conf = Math.max(0, Math.min(1, (s1 - 0.7) / 0.2)) * Math.max(0, Math.min(1, 0.35 + (s1 - s2) * 8));
        return [l1, conf, alt];
      }
    }
    return [isWild ? 'wild' : null, isWild ? 0.3 : 0, alt];
  }

  function warpAndBalance(work, quad) { const w = warpCard(work, quad), c = whiteBalance(w); del(w); return c; }
  return { TemplateStore, Detector, findCard, findCardBorder, normalizeLight, warpAndBalance, classifyColor, fingerprint, backScore, moved };
}
