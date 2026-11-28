// Geometry helpers: projective corner-pin (homography) and table-shape seat layout.

// Solve the 3x3 homography mapping 4 src points to 4 dst points.
export function homography(src, dst) {
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = src[i], [u, v] = dst[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
  }
  const h = solve(A, b);
  return [[h[0], h[1], h[2]], [h[3], h[4], h[5]], [h[6], h[7], 1]];
}

function solve(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    const piv = M[c][c] || 1e-12;
    for (let k = c; k <= n; k++) M[c][k] /= piv;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map(r => r[n]);
}

// CSS matrix3d that maps an element of size w x h (transform-origin 0 0) onto 4 screen points.
export function cornerPinCSS(w, h, corners) {
  const H = homography([[0, 0], [w, 0], [w, h], [0, h]], corners);
  const m = [H[0][0], H[1][0], 0, H[2][0], H[0][1], H[1][1], 0, H[2][1], 0, 0, 1, 0, H[0][2], H[1][2], 0, H[2][2]];
  return `matrix3d(${m.map(v => +v.toFixed(10)).join(',')})`;
}

export function applyH(H, x, y) {
  const w = H[2][0] * x + H[2][1] * y + H[2][2];
  return [(H[0][0] * x + H[0][1] * y + H[0][2]) / w, (H[1][0] * x + H[1][1] * y + H[1][2]) / w];
}

export function isConvexQuad(c) {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const [a, b, d] = [c[i], c[(i + 1) % 4], c[(i + 2) % 4]];
    const cross = (b[0] - a[0]) * (d[1] - b[1]) - (b[1] - a[1]) * (d[0] - b[0]);
    if (Math.abs(cross) < 1e-9) return false;
    if (sign === 0) sign = Math.sign(cross); else if (Math.sign(cross) !== sign) return false;
  }
  return true;
}

// Interface size (real units) for the current table settings.
export function interfaceSize(table) {
  if (table.interface_mode === 'custom') return [Math.max(10, +table.interface_width), Math.max(10, +table.interface_height)];
  if (table.shape === 'circle') return [+table.diameter, +table.diameter];
  if (table.shape === 'square') return [+table.width, +table.width];
  return [Math.max(10, +table.width), Math.max(10, +table.length)];
}

// Outline polygon of the table shape in stage pixels (w x h), inset by `inset` px.
export function shapePolygon(table, w, h, inset = 0, segments = 96) {
  const shape = table.interface_mode === 'custom' && table.shape !== 'custom' ? 'rectangle' : table.shape;
  if (shape === 'circle' || shape === 'oval') {
    const rx = w / 2 - inset, ry = h / 2 - inset, pts = [];
    for (let i = 0; i < segments; i++) {
      const a = (i / segments) * Math.PI * 2 - Math.PI / 2;
      pts.push([w / 2 + rx * Math.cos(a), h / 2 + ry * Math.sin(a)]);
    }
    return pts;
  }
  if (shape === 'custom' && table.custom_points?.length >= 3) {
    const raw = table.custom_points.map(([x, y]) => [x * w, y * h]);
    return insetPolygon(raw, inset);
  }
  const r = Math.min(w, h) * 0.06;  // rounded rectangle
  return roundedRect(inset, inset, w - 2 * inset, h - 2 * inset, Math.max(0, r - inset * 0.3));
}

function roundedRect(x, y, w, h, r) {
  const pts = [], seg = 6;
  const corners = [[x + w - r, y + r, -90], [x + w - r, y + h - r, 0], [x + r, y + h - r, 90], [x + r, y + r, 180]];
  // start at top-centre, go clockwise
  pts.push([x + w / 2, y]);
  for (const [cx, cy, start] of corners) {
    for (let i = 0; i <= seg; i++) {
      const a = (start + (i / seg) * 90) * Math.PI / 180;
      pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
    }
  }
  pts.push([x + w / 2 - 0.01, y]);
  return pts;
}

function insetPolygon(pts, d) {
  if (!d) return pts;
  const c = pts.reduce((a, p) => [a[0] + p[0] / pts.length, a[1] + p[1] / pts.length], [0, 0]);
  return pts.map(([x, y]) => {
    const dx = x - c[0], dy = y - c[1], len = Math.hypot(dx, dy) || 1;
    return [x - (dx / len) * d, y - (dy / len) * d];
  });
}

// Walk the polygon perimeter: returns {point, normal(out)} at fraction t (0..1).
export function perimeterAt(poly, t) {
  const segs = [];
  let total = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    segs.push([a, b, len]); total += len;
  }
  let target = (((t % 1) + 1) % 1) * total;
  for (const [a, b, len] of segs) {
    if (target <= len || len === 0) {
      const f = len ? target / len : 0;
      const p = [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
      return { p, seg: [a, b] };
    }
    target -= len;
  }
  return { p: poly[0], seg: [poly[0], poly[1]] };
}

function signedArea(poly) {
  let a = 0;
  for (let i = 0; i < poly.length; i++) { const [x1, y1] = poly[i], [x2, y2] = poly[(i + 1) % poly.length]; a += x1 * y2 - x2 * y1; }
  return a / 2;
}

export function pointInPolygon([x, y], poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function distToEdges(p, poly) {
  let d = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    const dx = b[0] - a[0], dy = b[1] - a[1], L = dx * dx + dy * dy || 1;
    const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L));
    d = Math.min(d, Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy));
  }
  return d;
}

