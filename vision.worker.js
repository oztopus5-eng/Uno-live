// UNO LIVE card reader, running in a background thread (classic worker).
// The phone page sends it camera frames; it answers with what it sees. Because the heavy OpenCV work happens
// here, the camera view, the buttons and the link to the projector never wait for it.
let det = null, templates = null, vision = null, cvRef = null;

async function boot(saved) {
  importScripts('opencv.js');
  let c = self.cv;
  if (c instanceof Promise) c = await c;
  else if (typeof c === 'function' && !c.Mat) c = await c();
  else if (!c.Mat) await new Promise(r => { c.onRuntimeInitialized = r; });
  cvRef = c;
  const mod = await import('./vision.js');
  vision = mod.createVision(cvRef);
  templates = new mod.TemplateStore(saved || []);
  det = new vision.Detector(templates);
}

self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === 'init') { await boot(m.templates); self.postMessage({ type: 'ready' }); return; }
    if (!det) return;
    if (m.type === 'templates') { const mod = await import('./vision.js'); templates = new mod.TemplateStore(m.templates || []); det.templates = templates; return; }
    if (m.type === 'cmd') {
      if (m.name === 'reset') det.reset();
      else if (m.name === 'rescan') det.rescan();
      else if (m.name === 'markCommittedCurrent') det.markCommittedCurrent();
      else if (m.name === 'setTop') det.setTop(m.arg);
      return;
    }
    if (m.type === 'frame') {
      const t0 = performance.now();
      const mat = cvRef.matFromImageData({ data: new Uint8ClampedArray(m.buf), width: m.w, height: m.h });
      const res = det.process(mat, m.stable, m.instant, m.opts || {});
      mat.delete();
      const out = { type: 'result', id: m.id, res, sym: det.lastSymbol ? Array.from(det.lastSymbol) : null, isWild: det.lastIsWild, isBack: det.lastIsBack,
        card: m.wantCard ? det.cardImage(0.5) : null, stats: det.stats, workerMs: +(performance.now() - t0).toFixed(1) };
      // hand the frame buffer back so the page can reuse it (no copying)
      self.postMessage(out, [m.buf]);
    }
  } catch (err) {
    self.postMessage({ type: m.type === 'init' ? 'fail' : 'error', id: m.id, msg: String(err?.message || err), buf: m.buf }, m.buf ? [m.buf] : []);
  }
};
