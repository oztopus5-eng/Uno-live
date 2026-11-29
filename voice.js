// Voice colour picking for Wild / Wild Draw Four (runs on the phone).
// Uses the browser's speech recognition (Chrome / Android, and Safari on iPhone with Siri & Dictation on).
// It only listens while a wild colour is being chosen, and only acts on ONE clear colour word:
// "blue" → blue. "red… no, blue" or nothing clear → ask the player to say it again. Never guesses.
export const VOICE_COLORS = ['red', 'yellow', 'green', 'blue'];

// words speech engines commonly hear instead of the colour (whole words only)
const SAY = {
  red: ['red', 'read', 'reds', 'redd', 'rood', 'rouge', 'rojo', 'rot'],
  yellow: ['yellow', 'yello', 'yellows', 'jello', 'mellow', 'amarillo', 'jaune', 'gelb'],
  green: ['green', 'greene', 'greens', 'grin', 'verde', 'vert', 'grün', 'grun'],
  blue: ['blue', 'blew', 'blues', 'bleu', 'azul', 'blau'],
};
const WORD = new Map(); for (const [c, ws] of Object.entries(SAY)) for (const w of ws) WORD.set(w, c);
// "read" is a normal English word – only count it when it's said on its own or as "read!"
const WEAK = new Set(['read', 'grin', 'mellow', 'jello', 'rot']);

// → { color } when exactly one colour was said, { ambiguous: [..] } for several, null for none
export function parseColor(text) {
  const words = String(text || '').toLowerCase().normalize('NFC').replace(/[^\p{L}\s']/gu, ' ').split(/\s+/).filter(Boolean);
  const found = [];
  words.forEach((w) => {
    const c = WORD.get(w); if (!c) return;
    if (WEAK.has(w) && words.length > 2) return;
    found.push(c);
  });
  const uniq = [...new Set(found)];
  if (!uniq.length) return null;
  if (uniq.length > 1) return { ambiguous: uniq };
  return { color: uniq[0] };
}

export const voiceSupported = () => typeof window !== 'undefined' && !!(window.SpeechRecognition || window.webkitSpeechRecognition);

// Listens for one colour. Events (via onUpdate): { state: 'listening'|'heard'|'repeat'|'error'|'off', text, color, msg }
export class VoiceColor {
  constructor({ lang = 'en-US', timeoutMs = 7000, minConfidence = 0.35, onColor = () => {}, onUpdate = () => {} } = {}) {
    Object.assign(this, { lang, timeoutMs, minConfidence, onColor, onUpdate });
    this.rec = null; this.active = false; this.token = 0; this.tries = 0;
  }
  get supported() { return voiceSupported(); }
  // ask for the microphone once (from a tap), so later listening starts without a prompt
  async permit() {
    if (!navigator.mediaDevices?.getUserMedia) return true;
    const s = await navigator.mediaDevices.getUserMedia({ audio: true });
    s.getTracks().forEach(t => t.stop());
    return true;
  }
  // start listening for the wild played at `token` (the engine's play id), so a late answer can't hit a new wild
  start(token) {
    if (!this.supported) { this.onUpdate({ state: 'error', msg: 'Voice isn’t supported in this browser – tap a colour' }); return false; }
    if (this.active && this.token === token) return true;
    this.stop(); this.active = true; this.token = token; this.tries = 0; this.startedAt = Date.now();
    this.spin();
    return true;
  }
  spin() {
    if (!this.active) return;
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition, rec = new SR(), tok = this.token;
    rec.lang = this.lang; rec.continuous = true; rec.interimResults = true; rec.maxAlternatives = 3;
    this.rec = rec; let finalText = '', decided = false;
    const decide = (res, text) => {
      if (decided || !this.active || tok !== this.token) return;
      if (res?.color) { decided = true; this.onUpdate({ state: 'heard', text, color: res.color }); this.stop(); this.onColor(res.color, text, tok); }
      else if (res?.ambiguous) { decided = true; this.retry(`Heard ${res.ambiguous.join(' and ')} – say just one colour`, text); }
    };
    rec.onresult = (e) => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) {
          // look at every alternative: if they disagree on the colour, it isn't clear enough
          const alts = Array.from(r).filter(a => a.confidence === 0 || a.confidence >= this.minConfidence || r.length === 1);
          const picks = alts.map(a => parseColor(a.transcript)).filter(Boolean);
          const best = parseColor(r[0].transcript);
          finalText += ' ' + r[0].transcript;
          const colors = new Set(picks.flatMap(p => p.color ? [p.color] : p.ambiguous));
          if (best?.color && colors.size <= 1 && (r[0].confidence === 0 || r[0].confidence >= this.minConfidence)) decide(best, finalText.trim());
          else if (best?.ambiguous || colors.size > 1) decide({ ambiguous: [...colors] }, finalText.trim());
          else if (best?.color) this.retry('Not sure I heard that – say the colour again', finalText.trim());
        } else interim += r[0].transcript;
      }
      if (interim) this.onUpdate({ state: 'listening', text: interim.trim() });
    };
    rec.onerror = (e) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') { this.active = false; this.onUpdate({ state: 'error', msg: 'Microphone blocked – allow it in the browser settings, or tap a colour' }); }
      else if (e.error === 'audio-capture') { this.active = false; this.onUpdate({ state: 'error', msg: 'No microphone found – tap a colour' }); }
    };
    rec.onend = () => { if (this.active && tok === this.token && this.rec === rec) setTimeout(() => this.spin(), 150); };   // browsers stop after a pause: keep going
    try { rec.start(); this.onUpdate({ state: 'listening', text: '' }); }
    catch { setTimeout(() => this.spin(), 300); }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { if (this.active && tok === this.token && !decided) this.retry('Didn’t catch a colour – say it again', finalText.trim()); }, this.timeoutMs);
  }
  retry(msg, text) {
    this.tries++;
    this.onUpdate({ state: 'repeat', msg, text, tries: this.tries });
    try { this.rec && (this.rec.onend = null, this.rec.abort()); } catch {}
    this.rec = null;
    if (this.tries >= 4) { this.stop(); this.onUpdate({ state: 'off', msg: 'Tap a colour on the phone' }); return; }
    setTimeout(() => this.spin(), 400);
  }
  stop() {
    this.active = false; clearTimeout(this.timer);
    if (this.rec) { try { this.rec.onend = null; this.rec.abort(); } catch {} }
    this.rec = null;
  }
}
