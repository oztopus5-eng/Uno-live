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

// Words that can stand around a colour in a short answer ("blue please", "make it green", "it's red").
// A *spoken-so-far* (interim) result is only trusted when it is one of these short answers and the speech
// engine has stopped changing it – iPhone Safari often never sends a "final" result while it keeps listening.
const FILLER = new Set(['its', "it's", 'it', 'is', 'make', 'go', 'with', 'please', 'the', 'colour', 'color', 'um', 'uh', 'ok', 'okay', 'i', 'say', 'pick', 'choose', 'let', "let's", 'lets']);
export function shortAnswer(text) {
  const words = String(text || '').toLowerCase().replace(/[^\p{L}\s']/gu, ' ').split(/\s+/).filter(Boolean);
  if (!words.length || words.length > 4) return null;
  const res = parseColor(text);
  if (!res?.color) return null;
  return words.every(w => FILLER.has(w) || WORD.get(w) === res.color) ? res : null;
}

// Listens for one colour. Events (via onUpdate):
//   { state: 'listening'|'heard'|'repeat'|'error'|'off', text, color, msg }
// status (for the microphone indicator): 'idle' | 'listening' | 'blocked' | 'nomic' | 'offline' | 'unsupported'
export class VoiceColor {
  constructor({ lang = 'en-US', timeoutMs = 7000, minConfidence = 0.35, settleMs = 600, onColor = () => {}, onUpdate = () => {}, onStatus = () => {} } = {}) {
    Object.assign(this, { lang, timeoutMs, minConfidence, settleMs, onColor, onUpdate, onStatus });
    this.rec = null; this.active = false; this.token = 0; this.tries = 0; this.status = voiceSupported() ? 'idle' : 'unsupported';
  }
  get supported() { return voiceSupported(); }
  setStatus(s) { if (this.status !== s) { this.status = s; this.onStatus(s); } }
  // ask for the microphone once (from a tap), so later listening starts without a prompt
  async permit() {
    if (!navigator.mediaDevices?.getUserMedia) return true;
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio: true });
      s.getTracks().forEach(t => t.stop());
      if (this.status === 'blocked' || this.status === 'nomic') this.setStatus('idle');
      return true;
    } catch (e) { this.setStatus(e?.name === 'NotFoundError' ? 'nomic' : 'blocked'); throw e; }
  }
  // start listening for the wild played at `token` (the engine's play id), so a late answer can't hit a new wild
  start(token) {
    if (!this.supported) { this.setStatus('unsupported'); this.onUpdate({ state: 'error', msg: 'Voice isn’t supported in this browser – tap a colour' }); return false; }
    if (this.active && this.token === token) return true;
    this.stop(); this.active = true; this.token = token; this.tries = 0; this.startedAt = Date.now();
    this.armWindow();
    this.spin();
    return true;
  }
  // the listening window runs from the wild (or the last "say it again"), not from each restart of the engine
  armWindow() {
    clearTimeout(this.timer); const tok = this.token;
    this.timer = setTimeout(() => { if (this.active && tok === this.token) this.retry('Didn’t catch a colour – say it again', this.heardText || ''); }, this.timeoutMs);
  }
  spin() {
    if (!this.active) return;
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition, rec = new SR(), tok = this.token;
    rec.lang = this.lang; rec.continuous = true; rec.interimResults = true; rec.maxAlternatives = 3;
    this.rec = rec; let finalText = '', decided = false, settle = null, lastInterim = ''; const sid = this.spinId = (this.spinId || 0) + 1;
    this.heardText = '';
    const decide = (res, text) => {
      if (decided || !this.active || tok !== this.token || sid !== this.spinId) return;
      clearTimeout(settle);
      if (res?.color) { decided = true; this.onUpdate({ state: 'heard', text, color: res.color }); this.stop(); this.onColor(res.color, text, tok); }
      else if (res?.ambiguous) { decided = true; this.retry(`Heard ${res.ambiguous.join(' and ')} – say just one colour`, text); }
    };
    rec.onresult = (e) => {
      let interim = '', interimAlts = [];
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) {
          clearTimeout(settle);
          // look at every alternative: if they disagree on the colour, it isn't clear enough
          const alts = Array.from(r).filter(a => a.confidence === 0 || a.confidence >= this.minConfidence || r.length === 1);
          const picks = alts.map(a => parseColor(a.transcript)).filter(Boolean);
          const best = parseColor(r[0].transcript);
          finalText += ' ' + r[0].transcript; this.heardText = finalText.trim();
          const colors = new Set(picks.flatMap(p => p.color ? [p.color] : p.ambiguous));
          if (best?.color && colors.size <= 1 && (r[0].confidence === 0 || r[0].confidence >= this.minConfidence)) decide(best, finalText.trim());
          else if (best?.ambiguous || colors.size > 1) decide({ ambiguous: [...colors] }, finalText.trim());
          else if (best?.color) this.retry('Not sure I heard that – say the colour again', finalText.trim());
          if (decided) return;
        } else { interim += r[0].transcript; interimAlts = Array.from(r).map(a => a.transcript); }
      }
      if (interim) {
        this.heardText = (finalText + ' ' + interim).trim();
        this.onUpdate({ state: 'listening', text: interim.trim() });
        // a short answer that the engine stops changing is what was said – accept it after settleMs.
        // Anything longer, two colours, or alternatives that disagree waits for the final result instead.
        if (interim.trim() !== lastInterim) {
          lastInterim = interim.trim(); clearTimeout(settle);
          const res = shortAnswer(interim), altColors = new Set(interimAlts.map(t => parseColor(t)).filter(Boolean).flatMap(p => p.color ? [p.color] : p.ambiguous));
          if (res && altColors.size <= 1 && !finalText.trim()) settle = setTimeout(() => decide(res, interim.trim()), this.settleMs);
        }
      }
    };
    rec.onstart = () => this.setStatus('listening');
    rec.onerror = (e) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') { this.active = false; clearTimeout(this.timer); this.setStatus('blocked'); this.onUpdate({ state: 'error', msg: 'Microphone blocked – allow it in the browser settings, or tap a colour' }); }
      else if (e.error === 'audio-capture') { this.active = false; clearTimeout(this.timer); this.setStatus('nomic'); this.onUpdate({ state: 'error', msg: 'No microphone found – tap a colour' }); }
      else if (e.error === 'network') { this.active = false; clearTimeout(this.timer); this.setStatus('offline'); this.onUpdate({ state: 'error', msg: 'Voice needs internet on this phone – tap a colour' }); }
      // 'no-speech' / 'aborted': the engine just stopped – onend restarts it
    };
    rec.onend = () => { clearTimeout(settle); if (this.active && tok === this.token && this.rec === rec && !decided) setTimeout(() => this.spin(), 150); };   // browsers stop after a pause: keep going
    try { rec.start(); this.onUpdate({ state: 'listening', text: '' }); }
    catch { setTimeout(() => this.spin(), 300); }
  }
  retry(msg, text) {
    this.tries++;
    this.onUpdate({ state: 'repeat', msg, text, tries: this.tries });
    try { this.rec && (this.rec.onend = null, this.rec.abort()); } catch {}
    this.rec = null;
    if (this.tries >= 4) { this.stop(); this.onUpdate({ state: 'off', msg: 'Tap a colour on the phone' }); return; }
    this.armWindow();
    setTimeout(() => this.spin(), 400);
  }
  stop() {
    this.active = false; clearTimeout(this.timer);
    if (this.rec) { try { this.rec.onend = null; this.rec.abort(); } catch {} }
    this.rec = null;
    if (this.status === 'listening') this.setStatus('idle');
  }
}

// Microphone level for the setup screen: proves the phone hears you (speech recognition itself always
// uses the phone's default microphone – browsers don't let a page pick another one for it).
export async function micMeter(onLevel, deviceId = null) {
  const s = await navigator.mediaDevices.getUserMedia({ audio: deviceId ? { deviceId: { exact: deviceId } } : true });
  const AC = window.AudioContext || window.webkitAudioContext, ac = new AC(), src = ac.createMediaStreamSource(s), an = ac.createAnalyser();
  an.fftSize = 512; src.connect(an); const buf = new Uint8Array(an.fftSize); let on = true;
  const tick = () => { if (!on) return; an.getByteTimeDomainData(buf); let m = 0; for (const v of buf) m = Math.max(m, Math.abs(v - 128)); onLevel(m / 128); requestAnimationFrame(tick); };
  tick();
  return () => { on = false; s.getTracks().forEach(t => t.stop()); ac.close?.(); };
}