// Visual centre of the table: the interior point farthest from every edge.
// Equals the middle for rectangles/circles/ovals; stays inside L-shapes and other concave tables.
export function shapeCenter(table, w, h) {
  const poly = shapePolygon(table, w, h, 0, 72);
  if (table.shape !== 'custom') return [w / 2, h / 2];
  let best = [w / 2, h / 2], bestD = pointInPolygon(best, poly) ? distToEdges(best, poly) : -1;
  const N = 40;
  for (let i = 1; i < N; i++) for (let j = 1; j < N; j++) {
    const p = [(i / N) * w, (j / N) * h];
    if (!pointInPolygon(p, poly)) continue;
    const d = distToEdges(p, poly);
    if (d > bestD + 1e-6) { bestD = d; best = p; }
  }
  // refine around the best grid point
  let step = Math.max(w, h) / N / 2;
  for (let k = 0; k < 20; k++, step *= 0.7) {
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const p = [best[0] + dx * step, best[1] + dy * step];
      if (!pointInPolygon(p, poly)) continue;
      const d = distToEdges(p, poly);
      if (d > bestD) { bestD = d; best = p; }
    }
  }
  return best;
}

// Seat positions for n players around the table outline.
// Each seat: {x, y, nx, ny, angle}; (nx, ny) points outwards (towards the player) and
// angle (deg) rotates text so it reads upright for the person sitting there.
export function seatLayout(table, w, h, n, { inset = 0, offsetDeg = 0, direction = 1 } = {}) {
  const poly = shapePolygon(table, w, h, 0, 180);
  const ccwScreen = signedArea(poly) < 0;   // y points down on screen
  const c = shapeCenter(table, w, h);
  const start = startFraction(poly, c, offsetDeg);
  const seats = [];
  for (let i = 0; i < n; i++) {
    const t = start + direction * (i / n);
    const { p, seg } = perimeterAt(poly, t);
    // outward normal of the edge we're on (works for concave shapes too)
    let dx = seg[1][0] - seg[0][0], dy = seg[1][1] - seg[0][1];
    const L = Math.hypot(dx, dy) || 1; dx /= L; dy /= L;
    let nx = ccwScreen ? -dy : dy, ny = ccwScreen ? dx : -dx;
    // smooth the normal on curved outlines by averaging neighbours a little
    const q1 = perimeterAt(poly, t - 0.004).p, q2 = perimeterAt(poly, t + 0.004).p;
    const tx = q2[0] - q1[0], ty = q2[1] - q1[1], TL = Math.hypot(tx, ty);
    if (TL > 1e-6 && table.shape !== 'custom') { nx = ccwScreen ? -ty / TL : ty / TL; ny = ccwScreen ? tx / TL : -tx / TL; }
    const x = p[0] - nx * inset, y = p[1] - ny * inset;
    const angle = Math.atan2(-nx, ny) * 180 / Math.PI; // text "up" points into the table
    seats.push({ x, y, nx, ny, angle });
  }
  return seats;
}

function startFraction(poly, c, offsetDeg) {
  // find perimeter fraction whose direction from the centre matches "straight down" rotated by offset
  const a = (90 + offsetDeg) * Math.PI / 180;
  const dir = [Math.cos(a), Math.sin(a)];
  let best = 0, bestDot = -Infinity;
  const N = 360;
  for (let i = 0; i < N; i++) {
    const { p } = perimeterAt(poly, i / N);
    const dx = p[0] - c[0], dy = p[1] - c[1], L = Math.hypot(dx, dy) || 1;
    const d = (dx * dir[0] + dy * dir[1]) / L;
    if (d > bestDot) { bestDot = d; best = i / N; }
  }
  return best;
}

export function polygonToClipPath(poly, w, h) {
  return `polygon(${poly.map(([x, y]) => `${(x / w * 100).toFixed(3)}% ${(y / h * 100).toFixed(3)}%`).join(',')})`;
}

export function rotateCorners(corners, deg, aspect = 1) {
  const c = corners.reduce((a, p) => [a[0] + p[0] / 4, a[1] + p[1] / 4], [0, 0]);
  const r = deg * Math.PI / 180, cos = Math.cos(r), sin = Math.sin(r);
  // rotate in pixel space (aspect = screen width / height) so shapes don't skew
  return corners.map(([x, y]) => {
    const dx = (x - c[0]) * aspect, dy = y - c[1];
    return [c[0] + (dx * cos - dy * sin) / aspect, c[1] + dx * sin + dy * cos];
  });
}

export function scaleCorners(corners, f) {
  const c = corners.reduce((a, p) => [a[0] + p[0] / 4, a[1] + p[1] / 4], [0, 0]);
  return corners.map(([x, y]) => [c[0] + (x - c[0]) * f, c[1] + (y - c[1]) * f]);
}

export function moveCorners(corners, dx, dy) { return corners.map(([x, y]) => [x + dx, y + dy]); }

// Largest centred quad with the interface's aspect ratio inside a screen of aspect `screenAspect`.
export function fitCorners(ifaceAspect, screenAspect, margin = 0.04) {
  let w = 1 - 2 * margin, h = (w * screenAspect) / ifaceAspect;
  if (h > 1 - 2 * margin) { h = 1 - 2 * margin; w = (h * ifaceAspect) / screenAspect; }
  const x0 = (1 - w) / 2, y0 = (1 - h) / 2;
  return [[x0, y0], [x0 + w, y0], [x0 + w, y0 + h], [x0, y0 + h]];
}
