#!/usr/bin/env node
// Mechanical contract + adversarial protocol/seqlock suite for online co-op (zero browser, <3s).
// Verifies:
//  1. Exact C <-> JS CoopBox v3 ABI parity (compiles real C offsetof probe from host/coop.c).
//  2. Build/HTML/dispatch wiring and the damage MID_HOOKS (0x695eb0/0x695fb0) that replaced the 0x7097d0 intercept.
//  3. Live Node relay (tools/coop_relay.mjs) <-> Durable Object (tools/coop/worker.js) protocol parity & edge cases.
//  4. Live web/coop.js seqlock safety, burst event-ring preservation, chapter follow()/retry, and HUD honesty.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { setTimeout as sleep } from 'node:timers/promises';
const execFileP = promisify(execFile);
import { startRelay } from './coop_relay.mjs';
import { CoopRoom, CoopDirectory } from './coop/worker.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const coopC = readFileSync(join(ROOT, 'host/coop.c'), 'utf8');
const cheatsC = readFileSync(join(ROOT, 'host/cheats.c'), 'utf8');
const coopJS = readFileSync(join(ROOT, 'web/coop.js'), 'utf8');
const indexHTML = readFileSync(join(ROOT, 'web/index.html'), 'utf8');
const buildPy = readFileSync(join(ROOT, 'tools/recomp/build.py'), 'utf8');
const dispatchC = readFileSync(join(ROOT, 'host/dispatch.c'), 'utf8');

let PARSED_MB = null;
let PARSED_MCMD = null;

// ---- 1. C <-> JS ABI parity via real C compilation ------------------------------------------------------------------
const isFile = f => { try { return statSync(f).isFile(); } catch { return false; } };
// The compiler that `cc` runs: its path plus size/mtime stamps (on macOS /usr/bin/cc is an xcrun shim, so the active developer
// dir's clang too). File stats only: `cc --version` costs ~0.4 s through the shim.
function ccIdentity() {
  const stamp = f => { try { const st = statSync(f); return `${realpathSync(f)}:${st.size}:${st.mtimeMs}`; } catch { return `${f}:-`; } };
  const id = [process.platform, process.arch, process.env.CC || '', process.env.DEVELOPER_DIR || '', process.env.SDKROOT || ''];
  const cc = (process.env.PATH || '').split(delimiter).map(d => join(d, 'cc')).find(isFile);
  id.push(cc ? stamp(cc) : 'cc:none');
  if (process.platform === 'darwin') {
    let dev = process.env.DEVELOPER_DIR || '/Library/Developer/CommandLineTools';
    try { dev = realpathSync('/var/db/xcode_select_link'); } catch {}
    id.push(stamp(join(dev, 'usr/bin/clang')), stamp(join(dev, 'Toolchains/XcodeDefault.xctoolchain/usr/bin/clang')));
  }
  return id.join('|');
}

