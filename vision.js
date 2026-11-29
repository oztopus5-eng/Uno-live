// UNO card detection with OpenCV.js – runs entirely on the phone.
// Pipeline (same as the original Python version):
//  1. auto white-balance / brightness from the whitest pixels (card borders)
//  2. motion check – only read a card once the scene has been still for a few frames
//  3. find card faces: group pixels by colour class, take rotated rectangles, and keep only
//     ones that are solid colour just inside the edge AND framed by a white border
//  4. warp the card upright, read the colour from a hue histogram (mostly black = wild)
//  5. isolate the symbol inside the white oval and compare it to symbols the user taught
//     (colour-independent: teaching a red 7 also teaches blue 7)
// Every result carries a confidence so the app can ask a human when unsure.
import { COLORED_VALUES, WILD_VALUES } from './cards.js';

export const CARD_W = 200, CARD_H = 310, SYM_W = 40, SYM_H = 60;
const FACE_ASPECT = 1.62;
const CLASS_HUES = { red: [[0, 12], [158, 180]], yellow: [[10, 38]], green: [[34, 92]], blue: [[88, 135]] };
const HUE_RANGES = { red: [[0, 9], [166, 180]], yellow: [[14, 36]], green: [[37, 90]], blue: [[91, 135]] };

export function createVision(cv) {
  const kernel = (n) => cv.Mat.ones(n, n, cv.CV_8U);
  const K2 = kernel(2), K3 = kernel(3), K5 = kernel(5);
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
    // only near-neutral pixels can be "white"; take the brightest 10% of those as the reference
    const hsv = toHSV(rgb), d = hsv.data, N = rgb.rows * rgb.cols, px = rgb.data;
    const vh = new Array(256).fill(0); let nc = 0;
    for (let i = 0; i < N; i++) if (d[i * 3 + 1] < 60) { vh[d[i * 3 + 2]]++; nc++; }
    const out = rgb.clone();
    if (nc >= 30) {
      const thr = Math.max(90, percentileFromHist(vh, nc, 0.9));
      let r = 0, g = 0, b = 0, n = 0;
      for (let i = 0; i < N; i++) if (d[i * 3 + 1] < 60 && d[i * 3 + 2] >= thr) { r += px[i * 3]; g += px[i * 3 + 1]; b += px[i * 3 + 2]; n++; }
      if (n >= 30) {
        let gains = [r / n, g / n, b / n].map(m => Math.min(3, Math.max(0.8, 235 / Math.max(m, 1))));
        const gmin = Math.min(...gains); gains = gains.map(x => gmin * Math.min(x / gmin, 1.6));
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
    for (let i = 0; i < N; i++) if (d[i * 3 + 1] < 70 && d[i * 3 + 2] > 120) { vh[d[i * 3 + 2]]++; nc++; }
    const out = card.clone();
    if (nc >= 150) {
      const thr = percentileFromHist(vh, nc, 0.85);
      let r = 0, g = 0, b = 0, n = 0;
      for (let i = 0; i < N; i++) if (d[i * 3 + 1] < 70 && d[i * 3 + 2] >= thr) { r += px[i * 3]; g += px[i * 3 + 1]; b += px[i * 3 + 2]; n++; }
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

  function warpCard(work, quad) {
    const src = cv.matFromArray(4, 1, cv.CV_32FC2, quad.flat());
    const dst = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, CARD_W - 1, 0, CARD_W - 1, CARD_H - 1, 0, CARD_H - 1]);
    const M = cv.getPerspectiveTransform(src, dst), out = new cv.Mat();
    cv.warpPerspective(work, out, M, new cv.Size(CARD_W, CARD_H), cv.INTER_LINEAR, cv.BORDER_REPLICATE);
    del(src, dst, M);
    return out;
  }

  // ------------------------------------------------------------ colour
  function classifyColor(card) {
    const hsv = toHSV(card), d = hsv.data, H = card.rows, W = card.cols;
    const ox = Math.floor(W * 0.03), oy = Math.floor(H * 0.03), ix = Math.floor(W * 0.22), iy = Math.floor(H * 0.20);
    let n = 0, col = 0, dark = 0, amb = 0;
    const counts = { red: 0, yellow: 0, green: 0, blue: 0 };
    for (let y = oy; y < H - oy; y++) for (let x = ox; x < W - ox; x++) {
      if (x >= ix && x < W - ix && y >= iy && y < H - iy) continue;
      n++;
      const i = (y * W + x) * 3, h = d[i], s = d[i + 1], v = d[i + 2];
      if (v < 60) dark++;
      if (s > 80 && v > 60) {
        col++;
        for (const [k, ranges] of Object.entries(HUE_RANGES)) if (ranges.some(([lo, hi]) => h >= lo && h <= hi)) counts[k]++;
        if (h >= 10 && h <= 13) amb++;
      }
    }
    del(hsv);
    counts.red += Math.floor(amb / 2); counts.yellow += amb - Math.floor(amb / 2);
    const fracCol = col / n, fracDark = dark / n;
    const totalCol = Math.max(1, Object.values(counts).reduce((a, b) => a + b, 0));
    if (fracDark > 0.4 && fracDark > fracCol) {
      return { color: 'wild', confidence: Math.min(1, fracDark / 0.65) * (1 - Math.min(0.5, fracCol)) };
    }
    const best = Object.keys(counts).reduce((a, b) => (counts[b] > counts[a] ? b : a));
    return { color: best, confidence: (counts[best] / totalCol) * Math.min(1, fracCol / 0.55) };
  }

  // ------------------------------------------------------------ symbol
  function letterbox(mask) {
    const W = mask.cols, H = mask.rows, d = mask.data;
    let x0 = W, x1 = -1, y0 = H, y1 = -1, cnt = 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (d[y * W + x]) { cnt++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    if (cnt < 25) return null;
    const cw = x1 - x0 + 1, ch = y1 - y0 + 1;
    const crop = mask.roi(new cv.Rect(x0, y0, cw, ch));
    const scale = Math.min((SYM_W - 4) / cw, (SYM_H - 4) / ch);
    const nw = Math.max(1, Math.round(cw * scale)), nh = Math.max(1, Math.round(ch * scale));
    const small = new cv.Mat(); cv.resize(crop, small, new cv.Size(nw, nh), 0, 0, cv.INTER_AREA);
    const out = new Uint8Array(SYM_W * SYM_H), ox = Math.floor((SYM_W - nw) / 2), oy = Math.floor((SYM_H - nh) / 2);
    for (let y = 0; y < nh; y++) for (let x = 0; x < nw; x++) out[(oy + y) * SYM_W + ox + x] = small.data[y * nw + x] > 100 ? 255 : 0;
    del(crop, small);
    return out;
  }

  function extractSymbol(card, isWild) {
    const H = card.rows, W = card.cols;
    const x0 = Math.floor(W * 0.10), x1 = Math.floor(W * 0.90), y0 = Math.floor(H * 0.14), y1 = Math.floor(H * 0.86);
    const roi = card.roi(new cv.Rect(x0, y0, x1 - x0, y1 - y0));
    const hsv = toHSV(roi); del(roi);
    const R = hsv.rows, C = hsv.cols, N = R * C, d = hsv.data;
    const white = emptyMask(R, C);
    for (let i = 0; i < N; i++) if (d[i * 3 + 1] < 70 && d[i * 3 + 2] > 140) white.data[i] = 255;
    const info = {};
    if (isWild) {
      const colored = emptyMask(R, C); let nw = 0, nc = 0;
      for (let i = 0; i < N; i++) { if (white.data[i]) nw++; if (d[i * 3 + 1] > 80 && d[i * 3 + 2] > 60) { colored.data[i] = 255; nc++; } }
      info.white_frac = nw / N; info.colored_frac = nc / N;
      const small = new cv.Mat(); cv.resize(colored, small, new cv.Size(SYM_W, SYM_H), 0, 0, cv.INTER_AREA);
      const out = new Uint8Array(SYM_W * SYM_H); for (let i = 0; i < out.length; i++) out[i] = small.data[i] > 100 ? 255 : 0;
      del(hsv, white, colored, small);
      return [out, info];
    }
    const closed = new cv.Mat(); cv.morphologyEx(white, closed, cv.MORPH_CLOSE, K3);
    const contours = new cv.MatVector(), hier = new cv.Mat();
    cv.findContours(closed, contours, hier, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
    let best = -1, bestA = 0;
    for (let i = 0; i < contours.size(); i++) { const c = contours.get(i), a = cv.contourArea(c); if (a > bestA) { bestA = a; best = i; } c.delete(); }
    const cleanup = () => del(hsv, white, closed, hier, contours);
    if (best < 0) { cleanup(); return [null, { reason: 'no white oval' }]; }
    info.oval_frac = bestA / N;
    if (info.oval_frac < 0.12) { cleanup(); return [null, { reason: 'white oval too small', ...info }]; }
    const oval = emptyMask(R, C);
    cv.drawContours(oval, contours, best, new cv.Scalar(255), -1);
    const ovalE = new cv.Mat(); cv.erode(oval, ovalE, K5);
    const notWhite = new cv.Mat(); cv.bitwise_not(closed, notWhite);
    let sym = new cv.Mat(); cv.bitwise_and(ovalE, notWhite, sym);
    const symO = new cv.Mat(); cv.morphologyEx(sym, symO, cv.MORPH_OPEN, K2);
    const labels = new cv.Mat(), stats = new cv.Mat(), cents = new cv.Mat();
    const n = cv.connectedComponentsWithStats(symO, labels, stats, cents, 8, cv.CV_32S);
    let result = null;
    if (n > 1) {
      let big = 0; for (let i = 1; i < n; i++) big = Math.max(big, stats.data32S[i * 5 + 4]);
      const keepIds = new Set(); for (let i = 1; i < n; i++) if (stats.data32S[i * 5 + 4] >= Math.max(12, 0.12 * big)) keepIds.add(i);
      const keep = emptyMask(R, C), L = labels.data32S;
      for (let i = 0; i < N; i++) if (keepIds.has(L[i])) keep.data[i] = 255;
      result = letterbox(keep);
      del(keep);
    }
    del(oval, ovalE, notWhite, sym, symO, labels, stats, cents); cleanup();
    return [result, result ? info : { reason: 'empty oval', ...info }];
  }

  // ------------------------------------------------------------ templates
  function prep(arr) {
    const m = cv.matFromArray(SYM_H, SYM_W, cv.CV_8UC1, Array.from(arr)), f = new cv.Mat(), b = new cv.Mat();
    m.convertTo(f, cv.CV_32F, 1 / 255); cv.GaussianBlur(f, b, new cv.Size(5, 5), 1.2);
    const out = Float32Array.from(b.data32F); del(m, f, b);
    return out;
  }
  function ncc(a, b) {
    let ma = 0, mb = 0; for (let i = 0; i < a.length; i++) { ma += a[i]; mb += b[i]; } ma /= a.length; mb /= b.length;
    let num = 0, da = 0, db = 0;
    for (let i = 0; i < a.length; i++) { const x = a[i] - ma, y = b[i] - mb; num += x * y; da += x * x; db += y * y; }
    const d = Math.sqrt(da * db); return d > 1e-6 ? num / d : 0;
  }

  class TemplateStore {
    constructor(saved = []) { this.items = []; for (const it of saved) this.items.push({ ...it, data: Uint8Array.from(atob(it.b64), c => c.charCodeAt(0)) }); this.cache = new Map(); }
    add(label, data) {
      if (!COLORED_VALUES.includes(label) && !WILD_VALUES.includes(label)) throw new Error('Unknown label');
      this.items.push({ id: Math.random().toString(36).slice(2, 10), label, data: Uint8Array.from(data) });
      const same = this.items.filter(i => i.label === label);
      for (const old of same.slice(0, -10)) this.items.splice(this.items.indexOf(old), 1);
    }
    removeLabel(label) { this.items = this.items.filter(i => i.label !== label); }
    clear() { this.items = []; this.cache.clear(); }
    counts() { const c = {}; for (const i of this.items) c[i.label] = (c[i.label] || 0) + 1; return c; }
    serialize() { return this.items.map(({ id, label, data }) => ({ id, label, b64: btoa(String.fromCharCode(...data)) })); }
    prepped(it) { if (!this.cache.has(it.id)) this.cache.set(it.id, prep(it.data)); return this.cache.get(it.id); }
    match(sym, wild) {
      const allowed = wild ? WILD_VALUES : COLORED_VALUES;
      const a = prep(sym), aRot = Float32Array.from(a).reverse();
      const best = {};
      for (const it of this.items) {
        if (!allowed.includes(it.label)) continue;
        const b = this.prepped(it), sc = Math.max(ncc(a, b), ncc(aRot, b));
        if (!(it.label in best) || sc > best[it.label]) best[it.label] = sc;
      }
      return Object.entries(best).sort((x, y) => y[1] - x[1]);
    }
  }

  // ------------------------------------------------------------ stateful detector
  class Detector {
    constructor(templates) { this.templates = templates; this.reset(); }
    reset() {
      if (this.prevSmall) del(this.prevSmall);
      if (this.lastCard) del(this.lastCard);
      Object.assign(this, { prevSmall: null, stable: 0, consistent: 0, hadMotion: true, committed: null, last: null, lastCard: null, lastSymbol: null, lastIsWild: false });
    }
    markCommittedCurrent() { if (this.last?.found) this.committed = this.last; }

    // rgba: cv.Mat (RGBA) of the play area, already scaled to <= ~480 px on its long side
    process(rgba, stableFrames = 4) {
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
      const best = findCard(work);
      if (best) {
        const warped = warpCard(work, best.quad), card = whiteBalance(warped); del(warped);
        const col = classifyColor(card), isWild = col.color === 'wild';
        const [sym, symInfo] = extractSymbol(card, isWild);
        const matches = sym ? this.templates.match(sym, isWild) : [];
        const [value, vconf, alt] = decideValue(matches, isWild, symInfo);
        const det = 0.6 + 0.4 * Math.min(1, best.score / 0.45);
        Object.assign(res, {
          found: true, quad: best.quad.map(([x, y]) => [x / work.cols, y / work.rows]), source: best.source,
          card: { color: col.color, value }, color_conf: col.confidence, value_conf: vconf, detect_conf: det,
          confidence: det * col.confidence * vconf, alternatives: alt, has_symbol: !!sym,
        });
        if (this.lastCard) del(this.lastCard);
        this.lastCard = card; this.lastSymbol = sym; this.lastIsWild = isWild;
        // new card = the same reading held steady for a few still frames and differs from the last one used
        const prev = this.last;
        const same = prev?.found && prev.card.color === res.card.color && prev.card.value === res.card.value && !moved(prev.quad, res.quad);
        this.consistent = same ? this.consistent + 1 : 1;
        if (this.stable >= stableFrames && this.consistent >= stableFrames && this.isNew(res)) { res.new_card = true; this.committed = res; }
      } else { this.lastSymbol = null; this.consistent = 0; }
      del(work);
      this.last = res;
      res.ms = +(performance.now() - t0).toFixed(1);
      return res;
    }
    isNew(res) {
      const prev = this.committed;
      if (!prev?.found) return true;
      if (prev.card.color !== res.card.color || prev.card.value !== res.card.value) return true;
      return moved(prev.quad, res.quad);
    }
    teach(label) {
      if (!this.lastSymbol) throw new Error('No card symbol is visible right now');
      if (this.lastIsWild !== WILD_VALUES.includes(label)) throw new Error("That label doesn't match the card's colour (wild vs coloured)");
      this.templates.add(label, this.lastSymbol);
    }
    renderCard(canvas) { if (this.lastCard) cv.imshow(canvas, this.lastCard); }
    renderSymbol(canvas) {
      if (!this.lastSymbol) return false;
      const m = cv.matFromArray(SYM_H, SYM_W, cv.CV_8UC1, Array.from(this.lastSymbol)); cv.imshow(canvas, m); m.delete(); return true;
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

  function decideValue(matches, isWild, info) {
    const alt = matches.slice(0, 4).map(([value, score]) => ({ value, score }));
    if (matches.length) {
      const [l1, s1] = matches[0], s2 = matches[1]?.[1] ?? 0;
      if (s1 >= 0.45) {
        const conf = Math.max(0, Math.min(1, (s1 - 0.4) / 0.45)) * Math.max(0, Math.min(1, (s1 - s2) * 4 + 0.35));
        return [l1, conf, alt];
      }
    }
    if (isWild) return [(info.white_frac || 0) > 0.06 ? 'wild4' : 'wild', 0.45, alt];
    return [null, 0, alt];
  }

  return { TemplateStore, Detector, findCard, normalizeLight };
}
