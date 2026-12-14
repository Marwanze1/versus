'use strict';
/* =====================================================================
   Multijoueur sur n'importe quel réseau (4G, autre box…).
   Avant : PeerJS = connexion directe entre appareils (WebRTC). Sans serveur relais (TURN), elle échoue
   dès que les joueurs ne sont pas sur le même wifi, et les relais gratuits de PeerJS ne répondent plus.
   Maintenant : les messages passent par deux serveurs MQTT publics et gratuits (EMQX et HiveMQ), via
   WebSocket (passe partout). On envoie sur les deux et on ignore les doublons : si l'un tombe, l'autre suffit.
   Ce fichier imite la petite partie de PeerJS qu'utilise le site (new Peer, connect, on('open' | 'data' |
   'close' | 'connection' | 'error'), send, close, destroy) : blind.js, live.js et feat.js n'ont pas changé.
   Les messages (pseudos, réponses) transitent par des serveurs publics : pas de données sensibles ici.
   ===================================================================== */
const RP_BROKERS = ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt'];
const RP_NS = 'versus-mw/1/';   // chaque appareil écoute sa « boîte aux lettres » : RP_NS + son identifiant
const rpId = () => Math.random().toString(36).slice(2, 12);
const rpEnc = new TextEncoder(), rpDec = new TextDecoder();

/* ---- Client MQTT 3.1.1 minimal (QoS 0) sur WebSocket ---- */
const rpStr = s => { const b = rpEnc.encode(s); return [b.length >> 8, b.length & 255, ...b]; };
function rpPkt(type, head, payload = new Uint8Array(0)) {
  const n = head.length + payload.length, len = []; let x = n;
  do { let d = x % 128; x = Math.floor(x / 128); if (x > 0) d |= 128; len.push(d); } while (x > 0);
  const out = new Uint8Array(1 + len.length + n);
  out.set([type, ...len]); out.set(head, 1 + len.length); out.set(payload, 1 + len.length + head.length);
  return out;
}
class RpLink {
  constructor(url, onMsg, onState) { Object.assign(this, { url, onMsg, onState, ok: false, dead: false, topics: new Set(), buf: new Uint8Array(0), pid: 1 }); }
  connect() {
    if (this.dead) return;
    let ws; try { ws = this.ws = new WebSocket(this.url, 'mqtt'); } catch { return this.retry(); }
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => ws.send(rpPkt(0x10, [...rpStr('MQTT'), 4, 0x02, 0, 60, ...rpStr('vs' + rpId())]));
    ws.onmessage = e => this.read(new Uint8Array(e.data));
    ws.onclose = () => { this.ws = null; clearInterval(this.ping); if (this.ok) { this.ok = false; this.onState(); } this.retry(); };
    ws.onerror = () => { try { ws.close(); } catch { } };
  }
  retry() { if (!this.dead) setTimeout(() => this.connect(), 2000 + Math.random() * 2000); }
  read(chunk) {
    const b = new Uint8Array(this.buf.length + chunk.length); b.set(this.buf); b.set(chunk, this.buf.length);
    let i = 0;
    for (;;) {
      if (b.length - i < 2) break;
      let len = 0, mul = 1, j = i + 1, byte;
      do { if (j >= b.length) { j = -1; break; } byte = b[j++]; len += (byte & 127) * mul; mul *= 128; } while (byte & 128);
      if (j < 0 || j + len > b.length) break;
      this.packet(b[i], b.subarray(j, j + len)); i = j + len;
    }
    this.buf = b.slice(i);
  }
  packet(type, p) {
    const t = type >> 4;
    if (t === 2 && p[1] === 0) {   // CONNACK accepté
      this.ok = true; this.topics.forEach(tp => this.subSend(tp));
      this.ping = setInterval(() => this.raw(new Uint8Array([0xC0, 0])), 30000);
      this.onState();
    } else if (t === 3) {   // PUBLISH reçu
      const tl = (p[0] << 8) | p[1], off = 2 + tl + (((type >> 1) & 3) ? 2 : 0);
      this.onMsg(rpDec.decode(p.subarray(2, 2 + tl)), rpDec.decode(p.subarray(off)));
    }
  }
  raw(bytes) { try { if (this.ws?.readyState === 1) this.ws.send(bytes); } catch { } }
  subSend(tp) { const id = this.pid = (this.pid % 65535) + 1; this.raw(rpPkt(0x82, [id >> 8, id & 255, ...rpStr(tp), 0])); }
  sub(tp) { this.topics.add(tp); if (this.ok) this.subSend(tp); }
  pub(tp, s) { if (this.ok) this.raw(rpPkt(0x30, rpStr(tp), rpEnc.encode(s))); }
  close() { this.dead = true; clearInterval(this.ping); this.raw(new Uint8Array([0xE0, 0])); try { this.ws?.close(); } catch { } }
}