// The probe's output is a pure function of its source (the structs extracted from host/coop.c) and the compiler: keep it in
// os.tmpdir() keyed by the SHA-256 of both, so an unchanged layout skips cc and any struct edit compiles real C again.
async function probeCAbi(probeSrc) {
  const key = createHash('sha256').update(probeSrc).update('\0').update(ccIdentity()).digest('hex');
  const dir = join(tmpdir(), 'mp-coop-abi-cache'), hit = join(dir, `${key}.json`);
  try {
    const cAbi = JSON.parse(readFileSync(hit, 'utf8'));
    if (cAbi && typeof cAbi.O === 'object' && Number.isInteger(cAbi.boxSize)) return { cAbi, cached: true };
  } catch {}
  const tmp = mkdtempSync(join(tmpdir(), 'mp-coop-abi-'));
  try {
    const src = join(tmp, 'probe.c'), bin = join(tmp, 'probe');
    writeFileSync(src, probeSrc);
    await execFileP('cc', ['-std=c11', '-O0', src, '-o', bin]);
    const { stdout } = await execFileP(bin, { encoding: 'utf8' });
    const cAbi = JSON.parse(stdout);
    try {   // one entry: write it whole, then drop every other key so the cache never grows
      mkdirSync(dir, { recursive: true });
      const part = join(dir, `${key}.${process.pid}.part`);
      writeFileSync(part, stdout);
      renameSync(part, hit);
      for (const f of readdirSync(dir)) if (f !== `${key}.json` && f.endsWith('.json')) rmSync(join(dir, f), { force: true });
    } catch {}   // a run beside this one pruned the dir: the next run compiles again
    return { cAbi, cached: false };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function checkAbi() {
  const mDef = coopC.match(/(#define COOP_MAGIC[\s\S]*?#define COOP_MAX_EVTS[^\n]*)/);
  const mStructs = coopC.match(/(typedef struct \{\s*uint32_t id;[\s\S]*?\} CoopBox;)/);
  assert(mDef && mStructs, 'could not extract CoopBox structs from host/coop.c');
  const probe = probeCAbi(`
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
${mDef[1]}
${mStructs[1]}
int main(void) {
  printf("{\\n");
  printf("  \\"magic\\": %u, \\"ver\\": %u, \\"maxEn\\": %u, \\"maxEvts\\": %u,\\n", COOP_MAGIC, COOP_VERSION, COOP_MAX_ENEMIES, COOP_MAX_EVTS);
  printf("  \\"enSize\\": %zu, \\"evtSize\\": %zu, \\"boxSize\\": %zu,\\n", sizeof(CoopEnemy), sizeof(CoopEvent), sizeof(CoopBox));
  printf("  \\"O\\": {");
  printf("\\"magic\\":%zu,\\"ver\\":%zu,\\"role\\":%zu,\\"conn\\":%zu,\\"session\\":%zu,\\"txSeq\\":%zu,\\"rxSeq\\":%zu,",
    offsetof(CoopBox,magic), offsetof(CoopBox,version), offsetof(CoopBox,role), offsetof(CoopBox,connected),
    offsetof(CoopBox,session_id), offsetof(CoopBox,tx_seq), offsetof(CoopBox,rx_seq));
  printf("\\"tx\\":%zu,\\"txFlags\\":%zu,\\"txState\\":%zu,\\"p1\\":%zu,\\"p1Hp\\":%zu,\\"enCount\\":%zu,\\"en\\":%zu,\\"level\\":%zu,\\"txEvts\\":%zu,\\"stat\\":%zu,",
    offsetof(CoopBox,frame), offsetof(CoopBox,flags), offsetof(CoopBox,state), offsetof(CoopBox,p1_pos),
    offsetof(CoopBox,p1_hp), offsetof(CoopBox,enemy_count), offsetof(CoopBox,tx_en), offsetof(CoopBox,level),
    offsetof(CoopBox,tx_evts), offsetof(CoopBox,stat_p2_ptr));
  printf("\\"rxSession\\":%zu,\\"rxFlags\\":%zu,\\"rxBt\\":%zu,\\"rxPeer\\":%zu,\\"rxEnCount\\":%zu,\\"rxEn\\":%zu,\\"rxLevel\\":%zu,\\"rxEvts\\":%zu,\\"p1Presence\\":%zu,\\"p1Difficulty\\":%zu,\\"peerPresence\\":%zu,\\"peerDifficulty\\":%zu,\\"boxSize\\":%zu},\\n",
    offsetof(CoopBox,rx_session), offsetof(CoopBox,rx_flags), offsetof(CoopBox,rx_bt_scale), offsetof(CoopBox,peer_pos),
    offsetof(CoopBox,rx_en_count), offsetof(CoopBox,rx_en), offsetof(CoopBox,rx_level), offsetof(CoopBox,rx_evts), offsetof(CoopBox,p1_presence), offsetof(CoopBox,p1_difficulty), offsetof(CoopBox,peer_presence), offsetof(CoopBox,peer_difficulty), sizeof(CoopBox));
  printf("  \\"txCore\\": %zu, \\"player\\": %zu, \\"statSize\\": %zu\\n",
    offsetof(CoopBox,tx_en) - offsetof(CoopBox,frame),
    offsetof(CoopBox,enemy_count) - offsetof(CoopBox,p1_pos),
    offsetof(CoopBox,rx_session) - offsetof(CoopBox,stat_p2_ptr));
  printf("}\\n");
  return 0;
}
`);
  // The JS/cheats.c half needs no compiler: it runs (and sets PARSED_MB for the harness) while cc works.
  // Verify EVT_* enum values in host/coop.c are unique positive integers (prevents silent collision when adding events).
  const mEvt = coopC.match(/enum\s*\{\s*(EVT_[^}]+)\}/);
  assert(mEvt, 'could not find EVT_* enum in host/coop.c');
  const evtVals = new Map();
  for (const [, name, val] of mEvt[1].matchAll(/(EVT_\w+)\s*=\s*(\d+)u?/g)) {
    const n = Number(val);
    assert(n > 0 && !evtVals.has(n), `duplicate or non-positive event kind ${name}=${n}`);
    evtVals.set(n, name);
  }
  assert(evtVals.size >= 3, 'expected at least 3 EVT_* kinds in host/coop.c');
  // Verify MenuBridge v3 full C <-> JS parity (all 26 struct offsets and all 11 MCMD values).
  const mbC = new Map();
  for (const m of cheatsC.matchAll(/offsetof\(MenuBridge,\s*(\w+)\)\s*==\s*(\d+)/g)) mbC.set(m[1], Number(m[2]));
  assert(/sizeof\(MenuBridge\)\s*==\s*1500/.test(cheatsC), 'host/cheats.c missing sizeof(MenuBridge) == 1500');
  const mMb = coopJS.match(/const MB_MAGIC =[\s\S]*?const MCMD = \{[\s\S]*?\};/);
  assert(mMb, 'could not extract MB / MCMD constants from web/coop.js');
  const jsMbMod = JSON.parse(vm.runInNewContext(`${mMb[0]}; JSON.stringify({ MB_MAGIC, MB_VER, MB, MCMD })`));
  assert.equal(jsMbMod.MB_MAGIC, 0x554E454D, 'MB_MAGIC mismatch');
  assert.equal(jsMbMod.MB_VER, 3, 'MB_VER mismatch');
  assert.equal(jsMbMod.MB.size, 1500, 'web/coop.js MB.size mismatch');
  const mbMap = {
    magic: 'magic', version: 'ver', ui_gen: 'uiGen', cmd_head: 'cmdHead', cmd_tail: 'cmdTail', subs: 'subs',
    role: 'role', peer_connected: 'peerConn', peer_ready: 'peerReady', local_ready: 'localReady',
    is_public: 'isPublic', afk_kick: 'afkKick', share_cheats: 'shareCheats', cheats_mask: 'cheatsMask',
    effective_cheats: 'effectiveCheats', lobby_count: 'lobbyCount', cmd_type: 'cmdType', cmd_arg: 'cmdArg',
    lobby_enabled: 'lobbyEnabled', status_text: 'statusText', action_text: 'actionText',
    lobby_text: 'lobbyText', status_tip: 'statusTip', action_tip: 'actionTip',
    chapter_tip: 'chapterTip', lobby_tip: 'lobbyTip', online: 'online',
  };
  assert.equal(mbC.size, Object.keys(mbMap).length, `host/cheats.c MenuBridge offset count mismatch (${mbC.size} vs ${Object.keys(mbMap).length})`);
  assert.equal(Object.keys(jsMbMod.MB).length, Object.keys(mbMap).length + 1, `web/coop.js MB key count mismatch (${Object.keys(jsMbMod.MB).length} vs ${Object.keys(mbMap).length + 1})`);
  for (const [cKey, jsKey] of Object.entries(mbMap)) {
    assert(mbC.has(cKey), `host/cheats.c missing offsetof(MenuBridge, ${cKey})`);
    assert(jsKey in jsMbMod.MB, `web/coop.js MB missing ${jsKey}`);
    assert.equal(jsMbMod.MB[jsKey], mbC.get(cKey), `MenuBridge offset mismatch: C ${cKey}=${mbC.get(cKey)} vs JS ${jsKey}=${jsMbMod.MB[jsKey]}`);
  }
  const mCmdEnum = cheatsC.match(/enum\s*\{\s*(MCMD_NONE[\s\S]*?)\};/);
  assert(mCmdEnum, 'could not find MCMD_* enum in host/cheats.c');
  const cMcmd = {};
  for (const [, name, val] of mCmdEnum[1].matchAll(/(MCMD_\w+)\s*=\s*(\d+)/g)) {
    const n = Number(val);
    if (name === 'MCMD_NONE' && n === 0) continue;
    cMcmd[name.slice(5)] = n;
  }
  assert.equal(Object.keys(cMcmd).length, 12, `expected 12 MCMD_* entries in host/cheats.c, got ${Object.keys(cMcmd).length}`);
  assert.deepEqual(jsMbMod.MCMD, cMcmd, 'MCMD enum mismatch between host/cheats.c and web/coop.js');
  PARSED_MB = jsMbMod.MB;
  PARSED_MCMD = jsMbMod.MCMD;
  const { cAbi, cached } = await probe;
  const mJs = coopJS.match(/const MAGIC =[\s\S]*?const COOP_F_MASK = [^;]+;/);
  assert(mJs, 'could not extract layout constants from web/coop.js');
  const jsAbi = JSON.parse(vm.runInNewContext(`${mJs[0]}; JSON.stringify({ MAGIC, VERSION, O, TX_CORE, PLAYER, EN, MAXEN, EVT, MAXEVTS, EVTS_BYTES, HDR, P_TX, P_LEVEL, P_EVTS, P_EN, COOP_F_MASK })`));
  assert.equal(jsAbi.MAGIC, cAbi.magic, 'MAGIC mismatch');
  assert.equal(jsAbi.VERSION, cAbi.ver, 'VERSION mismatch');
  assert.equal(jsAbi.EN, cAbi.enSize, 'CoopEnemy size mismatch');
  assert.equal(jsAbi.EVT, cAbi.evtSize, 'CoopEvent size mismatch');
  assert.equal(jsAbi.MAXEN, cAbi.maxEn, 'MAXEN mismatch');
  assert.equal(jsAbi.MAXEVTS, cAbi.maxEvts, 'MAXEVTS mismatch');
  assert.equal(jsAbi.COOP_F_MASK, 31, 'COOP_F_DOWNED must survive relay packet masking');
  assert.equal(jsAbi.TX_CORE, cAbi.txCore, 'TX_CORE size mismatch');
  assert.equal(jsAbi.PLAYER, cAbi.player, 'PLAYER size mismatch');
  assert.equal(cAbi.statSize, 40, 'stat block size must stay 40 bytes');
  assert.deepEqual(jsAbi.O, cAbi.O, 'CoopBox O offset map mismatch between host/coop.c and web/coop.js');
  assert.equal(jsAbi.P_LEVEL, jsAbi.P_TX + jsAbi.TX_CORE, 'P_LEVEL packet offset mismatch');
  assert.equal(jsAbi.P_EVTS, jsAbi.P_LEVEL + 32, 'P_EVTS packet offset mismatch');
  assert.equal(jsAbi.P_EN, jsAbi.P_EVTS + jsAbi.EVTS_BYTES, 'P_EN packet offset mismatch');
  console.log(`PASS abi: CoopBox v${cAbi.ver} (${cAbi.boxSize} B, ${Object.keys(cAbi.O).length} offsets) + MenuBridge v3 (1500 B, ${mbC.size}/${Object.keys(mbMap).length} offsets, ${Object.keys(cMcmd).length}/${Object.keys(cMcmd).length} MCMD exact C<->JS match), ${evtVals.size} unique EVT_* kinds (C probe ${cached ? 'cached' : 'compiled'})`);
}

// ---- 2. Wiring & damage hooks -------------------------------------------------------------
function checkWiring() {
  const ffwdIdx = indexHTML.indexOf('ffwd.js'), coopIdx = indexHTML.indexOf('coop.js');
  assert(ffwdIdx > 0 && coopIdx > ffwdIdx, 'web/index.html must load coop.js after ffwd.js');
  assert(buildPy.includes('"host/coop_revive.c"'), 'tools/recomp/build.py HOST must include host/coop_revive.c');
  assert(buildPy.includes('"host/coop.c"') && buildPy.includes('"host/coop_presence.c"'), 'build.py HOST missing co-op sources');
  assert(coopC.includes('call(c, 0x4cea50') && coopC.includes('coop_presence_apply(c, p2, rx.peer_weapon'), 'presence input/weapon hook missing');
  assert(buildPy.includes('_rn_coop_box'), 'tools/recomp/build.py EXPORTED_FUNCTIONS must include _rn_coop_box');
  const patchesPy = readFileSync(join(ROOT, 'tools/recomp/patches.py'), 'utf8');
  for (const [addr, fn] of [['0x695eb0', 'coop_hit_begin'], ['0x695fac', 'coop_hit_end'], ['0x695fb0', 'coop_dmg_begin'], ['0x69625b', 'coop_dmg_commit'], ['0x69627e', 'coop_dmg_end']])
    assert(new RegExp(`${addr}:\\s*"${fn}"`).test(patchesPy), `tools/recomp/patches.py MID_HOOKS must hook ${addr} -> ${fn} (co-op damage choke point)`);
  assert(!dispatchC.includes('0x7097d0') && !coopC.includes('f_7097d0'), 'the 0x7097d0 projectile intercept was replaced by the 0x695eb0/0x695fb0 hooks; do not bring it back');
  assert(buildPy.includes('"host/coop_dmg.c"'), 'build.py HOST must include host/coop_dmg.c');
  assert(!/call\s*\(\s*c\s*,\s*0x4f1eb0\s*,\s*ai\s*,/.test(coopC), 'host/coop.c must pass ai + 0x157 (MT) to 0x4f1eb0, never bare ai');
  assert(!/stf\s*\(\s*c\s*,\s*p2\s*\+\s*0x76\s*,\s*-500/.test(coopC), 'host/coop.c must not write p2+0x76 = -500 (pulses GM+0xb4=2 loading screen loop)');
  console.log('PASS wiring: index.html + build.py + damage MID_HOOKS in patches.py + no 0x7097d0 intercept + safe retarget/park');
}

// ---- 3. Node Relay <-> Cloudflare Durable Object protocol parity ----------------------------------------------------
// One relay per room scenario, run side by side: rooms never interact, and a lane's own relay keeps its /ws/lobbies and
// socket counts exact. Returns the lane's clean-shutdown time.
async function relayLane(run) {
  const server = await startRelay(0, { quiet: true });
  const port = server.address().port;
  // No fixed sleeps: every wait ends on the event it waits for (a frame, a close, a pong) or fails after 1.5 s.
  let upgraded = 0;   // relay-side WebSocket sockets not yet closed
  server.on('upgrade', (req, sock) => { upgraded++; sock.once('close', () => { upgraded--; }); });
  const socks = [];
  const open = (room, role = '', cid = '') => new Promise((ok, bad) => {
    const p = new URLSearchParams();
    if (role) p.set('role', role);
    if (cid) p.set('cid', cid);
    const u = `ws://127.0.0.1:${port}/ws/${room}${p.size ? `?${p}` : ''}`;
    const ws = new WebSocket(u);
    ws.binaryType = 'arraybuffer';
    ws.msgs = [];
    ws.waits = new Set();
    ws.pongs = [];   // resolvers of settled()'s own pings: their pongs never reach msgs, so leak checks still see every other one
    ws.closed = new Promise(res => ws.addEventListener('close', e => res({ code: e.code, reason: e.reason })));
    ws.onmessage = e => {
      const m = typeof e.data === 'string' ? JSON.parse(e.data) : new Uint8Array(e.data);
      if (m.type === 'pong' && ws.pongs.length) return ws.pongs.shift()();
      ws.msgs.push(m);
      for (const w of ws.waits) w(m);
    };
    ws.onopen = () => ok(ws);
    ws.onerror = () => {};
    socks.push(ws);
  });
  const waitMsg = (ws, pred, ms = 1500) => {
    const hit = ws.msgs.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((ok, bad) => {
      const w = m => { if (pred(m)) { clearTimeout(t); ws.waits.delete(w); ok(m); } };
      const t = setTimeout(() => { ws.waits.delete(w); bad(new Error(`timeout waiting for msg; got ${JSON.stringify(ws.msgs)}`)); }, ms);
      ws.waits.add(w);
    });
  };
  // Proof that a frame did NOT arrive, without sleeping. At delay 0 the relay forwards inside the handler of the frame that
  // caused it, so a ping's pong on each sender means the relay handled all it sent before, and a second ping's pong on each
  // observer arrives after everything the relay queued to it before (delivered). settled() also waits until the relay holds
  // no socket for a client that saw its close, so every teardown handler (peer_left, lobby updates) ran too. A refused socket
  // lingers ~200 ms there (coop_relay.mjs close(): undici never ends its side, the relay's destroy timer does): only leak
  // checks after a close pay that.
  const ping = ws => ws.readyState !== 1 ? null : new Promise(r => { ws.pongs.push(r); ws.send('{"type":"ping"}'); ws.closed.then(r); });
  const delivered = async (...obs) => {
    await Promise.all(obs.map(ping));
    await Promise.all(obs.map(ping));
  };
  const settled = async (...obs) => {
    await Promise.all(obs.map(ping));
    for (const end = performance.now() + 1500; upgraded > socks.filter(w => w.readyState !== 3).length; await sleep(1))
      if (performance.now() > end) throw new Error(`relay kept ${upgraded} sockets for ${socks.filter(w => w.readyState !== 3).length} open clients`);
    await new Promise(r => setImmediate(r));
    await Promise.all(obs.map(ping));
  };
  await run({ port, open, waitMsg, delivered, settled });
  await Promise.all(socks.map(ws => { ws.close(); return ws.closed; }));
  const tClose = performance.now();
  await new Promise((ok, bad) => {
    const t = setTimeout(() => bad(new Error('server.close() hung (>500ms)')), 500);
    server.close(() => { clearTimeout(t); ok(); });
  });
  return performance.now() - tClose;
}

async function checkNodeRelay() {
  const closeMs = await Promise.all([
    relayLane(async ({ port, open, delivered }) => {
      // A reserved opcode (3) is refused with 1002 and never reaches the partner (it would kill the partner's socket).
      const net = await import('node:net');
      const peer = await open('rsv', 'client');
      const raw = net.connect(port, '127.0.0.1'); let rx = Buffer.alloc(0); raw.on('data', d => { rx = Buffer.concat([rx, d]); });
      const rawWait = (pred, what) => new Promise((ok, bad) => {
        const t = setTimeout(() => bad(new Error(`raw relay socket: no ${what}; got ${JSON.stringify(rx.toString('latin1'))}`)), 1500);
        const f = () => { if (pred()) { clearTimeout(t); raw.off('data', f); ok(); } };
        raw.on('data', f); f();
      });
      raw.write('GET /ws/rsv?role=host HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
      await rawWait(() => rx.includes('\r\n\r\n'), 'upgrade response');
      raw.write(Buffer.from([0x83, 0x80, 0, 0, 0, 0])); // FIN + opcode 3, masked, empty payload
      await rawWait(() => { const i = rx.indexOf(0x88); return i >= 0 && rx.length >= i + 4; }, 'close frame');
      const close = rx.indexOf(Buffer.from([0x88]));
      assert(close >= 0 && rx.readUInt16BE(close + 2) === 1002, 'relay must close a reserved-opcode sender with 1002');
      raw.destroy();
      await delivered(peer);
      assert(peer.readyState === 1 && peer.msgs.every(m => !(m instanceof Uint8Array)), 'reserved opcode must not reach the partner');
      peer.close();
      await peer.closed;
    }),
    relayLane(async ({ open, waitMsg, delivered, settled, port }) => {
      // Auto-role, host level sticky while live, explicit role collision (4002), full room (4001) without peer_left leak.
      const h1 = await open('R1');
      const wH1 = await waitMsg(h1, m => m.type === 'welcome');
      assert.equal(wH1.role, 'host'); assert.equal(wH1.epoch, 1); assert.equal(wH1.level, ''); assert.equal(wH1.levelEpoch, 0);
      h1.send(JSON.stringify({ type: 'level', level: 'part1_level1', epoch: wH1.epoch, levelEpoch: 2, diff: (1 << 16) | 3 }));
      await delivered(h1);

      // Explicit role=host while host present -> rejected 4002 (NOT flipped to client!).
      const dupHost = await open('R1', 'host');
      const rejRole = await waitMsg(dupHost, m => m.type === 'role_taken');
      assert.equal(rejRole.role, 'host');
      assert.equal((await dupHost.closed).code, 4002);

      // Client auto-joins and receives host's live level + epoch + levelEpoch.
      const c1 = await open('R1');
      const wC1 = await waitMsg(c1, m => m.type === 'welcome');
      assert.equal(wC1.role, 'client'); assert.equal(wC1.level, 'part1_level1'); assert.equal(wC1.epoch, 1); assert.equal(wC1.levelEpoch, 2);
      await waitMsg(h1, m => m.type === 'peer_joined' && m.role === 'client');

      // JSON keepalive ping -> local pong reply, NEVER forwarded to peer!
      c1.send(JSON.stringify({ type: 'ping' }));
      await waitMsg(c1, m => m.type === 'pong');
      await delivered(c1, h1);
      assert(!h1.msgs.some(m => m.type === 'ping' || m.type === 'pong'), 'Node relay leaked keepalive ping/pong to peer');

      // 3rd peer rejected with 4001 and must NOT emit peer_left to h1 or c1.
      const third = await open('R1');
      await waitMsg(third, m => m.type === 'full');
      assert.equal((await third.closed).code, 4001);

      // A peer's text is only ping, host level (<256B), or WebRTC signaling (rtc_offer/rtc_answer/rtc_ice, <=20 KiB).
      c1.send(JSON.stringify({ type: 'welcome', role: 'client', epoch: 99, peers: 2 }));
      h1.send(JSON.stringify({ type: 'level', level: 'x);|player->c_kill(1', epoch: wH1.epoch }));
      h1.send(JSON.stringify({ type: 'level', level: 'part1_level2', epoch: wH1.epoch, levelEpoch: -1 }));
      h1.send(JSON.stringify({ type: 'level', level: 'part1_level2', pad: 'a'.repeat(520) })); // >=512 B ctrl rejected
      // Strict WebRTC signaling: role enforcement, field whitelisting, and size caps.
      h1.send(JSON.stringify({ type: 'rtc_offer', sdp: 'v=0\r\no=host', extra: 'strip-me' }));
      c1.send(JSON.stringify({ type: 'rtc_offer', sdp: 'v=0\r\no=forged-client' })); // client cannot send offer
      h1.send(JSON.stringify({ type: 'rtc_offer', sdp: '' })); // empty SDP rejected
      h1.send(JSON.stringify({ type: 'rtc_offer', sdp: 'x'.repeat(16385) })); // >16 KiB SDP rejected
      c1.send(JSON.stringify({ type: 'rtc_answer', sdp: 'v=0\r\no=client', extra: 'strip-me' }));
      h1.send(JSON.stringify({ type: 'rtc_answer', sdp: 'v=0\r\no=forged-host' })); // host cannot send answer
      h1.send(JSON.stringify({ type: 'rtc_ice', cand: { candidate: 'candidate:1 1 UDP 1 1.2.3.4 9 typ host', sdpMid: '0', sdpMLineIndex: 0, evil: 1 } }));
      c1.send(JSON.stringify({ type: 'rtc_ice', cand: { candidate: '', sdpMid: 'm'.repeat(90), sdpMLineIndex: 'bad' } }));
      c1.send(JSON.stringify({ type: 'rtc_ice', cand: { candidate: 'c'.repeat(1025), sdpMid: '0', sdpMLineIndex: 0 } })); // >1024 B ICE rejected
      h1.send(JSON.stringify({ type: 'rtc_offer', sdp: 'v=0', pad: 'p'.repeat(20500) })); // >20 KiB text rejected
      const rxOffer = await waitMsg(c1, m => m.type === 'rtc_offer');
      assert.deepEqual(rxOffer, { type: 'rtc_offer', sdp: 'v=0\r\no=host', epoch: 1 });
      const rxAnswer = await waitMsg(h1, m => m.type === 'rtc_answer');
      assert.deepEqual(rxAnswer, { type: 'rtc_answer', sdp: 'v=0\r\no=client', epoch: 1 });
      const rxIceC = await waitMsg(c1, m => m.type === 'rtc_ice');
      assert.deepEqual(rxIceC, { type: 'rtc_ice', cand: { candidate: 'candidate:1 1 UDP 1 1.2.3.4 9 typ host', sdpMid: '0', sdpMLineIndex: 0 }, epoch: 1 });
      const rxIceH = await waitMsg(h1, m => m.type === 'rtc_ice');
      assert.deepEqual(rxIceH, { type: 'rtc_ice', cand: { candidate: '', sdpMid: 'm'.repeat(64), sdpMLineIndex: null }, epoch: 1 });
      await delivered(h1, c1);
      assert(!h1.msgs.some(m => m.type === 'welcome' && m.epoch === 99), 'relay forwarded a forged welcome to the host');
      assert(!c1.msgs.some(m => m.type === 'level' && /\|/.test(m.level)), 'relay forwarded a level with a jump-line separator');
      assert(!c1.msgs.some(m => m.type === 'level' && m.levelEpoch === -1), 'relay forwarded negative levelEpoch');
      assert(!c1.msgs.some(m => m.type === 'level' && m.level === 'part1_level2'), 'relay forwarded >=512 B level message');
      assert.equal(h1.msgs.filter(m => m.type === 'rtc_offer').length, 0, 'relay allowed client to send rtc_offer');
      assert.equal(c1.msgs.filter(m => m.type === 'rtc_answer').length, 0, 'relay allowed host to send rtc_answer');
      assert.equal(c1.msgs.filter(m => m.type === 'rtc_offer').length, 1, 'relay forwarded oversized/empty rtc_offer');
      assert.equal(h1.msgs.filter(m => m.type === 'rtc_ice').length, 1, 'relay forwarded >1024 B rtc_ice');
      await settled(h1, c1);
      assert(!h1.msgs.some(m => m.type === 'peer_left'), 'rejected 3rd peer leaked peer_left to host');
      assert(!c1.msgs.some(m => m.type === 'peer_left'), 'rejected 3rd peer leaked peer_left to client');

      // Host leaves -> client gets peer_left AND level + levelEpoch are cleared for next host!
      h1.close(4000, 'bye');
      assert.equal((await h1.closed).code, 4000, 'relay must echo client close code');
      await waitMsg(c1, m => m.type === 'peer_left' && m.role === 'host');

      const h2 = await open('R1', 'host');
      const wH2 = await waitMsg(h2, m => m.type === 'welcome');
      assert.equal(wH2.role, 'host'); assert.equal(wH2.epoch, 2); assert.equal(wH2.level, '', 'stale level survived old host'); assert.equal(wH2.levelEpoch, 0, 'stale levelEpoch survived old host');

      // Public lobby directory + AFK kick (4003) -> room re-appears 1/2 in /ws/lobbies -> 3rd peer joins immediately!
      h2.send(JSON.stringify({ type: 'lobby', isPublic: true, afkKick: true, shareCheats: false, hostCheats: 1, level: 'part1_level1' }));
      await waitMsg(c1, m => m.type === 'lobby' && m.isPublic === true);
      let lob = await (await fetch(`http://127.0.0.1:${port}/ws/lobbies`)).json();
      const beat = async p => (await (await fetch(`http://127.0.0.1:${port}/ws/lobbies?p=${p}`)).json()).online;
      assert.deepEqual([lob.online, await beat('pageAAAA1'), await beat('pageBBBB2'), await beat('pageAAAA1'), await beat('bad%20id!'), await beat('x')], [0, 1, 2, 2, 2, 2], 'relay online count');
      assert.equal(lob.lobbies.length, 0, '2/2 full room must not appear in /ws/lobbies');
      h2.send(JSON.stringify({ type: 'kick', reason: 'afk' }));
      assert.equal((await c1.closed).code, 4003, 'Node relay kick did not close client with 4003');
      await waitMsg(h2, m => m.type === 'peer_left' && m.role === 'client');
      lob = await (await fetch(`http://127.0.0.1:${port}/ws/lobbies`)).json();
      assert.equal(lob.lobbies.length, 1, '1/2 public room did not reappear in /ws/lobbies after AFK kick');
      assert.equal(lob.lobbies[0].room, 'R1');
      const c2 = await open('R1');
      const wC2 = await waitMsg(c2, m => m.type === 'welcome');
      assert.equal(wC2.role, 'client');
      assert.equal(wC2.peers, 2);
    }),
    relayLane(async ({ open, waitMsg, delivered, settled, port }) => {
      // Wave 3A (room R2): manual kick bans the visitor cid, AFK kick does not, client host_end is ignored,
      // host host_end clears the room from /ws/lobbies plus bans/level with no peer_left leak.
      const h3 = await open('R2', 'host');
      await waitMsg(h3, m => m.type === 'welcome');
      const v1 = await open('R2', 'client', 'VISITOR1');
      await waitMsg(v1, m => m.type === 'welcome');
      h3.send(JSON.stringify({ type: 'lobby', isPublic: true, afkKick: true }));
      await waitMsg(v1, m => m.type === 'lobby' && m.isPublic === true);
      h3.send(JSON.stringify({ type: 'level', level: 'part1_level1', epoch: 1 }));

      // Manual host kick: kicked(reason host) + close 4003, peer_left, and the public room reappears 1/2 in /ws/lobbies.
      h3.send(JSON.stringify({ type: 'kick', reason: 'host' }));
      const kickedV1 = await waitMsg(v1, m => m.type === 'kicked');
      assert.equal(kickedV1.reason, 'host');
      assert.equal((await v1.closed).code, 4003, 'relay manual kick did not close client with 4003');
      await waitMsg(h3, m => m.type === 'peer_left' && m.role === 'client');
      let lob2 = await (await fetch(`http://127.0.0.1:${port}/ws/lobbies`)).json();
      assert.equal(lob2.lobbies.length, 1, 'kicked-open public room did not reappear in /ws/lobbies');
      assert.equal(lob2.lobbies[0].room, 'R2');
      assert.equal(lob2.lobbies[0].peers, 1);

      // Same cid rejoin is refused with banned + 4005 BEFORE admission: the host hears NOTHING.
      const h3Lefts = h3.msgs.filter(m => m.type === 'peer_left').length;
      const h3Joins = h3.msgs.filter(m => m.type === 'peer_joined').length;
      const v1b = await open('R2', 'client', 'VISITOR1');
      const bannedMsg = await waitMsg(v1b, m => m.type === 'banned');
      assert.equal(bannedMsg.room, 'R2');
      assert.equal((await v1b.closed).code, 4005, 'banned cid rejoin did not close with 4005');
      await settled(h3);
      assert.equal(h3.msgs.filter(m => m.type === 'peer_left').length, h3Lefts, 'banned rejoin leaked peer_left to host');
      assert.equal(h3.msgs.filter(m => m.type === 'peer_joined').length, h3Joins, 'banned rejoin leaked peer_joined to host');

      // A different cid (VISITOR2 = Player C) joins the reopened slot cleanly.
      const v2 = await open('R2', 'client', 'VISITOR2');
      const wV2 = await waitMsg(v2, m => m.type === 'welcome');
      assert.equal(wV2.role, 'client');
      assert.equal(wV2.peers, 2);
      await waitMsg(h3, m => m.type === 'peer_joined' && m.role === 'client');

      // A client's host_end is ignored: no host_ended/kicked reply, both sockets stay open.
      v2.send(JSON.stringify({ type: 'host_end' }));
      await delivered(v2, h3);
      assert(!v2.msgs.some(m => m.type === 'host_ended' || m.type === 'kicked'), 'client host_end was answered');
      assert(v2.readyState === 1, 'client host_end closed its own socket');
      assert.equal(h3.msgs.filter(m => m.type === 'peer_left').length, h3Lefts, 'client host_end disturbed the host');

      // AFK kick does NOT ban the cid: the same VISITOR2 rejoins immediately.
      h3.send(JSON.stringify({ type: 'kick', reason: 'afk' }));
      const afkKick = await waitMsg(v2, m => m.type === 'kicked');
      assert.equal(afkKick.reason, 'afk');
      assert.equal((await v2.closed).code, 4003);
      await waitMsg(h3, m => m.type === 'peer_left' && m.role === 'client');
      const v2b = await open('R2', 'client', 'VISITOR2');
      assert.equal((await waitMsg(v2b, m => m.type === 'welcome')).role, 'client', 'AFK kick banned the visitor cid');

      // Host host_end: room leaves /ws/lobbies, client gets host_ended + 4006 (no peer_left leak), bans + level cleared.
      const h3Lefts2 = h3.msgs.filter(m => m.type === 'peer_left').length;
      h3.send(JSON.stringify({ type: 'host_end' }));
      await waitMsg(v2b, m => m.type === 'host_ended');
      assert.equal((await v2b.closed).code, 4006, 'host_end did not close client with 4006');
      await settled(h3);
      assert.equal(h3.msgs.filter(m => m.type === 'peer_left').length, h3Lefts2, 'host_end leaked peer_left to host');
      lob2 = await (await fetch(`http://127.0.0.1:${port}/ws/lobbies`)).json();
      assert(!lob2.lobbies.some(l => l.room === 'R2'), 'room stayed listed in /ws/lobbies after host_end');
      const v3 = await open('R2', 'client', 'VISITOR1'); // host_end cleared the kick-bans
      const wV3 = await waitMsg(v3, m => m.type === 'welcome');
      assert.equal(wV3.role, 'client');
      assert.equal(wV3.level, '', 'host_end kept a stale level for the next client');
    }),
    relayLane(async ({ open, waitMsg }) => {
      // FIFO 32-entry ban cap + new host epoch clearing bans (Node parity).
      const h4 = await open('R3', 'host');
      await waitMsg(h4, m => m.type === 'welcome');
      for (let i = 0; i < 33; i++) {
        const cli = await open('R3', 'client', `B${i}`);
        await waitMsg(cli, m => m.type === 'welcome');
        h4.send(JSON.stringify({ type: 'kick', reason: 'host' }));
        assert.equal((await cli.closed).code, 4003);
        await waitMsg(h4, m => m.type === 'peer_left' && m.role === 'client');
      }
      const b32Rej = await open('R3', 'client', 'B32');
      assert.equal((await waitMsg(b32Rej, m => m.type === 'banned')).room, 'R3');
      assert.equal((await b32Rej.closed).code, 4005, '32-entry ban cap lost newest ban B32');
      const b0Ok = await open('R3', 'client', 'B0');
      assert.equal((await waitMsg(b0Ok, m => m.type === 'welcome')).role, 'client', 'FIFO 32 ban cap did not evict oldest ban B0');
      h4.close();
      await h4.closed;
      await waitMsg(b0Ok, m => m.type === 'peer_left' && m.role === 'host');
      const h4b = await open('R3', 'host');
      assert.equal((await waitMsg(h4b, m => m.type === 'welcome')).epoch, 2);
      b0Ok.close();
      await b0Ok.closed;
      await waitMsg(h4b, m => m.type === 'peer_left' && m.role === 'client');
      const b32Clear = await open('R3', 'client', 'B32');
      assert.equal((await waitMsg(b32Clear, m => m.type === 'welcome')).role, 'client', 'new host epoch did not clear kick-bans');
    }),
  ]);
  console.log(`PASS relay (Node): role/epoch/levelEpoch/ping-pong/full/4002/level-clear/close-code/cid kick-ban 4003+4005/AFK no-ban/host_end 4006/clean-shutdown (${Math.round(Math.max(...closeMs))}ms)`);
}

async function checkWorkerDO() {
  const workerSrc = readFileSync(join(ROOT, 'tools/coop/worker.js'), 'utf8');
  assert(!workerSrc.includes('this._left') && !workerSrc.includes('WeakSet'), 'tools/coop/worker.js must store left state in WebSocket attachment, not ephemeral WeakSet');
  // Minimal Cloudflare Durable Object harness testing exact parity with tools/coop_relay.mjs,
  // hibernation-safe attachment `left` guard, ping/pong keepalive, and 30s silent socket eviction via alarm().
  class MockWS {
    constructor() { this.readyState = 1; this.sent = []; this.closed = null; this._att = null; }
    send(d) { this.sent.push(typeof d === 'string' ? JSON.parse(d) : d); }
    close(code, reason) { this.readyState = 3; this.closed = { code, reason }; }
    serializeAttachment(v) { this._att = structuredClone(v); }
    deserializeAttachment() { return this._att; }
  }
  const store = new Map(), sockets = [];
  let alarmAt = null, fakeNow = 1000;
  const ctx = {
    getWebSockets: () => sockets,
    acceptWebSocket: ws => sockets.push(ws),
    storage: {
      get: async k => store.get(k),
      put: async (k, v) => { store.set(k, v); },
      delete: async k => { store.delete(k); },
      setAlarm: async ts => { alarmAt = ts; },
    },
  };
  globalThis.WebSocketPair = class { constructor() { return { 0: new MockWS(), 1: new MockWS() }; } };
  const OrigResponse = globalThis.Response;
  const OrigNow = Date.now;
  Date.now = () => fakeNow;
  globalThis.Response = class { constructor(body, init) { this.body = body; this.status = init?.status; this.webSocket = init?.webSocket; } };
  try {
    let room = new CoopRoom(ctx);
    const join = async (role = '', cid = '') => {
      const idx = sockets.length;
      const p = new URLSearchParams();
      if (role) p.set('role', role);
      if (cid) p.set('cid', cid);
      await room.fetch(new Request(`https://x/ws/R1${p.size ? `?${p}` : ''}`));
      return sockets[idx];
    };
    const h1 = await join();
    const defLobby = { isPublic: false, afkKick: true, shareCheats: false, hostCheats: 0, diff: -1, peerReady: false, quick: false };
    assert.deepEqual(h1.sent[0], { type: 'welcome', role: 'host', room: 'R1', epoch: 1, peers: 1, level: '', levelEpoch: 0, lobby: defLobby });
    assert.equal(alarmAt, 16000, 'DO did not schedule 15s heartbeat alarm on join');
    await room.webSocketMessage(h1, JSON.stringify({ type: 'level', level: 'part1_level1', epoch: 1, levelEpoch: 2, diff: (1 << 16) | 3 }));
    assert.equal(store.get('level'), 'part1_level1');
    assert.equal(store.get('levelEpoch'), 2);

    // Explicit role=host rejected 4002, no peer_left leak on close.
    const dup = await join('host');
    assert.equal(dup.closed.code, 4002);
    await room.webSocketClose(dup, 4002);
    assert(!h1.sent.some(m => m.type === 'peer_left'), 'DO leaked peer_left on rejected 4002');

    // Client joins, gets level + epoch + levelEpoch + lobby.
    const c1 = await join();
    assert.deepEqual(c1.sent[0], { type: 'welcome', role: 'client', room: 'R1', epoch: 1, peers: 2, level: 'part1_level1', levelEpoch: 2, lobby: { ...defLobby, diff: (1 << 16) | 3 } });

    // Lobby, ready, afk_warn, and Host-only kick (4003) enforcement.
    await room.webSocketMessage(h1, JSON.stringify({ type: 'lobby', isPublic: true, afkKick: true, shareCheats: true, hostCheats: 5 }));
    assert.deepEqual(c1.sent.at(-1), { type: 'lobby', isPublic: true, afkKick: true, shareCheats: true, hostCheats: 5, diff: (1 << 16) | 3 });
    await room.webSocketMessage(c1, JSON.stringify({ type: 'ready', ready: true }));
    assert.deepEqual(h1.sent.at(-1), { type: 'ready', ready: true });
    await room.webSocketMessage(c1, JSON.stringify({ type: 'kick', reason: 'afk' }));
    assert.equal(h1.closed, null, 'DO allowed client to kick host');
    await room.webSocketMessage(h1, JSON.stringify({ type: 'afk_warn', secsLeft: 20 }));
    assert.deepEqual(c1.sent.at(-1), { type: 'afk_warn', secsLeft: 20 });

    // JSON keepalive ping -> local pong reply, updates lastSeen, NEVER forwarded to peer!
    fakeNow = 5000;
    await room.webSocketMessage(c1, JSON.stringify({ type: 'ping' }));
    assert.deepEqual(c1.sent.at(-1), { type: 'pong' }, 'DO did not reply pong to keepalive ping');
    assert.equal(c1.deserializeAttachment().lastSeen, 5000, 'DO did not update lastSeen on ping');
    assert(!h1.sent.some(m => m.type === 'ping' || m.type === 'pong'), 'DO leaked ping/pong to peer');

    // Strict text filter still rejects forged messages, malformed levelEpoch, >=512 B ctrl, and enforces WebRTC signaling rules.
    await room.webSocketMessage(c1, JSON.stringify({ type: 'welcome', role: 'client', epoch: 99, peers: 2 }));
    await room.webSocketMessage(h1, JSON.stringify({ type: 'level', level: 'part1_level2', levelEpoch: -3 }));
    await room.webSocketMessage(h1, JSON.stringify({ type: 'level', level: 'part1_level2', pad: 'a'.repeat(520) }));
    assert(!h1.sent.some(m => m.type === 'welcome' && m.epoch === 99), 'DO forwarded forged welcome');
    assert(!c1.sent.some(m => m.type === 'level' && m.levelEpoch === -3), 'DO forwarded negative levelEpoch');
    assert(!c1.sent.some(m => m.type === 'level' && m.level === 'part1_level2'), 'DO forwarded >=512 B level');

    // WebRTC signaling parity with Node relay: role checks, field whitelist, size caps.
    await room.webSocketMessage(h1, JSON.stringify({ type: 'rtc_offer', sdp: 'v=0\r\no=host', extra: 1 }));
    await room.webSocketMessage(c1, JSON.stringify({ type: 'rtc_offer', sdp: 'v=0\r\no=forged' }));
    await room.webSocketMessage(h1, JSON.stringify({ type: 'rtc_offer', sdp: '' }));
    await room.webSocketMessage(h1, JSON.stringify({ type: 'rtc_offer', sdp: 'x'.repeat(16385) }));
    await room.webSocketMessage(h1, JSON.stringify({ type: 'rtc_offer', sdp: 'v=0', pad: 'p'.repeat(20500) }));
    await room.webSocketMessage(c1, JSON.stringify({ type: 'rtc_answer', sdp: 'v=0\r\no=client', extra: 1 }));
    await room.webSocketMessage(h1, JSON.stringify({ type: 'rtc_answer', sdp: 'v=0\r\no=forged' }));
    await room.webSocketMessage(h1, JSON.stringify({ type: 'rtc_ice', cand: { candidate: 'candidate:1 1 UDP', sdpMid: '0', sdpMLineIndex: 0, evil: 1 } }));
    await room.webSocketMessage(c1, JSON.stringify({ type: 'rtc_ice', cand: { candidate: '', sdpMid: 'm'.repeat(90), sdpMLineIndex: 1.5 } }));
    await room.webSocketMessage(c1, JSON.stringify({ type: 'rtc_ice', cand: { candidate: 'c'.repeat(1025) } }));
    assert.deepEqual(c1.sent.filter(m => m.type === 'rtc_offer'), [{ type: 'rtc_offer', sdp: 'v=0\r\no=host', epoch: 1 }]);
    assert.equal(h1.sent.filter(m => m.type === 'rtc_offer').length, 0, 'DO allowed client rtc_offer');
    assert.deepEqual(h1.sent.filter(m => m.type === 'rtc_answer'), [{ type: 'rtc_answer', sdp: 'v=0\r\no=client', epoch: 1 }]);
    assert.equal(c1.sent.filter(m => m.type === 'rtc_answer').length, 0, 'DO allowed host rtc_answer');
    assert.deepEqual(c1.sent.filter(m => m.type === 'rtc_ice'), [{ type: 'rtc_ice', cand: { candidate: 'candidate:1 1 UDP', sdpMid: '0', sdpMLineIndex: 0 }, epoch: 1 }]);
    assert.deepEqual(h1.sent.filter(m => m.type === 'rtc_ice'), [{ type: 'rtc_ice', cand: { candidate: '', sdpMid: 'm'.repeat(64), sdpMLineIndex: null }, epoch: 1 }]);

    // 3rd peer rejected 4001, no peer_left leak on close.
    const third = await join();
    assert.equal(third.closed.code, 4001);
    await room.webSocketClose(third, 4001);
    assert(!h1.sent.some(m => m.type === 'peer_left') && !c1.sent.some(m => m.type === 'peer_left'), 'DO leaked peer_left on 4001');

    // Hibernation-safe attachment `left`: simulate DO hibernation (fresh CoopRoom instance) between webSocketError and webSocketClose!
    await room.webSocketError(h1);
    assert.equal(h1.deserializeAttachment().left, true, 'DO did not persist left:true in socket attachment');
    room = new CoopRoom(ctx); // wipes all JS instance memory (simulates DO hibernation)
    await room.webSocketClose(h1, 1006);
    const lefts = c1.sent.filter(m => m.type === 'peer_left');
    assert.equal(lefts.length, 1, `DO emitted ${lefts.length} peer_left events across hibernation error+close`);
    assert.equal(store.get('level'), undefined, 'DO kept stale level after host left');
    assert.equal(store.get('levelEpoch'), undefined, 'DO kept stale levelEpoch after host left');

    // New host joins at t=10000 (epoch 2, empty level/levelEpoch).
    fakeNow = 10000;
    const h2 = await join('host');
    assert.deepEqual(h2.sent[0], { type: 'welcome', role: 'host', room: 'R1', epoch: 2, peers: 2, level: '', levelEpoch: 0, lobby: defLobby });
    await room.webSocketMessage(h2, JSON.stringify({ type: 'level', level: 'part1_level2', epoch: 2, levelEpoch: 1 }));

    // Silent socket eviction via alarm(): c1 pings at t=30000, h2 stays silent since t=10000.
    // At t=41000 (h2 silent 31s > 30s, c1 silent 11s <= 30s), alarm evicts h2 and frees 'host' role!
    fakeNow = 30000;
    await room.webSocketMessage(c1, JSON.stringify({ type: 'ping' }));
    fakeNow = 41000;
    alarmAt = null;
    room = new CoopRoom(ctx); // alarm can also wake a hibernated DO
    await room.alarm();
    assert.equal(h2.closed?.code, 1001, 'alarm did not close >30s silent host socket');
    assert.equal(h2.deserializeAttachment().left, true, 'alarm did not set attachment left:true');
    assert.equal(c1.closed, null, 'alarm evicted active client that pinged 11s ago');
    assert.equal(c1.sent.filter(m => m.type === 'peer_left').length, 2, 'alarm did not emit peer_left once for evicted host');
    assert.equal(store.get('level'), undefined, 'alarm did not clear host level on eviction');
    assert.equal(alarmAt, 56000, 'alarm did not reschedule 15s heartbeat while client remains');

    // Late webSocketClose on evicted h2 must NOT emit duplicate peer_left.
    await room.webSocketClose(h2, 1001);
    assert.equal(c1.sent.filter(m => m.type === 'peer_left').length, 2, 'late close after alarm eviction emitted duplicate peer_left');

    // Reconnecting host with explicit ?role=host succeeds (no stuck 4002 role_taken!).
    fakeNow = 42000;
    const h3 = await join('host');
    assert.equal(h3.closed, null, 'evicted host role stayed stuck on 4002');
    assert.equal(h3.sent[0].type, 'welcome');
    assert.equal(h3.sent[0].role, 'host');
    assert.equal(h3.sent[0].epoch, 3);

    // Host AFK kick closes client with 4003 and lets a new client join the freed slot immediately!
    fakeNow = 43000;
    await room.webSocketMessage(h3, JSON.stringify({ type: 'kick', reason: 'afk' }));
    assert.equal(c1.closed?.code, 4003, 'kick did not close client with 4003');
    assert.equal(c1.sent.at(-1).type, 'kicked');
    assert.equal(c1.sent.at(-1).reason, 'afk');
    const c2 = await join();
    assert.equal(c2.closed, null, 'new client could not join freed slot after AFK kick');
    assert.equal(c2.sent[0].role, 'client');

    // When all sockets are evicted, alarm does NOT reschedule (idle hibernation).
    fakeNow = 80000;
    alarmAt = null;
    await room.alarm();
    assert.equal(c2.closed?.code, 1001);
    assert.equal(h3.closed?.code, 1001);
    assert.equal(alarmAt, null, 'alarm rescheduled with 0 admitted peers');

    // Stale silent host (>30s without ping) is evicted proactively on fetch() before strict=1 client join -> 4004 no_host!
    fakeNow = 90000;
    const hZombie = await join('host');
    assert.equal(hZombie.closed, null);
    fakeNow = 125000; // 35s silent > STALE_SOCKET_MS (30s) without alarm() running yet
    const idxStrict = sockets.length;
    await room.fetch(new Request('https://x/ws/R1?role=client&strict=1&cid=ZJOIN'));
    const cStrict = sockets[idxStrict];
    assert.equal(hZombie.closed?.code, 1001, 'fetch() did not evict >30s silent host before admitting joiner');
    assert.equal(cStrict.closed?.code, 4004, 'strict=1 joiner was admitted into a zombie host room instead of 4004 no_host');

    // CoopDirectory DO: upsert public room, list, 2.5s GET cache + invalidation, >128 stale keys chunked purge, and remove.
    const dirStore = new Map();
    const deleteCalls = [];
    let listCalls = 0;
    const dir = new CoopDirectory({
      storage: {
        get: async k => dirStore.get(k),
        put: async (k, v) => { dirStore.set(k, v); },
        delete: async k => {
          if (Array.isArray(k)) {
            assert(k.length <= 128, `DO storage.delete exceeded 128-key Cloudflare limit: ${k.length}`);
            deleteCalls.push(k.length);
            for (const x of k) dirStore.delete(x);
          } else dirStore.delete(k);
        },
        list: async ({ prefix = '' } = {}) => {
          listCalls++;
          return new Map([...dirStore].filter(([k]) => k.startsWith(prefix)));
        },
      },
    });
    globalThis.Response = OrigResponse;
    fakeNow = 100000;
    for (let i = 0; i < 140; i++) {
      await dir.fetch(new Request('https://lobbies/internal/upsert', {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ room: `PUB${i}`, seq: 1, level: 'part1_level1', diff: 65539, afkKick: true, shareCheats: false, peers: 1, inGame: true }),
      }));
    }
    const beat = async p => (await (await dir.fetch(new Request(`https://lobbies/ws/lobbies?p=${p}`))).json()).online;
    assert.deepEqual([await beat('pageAAAA1'), await beat('pageBBBB2'), await beat('pageAAAA1'), await beat('x')], [1, 2, 2, 2], 'CoopDirectory online count');
    const list1 = await (await dir.fetch(new Request('https://lobbies/ws/lobbies'))).json();
    assert.equal(list1.lobbies.length, 24);
    assert.equal(listCalls, 1, 'initial CoopDirectory GET did not call storage.list');
    // In-memory 2.5s GET cache absorbs repeat polls, is invalidated by PUT/DELETE, and expires after 2.5s.
    fakeNow = 101000;
    const listCached = await (await dir.fetch(new Request('https://lobbies/ws/lobbies'))).json();
    assert.equal(listCached.lobbies.length, 24);
    assert.equal(listCalls, 1, 'CoopDirectory GET cache did not absorb poll within 2.5s');
    fakeNow = 101050;
    await dir.fetch(new Request('https://lobbies/internal/upsert', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ room: 'PUB0', seq: 2, level: 'part1_level2', diff: 65539, afkKick: true, shareCheats: false, peers: 1, inGame: true }),
    }));
    const listUpd = await (await dir.fetch(new Request('https://lobbies/ws/lobbies'))).json();
    assert.equal(listUpd.lobbies[0].room, 'PUB0', 'PUT did not invalidate CoopDirectory GET cache');
    assert.equal(listCalls, 2, 'PUT invalidation did not force storage.list on next GET');
    fakeNow = 104000;
    const listExp = await (await dir.fetch(new Request('https://lobbies/ws/lobbies'))).json();
    assert.equal(listExp.lobbies.length, 24);
    assert.equal(listCalls, 3, 'CoopDirectory GET cache did not expire past 2.5s');
    fakeNow = 104100;
    await dir.fetch(new Request('https://lobbies/internal/remove?room=PUB0&seq=3', { method: 'DELETE' }));
    const listRem = await (await dir.fetch(new Request('https://lobbies/ws/lobbies'))).json();
    assert(!listRem.lobbies.some(l => l.room === 'PUB0'), 'DELETE did not invalidate CoopDirectory GET cache');
    assert.equal(listCalls, 4, 'DELETE invalidation did not force storage.list on next GET');
    fakeNow = 150000; // > 45s TTL -> auto-expired in 2 chunks (128 + 12) without exceeding Cloudflare limit
    const list2 = await (await dir.fetch(new Request('https://lobbies/ws/lobbies'))).json();
    assert.equal(list2.lobbies.length, 0, 'CoopDirectory did not expire stale lobbies past 45s TTL');
    assert.deepEqual(deleteCalls, [128, 12], 'CoopDirectory did not chunk >128 stale deletes');

    // Wave 3A: exact Node <-> DO parity for cid kick-ban (4003/4005), AFK no-ban, and host_end (4006),
    // with a real CoopDirectory wired as env.LOBBIES so /ws/lobbies listing behavior is verified too.
    // The 101-upgrade Response needs the permissive mock back (real Response rejects status 101).
    const OrigResponse2 = globalThis.Response;
    globalThis.Response = class {
      constructor(body, init) { this.body = body; this.status = init?.status; this.webSocket = init?.webSocket; this.headers = init?.headers; }
      static json(o, init) { return new this(JSON.stringify(o), init); }
      async json() { return JSON.parse(this.body); }
    };
    const store2 = new Map(), sockets2 = [];
    let alarm2 = null;
    const ctx2 = {
      getWebSockets: () => sockets2,
      acceptWebSocket: ws => sockets2.push(ws),
      storage: {
        get: async k => store2.get(k),
        put: async (k, v) => { store2.set(k, v); },
        delete: async k => { if (Array.isArray(k)) { for (const x of k) store2.delete(x); } else store2.delete(k); },
        setAlarm: async ts => { alarm2 = ts; },
      },
    };
    const dirStore2 = new Map();
    const dir2 = new CoopDirectory({
      storage: {
        get: async k => dirStore2.get(k),
        put: async (k, v) => { dirStore2.set(k, v); },
        delete: async k => { if (Array.isArray(k)) { for (const x of k) dirStore2.delete(x); } else dirStore2.delete(k); },
        list: async ({ prefix = '' } = {}) => new Map([...dirStore2].filter(([k]) => k.startsWith(prefix))),
      },
    });
    const env2 = { LOBBIES: { idFromName: () => 'global', get: () => ({ fetch: (req, init) => dir2.fetch(new Request(req, init)) }) } };
    const room2 = new CoopRoom(ctx2, env2);
    const join2 = async (role = '', cid = '') => {
      const idx = sockets2.length;
      const p = new URLSearchParams();
      if (role) p.set('role', role);
      if (cid) p.set('cid', cid);
      await room2.fetch(new Request(`https://x/ws/K1${p.size ? `?${p}` : ''}`));
      return sockets2[idx];
    };
    const lobList = async () => (await (await dir2.fetch(new Request('https://lobbies/ws/lobbies'))).json()).lobbies;
    const hK = await join2('host');
    assert.equal(hK.sent[0].type, 'welcome');
    assert.equal(hK.sent[0].role, 'host');
    await room2.webSocketMessage(hK, JSON.stringify({ type: 'lobby', isPublic: true, afkKick: true }));
    await room2.webSocketMessage(hK, JSON.stringify({ type: 'level', level: 'part1_level1', epoch: 1, levelEpoch: 2 }));
    const vK = await join2('client', 'VISITOR1');
    assert.equal(vK.sent[0].type, 'welcome');
    assert.equal(vK.sent[0].level, 'part1_level1');

    // Manual host kick: kicked(reason host) + close 4003, peer_left, room reappears 1/2 in /ws/lobbies, cid persisted.
    await room2.webSocketMessage(hK, JSON.stringify({ type: 'kick', reason: 'host' }));
    assert.deepEqual(vK.sent.at(-1), { type: 'kicked', reason: 'host' });
    assert.equal(vK.closed.code, 4003);
    assert.equal(vK.closed.reason, 'kicked');
    assert.deepEqual(hK.sent.at(-1), { type: 'peer_left', role: 'client', epoch: 1 });
    assert.deepEqual(store2.get('banned'), ['VISITOR1'], 'DO manual kick did not persist the visitor cid ban');
    let lobK = await lobList();
    assert.equal(lobK.length, 1, 'kicked-open public room did not reappear in /ws/lobbies (DO)');
    assert.equal(lobK[0].room, 'K1');
    assert.equal(lobK[0].peers, 1);

    // Same cid rejoin refused with banned + 4005 BEFORE admission: zero peer_left/peer_joined reach the host.
    const hKLefts = hK.sent.filter(m => m.type === 'peer_left').length;
    const hKJoins = hK.sent.filter(m => m.type === 'peer_joined').length;
    const vKb = await join2('client', 'VISITOR1');
    assert.deepEqual(vKb.sent.at(-1), { type: 'banned', room: 'K1' });
    assert.equal(vKb.closed.code, 4005);
    assert.equal(vKb.closed.reason, 'banned');
    assert.equal(hK.sent.filter(m => m.type === 'peer_left').length, hKLefts, 'DO banned rejoin leaked peer_left to host');
    assert.equal(hK.sent.filter(m => m.type === 'peer_joined').length, hKJoins, 'DO banned rejoin leaked peer_joined to host');

    // A different cid (VISITOR2) joins the reopened slot cleanly.
    const vK2 = await join2('client', 'VISITOR2');
    assert.equal(vK2.sent[0].type, 'welcome');
    assert.equal(vK2.sent[0].peers, 2);
    assert.equal(hK.sent.filter(m => m.type === 'peer_joined').length, hKJoins + 1);

    // A client's host_end is ignored.
    await room2.webSocketMessage(vK2, JSON.stringify({ type: 'host_end' }));
    assert(!vK2.sent.some(m => m.type === 'host_ended' || m.type === 'kicked'), 'DO answered a client host_end');
    assert.equal(vK2.closed, null, 'DO closed a client that sent host_end');
    assert.equal(hK.sent.filter(m => m.type === 'peer_left').length, hKLefts, 'DO client host_end disturbed the host');

    // AFK kick does NOT ban the cid: same VISITOR2 rejoins immediately.
    await room2.webSocketMessage(hK, JSON.stringify({ type: 'kick', reason: 'afk' }));
    assert.deepEqual(vK2.sent.at(-1), { type: 'kicked', reason: 'afk' });
    assert.equal(vK2.closed.code, 4003);
    assert.equal(vK2.closed.reason, 'kicked_afk');
    assert.deepEqual(store2.get('banned'), ['VISITOR1'], 'DO AFK kick banned the visitor cid');
    const vK2b = await join2('client', 'VISITOR2');
    assert.equal(vK2b.sent[0].type, 'welcome', 'DO AFK kick banned the visitor cid');

    // Host host_end: room leaves /ws/lobbies, client gets host_ended + 4006 (no peer_left), bans/level cleared.
    const hKLefts2 = hK.sent.filter(m => m.type === 'peer_left').length;
    await room2.webSocketMessage(hK, JSON.stringify({ type: 'host_end' }));
    assert.deepEqual(vK2b.sent.at(-1), { type: 'host_ended' });
    assert.equal(vK2b.closed.code, 4006);
    assert.equal(vK2b.closed.reason, 'host_ended');
    assert.equal(hK.sent.filter(m => m.type === 'peer_left').length, hKLefts2, 'DO host_end leaked peer_left to host');
    assert.equal(store2.get('level'), undefined, 'DO host_end kept a stale level');
    assert.equal(store2.get('levelEpoch'), undefined, 'DO host_end kept a stale levelEpoch');
    assert.equal(store2.get('banned'), undefined, 'DO host_end kept stale kick-bans');
    lobK = await lobList();
    assert(!lobK.some(l => l.room === 'K1'), 'DO room stayed listed in /ws/lobbies after host_end');
    // Bans cleared: VISITOR1 rejoins the same host epoch cleanly.
    const vK3 = await join2('client', 'VISITOR1');
    assert.equal(vK3.sent[0].type, 'welcome');
    assert.equal(vK3.sent[0].level, '', 'DO host_end kept a stale level for the next client');
    await room2.webSocketClose(vK3, 1000);
    // FIFO 32-entry ban cap + new host epoch clearing bans (DO parity).
    for (let i = 0; i < 33; i++) {
      const db = await join2('client', `DB${i}`);
      assert.equal(db.sent[0].type, 'welcome');
      await room2.webSocketMessage(hK, JSON.stringify({ type: 'kick', reason: 'host' }));
      assert.equal(db.closed.code, 4003);
    }
    assert.equal(store2.get('banned').length, 32, 'DO did not cap banned list at 32');
    const db32Rej = await join2('client', 'DB32');
    assert.equal(db32Rej.closed.code, 4005, 'DO 32-entry ban cap lost newest ban DB32');
    const db0Ok = await join2('client', 'DB0');
    assert.equal(db0Ok.sent[0].type, 'welcome', 'DO FIFO 32 ban cap did not evict oldest ban DB0');
    await room2.webSocketClose(hK, 1000);
    const hK2 = await join2('host');
    assert.equal(hK2.sent[0].epoch, 2);
    assert.equal(store2.get('banned'), undefined, 'DO new host epoch did not clear kick-bans');
    await room2.webSocketClose(db0Ok, 1000);
    const db32Clear = await join2('client', 'DB32');
    assert.equal(db32Clear.sent[0].type, 'welcome', 'DO banned visitor still blocked after new host epoch');
    globalThis.Response = OrigResponse2;

    console.log('PASS worker (DO): exact parity + CoopDirectory TTL + lobby/ready/kick 4003 + cid kick-ban 4005 + AFK no-ban + host_end 4006 + hibernation-safe left + ping/pong + 30s alarm eviction');
  } finally {
    Date.now = OrigNow;
    globalThis.Response = OrigResponse;
    delete globalThis.WebSocketPair;
  }
}

// ---- 4. Live web/coop.js seqlock, burst events, follow() & HUD honesty ----------------------------------------------
async function checkWebCoopHarness() {
  function makePeer(search, opts = {}) {
    const sab = new SharedArrayBuffer(16384);
    const HEAPU8 = new Uint8Array(sab), HEAPU32 = new Uint32Array(sab), HEAPF32 = new Float32Array(sab);
    const BASE = 256, GS_BASE = 4096, CAM_BASE = 6144, HUD_BASE = 6400, MB_BASE = 7168;
    HEAPU32[BASE >>> 2] = 0x504F4F43;
    HEAPU32[(BASE + 4) >>> 2] = 3;
    HEAPU32[MB_BASE >>> 2] = 0x554E454D;
    HEAPU32[(MB_BASE + 4) >>> 2] = 3;
    const intervals = [], timers = [], rafs = [];
    let sock = null, now = 1000, ffMode = 3, ffLevel = 'part1_level1', ffFlags = 2, ffSends = [], ffOk = true;
    const mkEl = () => {
      const attrs = new Map(), cls = new Set(), qMap = {};
      return {
        id: '', style: {}, textContent: '', innerHTML: '', children: [],
        get className() { return [...cls].join(' '); },
        set className(v) { cls.clear(); for (const x of String(v || '').split(/\s+/)) if (x) cls.add(x); },
        classList: {
          add: c => cls.add(c), remove: c => cls.delete(c),
          toggle: (c, f) => { const on = f === undefined ? !cls.has(c) : !!f; on ? cls.add(c) : cls.delete(c); return on; },
          contains: c => cls.has(c),
        },
        setAttribute: (k, v) => attrs.set(k, String(v)),
        removeAttribute: k => attrs.delete(k),
        hasAttribute: k => attrs.has(k),
        toggleAttribute: (k, f) => { const on = f === undefined ? !attrs.has(k) : !!f; on ? attrs.set(k, '') : attrs.delete(k); return on; },
        addEventListener() {},
        appendChild(c) { this.children.push(c); },
        querySelector(sel) { return qMap[sel] || (qMap[sel] = mkEl()); },
        focus() {},
        _qMap: qMap,
      };
    };
    const divs = [];
    const wpRoot = mkEl();
    const canvasEl = { width: 1280, height: 720, getBoundingClientRect: () => opts.canvasRect || { left: 0, top: 0, width: 1280, height: 720 } };
    const doc = {
      hidden: false,
      head: mkEl(), body: mkEl(),
      createElement(t) { if (t === 'div') { const d = mkEl(); divs.push(d); return d; } return t === 'aside' ? wpRoot : mkEl(); },
      getElementById(id) { return id === 'screen' ? canvasEl : mkEl(); },
      addEventListener() {},
    };
    class FakeWS {
      constructor(u) { this.url = String(u); this.readyState = 1; this.bufferedAmount = 0; this.out = []; sock = this; }
      send(d) { this.out.push(d instanceof Uint8Array ? d.slice() : d); }
      close(code = 1000, reason = '') { this.readyState = 3; this.closed = { code, reason }; }
      emitText(o) { this.onmessage?.({ data: JSON.stringify(o) }); }
      emitBin(u8) { this.onmessage?.({ data: u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength) }); }
      emitClose(code, reason = '') { this.readyState = 3; this.onclose?.({ code, reason }); }
    }
    const rnM = { _rn_coop_box: () => BASE, _rn_menu_bridge: () => MB_BASE, _rn_gamestate_addr: () => GS_BASE, HEAPU8, HEAPU32, HEAPF32 };
    if (opts.withCam) rnM._rn_coop_cam = () => CAM_BASE;
    if (opts.withHud) rnM._rn_coop_hud_data = () => HUD_BASE;
    const ctx = {
      location: { search, href: `http://127.0.0.1:5193/${search}`, hostname: '127.0.0.1', protocol: 'http:', host: '127.0.0.1:5193', pathname: '/', origin: 'http://127.0.0.1:5193' },
      history: { replaceState() {} }, URL, URLSearchParams, WebSocket: FakeWS, document: doc,
      performance: { now: () => now },
      innerWidth: 1280, innerHeight: 720,
      requestAnimationFrame(fn) { rafs.push(fn); return rafs.length; },
      setInterval(fn, ms) { intervals.push({ fn, ms }); return intervals.length; },
      setTimeout(fn) { timers.push(fn); return timers.length; }, clearTimeout() {}, addEventListener() {},
      RN_M: rnM,
      MPFF: {
        module: () => true,
        read: () => ({ mode: ffMode, level: ffLevel, flags: ffFlags, control: 1 }),
        send: opts.ffSend || (async lines => { ffSends.push(lines); return ffOk; }),   // web/ffwd.js send is async: a Promise of true/false
      },
      Atomics, Uint8Array, Uint32Array, Float32Array, DataView, ArrayBuffer, Promise, Math, Number, String, JSON, Object, console,
    };
    if (opts.RTCPeerConnection) ctx.RTCPeerConnection = opts.RTCPeerConnection;
    if (opts.fetch) ctx.fetch = opts.fetch;
    if (opts.localStorage) ctx.localStorage = opts.localStorage;
    if (opts.sessionStorage) ctx.sessionStorage = opts.sessionStorage;
    if (opts.back) ctx.MPResume = { back: opts.back };
    ctx.window = ctx;
    vm.runInNewContext(coopJS, ctx);
    const cap = divs[0], hpBar = divs[1];
    const mbText = (off, n) => { let t = ''; for (let i = 0; i < n && HEAPU8[MB_BASE + off + i]; i++) t += String.fromCharCode(HEAPU8[MB_BASE + off + i]); return t; };
    const tick = intervals.find(i => i.ms === 33 || i.ms === 66).fn;
    const draw = intervals.find(i => i.ms === 200).fn;
    const keepalive = intervals.find(i => i.ms === 10000).fn;
    const stepRaf = () => { const fn = rafs.shift(); if (fn) fn(); };
    return { ctx, sock: () => sock, timers, tick, draw, keepalive, stepRaf, rafCount: () => rafs.length, cap, hpBar, pill: hpBar, pillEls: hpBar._qMap, mbText, divs, wpRoot, wpEls: wpRoot._qMap,
      HEAPU8, HEAPU32, HEAPF32, BASE, GS_BASE, CAM_BASE, HUD_BASE, MB_BASE,
      setNow: v => { now = v; }, setDocHidden: v => { doc.hidden = !!v; }, setFfOk: v => { ffOk = v; }, setFfMode: v => { ffMode = v; },
      setFfLevel: v => { ffLevel = v; }, setFfFlags: v => { ffFlags = v; }, ffSends,
      setGsMode: v => { HEAPU32[(GS_BASE + 12) >>> 2] = v; } };
  }

  // (a) Wrong ABI version rejected cleanly.
  // Cheats are for one visit: a saved God Mode is not read back and nothing writes it.
  const stored = { 'mp.coop.prefs': JSON.stringify({ v: 2, cheatsMask: 31 }) };
  const again = makePeer('?x=1', { localStorage: { getItem: k => stored[k] ?? null, setItem: (k, v) => { stored[k] = v; } } });
  assert.equal(again.ctx.__mpCoop.cheatsMask, 0, 'a saved cheat mask came back after a reload');
  again.ctx.__mpCoop.setCheat(0, true);
  assert.equal(again.ctx.__mpCoop.cheatsMask, 1, 'setCheat did not turn God Mode on');
  assert(!stored['mp.coop.prefs'].includes('cheatsMask'), 'co-op prefs stored the cheats');
  const bad = makePeer('?coop=VTEST');
  bad.HEAPU32[(bad.BASE + 4) >>> 2] = 99;
  bad.tick();
  assert.equal(bad.ctx.__mpCoop.box, false);
  assert(bad.ctx.__mpCoop.err.includes('abi v99!=v3'));

  // (b) Burst 5 events (Client -> Host) + HUD honesty + bufferedAmount drop tracking + rx_flags zero preservation.
  const cli = makePeer('?coop=BURST&coop_role=client');
  const hst = makePeer('?coop=BURST&coop_role=host');
  cli.sock().emitText({ type: 'welcome', role: 'client', epoch: 1, peers: 2, level: 'part1_level1' });
  hst.sock().emitText({ type: 'welcome', role: 'host', epoch: 1, peers: 2, level: '' });
  // HUD must NOT be shown before box + engineState===3 + fresh RX.
  hst.draw();
  assert.equal(hst.hpBar.hasAttribute('data-show'), false, 'partner HUD showed without COOP_ACTIVE engineState');

  // Populate Client CoopBox TX: flags=1, state=3, level=part1_level1, and 5 burst EVT_ENEMY_DMG events!
  const dvC = new DataView(cli.HEAPU8.buffer, cli.BASE);
  dvC.setUint32(36, 1, true); // flags = COOP_F_READY
  dvC.setUint32(40, 3, true); // state = COOP_ACTIVE
  cli.HEAPU8.set(Buffer.from('part1_level1\0'), cli.BASE + 1680);
  dvC.setUint32(3684, 1, true); // p1_presence
  dvC.setInt32(3688, 5, true); // p1_difficulty
  for (let i = 0; i < 5; i++) {
    const off = 1712 + i * 16;
    dvC.setUint32(off, i + 1, true);      // seq 1..5
    dvC.setUint32(off + 4, 1, true);      // EVT_ENEMY_DMG
    dvC.setUint32(off + 8, 1000 + i, true);
    dvC.setFloat32(off + 12, 12.5 + i, true);
  }
  cli.tick();
  assert.equal(cli.ctx.__mpCoop.txEvents, 5, 'TX event telemetry did not count the 5 queued events');
  const pkt1 = cli.sock().out.find(x => x instanceof Uint8Array && x[0] === 1);
  assert(pkt1, 'client did not emit K_STATE packet');
  assert.equal(pkt1.length, 304, 'presence extension missing from K_STATE');
  assert.equal(new DataView(pkt1.buffer).getUint32(296, true), 1, 'shoot-dodge flag not on wire');
  assert.equal(new DataView(pkt1.buffer).getInt32(300, true), 5, 'weapon animation not on wire');

  // Backpressure drop must increment droppedPackets, NOT txPackets.
  const txBefore = cli.ctx.__mpCoop.txPackets;
  cli.sock().bufferedAmount = 65536;
  cli.tick();
  assert.equal(cli.ctx.__mpCoop.txPackets, txBefore, 'txPackets incremented when dropped by backpressure');
  assert.equal(cli.ctx.__mpCoop.droppedPackets, 1, 'droppedPackets did not increment');
  cli.sock().bufferedAmount = 0;

  // Deliver packet to Host -> verify all 5 burst events landed in Host's rx_evts AND rx_level == part1_level1.
  hst.tick(); // binds box
  hst.sock().emitBin(pkt1);
  assert.equal(hst.ctx.__mpCoop.rxEvents, 5, 'RX event telemetry did not count the 5 delivered events');
  const dvH = new DataView(hst.HEAPU8.buffer, hst.BASE);
  assert.equal(dvH.getUint32(3692, true), 1, 'shoot-dodge flag not copied into RX');
  assert.equal(dvH.getInt32(3696, true), 5, 'weapon animation not copied into RX');
  assert.equal(dvH.getUint32(24, true) & 1, 0, 'rx_seq left odd');
  assert.equal(Buffer.from(hst.HEAPU8.subarray(hst.BASE + 3524, hst.BASE + 3536)).toString(), 'part1_level1');
  for (let i = 0; i < 5; i++) {
    const off = 3556 + i * 16;
    assert.equal(dvH.getUint32(off, true), i + 1, `burst event ${i} seq lost`);
    assert.equal(dvH.getUint32(off + 8, true), 1000 + i, `burst event ${i} target_id mismatch`);
  }

  // Enemy records precede the append-only presence suffix on host packets.
  hst.HEAPU32[(hst.BASE + 140) >>> 2] = 1;
  hst.HEAPU32[(hst.BASE + 3684) >>> 2] = 0;
  hst.HEAPU32[(hst.BASE + 3688) >>> 2] = 3;
  hst.setNow(1200); hst.tick();
  const pktHost = hst.sock().out.filter(x => x instanceof Uint8Array && x[0] === 1).at(-1);
  assert.equal(pktHost.length, 336, 'host enemy record or presence suffix missing');
  assert.equal(new DataView(pktHost.buffer).getInt32(332, true), 3, 'presence suffix offset ignored host enemies');
  cli.tick(); cli.sock().emitBin(pktHost);
  assert.equal(cli.HEAPU32[(cli.BASE + 3696) >>> 2], 3, 'host presence suffix not copied after enemy payload');

  // (c) Out-of-order seq dropped; flags=0 must NOT synthesize rx_flags=1.
  const rxBefore = hst.ctx.__mpCoop.rxPackets;
  hst.sock().emitBin(pkt1); // duplicate seq=1 -> dropped!
  assert.equal(hst.ctx.__mpCoop.rxPackets, rxBefore, 'duplicate/reordered seq was not dropped');

  const pkt2 = new Uint8Array(pkt1);
  const dvP2 = new DataView(pkt2.buffer);
  dvP2.setUint32(4, 2, true);      // seq=2
  dvP2.setUint32(20 + 8, 0, true); // flags=0 (not ready)
  hst.sock().emitBin(pkt2);
  assert.equal(dvH.getUint32(1884, true), 0, 'rx_flags forged bit 1 when peer flags=0');

  // A gap of 15 with only the newest 8 ring entries exposes 7 events overwritten before delivery.
  const pkt3 = new Uint8Array(pkt1), dvP3 = new DataView(pkt3.buffer);
  dvP3.setUint32(4, 3, true);
  for (let i = 0; i < 8; i++) dvP3.setUint32(168 + i * 16, 13 + i, true);
  hst.sock().emitBin(pkt3);
  assert.equal(hst.ctx.__mpCoop.lostEvents, 7, 'RX event telemetry did not account for the 8-slot ring gap');
  assert.equal(hst.ctx.__mpCoop.rxEvents, 13, 'RX event telemetry counted ring loss as received events');

  // (c2) Reconnect keeps the relay-assigned role (auto-role peers must not swap pair roles) and retries a stale 'role taken'.
  const auto = makePeer('?coop=RECON');
  assert(!auto.sock().url.includes('role='), 'first connect of an auto-role peer must not name a role');
  auto.sock().emitText({ type: 'welcome', role: 'client', epoch: 1, peers: 2, level: '' });
  auto.sock().emitClose(1006);
  auto.timers.shift()();
  assert(auto.sock().url.includes('role=client'), `reconnect lost the assigned role: ${auto.sock().url}`);
  auto.sock().emitClose(4002);
  assert.notEqual(auto.ctx.__mpCoop.err, 'role taken', 'stale role_taken after a welcomed session was treated as final');
  assert(auto.timers.length > 0, 'stale role_taken after a welcomed session was not retried');
  const fresh = makePeer('?coop=RECON2&coop_role=host');
  fresh.sock().emitClose(4002);
  assert.equal(fresh.ctx.__mpCoop.err, 'role taken', 'role_taken on first join must stay final');

  // (d) Chapter advance follow() + retry on MPFF.send() === false while Client is in mode===3!
  cli.setFfOk(false);
  cli.sock().emitText({ type: 'level', level: 'part1_level2', epoch: 1 });
  cli.setNow(5000);
  cli.tick();
  assert.equal(cli.ffSends.length, 1, 'follow() did not fire on chapter transition in mode 3');
  await new Promise(r => setImmediate(r));   // the refused send settles: jumped stays unset
  cli.setFfOk(true);
  cli.setNow(9000);
  cli.tick();
  assert.equal(cli.ffSends.length, 2, 'follow() failed to retry after MPFF.send() returned false');
  assert(cli.ffSends[1][0].includes('part1_level2'), 'follow() did not target part1_level2');

  // (e) Mobile parity: phone uses 15 Hz sync (66ms), z-index 20 (< #fsguide 30), and host/coop.c caps mobile wire enemies at 16.
  const mob = makePeer('?coop=MOB1&device=phone');
  assert.equal(mob.ctx.__mpCoop.mobile, true, 'phone did not detect mobile mode');
  assert.equal(mob.ctx.__mpCoop.syncHz, 15, 'phone must sync at 15 Hz');
  assert.equal(cli.ctx.__mpCoop.syncHz, 30, 'desktop must sync at 30 Hz');
  assert(coopJS.includes('z-index:20;') && !coopJS.includes('z-index:9000'), '#coop-cap/#coop-hp z-index must stay below #fsguide (30)');
  assert(!coopJS.includes('#coop-in') && !coopJS.includes('backdrop-filter'), 'legacy #coop-in overlay or glassmorphism blur must stay removed');
  assert(coopC.includes('mobile_budget ? 16u : COOP_MAX_ENEMIES'), 'host/coop.c missing 16-enemy mobile budget');

  // (f) Static invariants: zero raw ws.send() outside guarded send(), single linkState writer, no ad-hoc `jumped`.
  const coopNoComments = coopJS.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const rawSends = coopNoComments.match(/\bws\.send\s*\(/g) || [];
  assert.equal(rawSends.length, 1, `expected exactly 1 ws.send() inside guarded send(), found ${rawSends.length}`);
  assert(/function send\s*\([^)]*\)\s*\{[^}]*\bws\.send\s*\(/.test(coopNoComments), 'the sole ws.send() must live inside guarded send()');
  assert(!/\bjumped\b/.test(coopNoComments), 'legacy ad-hoc `jumped` variable must not exist');
  const transMatch = coopNoComments.match(/function transition\s*\([\s\S]*?\n  \}/);
  assert(transMatch, 'missing single-writer transition() helper in web/coop.js');
  const outsideTransition = coopNoComments.replace(transMatch[0], '');
  assert(!/\bst\.linkState\s*=(?!=)/.test(outsideTransition), 'st.linkState mutated outside single-writer transition()');

  // (g) Host monotonic levelEpoch + same-level reload triggers client follow (even when s.level === lv!) + guarded level send.
  const hRel = makePeer('?coop=RELOAD&coop_role=host');
  const cRel = makePeer('?coop=RELOAD&coop_role=client');
  const LS = hRel.ctx.__mpCoop.LINK_STATE;
  assert.equal(hRel.ctx.__mpCoop.linkState, LS.CONNECTING, 'initial linkState must be CONNECTING');
  hRel.sock().emitText({ type: 'welcome', role: 'host', epoch: 1, peers: 1, level: '', levelEpoch: 0 });
  assert.equal(hRel.ctx.__mpCoop.linkState, LS.WAITING_PEER, 'solo host must be WAITING_PEER');
  // Keepalive ping runs even while solo in WAITING_PEER (menu).
  hRel.keepalive();
  assert.equal(hRel.sock().out.at(-1), '{"type":"ping"}', 'keepalive did not send JSON ping while waiting in menu');
  hRel.sock().emitText({ type: 'pong' });
  hRel.sock().emitText({ type: 'peer_joined', role: 'client', epoch: 1 });
  assert.equal(hRel.ctx.__mpCoop.linkState, LS.SYNCING);
  const dvHR = new DataView(hRel.HEAPU8.buffer, hRel.BASE);
  dvHR.setUint32(32, 3, true); // mode = 3 (game)
  dvHR.setUint32(36, 1, true); // flags = COOP_F_READY
  dvHR.setUint32(40, 3, true); // state = COOP_ACTIVE
  dvHR.setInt32(3688, (1 << 16) | 3, true); // Fugitive default (step 3)
  hRel.HEAPU8.set(Buffer.from('part1_level1\0'), hRel.BASE + 1680);

  // Backpressure on guarded level announce: drops without marking sent, then succeeds on next tick!
  hRel.sock().bufferedAmount = 65536;
  hRel.tick();
  assert.equal(hRel.ctx.__mpCoop.levelEpoch, 1);
  assert(!hRel.sock().out.some(x => typeof x === 'string' && x.includes('"type":"level"')), 'level announce bypassed guarded send() under backpressure');
  hRel.sock().bufferedAmount = 0;
  hRel.tick();
  const lvlMsg1 = JSON.parse(hRel.sock().out.filter(x => typeof x === 'string' && x.includes('"type":"level"')).at(-1));
  assert.equal(lvlMsg1.level, 'part1_level1');
  assert.equal(lvlMsg1.epoch, 1);
  assert.equal(lvlMsg1.levelEpoch, 1);
  assert.equal(lvlMsg1.diff, (1 << 16) | 3);

  // Pause and unpause (mode 3 -> 1 -> 3 while COOP_F_READY stays 1) must NOT bump levelEpoch.
  dvHR.setUint32(32, 1, true); hRel.tick();
  dvHR.setUint32(32, 3, true); hRel.tick();
  assert.equal(hRel.ctx.__mpCoop.levelEpoch, 1, 'pause/unpause spuriously bumped levelEpoch');

  // Client joins and adopts initial part1_level1 @ levelEpoch 1 without redundant reload.
  cRel.HEAPU8.set(Buffer.from('part1_level1\0'), cRel.BASE + 1680);
  cRel.sock().emitText({ type: 'welcome', role: 'client', epoch: 1, peers: 2, level: 'part1_level1', levelEpoch: 1 });
  cRel.tick();
  assert.equal(cRel.ctx.__mpCoop.followedLevel, 'part1_level1');
  assert.equal(cRel.ctx.__mpCoop.followedEpoch, 1);
  assert.equal(cRel.ffSends.length, 0, 'initial simultaneous boot redundantly reloaded');

  // Host reloads SAME level (COOP_F_READY drops 1 -> 0 -> 1): levelEpoch becomes 2 and Client MUST reload!
  dvHR.setUint32(36, 0, true); hRel.tick();
  dvHR.setUint32(36, 1, true); hRel.tick();
  assert.equal(hRel.ctx.__mpCoop.levelEpoch, 2, 'Host COOP_F_READY reload did not increment levelEpoch');
  const lvlMsg2 = JSON.parse(hRel.sock().out.filter(x => typeof x === 'string' && x.includes('"level"')).at(-1));
  assert.equal(lvlMsg2.level, 'part1_level1');
  assert.equal(lvlMsg2.levelEpoch, 2);

  cRel.sock().emitText(lvlMsg2);
  assert.equal(cRel.ctx.__mpCoop.linkState, LS.FOLLOW_PENDING, 'same-level newer levelEpoch did not enter FOLLOW_PENDING');
  cRel.tick();
  assert.equal(cRel.ctx.__mpCoop.linkState, LS.FOLLOW_INFLIGHT, 'follow did not enter FOLLOW_INFLIGHT');
  assert.equal(cRel.ffSends.length, 1, 'Client ignored same-level reload with newer levelEpoch');
  assert(cRel.ffSends[0][0].includes('gm_init(part1_level1)'), 'same-level reload did not invoke gm_init(part1_level1)');
  await new Promise(r => setImmediate(r));
  assert.equal(cRel.ctx.__mpCoop.followedLevel, 'part1_level1');
  assert.equal(cRel.ctx.__mpCoop.followedEpoch, 2);
  assert.equal(cRel.ctx.__mpCoop.linkState, LS.SYNCING);

  // A pending=2 pulse while the host keeps control (READY held) is not a reload: live 2026-12-07 it fired on every client
  // reconnect/respawn and drove a client reload loop. The epoch must stay.
  hRel.HEAPU32[(hRel.GS_BASE >>> 2) + 5] = 2; hRel.tick();
  hRel.HEAPU32[(hRel.GS_BASE >>> 2) + 5] = 0; hRel.tick();
  assert.equal(hRel.ctx.__mpCoop.levelEpoch, 2, 'pending=2 pulse with READY held bumped levelEpoch (client reload loop)');
  // Host loads a game of the SAME level (pending===2, control lost, then back) -> levelEpoch becomes 3!
  hRel.HEAPU32[(hRel.GS_BASE >>> 2) + 5] = 2; dvHR.setUint32(36, 0, true); hRel.tick();
  hRel.HEAPU32[(hRel.GS_BASE >>> 2) + 5] = 0; dvHR.setUint32(36, 1, true); hRel.tick();
  assert.equal(hRel.ctx.__mpCoop.levelEpoch, 3, 'Host gamestate pending=2 load did not increment levelEpoch');

  // (h) mode === 2 (graphic novel) handling: skips comic first with !@skipcomic, then sends gm_init as lines[0]!
  cRel.setFfMode(2);
  cRel.sock().emitText({ type: 'level', level: 'part1_level2', epoch: 1, levelEpoch: 4 });
  assert.equal(cRel.ctx.__mpCoop.linkState, LS.FOLLOW_PENDING);
  cRel.setNow(10000);
  cRel.tick();
  assert.equal(cRel.ctx.__mpCoop.linkState, LS.FOLLOW_INFLIGHT);
  assert.deepEqual([...cRel.ffSends.at(-1)], ['!@skipcomic'], 'mode===2 must skip comic first instead of stalling or breaking chapterPick');
  cRel.setFfMode(3); // comic exited
  await new Promise(r => setImmediate(r));
  assert.equal(cRel.ctx.__mpCoop.linkState, LS.FOLLOW_PENDING, 'after comic skip, state must return to FOLLOW_PENDING');
  cRel.setNow(10050); // immediate next tick (no 3s penalty after successful comic skip)
  cRel.tick();
  assert(cRel.ffSends.at(-1)[0].includes('gm_init(part1_level2)'), 'after comic skip, gm_init must be lines[0]');
  await new Promise(r => setImmediate(r));
  assert.equal(cRel.ctx.__mpCoop.followedLevel, 'part1_level2');
  assert.equal(cRel.ctx.__mpCoop.followedEpoch, 4);

  // (i) K_PONG RTT validation/clamp ([0, 1000], reject NaN/negative) + reset of RTT and lead() velocity on peer_left!
  const mkPong = sentMs => {
    const p = new Uint8Array(20); p[0] = 3; // K_PONG
    new DataView(p.buffer).setFloat64(12, sentMs, true);
    return p;
  };
  cRel.setNow(20000);
  cRel.sock().emitBin(mkPong(19955));
  assert.equal(cRel.ctx.__mpCoop.rttMs, 45, 'valid RTT not recorded');
  cRel.sock().emitBin(mkPong(NaN));
  assert.equal(cRel.ctx.__mpCoop.rttMs, 45, 'NaN RTT corrupted rttMs');
  cRel.sock().emitBin(mkPong(20500)); // negative raw RTT (-500)
  assert.equal(cRel.ctx.__mpCoop.rttMs, 45, 'negative RTT corrupted rttMs');
  cRel.sock().emitBin(mkPong(15000)); // huge raw RTT (5000) -> clamped to 1000
  assert.equal(cRel.ctx.__mpCoop.rttMs, 1000, 'huge RTT not clamped to 1000ms');

  // Verify lead() extrapolates with clamped RTT, then resets cleanly on peer_left (no stale velocity jump!).
  const mkHostState = (seq, sentMs, x, hp, diff) => {
    const p = new Uint8Array(304);
    const dv = new DataView(p.buffer);
    p[0] = 1; p[1] = 1; // K_STATE from host
    dv.setUint16(2, 0, true);
    dv.setUint32(4, seq, true);
    dv.setUint32(8, 1, true); // epoch 1
    dv.setFloat64(12, sentMs, true);
    dv.setUint32(20 + 8, 1, true); // COOP_F_READY
    dv.setUint32(20 + 12, 3, true); // COOP_ACTIVE
    dv.setFloat32(20 + 24, x, true); // peer_pos.x
    dv.setFloat32(20 + 88, hp, true); // peer_hp
    p.set(Buffer.from('part1_level2'), 136);
    dv.setInt32(300, diff, true); // peer_difficulty
    return p;
  };
  cRel.sock().emitBin(mkHostState(1, 20000, 10.0, 60, (1 << 16) | 3));
  cRel.sock().emitBin(mkHostState(2, 20100, 10.5, 60, (1 << 16) | 3)); // vx = 5 m/s, owd = min(250, 1000/2)/1000 = 0.25s -> +1.25m
  const dvCR = new DataView(cRel.HEAPU8.buffer, cRel.BASE);
  assert(Math.abs(dvCR.getFloat32(1896, true) - 11.75) < 0.01, `expected lead() x=11.75, got ${dvCR.getFloat32(1896, true)}`);

  // peer_left resets rttMs, linkState -> WAITING_PEER, and lead() prevPos, while preserving followedLevel across brief Host blips!
  cRel.sock().emitText({ type: 'peer_left', role: 'host', epoch: 1 });
  assert.equal(cRel.ctx.__mpCoop.rttMs, 0, 'peer_left did not reset rttMs');
  assert.equal(cRel.ctx.__mpCoop.followedLevel, 'part1_level2', 'peer_left dropped followedLevel (forces needless reload on Host blip)');
  assert.equal(cRel.ctx.__mpCoop.linkState, LS.WAITING_PEER, 'peer_left did not transition to WAITING_PEER');
  cRel.sock().emitText({ type: 'peer_joined', role: 'host', epoch: 1 });
  cRel.sock().emitBin(mkHostState(1, 20150, 11.0, 60, (1 << 16) | 3)); // 50ms after old 20100: MUST NOT extrapolate from old prevPos!
  assert(Math.abs(dvCR.getFloat32(1896, true) - 11.0) < 0.01, `lead() leaked velocity across peer_left: got ${dvCR.getFloat32(1896, true)}`);

  // (j) HUD HP bar scales accurately with real difficulty max HP (60 * mult) and clamps to [0, 100]%.
  const hud = makePeer('?coop=HUDHP&coop_role=client');
  hud.sock().emitText({ type: 'welcome', role: 'client', epoch: 1, peers: 2, level: 'part1_level1', levelEpoch: 1 });
  const dvHud = new DataView(hud.HEAPU8.buffer, hud.BASE);
  dvHud.setUint32(36, 1, true);
  dvHud.setUint32(40, 3, true); // engineState = COOP_ACTIVE
  hud.HEAPU8.set(Buffer.from('part1_level1\0'), hud.BASE + 1680);
  hud.tick();
  const hpCases = [
    [(1 << 16) | 0, 60, 'scaleX(0.5)', 120],   // Fugitive step 0 (2.0x = 120 HP)
    [(1 << 16) | 0, 120, 'scaleX(1)', 120],    // Fugitive step 0 full (not capped at 100!)
    [(1 << 16) | 1, 50, 'scaleX(0.5)', 100],   // Fugitive step 1 (1.667x = 100 HP)
    [(1 << 16) | 2, 40, 'scaleX(0.5)', 80],    // Fugitive step 2 (1.333x = 80 HP)
    [(1 << 16) | 3, 30, 'scaleX(0.5)', 60],    // Fugitive step 3 default (1.0x = 60 HP)
    [(1 << 16) | 4, 24, 'scaleX(0.5)', 48],    // Fugitive step 4 (0.8x = 48 HP)
    [(1 << 16) | 5, 18, 'scaleX(0.5)', 36],    // Fugitive step 5 (0.6x = 36 HP)
    [(1 << 16) | 6, 12, 'scaleX(0.5)', 24],    // Fugitive step 6 (0.4x = 24 HP)
    [(2 << 16) | 0, 24, 'scaleX(1)', 24],      // Hard-Boiled (0.4x = 24 HP)
    [(3 << 16) | 0, 9, 'scaleX(0.5)', 18],     // Dead on Arrival (0.3x = 18 HP)
    [(4 << 16) | 0, 27, 'scaleX(0.5)', 54],    // New York Minute (0.9x = 54 HP)
    [-1, 30, 'scaleX(0.5)', 60],               // Unknown fallback (1.0x = 60 HP)
    [(2 << 16) | 0, 999, 'scaleX(1)', 24],     // Over-max clamped to 100%
    [(2 << 16) | 0, -5, 'scaleX(0)', 24],      // Negative clamped to 0%
  ];
  let seqHud = 1;
  for (const [diff, hp, wantXform, wantMax] of hpCases) {
    hud.setNow(30000 + seqHud * 50);
    const pkt = mkHostState(seqHud++, 30000 + seqHud * 50, 1.0, hp, diff);
    pkt.set(Buffer.from('part1_level1\0'), 136);
    hud.sock().emitBin(pkt);
    hud.draw();
    assert.equal(hud.ctx.__mpCoop.linkState, LS.ACTIVE, 'HUD peer did not reach ACTIVE');
    assert.equal(hud.ctx.__mpCoop.peerMaxHp, wantMax, `peerMaxHp mismatch for diff=0x${(diff >>> 0).toString(16)}`);
    assert.equal(hud.pillEls['.ch-fill'].style.transform, wantXform, `HP bar transform wrong for diff=0x${(diff >>> 0).toString(16)} hp=${hp}`);
  }

  // (k) Hybrid WebRTC P2P DataChannel: WS -> P2P upgrade, unreliable binary delivery, _dropP2p() failover, watchdog & ?coop_p2p=0.
  const rtcInstances = [];
  class FakeDC {
    constructor(label, opts) { this.label = label; this.opts = opts; this.readyState = 'connecting'; this.bufferedAmount = 0; this.binaryType = 'blob'; this.peer = null; }
    send(d) {
      if (this.readyState !== 'open') throw new Error('dc not open');
      const u8 = d instanceof Uint8Array ? d : new Uint8Array(d);
      const ab = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
      this.peer?.onmessage?.({ data: ab });
    }
    close() {
      if (this.readyState === 'closed') return;
      this.readyState = 'closed';
      this.onclose?.();
    }
  }
  class FakeRTCPeerConnection {
    constructor(cfg) { this.cfg = cfg; this.localDescription = null; this.remoteDescription = null; this.iceAdded = []; this.closed = false; this.dc = null; rtcInstances.push(this); }
    createDataChannel(label, opts) { this.dc = new FakeDC(label, opts); return this.dc; }
    async createOffer() { return { type: 'offer', sdp: 'v=0\r\na=fake-offer' }; }
    async createAnswer() { return { type: 'answer', sdp: 'v=0\r\na=fake-answer' }; }
    async setLocalDescription(d) { this.localDescription = d; }
    async setRemoteDescription(d) { this.remoteDescription = d; }
    async addIceCandidate(c) { this.iceAdded.push(c); }
    close() { this.closed = true; this.dc?.close(); }
  }
  const flushMicrotasks = async () => { for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r)); };
  const p2pH = makePeer('?coop=P2P1&coop_role=host', { RTCPeerConnection: FakeRTCPeerConnection });
  const p2pC = makePeer('?coop=P2P1&coop_role=client', { RTCPeerConnection: FakeRTCPeerConnection });
  assert.equal(p2pH.ctx.__mpCoop.transport, 'ws');
  assert.equal(p2pC.ctx.__mpCoop.transport, 'ws');
  // Boot immediately over WS before P2P connects.
  p2pH.sock().emitText({ type: 'welcome', role: 'host', epoch: 1, peers: 2, level: '' });
  p2pC.sock().emitText({ type: 'welcome', role: 'client', epoch: 1, peers: 2, level: '' });
  p2pH.tick(); p2pC.tick();
  assert(p2pH.ctx.__mpCoop.wsTx >= 1, 'host must send immediately over WS before P2P opens');
  await flushMicrotasks();
  const offerTxt = p2pH.sock().out.find(x => typeof x === 'string' && x.includes('"rtc_offer"'));
  assert(offerTxt, 'host did not emit rtc_offer on connect');
  const hostPc = rtcInstances[0];
  assert.deepEqual({ ...hostPc.dc.opts }, { ordered: false, maxRetransmits: 0 }, 'DataChannel must be unreliable/unordered');
  // Relay rtc_offer (with server epoch) + early ICE to client.
  p2pC.sock().emitText({ type: 'rtc_ice', cand: { candidate: 'candidate:early', sdpMid: '0', sdpMLineIndex: 0 }, epoch: 1 });
  p2pC.sock().emitText({ ...JSON.parse(offerTxt), epoch: 1 });
  await flushMicrotasks();
  const clientPc = rtcInstances[1];
  assert.equal(clientPc.iceAdded.length, 1, 'client did not flush queued remote ICE after setRemoteDescription');
  const ansTxt = p2pC.sock().out.find(x => typeof x === 'string' && x.includes('"rtc_answer"'));
  assert(ansTxt, 'client did not emit rtc_answer');
  p2pH.sock().emitText({ ...JSON.parse(ansTxt), epoch: 1 });
  await flushMicrotasks();
  // Wire the bidirectional DataChannel pair and open it!
  const clientDc = new FakeDC('mp-state', hostPc.dc.opts);
  hostPc.dc.peer = clientDc; clientDc.peer = hostPc.dc;
  clientPc.ondatachannel?.({ channel: clientDc });
  hostPc.dc.readyState = 'open'; clientDc.readyState = 'open';
  hostPc.dc.onopen?.(); clientDc.onopen?.();
  assert.equal(p2pH.ctx.__mpCoop.transport, 'p2p', 'host did not switch to p2p on dc.onopen');
  assert.equal(p2pC.ctx.__mpCoop.transport, 'p2p', 'client did not switch to p2p on dc.onopen');
  // Binary K_STATE flows strictly over P2P (wsTx unchanged, p2pTx/p2pRx increment!).
  const wsTxBefore = p2pH.ctx.__mpCoop.wsTx, wsRxBefore = p2pC.ctx.__mpCoop.wsRx;
  p2pH.setNow(2000); p2pC.setNow(2000);
  p2pH.tick();
  assert.equal(p2pH.ctx.__mpCoop.p2pTx, 1, 'host did not send K_STATE over P2P DataChannel');
  assert.equal(p2pC.ctx.__mpCoop.p2pRx, 1, 'client did not receive K_STATE over P2P DataChannel');
  assert.equal(p2pH.ctx.__mpCoop.wsTx, wsTxBefore, 'host duplicated P2P packet onto WS');
  assert.equal(p2pC.ctx.__mpCoop.wsRx, wsRxBefore, 'client wsRx incremented for P2P packet');
  // P2P backpressure (>=16 KiB): must drop stale K_STATE instead of poisoning TCP WS!
  const dropBefore = p2pH.ctx.__mpCoop.droppedPackets;
  hostPc.dc.bufferedAmount = 16384;
  p2pH.tick();
  assert.equal(p2pH.ctx.__mpCoop.droppedPackets, dropBefore + 1, 'P2P backpressure did not drop stale snapshot');
  assert.equal(p2pH.ctx.__mpCoop.p2pTx, 1, 'P2P sent despite bufferedAmount >= 16384');
  assert.equal(p2pH.ctx.__mpCoop.wsTx, wsTxBefore, 'P2P backpressure leaked stale snapshot onto TCP WS');
  hostPc.dc.bufferedAmount = 0;
  // Transient P2P drop (not _dropP2p): reverts to WS immediately, then auto-renegotiates P2P after 5s backoff.
  const rtcBeforeRetry = rtcInstances.length;
  hostPc.dc.close();
  assert.equal(p2pH.ctx.__mpCoop.transport, 'ws', 'dc.close did not revert transport to ws');
  p2pH.setNow(6999); p2pH.tick();
  assert.equal(rtcInstances.length, rtcBeforeRetry, 'P2P retried before 5s backoff elapsed');
  p2pH.setNow(7001); p2pH.tick();
  await flushMicrotasks();
  assert.equal(rtcInstances.length, rtcBeforeRetry + 1, 'Host did not auto-renegotiate P2P after 5s backoff');
  const hostPc2 = rtcInstances[rtcInstances.length - 1];
  // Instant zero-glitch failover via _dropP2p(): suppresses P2P and immediately resumes over WS (no auto-retry).
  const wsTxBeforeDrop = p2pH.ctx.__mpCoop.wsTx;
  p2pH.ctx.__mpCoop._dropP2p();
  assert.equal(p2pH.ctx.__mpCoop.transport, 'ws', '_dropP2p did not revert transport to ws');
  assert(hostPc2.closed, '_dropP2p did not close RTCPeerConnection');
  p2pH.tick();
  assert.equal(p2pH.ctx.__mpCoop.wsTx, wsTxBeforeDrop + 1, 'host did not immediately resume binary TX over WS after _dropP2p');
  assert.equal(p2pH.ctx.__mpCoop.p2pTx, 1, 'p2pTx kept incrementing after _dropP2p');
  p2pH.setNow(50000); p2pH.tick();
  assert.equal(rtcInstances.length, rtcBeforeRetry + 1, '_dropP2p suppression was violated by auto-retry');
  // WS binary backpressure (>=16 KiB) drops K_STATE while keeping 48 KiB headroom for control JSON (<64 KiB).
  const wsDropBefore = p2pH.ctx.__mpCoop.droppedPackets, wsTxBeforeBp = p2pH.ctx.__mpCoop.wsTx;
  p2pH.sock().bufferedAmount = 20000;
  p2pH.tick();
  assert.equal(p2pH.ctx.__mpCoop.droppedPackets, wsDropBefore + 1, 'WS >=16KiB did not drop K_STATE');
  assert.equal(p2pH.ctx.__mpCoop.wsTx, wsTxBeforeBp, 'WS sent K_STATE despite bufferedAmount >= 16384');
  const outBeforeCtrl = p2pH.sock().out.length;
  assert.equal(p2pH.ctx.__mpCoop.kickPartner(), true, 'control JSON was blocked below 64 KiB');
  assert.equal(p2pH.sock().out.length, outBeforeCtrl + 1, 'control JSON did not send with 20 KiB buffered');
  p2pH.sock().bufferedAmount = 0;
  // 10,000-tick sustained zero-leak stress test (host <-> client binary exchange + clean disconnect).
  const stressH = makePeer('?coop=STRS&coop_role=host&coop_p2p=0');
  const stressC = makePeer('?coop=STRS&coop_role=client&coop_p2p=0');
  stressH.sock().emitText({ type: 'welcome', role: 'host', epoch: 1, peers: 2, level: '' });
  stressC.sock().emitText({ type: 'welcome', role: 'client', epoch: 1, peers: 2, level: '' });
  for (let i = 1; i <= 10000; i++) {
    stressH.setNow(i * 33); stressC.setNow(i * 33);
    stressH.tick();
    const pkt = stressH.sock().out.pop();
    assert(pkt instanceof Uint8Array, `stress tick ${i} did not emit binary K_STATE`);
    stressC.sock().emitBin(pkt);
  }
  assert.equal(stressH.ctx.__mpCoop.txPackets, 10000, '10k stress txPackets mismatch');
  assert.equal(stressC.ctx.__mpCoop.rxPackets, 10000, '10k stress rxPackets mismatch');
  assert.equal(stressH.ctx.__mpCoop.droppedPackets, 0, '10k stress unexpected drops');
  stressC.sock().emitClose(4006, 'host_ended');
  assert.equal(stressC.ctx.__mpCoop.linkState, 'off', 'clean disconnect after 10k ticks did not reach off');
  // Watchdog: client on P2P with no P2P RX for >1500ms reverts cleanly to WS.
  p2pC.setNow(3600);
  p2pC.tick();
  assert.equal(p2pC.ctx.__mpCoop.transport, 'ws', 'P2P 1500ms stall watchdog did not revert to ws');
  // ?coop_p2p=0 disables P2P completely.
  const rtcCountBefore = rtcInstances.length;
  const noP2p = makePeer('?coop=NOP2P&coop_role=host&coop_p2p=0', { RTCPeerConnection: FakeRTCPeerConnection });
  noP2p.sock().emitText({ type: 'welcome', role: 'host', epoch: 1, peers: 2, level: '' });
  await flushMicrotasks();
  assert.equal(rtcInstances.length, rtcCountBefore, '?coop_p2p=0 still constructed RTCPeerConnection');

  // (l) RFC 3550 jitter estimation + true engine velocity lead() with <=0.9m cap.
  const jit = makePeer('?coop=JIT1&coop_role=client');
  jit.sock().emitText({ type: 'welcome', role: 'client', epoch: 1, peers: 2, level: 'part1_level1', levelEpoch: 1 });
  jit.tick();
  jit.setNow(10000);
  jit.sock().emitBin(mkPong(9900)); // rttMs = 100
  assert.equal(jit.ctx.__mpCoop.rttMs, 100);
  const mkVelState = (seq, sentMs, x, vx, vz = 0, flags = 1) => {
    const p = mkHostState(seq, sentMs, x, 60, (1 << 16) | 3);
    const dv = new DataView(p.buffer);
    dv.setUint32(20 + 8, flags, true);
    dv.setFloat32(20 + 72, vx, true);
    dv.setFloat32(20 + 80, vz, true);
    p.set(Buffer.from('part1_level1\0'), 136);
    return p;
  };
  // Alternating transit times (50, 82, 50, 82 ms -> |D| = 32 ms each step) build positive RFC 3550 jitterMs.
  jit.setNow(10050); jit.sock().emitBin(mkVelState(1, 10000, 20.0, 4.0, 0.0));
  const dvJ = new DataView(jit.HEAPU8.buffer, jit.BASE);
  // First packet with true engine vx=4.0 at rtt=100ms, jitter=0 -> owd=0.05s -> +0.20m even without prevPos!
  assert(Math.abs(dvJ.getFloat32(1896, true) - 20.20) < 0.01, `true peer_vel lead failed on 1st pkt: got ${dvJ.getFloat32(1896, true)}`);
  jit.setNow(10132); jit.sock().emitBin(mkVelState(2, 10050, 20.2, 4.0, 0.0)); // transit 82, |D|=32 -> J=2
  jit.setNow(10150); jit.sock().emitBin(mkVelState(3, 10100, 20.4, 4.0, 0.0)); // transit 50, |D|=32 -> J=3.875
  jit.setNow(10232); jit.sock().emitBin(mkVelState(4, 10150, 20.6, 4.0, 0.0)); // transit 82, |D|=32 -> J=5.63
  assert(jit.ctx.__mpCoop.jitterMs >= 5 && jit.ctx.__mpCoop.jitterMs <= 6, `RFC 3550 jitterMs unexpected: ${jit.ctx.__mpCoop.jitterMs}`);
  // High velocity + high RTT caps horizontal lead displacement strictly at <= 0.9 m.
  jit.setNow(10500); jit.sock().emitBin(mkPong(10100)); // rttMs = 400
  jit.setNow(10550); jit.sock().emitBin(mkVelState(5, 10500, 30.0, 10.0, 0.0)); // raw 10*0.20=2.0m -> capped at 0.9m
  assert(Math.abs(dvJ.getFloat32(1896, true) - 30.9) < 0.01, `lead() did not cap displacement at 0.9m: got ${dvJ.getFloat32(1896, true)}`);
  jit.sock().emitText({ type: 'peer_left', role: 'host', epoch: 1 });
  assert.equal(jit.ctx.__mpCoop.jitterMs, 0, 'peer_left did not reset jitterMs');

  // (m) 3D->2D Diegetic Noir Waypoint & _rn_coop_hud_data counters (on-screen, behind-camera edge flip, downed beacon).
  const wp = makePeer('?coop=WP1&coop_role=client', { withCam: true, withHud: true, canvasRect: { left: 0, top: 0, width: 1280, height: 720 } });
  wp.sock().emitText({ type: 'welcome', role: 'client', epoch: 1, peers: 2, level: 'part1_level1', levelEpoch: 1 });
  const dvWp = new DataView(wp.HEAPU8.buffer, wp.BASE);
  dvWp.setUint32(36, 1, true); // COOP_F_READY
  dvWp.setUint32(40, 3, true); // engineState = COOP_ACTIVE
  wp.HEAPU8.set(Buffer.from('part1_level1\0'), wp.BASE + 1680);
  // Write _rn_coop_cam: identity V, D3D8 LH perspective P (fovY=90 deg -> yScale=1, aspect=16/9 -> xScale=9/16, zn=0.1, zf=100).
  const camU = wp.CAM_BASE >>> 2;
  wp.HEAPU32[camU] = 2; // even seq
  wp.HEAPU32[camU + 1] = 10; // frame > 0
  const V = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const zn = 0.1, zf = 100, yScale = 1, xScale = 720 / 1280;
  const P = [xScale, 0, 0, 0, 0, yScale, 0, 0, 0, 0, zf / (zf - zn), 1, 0, 0, -zn * zf / (zf - zn), 0];
  for (let i = 0; i < 16; i++) { wp.HEAPF32[camU + 2 + i] = V[i]; wp.HEAPF32[camU + 18 + i] = P[i]; }
  wp.HEAPF32[camU + 34] = 0; wp.HEAPF32[camU + 35] = 0; wp.HEAPF32[camU + 36] = 1280; wp.HEAPF32[camU + 37] = 720;
  const setHud = (valid, px, py, pz, dist, smooth = 12, snaps = 3, pulses = 7) => {
    const h = wp.HUD_BASE >>> 2;
    wp.HEAPU32[h] = 2; wp.HEAPU32[h + 1] = valid;
    wp.HEAPF32[h + 2] = px; wp.HEAPF32[h + 3] = py; wp.HEAPF32[h + 4] = pz; wp.HEAPF32[h + 5] = dist;
    wp.HEAPU32[h + 6] = smooth; wp.HEAPU32[h + 7] = snaps; wp.HEAPU32[h + 8] = pulses;
  };
  setHud(1, 0, 0, 10, 10, 42, 5, 19);
  wp.tick();
  assert.equal(wp.ctx.__mpCoop.enSmoothSteps, 42, 'enSmoothSteps not read from _rn_coop_hud_data');
  assert.equal(wp.ctx.__mpCoop.enHardSnaps, 5, 'enHardSnaps not read from _rn_coop_hud_data');
  assert.equal(wp.ctx.__mpCoop.enFirePulses, 19, 'enFirePulses not read from _rn_coop_hud_data');
  wp.sock().emitBin(mkVelState(1, 1000, 0, 0, 0, 1));
  // On-screen straight ahead at z=+10 (head y=1.85 -> above center y=360).
  wp.stepRaf();
  assert.equal(wp.ctx.__mpCoop.waypoint.visible, true);
  assert.equal(wp.ctx.__mpCoop.waypoint.offscreen, false);
  assert.equal(wp.ctx.__mpCoop.waypoint.x, 640);
  assert(wp.ctx.__mpCoop.waypoint.y < 360 && wp.ctx.__mpCoop.waypoint.y > 250, `expected head y above center, got ${wp.ctx.__mpCoop.waypoint.y}`);
  assert.equal(wp.ctx.__mpCoop.waypoint.downed, false);
  assert.equal(wp.wpEls['.cw-lbl'].textContent, 'PARTNER');
  setHud(1, 0, 0, 14, 14);
  wp.stepRaf();
  assert.equal(wp.wpEls['.cw-lbl'].textContent, 'PARTNER · 14M');
  // Behind camera (z=-10, x=+3 at eye level -> to the RIGHT and behind): must clamp to RIGHT edge (NOT flipped left!).
  setHud(1, 3, -1.85, -10, 10.4);
  wp.stepRaf();
  assert.equal(wp.ctx.__mpCoop.waypoint.visible, true);
  assert.equal(wp.ctx.__mpCoop.waypoint.offscreen, true);
  assert(wp.ctx.__mpCoop.waypoint.x > 1200, `behind-camera right partner flipped left: x=${wp.ctx.__mpCoop.waypoint.x}`);
  // Close normal partner (<4m, on-screen, healthy) hides waypoint to keep the frame clean.
  setHud(1, 0, 0, 2.5, 2.5);
  wp.stepRaf();
  assert.equal(wp.ctx.__mpCoop.waypoint.visible, false, 'close healthy partner waypoint should hide under 4m');
  assert.equal(wp.wpEls['.cw-m'].style.display, 'none');
  // Partner DOWNED (peerFlags & 16) close at 1.2m -> steady crimson REVIVE beacon, opacity 1 (never hidden!).
  setHud(1, 0, 0, 1.2, 1.2);
  wp.sock().emitBin(mkVelState(2, 1050, 0, 0, 0, 1 | 16));
  wp.stepRaf();
  assert.equal(wp.ctx.__mpCoop.waypoint.downed, true);
  assert.equal(wp.ctx.__mpCoop.waypoint.visible, true);
  assert.equal(wp.wpEls['.cw-m'].style.opacity, '1', 'downed beacon must stay full opacity even when <4m');
  assert.equal(wp.wpEls['.cw-lbl'].textContent, 'REVIVE · HOLD USE · 1M');
  assert.equal(wp.wpEls['.cw-fill'].style.transform, 'scaleX(1)', 'waypoint HP fill should use scaleX transform');
  assert(wp.wpEls['.cw-m'].className.includes('downed'), 'downed beacon missing downed class');
  // Invalid hud_data hides waypoint cleanly.
  setHud(0, 0, 0, 5, 5);
  wp.stepRaf();
  assert.equal(wp.ctx.__mpCoop.waypoint.visible, false);
  assert.equal(wp.wpEls['.cw-m'].style.display, 'none');

  // (n) Drop-in Solo -> Open Room -> AFK pause during loading/menu -> AFK kick in ACTIVE -> 4003/4004 unlock menu + 8-entry cmd ring.
  const solo = makePeer('?coop_afk_ms=4000');
  assert.equal(solo.ctx.__mpCoop.room, '', 'solo boot must not auto-join a room');
  assert.equal(solo.sock(), null, 'solo boot must not open WebSocket before opt-in');
  assert.equal(solo.rafCount(), 0, 'wpLoop must not schedule rAF while Solo');
  solo.tick();
  assert.equal(solo.ctx.__mpCoop.menuBridge, true, 'MenuBridge v2 not detected');
  // Queue 2 commands in the 8-entry ring before a single JS tick: MCMD_TOGGLE(God=1) + MCMD_TOGGLE_ROOM(open)!
  solo.HEAPU32[(solo.MB_BASE + 64) >>> 2] = 8; // slot 0: MCMD_TOGGLE
  solo.HEAPU32[(solo.MB_BASE + 96) >>> 2] = (10 << 8) | 1;
  solo.HEAPU32[(solo.MB_BASE + 68) >>> 2] = 2; // slot 1: MCMD_TOGGLE_ROOM
  solo.HEAPU32[(solo.MB_BASE + 100) >>> 2] = 0;
  Atomics.store(solo.HEAPU32, (solo.MB_BASE + 12) >>> 2, 2); // cmd_head = 2
  solo.tick();
  assert.equal(solo.ctx.__mpCoop.cheatsMask & 1, 1, 'ring dropped first command (God toggle)');
  assert(solo.ctx.__mpCoop.room.length === 6, `drop-in openRoom did not allocate 6-char room: ${solo.ctx.__mpCoop.room}`);
  assert(solo.sock() !== null, 'drop-in openRoom did not open WebSocket');
  solo.sock().emitText({ type: 'welcome', role: 'host', epoch: 1, peers: 2, level: '' });
  const mkClientPkt = (seq, ms, x) => { const p = mkVelState(seq, ms, x, 0, 0, 1); p[1] = 2; new DataView(p.buffer).setUint32(20 + 4, 3, true); return p; };
  // While Host is in menu/SYNCING (not ACTIVE in level), AFK timer MUST stay paused!
  solo.setNow(1000);
  solo.sock().emitBin(mkClientPkt(1, 1000, 5));
  solo.setNow(10000);
  solo.tick();
  assert(!solo.sock().out.some(x => typeof x === 'string' && x.includes('"kick"')), 'Host kicked P2 while not ACTIVE in same level!');
  // Now put Host ACTIVE in part1_level1 (engineState=3, localFlags=1, level=part1_level1) -> AFK timer ticks and kicks!
  const dvS = new DataView(solo.HEAPU8.buffer, solo.BASE);
  dvS.setUint32(32, 3, true); dvS.setUint32(36, 1, true); dvS.setUint32(40, 3, true);
  solo.HEAPU8.set(Buffer.from('part1_level1\0'), solo.BASE + 1680);
  solo.setNow(11000);
  solo.sock().emitBin(mkClientPkt(2, 11000, 5));
  solo.tick();
  solo.setNow(13500);
  solo.sock().emitBin(mkClientPkt(3, 13500, 5)); // still at x=5 (fresh RX, zero movement)
  solo.tick();
  assert(solo.sock().out.some(x => typeof x === 'string' && x.includes('"afk_warn"')), 'Host did not emit afk_warn at warn threshold');
  solo.setNow(15200);
  solo.sock().emitBin(mkClientPkt(4, 15200, 5)); // still at x=5 -> 4.2s idle > 4s timeout -> kick!
  solo.tick();
  assert(solo.sock().out.some(x => typeof x === 'string' && x.includes('"kick"') && x.includes('"afk"')), 'Host did not emit kick(afk) at timeout');
  // Client receiving 4003 kicked_afk drops cleanly to Solo with ZERO reconnect timer!
  // 2-game split: AFK kick while in the Menu must NOT touch MPFF; mid-level it reloads the chapter solo.
  const kickedMenu = makePeer('?coop=AFK1&coop_role=client');
  kickedMenu.setFfLevel(''); kickedMenu.setFfMode(1); // parked in the menu, no live level
  kickedMenu.sock().emitText({ type: 'welcome', role: 'client', epoch: 1, peers: 2, level: '' });
  kickedMenu.timers.length = 0;
  kickedMenu.sock().emitText({ type: 'kicked', reason: 'afk' });
  kickedMenu.sock().emitClose(4003, 'kicked_afk');
  assert.equal(kickedMenu.ctx.__mpCoop.linkState, kickedMenu.ctx.__mpCoop.LINK_STATE.OFF, 'kicked client did not transition to OFF');
  assert.equal(kickedMenu.ctx.__mpCoop.room, '', 'kicked client kept stale room');
  assert.equal(kickedMenu.ctx.__mpCoop.role, '', 'kicked client left role locked');
  assert.equal(kickedMenu.cap._qMap['.cc-txt'].textContent, 'DROPPED FOR BEING IDLE');
  assert.equal(kickedMenu.ffSends.length, 0, 'menu AFK kick must not call MPFF.send');
  const menuSock = kickedMenu.sock();
  for (const fn of kickedMenu.timers.splice(0)) fn();
  assert.equal(kickedMenu.sock(), menuSock, 'kicked client reconnected after 4003');
  // Mid-level AFK kick (makePeer defaults ffLevel='part1_level1'): solo split caption + chapter reload.
  const kickedCli = makePeer('?coop=AFK2&coop_role=client');
  kickedCli.sock().emitText({ type: 'welcome', role: 'client', epoch: 1, peers: 2, level: '' });
  kickedCli.timers.length = 0;
  const oldSock = kickedCli.sock();
  kickedCli.sock().emitClose(4003, 'kicked_afk');
  assert.equal(kickedCli.cap._qMap['.cc-txt'].textContent, 'DROPPED FOR BEING IDLE · SOLO');
  assert(kickedCli.ffSends.length === 1 && kickedCli.ffSends[0][0].includes('gm_init(part1_level1)'), 'mid-level AFK kick did not reload the chapter solo');
  for (const fn of kickedCli.timers.splice(0)) fn();
  assert.equal(kickedCli.sock(), oldSock, 'mid-level kicked client reconnected after 4003');
  // Failed interactive join (4004 no host / 4001 room full) MUST unlock Solo menu (role === '')!
  const typoJoin = makePeer('');
  typoJoin.ctx.__mpCoop.joinRoom('ZZZZZZ');
  assert(typoJoin.sock().url.includes('strict=1'), 'interactive joinRoom must pass strict=1');
  typoJoin.sock().emitClose(4004, 'no host');
  assert.equal(typoJoin.ctx.__mpCoop.role, '', '4004 no_host left Co-op menu locked in client role');
  assert.equal(typoJoin.ctx.__mpCoop.room, '', '4004 no_host kept stale room');
  assert.equal(typoJoin.cap._qMap['.cc-txt'].textContent, 'GAME NOT FOUND');

  // (o) The state a room shows is the text of native lines (MenuBridge): 100 at +152, 101 at +216, tooltips +632, +728, +824. No page overlay.
  //     + mid-level join sync (never skip gm_init when GSF_LEVEL already active at WELCOME).
  const pHost = makePeer('?coop=ROOM1&coop_role=host');
  const lines = p => [p.mbText(152, 64), p.mbText(216, 32), p.mbText(824, 96)];
  pHost.setGsMode(1); // the menu is on screen
  pHost.tick();
  pHost.sock().emitText({ type: 'welcome', role: 'host', epoch: 1, peers: 1, level: '' });
  assert.deepEqual(lines(pHost), ['Invite ROOM1', 'End Co-op', 'Invite a friend or start playing - they join you']);
  assert.equal(pHost.rafCount(), 0, 'wpLoop must not run while waiting 1/2');
  pHost.sock().emitText({ type: 'peer_joined', role: 'client', epoch: 1 });
  assert.deepEqual(lines(pHost), ['Game ROOM1', 'End Co-op', 'Partner joined - waiting for Ready']);
  pHost.sock().emitText({ type: 'ready', ready: true });
  assert.equal(lines(pHost)[2], 'Partner ready - pick a chapter or New Game');
  pHost.ctx.__mpCoop.leaveRoom(true);
  assert.deepEqual(lines(pHost).slice(0, 2), ['Quick Join', 'Host Game']);
  assert(!/coop-pill/.test(coopJS), 'a room\'s state belongs to the native menu, not to a page overlay');

  const midJoin = makePeer('');
  midJoin.setFfFlags(3); // GSF_LEVEL | GSF_PLAYER already active (mid-level Solo/Pause)
  midJoin.setFfLevel('part1_level1');
  midJoin.ctx.__mpCoop.joinRoom('MID01');
  midJoin.sock().emitText({ type: 'welcome', role: 'client', epoch: 1, peers: 2, level: 'part1_level1', levelEpoch: 1 });
  assert.equal(midJoin.ctx.__mpCoop.followedLevel, '', 'mid-level WELCOME skipped reloading same chapter');
  midJoin.tick();
  assert.equal(midJoin.ffSends.length, 1, 'mid-level join did not invoke gm_init to sync with host');
  assert(midJoin.ffSends[0].some(l => l.includes('gm_init(part1_level1)')), 'mid-level join did not gm_init(part1_level1)');

  // (p) Solo boot: the lobby browser is menu-only, public by default (?coop= boots private), polls /ws/lobbies.
  const storeMock = () => { const m = new Map(); return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); }, removeItem: k => { m.delete(k); } }; };
  let lobPolls = 0;
  const soloPub = makePeer('', {
    fetch: async () => { lobPolls++; return { ok: true, json: async () => ({ ok: true, lobbies: [{ room: 'OPEN01', level: 'part1_level1', inGame: true, shareCheats: false }] }) }; },
    sessionStorage: storeMock(),
  });
  assert.equal(soloPub.ctx.__mpCoop.room, '', 'solo boot must not auto-join');
  assert.equal(soloPub.ctx.__mpCoop.isPublic, true, 'solo boot must default to a public game');
  const privBoot = makePeer('?coop=PRIV1');
  assert.equal(privBoot.ctx.__mpCoop.isPublic, false, '?coop= invite boot must stay private');
  soloPub.setGsMode(1); // Menu
  soloPub.draw(); soloPub.tick();
  await new Promise(r => setImmediate(r));
  const card = soloPub.divs.find(d => d.id === 'coop-lobby'), q$ = s => card._qMap[s];
  assert.equal(lobPolls, 1, 'the open-games card did not ask for the games');
  assert.equal(card.hasAttribute('data-show'), true, 'the open-games card is not on the menu');
  assert.equal(q$('.cl-cnt').textContent, '1 OPEN');
  assert(q$('.cl-list').innerHTML.includes('data-room="OPEN01"'), 'the open game has no JOIN');
  soloPub.setGsMode(3); soloPub.draw();
  assert.equal(card.hasAttribute('data-show'), false, 'the card leaked into play');
  soloPub.setGsMode(1); soloPub.draw();
  await new Promise(r => setImmediate(r));
  lobPolls = 0;
  soloPub.HEAPU32[(soloPub.MB_BASE + PARSED_MB.cmdType) >>> 2] = PARSED_MCMD.OPEN_LOBBIES;
  soloPub.setNow(20000);
  Atomics.store(soloPub.HEAPU32, (soloPub.MB_BASE + PARSED_MB.cmdHead) >>> 2, 1);
  soloPub.tick();
  await new Promise(r => setImmediate(r));
  assert.equal(lobPolls, 1, 'MCMD_OPEN_LOBBIES did not poll /ws/lobbies');
  assert.equal(soloPub.mbText(248, 64), 'Part I - Ch. 1 [Playing]', 'the open game is not the first line of Open Games');

  // (q) quickJoin(): prefers an inGame:true lobby and skips rooms banned by a previous 4003 manual kick.
  const ssQj = storeMock();
  const qj = makePeer('', {
    fetch: async () => ({ ok: true, json: async () => ({ ok: true, lobbies: [{ room: 'GAME01', level: '', inGame: false, shareCheats: false }, { room: 'GAME02', level: 'part1_level1', inGame: true, shareCheats: false }] }) }),
    sessionStorage: ssQj,
  });
  qj.ctx.__mpCoop.lobbies = [{ room: 'GAME01', level: '', inGame: false, shareCheats: false }, { room: 'GAME02', level: 'part1_level1', inGame: true, shareCheats: false }];
  await qj.ctx.__mpCoop.quickJoin();
  assert(qj.sock().url.includes('/ws/GAME02'), `quickJoin did not prefer the inGame lobby: ${qj.sock().url}`);
  assert.equal(qj.ctx.__mpCoop.role, 'client');
  // Host manual kick (4003) bans the room for this browser session (sessionStorage), quickJoin then skips it.
  qj.setFfLevel(''); // stay out of the live-level split path; the ban itself is what is under test here
  qj.sock().emitText({ type: 'kicked', reason: 'host' });
  qj.sock().emitClose(4003, 'kicked');
  assert.equal(qj.ctx.__mpCoop.linkState, qj.ctx.__mpCoop.LINK_STATE.OFF);
  assert((JSON.parse(ssQj.getItem('mp.coop.banned')) || []).includes('GAME02'), '4003 manual kick did not persist the room ban');
  qj.ctx.__mpCoop.lobbies = [{ room: 'GAME02', level: 'part1_level1', inGame: true, shareCheats: false }, { room: 'GAME01', level: '', inGame: false, shareCheats: false }];
  await qj.ctx.__mpCoop.quickJoin();
  assert(qj.sock().url.includes('/ws/GAME01'), `quickJoin rejoined a 4003-banned room: ${qj.sock().url}`);
  assert(!qj.sock().url.includes('GAME02'), 'quickJoin URL referenced the banned room');

  // (q2) Online count and Quick Join with nobody waiting: a relay without the count shows none, the count needs 2, two quick rooms meet.
  const qmUrls = [];
  let qmAnswer = { ok: true, lobbies: [] };
  const qm = makePeer('', { fetch: async u => { qmUrls.push(String(u)); return { ok: true, json: async () => qmAnswer }; }, sessionStorage: storeMock() });
  const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r)); };
  qm.setFfLevel(''); qm.setGsMode(1); qm.tick(); await qm.ctx.__mpCoop.refreshLobbies(); await settle();
  assert(/^\/ws\/lobbies\?p=[\w-]{16}$/.test(qmUrls[0]), `the menu poll carries no page id: ${qmUrls[0]}`);
  assert.equal(qm.ctx.__mpCoop.online, 0, 'an answer without online must stay unknown');
  const shown = () => qm.HEAPU32[(qm.MB_BASE + 1496) >>> 2];   // MenuBridge.online; host/cheats.c shows it from 2 up
  qmAnswer = { ok: true, lobbies: [], online: 1 };
  await qm.ctx.__mpCoop.refreshLobbies(); assert.equal(shown(), 1);
  qmAnswer = { ok: true, lobbies: [], online: 7 };
  await qm.ctx.__mpCoop.refreshLobbies(); assert.equal(shown(), 7);
  await qm.ctx.__mpCoop.quickJoin();
  const own = qm.ctx.__mpCoop.room;
  assert(own && qm.ctx.__mpCoop.role === 'host' && qm.ctx.__mpCoop.isPublic, 'Quick Join with no games did not open a public one');
  const mineRow = { room: own, level: '', inGame: false, quick: true, since: 200 };
  qmAnswer = { ok: true, online: 7, lobbies: [mineRow, { room: 'NEWER1', level: '', inGame: false, quick: true, since: 300 }] };
  await qm.ctx.__mpCoop.refreshLobbies(); qm.draw();
  assert.equal(qm.ctx.__mpCoop.room, own, 'the older quick room must stay');
  qmAnswer = { ok: true, online: 7, lobbies: [mineRow, { room: 'OLDER1', level: '', inGame: false, quick: true, since: 100 }] };
  await qm.ctx.__mpCoop.refreshLobbies(); qm.draw();
  assert.equal(qm.ctx.__mpCoop.room, 'OLDER1', 'the newer quick room did not go to the older one');
  assert.equal(qm.ctx.__mpCoop.role, 'client');

  // (r) 2-game split: Client-side drops reload the live chapter solo via MPFF; the Host side sends host_end and never touches MPFF.
  const lvCli = makePeer('?coop=LEAVE1&coop_role=client'); // mid-level by default (ffLevel=part1_level1)
  lvCli.sock().emitText({ type: 'welcome', role: 'client', epoch: 1, peers: 2, level: '' });
  lvCli.ctx.__mpCoop.leaveRoom();
  assert.equal(lvCli.ffSends.length, 0, 'client leaveRoom sent the solo gm_init before its 1 s grace');
  for (const fn of lvCli.timers.splice(0)) fn();
  for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r));
  assert(lvCli.ffSends.length === 1 && lvCli.ffSends[0][0].includes('gm_init(part1_level1)'), 'client leaveRoom did not reload the chapter solo');
  // Leave then Join inside the grace: no solo gm_init (the rejoin's in-place S_LoadGame would wait behind a whole level load).
  const lvRj = makePeer('?coop=LEAVE3&coop_role=client');
  lvRj.sock().emitText({ type: 'welcome', role: 'client', epoch: 1, peers: 2, level: '' });
  lvRj.ctx.__mpCoop.leaveRoom();
  lvRj.ctx.__mpCoop.joinRoom('LEAVE3');
  for (const fn of lvRj.timers.splice(0)) fn();
  for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r));
  assert.equal(lvRj.ffSends.filter(l => l.some(x => /gm_init/.test(x))).length, 0, 'a Join inside the leave grace still reloaded the chapter solo');
  assert.equal(lvCli.cap._qMap['.cc-txt'].textContent, 'LEFT CO-OP · LOADING SOLO');
  const lvHost = makePeer('?coop=LEAVE2&coop_role=host');
  lvHost.sock().emitText({ type: 'welcome', role: 'host', epoch: 1, peers: 2, level: '' });
  lvHost.ctx.__mpCoop.leaveRoom();
  assert(lvHost.sock().out.some(x => typeof x === 'string' && x.includes('"type":"host_end"')), 'host leaveRoom did not send host_end');
  assert.equal(lvHost.ffSends.length, 0, 'host leaveRoom must not call MPFF.send');
  // Client mid-level manual 4003: room lands on the ban list AND the chapter reloads solo.
  const ssKick = storeMock();
  const kbCli = makePeer('?coop=KICKB1&coop_role=client', { sessionStorage: ssKick });
  kbCli.sock().emitText({ type: 'welcome', role: 'client', epoch: 1, peers: 2, level: '' });
  kbCli.sock().emitText({ type: 'kicked', reason: 'host' });
  kbCli.sock().emitClose(4003, 'kicked');
  assert(kbCli.ffSends.length === 1 && kbCli.ffSends[0][0].includes('gm_init(part1_level1)'), 'manual 4003 did not reload the chapter solo');
  assert.equal(kbCli.cap._qMap['.cc-txt'].textContent, 'REMOVED FROM GAME · LOADING SOLO');
  assert((JSON.parse(ssKick.getItem('mp.coop.banned')) || []).includes('KICKB1'), 'manual 4003 did not add the room to the ban list');
  // Client mid-level 4006 (host_ended): OFF immediately (no 60s hostGone wait) + exactly one solo reload.
  const heCli = makePeer('?coop=HE1&coop_role=client');
  heCli.sock().emitText({ type: 'welcome', role: 'client', epoch: 1, peers: 2, level: '' });
  heCli.sock().emitText({ type: 'peer_left', role: 'host', epoch: 1 }); // arms the 60s hostGone timer
  assert(heCli.timers.length >= 1, 'peer_left did not arm the hostGone timer');
  const heSock = heCli.sock();
  heCli.sock().emitClose(4006, 'host_ended');
  assert.equal(heCli.ctx.__mpCoop.linkState, heCli.ctx.__mpCoop.LINK_STATE.OFF, '4006 did not drop to OFF immediately');
  assert.equal(heCli.ctx.__mpCoop.err, 'host_ended');
  for (const fn of heCli.timers.splice(0)) fn(); // the 60s hostGone timer must be inert after 4006
  assert.equal(heCli.sock(), heSock, '4006 left a live reconnect path');
  assert(heCli.ffSends.length === 1 && heCli.ffSends[0][0].includes('gm_init(part1_level1)'), '4006 split did not reload the chapter solo exactly once');
  assert.equal(heCli.cap._qMap['.cc-txt'].textContent, 'HOST ENDED CO-OP · LOADING SOLO');
  // Client 4005 (banned): OFF, 'BLOCKED FROM THIS GAME', zero reconnect timer, room persisted to the ban list.
  const ssBan = storeMock();
  const bnCli = makePeer('?coop=BAN1&coop_role=client', { sessionStorage: ssBan });
  bnCli.sock().emitText({ type: 'welcome', role: 'client', epoch: 1, peers: 2, level: '' });
  bnCli.timers.length = 0;
  const bnSock = bnCli.sock();
  bnCli.sock().emitText({ type: 'banned', room: 'BAN1' });
  bnCli.sock().emitClose(4005, 'banned');
  assert.equal(bnCli.ctx.__mpCoop.linkState, bnCli.ctx.__mpCoop.LINK_STATE.OFF, '4005 did not transition to OFF');
  assert.equal(bnCli.cap._qMap['.cc-txt'].textContent, 'BLOCKED FROM THIS GAME');
  assert((JSON.parse(ssBan.getItem('mp.coop.banned')) || []).includes('BAN1'), '4005 did not persist the room ban');
  for (const fn of bnCli.timers.splice(0)) fn();
  assert.equal(bnCli.sock(), bnSock, 'banned client reconnected after 4005');
  assert.equal(bnCli.timers.length, 0, '4005 left a reconnect timer');

  // (s) MenuBridge 8-entry command ring drains MCMD_QUICK_JOIN and MCMD_KICK_PARTNER cleanly.
  const ringSolo = makePeer('');
  ringSolo.setGsMode(1);
  ringSolo.HEAPU32[(ringSolo.MB_BASE + PARSED_MB.cmdType) >>> 2] = PARSED_MCMD.QUICK_JOIN;
  ringSolo.HEAPU32[(ringSolo.MB_BASE + PARSED_MB.cmdType + 4) >>> 2] = PARSED_MCMD.KICK_PARTNER;
  Atomics.store(ringSolo.HEAPU32, (ringSolo.MB_BASE + PARSED_MB.cmdHead) >>> 2, 2);
  ringSolo.tick();
  await new Promise(r => setImmediate(r)); // quickJoin's async refresh settles
  assert.equal(ringSolo.HEAPU32[(ringSolo.MB_BASE + PARSED_MB.cmdTail) >>> 2], 2, 'cmd ring tail did not drain QUICK_JOIN/KICK_PARTNER');
  assert(ringSolo.ctx.__mpCoop.room && ringSolo.ctx.__mpCoop.role === 'host', 'QUICK_JOIN with no open games did not open one');
  assert.equal(ringSolo.cap._qMap['.cc-txt'].textContent, 'Game open - waiting for a player');
  const ringHost = makePeer('?coop=KP1&coop_role=host');
  ringHost.sock().emitText({ type: 'welcome', role: 'host', epoch: 1, peers: 2, level: '' });
  ringHost.HEAPU32[(ringHost.MB_BASE + PARSED_MB.cmdType) >>> 2] = PARSED_MCMD.KICK_PARTNER;
  Atomics.store(ringHost.HEAPU32, (ringHost.MB_BASE + PARSED_MB.cmdHead) >>> 2, 1);
  ringHost.tick();
  assert(ringHost.sock().out.some(x => typeof x === 'string' && x.includes('"type":"kick"') && x.includes('"reason":"host"')), 'KICK_PARTNER ring command did not send kick(host)');
  assert.equal(ringHost.cap._qMap['.cc-txt'].textContent, 'PARTNER REMOVED');

  // (t) Background /ws/lobbies poll throttle + document.hidden gate + soloReloadInflight queued join/cancel.
  let tPolls = 0;
  const bgPoll = makePeer('', {
    fetch: async () => { tPolls++; return { ok: true, json: async () => ({ ok: true, lobbies: [{ room: 'POLL1', level: 'part1_level1', inGame: true, shareCheats: false }] }) }; },
  });
  bgPoll.setGsMode(1);
  let asked = 0;
  const menuAsks = async at => {       // host/cheats.c: on page entry and every 4 s on Root, Co-op and Open Games
    bgPoll.setNow(at);
    bgPoll.HEAPU32[(bgPoll.MB_BASE + PARSED_MB.cmdType + 4 * (asked % 8)) >>> 2] = PARSED_MCMD.OPEN_LOBBIES;
    Atomics.store(bgPoll.HEAPU32, (bgPoll.MB_BASE + PARSED_MB.cmdHead) >>> 2, ++asked);
    bgPoll.tick();
    await new Promise(r => setImmediate(r));
  };
  await menuAsks(5000);
  assert.equal(tPolls, 1, 'the menu asked for the lobbies and the page did not poll');
  await menuAsks(5900);
  assert.equal(tPolls, 1, 'MCMD_OPEN_LOBBIES bypassed its 1 s throttle');
  bgPoll.setDocHidden(true);
  await menuAsks(11000);
  assert.equal(tPolls, 1, 'background poll fired while document.hidden === true');
  bgPoll.setDocHidden(false);
  await menuAsks(15000);
  assert.equal(tPolls, 2, 'background poll did not resume when tab became visible');
  await bgPoll.ctx.__mpCoop.refreshLobbies(false);
  assert.equal(tPolls, 3, 'explicit refreshLobbies(false) was throttled');

  let resSolo1 = null, resSolo2 = null;
  const calls1 = [], calls2 = [];
  const JB_BASE = 9216;
  const ffWait1 = makePeer('?coop=WAIT1&coop_role=client', {
    ffSend: lines => { calls1.push(lines); return new Promise(r => { resSolo1 = r; }); },
  });
  ffWait1.ctx.RN_M._rn_jump_box = () => JB_BASE;
  Atomics.store(ffWait1.HEAPU32, JB_BASE >>> 2, 7); // active JumpBox seq=7
  ffWait1.sock().emitText({ type: 'welcome', role: 'client', epoch: 1, peers: 2, level: '' });
  ffWait1.ctx.__mpCoop.leaveRoom();
  for (const fn of ffWait1.timers.splice(0)) fn();   // past the 1 s leave grace: the solo reload is in flight
  assert.equal(calls1.length, 1, 'solo reload did not invoke MPFF.send');
  assert.equal(ffWait1.ctx.__mpCoop.joinRoom('NEXT1'), true);
  assert(ffWait1.sock().url.includes('/ws/NEXT1'), 'joinRoom stalled instead of immediately switching to NEXT1');
  assert.equal(Atomics.load(ffWait1.HEAPU32, (JB_BASE + 16) >>> 2), 7, 'joinRoom did not cancel active JumpBox batch');
  assert.equal(ffWait1.cap._qMap['.cc-txt'].textContent, 'JOINING NEXT1...');
  resSolo1(true);
  await new Promise(r => setImmediate(r));
  assert(ffWait1.sock().url.includes('/ws/NEXT1'), 'settled solo reload disturbed active NEXT1 join');

  const ffWait2 = makePeer('?coop=WAIT2&coop_role=client', {
    ffSend: lines => { calls2.push(lines); return new Promise(r => { resSolo2 = r; }); },
  });
  ffWait2.sock().emitText({ type: 'welcome', role: 'client', epoch: 1, peers: 2, level: '' });
  ffWait2.ctx.__mpCoop.leaveRoom();
  for (const fn of ffWait2.timers.splice(0)) fn();   // past the 1 s leave grace: the solo reload is in flight
  assert.equal(calls2.length, 1);
  ffWait2.ctx.__mpCoop.joinRoom('ABORT1');
  assert(ffWait2.sock().url.includes('/ws/ABORT1'), 'joinRoom did not connect ABORT1 immediately');
  ffWait2.ctx.__mpCoop.leaveRoom(true);
  resSolo2(true);
  await new Promise(r => setImmediate(r));
  assert.equal(ffWait2.ctx.__mpCoop.room, '', 'cancelled join left stale room after soloReload resolved');

  // (t2) Zero-reload in-page join + compressed K_SNAP + 3s host micro-cache + prefetchLevel + menu captions.
  {
    const PREFETCH_BUF = 9472, SNAP_BUF = 9728;
    const rawSave = new Uint8Array(6000);
    for (let i = 0; i < rawSave.length; i++) rawSave[i] = (i & 63) < 48 ? 0x41 : (i & 255); // compressible
    // web/coop.js timers are faked here (they never fire), so what is still in flight is Promise and zlib work (deflate-raw,
    // rnSave). Wait for its effect instead of a fixed 120 ms, then 5 ms more so a late duplicate reply still shows up.
    const settle = async done => {
      for (const end = performance.now() + 1500; !done() && performance.now() < end;) await new Promise(r => setImmediate(r));
      await sleep(5);
    };
    const isSnap = f => f instanceof Uint8Array && f[0] === 5;
    const mkInPlacePeer = (search, opts = {}) => {
      const p = makePeer(search, opts);
      p.ctx.CompressionStream = globalThis.CompressionStream;
      p.ctx.DecompressionStream = globalThis.DecompressionStream;
      p.staged = [];
      p.prefetched = [];
      p.ctx.RN_M._rn_snap_buf = len => (len <= 6400 ? SNAP_BUF : 0);
      p.ctx.RN_M._rn_snap_stage = (slot, len) => { p.staged.push({ slot, bytes: p.HEAPU8.slice(SNAP_BUF, SNAP_BUF + len) }); return 0; };
      p.ctx.RN_M._rn_prefetch_buf = () => PREFETCH_BUF;
      p.ctx.RN_M._rn_prefetch_go = () => {
        let s = '';
        for (let i = 0; i < 64 && p.HEAPU8[PREFETCH_BUF + i]; i++) s += String.fromCharCode(p.HEAPU8[PREFETCH_BUF + i]);
        p.prefetched.push(s);
      };
      return p;
    };
    const cHost = mkInPlacePeer('?coop=ZJOIN1&coop_role=host');
    cHost.setFfLevel('part1_level2');
    cHost.sock().emitText({ type: 'welcome', role: 'host', epoch: 1, peers: 2 });
    cHost.ctx.RN_M.rnSave = () => Promise.resolve();

    const cCli = mkInPlacePeer('');
    cCli.setGsMode(1); // inside native menu
    cCli.setFfMode(1);
    cCli.setFfLevel('');
    cCli.ctx.__mpCoop.joinRoom('ZJOIN1');
    assert.equal(cCli.cap._qMap['.cc-txt'].textContent, 'JOINING ZJOIN1...', 'joinRoom caption suppressed in menu');
    cCli.sock().emitText({ type: 'welcome', role: 'client', epoch: 1, peers: 2, level: 'part1_level2', levelEpoch: 2 });
    assert.deepEqual(cCli.prefetched, ['part1_level2'], 'in-page WELCOME did not call prefetchLevel');
    const req1 = cCli.sock().out.find(f => f instanceof Uint8Array && f[0] === 4);
    assert(req1, 'in-page WELCOME did not send K_SNAPREQ');
    assert.equal(new DataView(req1.buffer, req1.byteOffset).getUint16(2, true), 1, 'K_SNAPREQ did not advertise deflate-raw support');
    // follow() must NOT race gm_init while K_SNAP is in flight!
    cCli.setNow(5000); cCli.tick();
    assert.equal(cCli.ffSends.length, 0, 'follow() raced gm_init during in-page K_SNAP');

    // Host serves compressed K_SNAP.
    const hostOut0 = cHost.sock().out.length;
    cHost.sock().emitBin(req1);
    await new Promise(r => setImmediate(r));
    await cHost.ctx.RN_M.rnSave('PUT', 'Max Payne Savegames/savegame000.mps', 0, rawSave);
    await settle(() => cHost.sock().out.slice(hostOut0).some(isSnap));
    const zFrames = cHost.sock().out.slice(hostOut0).filter(f => f instanceof Uint8Array && f[0] === 5);
    assert.equal(zFrames.length, 1, `expected compressed K_SNAP (1 chunk), got ${zFrames.length}`);
    assert(zFrames[0].length - 20 < rawSave.length, 'compressed K_SNAP payload was not smaller than rawSave');
    assert.equal(zFrames[0][1] & 0x80, 0x80, 'compressed K_SNAP did not set bit 0x80 in hdr[1]');

    // Second K_SNAPREQ within 3s hits host micro-cache (0 extra S_AutoSaveGame calls!).
    const saveCallsBefore = cHost.ffSends.length;
    const req2 = req1.slice(); new DataView(req2.buffer).setUint32(4, 99, true);
    const hostOut1 = cHost.sock().out.length;
    cHost.setNow(2500);
    cHost.sock().emitBin(req2);
    await settle(() => cHost.sock().out.slice(hostOut1).some(isSnap));
    assert.equal(cHost.ffSends.length, saveCallsBefore, 'host micro-cache did not absorb 2nd K_SNAPREQ within 3s');
    assert(cHost.sock().out.slice(hostOut1).some(f => f instanceof Uint8Array && f[0] === 5), 'cached K_SNAPREQ produced no K_SNAP reply');

    // Deliver compressed chunks to client -> stages slot 13 in WASM RAM and sends S_LoadGame(13) without reload!
    for (const f of zFrames) cCli.sock().emitBin(f);
    await settle(() => cCli.staged.length && cCli.ffSends.length);
    assert.equal(cCli.staged.length, 1, 'in-page join did not stage snapshot into slot 13');
    assert.equal(cCli.staged[0].slot, 13);
    assert.deepEqual([...cCli.staged[0].bytes], [...rawSave], 'inflated snapshot bytes mismatch');
    assert.equal(cCli.ffSends.length, 1, 'in-page join did not send S_LoadGame(13)');
    assert(cCli.ffSends[0].includes('x_modeswitch->S_LoadGame(13);'), 'in-page join missing S_LoadGame(13)');
    assert.equal(cCli.ctx.__mpCoop.followedLevel, 'part1_level2');
    assert.equal(cCli.ctx.__mpCoop.followedEpoch, 2);

    // Fallback: if host replies cannot (count=0, idx=0), in-page join cleanly falls back to follow() gm_init (no reload)!
    const cFb = mkInPlacePeer('');
    cFb.setFfMode(1); cFb.setFfLevel('');
    cFb.ctx.__mpCoop.joinRoom('ZFB1');
    cFb.sock().emitText({ type: 'welcome', role: 'client', epoch: 1, peers: 2, level: 'part1_level3', levelEpoch: 1 });
    const fbReq = cFb.sock().out.find(f => f instanceof Uint8Array && f[0] === 4);
    const fbNo = new Uint8Array(20); fbNo[0] = 5; new DataView(fbNo.buffer).setUint32(4, new DataView(fbReq.buffer, fbReq.byteOffset).getUint32(4, true), true);
    cFb.setNow(5000);
    cFb.sock().emitBin(fbNo);
    assert.equal(cFb.ffSends.length, 1, 'failed in-page snapshot did not fall back to follow() gm_init');
    assert(cFb.ffSends[0][0].includes('gm_init(part1_level3)'), 'fallback did not gm_init(part1_level3)');

    // Speculative menu pre-warming (as soon as the menu shows an open game, no dwell), the listed room's level at JOIN, safe stage
    // try/catch fallback, host-death lastSnap clear, and cold-boot joinHold guard.
    const specCli = mkInPlacePeer('', {
      fetch: async () => ({ ok: true, json: async () => ({ ok: true, lobbies: [{ room: 'SPEC1', level: 'part2_level1', inGame: true }] }) }),
    });
    specCli.setGsMode(1); specCli.setFfMode(1); specCli.setFfLevel('');
    specCli.setNow(1000); specCli.tick();
    await specCli.ctx.__mpCoop.refreshLobbies();
    assert.deepEqual(specCli.prefetched, ['spec:part2_level1'], 'speculative prefetch did not fire spec:part2_level1 once the lobby list arrived');
    specCli.ctx.__mpCoop.joinRoom('SPEC1');
    assert.deepEqual(specCli.prefetched, ['spec:part2_level1', 'part2_level1'], 'JOIN on a listed room did not start its level at the click');

    const badStage = mkInPlacePeer('');
    badStage.setFfMode(1); badStage.setFfLevel('');
    badStage.ctx.RN_M._rn_snap_stage = () => { throw new Error('oom'); };
    badStage.ctx.__mpCoop.joinRoom('ZERR1');
    badStage.sock().emitText({ type: 'welcome', role: 'client', epoch: 1, peers: 2, level: 'part1_level4', levelEpoch: 1 });
    const errReq = badStage.sock().out.find(f => f instanceof Uint8Array && f[0] === 4);
    const errId = new DataView(errReq.buffer, errReq.byteOffset).getUint32(4, true);
    const errFrames = zFrames.map(f => { const c = f.slice(); new DataView(c.buffer).setUint32(4, errId, true); return c; });
    badStage.setNow(5000);
    for (const f of errFrames) badStage.sock().emitBin(f);
    await settle(() => badStage.ffSends.length);
    assert(badStage.ffSends.length === 1 && badStage.ffSends[0][0].includes('gm_init(part1_level4)'), 'stage exception did not release joinHold and fall back to follow()');

    // Host death (COOP_F_DEAD = 8) invalidates lastSnap micro-cache so next K_SNAPREQ recaptures.
    const dvCH = new DataView(cHost.HEAPU8.buffer, cHost.BASE);
    dvCH.setUint32(32, 3, true); dvCH.setUint32(36, 9, true); // READY | DEAD
    cHost.HEAPU8.set(Buffer.from('part1_level2\0'), cHost.BASE + 1680);
    cHost.tick();
    dvCH.setUint32(36, 1, true); cHost.tick(); // alive again
    const savesBeforeDeathReq = cHost.ffSends.length;
    const req3 = req1.slice(); new DataView(req3.buffer).setUint32(4, 100, true);
    cHost.setNow(3100); // >2s capture cooldown, still <3s micro-cache TTL
    cHost.sock().emitBin(req3);
    await new Promise(r => setImmediate(r));
    assert.equal(cHost.ffSends.length, savesBeforeDeathReq + 1, 'host death did not invalidate lastSnap micro-cache');

    // Cold-boot joinHold blocks follow() from racing a competing gm_init before initialSyncDone.
    const coldHold = makePeer('?coop=HOLD1&coop_role=client');
    coldHold.setFfMode(1); coldHold.setFfLevel('');
    coldHold.sock().emitText({ type: 'welcome', role: 'client', epoch: 1, peers: 2, level: 'part1_level5', levelEpoch: 2 });
    coldHold.ctx.__mpCoop.holdJoin(true);
    coldHold.setNow(5000); coldHold.tick();
    assert.equal(coldHold.ffSends.length, 0, 'follow() raced gm_init while cold-boot joinHold was active');
    coldHold.ctx.__mpCoop.holdJoin(false);
    coldHold.setNow(5100); coldHold.tick();
    assert.equal(coldHold.ffSends.length, 1, 'follow() did not run after joinHold released');

    // web/ffwd.js chapterPick must cover S_LoadGame / S_LoadLastSavedGame so warm lobby switch never self-cancels.
    const ffwdJS = readFileSync(join(ROOT, 'web/ffwd.js'), 'utf8');
    assert(/gm_init\|s_loadgame\|s_loadlastsavedgame/i.test(ffwdJS), 'web/ffwd.js chapterPick missing s_loadgame guard');
  }

  // (u) Host-abandon hardening: 4004 evicts dead lobby from st.lobbies; WELCOME(peers=1) arms hostGoneTimer;
  //     PEER_LEFT mid-load avoids redundant double gm_init; mode===2 solo reload skips comic before gm_init.
  const deadJoin = makePeer('', {
    fetch: async () => ({ ok: true, json: async () => ({ ok: true, lobbies: [{ room: 'DEAD1', level: 'part1_level2', inGame: true }] }) }),
  });
  await deadJoin.ctx.__mpCoop.refreshLobbies(false);
  assert.equal(deadJoin.ctx.__mpCoop.lobbies.length, 1);
  deadJoin.ctx.__mpCoop.joinRoom('DEAD1');
  deadJoin.sock().emitClose(4004, 'no host');
  assert.equal(deadJoin.ctx.__mpCoop.lobbies.length, 0, '4004 no_host did not evict dead room from st.lobbies');

  const orphanCli = makePeer('?coop=ORPH1&coop_role=client&coop_host_gone_ms=2000');
  orphanCli.setFfLevel(''); orphanCli.setFfMode(1);
  orphanCli.timers.length = 0;
  orphanCli.sock().emitText({ type: 'welcome', role: 'client', epoch: 1, peers: 1, level: '' });
  assert.equal(orphanCli.ctx.__mpCoop.linkState, orphanCli.ctx.__mpCoop.LINK_STATE.WAITING_PEER);
  assert(orphanCli.timers.length >= 1, 'WELCOME with role=client and peers<2 did not arm hostGoneTimer');
  for (const fn of orphanCli.timers.splice(0)) fn();
  assert.equal(orphanCli.ctx.__mpCoop.room, '', 'orphan client did not leave dead room after hostGoneTimer');
  assert.equal(orphanCli.ctx.__mpCoop.role, '', 'orphan client did not unlock back to Solo');

  // Invite link, WELCOME in time and the backdrop took the offer: the client adopts the host's chapter (epoch 4 > 1), no gm_init. An offer nobody took (MIDD1 below: a phone) still loads.
  const bootCalls = [];
  const bootCli = makePeer('?coop=BOOT1', { ffSend: lines => { bootCalls.push(lines); return Promise.resolve(true); } });
  bootCli.setFfLevel(''); bootCli.setFfMode(1);
  bootCli.sock().emitText({ type: 'welcome', role: 'client', epoch: 1, peers: 2, level: 'part2_level3', levelEpoch: 4 });
  // WELCOME with a host present asks for its world first (K_SNAPREQ); this host cannot right now (chunk count 0): the boot goes on without a save.
  const bootReq = bootCli.sock().out.find(f => f.byteLength === 20 && new Uint8Array(f)[0] === 4);
  assert(bootReq, 'invite WELCOME did not send K_SNAPREQ');
  const cannot = new Uint8Array(20); cannot[0] = 5; new DataView(cannot.buffer).setUint32(4, new DataView(bootReq.buffer, bootReq.byteOffset).getUint32(4, true), true);
  bootCli.sock().emitBin(cannot);
  const bootRes = await bootCli.ctx.window.MPCoopBoot;
  assert.equal(bootRes.level, 'part2_level3', 'MPCoopBoot did not resolve to the host chapter');
  assert.equal(bootRes.save, null, 'a host that cannot snapshot still produced a save');
  bootCli.ctx.window.MPCoopBootTaken('part2_level3');   // web/index.html: the backdrop boots into it
  bootCli.setFfLevel('part2_level3'); bootCli.setFfMode(3);
  bootCli.setNow(300); bootCli.tick();
  assert.equal(bootCli.ctx.__mpCoop.followedLevel, 'part2_level3', 'boot level was not adopted');
  assert(!bootCalls.some(l => l.some(x => x.includes('gm_init'))), 'adopted boot level was loaded again');

  // Invite link, host mid-level: K_SNAPREQ -> the host takes S_AutoSaveGame, captures slot 0 from Module.rnSave, answers in <=8192-byte K_SNAP chunks;
  // the joiner reassembles, checks length + CRC32 and MPCoopBoot carries the bytes. One corrupted chunk -> save null (boot goes on).
  {
    const blobBytes = new Uint8Array(20000).map((_, i) => (i * 31 + (i >> 8)) & 255);
    const snapHost = makePeer('?coop=SNAP1&coop_role=host');
    snapHost.setFfLevel('part1_level1');
    snapHost.sock().emitText({ type: 'welcome', role: 'host', epoch: 1, peers: 2 });
    assert.equal(await snapHost.ctx.window.MPCoopJoin, '', 'a host page was decided a joiner');
    const persisted = [];
    snapHost.ctx.RN_M.rnSave = (m, rel, dir, body) => { persisted.push(rel); return Promise.resolve(); };
    const req = new Uint8Array(20); req[0] = 4; req[1] = 2; new DataView(req.buffer).setUint32(4, 77, true);
    const hostOut0 = snapHost.sock().out.length;
    snapHost.sock().emitBin(req);
    await new Promise(r => setImmediate(r));
    assert(snapHost.ffSends.some(l => l.includes('x_modeswitch->S_AutoSaveGame(database\\levels\\autosave\\P0L1.jpg);')), 'host did not send S_AutoSaveGame');
    await snapHost.ctx.RN_M.rnSave('PUT', 'Max Payne Savegames/savegame000.mps', 0, blobBytes);
    await new Promise(r => setImmediate(r));
    assert.deepEqual(persisted, ['Max Payne Savegames/savegame000.mps'], 'the host own autosave no longer reaches the original rnSave');
    const frames = snapHost.sock().out.slice(hostOut0).filter(f => f instanceof Uint8Array && f[0] === 5);
    assert.equal(frames.length, 3, 'expected 3 chunks for 20000 bytes');
    assert(frames.every(f => f.length <= 8192), 'a K_SNAP frame exceeds the relay limit');

    const deliver = (peer, fr, corrupt) => {
      for (const [i, f] of fr.entries()) { const c = f.slice(); if (corrupt && i === 1) c[40] ^= 0xff; peer.sock().emitBin(c); }
    };
    const joinWith = async (code, corrupt) => {
      const jc = makePeer('?coop=' + code);
      jc.setFfLevel(''); jc.setFfMode(1);
      jc.sock().emitText({ type: 'welcome', role: 'client', epoch: 1, peers: 2, level: 'part1_level1', levelEpoch: 1 });
      const rq = jc.sock().out.find(f => f.byteLength === 20 && new Uint8Array(f)[0] === 4);
      assert(rq, 'client did not request a snapshot');
      const id = new DataView(rq.buffer, rq.byteOffset).getUint32(4, true);
      // Two-stage boot (web/index.html): the join decision (stage a) is known at WELCOME, before any byte of the save (stage b).
      const first = await Promise.race([jc.ctx.window.MPCoopJoin.then(v => 'join:' + v), jc.ctx.window.MPCoopBoot.then(() => 'boot')]);
      assert.equal(first, 'join:part1_level1', 'the join decision must resolve at WELCOME, before the snapshot');
      deliver(jc, frames.map(f => { const c = f.slice(); new DataView(c.buffer).setUint32(4, id, true); return c; }), corrupt);
      return jc.ctx.window.MPCoopBoot;
    };
    const good = await joinWith('SNAP2', false);
    assert.equal(good.level, 'part1_level1');
    assert.deepEqual([...good.save], [...blobBytes], 'reassembled snapshot differs from the host save');
    const badRes = await joinWith('SNAP3', true);
    assert.equal(badRes.level, 'part1_level1');
    assert.equal(badRes.save, null, 'a corrupted chunk was accepted');
  }

  // GPU loss in a room (web/resume.js): away() leaves without host_end and names the room; `back` brings the page in with the same role and
  // level epoch, so neither side loads the level again.
  {
    const h = makePeer('?coop=GPU1&coop_role=host');
    h.sock().emitText({ type: 'welcome', role: 'host', epoch: 1, peers: 2 });
    h.HEAPU8.set(Buffer.from('part1_level1\0'), h.BASE + 1680); h.HEAPU32[(h.BASE + 36) >>> 2] = 1; h.HEAPU32[(h.BASE + 32) >>> 2] = 3;
    h.tick();
    const s0 = h.sock(), id = h.ctx.__mpCoop.away();
    assert.equal(id.room + id.role + id.level + id.epoch, 'GPU1hostpart1_level11', 'away() lost the room identity');
    assert(!s0.out.some(x => typeof x === 'string' && x.includes('host_end')), 'a GPU loss ended the session for the partner');
    assert.equal(s0.closed?.code, 1000, 'away() left the socket open: the relay would refuse the way back');
    h.tick();
    assert.equal(h.HEAPU32[(h.BASE + 8) >>> 2], 0, 'the engine still believes it is in the room (the save would carry co-op state)');

    const h2 = makePeer('?coop=GPU1', { back: { ...id, epoch: 3, own: true } });
    assert(h2.sock().url.includes('role=host'), 'the host did not come back as host');
    h2.sock().emitClose(4002);
    assert.equal(h2.ctx.__mpCoop.room, 'GPU1', 'the dead page still holding the role ended the way back');
    h2.timers.shift()();
    h2.sock().emitText({ type: 'welcome', role: 'host', epoch: 2, peers: 2 });
    h2.HEAPU8.set(Buffer.from('part1_level1\0'), h2.BASE + 1680); h2.HEAPU32[(h2.BASE + 36) >>> 2] = 1; h2.HEAPU32[(h2.BASE + 32) >>> 2] = 3;
    h2.tick(); h2.tick();
    const told = h2.sock().out.filter(x => typeof x === 'string' && x.includes('"level"') && x.includes('levelEpoch')).map(x => JSON.parse(x).levelEpoch);
    assert.deepEqual(told, [3], 'the returning host announced another level epoch: the partner would load the level again');

    const calls = [], c = makePeer('?coop=GPU1', { back: { ...id, role: 'client', epoch: 3, own: true }, ffSend: async l => { calls.push(l); return true; } });
    assert.equal(await c.ctx.window.MPCoopJoin, '', 'a client with its own save was sent through the join gate');
    c.sock().emitText({ type: 'welcome', role: 'client', epoch: 1, peers: 2, level: 'part1_level1', levelEpoch: 3 });
    c.setNow(5000); c.tick();
    assert.equal(calls.length, 0, 'a client back with its own save loaded the level again');
    assert(!c.sock().out.some(f => typeof f !== 'string' && new Uint8Array(f)[0] === 4), 'a client with its own save asked for the host savegame');
    c.sock().emitText({ type: 'level', level: 'part1_level2', epoch: 1, levelEpoch: 4 }); c.setNow(9000); c.tick();
    assert.equal(calls.length, 1, 'a client back from a loss no longer follows the host');

    const j = makePeer('?coop=GPU1', { back: { ...id, role: 'client', epoch: 3, own: false } });
    assert.equal(await j.ctx.window.MPCoopJoin, 'part1_level1', 'a client with nothing to save must join without waiting for the relay');
    j.setNow(6000);                                         // a slow relay: past the 1500 ms of a plain invite link
    j.sock().emitText({ type: 'welcome', role: 'client', epoch: 1, peers: 2, level: 'part1_level1', levelEpoch: 3 });
    assert(j.sock().out.some(f => typeof f !== 'string' && new Uint8Array(f)[0] === 4), 'a client with nothing to save did not ask for the host savegame');
  }

  let resMid = null;
  const midCalls = [];
  const midDrop = makePeer('?coop=MIDD1&coop_role=client&coop_host_gone_ms=2000', {
    ffSend: lines => { midCalls.push(lines); return new Promise(r => { resMid = r; }); },
  });
  midDrop.setFfLevel(''); midDrop.setFfMode(1);
  midDrop.sock().emitText({ type: 'welcome', role: 'client', epoch: 1, peers: 2, level: 'part1_level2', levelEpoch: 1 });
  midDrop.setNow(5000);
  midDrop.tick();
  assert.equal(midCalls.length, 1, 'mid-load client did not start follow gm_init');
  midDrop.timers.length = 0;
  midDrop.sock().emitText({ type: 'peer_left', role: 'host', epoch: 1 }); // host abandons mid-load before P2 ever synced
  midDrop.setFfLevel('part1_level2'); midDrop.setFfMode(3);
  resMid(true);
  await new Promise(r => setImmediate(r));
  for (const fn of midDrop.timers.splice(0)) fn(); // hostGoneTimer fires -> leaves cleanly WITHOUT redundant 2nd gm_init!
  assert.equal(midDrop.ctx.__mpCoop.room, '', 'mid-load host-gone did not leave room');
  assert.equal(midCalls.length, 1, `mid-load host-gone fired redundant 2nd gm_init (${midCalls.length} calls)`);

  const comicSplit = makePeer('?coop=COMIC1&coop_role=client');
  comicSplit.setFfLevel('part1_level2'); comicSplit.setFfMode(2);
  comicSplit.sock().emitText({ type: 'welcome', role: 'client', epoch: 1, peers: 2, level: 'part1_level2', levelEpoch: 1 });
  comicSplit.sock().emitClose(4006, 'host_ended');
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.equal(comicSplit.ffSends.length, 2, `mode===2 solo reload did not skip comic before gm_init: ${JSON.stringify(comicSplit.ffSends)}`);
  assert.deepEqual([...comicSplit.ffSends[0]], ['!@skipcomic']);
  assert(comicSplit.ffSends[1][0].includes('gm_init(part1_level2)'));

  console.log('PASS web/coop.js: version gate, 5-event burst ring, rx_level, drop/seq/flags, LINK_STATE FSM, levelEpoch reload, mode===2 comic skip, RTT clamp/reset, guarded send(), difficulty HP bar, mobile parity, WebRTC P2P+failover, RFC3550 jitter+peer_vel lead, 3D waypoint, drop-in Solo->Host, MenuBridge, AFK kick 4003 (menu + mid-level), menu-only zero-gameplay-bloat HUD, #coop-pill, mid-level join, solo lobby browser, quickJoin prefer/ban-skip, 2-game split (leave/kick/4003/4006/4005), MenuBridge QUICK_JOIN/KICK_PARTNER ring, poll throttle, queued solo join & host-abandon hardening');
}

