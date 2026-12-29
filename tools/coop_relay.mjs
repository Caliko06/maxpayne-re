// Two-player room relay + public lobby directory for online co-op (web/coop.js), zero npm dependencies.
// Usage: node tools/coop_relay.mjs [port=5189]
// Endpoints (parity-tested against tools/coop/worker.js by tools/check_coop.mjs):
//   GET /health       -> { ok, impairStats, rooms }
//   GET /ws/lobbies   -> { ok: true, lobbies: [...] } (public 1/2 rooms)
//   WS  /ws/<room>[?role=host|client][&cid=<id>]  (cid = stable visitor id for room kick-bans)
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME = 1 << 20;
const MAX_OUTBUF = 256 * 1024;
const MAX_CTRL_TEXT = 512;
const MAX_RTC_TEXT = 20480;
const MAX_SDP = 16384;
const MAX_ICE = 1024;
const MAX_BANNED = 32; // per-room kick-ban ids kept across the current host epoch
const JSON_HDRS = {
  'content-type': 'application/json',
  'cache-control': 'no-store',
  'access-control-allow-origin': '*',
  'cross-origin-resource-policy': 'cross-origin',
};

const DEFAULT_LOBBY = () => ({ isPublic: false, afkKick: true, shareCheats: false, hostCheats: 0, diff: -1, peerReady: false, quick: false });

function frame(op, payload) {
  const n = payload.length, h = n < 126 ? 2 : n < 65536 ? 4 : 10, b = Buffer.allocUnsafe(h + n);
  b[0] = 0x80 | op;
  if (n < 126) b[1] = n; else if (n < 65536) { b[1] = 126; b.writeUInt16BE(n, 2); } else { b[1] = 127; b.writeBigUInt64BE(BigInt(n), 2); }
  payload.copy(b, h);
  return b;
}

class Peer {
  constructor(sock, room, role, admitted = false, cid = '') {
    this.sock = sock; this.room = room; this.role = role; this.admitted = admitted; this.cid = cid;
    this.buf = Buffer.alloc(0); this.frag = null; this.fragOp = 0; this.fragBytes = 0;
    this.alive = true; this.closing = false;
  }
  send(op, data) {
    if (this.sock.destroyed || this.closing) return false;
    if ((op === 1 || op === 2) && this.sock.writableLength > MAX_OUTBUF) return false;
    this.sock.write(frame(op, Buffer.isBuffer(data) ? data : Buffer.from(data)));
    return true;
  }
  json(o) { return this.send(1, JSON.stringify(o)); }
  close(code = 1000, why = '') {
    if (this.closing) return;
    this.closing = true;
    const p = Buffer.alloc(2 + Buffer.byteLength(why));
    p.writeUInt16BE(code, 0); p.write(why, 2);
    if (!this.sock.destroyed) {
      this.sock.write(frame(8, p));
      this.sock.end();
      const t = setTimeout(() => { if (!this.sock.destroyed) this.sock.destroy(); }, 200);
      t.unref?.();
    }
  }
  feed(chunk, onMsg) {
    if (!chunk?.length || this.closing) return;
    if (this.buf.length + chunk.length > MAX_FRAME * 2) return this.close(1009, 'buffer overflow');
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      const b = this.buf; if (b.length < 2) return;
      const fin = b[0] & 0x80, op = b[0] & 0x0f, masked = b[1] & 0x80; let n = b[1] & 0x7f, at = 2;
      if (n === 126) { if (b.length < 4) return; n = b.readUInt16BE(2); at = 4; }
      else if (n === 127) { if (b.length < 10) return; const bn = b.readBigUInt64BE(2); if (bn > BigInt(MAX_FRAME)) return this.close(1009, 'too big'); n = Number(bn); at = 10; }
      if (n > MAX_FRAME) return this.close(1009, 'too big');
      const need = at + (masked ? 4 : 0) + n; if (b.length < need) return;
      let p = b.subarray(at + (masked ? 4 : 0), need);
      if (masked) { const m = b.subarray(at, at + 4); p = Buffer.from(p); for (let i = 0; i < n; i++) p[i] ^= m[i & 3]; }
      this.buf = b.subarray(need);
      if (op === 8) { const code = p.length >= 2 ? p.readUInt16BE(0) : 1000; this.close(code, ''); return; }
      if (op === 9) { this.send(10, p); continue; }
      if (op === 10) { this.alive = true; continue; }
      // RFC 6455 5.2: opcodes 3-7 and 11-15 are reserved.
      if (op !== 0 && op !== 1 && op !== 2) return this.close(1002, 'reserved opcode');
      if (op === 0) {
        if (!this.frag) return this.close(1002, 'unexpected continuation');
        this.fragBytes += p.length;
        if (this.fragBytes > MAX_FRAME) return this.close(1009, 'too big');
        this.frag.push(Buffer.from(p));
        if (fin) { const msg = Buffer.concat(this.frag); const fop = this.fragOp; this.frag = null; this.fragBytes = 0; onMsg(fop, msg); }
        continue;
      }
      if (!fin) { this.frag = [Buffer.from(p)]; this.fragOp = op; this.fragBytes = p.length; continue; }
      onMsg(op, p);
    }
  }
}