/* ---- Petit « PeerJS » par-dessus ---- */
class RpEmitter {
  on(e, f) { ((this.ev ||= {})[e] ||= []).push(f); return this; }
  emit(e, ...a) { (this.ev?.[e] || []).slice().forEach(f => { try { f(...a); } catch (err) { console.error(err); } }); }
}
class RpConn extends RpEmitter {
  constructor(peer, remote, id) { super(); Object.assign(this, { p: peer, peer: remote, id, open: false, closed: false, seen: Date.now() }); }
  _open() { if (this.open || this.closed) return; this.open = true; this.seen = Date.now(); this.emit('open'); }
  send(d) { if (this.open) this.p._send(this.peer, { k: 'msg', c: this.id, d }); }
  close() { this._close(true); }
  _close(notify) {
    if (this.closed) return;
    this.closed = true; this.open = false; this.p.conns.delete(this.id);
    if (notify) this.p._send(this.peer, { k: 'fin', c: this.id });
    this.emit('close');
  }
}
class RelayPeer extends RpEmitter {
  constructor(id) {
    super();
    // ponytail: pas de contrôle « identifiant déjà pris » (codes de 5 caractères parmi 33 millions)
    Object.assign(this, { id: id || 'p' + rpId(), conns: new Map(), seenMsg: new Set(), opened: false, destroyed: false });
    rpAll.add(this);
    this.links = RP_BROKERS.map(u => new RpLink(u, (tp, s) => this._in(s), () => this._state()));
    this.links.forEach(l => { l.sub(RP_NS + this.id); l.connect(); });
    this.failT = setTimeout(() => { if (!this.opened) this.emit('error', { type: 'network' }); }, 12000);
    this.beat = setInterval(() => this._beat(), 5000);
  }
  _state() { if (!this.opened && this.links.some(l => l.ok)) { this.opened = true; clearTimeout(this.failT); setTimeout(() => this.emit('open', this.id), 400); } }
  _send(to, m) { m.m = rpId(); m.f = this.id; const s = JSON.stringify(m); this.links.forEach(l => l.pub(RP_NS + to, s)); }
  _in(s) {
    let m; try { m = JSON.parse(s); } catch { return; }
    if (!m || typeof m !== 'object' || this.destroyed || this.seenMsg.has(m.m)) return;
    this.seenMsg.add(m.m); if (this.seenMsg.size > 3000) this.seenMsg.clear();
    let c = this.conns.get(m.c);
    if (m.k === 'syn') {   // quelqu'un se connecte à nous
      if (!c) { c = new RpConn(this, m.f, m.c); this.conns.set(m.c, c); this.emit('connection', c); setTimeout(() => c._open(), 0); }
      return this._send(m.f, { k: 'ack', c: m.c });
    }
    if (!c || c.peer !== m.f) { if (m.k !== 'fin') this._send(m.f, { k: 'fin', c: m.c }); return; }   // connexion inconnue : on la ferme chez l'autre
    c.seen = Date.now();
    if (m.k === 'ack') c._open();
    else if (m.k === 'msg') c.emit('data', m.d);
    else if (m.k === 'fin') c._close(false);
  }
  _beat() {   // signe de vie toutes les 5 s ; 16 s sans nouvelles = appareil parti
    const now = Date.now();
    for (const c of [...this.conns.values()]) if (c.open) { if (now - c.seen > 16000) c._close(false); else this._send(c.peer, { k: 'hb', c: c.id }); }
  }
  connect(to) {
    const c = new RpConn(this, to, 'c' + rpId()); this.conns.set(c.id, c);
    let n = 0;
    const syn = () => {
      if (c.open || c.closed || this.destroyed) return;
      if (n++ >= 7) { c.closed = true; this.conns.delete(c.id); return this.emit('error', { type: 'peer-unavailable' }); }
      this._send(to, { k: 'syn', c: c.id }); setTimeout(syn, 1500);
    };
    if (this.opened) syn(); else this.on('open', syn);
    return c;
  }
  reconnect() { }   // les liaisons se reconnectent toutes seules
  destroy() {
    if (this.destroyed) return;
    [...this.conns.values()].forEach(c => c.close());
    this.destroyed = true; clearInterval(this.beat); clearTimeout(this.failT); rpAll.delete(this);
    setTimeout(() => this.links.forEach(l => l.close()), 300);
  }
}
const rpAll = new Set();
window.Peer = RelayPeer;
// en quittant la page, on prévient les autres tout de suite (sinon ils le voient au bout de 16 s)
addEventListener('pagehide', () => rpAll.forEach(p => [...p.conns.values()].forEach(c => c.close())));