async function checkCheatWeaponsAndBootGuards() {
  // Exact 17 weapon IDs in Max Payne PC v1.05 x_data.ras weaponid.h (0..16); "mp5" IS the Colt Commando.
  // Any unknown name (e.g. "coltcommando") throws 0x8924ac -> MessageBoxA -> ExitProcess(0).
  const VALID_WEAPONS = new Set([
    'empty', 'leadpipe', 'baseballbat', 'beretta', 'berettadual', 'deserteagle',
    'sawedshotgun', 'pumpshotgun', 'ingram', 'ingramdual', 'mp5', 'jackhammer',
    'molotov', 'grenade', 'm79', 'sniper', 'painkiller',
  ]);
  const PLAYABLE_WEAPONS = [...VALID_WEAPONS].filter(w => w !== 'empty');

  // 1. Validate every weapon name inside host/cheats.c WEAPONS[] and AMMO_WEAPONS[].
  const mWep = cheatsC.match(/static const char \*const WEAPONS\[\]\s*=\s*\{([\s\S]*?)\};/);
  const mAmmo = cheatsC.match(/static const char \*const AMMO_WEAPONS\[\]\s*=\s*\{([\s\S]*?)\};/);
  assert(mWep && mAmmo, 'could not extract WEAPONS[] / AMMO_WEAPONS[] from host/cheats.c');
  const seenPickup = new Set();
  for (const m of mWep[1].matchAll(/c_(?:pickupweapon|pickupammo|setinfiniteammo|removeallweapons)\s*\(\s*\\"([a-z0-9_]+)\\"/gi)) {
    const w = m[1].toLowerCase();
    assert(VALID_WEAPONS.has(w), `host/cheats.c WEAPONS[] uses invalid weapon name "${w}" (not in x_data.ras weaponid.h)`);
    if (/c_pickupweapon/i.test(m[0])) seenPickup.add(w);
  }
  for (const w of PLAYABLE_WEAPONS) {
    assert(seenPickup.has(w), `host/cheats.c WEAPONS[] missing playable weapon "${w}"`);
  }
  const seenAmmo = [];
  for (const m of mAmmo[1].matchAll(/"([a-z0-9_]+)"/gi)) {
    const w = m[1].toLowerCase();
    assert(VALID_WEAPONS.has(w), `host/cheats.c AMMO_WEAPONS[] uses invalid weapon name "${w}" (not in x_data.ras weaponid.h)`);
    assert(w !== 'empty' && w !== 'leadpipe' && w !== 'baseballbat', `host/cheats.c AMMO_WEAPONS[] must not include melee/empty "${w}"`);
    seenAmmo.push(w);
  }
  assert(seenAmmo.length >= 13 && seenAmmo.includes('mp5'), 'host/cheats.c AMMO_WEAPONS[] incomplete');
  assert(!/\bcoltcommando\b/i.test(cheatsC.replace(/\/\/[^\n]*/g, '')), 'host/cheats.c code still references invalid weapon "coltcommando"');

  // 2. web/loadout.js MP_LOADOUT against the same whitelist.
  const loadoutJS = readFileSync(join(ROOT, 'web/loadout.js'), 'utf8');
  const loadoutCtx = { window: {} };
  vm.runInNewContext(loadoutJS, loadoutCtx);
  for (const [lv, entry] of Object.entries(loadoutCtx.window.MP_LOADOUT || {})) {
    for (const w of [...(entry.own || []), ...(entry.inf || []), ...Object.keys(entry.ammo || {})]) {
      assert(VALID_WEAPONS.has(w.toLowerCase()), `web/loadout.js ${lv} uses invalid weapon "${w}"`);
    }
  }

  // 3. host/user32.c flattens MessageBoxA newlines onto one line; web/index.html ignores benign ResizeObserver loop notices.
  const user32C = readFileSync(join(ROOT, 'host/user32.c'), 'utf8');
  assert(user32C.includes("flat[n++] = '|'"), 'host/user32.c MessageBoxA_ must flatten multi-line exceptions onto one line');
  assert(indexHTML.includes('ResizeObserver loop'), 'web/index.html must ignore benign ResizeObserver loop notifications');

  // 4. web/opfs.js RN_PUBLIC falls back cleanly to ephemeral mode if save-dir walk throws a transient OPFS error.
  const opfsJS = readFileSync(join(ROOT, 'web/opfs.js'), 'utf8');
  const createdUrls = [], revokedUrls = [];
  const fakeSaveDir = {
    async *entries() {
      yield ['partial.mps', { kind: 'file', async getFile() { return { size: 16, async arrayBuffer() { return new ArrayBuffer(16); } }; } }];
      throw new DOMException('The operation failed for an unknown transient reason (e.g. out of memory).', 'UnknownError');
    },
  };
  const opfsCtx = {
    RN_PUBLIC: 1,
    MP_PROFILE: 'compact',
    MP_DEVICE: 'phone',
    MPCrash: { setMeta() {} },
    location: { search: '' },
    console: { warn() {}, log() {} },
    navigator: {
      storage: {
        async getDirectory() {
          return {
            async getDirectoryHandle(name) {
              if (name === 'save') return fakeSaveDir;
              throw new Error('unexpected dir ' + name);
            },
          };
        },
      },
    },
    fetch: async url => {
      if (url === '/game-files.json') return { ok: true, status: 200, async json() { return [['x_data.ras', 1234]]; } };
      if (url === '/prefetch.json') return { ok: true, status: 200, async json() { return { whole: [] }; } };
      return { ok: false, status: 404 };
    },
    Blob: class { constructor(parts) { this.parts = parts; this.size = String(parts[0] || '').length; } },
    URL: {
      createObjectURL(blob) { const u = 'blob:mock-' + createdUrls.length; createdUrls.push({ u, blob }); return u; },
      revokeObjectURL(u) { revokedUrls.push(u); },
    },
    URLSearchParams,
    setTimeout, clearTimeout,
  };
  opfsCtx.window = opfsCtx;
  opfsCtx.globalThis = opfsCtx;
  vm.runInNewContext(opfsJS, opfsCtx);
  const manifestUrl = await opfsCtx.MPFiles.files(true);
  assert(manifestUrl && manifestUrl.startsWith('blob:mock-'), 'OPFS transient save-walk error broke RN_PUBLIC boot instead of falling back');
  assert.equal(opfsCtx.MPFiles.mode, 'ephemeral', 'OPFS transient save-walk fallback did not switch MPFiles.mode to ephemeral');
  const manifestObj = JSON.parse(createdUrls.find(x => x.u === manifestUrl).blob.parts[0]);
  assert.deepEqual(manifestObj.save, [], 'OPFS ephemeral fallback kept partial save list');
  assert(revokedUrls.includes('blob:mock-0'), 'OPFS ephemeral fallback leaked partial save blob URL');

  // 5. web/launcher-controls.js must respect MPFiles.mode === 'ephemeral' (never touch broken OPFS save dir during write()).
  const ctlJS = readFileSync(join(ROOT, 'web/launcher-controls.js'), 'utf8');
  let opfsTouchedByCtl = false;
  const ctlCtx = {
    RN_PUBLIC: 1,
    MPFiles: { mode: 'ephemeral', save: () => { opfsTouchedByCtl = true; } },
    DIK: { KeyW: 17 },
    location: { search: '' },
    URLSearchParams,
    console: { warn() {} },
    navigator: { storage: { getDirectory: () => { opfsTouchedByCtl = true; throw new Error('must not call OPFS in ephemeral mode'); } } },
  };
  ctlCtx.window = ctlCtx;
  ctlCtx.globalThis = ctlCtx;
  vm.runInNewContext(ctlJS, ctlCtx);
  await ctlCtx.MPControls.write({ unlockAll: '1' });
  assert.equal(opfsTouchedByCtl, false, 'MPControls.write() touched OPFS even when MPFiles.mode === "ephemeral"');
  assert(indexHTML.includes('recentMsgBox') && indexHTML.includes('lastMsgBoxAt'), 'web/index.html missing recentMsgBox timestamp window');
  console.log('PASS cheats weaponid.h whitelist (17 IDs), MessageBoxA single-line/window, ResizeObserver guard, OPFS ephemeral fallback & MPControls guard');
}

// The relay check and a cold-cache cc are waits on sockets and a child process; the rest is CPU. Run them side by side.
// checkAbi() sets PARSED_MB before its first await, ahead of the harness that reads it. allSettled: a failure still lets the
// other lanes finish (relay closed, ABI temp dir removed) before it is reported.
const lanes = await Promise.allSettled([checkNodeRelay(), checkAbi(), (async () => {
  checkWiring();
  await checkWorkerDO();
  await checkWebCoopHarness();
  await checkCheatWeaponsAndBootGuards();
})()]);
const failed = lanes.find(l => l.status === 'rejected');
if (failed) throw failed.reason;
console.log('ALL COOP CONTRACTS PASSED');
