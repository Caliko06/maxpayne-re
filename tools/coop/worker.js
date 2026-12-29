// Cloudflare Worker + Durable Objects for online co-op rooms and public lobby directory.
// Exact protocol parity with tools/coop_relay.mjs (verified mechanically by tools/check_coop.mjs).
// Routes (under existing maxpayne.cc/ws/*):
//   GET  /health       -> { ok: true }
//   GET  /ws/lobbies   -> { ok: true, lobbies: [...], online } (public 1/2 rooms from singleton CoopDirectory DO)
//                        ?p=<random page id> marks that page as online; online = pages seen in the last 150 s
//   WS   /ws/<room>    -> CoopRoom DO (two-player room, hibernation-safe)
const HEARTBEAT_ALARM_MS = 15000;
const STALE_SOCKET_MS = 30000;
const LOBBY_TTL_MS = 45000;
const LOBBY_CACHE_MS = 2500;
const ONLINE_TTL_MS = 150000; // a visible page beats every 60 s (web/coop.js)
const ONLINE_FLUSH_MS = 5000;
const MAX_ONLINE = 5000;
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

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/health') return Response.json({ ok: true }, { headers: JSON_HDRS });
    if (url.pathname === '/ws/lobbies') {
      if (!env.LOBBIES) return Response.json({ ok: true, lobbies: [] }, { headers: JSON_HDRS });
      return env.LOBBIES.get(env.LOBBIES.idFromName('global')).fetch(req);
    }
    const m = /^\/ws\/([\w-]{1,64})$/.exec(url.pathname);
    if (!m || m[1].toLowerCase() === 'lobbies') return new Response('coop relay: /ws/<room> or /ws/lobbies\n', { status: 404 });
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('expected a websocket', { status: 426 });
    return env.COOP.get(env.COOP.idFromName(m[1])).fetch(req);
  },
};

export class CoopDirectory {
  constructor(ctx) {
    this.ctx = ctx;
    this._cache = null;
    this._cacheAt = -Infinity;
    this._seen = null; // page id -> last beat; one storage key holds it across a hibernation
    this._flush = 0;
  }

  async presence(id, now) {
    if (!this._seen) {
      const saved = await this.ctx.storage.get('online');
      this._seen ||= new Map(Array.isArray(saved) ? saved : []); // another request may have loaded it during the await
    }
    for (const [k, at] of this._seen) if (now - at > ONLINE_TTL_MS) this._seen.delete(k);
    if (/^[\w-]{8,32}$/.test(id) && (this._seen.has(id) || this._seen.size < MAX_ONLINE)) {
      this._seen.set(id, now);
      // One write per 5 s however many pages beat; the pending timer also keeps the object awake until it is written.
      this._flush ||= setTimeout(() => {
        this._flush = 0;
        this.ctx.storage.put('online', [...this._seen]).catch?.(() => {});
      }, ONLINE_FLUSH_MS);
    }
    return this._seen.size;
  }

