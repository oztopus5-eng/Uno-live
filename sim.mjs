// Synthetic UNO table scenes for testing the card reader in Node (uses OpenCV itself to draw).
// Card faces are drawn from the built-in deck fingerprints, card backs look like this deck's backs, hands are skin-coloured
// palms + fingers + forearm. Note: Mat.clone() in this OpenCV build shares pixels – copyTo() is used for real copies.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
export async function loadCV(path = new URL('../opencv.js', import.meta.url).pathname) {
  let cv = require(path);
  if (typeof cv === 'function') cv = await cv();
  else if (cv instanceof Promise) cv = await cv;
  return cv;
}
const RGB = { red: [237, 41, 57], yellow: [255, 194, 14], green: [34, 166, 90], blue: [28, 111, 232], wild: [22, 22, 28] };
let seed = 7; export const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
export function setSeed(s) { seed = s; }

export function makeSim(cv, DECK) {
  const fps = {}; for (const [label, b64] of DECK.items) if (!fps[label]) fps[label] = Uint8Array.from(Buffer.from(b64, 'base64'));
  const CW = 200, CH = 310;
  function face(label, color) {
    const m = new cv.Mat(CH, CW, cv.CV_8UC3, new cv.Scalar(250, 250, 248));
    const fp = cv.matFromArray(36, 24, cv.CV_8UC1, Array.from(fps[label])), big = new cv.Mat();
    const bx = Math.round(CW * 0.075), by = Math.round(CH * 0.06), fw = CW - 2 * bx, fh = CH - 2 * by;
    cv.resize(fp, big, new cv.Size(fw, fh), 0, 0, cv.INTER_CUBIC);
    const c = RGB[color === 'wild' ? 'wild' : color], d = m.data, b = big.data;
    for (let y = 0; y < fh; y++) for (let x = 0; x < fw; x++) {
      const w = Math.min(1, Math.max(0, b[y * fw + x] / 255)); const i = ((y + by) * CW + x + bx) * 3;
      for (let k = 0; k < 3; k++) d[i + k] = Math.round(c[k] * (1 - w) + 250 * w);
    }
    fp.delete(); big.delete();
    return m;
  }
  function back() {
    const m = new cv.Mat(CH, CW, cv.CV_8UC3, new cv.Scalar(250, 250, 248));
    cv.rectangle(m, new cv.Point(14, 18), new cv.Point(CW - 15, CH - 19), new cv.Scalar(18, 18, 20), -1);
    cv.ellipse(m, new cv.Point(CW / 2, CH / 2), new cv.Size(70, 115), 35, 0, 360, new cv.Scalar(225, 30, 40), -1);
    cv.rectangle(m, new cv.Point(70, 140), new cv.Point(130, 170), new cv.Scalar(250, 210, 20), -1);
    return m;
  }
  function table(W, H, tone = [92, 64, 44]) {
    const m = new cv.Mat(H, W, cv.CV_8UC3, new cv.Scalar(...tone));
    const d = m.data; for (let y = 0; y < H; y++) { const g = Math.sin(y * 0.21) * 6; for (let x = 0; x < W; x++) { const i = (y * W + x) * 3, n = g + (rnd() - 0.5) * 10; for (let k = 0; k < 3; k++) d[i + k] = Math.max(0, Math.min(255, d[i + k] + n)); } }
    return m;
  }
  function copy(m) { const o = new cv.Mat(); m.copyTo(o); return o; }
  // paste card mat into scene: centre (px), card height (px), angle (deg)
  function place(scene, card, cx, cy, h, ang) {
    const w = h * CW / CH, a = ang * Math.PI / 180, ca = Math.cos(a), sa = Math.sin(a);
    const pts = [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]].map(([x, y]) => [cx + x * ca - y * sa, cy + x * sa + y * ca]);
    const src = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, CW, 0, CW, CH, 0, CH]), dst = cv.matFromArray(4, 1, cv.CV_32FC2, pts.flat());
    const M = cv.getPerspectiveTransform(src, dst), warped = new cv.Mat(), mask = new cv.Mat();
    const size = new cv.Size(scene.cols, scene.rows);
    cv.warpPerspective(card, warped, M, size, cv.INTER_LINEAR, cv.BORDER_CONSTANT, new cv.Scalar(0, 0, 0));
    const ones = new cv.Mat(CH, CW, cv.CV_8UC1, new cv.Scalar(255)); cv.warpPerspective(ones, mask, M, size, cv.INTER_LINEAR);
    // rounded corners are ignored; slight edge shadow
    warped.copyTo(scene, mask);
    [src, dst, M, warped, mask, ones].forEach(x => x.delete());
    return pts;
  }
  // a hand: palm ellipse + 4 fingers, pointing direction ang (deg), size s px
  function hand(scene, x, y, s, ang = 0, tone = [214, 160, 128]) {
    const col = new cv.Scalar(...tone), a = ang * Math.PI / 180;
    cv.ellipse(scene, new cv.Point(x, y), new cv.Size(s * 0.5, s * 0.42), ang, 0, 360, col, -1);
    for (let f = -1.5; f <= 1.5; f++) {
      const ox = x + Math.cos(a) * s * 0.45 - Math.sin(a) * f * s * 0.2, oy = y + Math.sin(a) * s * 0.45 + Math.cos(a) * f * s * 0.2;
      cv.ellipse(scene, new cv.Point(ox + Math.cos(a) * s * 0.3, oy + Math.sin(a) * s * 0.3), new cv.Size(s * 0.33, s * 0.08), ang, 0, 360, col, -1);
    }
    // forearm off to the side
    cv.line(scene, new cv.Point(x, y), new cv.Point(x - Math.cos(a) * s * 3, y - Math.sin(a) * s * 3), col, Math.round(s * 0.6));
  }
  function noise(scene, amt = 6) { const d = scene.data; for (let i = 0; i < d.length; i++) d[i] = Math.max(0, Math.min(255, d[i] + (rnd() - 0.5) * amt)); }
  function toRGBA(scene) { const o = new cv.Mat(); cv.cvtColor(scene, o, cv.COLOR_RGB2RGBA); return o; }
  return { face, back, table, place, hand, noise, toRGBA, copy, CW, CH };
}
// teach the synthetic faces like a user would (Teach tab): one clean photo per card
export function teach(cv, V, S, tpl, cards) {
  for (const [color, value] of cards) {
    const sc = S.table(480, 270), f = S.face(value, color); S.place(sc, f, 240, 135, 130, 0); f.delete();
    const w = V.normalizeLight(sc); let c = V.findCardBorder(w, { all: true }); if (Array.isArray(c)) c = c[0];
    const r = V.readCandidate ? V.readCandidate(w, c, tpl) : null;
    let sym = r?.sym; if (!sym) { const k = V.warpAndBalance(w, c.quad); sym = V.fingerprint(k); k.delete(); }
    tpl.add(value, sym); r?.card?.delete(); w.delete(); sc.delete();
  }
}
