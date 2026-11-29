// Phone <-> iPad link over WebRTC (PeerJS). The free PeerJS cloud server only introduces the two
// devices; after that, data flows directly between them on your Wi-Fi.
// Add ?peer=host:port to the URL to use your own PeerJS server instead (e.g. `npx peer --port 9000`).
/* global Peer */

const PREFIX = 'unolive-v1-';

function peerOptions() {
  const p = new URLSearchParams(location.search).get('peer');
  if (!p) return { debug: 1 };
  const [host, port] = p.split(':');
  return { host, port: +(port || 9000), path: '/', secure: location.protocol === 'https:' && host !== 'localhost', debug: 1 };
}

export function newCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from(crypto.getRandomValues(new Uint8Array(6)), b => A[b % A.length]).join('');
}

class Emitter {
  constructor() { this.h = {}; }
  on(t, f) { (this.h[t] ||= []).push(f); return this; }
  emit(t, d) { (this.h[t] || []).forEach(f => { try { f(d); } catch (e) { console.error(e); } }); }
}

// iPad side: waits for the phone to connect. Keeps the same code across reloads.
export class TableHost extends Emitter {
  constructor(code) {
    super();
    this.code = code; this.conn = null; this.status = 'starting';
    this.start();
  }
  start() {
    this.peer?.destroy();
    this.peer = new Peer(PREFIX + this.code, peerOptions());
    this.peer.on('open', () => this.setStatus('waiting'));
    this.peer.on('connection', (conn) => {
      if (this.conn && this.conn.open) { try { this.conn.close(); } catch {} }   // newest phone wins
      this.conn = conn;
      conn.on('open', () => { this.setStatus('connected'); this.emit('connected'); });
      conn.on('data', (d) => this.emit('message', d));
      conn.on('close', () => { if (this.conn === conn) { this.conn = null; this.setStatus('waiting'); } });
      conn.on('error', () => {});
    });
    this.peer.on('disconnected', () => { this.setStatus('reconnecting'); setTimeout(() => { if (!this.peer.destroyed) this.peer.reconnect(); }, 1500); });
    this.peer.on('error', (e) => {
      if (e.type === 'unavailable-id') { this.setStatus('reconnecting'); setTimeout(() => this.start(), 3000); return; }  // old session still registered
      if (['network', 'server-error', 'socket-error', 'socket-closed'].includes(e.type)) { this.setStatus('offline'); setTimeout(() => this.start(), 4000); return; }
      console.warn('peer error', e.type, e);
    });
  }
  setStatus(s) { this.status = s; this.emit('status', s); }
  send(msg) { if (this.conn?.open) this.conn.send(msg); }
}

// Phone side: connects to the iPad's code, reconnects automatically.
export class PhoneLink extends Emitter {
  // suffix '' = the iPad table; GHOST_SUFFIX = the game engine on the host's phone (used by ghost players)
  constructor(suffix = '') { super(); this.suffix = suffix; this.code = null; this.conn = null; this.status = 'idle'; this.delay = 1000; this.timer = null; }
  connect(code) {
    this.code = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    clearTimeout(this.timer);
    if (!this.code) return;
    this.setStatus('connecting');
    if (!this.peer || this.peer.destroyed) {
      this.peer = new Peer(undefined, peerOptions());
      this.peer.on('open', () => this.dial());
      this.peer.on('disconnected', () => setTimeout(() => this.peer && !this.peer.destroyed && this.peer.reconnect(), 1500));
      this.peer.on('error', (e) => {
        if (e.type === 'peer-unavailable') this.setStatus('no-table');
        else if (['network', 'server-error', 'socket-error', 'socket-closed'].includes(e.type)) { this.setStatus('offline'); this.peer.destroy(); }
        this.retry();
      });
    } else if (this.peer.open) this.dial();
  }
  dial() {
    if (this.conn) { try { this.conn.close(); } catch {} }
    const conn = this.peer.connect(PREFIX + this.code + this.suffix, { reliable: true, serialization: 'json' });
    this.conn = conn;
    const t = setTimeout(() => { if (!conn.open) { try { conn.close(); } catch {} this.retry(); } }, 10000);
    conn.on('open', () => { clearTimeout(t); this.delay = 1000; this.setStatus('connected'); this.emit('connected'); });
    conn.on('data', (d) => this.emit('message', d));
    conn.on('close', () => { if (this.conn === conn) { this.conn = null; this.setStatus('reconnecting'); this.retry(); } });
    conn.on('error', () => {});
  }
  retry() {
    clearTimeout(this.timer);
    if (!this.code) return;
    this.timer = setTimeout(() => this.connect(this.code), this.delay);
    this.delay = Math.min(this.delay * 1.6, 8000);
  }
  disconnect() { this.code = null; clearTimeout(this.timer); try { this.conn?.close(); } catch {} this.peer?.destroy(); this.peer = null; this.setStatus('idle'); }
  setStatus(s) { this.status = s; this.emit('status', s); }
  send(msg) { if (this.conn?.open) { this.conn.send(msg); return true; } return false; }
}

// ------------------------------------------------------------------------------------------------
// Ghost players: the host phone (game engine) opens a second, public peer `<code>-ghost` that any
// number of remote players can dial from anywhere. PeerJS's TURN relay is used when a direct
// connection between networks (different states, mobile data) isn't possible.
export const GHOST_SUFFIX = '-ghost';
export class GhostHub extends Emitter {
  constructor() { super(); this.code = null; this.conns = new Set(); this.status = 'off'; this.timer = null; }
  setCode(code) {
    code = String(code || '').toUpperCase();
    if (code === this.code) return;
    this.code = code; this.start();
  }
  start() {
    clearTimeout(this.timer);
    this.conns.forEach(c => { try { c.close(); } catch {} }); this.conns.clear();
    try { this.peer?.destroy(); } catch {}
    this.peer = null;
    if (!this.code) { this.setStatus('off'); return; }
    const peer = this.peer = new Peer(PREFIX + this.code + GHOST_SUFFIX, peerOptions());
    peer.on('open', () => this.setStatus('ready'));
    peer.on('connection', (conn) => {
      conn.on('open', () => { this.conns.add(conn); this.emit('open', conn); });
      conn.on('data', (d) => this.emit('message', { conn, msg: d }));
      conn.on('close', () => { this.conns.delete(conn); this.emit('close', conn); });
      conn.on('error', () => {});
    });
    peer.on('disconnected', () => { this.setStatus('reconnecting'); setTimeout(() => { if (this.peer === peer && !peer.destroyed) peer.reconnect(); }, 1500); });
    peer.on('error', (e) => {
      if (this.peer !== peer) return;
      if (e.type === 'unavailable-id' || ['network', 'server-error', 'socket-error', 'socket-closed'].includes(e.type)) {
        this.setStatus('reconnecting'); this.timer = setTimeout(() => this.start(), e.type === 'unavailable-id' ? 3000 : 4000);
      }
    });
  }
  setStatus(s) { this.status = s; this.emit('status', s); }
  send(conn, msg) { if (conn?.open) { try { conn.send(msg); } catch {} } }
}
