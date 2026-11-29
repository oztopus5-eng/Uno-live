// The phone page's handle on the card reader. It runs the reader in a background worker (vision.worker.js) so
// the page never freezes while a frame is being read. If this browser can't do that, it runs the same code on
// the page instead (slower, but identical results).
import { TemplateStore, FW, FH } from './vision.js';
import { WILD_VALUES } from './cards.js';

export class VisionClient {
  constructor(saved = []) {
    this.templates = new TemplateStore(saved);
    this.mode = null;          // 'worker' | 'page'
    this.ready = false; this.busy = false;
    this.lastSymbol = null; this.lastIsWild = false; this.lastIsBack = false; this.cardImg = null;
    this.id = 0; this.pending = new Map(); this.spare = null; this.stats = null; this.workerMs = 0;
  }

  // loadPage: () => Promise<cv> – how to load OpenCV on the page if the worker can't start
  async start(loadPage, { timeoutMs = 90000 } = {}) {
    if (typeof Worker !== 'undefined' && !/[?&]noworker/.test(location.search)) {
      try { await this.startWorker(timeoutMs); this.mode = 'worker'; this.ready = true; return this.mode; }
      catch (e) { console.warn('Vision worker unavailable, reading cards on the page instead:', e); this.worker?.terminate(); this.worker = null; }
    }
    const cv = await loadPage();
    const { createVision } = await import('./vision.js');
    this.cv = cv; this.vision = createVision(cv); this.detector = new this.vision.Detector(this.templates);
    this.mode = 'page'; this.ready = true;
    return this.mode;
  }
  startWorker(timeoutMs) {
    return new Promise((resolve, reject) => {
      const w = new Worker(new URL('./vision.worker.js', import.meta.url));
      this.worker = w;
      const timer = setTimeout(() => reject(new Error('worker took too long to start')), timeoutMs);
      w.onerror = (e) => { clearTimeout(timer); reject(new Error(e.message || 'worker error')); };
      w.onmessage = (e) => {
        const m = e.data;
        if (m.type === 'ready') { clearTimeout(timer); w.onmessage = (ev) => this.onWorker(ev.data); w.onerror = (ev) => console.error('vision worker', ev.message); resolve(); }
        else if (m.type === 'fail') { clearTimeout(timer); reject(new Error(m.msg)); }
      };
      w.postMessage({ type: 'init', templates: this.templates.serialize() });
    });
  }
  onWorker(m) {
    const p = this.pending.get(m.id); this.pending.delete(m.id);
    if (m.buf) this.spare = m.buf;
    if (m.type === 'error') { this.busy = false; p?.reject(new Error(m.msg)); return; }
    if (m.type !== 'result') return;
    this.lastSymbol = m.sym ? Uint8Array.from(m.sym) : null; this.lastIsWild = m.isWild; this.lastIsBack = m.isBack;
    if (m.card) this.cardImg = m.card;
    this.stats = m.stats; this.workerMs = m.workerMs; this.busy = false;
    p?.resolve(m.res);
  }

  // imageData: ImageData of the play area. Resolves with the reading (same fields as Detector.process).
  process(imageData, stable, instant, opts = {}, wantCard = false) {
    this.busy = true;
    if (this.mode === 'page') {
      try {
        const mat = this.cv.matFromImageData(imageData);
        const res = this.detector.process(mat, stable, instant, opts); mat.delete();
        const d = this.detector;
        this.lastSymbol = d.lastSymbol; this.lastIsWild = d.lastIsWild; this.lastIsBack = d.lastIsBack; this.stats = d.stats;
        if (wantCard) this.cardImg = d.cardImage(0.5);
        return Promise.resolve(res);
      } catch (e) { return Promise.reject(e); }
      finally { this.busy = false; }
    }
    const id = ++this.id, buf = imageData.data.buffer;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ type: 'frame', id, w: imageData.width, h: imageData.height, buf, stable, instant, opts, wantCard }, [buf]);
    });
  }
  // a reusable pixel buffer of the right size (the worker hands each frame's buffer back)
  takeBuffer(bytes) { const b = this.spare; this.spare = null; return b && b.byteLength === bytes ? b : null; }

  cmd(name, arg) {
    if (!this.ready) return;
    if (this.mode === 'page') { this.detector[name]?.(arg); return; }
    this.worker.postMessage({ type: 'cmd', name, arg });
  }
  reset() { this.cmd('reset'); }
  rescan() { this.cmd('rescan'); }
  markCommittedCurrent() { this.cmd('markCommittedCurrent'); }
  setTop(card) { this.cmd('setTop', card ? { color: card.color, value: card.value } : null); }
  // call after changing this.templates (teach / clear)
  syncTemplates() { if (this.mode === 'worker' && this.ready) this.worker.postMessage({ type: 'templates', templates: this.templates.serialize() }); }

  teach(label) {
    if (!this.lastSymbol) throw new Error('No card symbol is visible right now');
    if (label === 'back' && !this.lastIsBack && !this.lastIsWild) throw new Error('That looks like a coloured card face, not a card back');
    if (label !== 'back' && this.lastIsBack) throw new Error("That's the back of a card – tap BACK to teach it, or turn the card face up");
    if (label !== 'back' && this.lastIsWild !== WILD_VALUES.includes(label)) throw new Error("That label doesn't match the card's colour (wild vs coloured)");
    if (this.lastSymbol.length !== FW * FH) throw new Error('No card fingerprint yet');
    this.templates.add(label, this.lastSymbol);
    this.syncTemplates();
  }
  renderCard(canvas) {
    const img = this.cardImg; if (!img) return;
    canvas.width = img.width; canvas.height = img.height;
    canvas.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(img.data), img.width, img.height), 0, 0);
  }
  renderSymbol(canvas) {
    const s = this.lastSymbol; if (!s) return false;
    const W = canvas.width || 40, H = canvas.height || 60, ctx = canvas.getContext('2d'), img = ctx.createImageData(W, H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const v = s[Math.min(FH - 1, (y * FH / H) | 0) * FW + Math.min(FW - 1, (x * FW / W) | 0)], i = (y * W + x) * 4;
      img.data[i] = img.data[i + 1] = img.data[i + 2] = v; img.data[i + 3] = 255;
    }
    ctx.putImageData(img, 0, 0); return true;
  }
}