  async fetch(req) {
    const url = new URL(req.url);
    const now = Date.now();
    if (req.method === 'PUT' && url.pathname === '/internal/upsert') {
      let o = null;
      try { o = await req.json(); } catch { return new Response('bad json', { status: 400 }); }
      if (!o || typeof o.room !== 'string' || !/^[\w-]{1,64}$/.test(o.room)) return new Response('bad room', { status: 400 });
      const entry = {
        room: o.room,
        level: typeof o.level === 'string' && /^\w{0,31}$/.test(o.level) ? o.level : '',
        diff: Number.isInteger(o.diff) && o.diff >= -1 ? o.diff : -1,
        afkKick: !!o.afkKick,
        shareCheats: !!o.shareCheats,
        peers: Number.isInteger(o.peers) ? o.peers : 1,
        inGame: !!o.inGame,
        quick: !!o.quick,
        updatedAt: now,
      };
      const seq = Number.isInteger(o.seq) ? o.seq : 0;
      const key = 'room:' + entry.room;
      const prev = await this.ctx.storage.get(key);
      if (prev && typeof prev.seq === 'number' && seq && seq < prev.seq) return Response.json({ ok: true, stale: true }, { headers: JSON_HDRS });
      entry.since = prev && !prev.removed && prev.since ? prev.since : now; // how long this room has been waiting
      entry.seq = seq || ((prev?.seq || 0) + 1);
      await this.ctx.storage.put(key, entry);
      this._cache = null;
      this._cacheAt = -Infinity;
      return Response.json({ ok: true }, { headers: JSON_HDRS });
    }
    if (req.method === 'DELETE' && url.pathname === '/internal/remove') {
      const room = url.searchParams.get('room') || '';
      const seq = Number(url.searchParams.get('seq')) || 0;
      if (/^[\w-]{1,64}$/.test(room)) {
        const key = 'room:' + room;
        const prev = seq ? await this.ctx.storage.get(key) : null;
        if (!prev || !prev.seq || seq >= prev.seq) {
          // Keep a short-lived tombstone with seq so an out-of-order PUT(seq < N) cannot resurrect a closed/full room.
          await this.ctx.storage.put(key, { removed: true, seq: seq || ((prev?.seq || 0) + 1), updatedAt: now });
          this._cache = null;
          this._cacheAt = -Infinity;
        }
      }
      return Response.json({ ok: true }, { headers: JSON_HDRS });
    }
    if (req.method === 'GET') {
      const online = await this.presence(url.searchParams.get('p') || '', now);
      if (this._cache && now >= this._cacheAt && now - this._cacheAt < LOBBY_CACHE_MS) {
        return Response.json({ ...this._cache, online }, { headers: JSON_HDRS });
      }
      const entries = await this.ctx.storage.list({ prefix: 'room:' });
      const lobbies = [];
      const expired = [];
      for (const [k, v] of entries) {
        if (!v || typeof v.updatedAt !== 'number' || now - v.updatedAt > LOBBY_TTL_MS) {
          expired.push(k);
        } else if (!v.removed && v.peers === 1) {
          lobbies.push(v);
        }
      }
      // Cloudflare DO storage.delete(keys[]) enforces a 128-key limit per call: chunk to prevent permanent 500s.
      for (let i = 0; i < expired.length; i += 128) {
        try { await this.ctx.storage.delete(expired.slice(i, i + 128)); } catch { /* best-effort purge */ }
      }
      lobbies.sort((a, b) => b.updatedAt - a.updatedAt);
      const body = { ok: true, lobbies: lobbies.slice(0, 24) };
      this._cache = body;
      this._cacheAt = now;
      return Response.json({ ...body, online }, { headers: JSON_HDRS });
    }
    return new Response('method not allowed', { status: 405 });
  }
}