const ONLINE_TTL_MS = 150000, MAX_ONLINE = 5000;
export function startRelay(port = 5189, { quiet = false, delayMs = 0, jitterMs = 0, dropPct = 0, impairRoom = '' } = {}) {
  delayMs = Math.max(0, Number(delayMs) || 0);
  jitterMs = Math.max(0, Number(jitterMs) || 0);
  dropPct = Math.max(0, Math.min(100, Number(dropPct) || 0));
  const rooms = new Map(); // room -> { peers: Map(role -> Peer), level, levelEpoch, epoch, lobby, updatedAt }
  const cutUntil = new Map();
  const impairStats = { forwarded: 0, delayed: 0, dropped: 0 };
  const sockets = new Set();
  const say = s => { if (!quiet) console.log(`[relay] ${s}`); };

  const seen = new Map(); // page id -> last beat (same rules as CoopDirectory.presence in tools/coop/worker.js)
  const presence = id => {
    const now = Date.now();
    for (const [k, at] of seen) if (now - at > ONLINE_TTL_MS) seen.delete(k);
    if (/^[\w-]{8,32}$/.test(id) && (seen.has(id) || seen.size < MAX_ONLINE)) seen.set(id, now);
    return seen.size;
  };

  const publicLobbies = () => {
    const out = [];
    for (const [id, r] of rooms) {
      if (r.lobby.isPublic && r.peers.has('host') && r.peers.size === 1) {
        out.push({
          room: id,
          level: r.level,
          diff: r.lobby.diff,
          afkKick: r.lobby.afkKick,
          shareCheats: r.lobby.shareCheats,
          peers: r.peers.size,
          inGame: !!r.level,
          quick: !!r.lobby.quick,
          since: r.since,
          updatedAt: r.updatedAt,
        });
      }
    }
    out.sort((a, b) => b.updatedAt - a.updatedAt);
    return out.slice(0, 24);
  };

  const server = createServer((req, res) => {
    if (req.url === '/health' || req.url.startsWith('/health?')) {
      const body = JSON.stringify({ ok: true, impairStats, rooms: [...rooms].map(([id, r]) => ({ id, epoch: r.epoch, peers: [...r.peers.keys()], level: r.level, levelEpoch: r.levelEpoch, lobby: r.lobby })) });
      res.writeHead(200, JSON_HDRS);
      return res.end(body);
    }
    if (req.url === '/ws/lobbies' || req.url.startsWith('/ws/lobbies?')) {
      res.writeHead(200, JSON_HDRS);
      return res.end(JSON.stringify({ ok: true, lobbies: publicLobbies(), online: presence(new URL(req.url, 'http://x').searchParams.get('p') || '') }));
    }
    res.writeHead(404); res.end('coop relay: /ws/<room>, /ws/lobbies, or /health\n');
  });

  server.on('upgrade', (req, sock, head) => {
    const u = new URL(req.url, 'http://x'), m = /^\/ws\/([\w-]{1,64})$/.exec(u.pathname), key = req.headers['sec-websocket-key'];
    if (!m || m[1].toLowerCase() === 'lobbies' || !key) { sock.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
    const id = m[1];
    if ((cutUntil.get(id) || 0) > Date.now()) { sock.end('HTTP/1.1 503 Service Unavailable\r\nRetry-After: 1\r\n\r\n'); return; }
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${createHash('sha1').update(key + GUID).digest('base64')}\r\n\r\n`);
    sock.setNoDelay(true);

    const room = rooms.get(id) || { peers: new Map(), level: '', levelEpoch: 0, epoch: 0, lobby: DEFAULT_LOBBY(), banned: new Set(), updatedAt: Date.now() };
    if (room.peers.size >= 2) {
      const rej = new Peer(sock, id, '', false);
      rej.json({ type: 'full', room: id });
      rej.close(4001, 'room full');
      return;
    }
    const want = u.searchParams.get('role');
    const rawCid = u.searchParams.get('cid') || '';
    const cid = /^[\w-]{1,32}$/.test(rawCid) ? rawCid : '';
    let role;
    if (want === 'host' || want === 'client') {
      if (want === 'client' && !room.peers.has('host') && u.searchParams.get('strict') === '1') {
        const rej = new Peer(sock, id, '', false);
        rej.json({ type: 'no_host', room: id });
        rej.close(4004, 'no host');
        return;
      }
      if (room.peers.has(want)) {
        const rej = new Peer(sock, id, '', false);
        rej.json({ type: 'role_taken', room: id, role: want });
        rej.close(4002, 'role taken');
        return;
      }
      role = want;
    } else {
      role = room.peers.has('host') ? 'client' : 'host';
    }
    // Kick-banned visitor: reject before admission so no peer_left reaches the host.
    if (role === 'client' && cid && room.banned.has(cid)) {
      const rej = new Peer(sock, id, '', false);
      rej.json({ type: 'banned', room: id });
      rej.close(4005, 'banned');
      say(`${id}: banned client refused`);
      return;
    }

    if (role === 'host') {
      room.epoch += 1;
      room.since = Date.now();
      room.level = '';
      room.levelEpoch = 0;
      room.lobby = DEFAULT_LOBBY();
      room.banned.clear(); // a new host starts a new epoch: previous kick-bans do not follow it
    } else {
      room.lobby.peerReady = false;
    }
    room.updatedAt = Date.now();
    const me = new Peer(sock, id, role, true, cid);
    rooms.set(id, room);
    room.peers.set(role, me);
    const other = () => room.peers.get(role === 'host' ? 'client' : 'host');
    me.json({ type: 'welcome', role, room: id, epoch: room.epoch, peers: room.peers.size, level: room.level, levelEpoch: room.levelEpoch, lobby: { ...room.lobby } });
    other()?.json({ type: 'peer_joined', role, epoch: room.epoch });
    say(`${id}: ${role} joined epoch=${room.epoch} (${room.peers.size}/2)`);

    let left = false;
    const leavePeer = (targetPeer, targetRole) => {
      if (!targetPeer.admitted || targetPeer._left) return;
      targetPeer._left = true;
      if (room.peers.get(targetRole) === targetPeer) room.peers.delete(targetRole);
      if (targetRole === 'host') {
        room.level = '';
        room.levelEpoch = 0;
        room.lobby.isPublic = false;
        room.lobby.peerReady = false;
      } else {
        room.lobby.peerReady = false;
      }
      room.updatedAt = Date.now();
      const rem = room.peers.get(targetRole === 'host' ? 'client' : 'host');
      rem?.json({ type: 'peer_left', role: targetRole, epoch: room.epoch });
      if (!room.peers.size) { room.banned.clear(); rooms.delete(id); }
      say(`${id}: ${targetRole} left`);
    };

    let forwardAt = 0;
    const onMsg = (op, p) => {
      me.alive = true;
      if (op === 1) {
        if (p.length > MAX_RTC_TEXT) return;
        let o = null;
        try { o = JSON.parse(p); } catch { return; }
        const t = o?.type;
        if (t === 'rtc_offer' || t === 'rtc_answer' || t === 'rtc_ice') {
          let fwd = null;
          if (t === 'rtc_offer') {
            if (role !== 'host' || typeof o.sdp !== 'string' || !o.sdp.length || o.sdp.length > MAX_SDP) return;
            fwd = { type: 'rtc_offer', sdp: o.sdp, epoch: room.epoch };
          } else if (t === 'rtc_answer') {
            if (role !== 'client' || typeof o.sdp !== 'string' || !o.sdp.length || o.sdp.length > MAX_SDP) return;
            fwd = { type: 'rtc_answer', sdp: o.sdp, epoch: room.epoch };
          } else {
            if (!o.cand || typeof o.cand !== 'object' || typeof o.cand.candidate !== 'string' || o.cand.candidate.length > MAX_ICE) return;
            fwd = {
              type: 'rtc_ice',
              cand: {
                candidate: o.cand.candidate,
                sdpMid: typeof o.cand.sdpMid === 'string' ? o.cand.sdpMid.slice(0, 64) : null,
                sdpMLineIndex: Number.isInteger(o.cand.sdpMLineIndex) ? o.cand.sdpMLineIndex : null,
              },
              epoch: room.epoch,
            };
          }
          p = Buffer.from(JSON.stringify(fwd));
        } else {
          if (p.length >= MAX_CTRL_TEXT) return;
          if (t === 'ping') { me.json({ type: 'pong' }); return; }
          if (t === 'level') {
            if (role !== 'host' || typeof o.level !== 'string' || !/^\w{0,31}$/.test(o.level)) return;
            if (o.epoch !== undefined && (!Number.isInteger(o.epoch) || o.epoch < 0)) return;
            if (o.levelEpoch !== undefined && (!Number.isInteger(o.levelEpoch) || o.levelEpoch < 0)) return;
            if (o.diff !== undefined && (!Number.isInteger(o.diff) || o.diff < -1)) return;
            room.level = o.level;
            room.levelEpoch = Number.isInteger(o.levelEpoch) && o.levelEpoch >= 0 ? o.levelEpoch : 0;
            if (Number.isInteger(o.diff) && o.diff >= -1) room.lobby.diff = o.diff;
            room.updatedAt = Date.now();
            say(`${id}: level ${room.level} epoch=${room.epoch} levelEpoch=${room.levelEpoch}`);
          } else if (t === 'lobby') {
            if (role !== 'host') return;
            if (typeof o.isPublic === 'boolean') room.lobby.isPublic = o.isPublic;
            if (typeof o.quick === 'boolean') room.lobby.quick = o.quick;
            if (typeof o.afkKick === 'boolean') room.lobby.afkKick = o.afkKick;
            if (typeof o.shareCheats === 'boolean') room.lobby.shareCheats = o.shareCheats;
            if (Number.isInteger(o.hostCheats) && o.hostCheats >= 0 && o.hostCheats <= 31) room.lobby.hostCheats = o.hostCheats;
            if (Number.isInteger(o.diff) && o.diff >= -1) room.lobby.diff = o.diff;
            if (typeof o.level === 'string' && /^\w{0,31}$/.test(o.level)) room.level = o.level;
            room.updatedAt = Date.now();
            p = Buffer.from(JSON.stringify({ type: 'lobby', isPublic: room.lobby.isPublic, afkKick: room.lobby.afkKick, shareCheats: room.lobby.shareCheats, hostCheats: room.lobby.hostCheats, diff: room.lobby.diff }));
          } else if (t === 'ready') {
            if (role !== 'client' || typeof o.ready !== 'boolean') return;
            room.lobby.peerReady = o.ready;
            p = Buffer.from(JSON.stringify({ type: 'ready', ready: o.ready }));
          } else if (t === 'suggest') {
            if (role !== 'client' || typeof o.level !== 'string' || !/^\w{1,31}$/.test(o.level)) return;
            room.lobby.peerReady = true;
            p = Buffer.from(JSON.stringify({ type: 'suggest', level: o.level }));
          } else if (t === 'peer_cheats') {
            if (!Number.isInteger(o.mask) || o.mask < 0 || o.mask > 31) return;
            p = Buffer.from(JSON.stringify({ type: 'peer_cheats', mask: o.mask }));
          } else if (t === 'active') {
            if (role !== 'client') return;
            p = Buffer.from(JSON.stringify({ type: 'active' }));
          } else if (t === 'afk_warn') {
            if (role !== 'host' || !Number.isInteger(o.secsLeft) || o.secsLeft < 0 || o.secsLeft > 120) return;
            p = Buffer.from(JSON.stringify({ type: 'afk_warn', secsLeft: o.secsLeft }));
          } else if (t === 'kick') {
            if (role !== 'host') return;
            const reason = o.reason === 'afk' ? 'afk' : 'host';
            const target = other();
            if (target) {
              // Only a manual host kick bans the visitor id; AFK kicks must not lock the partner out.
              if (reason !== 'afk' && target.cid) {
                if (room.banned.size >= MAX_BANNED && !room.banned.has(target.cid)) room.banned.delete(room.banned.values().next().value);
                room.banned.add(target.cid);
              }
              target.json({ type: 'kicked', reason });
              leavePeer(target, target.role);
              target.close(4003, reason === 'afk' ? 'kicked_afk' : 'kicked');
            }
            return;
          } else if (t === 'host_end') {
            if (role !== 'host') return;
            // Host ends the session explicitly: room stops being listed, game state and bans are dropped.
            room.lobby.isPublic = false;
            room.lobby.peerReady = false;
            room.level = '';
            room.levelEpoch = 0;
            room.banned.clear();
            room.updatedAt = Date.now();
            const target = other();
            if (target) {
              target.json({ type: 'host_ended' });
              target._left = true; // proactive leave: no peer_left when its socket closes
              if (room.peers.get(target.role) === target) room.peers.delete(target.role);
              target.close(4006, 'host_ended');
            }
            say(`${id}: host ended session`);
            return;
          } else {
            return;
          }
        }
      } else if (op === 2 && p.length > 8192) return;
      const target = other();
      if (!target) return;
      const impaired = !impairRoom || id === impairRoom;
      if (impaired && (op === 1 || op === 2) && dropPct && Math.random() * 100 < dropPct) { impairStats.dropped++; return; }
      const jitter = impaired && jitterMs ? (Math.random() * 2 - 1) * jitterMs : 0;
      const due = Math.max(forwardAt, Date.now() + Math.max(0, impaired ? delayMs + jitter : 0));
      forwardAt = due;
      const deliver = () => { if (target.alive && target.send(op, p)) impairStats.forwarded++; };
      if (due <= Date.now()) deliver();
      else { impairStats.delayed++; setTimeout(deliver, due - Date.now()).unref?.(); }
    };
    sock.on('data', d => me.feed(d, onMsg));
    if (head?.length) me.feed(head, onMsg);

    const leave = () => {
      if (left) return;
      left = true;
      leavePeer(me, role);
    };
    sock.on('close', leave); sock.on('error', leave);
  });

  const beat = setInterval(() => {
    for (const r of rooms.values())
      for (const p of r.peers.values()) {
        if (!p.alive) { p.sock.destroy(); continue; }
        p.alive = false; p.send(9, Buffer.alloc(0));
      }
  }, 15000);
  beat.unref?.();
  server.on('close', () => { clearInterval(beat); for (const s of sockets) s.destroy(); });
  server.cutRoom = (id, durationMs = 5000) => {
    cutUntil.set(id, Date.now() + durationMs);
    for (const peer of rooms.get(id)?.peers.values() || []) peer.sock.destroy();
  };
  server.impairStats = impairStats;
  return new Promise(r => server.listen(port, '0.0.0.0', () => { say(`listening on :${port}`); r(server); }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(3), option = name => {
    const i = args.indexOf(name);
    return i < 0 ? 0 : Number(args[i + 1]);
  };
  await startRelay(Number(process.argv[2] || 5189), {
    delayMs: option('--delay'), jitterMs: option('--jitter'), dropPct: option('--drop'),
  });
}
