// Card data + SVG card renderer shared by the dashboard and the projector.
export const COLORS = ['red', 'yellow', 'green', 'blue'];
export const HEX = { red: '#ED2939', yellow: '#FFC20E', green: '#22A65A', blue: '#1C6FE8', wild: '#14141A' };
export const GLOW = { red: '#ff4d5a', yellow: '#ffd23f', green: '#38d27a', blue: '#3b8bff', wild: '#c47cff' };
export const COLORED_VALUES = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'skip', 'reverse', 'draw2'];
export const WILD_VALUES = ['wild', 'wild4'];
export const ALL_VALUES = [...COLORED_VALUES, ...WILD_VALUES];
export const LABELS = {
  skip: 'Skip', reverse: 'Reverse', draw2: 'Draw Two', wild: 'Wild', wild4: 'Wild Draw Four',
};
for (let i = 0; i <= 9; i++) LABELS[String(i)] = String(i);

export function cardName(card) {
  if (!card) return '—';
  if (WILD_VALUES.includes(card.value)) return LABELS[card.value];
  const c = card.color ? card.color[0].toUpperCase() + card.color.slice(1) : '?';
  return `${c} ${card.value == null ? '?' : LABELS[card.value]}`;
}

const SKIP_PATH = (c) => `<g fill="none" stroke="${c}" stroke-width="13"><circle cx="0" cy="0" r="34"/><line x1="-24" y1="24" x2="24" y2="-24"/></g>`;
const REV_PATH = (c) => `<g fill="${c}"><path d="M-30 6 L6 -30 L6 -46 L34 -18 L6 10 L6 -6 L-14 14 Z"/><path d="M30 -6 L-6 30 L-6 46 L-34 18 L-6 -10 L-6 6 L14 -14 Z"/></g>`;

function symbolSVG(card, color) {
  const v = card.value;
  const stroke = `stroke="#111" stroke-width="5" paint-order="stroke" stroke-linejoin="round"`;
  if (/^\d$/.test(v)) {
    const ul = (v === '6' || v === '9') ? `<rect x="-20" y="46" width="40" height="8" rx="3" fill="${color}"/>` : '';
    return `<text x="0" y="32" text-anchor="middle" font-size="96" font-weight="900" font-style="italic" fill="${color}" ${stroke} font-family="Arial Black, Segoe UI Black, Arial, sans-serif">${v}</text>${ul}`;
  }
  if (v === 'skip') return `<g transform="scale(1)">${SKIP_PATH('#111').replace('13', '21')}${SKIP_PATH(color)}</g>`;
  if (v === 'reverse') return `<g transform="rotate(-10)"><g stroke="#111" stroke-width="7" stroke-linejoin="round">${REV_PATH(color)}</g></g>`;
  if (v === 'draw2') return `<text x="0" y="26" text-anchor="middle" font-size="76" font-weight="900" font-style="italic" fill="${color}" ${stroke} font-family="Arial Black, Segoe UI Black, Arial, sans-serif">+2</text>`;
  if (v === 'wild') {
    return `<g transform="rotate(30)"><clipPath id="wc"><ellipse rx="46" ry="70"/></clipPath><g clip-path="url(#wc)">
      <rect x="-50" y="-75" width="50" height="75" fill="${HEX.red}"/><rect x="0" y="-75" width="50" height="75" fill="${HEX.blue}"/>
      <rect x="-50" y="0" width="50" height="75" fill="${HEX.yellow}"/><rect x="0" y="0" width="50" height="75" fill="${HEX.green}"/></g>
      <ellipse rx="46" ry="70" fill="none" stroke="#fff" stroke-width="4"/></g>`;
  }
  if (v === 'wild4') {
    const mini = (x, y, c, r) => `<g transform="translate(${x} ${y}) rotate(${r})"><rect x="-15" y="-22" width="30" height="44" rx="4" fill="#fff"/><rect x="-11" y="-18" width="22" height="36" rx="3" fill="${HEX[c]}"/></g>`;
    return mini(-26, -8, 'blue', -12) + mini(-8, 10, 'green', -4) + mini(10, -10, 'red', 6) + mini(26, 8, 'yellow', 14) +
      `<text x="0" y="62" text-anchor="middle" font-size="30" font-weight="900" fill="#fff" font-family="Arial Black, Segoe UI Black, Arial, sans-serif">+4</text>`;
  }
  return `<text x="0" y="22" text-anchor="middle" font-size="64" font-weight="900" fill="#666">?</text>`;
}

function cornerLabel(card) {
  return { skip: '⊘', reverse: '⇄', draw2: '+2', wild: '', wild4: '+4' }[card.value] ?? card.value ?? '?';
}

// Returns an SVG string of a card (viewBox 0 0 140 210). `chosen` tints a wild card's ring.
export function cardSVG(card, { chosen = null, back = false } = {}) {
  if (back || !card) {
    return `<svg viewBox="0 0 140 210" class="card-svg" xmlns="http://www.w3.org/2000/svg">
      <rect x="2" y="2" width="136" height="206" rx="14" fill="#fff"/><rect x="9" y="9" width="122" height="192" rx="10" fill="#14141A"/>
      <ellipse cx="70" cy="105" rx="40" ry="66" transform="rotate(30 70 105)" fill="${HEX.red}"/>
      <text x="70" y="116" text-anchor="middle" font-size="30" font-weight="900" font-style="italic" fill="#FFC20E" stroke="#111" stroke-width="3" paint-order="stroke" transform="rotate(-20 70 105)" font-family="Arial Black, Segoe UI Black, Arial, sans-serif">LIVE</text></svg>`;
  }
  const isWild = WILD_VALUES.includes(card.value);
  const face = isWild ? HEX.wild : (HEX[card.color] || '#555');
  const sym = isWild ? '#fff' : face;
  const ring = chosen ? `<rect x="2" y="2" width="136" height="206" rx="14" fill="none" stroke="${HEX[chosen]}" stroke-width="6"/>` : '';
  const oval = isWild ? '' : `<ellipse cx="70" cy="105" rx="46" ry="76" transform="rotate(30 70 105)" fill="#fff"/>`;
  const cl = cornerLabel(card);
  return `<svg viewBox="0 0 140 210" class="card-svg" xmlns="http://www.w3.org/2000/svg">
    <rect x="2" y="2" width="136" height="206" rx="14" fill="#fff"/>
    <rect x="9" y="9" width="122" height="192" rx="10" fill="${face}"/>
    ${oval}
    <g transform="translate(70 105)">${symbolSVG(card, sym)}</g>
    <text x="22" y="38" text-anchor="middle" font-size="22" font-weight="900" font-style="italic" fill="#fff" stroke="#111" stroke-width="2.5" paint-order="stroke" font-family="Arial Black, Segoe UI Black, Arial, sans-serif">${cl}</text>
    <text x="118" y="186" text-anchor="middle" font-size="22" font-weight="900" font-style="italic" fill="#fff" stroke="#111" stroke-width="2.5" paint-order="stroke" transform="rotate(180 118 179)" font-family="Arial Black, Segoe UI Black, Arial, sans-serif">${cl}</text>
    ${ring}</svg>`;
}