export class CoopRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  admittedPeers(exclude = null) {
    return this.ctx.getWebSockets().filter(ws => {
      if (ws === exclude || ws.readyState !== 1) return false;
      const m = this.meta(ws);
      return m?.admitted === true && !m.left;
    });
  }
  meta(ws) { return ws.deserializeAttachment() || null; }
  other(ws) { return this.admittedPeers(ws)[0] || null; }
  json(ws, o) { try { ws.send(JSON.stringify(o)); } catch { /* closing */ } }

  async getLobby() {
    const raw = await this.ctx.storage.get('lobby');
    return raw ? { ...DEFAULT_LOBBY(), ...raw } : DEFAULT_LOBBY();
  }

  async syncDirectory(room, liveOverride = null) {
    if (!this.env?.LOBBIES || !room) return;
    const live = liveOverride || this.admittedPeers();
    const hasHost = live.some(p => this.meta(p)?.role === 'host');
    const lobby = await this.getLobby();
    const seq = ((await this.ctx.storage.get('dirSeq')) || 0) + 1;
    await this.ctx.storage.put('dirSeq', seq);
    const stub = this.env.LOBBIES.get(this.env.LOBBIES.idFromName('global'));
    try {
      if (lobby.isPublic && hasHost && live.length === 1) {
        const level = (await this.ctx.storage.get('level')) || '';
        await stub.fetch('https://lobbies/internal/upsert', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            room,
            seq,
            level,
            diff: lobby.diff,
            afkKick: lobby.afkKick,
            shareCheats: lobby.shareCheats,
            peers: live.length,
            inGame: !!level,
            quick: !!lobby.quick,
          }),
        });
      } else {
        await stub.fetch(`https://lobbies/internal/remove?room=${encodeURIComponent(room)}&seq=${seq}`, { method: 'DELETE' });
      }
    } catch { /* directory update is best-effort */ }
  }

  async scheduleAlarm(now = Date.now()) {
    if (this.admittedPeers().length > 0 && typeof this.ctx.storage.setAlarm === 'function') {
      await this.ctx.storage.setAlarm(now + HEARTBEAT_ALARM_MS);
    }
  }

  async evictStale(now = Date.now()) {
    for (const ws of this.ctx.getWebSockets()) {
      const m = this.meta(ws);
      if (!m?.admitted || m.left) continue;
      const lastSeen = typeof m.lastSeen === 'number' ? m.lastSeen : 0;
      if (now - lastSeen > STALE_SOCKET_MS) {
        await this.leave(ws);
        try { ws.close(1001, 'heartbeat timeout'); } catch { /* already closed */ }
      }
    }
  }

  async fetch(req) {
    const url = new URL(req.url), room = /^\/ws\/([\w-]{1,64})$/.exec(url.pathname)[1];
    const now = Date.now();
    // Evict dead silent sockets before admitting a joiner so a strict client never enters a zombie host's room.
    await this.evictStale(now);
    const pair = new WebSocketPair(), [client, server] = Object.values(pair);
    const live = this.admittedPeers(), taken = new Set(live.map(p => this.meta(p)?.role));
    this.ctx.acceptWebSocket(server);

    if (live.length >= 2) {
      server.serializeAttachment({ admitted: false, left: true, room });
      this.json(server, { type: 'full', room });
      server.close(4001, 'room full');
      return new Response(null, { status: 101, webSocket: client });
    }
    const want = url.searchParams.get('role');
    const rawCid = url.searchParams.get('cid') || '';
    const cid = /^[\w-]{1,32}$/.test(rawCid) ? rawCid : '';
    let role;
    if (want === 'host' || want === 'client') {
      if (want === 'client' && !taken.has('host') && url.searchParams.get('strict') === '1') {
        server.serializeAttachment({ admitted: false, left: true, room });
        this.json(server, { type: 'no_host', room });
        server.close(4004, 'no host');
        return new Response(null, { status: 101, webSocket: client });
      }
      if (taken.has(want)) {
        server.serializeAttachment({ admitted: false, left: true, room });
        this.json(server, { type: 'role_taken', room, role: want });
        server.close(4002, 'role taken');
        return new Response(null, { status: 101, webSocket: client });
      }
      role = want;
    } else {
      role = taken.has('host') ? 'client' : 'host';
    }

    // Kick-banned visitor: admitted:false + left:true so leave() never emits peer_left to the host.
    if (role === 'client' && cid) {
      const banned = (await this.ctx.storage.get('banned')) || [];
      if (Array.isArray(banned) && banned.includes(cid)) {
        server.serializeAttachment({ admitted: false, left: true, room });
        this.json(server, { type: 'banned', room });
        server.close(4005, 'banned');
        return new Response(null, { status: 101, webSocket: client });
      }
    }

    let epoch = (await this.ctx.storage.get('epoch')) || 0;
    let level = (await this.ctx.storage.get('level')) || '';
    let levelEpoch = (await this.ctx.storage.get('levelEpoch')) || 0;
    let lobby = await this.getLobby();
    if (role === 'host') {
      epoch += 1;
      level = '';
      levelEpoch = 0;
      lobby = DEFAULT_LOBBY();
      await this.ctx.storage.put('epoch', epoch);
      await this.ctx.storage.put('room', room);
      await this.ctx.storage.put('lobby', lobby);
      await this.ctx.storage.delete('level');
      await this.ctx.storage.delete('levelEpoch');
      await this.ctx.storage.delete('banned'); // a new host starts a new epoch: previous kick-bans do not follow it
    } else {
      lobby.peerReady = false;
      await this.ctx.storage.put('lobby', lobby);
    }
    server.serializeAttachment({ admitted: true, left: false, role, room, epoch, cid, lastSeen: now });
    this.json(server, { type: 'welcome', role, room, epoch, peers: live.length + 1, level, levelEpoch, lobby });
    for (const p of live) this.json(p, { type: 'peer_joined', role, epoch });
    await this.syncDirectory(room, [...live, server]);
    await this.scheduleAlarm(now);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, msg) {
    const m = this.meta(ws);
    if (!m?.admitted || m.left) return;
    ws.serializeAttachment({ ...m, lastSeen: Date.now() });
    if (typeof msg === 'string') {
      if (msg.length > MAX_RTC_TEXT) return;
      let o = null;
      try { o = JSON.parse(msg); } catch { return; }
      const t = o?.type;
      if (t === 'rtc_offer' || t === 'rtc_answer' || t === 'rtc_ice') {
        const epoch = (await this.ctx.storage.get('epoch')) || m.epoch || 0;
        let fwd = null;
        if (t === 'rtc_offer') {
          if (m.role !== 'host' || typeof o.sdp !== 'string' || !o.sdp.length || o.sdp.length > MAX_SDP) return;
          fwd = { type: 'rtc_offer', sdp: o.sdp, epoch };
        } else if (t === 'rtc_answer') {
          if (m.role !== 'client' || typeof o.sdp !== 'string' || !o.sdp.length || o.sdp.length > MAX_SDP) return;
          fwd = { type: 'rtc_answer', sdp: o.sdp, epoch };
        } else {
          if (!o.cand || typeof o.cand !== 'object' || typeof o.cand.candidate !== 'string' || o.cand.candidate.length > MAX_ICE) return;
          fwd = {
            type: 'rtc_ice',
            cand: {
              candidate: o.cand.candidate,
              sdpMid: typeof o.cand.sdpMid === 'string' ? o.cand.sdpMid.slice(0, 64) : null,
              sdpMLineIndex: Number.isInteger(o.cand.sdpMLineIndex) ? o.cand.sdpMLineIndex : null,
            },
            epoch,
          };
        }
        msg = JSON.stringify(fwd);
      } else {
        if (msg.length >= MAX_CTRL_TEXT) return;
        if (t === 'ping') { this.json(ws, { type: 'pong' }); return; }
        if (t === 'level') {
          if (m.role !== 'host' || typeof o.level !== 'string' || !/^\w{0,31}$/.test(o.level)) return;
          if (o.epoch !== undefined && (!Number.isInteger(o.epoch) || o.epoch < 0)) return;
          if (o.levelEpoch !== undefined && (!Number.isInteger(o.levelEpoch) || o.levelEpoch < 0)) return;
          if (o.diff !== undefined && (!Number.isInteger(o.diff) || o.diff < -1)) return;
          const lvEpoch = Number.isInteger(o.levelEpoch) && o.levelEpoch >= 0 ? o.levelEpoch : 0;
          if (o.level !== (await this.ctx.storage.get('level'))) await this.ctx.storage.put('level', o.level);
          if (lvEpoch !== ((await this.ctx.storage.get('levelEpoch')) || 0)) await this.ctx.storage.put('levelEpoch', lvEpoch);
          if (Number.isInteger(o.diff) && o.diff >= -1) {
            const lobby = await this.getLobby();
            if (lobby.diff !== o.diff) { lobby.diff = o.diff; await this.ctx.storage.put('lobby', lobby); }
          }
          await this.syncDirectory(m.room);
        } else if (t === 'lobby') {
          if (m.role !== 'host') return;
          const lobby = await this.getLobby();
          if (typeof o.isPublic === 'boolean') lobby.isPublic = o.isPublic;
          if (typeof o.quick === 'boolean') lobby.quick = o.quick;
          if (typeof o.afkKick === 'boolean') lobby.afkKick = o.afkKick;
          if (typeof o.shareCheats === 'boolean') lobby.shareCheats = o.shareCheats;
          if (Number.isInteger(o.hostCheats) && o.hostCheats >= 0 && o.hostCheats <= 31) lobby.hostCheats = o.hostCheats;
          if (Number.isInteger(o.diff) && o.diff >= -1) lobby.diff = o.diff;
          if (typeof o.level === 'string' && /^\w{0,31}$/.test(o.level)) await this.ctx.storage.put('level', o.level);
          await this.ctx.storage.put('lobby', lobby);
          await this.syncDirectory(m.room);
          msg = JSON.stringify({ type: 'lobby', isPublic: lobby.isPublic, afkKick: lobby.afkKick, shareCheats: lobby.shareCheats, hostCheats: lobby.hostCheats, diff: lobby.diff });
        } else if (t === 'ready') {
          if (m.role !== 'client' || typeof o.ready !== 'boolean') return;
          const lobby = await this.getLobby();
          lobby.peerReady = o.ready;
          await this.ctx.storage.put('lobby', lobby);
          msg = JSON.stringify({ type: 'ready', ready: o.ready });
        } else if (t === 'suggest') {
          if (m.role !== 'client' || typeof o.level !== 'string' || !/^\w{1,31}$/.test(o.level)) return;
          const lobby = await this.getLobby();
          lobby.peerReady = true;
          await this.ctx.storage.put('lobby', lobby);
          msg = JSON.stringify({ type: 'suggest', level: o.level });
        } else if (t === 'peer_cheats') {
          if (!Number.isInteger(o.mask) || o.mask < 0 || o.mask > 31) return;
          msg = JSON.stringify({ type: 'peer_cheats', mask: o.mask });
        } else if (t === 'active') {
          if (m.role !== 'client') return;
          msg = JSON.stringify({ type: 'active' });
        } else if (t === 'afk_warn') {
          if (m.role !== 'host' || !Number.isInteger(o.secsLeft) || o.secsLeft < 0 || o.secsLeft > 120) return;
          msg = JSON.stringify({ type: 'afk_warn', secsLeft: o.secsLeft });
        } else if (t === 'kick') {
          if (m.role !== 'host') return;
          const reason = o.reason === 'afk' ? 'afk' : 'host';
          const target = this.other(ws);
          if (target) {
            const tm = this.meta(target);
            // Only a manual host kick bans the visitor id; AFK kicks must not lock the partner out.
            if (reason !== 'afk' && tm && typeof tm.cid === 'string' && tm.cid) {
              const prev = (await this.ctx.storage.get('banned')) || [];
              const banned = Array.isArray(prev) ? prev.filter(c => typeof c === 'string') : [];
              if (!banned.includes(tm.cid)) {
                banned.push(tm.cid);
                while (banned.length > MAX_BANNED) banned.shift();
              }
              await this.ctx.storage.put('banned', banned); // persist before the peer leaves/closes
            }
            this.json(target, { type: 'kicked', reason });
            await this.leave(target);
            try { target.close(4003, reason === 'afk' ? 'kicked_afk' : 'kicked'); } catch { /* closing */ }
          }
          return;
        } else if (t === 'host_end') {
          if (m.role !== 'host') return;
          // Host ends the session explicitly: room stops being listed, game state and bans are dropped.
          const lobby = await this.getLobby();
          lobby.isPublic = false;
          lobby.peerReady = false;
          await this.ctx.storage.put('lobby', lobby);
          await this.ctx.storage.delete('level');
          await this.ctx.storage.delete('levelEpoch');
          await this.ctx.storage.delete('banned');
          const target = this.other(ws);
          if (target) {
            const tm = this.meta(target) || {};
            this.json(target, { type: 'host_ended' });
            target.serializeAttachment({ ...tm, left: true }); // proactive leave: no peer_left on close
            try { target.close(4006, 'host_ended'); } catch { /* closing */ }
          }
          await this.syncDirectory(m.room, [ws]);
          return;
        } else {
          return;
        }
      }
    } else if (msg.byteLength > 8192) return;
    try { this.other(ws)?.send(msg); } catch { /* peer closing */ }
  }

  async webSocketClose(ws, code) {
    await this.leave(ws);
    try { ws.close(code || 1000, 'bye'); } catch { /* already closed */ }
  }

  async webSocketError(ws) { await this.leave(ws); }

  async alarm() {
    const now = Date.now();
    let room = (await this.ctx.storage.get('room')) || '';
    for (const ws of this.ctx.getWebSockets()) {
      const m = this.meta(ws);
      if (!m?.admitted || m.left) continue;
      if (!room && m.room) room = m.room;
    }
    await this.evictStale(now);
    if (room) {
      const live = this.admittedPeers();
      const freshHost = live.some(p => {
        const pm = this.meta(p);
        return pm?.role === 'host' && typeof pm.lastSeen === 'number' && now - pm.lastSeen <= HEARTBEAT_ALARM_MS + 5000;
      });
      if (freshHost || live.length !== 1) await this.syncDirectory(room, live);
    }
    await this.scheduleAlarm(now);
  }

  async leave(ws) {
    const m = this.meta(ws);
    if (!m?.admitted || m.left) return;
    ws.serializeAttachment({ ...m, left: true });
    const epoch = (await this.ctx.storage.get('epoch')) || m.epoch || 0;
    const lobby = await this.getLobby();
    if (m.role === 'host') {
      await this.ctx.storage.delete('level');
      await this.ctx.storage.delete('levelEpoch');
      lobby.isPublic = false;
      lobby.peerReady = false;
      await this.ctx.storage.put('lobby', lobby);
    } else {
      lobby.peerReady = false;
      await this.ctx.storage.put('lobby', lobby);
    }
    const rest = this.admittedPeers(ws);
    for (const p of rest) this.json(p, { type: 'peer_left', role: m.role, epoch });
    if (!rest.length) {
      await this.ctx.storage.delete('level');
      await this.ctx.storage.delete('levelEpoch');
      await this.ctx.storage.delete('banned'); // empty room: bans do not survive it
    }
    await this.syncDirectory(m.room, rest);
  }
}
