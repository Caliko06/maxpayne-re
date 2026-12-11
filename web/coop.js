// Online co-op client (v3) + native Max Payne menu bridge (MenuBridge v3).
// Always active (Solo or Co-op): supports manual opt-in Solo -> Host, public lobby browser (/ws/lobbies),
// Join by code/link, P2 Ready + Host chapter jump with loadout, 90s configurable Idle Kick, and persistent
// individual/shared cheats — all driven from Max Payne's own native Co-op & Cheats menu pages without reload.
// In-play UI uses Max Payne's own cool-noir palette (#868f8f comic caption, #0b0c0c ink, #8a1a10 crimson,
// #dfe3dc cool bone): compact #coop-pill status/invite bar top-right, zero green telemetry dots.
(() => {
  const q = new URLSearchParams(location.search);
  const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const CHAPTER_LIST = [
    'tutorial',
    'part0_level1', 'part1_level1', 'part1_level1b', 'part1_level2', 'part1_level2b',
    'part1_level3', 'part1_level3b', 'part1_level4', 'part1_level5', 'part1_level6',
    'part2_level0', 'part2_level1', 'part2_level2', 'part2_level2b', 'part2_level3', 'part2_level4',
    'part3_level1', 'part3_level2', 'part3_level2b', 'part3_level3', 'part3_level4',
    'part3_level5', 'part3_level5b', 'part3_level6', 'part3_level7',
  ];
  const CHAPTER_LABEL = {
    tutorial: 'Tutorial',
    part0_level1: 'Part I · Prologue', part1_level1: 'Part I · Ch. 1', part1_level1b: 'Part I · Ch. 2',
    part1_level2: 'Part I · Ch. 3', part1_level2b: 'Part I · Ch. 4', part1_level3: 'Part I · Ch. 5',
    part1_level3b: 'Part I · Ch. 6', part1_level4: 'Part I · Ch. 7', part1_level5: 'Part I · Ch. 8',
    part1_level6: 'Part I · Ch. 9',
    part2_level0: 'Part II · Prologue', part2_level1: 'Part II · Ch. 1', part2_level2: 'Part II · Ch. 2',
    part2_level2b: 'Part II · Ch. 3', part2_level3: 'Part II · Ch. 4', part2_level4: 'Part II · Ch. 5',
    part3_level1: 'Part III · Prologue', part3_level2: 'Part III · Ch. 1', part3_level2b: 'Part III · Ch. 2',
    part3_level3: 'Part III · Ch. 3', part3_level4: 'Part III · Ch. 4', part3_level5: 'Part III · Ch. 5',
    part3_level5b: 'Part III · Ch. 6', part3_level6: 'Part III · Ch. 7', part3_level7: 'Part III · Ch. 8',
  };
  const CHEAT_NAMES = ['GOD MODE', 'ALL WEAPONS', 'INFINITE AMMO', 'BULLET TIME', 'NOCLIP'];

  // CoopBox v3 layout (host/coop.c, verified by tools/check_coop.mjs).
  const MAGIC = 0x504F4F43, VERSION = 3;
  const O = {
    magic: 0, ver: 4, role: 8, conn: 12, session: 16, txSeq: 20, rxSeq: 24,
    tx: 28, txFlags: 36, txState: 40, p1: 52, p1Hp: 116, enCount: 140, en: 144, level: 1680, txEvts: 1712, stat: 1840,
    rxSession: 1880, rxFlags: 1884, rxBt: 1888, rxPeer: 1896, rxEnCount: 1984, rxEn: 1988, rxLevel: 3524, rxEvts: 3556,
    p1Presence: 3684, p1Difficulty: 3688, peerPresence: 3692, peerDifficulty: 3696, boxSize: 3700,
  };
  const TX_CORE = 116, PLAYER = 88, EN = 32, MAXEN = 48, EVT = 16, MAXEVTS = 8, EVTS_BYTES = EVT * MAXEVTS;
  const K_STATE = 1, K_PING = 2, K_PONG = 3, K_SNAPREQ = 4, K_SNAP = 5, HDR = 20, P_TX = 20, P_LEVEL = 136, P_EVTS = 168, P_EN = 296, PRESENCE = 8;
  const COOP_F_MASK = 31;

  // MenuBridge v3 layout (host/cheats.c, verified by tools/check_coop.mjs): 8-entry SPSC cmd ring + live native tooltips.
  const MB_MAGIC = 0x554E454D, MB_VER = 3, MB_MAX_LOBBIES = 6, MB_CMD_RING = 8;
  const MB = {
    magic: 0, ver: 4, uiGen: 8, cmdHead: 12, cmdTail: 16,
    role: 24, peerConn: 28, peerReady: 32, localReady: 36, isPublic: 40, afkKick: 44, shareCheats: 48,
    cheatsMask: 52, effectiveCheats: 56, lobbyCount: 60,
    cmdType: 64, cmdArg: 96, lobbyEnabled: 128, statusText: 152, actionText: 216, lobbyText: 248,
    statusTip: 632, actionTip: 728, chapterTip: 824, lobbyTip: 920, size: 1496,
  };
  const MCMD = {
    INVITE: 1, TOGGLE_ROOM: 2, JOIN_CODE: 3, JOIN_LOBBY: 4, REFRESH_LOBBIES: 5,
    JUMP_CHAPTER: 6, CONFIRM_WAIT: 7, TOGGLE: 8, OPEN_LOBBIES: 9,
    QUICK_JOIN: 10, KICK_PARTNER: 11,
  };

  const LINK_STATE = Object.freeze({
    OFF: 'off',
    CONNECTING: 'connecting',
    WAITING_PEER: 'waiting_peer',
    FOLLOW_PENDING: 'follow_pending',
    FOLLOW_INFLIGHT: 'follow_inflight',
    SYNCING: 'syncing',
    ACTIVE: 'active',
  });

  const isMobile = (window.MP_DEVICE && window.MP_DEVICE !== 'desktop') || q.get('device') === 'phone' || q.get('device') === 'tablet';
  const tickMs = isMobile ? 66 : 33;
  const syncHz = isMobile ? 15 : 30;
  const p2pEnabled = q.get('coop_p2p') !== '0' && typeof RTCPeerConnection === 'function';
  const afkTimeoutMs = Math.max(2000, Number(q.get('coop_afk_ms')) || 90000);
  const afkWarnBeforeMs = Math.min(20000, Math.round(afkTimeoutMs * 0.5));
  const ICE_CFG = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:3478' }] };

  function loadPrefs() {
    try {
      const raw = typeof localStorage !== 'undefined' ? localStorage.getItem('mp.coop.prefs') : null;
      const p = JSON.parse(raw || '{}');
      return {
        isPublic: p && Number(p.v) >= 2 ? (p.isPublic !== false) : true,
        afkKick: p.afkKick !== false,
        shareCheats: !!p.shareCheats,
        cheatsMask: 0,          // cheats are for this visit only
      };
    } catch {
      return { isPublic: true, afkKick: true, shareCheats: false, cheatsMask: 0 };
    }
  }
  function savePrefs() {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('mp.coop.prefs', JSON.stringify({
          v: 2,
          isPublic: !!st.isPublic,
          afkKick: !!st.afkKick,
          shareCheats: !!st.shareCheats,
        }));
      }
    } catch { /* Safari Private Mode */ }
  }
  const initPrefs = loadPrefs();

  function cleanRoomCode(raw) {
    return String(raw || '').trim().replace(/^.*[?&]coop=/i, '').replace(/[&#].*$/, '').replace(/[^\w-]/g, '').slice(0, 32).toUpperCase();
  }
  function genRoomCode() {
    let s = '';
    for (let i = 0; i < 6; i++) s += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
    return s;
  }
  function genClientId() {
    let s = '';
    for (let i = 0; i < 12; i++) s += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
    return s;
  }
  function loadClientId() {
    try {
      const saved = typeof localStorage !== 'undefined' ? localStorage.getItem('mp.coop.cid') : '';
      if (typeof saved === 'string' && /^[\w-]{8,32}$/.test(saved)) return saved;
      const fresh = genClientId();
      if (typeof localStorage !== 'undefined') localStorage.setItem('mp.coop.cid', fresh);
      return fresh;
    } catch {
      return genClientId();
    }
  }
  const clientId = loadClientId();

  const MAX_BANNED_ROOMS = 32;
  const bannedRooms = (() => {
    const s = new Set();
    try {
      const raw = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('mp.coop.banned') : null;
      const arr = raw ? JSON.parse(raw) : [];
      if (Array.isArray(arr)) {
        for (const x of arr) {
          const c = cleanRoomCode(x);
          if (c) s.add(c);
          if (s.size >= MAX_BANNED_ROOMS) break;
        }
      }
    } catch { /* unavailable */ }
    return s;
  })();
  function saveBannedRooms() {
    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.setItem('mp.coop.banned', JSON.stringify([...bannedRooms].slice(-MAX_BANNED_ROOMS)));
      }
    } catch { /* unavailable */ }
  }
  function banRoom(rm) {
    const c = cleanRoomCode(rm);
    if (!c) return;
    if (bannedRooms.has(c)) bannedRooms.delete(c);
    bannedRooms.add(c);
    while (bannedRooms.size > MAX_BANNED_ROOMS) bannedRooms.delete(bannedRooms.values().next().value);
    saveBannedRooms();
    if (st.lobbies.length) {
      const before = st.lobbies.length;
      st.lobbies = st.lobbies.filter(x => x && x.room && !isBannedRoom(x.room));
      if (st.lobbies.length !== before) mbTextStale = true;
    }
  }
  function isBannedRoom(rm) {
    const c = cleanRoomCode(rm);
    return !!c && bannedRooms.has(c);
  }

  let room = q.has('coop') ? (cleanRoomCode(q.get('coop')) || genRoomCode()) : '';
  const wsBaseParam = q.get('coop_ws') || '';
  const wantRoleParam = q.get('coop_role') || '';
  let wantRole = wantRoleParam, strictJoin = false;
  // A join made inside a running page (open games list, a typed code, the game's own co-op menu). If the host is in a chapter, WELCOME
  // reloads this page as that game's invite link: the one fast path (web/index.html join gate: one boot into the host's savegame, no
  // chapter start, no opening scene). OWNER 2026-12-07: the list's JOIN loaded the chapter from its beginning.
  let liveJoin = false, leaving = false;      // leaving: the reload is on its way, the old engine loads nothing more
  function makeWsUrl(rm) {
    const base = wsBaseParam || (location.protocol === 'https:' ? `wss://${location.host}` : `ws://${location.hostname}:5189`);
    return /\/ws\/[\w-]+$/.test(base) ? base.replace(/\/ws\/[\w-]+$/, '/ws/' + rm) : base.replace(/\/$/, '') + '/ws/' + rm;
  }
  function makeLobbiesUrl() {
    if (wsBaseParam) {
      const u = new URL(wsBaseParam.replace(/^ws:/, 'http:').replace(/^wss:/, 'https:'));
      u.pathname = '/ws/lobbies';
      u.search = '';
      return u.href;
    }
    return '/ws/lobbies';
  }
  function syncUrlRoom(rm) {
    try {
      const u = new URL(location.href);
      if (rm) u.searchParams.set('coop', rm);
      else u.searchParams.delete('coop');
      history.replaceState(null, '', u.pathname + (u.search ? u.search : '') + u.hash);
    } catch { /* sandboxed */ }
  }

  const st = window.__mpCoop = {
    version: VERSION, mobile: !!isMobile, syncHz, role: room ? (wantRole || '') : '', room, ws: room ? makeWsUrl(room) : '',
    LINK_STATE, linkState: LINK_STATE.OFF, connected: false, box: false, menuBridge: false, epoch: 0, sessionId: 0,
    levelEpoch: 0, peerLevelEpoch: 0, followedLevel: '', followedEpoch: 0,
    localDifficulty: -1, peerDifficulty: -1, peerMaxHp: 60,
    isPublic: q.has('coop') ? false : initPrefs.isPublic, afkKick: initPrefs.afkKick, shareCheats: initPrefs.shareCheats,
    cheatsMask: initPrefs.cheatsMask, hostCheatsMask: initPrefs.cheatsMask, effectiveCheats: initPrefs.cheatsMask,
    localReady: false, peerReady: false, lobbies: [],
    afkIdleMs: 0, afkWarned: false, kickedReason: '',
    transport: 'ws', p2pTx: 0, p2pRx: 0, wsTx: 0, wsRx: 0, jitterMs: 0, _dropP2p: null,
    waypoint: { visible: false, offscreen: false, x: 0, y: 0, distM: 0, downed: false },
    enSmoothSteps: 0, enHardSnaps: 0, enFirePulses: 0,
    engineState: 0, rttMs: 0, txPackets: 0, droppedPackets: 0, rxPackets: 0, lastRxMs: 0,
    positionErrorM: 0, maxPositionErrorM: 0, maxP2StepM: 0, txEvents: 0, rxEvents: 0, lostEvents: 0,
    localPos: null, localYaw: 0, localHp: 0, localFlags: 0, localMode: 0, peerPos: null, peerHp: 0, peerFlags: 0, peerMode: 0, p2Pos: null, p2Hp: 0,
    level: '', peerLevel: '', p2Ptr: 0, retargets: 0, p2Shots: 0, p2Hits: 0, revives: 0, rxApplied: 0, enemies: 0, err: '',
    openRoom: null, joinRoom: null, leaveRoom: null, quickJoin: null, kickPartner: null, refreshLobbies: null, jumpChapter: null, setCheat: null, setReady: null, notifyActive: null,
  };

  const urlLevel = /^\w{1,31}$/.test(q.get('level') || '') ? q.get('level') : '';
  // Invite link: the page boots straight into the host's chapter (web/index.html backdrop awaits MPCoopBoot). bootLevel/bootEpoch then
  // name that already-loaded level for the epoch WELCOME reported, so follow() adopts it instead of a second gm_init; bootLoadoutDue
  // owes the chapter loadout once the level is up (a gm_init load brings its own; a host savegame carries the weapons).
  let bootLevel = urlLevel, bootEpoch = 0, bootOfferEpoch = 0, bootLoadoutDue = false, bootSettled = !q.has('coop'), bootResolve = null, bootT0 = performance.now();
  // Resolves '' or {level, save}: save = the host's live savegame (Uint8Array) or null (web/index.html boots it with S_LoadGame).
  window.MPCoopBoot = bootSettled ? Promise.resolve('') : new Promise(r => { bootResolve = r; });
  // Stage (a) of that boot, for the page's first decision (web/index.html): is this page a joiner, and in which chapter. Resolves once,
  // '' or the host's level: at WELCOME (role client and a valid level in the room), or '' at WELCOME of anyone else or 1500 ms from
  // script load with none. The launcher is not opened before it; the savegame (MPCoopBoot, stage b) follows with its own 5000 ms.
  let joinDecided = !q.has('coop'), joinResolve = null;
  window.MPCoopJoin = joinDecided ? Promise.resolve('') : new Promise(r => { joinResolve = r; });
  const joinDecide = lv => { if (joinDecided) return; joinDecided = true; joinResolve(lv); };
  // Snapshot transfer (client side), one writer: snapSet. idle -> requested (K_SNAPREQ sent) -> receiving -> ready | failed.
  // SNAP_BUSY_MS: a host that answers "busy" (in a scene, saving, just served one) is asked again every 1500 ms for this long before the
  // page gives up and loads the chapter from its start: waiting costs less than the chapter's own opening scene.
  const SNAP_CHUNK = 8000, SNAP_MAX = 4 << 20, SNAP_WAIT_MS = 5000, SNAP_BUSY_MS = 20000;   // 8000 + HDR stays under the relay's 8192-byte binary limit
  const INPAGE_SNAP_WAIT_MS = 4500, INPAGE_BUSY_MS = 6000;
  let inPageJoin = { active: false, room: '', level: '', epoch: 0, gen: 0, t0: 0, holdGen: 0 };
  let inPageHoldTimer = 0;
  let lastSnap = { blob: null, gz: null, gzTried: false, lv: '', ep: 0, at: -1e9 };
  const snap = { state: 'idle', id: 0, t0: 0, first: 0, count: 0, len: 0, crc: 0, got: 0, parts: [], save: null, compressed: false };   // + busy: asked, the host said later
  const snapSet = (state, o = {}) => { Object.assign(snap, o, { state }); if (state === 'failed') snap.parts = []; };
  // Read-only for the boot screen (web/index.html bootUI): the snapshot transfer's state and counts, and the chapter labels.
  Object.defineProperties(st, { join: { get: () => ({ state: snap.state, got: snap.got, count: snap.count, len: snap.len }) }, chapterLabel: { value: CHAPTER_LABEL } });
  const settleBoot = (lv, save = null) => { if (bootSettled) return false; bootSettled = true;
    if (snap.state === 'idle' && performance.now() - bootT0 >= 1500) lv = '';   // past the deadline the page booted without it
    if (snap.state === 'ready') save = snap.save;
    bootResolve(lv ? { level: lv, save } : ''); return !!lv; };
  // web/index.html calls this only when the backdrop really boots into the offered level (desktop live backdrop). A phone or a picker
  // boot never awaits the offer, so nothing is adopted there and the follow loads as before. withSave: the host's savegame was booted.
  window.MPCoopBootTaken = (lv, withSave = false) => { if (lv && st.role === 'client' && lv === st.peerLevel) { bootLevel = lv; bootEpoch = bootOfferEpoch; bootLoadoutDue = !withSave; } };
  // A slow relay never delays the boot: 1500 ms from script load for WELCOME, then SNAP_WAIT_MS from the request. An interval, not a timeout: the reconnect timer stays the first timeout.
  const bootDeadline = setInterval(() => {
    if (!joinDecided && performance.now() - bootT0 >= 1500) joinDecide('');
    if (bootSettled) { clearInterval(bootDeadline); return; }
    const asked = snap.state === 'requested' || snap.state === 'receiving' || snap.state === 'busy';
    if (asked ? performance.now() - snap.t0 >= SNAP_WAIT_MS : performance.now() - bootT0 >= 1500) {
      if (asked) { snapSet('failed'); settleBoot(st.peerLevel); } else settleBoot('');
      clearInterval(bootDeadline);
    }
  }, 250);
  let downSince = 0, prevPos = null, prevSent = 0, prevTransit = null, jitterEwma = 0;
  let welcomed = false, ws = null, box = 0, mbPtr = 0, txSeq = 0, lastRxSeq = 0, lastPeerEventSeq = 0, lastTxEventSeq = 0;
  let pc = null, dc = null, p2pGen = 0, p2pLastRx = 0, p2pSuppressed = false, pendingIce = [];
  let hostLevel = '', hostLevelEpoch = 0, hostLevelReady = false, hostReloadArmed = false, hostWasDead = false, hostJumpInflight = false, hostJumpSettlingUntil = 0, sentLevel = '', sentLevelEpoch = 0;
  let clientWasDead = false, clientSelfReloadLevel = '', clientSelfReloadUntil = 0;
  let initialSyncDone = false, midLevelAtWelcome = false, followGen = 0, followTargetLevel = '', followTargetEpoch = 0, lastFollowTry = -Infinity, retry = 500, retryTimer = 0;
  // OWNER 2026-12-07: a client whose host left waits this long for the host to come back (a reload), then plays Solo.
  const HOST_GONE_MS = Math.max(1000, Number(q.get('coop_host_gone_ms')) || 60000);   // ?coop_host_gone_ms= for tests
  let hostGoneTimer = 0, clientEverSynced = false, hostLeftMidFollow = false;
  let lastMenuSig = '', uiGen = 0, peerSuggested = '', pollingCmds = false, lobbyRefreshSeq = 0;
  let lobbyFetchInflight = false, lastLobbyFetchMs = -Infinity;
  // AFK tracking (Host tracks real P2 movement/aim/buttons/menu activity; Client tracks local countdown & menu heartbeat).
  let p2LastActiveMs = 0, p2LastPos = null, p2LastYaw = null, p2LastPitch = null, p2WarnSentAt = 0;
  let localAfkCountdownEnd = 0, lastClientActiveSend = 0, lastPeerCheatsMask = 0, prevLocalYaw = null;
  let wasPeerDown = false, captionTimer = 0, captionInteractive = false;
  let soloReloadGen = 0, soloReloadTimer = 0;
  let prevMenuVis = null;

  let menuEnteredAt = 0, lastSpecLevel = '', hoverSpecTimer = 0, hoverSpecLevel = '';
  const M = () => window.RN_M;
  const holdJoin = on => { if (typeof st.holdJoin === 'function') st.holdJoin(on); };
  function prefetchLevel(lv, speculative = false) {
    const target = validLevel(lv);
    if (!target) return;
    if (!speculative) {
      lastSpecLevel = '';
      if (hoverSpecTimer) { clearTimeout(hoverSpecTimer); hoverSpecTimer = 0; }
      hoverSpecLevel = '';
    }
    const m = M();
    if (!m || typeof m._rn_prefetch_buf !== 'function' || typeof m._rn_prefetch_go !== 'function') return;
    const ptr = m._rn_prefetch_buf() >>> 0;
    if (!ptr) return;
    const s = ((speculative ? 'spec:' : '') + target).slice(0, 63);
    for (let i = 0; i < s.length; i++) m.HEAPU8[ptr + i] = s.charCodeAt(i);
    m.HEAPU8[ptr + s.length] = 0;
    m._rn_prefetch_go();
  }
  function updateMenuEnteredAt() {
    if (inGameMenu() && !isBootVisible() && !room && st.linkState === LINK_STATE.OFF) {
      menuEnteredAt ||= performance.now();
    } else {
      menuEnteredAt = 0;
      if (hoverSpecTimer) { clearTimeout(hoverSpecTimer); hoverSpecTimer = 0; }
      hoverSpecLevel = '';
    }
  }
  function maybeSpeculativePrefetch(preferredLv = '') {
    if (isMobile) return;
    if (['compact', 'ultralite', 'low', 'phone'].includes(window.MP_PROFILE || '')) return;
    const conn = typeof navigator !== 'undefined' ? navigator?.connection : null;
    if (conn?.saveData || /2g/i.test(conn?.effectiveType || '')) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    if (isBootVisible() || !inGameMenu() || room || st.linkState !== LINK_STATE.OFF) return;
    if (!(menuEnteredAt > 0)) return;   // no dwell: the guess yields to the guest's reads (host/files.c pre_main), and the line idles in the menu (bench_pf j1: 4 s at 0 MB/s before the click)
    const pick = validLevel(preferredLv)
      || validLevel(st.lobbies.find(x => x && x.inGame && validLevel(x.level) && !isBannedRoom(x.room))?.level)
      || validLevel(st.lobbies.find(x => x && validLevel(x.level) && !isBannedRoom(x.room))?.level);
    if (pick && pick !== lastSpecLevel) {
      lastSpecLevel = pick;
      prefetchLevel(pick, true);
    }
  }
  let inPageLoadInflight = false, inPageLoadSeq = 0;   // the in-place S_LoadGame(13) is waiting for the JumpBox or queued (finishInPageJoin)
  function cancelJumpBox() {
    const m = M();
    const jb = typeof m?._rn_jump_box === 'function' ? (m._rn_jump_box() >>> 0) : 0;
    if (jb) {
      const seq = Atomics.load(m.HEAPU32, jb >>> 2);
      if (seq) Atomics.store(m.HEAPU32, (jb + 16) >>> 2, seq);
    }
  }
  // host/jump.c runs the mailbox only between game frames, so a batch cancelled during a level load (a solo reload's gm_init) stays
  // busy until that load ends: wait for it, bounded.
  async function waitJumpIdle(ms) {
    const m = M();
    const jb = typeof m?._rn_jump_box === 'function' ? (m._rn_jump_box() >>> 2) : 0;
    for (const end = performance.now() + ms; jb && performance.now() < end; await new Promise(r => setTimeout(r, 50))) {
      if (Atomics.load(m.HEAPU32, jb) === Atomics.load(m.HEAPU32, jb + 1)) return true;
    }
    return false;
  }
  function clearInPageHoldTimer() {
    if (inPageHoldTimer) {
      if (typeof clearInterval === 'function') clearInterval(inPageHoldTimer);
      inPageHoldTimer = 0;
    }
  }
  function releaseInPageHold(holdGen, t0 = performance.now()) {
    clearInPageHoldTimer();
    const waitT0 = performance.now();
    const check = () => {
      if (inPageJoin.holdGen !== holdGen) { clearInPageHoldTimer(); return; }
      const elapsed = performance.now() - waitT0;
      if (!room || st.role !== 'client' || elapsed > 15000) {
        clearInPageHoldTimer();
        holdJoin(false);
        return;
      }
      const s = window.MPFF?.read?.();
      const ready = !!(s && s.mode === 3 && (s.flags & 3) === 3 && ((s.flags >> 8) & 15) === 1 && (s.control & 1));
      const m = box ? M() : null;
      const p2 = m?.HEAPU32 ? m.HEAPU32[(box + O.stat) >>> 2] : st.p2Ptr;
      if (ready && (p2 || !st.connected || elapsed > 500)) {
        clearInPageHoldTimer();
        holdJoin(false);
        try { window.RN_AUDIO?.ctx?.resume?.(); } catch {}
        console.log(`[coop] in-place join: in the world ${((performance.now() - t0) / 1000).toFixed(2)} s`);
      }
    };
    check();
    if (inPageJoin.holdGen === holdGen && joinHold) {
      inPageHoldTimer = setInterval(check, 16);
    }
  }
  function finishInPageJoin(blob) {
    if (!inPageJoin.active) return;
    const { room: jRoom, level: lv, epoch: ep, t0, holdGen } = inPageJoin;
    inPageJoin.active = false;
    if (jRoom !== room || st.role !== 'client' || !st.connected) {
      if (inPageJoin.holdGen === holdGen) holdJoin(false);
      return;
    }
    if (blob && blob.length) {
      const m = M();
      let ptr = 0, rc = -1;
      try {
        if (m && typeof m._rn_snap_buf === 'function' && typeof m._rn_snap_stage === 'function') {
          ptr = m._rn_snap_buf(blob.length) >>> 0;
          const h = (m.wasmMemory && m.HEAPU8.buffer !== m.wasmMemory.buffer) ? new Uint8Array(m.wasmMemory.buffer) : m.HEAPU8;
          if (ptr && h && ptr + blob.length <= h.length) {
            h.set(blob, ptr);
            rc = m._rn_snap_stage(13, blob.length);
          } else {
            ptr = 0;
          }
        }
      } catch (e) {
        console.warn('coop: stage failed', e);
        ptr = 0;
        rc = -1;
      }
      const ff = window.MPFF;
      if (ptr && rc === 0 && ff?.send) {
        const s = ff.read?.();
        const lines = [];
        if (s?.mode === 2) lines.push('!@skipcomic');
        lines.push('x_modeswitch->S_LoadGame(13);', 'x_modeswitch->s_modeswitch(game);', '!@skipcomic');
        const fGen = followGen;
        transition('FOLLOW_START', { gen: fGen, targetLevel: lv, targetEpoch: ep, kind: 'load' });
        bootLevel = lv; bootEpoch = ep; bootLoadoutDue = false;
        console.log(`[coop] in-place join: S_LoadGame(13) into ${lv} (snap ${(blob.length / 1024).toFixed(1)} KB in ${Math.round(performance.now() - t0)} ms)`);
        // A solo reload's gm_init can still own the JumpBox (Leave, then Join during its load): MPFF.send gives a busy box 4 s, and
        // the chapter fallback then replays the level's opening scene. follow() stays out meanwhile: its gm_init would replace the save.
        const myLoad = ++inPageLoadSeq;
        inPageLoadInflight = true;
        Promise.resolve(waitJumpIdle(30000)).then(() => {
          if (jRoom !== room || inPageJoin.holdGen !== holdGen || st.role !== 'client' || !st.connected) return false;
          return ff.send(lines, 60000);
        }).finally(() => {
          if (inPageLoadSeq === myLoad) inPageLoadInflight = false;
        }).then(ok => {
          transition('FOLLOW_DONE', { gen: fGen, ok: !!ok, targetLevel: lv, targetEpoch: ep, kind: 'load' });
          if (ok) {
            releaseInPageHold(holdGen, t0);
          } else if (inPageJoin.holdGen === holdGen) {
            holdJoin(false);
            lastFollowTry = -Infinity;
            follow();
          }
        }, () => {
          transition('FOLLOW_DONE', { gen: fGen, ok: false, targetLevel: lv, targetEpoch: ep, kind: 'load' });
          if (inPageJoin.holdGen === holdGen) {
            holdJoin(false);
            lastFollowTry = -Infinity;
            follow();
          }
        });
        return;
      }
    }
    if (inPageJoin.holdGen === holdGen) holdJoin(false);
    lastFollowTry = -Infinity;
    transition('REFRESH');
    follow();
  }
  const roleNum = () => st.role === 'host' ? 1 : st.role === 'client' ? 2 : 0;
  const r2 = v => Math.round(v * 100) / 100;
  const vec = (dv, at) => [r2(dv.getFloat32(at, true)), r2(dv.getFloat32(at + 4, true)), r2(dv.getFloat32(at + 8, true))];
  const cstr = (pk, at) => { let s = ''; for (let k = 0; k < 32 && pk[at + k]; k++) s += String.fromCharCode(pk[at + k]); return s; };
  const validLevel = s => typeof s === 'string' && /^\w{1,31}$/.test(s) ? s : '';
  const validEpoch = v => { const n = Number(v); return Number.isInteger(n) && n >= 0 ? n : 0; };

  function playerMaxHp(diff) {
    const base = 60;
    if (!Number.isInteger(diff) || diff < 0) return base;
    const mode = diff >>> 16, step = diff & 0xffff;
    let mult = 1.0;
    if (mode === 1) {
      const s = Math.min(step, 6);
      mult = s <= 3 ? 2.0 - s / 3 : 1.0 - (s - 3) * 0.2;
    } else if (mode === 2) mult = 0.4;
    else if (mode === 3) mult = 0.3;
    else if (mode === 4) mult = 0.9;
    return base * mult;
  }

  function recomputeEffectiveCheats() {
    st.effectiveCheats = (st.role === 'client' && st.shareCheats) ? (st.hostCheatsMask & 31) : (st.cheatsMask & 31);
  }

  // ---- link & follow state machine (single writer: transition()) -----------------------------------------------------
  function needsFollow() {
    if (st.role !== 'client' || !st.connected || !st.peerLevel) return false;
    return st.peerLevel !== st.followedLevel || st.peerLevelEpoch > st.followedEpoch;
  }

  function computeLinkState() {
    if (!room || st.err === 'room full' || st.err === 'no host' || st.err === 'kicked_afk' || st.err === 'kicked' || st.err === 'banned' || st.err === 'host_ended' || (st.err === 'role taken' && !welcomed)) return LINK_STATE.OFF;
    if (!ws || !welcomed) return LINK_STATE.CONNECTING;
    if (!st.connected) return LINK_STATE.WAITING_PEER;
    if (st.linkState === LINK_STATE.FOLLOW_INFLIGHT) return LINK_STATE.FOLLOW_INFLIGHT;
    if (needsFollow()) return LINK_STATE.FOLLOW_PENDING;
    const fresh = st.lastRxMs > 0 && performance.now() - st.lastRxMs < 3000;
    if (!st.err && st.box && st.engineState === 3 && fresh) return LINK_STATE.ACTIVE;
    return LINK_STATE.SYNCING;
  }

  function resetAfkTracking() {
    p2LastActiveMs = performance.now();
    p2LastPos = null;
    p2LastYaw = null;
    p2LastPitch = null;
    p2WarnSentAt = 0;
    st.afkIdleMs = 0;
    st.afkWarned = false;
    localAfkCountdownEnd = 0;
  }

  function dropDeadLobby(rm) {
    const c = cleanRoomCode(rm);
    if (!c || !st.lobbies.length) return;
    const before = st.lobbies.length;
    st.lobbies = st.lobbies.filter(x => x && x.room && cleanRoomCode(x.room) !== c);
    if (st.lobbies.length !== before) { mbTextStale = true; syncMenuBridge(); drawLobby(); }
  }

  function armHostGoneTimer() {
    if (st.role !== 'client' || st.connected || !room) return;
    clearTimeout(hostGoneTimer);
    const goneRoom = room;
    // On the main menu (no live or loading chapter), do not trap the player for 60s waiting on a dead host.
    const inLevel = !!(currentLiveLevel() || followTargetLevel);
    const waitMs = inLevel ? HOST_GONE_MS : Math.min(HOST_GONE_MS, 5000);
    hostGoneTimer = setTimeout(() => {
      hostGoneTimer = 0;
      if (room !== goneRoom || st.connected || st.role !== 'client') return;
      const prevLevel = currentLiveLevel();
      const skipRedundantReload = hostLeftMidFollow && !clientEverSynced;
      dropDeadLobby(goneRoom);
      leaveRoom(true, { reload: false });
      if (prevLevel && !skipRedundantReload) reloadSoloChapter(prevLevel);
      showCaption(prevLevel ? 'HOST GONE · PLAYING SOLO' : 'HOST GONE · BACK TO MENU', 3600, false, true);
    }, waitMs);
  }

  function transition(ev, d = {}) {
    switch (ev) {
      case 'LEAVE':
        clearTimeout(retryTimer); retryTimer = 0;
        clearTimeout(hostGoneTimer); hostGoneTimer = 0;
        if (ws) { const old = ws; ws = null; try { old.close(1000, 'leave'); } catch {} }
        teardownP2p(false);
        room = '';
        st.room = '';
        st.ws = '';
        st.role = '';
        wantRole = '';
        strictJoin = false;
        welcomed = false;
        st.connected = false;
        st.peerPos = null;
        st.peerDifficulty = -1;
        st.peerLevel = '';
        st.peerLevelEpoch = 0;
        st.followedLevel = '';
        st.followedEpoch = 0;
        st.localReady = false;
        st.peerReady = false;
        peerSuggested = '';
        lastPeerCheatsMask = 0;
        st.err = d.err || '';
        st.kickedReason = d.kickedReason || '';
        hostLevel = ''; hostLevelEpoch = 0; hostJumpInflight = false; hostJumpSettlingUntil = 0; sentLevel = ''; sentLevelEpoch = 0;
        initialSyncDone = false;
        bootLevel = urlLevel; bootEpoch = 0; bootLoadoutDue = false;
        inPageJoin.active = false;
        inPageJoin.holdGen++;
        inPageLoadInflight = false;
        clearInPageHoldTimer();
        holdJoin(false);
        snapSet('idle');
        lastSnap = { blob: null, gz: null, gzTried: false, lv: '', ep: 0, at: -1e9 };
        lastLobbyFetchMs = -Infinity;
        midLevelAtWelcome = false;
        clientEverSynced = false;
        hostLeftMidFollow = false;
        followTargetLevel = ''; followTargetEpoch = 0;
        lastFollowTry = -Infinity;
        followGen += 1;
        resetAfkTracking();
        recomputeEffectiveCheats();
        clearRx();
        bumpSession();
        syncUrlRoom('');
        st.linkState = LINK_STATE.OFF;
        break;
      case 'CONNECT':
        st.err = '';
        st.kickedReason = '';
        st.linkState = LINK_STATE.CONNECTING;
        break;
      case 'OPEN':
        retry = 500;
        if (!st.err.startsWith('abi ')) st.err = '';
        st.linkState = computeLinkState();
        break;
      case 'ERROR':
        if (!st.err) st.err = 'link error';
        break;
      case 'ABI_ERR':
        st.err = d.err || 'abi error';
        break;
      case 'CLOSE':
        ws = null;
        teardownP2p(false);
        if (inPageJoin.active) {
          inPageJoin.active = false;
          inPageJoin.holdGen++;
          clearInPageHoldTimer();
          holdJoin(false);
          snapSet('idle');
        }
        st.connected = false;
        st.peerPos = null;
        st.peerDifficulty = -1;
        st.peerLevel = '';
        st.peerLevelEpoch = 0;
        st.peerReady = false;
        lastFollowTry = -Infinity;
        followTargetLevel = ''; followTargetEpoch = 0;
        followGen += 1;
        resetAfkTracking();
        clearRx();
        bumpSession();
        if (d.code === 4001) {
          const prevRoom = room;
          transition('LEAVE', { err: 'room full' });
          dropDeadLobby(prevRoom);
          showCaption('GAME IS FULL', 3600, true, true);
          return;
        } else if (d.code === 4004) {
          const prevRoom = room;
          transition('LEAVE', { err: 'no host' });
          dropDeadLobby(prevRoom);
          showCaption('GAME NOT FOUND', 3600, true, true);
          return;
        } else if (d.code === 4002 && !welcomed) {
          transition('LEAVE', { err: 'role taken' });
          showCaption('SLOT TAKEN', 3600, true, true);
          return;
        } else if (d.code === 4003) {
          const prevRoom = room, wasClient = st.role === 'client', prevLevel = currentLiveLevel();
          const skipRedundantReload = hostLeftMidFollow && !clientEverSynced;
          const afk = d.reason === 'kicked_afk' || st.kickedReason === 'afk';
          if (!afk && prevRoom) banRoom(prevRoom);
          transition('LEAVE', { err: afk ? 'kicked_afk' : 'kicked', kickedReason: afk ? 'afk' : 'host' });
          if (wasClient && prevLevel && !skipRedundantReload) reloadSoloChapter(prevLevel);
          showCaption(
            afk
              ? (prevLevel ? 'DROPPED FOR BEING IDLE · SOLO' : 'DROPPED FOR BEING IDLE')
              : (prevLevel ? 'REMOVED FROM GAME · LOADING SOLO' : 'REMOVED FROM GAME'),
            4500, true, true
          );
          return;
        } else if (d.code === 4005) {
          if (room) banRoom(room);
          transition('LEAVE', { err: 'banned' });
          showCaption('BLOCKED FROM THIS GAME', 4200, true, true);
          return;
        } else if (d.code === 4006) {
          const prevRoom = room, wasClient = st.role === 'client', prevLevel = currentLiveLevel();
          const skipRedundantReload = (st.linkState === LINK_STATE.FOLLOW_INFLIGHT || hostLeftMidFollow) && !clientEverSynced;
          transition('LEAVE', { err: 'host_ended' });
          dropDeadLobby(prevRoom);
          if (wasClient && prevLevel && !skipRedundantReload) {
            reloadSoloChapter(prevLevel);
            showCaption('HOST ENDED CO-OP · LOADING SOLO', 4200, false, true);
          } else {
            showCaption(prevLevel ? 'HOST ENDED CO-OP · PLAYING SOLO' : 'HOST ENDED CO-OP', 3600, false, true);
          }
          return;
        } else if (!room) {
          st.linkState = LINK_STATE.OFF;
        } else {
          st.err = 'reconnecting';
          st.linkState = LINK_STATE.CONNECTING;
        }
        break;
      case 'WELCOME': {
        welcomed = true;
        teardownP2p(false);
        if (!st.err.startsWith('abi ')) st.err = '';
        st.role = d.role;
        st.epoch = Number(d.epoch) || 0;
        st.connected = d.peers >= 2;
        st.peerPos = null;
        st.peerDifficulty = -1;
        sentLevel = '';
        sentLevelEpoch = 0;
        followGen += 1;
        lastFollowTry = -Infinity;
        if (d.lobby && typeof d.lobby === 'object') {
          if (st.role === 'client') {
            st.isPublic = !!d.lobby.isPublic;
            st.afkKick = d.lobby.afkKick !== false;
            st.shareCheats = !!d.lobby.shareCheats;
            st.hostCheatsMask = Number.isInteger(d.lobby.hostCheats) ? (d.lobby.hostCheats & 31) : 0;
            st.localReady = false;
          } else {
            st.peerReady = !!d.lobby.peerReady;
          }
        }
        recomputeEffectiveCheats();
        const lv = validLevel(d.level);
        const ep = lv ? validEpoch(d.levelEpoch) : 0;
        st.peerLevel = lv;
        st.peerLevelEpoch = ep;
        let startInPageSnap = false;
        if (liveJoin && st.role === 'client' && CHAPTER_LIST.includes(lv)) {
          const m = M();
          const canInPlace = !!(m && typeof m._rn_snap_buf === 'function' && typeof m._rn_snap_stage === 'function' && window.MPFF?.send);
          if (canInPlace) {
            liveJoin = false;
            prefetchLevel(lv);
            cancelSoloReload();
            inPageJoin = { active: true, room, level: lv, epoch: ep, gen: ++inPageJoin.gen, t0: performance.now(), holdGen: inPageJoin.holdGen + 1 };
            holdJoin(true);
            showCaption('JOINING ' + (CHAPTER_LABEL[lv] || lv).toUpperCase() + '…', 8000, false, true);
            snap.first = 0;
            startInPageSnap = true;
          } else {
            liveJoin = false;
            try {
              const u = new URL(location.href);
              u.searchParams.set('coop', room); u.searchParams.delete('level'); u.searchParams.delete('coop_role');
              sessionStorage.setItem('mp.autojoin', room);      // the gate enters by itself: the JOIN was already clicked here
              showCaption(`JOINING ${CHAPTER_LABEL[lv] || lv}…`.toUpperCase(), 8000, false, true);
              leaving = true;
              location.replace(u.href);
              return;
            } catch { /* sandboxed: the follow below loads the chapter as before */ }
          }
        }
        liveJoin = false;
        joinDecide(st.role === 'client' && CHAPTER_LIST.includes(lv) ? lv : '');
        if (!startInPageSnap) {
          if (st.role === 'client' && CHAPTER_LIST.includes(lv)) { bootOfferEpoch = ep; if (!(st.connected && !bootSettled && performance.now() - bootT0 < 1500 && snapRequest())) settleBoot(lv); } else settleBoot('');
        }
        if (st.role === 'client' && lv && lv === st.followedLevel && ep > 0 && ep < st.followedEpoch) {
          st.followedEpoch = 0;
        }
        const boxFlags = box ? (M().HEAPU32[(box + O.txFlags) >>> 2] & COOP_F_MASK) : 0;
        const ffFlags = window.MPFF?.read?.()?.flags || 0;
        midLevelAtWelcome = !!((st.localFlags | boxFlags | ffFlags) & 1);
        if (!startInPageSnap && st.role === 'client' && lv && !st.followedLevel && !initialSyncDone && ep <= 1 && !midLevelAtWelcome && (st.level === lv || (!st.level && bootLevel === lv))) {
          st.followedLevel = lv;
          st.followedEpoch = ep;
          initialSyncDone = true;
        }
        resetAfkTracking();
        clearRx();
        bumpSession();
        if (st.role === 'host') {
          sendLobbyState();
          if (st.connected) startP2pHost();
        } else if (st.role === 'client' && st.cheatsMask) {
          send(JSON.stringify({ type: 'peer_cheats', mask: st.cheatsMask & 31 }));
        }
        st.linkState = LINK_STATE.CONNECTING;
        st.linkState = computeLinkState();
        if (st.role === 'client') {
          if (st.connected) { clearTimeout(hostGoneTimer); hostGoneTimer = 0; }
          else armHostGoneTimer();
        }
        if (startInPageSnap) {
          if (!(st.connected && snapRequest())) finishInPageJoin(null);
        }
        break;
      }
      case 'PEER_JOINED':
        clearTimeout(hostGoneTimer); hostGoneTimer = 0;
        hostLeftMidFollow = false;
        teardownP2p(false);
        st.connected = true;
        st.peerReady = false;
        if (d.epoch) st.epoch = Number(d.epoch);
        sentLevel = '';
        sentLevelEpoch = 0;
        resetAfkTracking();
        clearRx();
        bumpSession();
        if (st.role === 'host') {
          sendLobbyState();
          startP2pHost();
        }
        showCaption('PARTNER JOINED');
        st.linkState = computeLinkState();
        break;
      case 'PEER_LEFT': {
        const wasFollowInflight = st.linkState === LINK_STATE.FOLLOW_INFLIGHT;
        teardownP2p(false);
        if (inPageJoin.active) {
          inPageJoin.active = false;
          inPageJoin.holdGen++;
          clearInPageHoldTimer();
          holdJoin(false);
          snapSet('idle');
        }
        st.connected = false;
        st.peerPos = null;
        st.peerDifficulty = -1;
        st.peerLevel = '';
        st.peerLevelEpoch = 0;
        // Preserve followedLevel/followedEpoch across brief Host network blips so P2 does not reload the chapter unnecessarily.
        st.peerReady = false;
        peerSuggested = '';
        lastPeerCheatsMask = 0;
        lastFollowTry = -Infinity;
        followGen += 1;
        resetAfkTracking();
        clearRx();
        bumpSession();
        showCaption(st.role === 'host' ? (st.isPublic ? 'PARTNER LEFT · ROOM OPEN' : 'PARTNER LEFT') : 'HOST DISCONNECTED', 3600, false, true);
        st.linkState = LINK_STATE.WAITING_PEER;
        if (st.role === 'client') {
          if (wasFollowInflight && !clientEverSynced) hostLeftMidFollow = true;
          armHostGoneTimer();
        }
        followTargetLevel = ''; followTargetEpoch = 0;
        break;
      }
      case 'PEER_LEVEL': {
        if (st.role !== 'client') break;
        const lv = validLevel(d.level);
        if (!lv) break;
        if (Number.isInteger(d.diff) && d.diff >= 0) st.peerDifficulty = d.diff;
        if (d.fromPacket) {
          if (lv !== st.peerLevel) { st.peerLevel = lv; st.peerLevelEpoch = 0; }
        } else {
          const ep = validEpoch(d.levelEpoch);
          st.peerLevel = lv;
          st.peerLevelEpoch = ep;
          // If a brand-new / restarted Host sends a lower levelEpoch (e.g. ep=1 < followedEpoch=2) for the same chapter, force a clean reload.
          if (ep > 0 && lv === st.followedLevel && ep < st.followedEpoch) st.followedEpoch = 0;
          // If P2P K_STATE triggered the initial follow of lv before the JSON levelEpoch arrived, adopt this epoch so P2 doesn't double-load.
          else if (ep > 0 && lv === st.followedLevel && st.followedEpoch === 0) st.followedEpoch = ep;
          if (ep > 0 && st.linkState === LINK_STATE.FOLLOW_INFLIGHT && lv === followTargetLevel && followTargetEpoch === 0) followTargetEpoch = ep;
        }
        if (st.linkState !== LINK_STATE.FOLLOW_INFLIGHT) st.linkState = computeLinkState();
        break;
      }
      case 'FOLLOW_ADOPT':
        st.followedLevel = d.level;
        st.followedEpoch = d.levelEpoch;
        initialSyncDone = true;
        st.linkState = computeLinkState();
        break;
      case 'FOLLOW_START':
        if (d.kind === 'load') bootLoadoutDue = false;
        followTargetLevel = d.targetLevel || '';
        followTargetEpoch = validEpoch(d.targetEpoch);
        st.linkState = LINK_STATE.FOLLOW_INFLIGHT;
        break;
      case 'FOLLOW_DONE':
        if (d.kind === 'load' && d.ok) {
          st.followedLevel = d.targetLevel;
          st.followedEpoch = Math.max(validEpoch(d.targetEpoch), d.targetLevel === followTargetLevel ? followTargetEpoch : 0);
          initialSyncDone = true;
          midLevelAtWelcome = false;
        }
        if (d.gen !== followGen) break;
        if (d.kind === 'load' && d.ok) {
          if (needsFollow()) lastFollowTry = -Infinity;
        } else if (d.kind === 'skipcomic' && d.ok) {
          lastFollowTry = -Infinity;
        }
        followTargetLevel = '';
        followTargetEpoch = 0;
        st.linkState = LINK_STATE.SYNCING;
        st.linkState = computeLinkState();
        break;
      case 'REFRESH':
        st.linkState = computeLinkState();
        break;
    }
    syncMenuBridge();
    syncWpLoop();
  }

  // ---- engine side (CoopBox v3 + MenuBridge v1) ----------------------------------------------------------------------
  function findBox() {
    const m = M(); if (!m || typeof m._rn_coop_box !== 'function') return 0;
    const b = m._rn_coop_box() >>> 0;
    if (!b || m.HEAPU32[b >>> 2] !== MAGIC) return 0;
    const ver = m.HEAPU32[(b + O.ver) >>> 2];
    if (ver !== VERSION) { transition('ABI_ERR', { err: `abi v${ver}!=v${VERSION}` }); return 0; }
    return b;
  }
  function findMenuBridge() {
    const m = M(); if (!m || typeof m._rn_menu_bridge !== 'function') return 0;
    const p = m._rn_menu_bridge() >>> 0;
    if (!p || m.HEAPU32[p >>> 2] !== MB_MAGIC || m.HEAPU32[(p + MB.ver) >>> 2] !== MB_VER) return 0;
    return p;
  }
  function writeCStr(m, off, str, maxBytes) {
    // Max Payne's bitmap menu font is pure 7-bit ASCII; map non-ASCII punctuation (e.g. middle dot) cleanly to '-'.
    const s = String(str || '').replace(/[^\x20-\x7e]/g, '-').slice(0, maxBytes - 1);
    for (let i = 0; i < maxBytes; i++) m.HEAPU8[off + i] = i < s.length ? s.charCodeAt(i) : 0;
  }
  let lastMbScalarSig = '', lastMbTextKey = '', lastMbPtr = 0, mbTextStale = true;
  function formatLobbyLabel(item) {
    if (!item || !item.room) return '-';
    const lv = item.level ? (CHAPTER_LABEL[item.level] || item.level).replace(/[^\x20-\x7e]/g, '-') : 'Open Lobby';
    const status = item.inGame ? '[Playing]' : '[In Menu]';
    const tag = item.shareCheats ? ' - Cheats' : '';
    return `${lv} ${status}${tag}`.slice(0, 42);
  }
  function formatLobbyTip(item) {
    if (!item?.room) return 'No public games found - Host your own or Refresh';
    const lv = item.level ? (CHAPTER_LABEL[item.level] || item.level).replace(/[^\x20-\x7e]/g, '-') : 'Open Lobby';
    const afk = item.afkKick === false ? 'Idle Kick Off' : 'Idle Kick 90s';
    const ch = item.shareCheats ? 'Shared Cheats' : 'Own Cheats';
    return `Join ${lv} (${item.inGame ? 'Playing' : 'In Menu'}) - ${afk} - ${ch}`;
  }
  function statusLineText() {
    // Keep labels short so they never overlap the right-hand Toggle checkbox column (x=547..571 in 4:3 menu).
    if (!room || st.linkState === LINK_STATE.OFF) return st.lobbies.length ? `Quick Join (${st.lobbies.length})` : 'Quick Join';
    if (st.role === 'host') return st.connected ? 'Kick Partner' : `Invite ${room}`;
    if (st.role === 'client') return st.connected ? `Game ${room}` : `Host Left (${room})`;
    return `Joining ${room}`;
  }
  function statusLineTip() {
    if (!room || st.linkState === LINK_STATE.OFF) {
      return st.lobbies.length > 0
        ? 'Join an open public game right now'
        : 'No open games right now - Host Game to open yours';
    }
    if (st.role === 'host') {
      if (!st.connected) return `Game ${room} (1/2, ${st.isPublic ? 'Public' : 'Private'}) - Copy invite link`;
      return 'Remove partner to their own solo game and reopen 1/2';
    }
    if (st.role === 'client') {
      return st.connected
        ? `In game ${room} - Copy invite link`
        : `Host dropped from ${room} - Reconnecting...`;
    }
    return `Joining game ${room}...`;
  }
  function actionLineText() {
    if (!room || st.linkState === LINK_STATE.OFF) return 'Host Game';
    return st.role === 'client' ? 'Leave Game' : 'End Co-op';
  }
  function actionLineTip() {
    if (!room || st.linkState === LINK_STATE.OFF) {
      return st.isPublic
        ? 'Open a public game for anyone to join'
        : 'Open a private invite-only game';
    }
    return st.role === 'client'
      ? `Leave ${room} and return to solo play`
      : `Close ${room} and return to solo play`;
  }
  function chapterLineTip() {
    if (st.role === 'client') return 'Suggest a chapter and mark yourself ready';
    if (st.role === 'host' && peerSuggested) {
      const name = (CHAPTER_LABEL[peerSuggested] || peerSuggested).replace(/[^\x20-\x7e]/g, '-');
      return `Partner wants ${name} - Pick a chapter to start`;
    }
    if (st.role === 'host') return 'Jump both players to any chapter';
    return 'Jump to any chapter with its starting gear';
  }
  function syncMenuBridge() {
    if (!mbPtr) { mbPtr = findMenuBridge(); st.menuBridge = !!mbPtr; }
    if (!mbPtr) return;
    if (mbPtr !== lastMbPtr) {
      lastMbPtr = mbPtr;
      lastMbScalarSig = '';
      lastMbTextKey = '';
      lastMenuSig = '';
      mbTextStale = true;
    }
    const m = M(), u = m.HEAPU32;
    const rNum = roleNum();
    const connBit = st.connected ? 1 : 0;
    const prBit = st.peerReady ? 1 : 0;
    const lrBit = st.localReady ? 1 : 0;
    const pubBit = st.isPublic ? 1 : 0;
    const afkBit = st.afkKick ? 1 : 0;
    const shBit = st.shareCheats ? 1 : 0;
    const cm = st.cheatsMask & 31;
    const ec = st.effectiveCheats & 31;
    const scalarSig = `${rNum}|${connBit}|${prBit}|${lrBit}|${pubBit}|${afkBit}|${shBit}|${cm}|${ec}`;
    if (scalarSig !== lastMbScalarSig) {
      lastMbScalarSig = scalarSig;
      Atomics.store(u, (mbPtr + MB.role) >>> 2, rNum);
      Atomics.store(u, (mbPtr + MB.peerConn) >>> 2, connBit);
      Atomics.store(u, (mbPtr + MB.peerReady) >>> 2, prBit);
      Atomics.store(u, (mbPtr + MB.localReady) >>> 2, lrBit);
      Atomics.store(u, (mbPtr + MB.isPublic) >>> 2, pubBit);
      Atomics.store(u, (mbPtr + MB.afkKick) >>> 2, afkBit);
      Atomics.store(u, (mbPtr + MB.shareCheats) >>> 2, shBit);
      Atomics.store(u, (mbPtr + MB.cheatsMask) >>> 2, cm);
      Atomics.store(u, (mbPtr + MB.effectiveCheats) >>> 2, ec);
    }
    // Publish JS state before draining the C command ring. A C toggle racing this sync is then either
    // consumed after these stores, or enqueued after them and cannot be overwritten by stale JS values.
    if (!pollingCmds) pollMenuCommands();
    const textKey = `${rNum}|${connBit}|${prBit}|${lrBit}|${pubBit}|${shBit}|${cm}|${ec}|${st.linkState}|${room}|${peerSuggested}|${lobbyRefreshSeq}|${st.lobbies.length}`;
    const inPlay = !inGameMenu() && (st.localMode === 2 || st.localMode === 3 || st.engineState === 3);
    if (inPlay) {
      if (textKey !== lastMbTextKey) mbTextStale = true;
      return;
    }
    if (!mbTextStale && textKey === lastMbTextKey) return;
    lastMbTextKey = textKey;
    mbTextStale = false;
    const sText = statusLineText();
    const aText = actionLineText();
    const sTip = statusLineTip();
    const aTip = actionLineTip();
    const cTip = chapterLineTip();
    const lob = st.lobbies.slice(0, MB_MAX_LOBBIES);
    const lobLabels = [];
    const lobTips = [];
    const lobEn = [];
    for (let i = 0; i < MB_MAX_LOBBIES; i++) {
      if (i < lob.length) { lobLabels.push(formatLobbyLabel(lob[i])); lobTips.push(formatLobbyTip(lob[i])); lobEn.push(1); }
      else { lobLabels.push(i === 0 ? 'No Open Games' : ''); lobTips.push(formatLobbyTip(null)); lobEn.push(0); }
    }
    const sig = `${scalarSig}|${sText}|${aText}|${sTip}|${aTip}|${cTip}|${lobLabels.join(';')}|${lobTips.join(';')}|${lobEn.join(',')}`;
    if (sig !== lastMenuSig) {
      lastMenuSig = sig;
      writeCStr(m, mbPtr + MB.statusText, sText, 64);
      writeCStr(m, mbPtr + MB.actionText, aText, 32);
      writeCStr(m, mbPtr + MB.statusTip, sTip, 96);
      writeCStr(m, mbPtr + MB.actionTip, aTip, 96);
      writeCStr(m, mbPtr + MB.chapterTip, cTip, 96);
      Atomics.store(u, (mbPtr + MB.lobbyCount) >>> 2, lob.length);
      for (let i = 0; i < MB_MAX_LOBBIES; i++) {
        Atomics.store(u, (mbPtr + MB.lobbyEnabled + i * 4) >>> 2, lobEn[i]);
        writeCStr(m, mbPtr + MB.lobbyText + i * 64, lobLabels[i], 64);
        writeCStr(m, mbPtr + MB.lobbyTip + i * 96, lobTips[i], 96);
      }
      uiGen = ((uiGen + 1) >>> 0) || 1;
      Atomics.store(u, (mbPtr + MB.uiGen) >>> 2, uiGen);
    }
  }
  function pollMenuCommands() {
    if (pollingCmds) return;
    if (!mbPtr) { mbPtr = findMenuBridge(); st.menuBridge = !!mbPtr; if (mbPtr) syncMenuBridge(); }
    if (!mbPtr) return;
    pollingCmds = true;
    try {
    const m = M(), u = m.HEAPU32;
    let tail = Atomics.load(u, (mbPtr + MB.cmdTail) >>> 2);
    const head = Atomics.load(u, (mbPtr + MB.cmdHead) >>> 2);
    while (tail !== head) {
      const slot = tail & (MB_CMD_RING - 1);
      const type = u[(mbPtr + MB.cmdType + slot * 4) >>> 2];
      const arg = u[(mbPtr + MB.cmdArg + slot * 4) >>> 2];
      tail = (tail + 1) >>> 0;
      Atomics.store(u, (mbPtr + MB.cmdTail) >>> 2, tail);
      if (type === MCMD.INVITE) {
        triggerInvite();
      } else if (type === MCMD.TOGGLE_ROOM) {
        if (!room || st.linkState === LINK_STATE.OFF) openRoom();
        else leaveRoom();
      } else if (type === MCMD.JOIN_CODE) {
        openCodeBar();
      } else if (type === MCMD.JOIN_LOBBY) {
        const target = st.lobbies[arg];
        if (target?.room) joinRoom(target.room);
      } else if (type === MCMD.REFRESH_LOBBIES || type === MCMD.OPEN_LOBBIES) {
        refreshLobbies(type === MCMD.REFRESH_LOBBIES, type === MCMD.OPEN_LOBBIES ? { background: true, minMs: 1000 } : {});
      } else if (type === MCMD.JUMP_CHAPTER) {
        const lv = CHAPTER_LIST[arg];
        if (lv) {
          if (st.role === 'client') suggestChapter(lv);
          else jumpChapter(lv);
        }
      } else if (type === MCMD.CONFIRM_WAIT) {
        showCaption('WAITING FOR PARTNER', 3200, false, true);
      } else if (type === MCMD.TOGGLE) {
        const id = (arg >>> 8) & 0xff, val = (arg & 1) !== 0;
        handleMenuToggle(id, val);
      } else if (type === MCMD.QUICK_JOIN) {
        quickJoin();
      } else if (type === MCMD.KICK_PARTNER) {
        kickPartner();
      }
    }
    } finally { pollingCmds = false; }
  }

  function handleMenuToggle(id, val) {
    if (id >= 10 && id <= 14) {
      const bit = 1 << (id - 10);
      st.cheatsMask = val ? (st.cheatsMask | bit) : (st.cheatsMask & ~bit);
      if (st.role === 'host') st.hostCheatsMask = st.cheatsMask;
      recomputeEffectiveCheats();
      savePrefs();
      showCaption(`${CHEAT_NAMES[id - 10]} ${val ? 'ON' : 'OFF'}`);
      if (st.role === 'host') sendLobbyState();
      if (st.connected) send(JSON.stringify({ type: 'peer_cheats', mask: st.effectiveCheats & 31 }));
    } else if (id === 20) {
      st.isPublic = val;
      savePrefs();
      if (st.role === 'host') sendLobbyState();
      showCaption(val ? 'PUBLIC GAME' : 'PRIVATE GAME');
    } else if (id === 21) {
      st.localReady = val;
      if (st.role === 'client' && ws?.readyState === 1) send(JSON.stringify({ type: 'ready', ready: val }));
      showCaption(val ? 'READY' : 'NOT READY');
    } else if (id === 22) {
      st.afkKick = val;
      savePrefs();
      if (st.role === 'host') sendLobbyState();
      showCaption(val ? 'IDLE KICK · ON' : 'IDLE KICK · OFF');
    } else if (id === 23) {
      st.shareCheats = val;
      if (st.role === 'host') st.hostCheatsMask = st.cheatsMask;
      savePrefs();
      if (st.role === 'host') sendLobbyState();
      showCaption(val ? 'CHEATS · SHARED' : 'CHEATS · OWN');
    }
    syncMenuBridge();
    syncWpLoop();
  }

  function sendLobbyState() {
    if (st.role !== 'host' || ws?.readyState !== 1) return;
    send(JSON.stringify({
      type: 'lobby',
      isPublic: !!st.isPublic,
      afkKick: !!st.afkKick,
      shareCheats: !!st.shareCheats,
      hostCheats: st.cheatsMask & 31,
      level: validLevel(st.level),
      diff: Number.isInteger(st.localDifficulty) ? st.localDifficulty : -1,
    }));
  }

  // ---- High-level Drop-in API (zero page reload) ---------------------------------------------------------------------
  function cancelSoloReload() {
    soloReloadGen += 1;
    clearTimeout(soloReloadTimer);
    soloReloadTimer = 0;
  }
  function currentLiveLevel() {
    return validLevel(st.level) || validLevel(window.MPFF?.read?.()?.level);
  }
  function reloadSoloChapter(lv, isRetry = false) {
    const target = validLevel(lv);
    if (!target) return false;
    const ff = window.MPFF;
    if (!ff?.send) return false;
    clearTimeout(soloReloadTimer);
    soloReloadTimer = 0;
    const gen = ++soloReloadGen;
    const retry = () => {
      if (gen !== soloReloadGen) return;
      if (!isRetry && !room) {
        soloReloadTimer = setTimeout(() => {
          soloReloadTimer = 0;
          if (gen !== soloReloadGen || room) return;
          reloadSoloChapter(target, true);
        }, 1500);
      }
    };
    const finish = ok => {
      if (gen !== soloReloadGen) return;
      if (!ok) retry();
    };
    const run = async () => {
      if (gen !== soloReloadGen) return false;
      // jump.c only accepts gm_init() in mode 1 or 3; exit any opening Graphic Novel (mode 2) first so gm_init never stalls 180s.
      if (ff.read?.()?.mode === 2) {
        await Promise.resolve(ff.send(['!@skipcomic'], 30000)).catch(() => false);
        if (gen !== soloReloadGen) return false;
      }
      prefetchLevel(target);
      return !!(await Promise.resolve(ff.send(chapterJumpLines(target), 180000)));
    };
    run().then(finish, () => finish(false));
    return true;
  }
  function openRoom(customCode = '') {
    cancelSoloReload();
    if (room && st.linkState !== LINK_STATE.OFF) leaveRoom(true, { reload: false });
    room = cleanRoomCode(customCode) || genRoomCode();
    wantRole = 'host';
    st.room = room;
    st.ws = makeWsUrl(room);
    st.role = 'host';
    st.hostCheatsMask = st.cheatsMask;
    recomputeEffectiveCheats();
    syncUrlRoom(room);
    connect();
    showCaption(st.isPublic ? `PUBLIC GAME ${room} OPEN` : `PRIVATE GAME ${room} OPEN`, 3200, false, true);
    syncMenuBridge();
    draw();
    return room;
  }
  function joinRoom(code) {
    const clean = cleanRoomCode(code);
    if (!clean) return false;
    lastSpecLevel = '';
    if (hoverSpecTimer) { clearTimeout(hoverSpecTimer); hoverSpecTimer = 0; }
    hoverSpecLevel = '';
    cancelSoloReload();
    cancelJumpBox();
    if (room && st.linkState !== LINK_STATE.OFF) leaveRoom(true, { reload: false });
    prefetchLevel(st.lobbies.find(x => x && x.room === clean)?.level);   // a listed room's level: its download starts now, not at WELCOME
    room = clean;
    wantRole = 'client';
    strictJoin = true; // interactive join: reject empty/typo rooms immediately with 4004 instead of ghost waiting
    liveJoin = true;
    st.room = room;
    st.ws = makeWsUrl(room);
    st.role = 'client';
    st.localReady = false;
    syncUrlRoom(room);
    connect();
    showCaption(`JOINING ${room}...`, 3200, false, true);
    syncMenuBridge();
    draw();
    return true;
  }
  async function quickJoin() {
    if (room && st.linkState !== LINK_STATE.OFF) return false;
    if (!st.lobbies.length || performance.now() - lastLobbyFetchMs > 1500) await refreshLobbies(false);
    if (room && st.linkState !== LINK_STATE.OFF) return false;
    const pick = st.lobbies.find(x => x && x.room && x.inGame && !isBannedRoom(x.room))
      || st.lobbies.find(x => x && x.room && !isBannedRoom(x.room));
    if (pick) return joinRoom(pick.room);
    showCaption('NO OPEN GAMES · PRESS HOST TO OPEN', 3200, false, true);
    return false;
  }
  function kickPartner() {
    if (st.role !== 'host' || !st.connected || ws?.readyState !== 1) return false;
    if (!send(JSON.stringify({ type: 'kick', reason: 'host' }))) return false;
    resetAfkTracking();
    showCaption(st.isPublic ? 'PARTNER REMOVED · ROOM OPEN' : 'PARTNER REMOVED', 3600, false, true);
    return true;
  }
  function suggestChapter(lv) {
    if (st.role !== 'client' || !validLevel(lv) || ws?.readyState !== 1) return false;
    st.localReady = true;
    send(JSON.stringify({ type: 'suggest', level: lv }));
    showCaption(`SUGGESTED ${CHAPTER_LABEL[lv] || lv}`.toUpperCase(), 3200, false, true);
    syncMenuBridge();
    draw();
    return true;
  }
  function leaveRoom(silent = false, opts = {}) {
    const was = room, wasRole = st.role, prevLevel = currentLiveLevel();
    if (wasRole === 'host' && ws?.readyState === 1 && !opts.skipHostEnd) {
      send('{"type":"host_end"}');
    }
    transition('LEAVE');
    if (wasRole === 'client' && prevLevel && opts.reload !== false && !silent) {
      // One second before the solo gm_init: a Join right after Leave (joinRoom -> cancelSoloReload) then skips a whole level load.
      clearTimeout(soloReloadTimer);
      soloReloadTimer = setTimeout(() => { soloReloadTimer = 0; if (!room) reloadSoloChapter(prevLevel); }, 1000);
      showCaption('LEFT CO-OP · LOADING SOLO', 3600, false, true);
    } else if (!silent && was) {
      showCaption(wasRole === 'host' ? 'CO-OP ENDED · PLAYING SOLO' : 'BACK TO SOLO', 3200, false, true);
    }
    draw();
  }
  async function refreshLobbies(announce = false, opts = {}) {
    const bg = !announce && !!opts.background;
    const minMs = Number.isFinite(opts.minMs) ? opts.minMs : 3500;
    if (bg) {
      if (typeof document !== 'undefined' && document.hidden) return st.lobbies;
      if (lobbyFetchInflight || performance.now() - lastLobbyFetchMs <= minMs) return st.lobbies;
    }
    const seq = ++lobbyRefreshSeq;
    lastLobbyFetchMs = performance.now();
    if (typeof fetch !== 'function') {
      syncMenuBridge();
      drawLobby();
      return st.lobbies;
    }
    lobbyFetchInflight = true;
    try {
      const r = await fetch(makeLobbiesUrl(), { cache: 'no-store' });
      const data = r.ok ? await r.json() : null;
      if (seq !== lobbyRefreshSeq) return st.lobbies; // drop out-of-order response
      st.lobbies = Array.isArray(data?.lobbies)
        ? data.lobbies.filter(x => x && x.room && x.room !== room && !isBannedRoom(x.room))
        : [];
      mbTextStale = true;
      if (announce) showCaption(st.lobbies.length ? `${st.lobbies.length} OPEN GAME${st.lobbies.length > 1 ? 'S' : ''}` : 'NO OPEN GAMES', 3200, false, true);
    } catch {
      if (seq !== lobbyRefreshSeq) return st.lobbies;
      if (announce) showCaption('CANNOT REACH LOBBY SERVER', 3200, false, true);
    } finally {
      if (seq === lobbyRefreshSeq) lobbyFetchInflight = false;
    }
    syncMenuBridge();
    drawLobby();
    maybeSpeculativePrefetch();
    return st.lobbies;
  }
  function chapterJumpLines(lv) {
    const s = window.MPFF?.read?.();
    const needLoadout = !(st.effectiveCheats & 2); // skip loadout if All Weapons is already active
    const loadout = needLoadout ? (window.MPLaunch?.loadoutLine?.(lv) || []) : [];
    // web/ffwd.js chapterPick requires lines[0] to contain gm_init( so it runs from Menu mode without waiting for mode===3.
    // When already in live Game (mode===3), gm_init() triggers the level transition directly; a trailing s_modeswitch(game)
    // would deadlock jump.c if the newly loaded level opens in a Graphic Novel (mode===2).
    const lines = [`maxpayne_gamemode->gm_init(${lv});`];
    if (s?.mode !== 3) lines.push('x_modeswitch->s_modeswitch(game);');
    lines.push('!@skipcomic', ...loadout);
    return lines;
  }
  async function jumpChapter(lv) {
    if (!validLevel(lv) || st.role === 'client' || hostJumpInflight) return false;
    lastSpecLevel = '';
    if (hoverSpecTimer) { clearTimeout(hoverSpecTimer); hoverSpecTimer = 0; }
    hoverSpecLevel = '';
    const ff = window.MPFF;
    if (!ff?.send) return false;
    showCaption(`LOADING ${CHAPTER_LABEL[lv] || lv}…`.toUpperCase(), 3200, false, true);
    const prevLevel = hostLevel, prevEpoch = hostLevelEpoch;
    if (st.role === 'host') {
      st.peerReady = false; // Ready is a per-chapter handshake
      peerSuggested = '';
      hostJumpInflight = true;
      hostLevel = lv;
      hostLevelEpoch += 1;
      hostReloadArmed = false;
      hostLevelReady = false;
      hostWasDead = false;
      st.levelEpoch = hostLevelEpoch;
      if (ws?.readyState === 1) {
        const msg = JSON.stringify({ type: 'level', level: hostLevel, epoch: st.epoch, levelEpoch: hostLevelEpoch, diff: st.localDifficulty });
        if (send(msg)) { sentLevel = hostLevel; sentLevelEpoch = hostLevelEpoch; }
      }
      syncMenuBridge();
    }
    let ok = false;
    try {
      ok = !!(await ff.send(chapterJumpLines(lv), 180000));
      return ok;
    } catch {
      return false;
    } finally {
      if (st.role === 'host') {
        hostJumpInflight = false;
        if (!ok) {
          hostLevel = validLevel(st.level) || prevLevel;
          hostLevelEpoch = Math.max(hostLevelEpoch, prevEpoch) + (hostLevel ? 1 : 0);
          st.levelEpoch = hostLevelEpoch;
          sentLevel = ''; sentLevelEpoch = 0;
        } else {
          // Give CoopBox up to 1.5s to publish the new level name before updateHostLevelEpoch inspects st.level !== hostLevel.
          hostJumpSettlingUntil = performance.now() + 1500;
        }
        hostReloadArmed = false;
        hostLevelReady = !!(st.localFlags & 1) && st.localMode === 3;
        hostWasDead = !!(st.localFlags & 8);
      }
    }
  }
  st.openRoom = openRoom;
  st.joinRoom = joinRoom;
  st.leaveRoom = leaveRoom;
  st.quickJoin = quickJoin;
  st.kickPartner = kickPartner;
  st.refreshLobbies = refreshLobbies;
  st.jumpChapter = jumpChapter;
  st.setCheat = (idx, on) => { if (idx >= 0 && idx <= 4) handleMenuToggle(10 + idx, !!on); };
  st.setReady = on => { if (st.role === 'client') handleMenuToggle(21, !!on); };
  st.notifyActive = () => notifyClientActive();

  function setHead() {
    if (!box) return;
    const u = M().HEAPU32;
    Atomics.store(u, (box + O.role) >>> 2, roleNum());
    Atomics.store(u, (box + O.conn) >>> 2, st.connected ? (joinHold ? 2 : 1) : 0);   // 2: linked, join gate up (host/coop.c join_hold)
    Atomics.store(u, (box + O.session) >>> 2, st.sessionId >>> 0);
  }
  // The join gate (web/index.html) is up: the engine's arrival next to the partner waits for the player to really enter play, and the
  // host's idle kick is fed (the host reads {"type":"active"} as movement) so a joiner at the gate or still loading is never dropped.
  // 10 minutes at most: a tab left on the gate is kicked like any other idle one.
  let joinHold = false, joinHoldT0 = 0, joinHoldTimer = 0;
  st.holdJoin = on => {
    on = !!on && st.role === 'client';
    if (on === joinHold) return;
    joinHold = on; joinHoldT0 = performance.now();
    if (joinHoldTimer && typeof clearInterval === 'function') clearInterval(joinHoldTimer);
    joinHoldTimer = 0;
    if (on) joinHoldTimer = setInterval(() => {
      if (performance.now() - joinHoldT0 > 600000) { st.holdJoin(false); return; }
      if (st.connected && ws?.readyState === 1) send('{"type":"active"}');
    }, 3000);
    if (box) setHead();
  };
  function bumpSession() {
    st.sessionId = ((st.sessionId + 1) >>> 0) || 1;
    st.rttMs = 0;
    st.jitterMs = 0;
    lastRxSeq = 0;
    prevPos = null;
    prevSent = 0;
    prevTransit = null;
    jitterEwma = 0;
    lastPeerEventSeq = 0;
    lastTxEventSeq = 0;
    txSeq = 0;
    if (box) setHead();
  }

  const txScratch = new Uint8Array(P_EN + MAXEN * EN + PRESENCE);
  const txScratchDv = new DataView(txScratch.buffer);
  const statBuf = new Uint8Array(40);
  const statDv = new DataView(statBuf.buffer);
  const txScratchRes = { pk: txScratch, dv: txScratchDv, n: 0, len: 0 };

  function readTx(forSend) {
    const m = M(), u = m.HEAPU32, s = (box + O.txSeq) >>> 2;
    for (let t = 0; t < 8; t++) {
      const s0 = Atomics.load(u, s); if (s0 & 1) continue;
      const n = st.role === 'host' ? Math.min(u[(box + O.enCount) >>> 2], MAXEN) : 0;
      const len = P_EN + n * EN + PRESENCE;
      txScratch.set(m.HEAPU8.subarray(box + O.tx, box + O.tx + TX_CORE), P_TX);
      txScratch.set(m.HEAPU8.subarray(box + O.level, box + O.level + 32), P_LEVEL);
      txScratch.set(m.HEAPU8.subarray(box + O.txEvts, box + O.txEvts + EVTS_BYTES), P_EVTS);
      if (n) txScratch.set(m.HEAPU8.subarray(box + O.en, box + O.en + n * EN), P_EN);
      txScratch.set(m.HEAPU8.subarray(box + O.p1Presence, box + O.p1Presence + PRESENCE), P_EN + n * EN);
      statBuf.set(m.HEAPU8.subarray(box + O.stat, box + O.stat + 40));
      if (Atomics.load(u, s) === s0) {
        let newest = 0;
        for (let at = P_EVTS; at < P_EN; at += EVT) newest = Math.max(newest, txScratchDv.getUint32(at, true));
        if (newest < lastTxEventSeq) lastTxEventSeq = 0;
        if (newest > lastTxEventSeq) { st.txEvents += newest - lastTxEventSeq; lastTxEventSeq = newest; }
        if (!forSend) {
          txScratchRes.n = n;
          txScratchRes.len = len;
          return txScratchRes;
        }
        const pk = txScratch.slice(0, len);
        return { pk, dv: new DataView(pk.buffer), n, len };
      }
    }
    return null;
  }

  function applyStats(dvTx) {
    st.engineState = dvTx.getUint32(P_TX + 12, true);
    st.p2Ptr = statDv.getUint32(0, true);
    if (st.role === 'client' && (st.p2Ptr || st.engineState === 3)) clientEverSynced = true;
    st.retargets = statDv.getUint32(4, true);
    st.p2Shots = statDv.getUint32(8, true);
    st.p2Hits = statDv.getUint32(12, true);
    st.revives = statDv.getUint32(16, true);
    st.rxApplied = statDv.getUint32(20, true);
    st.p2Hp = Math.round(statDv.getFloat32(24, true) * 10) / 10;
    const nextPos = vec(statDv, 28);
    if (st.p2Pos) st.maxP2StepM = Math.max(st.maxP2StepM, Math.hypot(nextPos[0] - st.p2Pos[0], nextPos[1] - st.p2Pos[1], nextPos[2] - st.p2Pos[2]));
    st.p2Pos = nextPos;
    if (st.peerPos) {
      st.positionErrorM = Math.hypot(nextPos[0] - st.peerPos[0], nextPos[1] - st.peerPos[1], nextPos[2] - st.peerPos[2]);
      st.maxPositionErrorM = Math.max(st.maxPositionErrorM, st.positionErrorM);
    }
  }

  function withRxLock(fn) {
    if (!box) return;
    const u = M().HEAPU32, s = (box + O.rxSeq) >>> 2;
    const base = (Atomics.load(u, s) + 1) & ~1;
    const odd = (base + 1) >>> 0, even = (base + 2) >>> 0;
    Atomics.store(u, s, odd);
    try { fn(M(), u); } finally { Atomics.store(u, s, even); }
  }

  function writeRx(pk, n) {
    const dv = new DataView(pk.buffer, pk.byteOffset);
    const pflags = dv.getUint32(P_TX + 8, true) & COOP_F_MASK;
    withRxLock((m, u) => {
      u[(box + O.rxSession) >>> 2] = st.sessionId >>> 0;
      u[(box + O.rxFlags) >>> 2] = pflags;
      m.HEAPU8.set(pk.subarray(P_TX + 16, P_TX + 24), box + O.rxBt);
      m.HEAPU8.set(pk.subarray(P_TX + 24, P_TX + 24 + PLAYER), box + O.rxPeer);
      m.HEAPU8.set(pk.subarray(P_EN + n * EN, P_EN + n * EN + PRESENCE), box + O.peerPresence);
      m.HEAPU8.set(pk.subarray(P_LEVEL, P_LEVEL + 32), box + O.rxLevel);
      m.HEAPU8.set(pk.subarray(P_EVTS, P_EVTS + EVTS_BYTES), box + O.rxEvts);
      if (st.role === 'client') {
        u[(box + O.rxEnCount) >>> 2] = n;
        if (n) m.HEAPU8.set(pk.subarray(P_EN, P_EN + n * EN), box + O.rxEn);
      } else {
        u[(box + O.rxEnCount) >>> 2] = 0;
      }
    });
  }

  function clearRx() {
    withRxLock((m, u) => {
      u[(box + O.rxSession) >>> 2] = 0;
      u[(box + O.rxFlags) >>> 2] = 0;
      u[(box + O.rxEnCount) >>> 2] = 0;
      m.HEAPU8.fill(0, box + O.rxLevel, box + O.rxLevel + 32);
      m.HEAPU8.fill(0, box + O.rxEvts, box + O.rxEvts + EVTS_BYTES);
    });
  }

  // ---- Hybrid WebRTC unreliable P2P DataChannel + instant WS failover ------------------------------------------------
  function teardownP2p(suppress = false) {
    if (suppress) p2pSuppressed = true;
    p2pGen += 1;
    pendingIce = [];
    p2pLastRx = 0;
    const oldDc = dc, oldPc = pc;
    dc = null;
    pc = null;
    st.transport = 'ws';
    if (oldDc) {
      oldDc.onopen = oldDc.onclose = oldDc.onerror = oldDc.onmessage = null;
      try { oldDc.close(); } catch {}
    }
    if (oldPc) {
      oldPc.onicecandidate = oldPc.ondatachannel = oldPc.onconnectionstatechange = oldPc.oniceconnectionstatechange = null;
      try { oldPc.close(); } catch {}
    }
  }
  st._dropP2p = () => { teardownP2p(true); draw(); };

  function bindDc(ch, gen) {
    dc = ch;
    try { ch.binaryType = 'arraybuffer'; } catch {}
    ch.onopen = () => {
      if (gen !== p2pGen || dc !== ch || !st.connected || p2pSuppressed) return;
      st.transport = 'p2p';
      p2pLastRx = performance.now();
      draw();
    };
    ch.onclose = () => { if (gen === p2pGen && dc === ch) { teardownP2p(false); draw(); } };
    ch.onerror = () => { if (gen === p2pGen && dc === ch) { teardownP2p(false); draw(); } };
    ch.onmessage = e => {
      if (gen !== p2pGen || dc !== ch) return;
      const d = e.data;
      if (d instanceof ArrayBuffer) { p2pLastRx = performance.now(); st.p2pRx++; packet(new Uint8Array(d)); }
      else if (ArrayBuffer.isView(d)) { p2pLastRx = performance.now(); st.p2pRx++; packet(new Uint8Array(d.buffer, d.byteOffset, d.byteLength)); }
      else if (typeof Blob !== 'undefined' && d instanceof Blob) {
        d.arrayBuffer().then(ab => { if (gen === p2pGen && dc === ch) { p2pLastRx = performance.now(); st.p2pRx++; packet(new Uint8Array(ab)); } }).catch(() => {});
      }
    };
    if (ch.readyState === 'open') ch.onopen();
  }

  function makePc(gen) {
    const conn = new RTCPeerConnection(ICE_CFG);
    pc = conn;
    conn.onicecandidate = e => {
      if (gen !== p2pGen || pc !== conn || !e.candidate) return;
      const c = e.candidate;
      send(JSON.stringify({
        type: 'rtc_ice',
        cand: {
          candidate: typeof c.candidate === 'string' ? c.candidate : '',
          sdpMid: typeof c.sdpMid === 'string' ? c.sdpMid : null,
          sdpMLineIndex: Number.isInteger(c.sdpMLineIndex) ? c.sdpMLineIndex : null,
        },
      }));
    };
    conn.onconnectionstatechange = () => {
      if (gen === p2pGen && pc === conn && (conn.connectionState === 'failed' || conn.connectionState === 'closed')) { teardownP2p(false); draw(); }
    };
    conn.oniceconnectionstatechange = () => {
      if (gen === p2pGen && pc === conn && (conn.iceConnectionState === 'failed' || conn.iceConnectionState === 'closed')) { teardownP2p(false); draw(); }
    };
    return conn;
  }

  function flushPendingIce(conn, gen) {
    const queued = pendingIce; pendingIce = [];
    for (const cand of queued) {
      if (gen !== p2pGen || pc !== conn) return;
      Promise.resolve(conn.addIceCandidate(cand)).catch(() => {});
    }
  }

  function startP2pHost() {
    if (!p2pEnabled || p2pSuppressed || st.role !== 'host' || !st.connected || ws?.readyState !== 1) return;
    teardownP2p(false);
    const gen = p2pGen;
    let conn;
    try {
      conn = makePc(gen);
      bindDc(conn.createDataChannel('mp-state', { ordered: false, maxRetransmits: 0 }), gen);
    } catch { teardownP2p(false); return; }
    Promise.resolve()
      .then(() => conn.createOffer())
      .then(offer => (gen !== p2pGen || pc !== conn) ? null : Promise.resolve(conn.setLocalDescription(offer)).then(() => offer))
      .then(offer => {
        if (!offer || gen !== p2pGen || pc !== conn || !st.connected) return;
        const sdp = conn.localDescription?.sdp || offer.sdp;
        if (typeof sdp === 'string' && sdp.length > 0 && sdp.length <= 16384) send(JSON.stringify({ type: 'rtc_offer', sdp }));
      })
      .catch(() => { if (gen === p2pGen) teardownP2p(false); });
  }

  function handleRtcOffer(o) {
    if (!p2pEnabled || p2pSuppressed || st.role !== 'client' || !st.connected) return;
    const roomEp = Number(o.epoch) || 0;
    if (roomEp && st.epoch && roomEp !== st.epoch) return;
    if (typeof o.sdp !== 'string' || !o.sdp.length || o.sdp.length > 16384) return;
    const earlyIce = pc ? [] : pendingIce;
    teardownP2p(false);
    pendingIce = earlyIce;
    const gen = p2pGen;
    let conn;
    try {
      conn = makePc(gen);
      conn.ondatachannel = e => { if (gen === p2pGen && pc === conn && e?.channel) bindDc(e.channel, gen); };
    } catch { teardownP2p(false); return; }
    Promise.resolve(conn.setRemoteDescription({ type: 'offer', sdp: o.sdp }))
      .then(() => { if (gen !== p2pGen || pc !== conn) return null; flushPendingIce(conn, gen); return conn.createAnswer(); })
      .then(answer => (!answer || gen !== p2pGen || pc !== conn) ? null : Promise.resolve(conn.setLocalDescription(answer)).then(() => answer))
      .then(answer => {
        if (!answer || gen !== p2pGen || pc !== conn || !st.connected) return;
        const sdp = conn.localDescription?.sdp || answer.sdp;
        if (typeof sdp === 'string' && sdp.length > 0 && sdp.length <= 16384) send(JSON.stringify({ type: 'rtc_answer', sdp }));
      })
      .catch(() => { if (gen === p2pGen) teardownP2p(false); });
  }

  function handleRtcAnswer(o) {
    if (!p2pEnabled || p2pSuppressed || st.role !== 'host' || !pc) return;
    const roomEp = Number(o.epoch) || 0;
    if (roomEp && st.epoch && roomEp !== st.epoch) return;
    if (typeof o.sdp !== 'string' || !o.sdp.length || o.sdp.length > 16384) return;
    const conn = pc, gen = p2pGen;
    Promise.resolve(conn.setRemoteDescription({ type: 'answer', sdp: o.sdp }))
      .then(() => { if (gen === p2pGen && pc === conn) flushPendingIce(conn, gen); })
      .catch(() => { if (gen === p2pGen) teardownP2p(false); });
  }

  function handleRtcIce(o) {
    if (!p2pEnabled || p2pSuppressed || !st.connected) return;
    const roomEp = Number(o.epoch) || 0;
    if (roomEp && st.epoch && roomEp !== st.epoch) return;
    const c = o.cand;
    if (!c || typeof c !== 'object' || typeof c.candidate !== 'string' || c.candidate.length > 1024) return;
    const clean = {
      candidate: c.candidate,
      sdpMid: typeof c.sdpMid === 'string' ? c.sdpMid.slice(0, 64) : null,
      sdpMLineIndex: Number.isInteger(c.sdpMLineIndex) ? c.sdpMLineIndex : null,
    };
    if (!pc || !pc.remoteDescription) { if (pendingIce.length < 64) pendingIce.push(clean); return; }
    Promise.resolve(pc.addIceCandidate(clean)).catch(() => {});
  }

  // ---- network side --------------------------------------------------------------------------------------------------
  function connect() {
    if (!room) return;
    cancelSoloReload();
    clearTimeout(retryTimer); retryTimer = 0;
    st.ws = makeWsUrl(room);
    transition('CONNECT');
    const u = new URL(st.ws);
    if (wantRole || st.role) u.searchParams.set('role', wantRole || st.role);
    if (strictJoin && !welcomed) u.searchParams.set('strict', '1');
    u.searchParams.set('cid', clientId);
    const sock = ws = new WebSocket(u); ws.binaryType = 'arraybuffer';
    ws.onopen = () => { if (ws !== sock) return; transition('OPEN'); draw(); };
    ws.onerror = () => { if (ws === sock) { transition('ERROR'); draw(); } };
    ws.onmessage = e => {
      if (ws !== sock) return;
      if (typeof e.data === 'string') control(e.data);
      else { st.wsRx++; packet(new Uint8Array(e.data)); }
    };
    ws.onclose = e => {
      if (ws !== sock) return;
      transition('CLOSE', { code: e.code, reason: e.reason });
      draw();
      if (st.linkState === LINK_STATE.OFF || !room) return;
      retryTimer = setTimeout(connect, retry); retry = Math.min(retry * 2, 8000);
    };
  }

  function control(txt) {
    let o; try { o = JSON.parse(txt); } catch { return; }
    if (o.type === 'pong') return;
    if (o.type === 'welcome') {
      transition('WELCOME', o);
    } else if (o.type === 'peer_joined') {
      transition('PEER_JOINED', o);
    } else if (o.type === 'peer_left') {
      transition('PEER_LEFT');
    } else if (o.type === 'level' && st.role === 'client') {
      const roomEp = Number(o.epoch) || 0;
      if (!roomEp || !st.epoch || roomEp >= st.epoch) {
        if (roomEp > st.epoch) st.epoch = roomEp;
        transition('PEER_LEVEL', { level: o.level, levelEpoch: o.levelEpoch, diff: o.diff, fromPacket: false });
      }
    } else if (o.type === 'lobby' && st.role === 'client') {
      st.isPublic = !!o.isPublic;
      st.afkKick = o.afkKick !== false;
      const wasShared = st.shareCheats;
      st.shareCheats = !!o.shareCheats;
      st.hostCheatsMask = Number.isInteger(o.hostCheats) ? (o.hostCheats & 31) : 0;
      recomputeEffectiveCheats();
      if (st.shareCheats !== wasShared) showCaption(st.shareCheats ? 'CHEATS · SHARED' : 'CHEATS · OWN');
      syncMenuBridge();
    } else if (o.type === 'ready' && st.role === 'host') {
      st.peerReady = !!o.ready;
      p2LastActiveMs = performance.now();
      st.afkWarned = false;
      showCaption(st.peerReady ? 'PARTNER READY' : 'PARTNER NOT READY', 3200, false, true);
      syncMenuBridge();
    } else if (o.type === 'suggest' && st.role === 'host') {
      const lv = validLevel(o.level);
      if (lv) {
        peerSuggested = lv;
        st.peerReady = true;
        p2LastActiveMs = performance.now();
        st.afkWarned = false;
        showCaption(`PARTNER WANTS ${CHAPTER_LABEL[lv] || lv}`.toUpperCase(), 4000, false, true);
        syncMenuBridge();
      }
    } else if (o.type === 'peer_cheats') {
      const mask = Number.isInteger(o.mask) ? (o.mask & 31) : 0;
      const added = mask & ~lastPeerCheatsMask;
      lastPeerCheatsMask = mask;
      if (added) {
        const names = CHEAT_NAMES.filter((_, i) => (added & (1 << i)) !== 0);
        if (names.length) showCaption(`PARTNER: ${names[0]}`);
      }
    } else if (o.type === 'active' && st.role === 'host') {
      p2LastActiveMs = performance.now();
      st.afkIdleMs = 0;
      st.afkWarned = false;
    } else if (o.type === 'afk_warn' && st.role === 'client') {
      const secs = Math.max(1, Number(o.secsLeft) || 20);
      localAfkCountdownEnd = performance.now() + secs * 1000;
      showCaption(`MOVE TO STAY · ${secs}S`, secs * 1000);
    } else if (o.type === 'kicked') {
      st.kickedReason = o.reason === 'afk' ? 'afk' : 'host';
    } else if (o.type === 'banned') {
      if (room) banRoom(room);
    } else if (o.type === 'host_ended') {
      // Followed immediately by WS close 4006 which handles the clean Solo split.
    } else if (o.type === 'rtc_offer') {
      handleRtcOffer(o);
    } else if (o.type === 'rtc_answer') {
      handleRtcAnswer(o);
    } else if (o.type === 'rtc_ice') {
      handleRtcIce(o);
    }
    draw();
  }

  // ---- host world snapshot over the WebSocket (invite link: the joiner boots the host's own savegame) --------------------------------
  // K_SNAPREQ (client -> host): [0]=kind [1]=role [4..7]=request id, 20 bytes. K_SNAP (host -> client): [0]=kind [1]=role [2..3]=chunk count
  // (0 = cannot right now) [4..7]=request id [8..11]=chunk index [12..15]=total length [16..19]=CRC32 of the whole blob, then the payload
  // (SNAP_CHUNK bytes, the last one shorter). Pages that do not know the kinds drop them (packet() ignores unknown kinds). WebSocket only:
  // the RTC channel is unreliable, a lost chunk would void the blob.
  const CRC_T = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  const crc32 = u8 => { let c = 0xFFFFFFFF; for (let i = 0; i < u8.length; i++) c = CRC_T[(c ^ u8[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
  const snapHdr = (kind, id) => { const b = new Uint8Array(HDR); b[0] = kind; b[1] = roleNum(); new DataView(b.buffer).setUint32(4, id, true); return b; };
  async function transformRaw(u8, Ctor) {
    if (typeof Ctor !== 'function' || !u8 || !u8.length) return null;
    try {
      const strm = new Ctor('deflate-raw');
      const w = strm.writable.getWriter();
      const writing = Promise.all([w.write(u8), w.close()]).catch(() => {});
      const r = strm.readable.getReader();
      const chunks = [];
      let total = 0;
      for (;;) {
        const { value, done } = await r.read();
        if (done) break;
        if (value && value.length) { chunks.push(value); total += value.length; }
      }
      await writing;
      const out = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) { out.set(c, off); off += c.length; }
      return out;
    } catch {
      return null;
    }
  }
  const deflateRaw = u8 => transformRaw(u8, typeof CompressionStream === 'function' ? CompressionStream : null);
  const inflateRaw = u8 => transformRaw(u8, typeof DecompressionStream === 'function' ? DecompressionStream : null);

  // Client: ask the host for its world. false when the request could not leave (the caller boots without a save).
  function snapRequest() {
    if (ws?.readyState !== 1) return false;
    const id = (snap.id + 1) >>> 0 || 1;
    const h = snapHdr(K_SNAPREQ, id);
    if (typeof DecompressionStream === 'function') new DataView(h.buffer).setUint16(2, 1, true);
    if (!send(h)) return false;
    snapSet('requested', { id, t0: performance.now(), first: snap.first || performance.now(), count: 0, len: 0, crc: 0, got: 0, parts: [], save: null, compressed: false });
    return true;
  }
  function snapRx(pk, dv) {
    if (st.role !== 'client' || (snap.state !== 'requested' && snap.state !== 'receiving') || pk.length < HDR) return;
    if (dv.getUint32(4, true) !== snap.id) return;
    const count = dv.getUint16(2, true), idx = dv.getUint32(8, true), len = dv.getUint32(12, true), crc = dv.getUint32(16, true);
    const fail = () => { snapSet('failed'); if (inPageJoin.active) finishInPageJoin(null); else settleBoot(st.peerLevel); };   // fall back to loading chapter without the save
    if (!count) {      // cannot. idx 1 = busy: ask again; a host of an older build sends 0
      const waiting = !bootSettled || inPageJoin.active;
      const maxBusy = inPageJoin.active ? INPAGE_BUSY_MS : SNAP_BUSY_MS;
      if (idx !== 1 || !waiting || performance.now() - snap.first >= maxBusy) return fail();
      snapSet('busy', { t0: performance.now() });
      setTimeout(() => { if (snap.state === 'busy' && (!bootSettled || inPageJoin.active) && !snapRequest()) fail(); }, 600);
      return;
    }
    if (snap.state === 'requested') {
      if (!len || len > SNAP_MAX || count !== Math.ceil(len / SNAP_CHUNK)) return fail();
      snapSet('receiving', { count, len, crc, got: 0, parts: new Array(count), compressed: !!(pk[1] & 0x80) });
    } else if (count !== snap.count || len !== snap.len || crc !== snap.crc) return fail();
    if (idx >= count || pk.length - HDR !== Math.min(SNAP_CHUNK, len - idx * SNAP_CHUNK)) return fail();
    if (snap.parts[idx]) return;
    snap.t0 = performance.now();   // active transfer: keep deadline sliding as chunks arrive
    snap.parts[idx] = pk.slice(HDR);
    if (++snap.got < count) return;
    const blob = new Uint8Array(len);
    snap.parts.forEach((c, i) => blob.set(c, i * SNAP_CHUNK));
    if (crc32(blob) !== crc) return fail();
    if (snap.compressed) {
      const reqId = snap.id;
      inflateRaw(blob).then(raw => {
        if (snap.id !== reqId || snap.state !== 'receiving') return;
        if (!raw || !raw.length || raw.length > SNAP_MAX) return fail();
        snapSet('ready', { save: raw, parts: [] });
        if (inPageJoin.active) finishInPageJoin(raw); else settleBoot(st.peerLevel);
      }, () => {
        if (snap.id === reqId && snap.state === 'receiving') fail();
      });
      return;
    }
    snapSet('ready', { save: blob, parts: [] });
    if (inPageJoin.active) finishInPageJoin(blob); else settleBoot(st.peerLevel);
  }

  // Host: the bytes of the next slot-0 write, captured on their way to OPFS (Module.rnSave: host/files.c save_send). The original always
  // runs, so the host's own autosave persists as before (verified by tools/check_coop.mjs). Unwrappable (no rnSave: server saves) = cannot.
  let snapServing = false, snapWaiter = null, snapServedAt = -1e9;   // 2 s capture cooldown + 3 s micro-cache
  function snapHook() {
    const m = M();
    if (!m || typeof m.rnSave !== 'function') return false;
    if (!m.rnSave.__snap) {
      const orig = m.rnSave;
      const wrap = function (method, rel, dir, body) {
        if (snapWaiter && method === 'PUT' && !dir && body?.length && /(^|\/)savegame000\.mps$/i.test(rel)) {
          const w = snapWaiter; snapWaiter = null; w(new Uint8Array(body));
        }
        return orig.apply(this, arguments);
      };
      wrap.__snap = true;
      m.rnSave = wrap;
    }
    return true;
  }
  async function snapTake() {
    const s = window.MPFF?.read?.();
    const live = s && s.mode === 3 && validLevel(s.level) && ((s.control ?? s.flags) & 1) && !(st.localFlags & 8);
    if (!window.MPFF?.send || !snapHook()) return null;      // this page can never serve one
    if (!live) return 0;                                     // not now: a scene, a menu, a load
    const got = new Promise(r => { snapWaiter = r; });
    const timer = new Promise(r => setTimeout(() => r(0), 3000));
    window.MPFF.send(['x_modeswitch->S_AutoSaveGame(database\\levels\\autosave\\P0L1.jpg);'], 3000).catch(() => {});   // exe 0x417ba0: slot 0, no HUD text, no save-limit use; the message takes the thumbnail path as the game's own scripts pass it (none: the host dies in DirectDrawError)
    const bytes = await Promise.race([got, timer]);
    snapWaiter = null;
    return bytes;
  }
  async function snapServe(id, clientFlags = 0) {
    if (st.role !== 'host' || !st.connected) return;
    const reply = (count, idx, len, crc, payload, hdrFlags = 0) => {
      const b = new Uint8Array(HDR + (payload ? payload.length : 0)); b.set(snapHdr(K_SNAP, id));
      b[1] = roleNum() | hdrFlags;
      const dv = new DataView(b.buffer); dv.setUint16(2, count, true); dv.setUint32(8, idx, true); dv.setUint32(12, len, true); dv.setUint32(16, crc, true);
      if (payload) b.set(payload, HDR);
      return b;
    };
    const cannot = busy => { send(reply(0, busy ? 1 : 0, 0, 0), true); };      // idx 1: busy, ask again
    if (snapServing) return cannot(true);
    const now = performance.now();
    const curLv = hostLevel || validLevel(window.MPFF?.read?.()?.level);
    const curEp = hostLevelEpoch;
    const cacheHit = !!(lastSnap.blob && now - lastSnap.at < 3000 && lastSnap.lv === curLv && lastSnap.ep === curEp);
    if (!cacheHit && now - snapServedAt < 2000) return cannot(true);
    snapServing = true;
    try {
      let blob;
      if (cacheHit) {
        blob = lastSnap.blob;
      } else {
        blob = await snapTake();
        if (blob === 0) return cannot(true);
        if (!blob || !blob.length || blob.length > SNAP_MAX) return cannot();
        snapServedAt = performance.now();
        lastSnap = { blob, gz: null, gzTried: false, lv: curLv, ep: curEp, at: snapServedAt };
      }
      let wire = blob, hdrFlags = 0;
      if ((clientFlags & 1) && typeof CompressionStream === 'function') {
        if (!lastSnap.gzTried && lastSnap.blob === blob) {
          const gz = await deflateRaw(blob);
          if (lastSnap.blob === blob) {
            lastSnap.gzTried = true;
            lastSnap.gz = (gz && gz.length < blob.length) ? gz : null;
          }
        }
        const gz = lastSnap.blob === blob ? lastSnap.gz : await deflateRaw(blob);
        if (gz && gz.length < blob.length) { wire = gz; hdrFlags = 0x80; }
      }
      const count = Math.ceil(wire.length / SNAP_CHUNK), crc = crc32(wire);
      let at = 0;
      await new Promise(done => {
        // paced by the socket's own queue (never ~128 KiB queued); send() would drop these at 64 KiB, silently voiding the blob
        const pump = () => {
          while (at < count && ws?.readyState === 1 && ws.bufferedAmount < 131072) {
            send(reply(count, at, wire.length, crc, wire.subarray(at * SNAP_CHUNK, (at + 1) * SNAP_CHUNK), hdrFlags), true);
            at++;
          }
          if (at < count && ws?.readyState === 1) setTimeout(pump, 4); else done();
        };
        pump();
      });
    } finally { snapServing = false; }
  }

  function packet(pk) {
    if (pk.length < HDR) return;
    const dv = new DataView(pk.buffer, pk.byteOffset, pk.byteLength), kind = pk[0];
    if (kind === K_PING) { const r = pk.slice(0, HDR); r[0] = K_PONG; sendBin(r); return; }
    if (kind === K_PONG) {
      const sent = dv.getFloat64(12, true);
      if (!Number.isFinite(sent)) return;
      const raw = performance.now() - sent;
      if (!Number.isFinite(raw) || raw < 0) return;
      st.rttMs = Math.round(Math.min(1000, raw));
      return;
    }
    if (kind === K_SNAPREQ) { snapServe(dv.getUint32(4, true), dv.getUint16(2, true)); return; }
    if (kind === K_SNAP) { snapRx(pk, dv); return; }
    if (kind !== K_STATE || pk.length < P_EN + PRESENCE || !st.connected) return;
    const fromRole = pk[1], pktSeq = dv.getUint32(4, true), pktEpoch = dv.getUint32(8, true);
    if (fromRole === roleNum() || (st.epoch && pktEpoch && pktEpoch !== st.epoch)) return;
    if (pktSeq && pktSeq <= lastRxSeq) return;
    const wireN = dv.getUint16(2, true);
    if (pk.length !== P_EN + wireN * EN + PRESENCE) return;
    lastRxSeq = pktSeq;
    const n = Math.min(wireN, MAXEN);
    let newestEvent = 0;
    for (let at = P_EVTS; at < P_EN; at += EVT) {
      const seq = dv.getUint32(at, true);
      if (seq > newestEvent) newestEvent = seq;
    }
    if (newestEvent < lastPeerEventSeq) lastPeerEventSeq = 0;
    if (newestEvent > lastPeerEventSeq) {
      const gap = newestEvent - lastPeerEventSeq;
      if (lastPeerEventSeq && gap > MAXEVTS) st.lostEvents += gap - MAXEVTS;
      st.rxEvents += Math.min(gap, MAXEVTS);
      lastPeerEventSeq = newestEvent;
    }
    const now = performance.now();
    const sent = dv.getFloat64(12, true);
    if (Number.isFinite(sent)) {
      const transit = now - sent;
      if (prevTransit !== null) {
        const d = Math.abs(transit - prevTransit);
        jitterEwma += (d - jitterEwma) / 16;
        st.jitterMs = Math.round(jitterEwma);
      }
      prevTransit = transit;
    }
    st.rxPackets++; st.lastRxMs = now;
    st.peerMode = dv.getUint32(P_TX + 4, true);
    st.peerPos = vec(dv, P_TX + 24);
    st.peerHp = Math.round(dv.getFloat32(P_TX + 88, true));
    st.peerFlags = dv.getUint32(P_TX + 8, true) & COOP_F_MASK;
    st.peerDifficulty = dv.getInt32(P_EN + wireN * EN + 4, true);

    // Host authoritative P2 activity detection (position, look yaw/pitch, buttons).
    if (st.role === 'host') {
      const yaw = Math.atan2(dv.getFloat32(P_TX + 60, true), dv.getFloat32(P_TX + 68, true));
      const pitch = dv.getFloat32(P_TX + 84, true);
      const btns = dv.getUint32(P_TX + 96, true);
      const moved = !p2LastPos || Math.hypot(st.peerPos[0] - p2LastPos[0], st.peerPos[1] - p2LastPos[1], st.peerPos[2] - p2LastPos[2]) > 0.15;
      const turned = p2LastYaw === null || Math.abs(yaw - p2LastYaw) > 0.03 || Math.abs(pitch - (p2LastPitch || 0)) > 0.03;
      if (moved || turned || btns !== 0) {
        p2LastActiveMs = now;
        p2LastPos = st.peerPos;
        p2LastYaw = yaw;
        p2LastPitch = pitch;
        st.afkIdleMs = 0;
        st.afkWarned = false;
      }
    }

    const lv = validLevel(cstr(pk, P_LEVEL));
    if (st.role === 'client' && lv) {
      transition('PEER_LEVEL', { level: lv, fromPacket: true });
    } else if (st.role === 'host' && lv) {
      st.peerLevel = lv;
    }
    if (st.role === 'client') st.enemies = n;
    if (box) { lead(dv, sent); writeRx(pk, n); }
    transition('REFRESH');
  }

  function checkAfkKick() {
    if (st.role !== 'host' || !st.connected || !st.afkKick) {
      st.afkIdleMs = 0;
      return;
    }
    // Only tick AFK while BOTH peers are actively synced in live gameplay (mode===3) on the same chapter (never menu/comic/load/jump/downed).
    const bothLive = !hostJumpInflight && st.linkState === LINK_STATE.ACTIVE && !!st.level && st.peerLevel === st.level &&
      st.localMode === 3 && st.peerMode === 3 &&
      (st.localFlags & 1) !== 0 && (st.peerFlags & 1) !== 0 && (st.peerFlags & 16) === 0;
    const now = performance.now();
    if (!bothLive || !p2LastActiveMs) {
      p2LastActiveMs = now;
      st.afkIdleMs = 0;
      st.afkWarned = false;
      return;
    }
    const idle = now - p2LastActiveMs;
    st.afkIdleMs = Math.round(idle);
    if (idle >= afkTimeoutMs) {
      if (ws?.readyState !== 1) return; // wait until WS signaling is open before emitting kick so host/client never desync
      if (send(JSON.stringify({ type: 'kick', reason: 'afk' }))) {
        p2LastActiveMs = now;
        st.afkIdleMs = 0;
        st.afkWarned = false;
        showCaption('PARTNER DROPPED (IDLE)', 4000, false, true);
      }
      return;
    }
    const warnAt = afkTimeoutMs - afkWarnBeforeMs;
    if (idle >= warnAt && (!st.afkWarned || now - p2WarnSentAt >= 5000)) {
      const secsLeft = Math.max(1, Math.ceil((afkTimeoutMs - idle) / 1000));
      if (!st.afkWarned) showCaption('PARTNER IDLE');
      st.afkWarned = true;
      p2WarnSentAt = now;
      send(JSON.stringify({ type: 'afk_warn', secsLeft }));
    }
  }

  function lead(dv, sent) {
    const x = dv.getFloat32(P_TX + 24, true), z = dv.getFloat32(P_TX + 32, true), dt = sent - prevSent;
    const evx = dv.getFloat32(P_TX + 72, true), evz = dv.getFloat32(P_TX + 80, true);
    const evSpd = (Number.isFinite(evx) && Number.isFinite(evz)) ? Math.hypot(evx, evz) : 0;
    const useEv = evSpd > 0.05 && evSpd <= 12;
    let fdx = 0, fdz = 0;
    if (prevPos && dt >= 5 && dt <= 250) { fdx = (x - prevPos[0]) / dt * 1000; fdz = (z - prevPos[1]) / dt * 1000; }
    if (Math.hypot(fdx, fdz) > 12) fdx = fdz = 0;
    if (prevPos) { prevPos[0] = x; prevPos[1] = z; } else prevPos = [x, z];
    prevSent = sent;
    const rtt = Number.isFinite(st.rttMs) ? Math.max(0, Math.min(1000, st.rttMs)) : 0;
    let dx = 0, dz = 0;
    if (useEv) {
      const owd = Math.min(0.22, Math.max(0, rtt / 2 + jitterEwma * 0.25) / 1000);
      dx = evx * owd; dz = evz * owd;
      const dist = Math.hypot(dx, dz);
      if (dist > 0.9) { const s = 0.9 / dist; dx *= s; dz *= s; }
    } else {
      const owd = Math.min(250, rtt / 2) / 1000;
      dx = fdx * owd; dz = fdz * owd;
    }
    dv.setFloat32(P_TX + 24, x + dx, true);
    dv.setFloat32(P_TX + 32, z + dz, true);
  }

  // force: the snapshot chunks, paced by their own sender (snapServe), must not hit the 64 KiB skip rule.
  function send(b, force) {
    if (ws?.readyState === 1 && (force || ws.bufferedAmount < 65536)) { ws.send(b); return true; }
    st.droppedPackets++;
    return false;
  }

  function sendBin(b) {
    if (st.transport === 'p2p' && dc?.readyState === 'open' && dc.bufferedAmount < 65536) {
      try { dc.send(b); st.p2pTx++; return true; }
      catch { teardownP2p(false); draw(); }
    }
    if (send(b)) { st.wsTx++; return true; }
    return false;
  }

  function updateHostLevelEpoch(boxMode) {
    if (st.role !== 'host' || hostJumpInflight) return;
    if (hostJumpSettlingUntil > 0) {
      if (validLevel(st.level) === hostLevel || performance.now() >= hostJumpSettlingUntil) hostJumpSettlingUntil = 0;
      else return;
    }
    const readyNow = !!(st.localFlags & 1) && boxMode === 3;
    const deadNow = !!(st.localFlags & 8);
    const m = M();
    const gsBase = m?._rn_gamestate_addr ? (m._rn_gamestate_addr() >>> 2) : 0;
    const pending = gsBase ? m.HEAPU32[gsBase + 5] : 0;
    const pendingLoad = pending === 1 || pending === 2;
    const lv = validLevel(st.level);
    // GM+0xb4 (rea/map/ai.md: 1 load level, 2 load slot) arms a reload only while the host has no control. On the live site it
    // pulses 0->2->0 for 100-400 ms with READY held whenever the client reconnects or respawns (trace 2026-12-07): arming on
    // that pulse bumped the epoch, the client reloaded, the pulse came back, a client reload every ~13 s.
    if (pendingLoad && hostLevelReady && !readyNow) hostReloadArmed = true;
    if (!lv || (!readyNow && boxMode === 3)) {
      if (hostLevelReady) hostReloadArmed = true;
      hostLevelReady = false;
    }
    if (lv) {
      if (lv !== hostLevel) {
        hostLevel = lv;
        hostLevelEpoch += 1;
        hostReloadArmed = false;
        hostLevelReady = readyNow;
        hostWasDead = deadNow;
      } else if (readyNow && !pendingLoad && (hostReloadArmed || (hostWasDead && !deadNow))) {
        hostLevelEpoch += 1;
        hostReloadArmed = false;
        hostLevelReady = true;
        hostWasDead = false;
      } else {
        if (readyNow) hostLevelReady = true;
        if (deadNow) hostWasDead = true;
      }
      st.levelEpoch = hostLevelEpoch;
    }
  }

  // Zero-GC seqlocked readers for _rn_coop_cam (152 B) and _rn_coop_hud_data (40 B).
  const camV = new Float32Array(16), camP = new Float32Array(16), camVp = new Float32Array(4);
  const hudPos = new Float32Array(3);
  const hudOut = { valid: 0, dist: 0, enSmoothSteps: 0, enHardSnaps: 0, enFirePulses: 0 };
  let cachedF32Buf = null, cachedF32 = null;
  function heapF32(m) {
    if (m.HEAPF32) return m.HEAPF32;
    if (cachedF32Buf !== m.HEAPU8.buffer) { cachedF32Buf = m.HEAPU8.buffer; cachedF32 = new Float32Array(cachedF32Buf); }
    return cachedF32;
  }
  function readCam() {
    const m = M(); if (!m || typeof m._rn_coop_cam !== 'function') return false;
    const ptr = m._rn_coop_cam() >>> 0; if (!ptr) return false;
    const u = m.HEAPU32, f = heapF32(m), s = ptr >>> 2;
    for (let t = 0; t < 6; t++) {
      const s0 = Atomics.load(u, s); if (s0 & 1) continue;
      if (!u[s + 1]) return false;
      const b = s + 2;
      for (let i = 0; i < 16; i++) camV[i] = f[b + i];
      for (let i = 0; i < 16; i++) camP[i] = f[b + 16 + i];
      for (let i = 0; i < 4; i++) camVp[i] = f[b + 32 + i];
      if (Atomics.load(u, s) === s0) return true;
    }
    return false;
  }
  function readHudData() {
    const m = M(); if (!m || typeof m._rn_coop_hud_data !== 'function') return false;
    const ptr = m._rn_coop_hud_data() >>> 0; if (!ptr) return false;
    const u = m.HEAPU32, f = heapF32(m), s = ptr >>> 2;
    for (let t = 0; t < 6; t++) {
      const s0 = Atomics.load(u, s); if (s0 & 1) continue;
      const valid = u[s + 1];
      hudPos[0] = f[s + 2]; hudPos[1] = f[s + 3]; hudPos[2] = f[s + 4];
      const dist = f[s + 5], smooth = u[s + 6], snaps = u[s + 7], pulses = u[s + 8];
      if (Atomics.load(u, s) === s0) {
        hudOut.valid = valid; hudOut.dist = Number.isFinite(dist) ? dist : 0;
        hudOut.enSmoothSteps = smooth; hudOut.enHardSnaps = snaps; hudOut.enFirePulses = pulses;
        return true;
      }
    }
    return false;
  }

  function tick() {
    pollMenuCommands();
    updateMenuEnteredAt();
    const menuVis = inGameMenu();
    if (menuVis !== prevMenuVis) {
      prevMenuVis = menuVis;
      draw();
    }
    if (!room) {
      if (!box) { box = findBox(); st.box = !!box; if (box) setHead(); }
      syncMenuBridge();
      return;
    }
    if (inPageJoin.active && (snap.state === 'requested' || snap.state === 'receiving' || snap.state === 'busy')) {
      const refT = snap.state === 'busy' ? (snap.first || inPageJoin.t0) : (snap.t0 || inPageJoin.t0);
      const limit = snap.state === 'busy' ? INPAGE_BUSY_MS : INPAGE_SNAP_WAIT_MS;
      if (performance.now() - refT >= limit) {
        snapSet('failed');
        finishInPageJoin(null);
      }
    }
    if (st.transport === 'p2p' && p2pLastRx > 0 && performance.now() - p2pLastRx > 1500) {
      teardownP2p(false);
      draw();
    }
    if (!box) { box = findBox(); st.box = !!box; if (box) setHead(); }
    if (box) {
      if (readHudData()) {
        st.enSmoothSteps = hudOut.enSmoothSteps;
        st.enHardSnaps = hudOut.enHardSnaps;
        st.enFirePulses = hudOut.enFirePulses;
      }
      const canSend = st.connected && (ws?.readyState === 1 || (st.transport === 'p2p' && dc?.readyState === 'open'));
      const r = readTx(canSend);
      if (r) {
        const dv = r.dv;
        applyStats(dv);
        st.localMode = dv.getUint32(P_TX + 4, true);
        st.localFlags = dv.getUint32(P_TX + 8, true) & COOP_F_MASK;
        st.localPos = vec(dv, P_TX + 24);
        st.localHp = Math.round(dv.getFloat32(P_TX + 88, true) * 10) / 10;
        st.localYaw = Math.atan2(dv.getFloat32(P_TX + 60, true), dv.getFloat32(P_TX + 68, true));
        if (st.role === 'client' && localAfkCountdownEnd > 0 && prevLocalYaw !== null && Math.abs(st.localYaw - prevLocalYaw) > 0.03) {
          localAfkCountdownEnd = 0;
          if (!captionInteractive) hideCaption();
        }
        prevLocalYaw = st.localYaw;
        st.localDifficulty = dv.getInt32(P_EN + r.n * EN + 4, true);
        st.level = cstr(r.pk, P_LEVEL);
        if (st.role === 'host') {
          st.enemies = r.n;
          if ((st.localFlags & 8) && (lastSnap.blob || lastSnap.gz)) {
            lastSnap.blob = null;
            lastSnap.gz = null;
            lastSnap.gzTried = false;
          }
        }
        if (st.role === 'client') {
          const deadNow = !!(st.localFlags & 8);
          if (deadNow) clientWasDead = true;
          else if (clientWasDead && st.level) {
            clientWasDead = false;
            clientSelfReloadLevel = st.level;
            clientSelfReloadUntil = performance.now() + 12000;
          }
        }
        updateHostLevelEpoch(dv.getUint32(P_TX + 4, true));
        // Send JSON level+epoch BEFORE binary K_STATE so P2 gets the authoritative levelEpoch before a fast P2P packet.
        if (st.role === 'host' && hostLevel && (hostLevel !== sentLevel || hostLevelEpoch !== sentLevelEpoch) && ws?.readyState === 1) {
          const msg = JSON.stringify({ type: 'level', level: hostLevel, epoch: st.epoch, levelEpoch: hostLevelEpoch, diff: st.localDifficulty });
          if (send(msg)) { sentLevel = hostLevel; sentLevelEpoch = hostLevelEpoch; }
        }
        if (canSend) {
          r.pk[0] = K_STATE; r.pk[1] = roleNum();
          dv.setUint16(2, r.n, true);
          dv.setUint32(4, ++txSeq, true);
          dv.setUint32(8, st.epoch >>> 0, true);
          dv.setFloat64(12, performance.now(), true);
          if (sendBin(r.pk)) st.txPackets++;
        }
      }
      if (st.role === 'host' && hostLevel && (hostLevel !== sentLevel || hostLevelEpoch !== sentLevelEpoch) && ws?.readyState === 1) {
        const msg = JSON.stringify({ type: 'level', level: hostLevel, epoch: st.epoch, levelEpoch: hostLevelEpoch, diff: st.localDifficulty });
        if (send(msg)) { sentLevel = hostLevel; sentLevelEpoch = hostLevelEpoch; }
      }
      transition('REFRESH');
      checkAfkKick();
      follow();
    }
  }

  function follow() {
    const ff = window.MPFF;
    if (leaving || inPageJoin.active || inPageLoadInflight || (!inPageJoin.active && joinHold && !initialSyncDone) || !ff?.read || !ff.module?.()) return;
    const s = ff.read();
    if (!s) return;
    // Catch-up guard: if Client landed in a graphic novel (mode 2) while Host is already in live gameplay (mode 3) on the same chapter, skip it.
    if (st.role === 'client' && st.connected && s.mode === 2 && st.peerMode === 3 && st.peerLevel &&
        st.linkState !== LINK_STATE.FOLLOW_INFLIGHT && performance.now() - lastFollowTry >= 3000) {
      lastFollowTry = performance.now();
      const gen = followGen, lv = st.peerLevel, ep = st.peerLevelEpoch;
      transition('FOLLOW_START', { gen, targetLevel: lv, targetEpoch: ep, kind: 'skipcomic' });
      ff.send(['!@skipcomic'], 30000)
        .then(ok => transition('FOLLOW_DONE', { gen, ok: !!ok, targetLevel: lv, targetEpoch: ep, kind: 'skipcomic' }),
              () => transition('FOLLOW_DONE', { gen, ok: false, targetLevel: lv, targetEpoch: ep, kind: 'skipcomic' }));
      return;
    }
    // Adopted boot level: only the loadout is owed (no gm_init), once the level is live and still the one followed.
    if (bootLoadoutDue && st.role === 'client' && s.mode === 3 && s.level === bootLevel && st.followedLevel === bootLevel &&
        st.followedEpoch === bootEpoch && st.linkState !== LINK_STATE.FOLLOW_INFLIGHT) {
      bootLoadoutDue = false;
      const loadout = !(st.effectiveCheats & 2) ? (window.MPLaunch?.loadoutLine?.(bootLevel) || []) : [];
      if (loadout.length) ff.send(loadout, 30000).then(ok => { if (!ok) bootLoadoutDue = true; }, () => { bootLoadoutDue = true; });
    }
    if (st.linkState !== LINK_STATE.FOLLOW_PENDING) return;
    const lv = st.peerLevel, ep = st.peerLevelEpoch;
    if ((!initialSyncDone && !midLevelAtWelcome && (((ep <= 1 || ep === bootEpoch) && bootLevel === lv) || ((ep <= 1 || s.mode === 3) && s.mode !== 2 && s.level === lv))) ||
        (s.mode === 3 && s.level === lv && ep <= st.followedEpoch && st.followedLevel === lv) ||
        (s.mode === 3 && s.level === lv && followTargetLevel === lv && (ep === 0 || ep <= followTargetEpoch)) ||
        (s.mode === 3 && s.level === lv && clientSelfReloadLevel === lv && performance.now() < clientSelfReloadUntil)) {
      clientSelfReloadLevel = '';
      transition('FOLLOW_ADOPT', { level: lv, levelEpoch: ep });
      return;
    }
    if (s.mode !== 1 && s.mode !== 2 && s.mode !== 3) return;
    const now = performance.now();
    if (now - lastFollowTry < 3000) return;
    lastFollowTry = now;
    const gen = followGen;
    if (s.mode === 2) {
      transition('FOLLOW_START', { gen, targetLevel: lv, targetEpoch: ep, kind: 'skipcomic' });
      ff.send(['!@skipcomic'], 30000)
        .then(ok => transition('FOLLOW_DONE', { gen, ok: !!ok, targetLevel: lv, targetEpoch: ep, kind: 'skipcomic' }),
              e => { console.warn('coop: skipcomic failed', e); transition('FOLLOW_DONE', { gen, ok: false, targetLevel: lv, targetEpoch: ep, kind: 'skipcomic' }); });
      return;
    }
    const needLoadout = !(st.effectiveCheats & 2) && (!(s.flags & 2) || s.level !== lv || midLevelAtWelcome || (st.localFlags & 1));
    const loadout = needLoadout ? (window.MPLaunch?.loadoutLine?.(lv) || []) : [];
    const lines = [`maxpayne_gamemode->gm_init(${lv});`];
    if (s.mode !== 3) lines.push('x_modeswitch->s_modeswitch(game);');
    lines.push('!@skipcomic', ...loadout);
    prefetchLevel(lv);
    transition('FOLLOW_START', { gen, targetLevel: lv, targetEpoch: ep, kind: 'load' });
    ff.send(lines, 180000)
      .then(ok => {
        if (!ok) console.warn(`coop: follow ${lv} not sent, retrying`);
        transition('FOLLOW_DONE', { gen, ok: !!ok, targetLevel: lv, targetEpoch: ep, kind: 'load' });
      }, e => {
        console.warn('coop: follow failed', e);
        transition('FOLLOW_DONE', { gen, ok: false, targetLevel: lv, targetEpoch: ep, kind: 'load' });
      });
  }

  setInterval(tick, tickMs);
  function sendPing() {
    if (room && st.connected) {
      const p = new Uint8Array(HDR); p[0] = K_PING;
      new DataView(p.buffer).setFloat64(12, performance.now(), true);
      sendBin(p);
    }
  }
  function sendKeepalive() {
    if (room && ws?.readyState === 1) send('{"type":"ping"}');
  }
  setInterval(sendPing, 1000);
  setInterval(sendKeepalive, 10000);
  setInterval(draw, 200);
  document.addEventListener?.('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !room) return;
    if (!ws || ws.readyState > 1) { if (st.linkState !== LINK_STATE.OFF) connect(); }
    else { sendKeepalive(); sendPing(); }
  });
  // Client input heartbeat (throttled 3s): cancels AFK countdown immediately on any input and tells Host when active in menu.
  function notifyClientActive() {
    if (st.role !== 'client' || !st.connected) return;
    const now = performance.now();
    if (localAfkCountdownEnd > 0) {
      localAfkCountdownEnd = 0;
      if (!captionInteractive) hideCaption();
    }
    if (now - lastClientActiveSend >= 3000 && ws?.readyState === 1) {
      lastClientActiveSend = now;
      send('{"type":"active"}');
    }
  }
  for (const ev of ['keydown', 'pointerdown']) document.addEventListener?.(ev, notifyClientActive, { passive: true });

  // ---- Authentic Max Payne 2001 Cool-Noir UI (measured palette from menu.jpg & desktop-comic.jpg, z-index 20 < #fsguide 30) ----
  // Zero green status dots, zero debug telemetry.
  const MONO = '"Courier New",Courier,"American Typewriter",ui-monospace,monospace';
  // "PART I · CHAPTER 3": the part and chapter in full, the first line of every co-op card (CHAPTER_LABEL, checked against levels.txt).
  const chapterFull = lv => (CHAPTER_LABEL[lv] || lv || '').replace('Ch. ', 'Chapter ').toUpperCase();
  const css = document.createElement('style');
  css.textContent = `
    /* Graphic-novel caption boxes, shared with web/launcher.css #boot: slate newsprint, ink type, 2px near-black border, a 4px rule on the left, a hard 3px shadow.
       Flat on purpose (no blur over the live canvas: check_coop.mjs forbids it). Crimson means danger or the live game; the neutral rule is muted slate. */
    #coop-cap{position:fixed;top:max(18px,env(safe-area-inset-top));left:50%;transform:translate(-50%,-4px);z-index:20;
      display:flex;align-items:center;gap:10px;max-width:min(52ch,calc(100vw - 120px));padding:7px 13px 8px;
      background:#b5c0be;color:#10110f;border:2px solid #08090a;border-left:4px solid #5b6665;border-radius:0;
      box-shadow:3px 3px 0 #000;font:700 13px/1.2 ${MONO};letter-spacing:.04em;text-transform:uppercase;
      opacity:0;pointer-events:none;user-select:none;-webkit-user-select:none;transition:opacity 120ms ease,transform 120ms ease}
    #coop-cap[data-show]{opacity:1;transform:translate(-50%,0)}
    #coop-cap[data-interactive]{pointer-events:auto;flex-wrap:wrap;justify-content:center;padding:8px 10px 9px 13px;z-index:22}
    #coop-cap.danger{border-left:8px solid #c40000}
    #coop-cap.danger .cc-txt::before{content:"! ";color:#c40000}
    #coop-cap .cc-txt{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-weight:800}
    #coop-cap .cc-act{display:none;align-items:center;gap:6px}
    #coop-cap[data-interactive] .cc-act{display:flex}
    #coop-cap input{background:#dde4e2;color:#10110f;border:2px solid #08090a;border-radius:0;padding:5px 8px;width:160px;min-height:34px;
      font:700 13px/1.1 ${MONO};letter-spacing:.06em;text-transform:uppercase;outline:0}
    #coop-cap input::placeholder{color:#55605f}
    #coop-cap input:focus-visible{outline:2px solid #c40000;outline-offset:1px}
    #coop-cap button{background:#10110f;color:#f3efe6;border:2px solid #08090a;border-radius:0;padding:5px 12px;min-height:34px;
      font:800 12px/1 ${MONO};letter-spacing:.06em;text-transform:uppercase;cursor:pointer;touch-action:manipulation;
      transition:background-color 120ms linear,transform 120ms ease}
    #coop-cap button[type=submit],#coop-cap .cc-copy{background:#c40000}
    #coop-cap button:hover{background:#2b302f}
    #coop-cap button[type=submit]:hover,#coop-cap .cc-copy:hover{background:#e00000}
    #coop-cap button:focus-visible{outline:2px solid #c40000;outline-offset:2px}
    #coop-cap button:active{transform:scale(.97)}
    #coop-cap .cc-x{min-width:34px;padding:5px 8px;background:transparent;color:#10110f;font-size:16px}
    #coop-cap .cc-x:hover{background:#10110f;color:#f3efe6}
    html[data-device="phone"] #coop-cap,html[data-device="tablet"] #coop-cap{
      top:max(52px,calc(env(safe-area-inset-top) + 48px));max-width:min(40ch,calc(100vw - 32px));padding:5px 10px 6px;font-size:12px}
    html[data-device="phone"] #coop-cap[data-interactive],html[data-device="tablet"] #coop-cap[data-interactive]{
      top:max(54px,calc(env(safe-area-inset-top) + 50px));max-width:min(46ch,calc(100vw - 32px))}
    html[data-device="phone"] #coop-cap button,html[data-device="tablet"] #coop-cap button{min-height:44px;padding:0 14px}
    html[data-device="phone"] #coop-cap .cc-x,html[data-device="tablet"] #coop-cap .cc-x{min-width:44px;padding:0}
    html[data-device="phone"] #coop-cap input,html[data-device="tablet"] #coop-cap input{font-size:16px;min-height:44px;width:min(220px,46vw)}

    /* Cheats on: stays up for as long as they are, so nobody plays a whole run with God Mode by accident. */
    #coop-cheats{position:fixed;top:max(8px,env(safe-area-inset-top));right:max(10px,env(safe-area-inset-right));z-index:19;display:none;
      padding:4px 8px 5px;background:#b5c0be;color:#10110f;border:2px solid #08090a;border-left:4px solid #c40000;box-shadow:2px 2px 0 #000;
      font:800 11px/1.2 ${MONO};letter-spacing:.06em;text-transform:uppercase;pointer-events:none;user-select:none;-webkit-user-select:none}
    #coop-cheats[data-show]{display:block}
    html[data-device="phone"] #coop-cheats{font-size:9px;padding:3px 6px}
    #coop-hp{position:fixed;left:17%;bottom:max(12px,env(safe-area-inset-bottom));z-index:20;
      display:none;align-items:flex-end;gap:8px;pointer-events:none;user-select:none;-webkit-user-select:none;
      font:700 11px/1 "Barlow Condensed","Arial Narrow",sans-serif;letter-spacing:.11em;text-transform:uppercase;
      color:#c8cec9;text-shadow:1px 1px 0 #080703}
    #coop-hp[data-show]{display:flex}
    #coop-hp .ch-sil{width:24px;height:54px;flex:0 0 auto;filter:drop-shadow(0 1px 2px rgba(0,0,0,.65))}
    #coop-hp .ch-col{display:flex;flex-direction:column;gap:4px;padding-bottom:3px}
    #coop-hp .ch-bar{width:54px;height:3px;background:rgba(8,7,3,.75);border:1px solid #474c49;overflow:hidden}
    #coop-hp .ch-fill{display:block;height:100%;width:100%;background:#b8beb9;transform-origin:left center;transition:transform .16s linear,background-color .16s linear}
    #coop-hp.low .ch-fill{background:#a61e15}
    #coop-hp.downed .ch-fill{background:#9e1a12}
    #coop-hp.downed .ch-lbl{color:#dfe3dc;background:#8a1a10;padding:2px 5px}
    #coop-hp.downed .ch-sil{animation:mp-down-pulse 1.1s ease-in-out infinite}
    #coop-hp.flash .ch-sil{filter:drop-shadow(0 0 6px #a61e15)}
    @keyframes mp-down-pulse{0%,100%{opacity:1}50%{opacity:.58}}
    html[data-device="phone"] #coop-hp,html[data-device="tablet"] #coop-hp{
      left:50%;transform:translateX(-50%);bottom:max(6px,env(safe-area-inset-bottom));font-size:10px;gap:6px}
    html[data-device="phone"] #coop-hp .ch-sil,html[data-device="tablet"] #coop-hp .ch-sil{width:14px;height:30px}
    html[data-device="phone"] #coop-hp .ch-bar,html[data-device="tablet"] #coop-hp .ch-bar{width:44px;height:2px}

    /* The player's own game: its part and chapter is the title. Same caption box; the rule turns crimson while the room waits for a partner. */
    #coop-pill{position:fixed;top:max(18px,env(safe-area-inset-top));right:max(22px,env(safe-area-inset-right));z-index:20;
      display:none;flex-wrap:wrap;align-items:center;gap:5px 6px;width:300px;max-width:calc(100vw - 24px);padding:7px 8px 8px 12px;
      background:#b5c0be;color:#10110f;border:2px solid #08090a;border-left:4px solid #5b6665;border-radius:0;box-shadow:3px 3px 0 #000;
      font:700 12px/1.1 ${MONO};letter-spacing:.04em;text-transform:uppercase;
      font-variant-numeric:tabular-nums;user-select:none;-webkit-user-select:none}
    #coop-pill[data-show]{display:flex}
    #coop-pill.wait{border-left-color:#c40000}
    #coop-pill .cp-ttl{flex:1 0 100%;min-width:0;font:800 17px/1.1 ${MONO};letter-spacing:.02em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    #coop-pill .cp-code{font-weight:800;font-size:13px;letter-spacing:.1em}
    #coop-pill .cp-code::before{content:"ROOM ";color:#3d4544;font-weight:700;font-size:10px;letter-spacing:.06em}
    #coop-pill .cp-st{color:#2b302f;white-space:nowrap;margin-right:auto;padding:0 6px 0 2px}
    #coop-pill.wait .cp-st{color:#8c0000}
    #coop-pill button{position:relative;background:#10110f;color:#f3efe6;border:2px solid #08090a;border-radius:0;
      padding:5px 9px;min-height:30px;font:800 11px/1 ${MONO};letter-spacing:.06em;text-transform:uppercase;
      cursor:pointer;touch-action:manipulation;transition:transform 120ms ease,background-color 120ms linear}
    #coop-pill button:hover{background:#2b302f}
    #coop-pill button:focus-visible{outline:2px solid #c40000;outline-offset:2px}
    #coop-pill button:active{transform:scale(.97)}
    #coop-pill .cp-kick,#coop-pill .cp-leave{box-shadow:inset 0 -3px 0 #c40000}
    #coop-pill .cp-kick:hover,#coop-pill .cp-leave:hover{background:#c40000}
    #coop-pill .cp-ready.on{background:#c40000}
    #coop-pill .cp-hint{flex:1 0 100%;display:flex;align-items:center;gap:8px;margin:2px 0 0;padding:6px 0 0;
      border-top:1px solid rgba(16,17,15,.3)}
    #coop-pill .cp-hint-t{flex:1 1 auto;min-width:0;font:700 11px/1.3 ${MONO};letter-spacing:.02em;text-transform:none;color:#2b302f}
    #coop-pill .cp-start{flex:0 0 auto;background:#c40000;color:#f3efe6}
    #coop-pill .cp-start:hover{background:#e00000}
    html[data-device="phone"] #coop-pill,html[data-device="tablet"] #coop-pill{
      top:max(8px,env(safe-area-inset-top));right:max(12px,env(safe-area-inset-right));width:min(300px,46vw);gap:4px 4px;padding:5px 6px 6px 10px}
    html[data-device="phone"] #coop-pill .cp-ttl,html[data-device="tablet"] #coop-pill .cp-ttl{font-size:14px}
    html[data-device="phone"] #coop-pill .cp-st,html[data-device="tablet"] #coop-pill .cp-st{flex:1 0 50%}
    html[data-device="phone"] #coop-pill .cp-code,html[data-device="tablet"] #coop-pill .cp-code{font-size:12px}
    html[data-device="phone"] #coop-pill button,html[data-device="tablet"] #coop-pill button{padding:0 8px;min-height:44px;font-size:11px}
    html[data-device="phone"] #coop-pill .cp-hint-t,html[data-device="tablet"] #coop-pill .cp-hint-t{font-size:10px}
    @media (max-height:410px){html[data-device="phone"] #coop-pill .cp-hint-t,html[data-device="tablet"] #coop-pill .cp-hint-t{display:none}
      html[data-device="phone"] #coop-pill .cp-hint,html[data-device="tablet"] #coop-pill .cp-hint{justify-content:flex-end}}

    /* Menu-only card: a stack of caption boxes (head, one per open game, actions) over the game's own menu picture. Each open game's
       first line is its part and chapter, the second its state, then one JOIN. */
    #coop-lobby{position:fixed;top:max(18px,env(safe-area-inset-top));right:max(22px,env(safe-area-inset-right));z-index:21;
      display:none;flex-direction:column;gap:9px;width:288px;max-width:calc(100vw - 24px);color:#10110f;
      font:700 12px/1.15 ${MONO};letter-spacing:.04em;text-transform:uppercase;
      font-variant-numeric:tabular-nums;user-select:none;-webkit-user-select:none}
    #coop-lobby[data-show]{display:flex}
    #coop-lobby.collapsed{width:auto}
    #coop-lobby .cl-head,#coop-lobby .cl-row,#coop-lobby .cl-empty-act{background:#b5c0be;border:2px solid #08090a;border-left:4px solid #5b6665;box-shadow:3px 3px 0 #000}
    #coop-lobby.has-games .cl-head{border-left-color:#c40000}
    #coop-lobby .cl-head{display:flex;flex-wrap:wrap;align-items:center;gap:0 8px;padding:8px 6px 9px 11px}
    #coop-lobby .cl-new{order:0;flex:0 0 auto;background:#10110f;color:#b5c0be;padding:3px 7px 2px;font:800 10px/1.2 ${MONO};letter-spacing:.12em}
    #coop-lobby .cl-cnt{order:1;color:#10110f;white-space:nowrap;font-size:11px;font-weight:800;letter-spacing:.08em}
    #coop-lobby.has-games .cl-cnt{color:#a00000}
    #coop-lobby .cl-hact{order:2;margin-left:auto;display:flex;align-items:center;gap:2px}
    #coop-lobby .cl-ttl{order:3;flex:1 0 100%;margin-top:7px;font:800 19px/1 ${MONO};letter-spacing:.02em;color:#10110f;white-space:nowrap}
    #coop-lobby .cl-sub{order:4;flex:1 0 100%;margin-top:5px;font:700 11px/1.3 ${MONO};letter-spacing:.02em;text-transform:none;color:#2b302f}
    #coop-lobby.collapsed .cl-head{flex-wrap:nowrap;padding:5px 4px 5px 10px}
    #coop-lobby.collapsed .cl-ttl{order:1;flex:0 0 auto;margin:0;font-size:13px;letter-spacing:.04em}
    #coop-lobby.collapsed .cl-cnt{order:2}
    #coop-lobby.collapsed .cl-ttl::after{content:"·";margin-left:8px}
    #coop-lobby.collapsed .cl-hact{order:3}
    #coop-lobby.collapsed .cl-sub{display:none}
    #coop-lobby button{background:#10110f;color:#f3efe6;border:2px solid #08090a;border-radius:0;
      padding:6px 10px;min-height:32px;white-space:nowrap;font:800 11px/1 ${MONO};letter-spacing:.06em;text-transform:uppercase;
      cursor:pointer;touch-action:manipulation;transition:transform 120ms ease,background-color 120ms linear}
    #coop-lobby button:hover{background:#2b302f}
    #coop-lobby button:focus-visible{outline:2px solid #c40000;outline-offset:2px}
    #coop-lobby button:active{transform:scale(.97)}
    #coop-lobby .cl-ref,#coop-lobby .cl-tog{min-width:32px;padding:5px 6px;font-size:15px;background:transparent;color:#10110f;border-color:transparent}
    #coop-lobby .cl-ref:hover,#coop-lobby .cl-tog:hover{background:#10110f;color:#f3efe6}
    #coop-lobby .cl-host-inline,#coop-lobby .cl-quick{background:#c40000;color:#f3efe6;padding:8px 14px;font-size:12px}
    #coop-lobby .cl-host-inline:hover,#coop-lobby .cl-quick:hover{background:#e00000}
    #coop-lobby .cl-empty-act{display:flex;align-items:center;gap:6px;padding:8px 8px 8px 11px}
    #coop-lobby .cl-body{display:flex;flex-direction:column;gap:9px}
    #coop-lobby .cl-list{display:flex;flex-direction:column;gap:9px;max-height:236px;overflow-y:auto;padding:0 5px 5px 0;margin:0 -5px -5px 0;-webkit-overflow-scrolling:touch;
      scrollbar-width:thin;scrollbar-color:#b5c0be transparent}
    #coop-lobby .cl-row{display:flex;align-items:center;gap:8px;padding:7px 7px 8px 11px}
    #coop-lobby .cl-row.live{border-left-color:#c40000}
    #coop-lobby .cl-info{display:flex;flex-direction:column;gap:4px;min-width:0;flex:1 1 auto}
    #coop-lobby .cl-ch{font:800 16px/1.05 ${MONO};letter-spacing:.01em;color:#10110f;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    #coop-lobby .cl-meta{font-size:11px;font-weight:700;color:#2b302f;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    #coop-lobby .cl-join{flex:0 0 auto;background:#c40000;color:#f3efe6;padding:8px 13px;font-size:12px}
    #coop-lobby .cl-join:hover{background:#e00000}
    #coop-lobby .cl-foot{display:flex;align-items:center;gap:6px;padding:7px 7px 7px 8px;background:#10110f;border:2px solid #08090a;box-shadow:3px 3px 0 #000}
    #coop-lobby .cl-foot button{background:transparent;color:#b5c0be;border-color:#5b6665}
    #coop-lobby .cl-foot button:hover{background:#2b302f;color:#f3efe6}
    #coop-lobby .cl-foot .cl-quick{flex:1 1 auto;text-align:left;background:#c40000;color:#f3efe6;border-color:#08090a}
    #coop-lobby .cl-foot .cl-quick:hover{background:#e00000}
    #coop-lobby .cl-host{flex:0 0 auto}
    #coop-lobby .cl-code-btn{background:transparent;color:#10110f;border-color:#10110f}
    #coop-lobby .cl-code-btn:hover{background:#10110f;color:#f3efe6}
    html[data-device="phone"] #coop-lobby,html[data-device="tablet"] #coop-lobby{
      top:max(8px,env(safe-area-inset-top));right:max(12px,env(safe-area-inset-right));width:min(268px,40vw);gap:7px;font-size:11px}
    html[data-device="phone"] #coop-lobby.collapsed,html[data-device="tablet"] #coop-lobby.collapsed{width:auto}
    html[data-device="phone"] #coop-lobby .cl-head,html[data-device="tablet"] #coop-lobby .cl-head{padding:5px 3px 6px 9px;gap:0 6px}
    html[data-device="phone"] #coop-lobby .cl-ttl,html[data-device="tablet"] #coop-lobby .cl-ttl{margin-top:4px;font-size:15px}
    html[data-device="phone"] #coop-lobby.collapsed .cl-ttl,html[data-device="tablet"] #coop-lobby.collapsed .cl-ttl{margin:0;font-size:12px}
    html[data-device="phone"] #coop-lobby .cl-sub,html[data-device="tablet"] #coop-lobby .cl-sub{font-size:10px;margin-top:3px}
    html[data-device="phone"] #coop-lobby.has-games .cl-sub,html[data-device="tablet"] #coop-lobby.has-games .cl-sub{display:none}
    html[data-device="phone"] #coop-lobby .cl-list,html[data-device="tablet"] #coop-lobby .cl-list{max-height:112px;gap:7px}
    html[data-device="phone"] #coop-lobby .cl-row,html[data-device="tablet"] #coop-lobby .cl-row{padding:3px 3px 4px 9px;gap:6px}
    html[data-device="phone"] #coop-lobby .cl-ch,html[data-device="tablet"] #coop-lobby .cl-ch{font-size:13px}
    html[data-device="phone"] #coop-lobby .cl-meta,html[data-device="tablet"] #coop-lobby .cl-meta{font-size:10px}
    html[data-device="phone"] #coop-lobby button,html[data-device="tablet"] #coop-lobby button{padding:0 9px;min-height:44px;font-size:11px}
    html[data-device="phone"] #coop-lobby .cl-ref,html[data-device="phone"] #coop-lobby .cl-tog,html[data-device="tablet"] #coop-lobby .cl-ref,html[data-device="tablet"] #coop-lobby .cl-tog{min-width:44px;padding:0}
    html[data-device="phone"] #coop-lobby .cl-empty-act,html[data-device="tablet"] #coop-lobby .cl-empty-act{padding:4px 4px 5px 9px;gap:4px}
    html[data-device="phone"] #coop-lobby .cl-foot,html[data-device="tablet"] #coop-lobby .cl-foot{padding:4px 4px 5px 5px;gap:4px}
    @media (max-height:410px){html[data-device="phone"] #coop-lobby .cl-sub,html[data-device="tablet"] #coop-lobby .cl-sub{display:none}}

    #coop-wp{position:fixed;inset:0;pointer-events:none;z-index:19;overflow:hidden;user-select:none;-webkit-user-select:none}
    #coop-wp .cw-m{position:absolute;left:0;top:0;display:none;flex-direction:column;align-items:center;gap:3px;will-change:transform,opacity;
      font:700 11px/1 "Barlow Condensed","Arial Narrow",sans-serif;letter-spacing:.08em;text-transform:uppercase;color:#dfe3dc;
      text-shadow:1px 1px 0 #080703}
    #coop-wp .cw-lbl{padding:2px 6px;background:rgba(8,7,3,.78);border:1px solid #474c49;border-radius:0;white-space:nowrap;color:#dfe3dc}
    #coop-wp .cw-bar{width:34px;height:3px;background:rgba(8,7,3,.8);border:1px solid #474c49;overflow:hidden}
    #coop-wp .cw-fill{display:block;height:100%;width:100%;background:#dfe3dc;transform-origin:left center}
    #coop-wp .cw-arrow{width:0;height:0;border-left:5px solid transparent;border-right:5px solid transparent;border-top:7px solid #dfe3dc;transform-origin:center center}
    #coop-wp .cw-m.off .cw-arrow{border-top:5px solid transparent;border-bottom:5px solid transparent;border-left:8px solid #dfe3dc;border-right:0}
    #coop-wp .cw-m.downed .cw-lbl{background:#8a1a10;border-color:#0b0c0c;color:#dfe3dc}
    #coop-wp .cw-m.downed .cw-fill{background:#8a1a10}
    #coop-wp .cw-m.downed .cw-arrow{border-top-color:#8a1a10}
    #coop-wp .cw-m.off.downed .cw-arrow{border-top-color:transparent;border-left-color:#8a1a10}
    #coop-wp .cw-m.hint .cw-lbl{background:#b5c0be;color:#10110f;border:2px solid #08090a;border-left:4px solid #c40000;box-shadow:2px 2px 0 #000;
      font:800 12px/1.1 ${MONO};letter-spacing:.06em;padding:3px 7px}
    #coop-wp .cw-m.hint .cw-arrow{border-top-color:#c40000}
    #coop-wp .cw-m.hint.off .cw-arrow{border-top-color:transparent;border-left-color:#c40000}
    @media (prefers-reduced-motion:reduce){#coop-cap,#coop-hp .ch-fill,#coop-pill,#coop-pill button,#coop-lobby,#coop-lobby button,#coop-lobby .cl-row,#coop-cap input,#coop-cap button{transition:none}
      #coop-pill button:active,#coop-lobby button:active,#coop-cap button:active{transform:none}}
  `;
  document.head.appendChild(css);

  const cap = document.createElement('div');
  cap.id = 'coop-cap';
  cap.setAttribute('role', 'status');
  cap.setAttribute('aria-live', 'polite');
  cap.innerHTML = '<span class="cc-txt"></span><span class="cc-act"></span>';
  const capTxt = cap.querySelector('.cc-txt'), capAct = cap.querySelector('.cc-act');

  let cheatBadge = null;   // made on first use
  const CHEAT_SHORT = ['God mode', 'All weapons', 'Ammo', 'Bullet time', 'Noclip'];
  let lastBadge = '';
  function drawCheats() {
    const m = M(), g = m?._rn_gamestate_addr ? (m._rn_gamestate_addr() >>> 2) : 0;
    const on = !!g && m.HEAPU32[g + 3] === 3 ? CHEAT_SHORT.filter((_, i) => st.effectiveCheats >> i & 1) : [];   // mode 3 = in a level
    const text = on.length ? `Cheats: ${on.join(' · ')}` : '';
    if (text === lastBadge) return;
    lastBadge = text;
    if (!cheatBadge) {
      cheatBadge = document.createElement('div');
      cheatBadge.id = 'coop-cheats';
      cheatBadge.setAttribute('role', 'status');
      document.body.appendChild(cheatBadge);
    }
    cheatBadge.textContent = text;
    cheatBadge.toggleAttribute('data-show', !!text);
  }

  const hpBar = document.createElement('div');
  hpBar.id = 'coop-hp';
  const SIL_PATH = 'M14 2C11.6 2 10.4 3.6 10.6 6.2L10.9 8.6C10.9 9.5 11.4 10.3 12 10.8L12 12L7.4 13.4C5.7 14 4.8 15.6 4.5 17.8L3.4 29.2C3.3 30.8 4.4 31.6 5.6 31.4L6.8 25.4L6.2 40.5L9.2 40.5L9.4 56.5C9.4 57.5 10.2 58 11.4 58L12.9 58L13.6 41.2L14.4 41.2L15.1 58L16.6 58C17.8 58 18.6 57.5 18.6 56.5L18.8 40.5L21.8 40.5L21.2 25.4L22.4 31.4C23.6 31.6 24.7 30.8 24.6 29.2L23.5 17.8C23.2 15.6 22.3 14 20.6 13.4L16 12L16 10.8C16.6 10.3 17.1 9.5 17.1 8.6L17.4 6.2C17.6 3.6 16.4 2 14 2Z';
  hpBar.innerHTML = `<svg class="ch-sil" viewBox="0 0 28 60" aria-hidden="true"><defs><clipPath id="mp-coop-sil"><path d="${SIL_PATH}"/></clipPath></defs><path d="${SIL_PATH}" fill="rgba(154,160,156,0.54)"/><rect class="ch-pain" x="0" y="60" width="28" height="0" fill="rgba(162,26,18,0.92)" clip-path="url(#mp-coop-sil)"/><path d="${SIL_PATH}" fill="none" stroke="#0d0e0d" stroke-width="1.4" stroke-linejoin="round"/></svg><span class="ch-col"><span class="ch-lbl">PARTNER</span><span class="ch-bar"><i class="ch-fill"></i></span></span>`;
  const hpLbl = hpBar.querySelector('.ch-lbl'), hpFill = hpBar.querySelector('.ch-fill'), hpPain = hpBar.querySelector('.ch-pain');

  const pill = document.createElement('div');
  pill.id = 'coop-pill';
  pill.innerHTML = '<span class="cp-ttl"></span><span class="cp-code"></span><span class="cp-st"></span>' +
    '<button type="button" class="cp-inv"></button>' +
    '<button type="button" class="cp-ready" style="display:none"></button>' +
    '<button type="button" class="cp-kick" style="display:none">KICK</button>' +
    '<button type="button" class="cp-leave"></button>' +
    '<span class="cp-hint" style="display:none"><span class="cp-hint-t"></span><button type="button" class="cp-start" style="display:none">PLAY CH. 1</button></span>';
  const pillTtl = pill.querySelector('.cp-ttl'), pillCode = pill.querySelector('.cp-code'), pillSt = pill.querySelector('.cp-st'), pillBtn = pill.querySelector('.cp-inv');
  const pillReady = pill.querySelector('.cp-ready'), pillKick = pill.querySelector('.cp-kick'), pillLeave = pill.querySelector('.cp-leave');
  const pillHint = pill.querySelector('.cp-hint'), pillHintT = pill.querySelector('.cp-hint-t'), pillStart = pill.querySelector('.cp-start');

  // Created after pill (divs[3]) so VM harnesses expecting divs[0..2] = cap, hpBar, pill keep exact indices.
  const lobbyEl = document.createElement('div');
  lobbyEl.id = 'coop-lobby';
  lobbyEl.innerHTML = '<div class="cl-head"><span class="cl-new">NEW</span><span class="cl-ttl">CO-OP AVAILABLE</span><span class="cl-cnt">0 OPEN</span>' +
    '<span class="cl-hact"><button type="button" class="cl-ref" aria-label="Refresh open games" title="Refresh">&#x21bb;</button>' +
    '<button type="button" class="cl-tog" aria-label="Minimize co-op panel" title="Minimize">&#x2212;</button></span>' +
    '<span class="cl-sub"></span></div>' +
    '<div class="cl-empty-act"><button type="button" class="cl-host-inline">OPEN CO-OP</button><button type="button" class="cl-code-btn">JOIN CODE</button></div>' +
    '<div class="cl-body" style="display:none"><div class="cl-list"></div>' +
    '<div class="cl-foot"><button type="button" class="cl-quick">QUICK JOIN</button><button type="button" class="cl-host">OPEN CO-OP</button>' +
    '<button type="button" class="cl-code-btn">CODE</button></div></div>';
  const lobbyCnt = lobbyEl.querySelector('.cl-cnt'), lobbySub = lobbyEl.querySelector('.cl-sub');
  const lobbyEmptyAct = lobbyEl.querySelector('.cl-empty-act');
  const lobbyRef = lobbyEl.querySelector('.cl-ref'), lobbyTog = lobbyEl.querySelector('.cl-tog');
  const lobbyBody = lobbyEl.querySelector('.cl-body'), lobbyList = lobbyEl.querySelector('.cl-list');

  const wpRoot = document.createElement('aside');
  wpRoot.id = 'coop-wp';
  wpRoot.innerHTML = '<div class="cw-m"><span class="cw-lbl"></span><span class="cw-bar"><i class="cw-fill"></i></span><i class="cw-arrow"></i></div>';
  const wpM = wpRoot.querySelector('.cw-m'), wpLbl = wpRoot.querySelector('.cw-lbl');
  const wpFill = wpRoot.querySelector('.cw-fill'), wpArrow = wpRoot.querySelector('.cw-arrow');

  let pillFeedbackUntil = 0, pillFeedbackText = '', pillFeedbackTimer = 0;
  let lastPillShow = null, lastPillWait = null, lastPillTtl = null, lastPillCode = '', lastPillSt = '', lastPillBtn = '';
  let lastPillReadyShow = null, lastPillReadyTxt = '', lastPillReadyOn = null, lastPillKickShow = null, lastPillLeaveTxt = '';
  let wasLobbyVisible = false, lobbyAnswered = false, lobbyCollapsed = false, lastLobbyShow = null, lastLobbySig = '';
  let lastPillHint = null;
  let lastHpFill = '', lastPainH = -1, lastHpLbl = '', lastHpLow = null, lastHpDowned = null, lastHpShow = null;
  let lastWpDisplay = '', lastWpOpacity = '', lastWpTransform = '', lastWpClass = '', lastWpArrow = '', lastWpFill = '', lastWpLbl = '';
  let wpRaf = 0, cachedCanvasEl = null, cachedCanvasRect = null, rectObserver = null;

  const escHtml = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function setPillFeedback(txt) {
    pillFeedbackText = txt;
    pillFeedbackUntil = performance.now() + 1800;
    clearTimeout(pillFeedbackTimer);
    pillFeedbackTimer = setTimeout(() => { pillFeedbackUntil = 0; pillFeedbackText = ''; drawPill(); }, 1850);
    drawPill();
  }
  function wireOverlayIsolation(el) {
    for (const ev of ['pointerdown', 'mousedown', 'touchstart']) {
      el.addEventListener(ev, e => { e.stopPropagation(); }, ev === 'touchstart' ? { passive: true } : false);
    }
  }
  wireOverlayIsolation(pill);
  pill.addEventListener('click', e => { e.stopPropagation(); });
  for (const btn of [pillBtn, pillReady, pillKick, pillLeave, pillStart]) {
    btn.addEventListener('pointerdown', e => { e.stopPropagation(); });
    btn.addEventListener('touchstart', e => { e.stopPropagation(); }, { passive: true });
  }
  pillBtn.addEventListener('click', async e => {
    e.stopPropagation();
    if (!room) return;
    const href = inviteHref();
    try {
      const nav = typeof navigator !== 'undefined' ? navigator : null;
      if (isMobile && typeof nav?.share === 'function') {
        try {
          await nav.share({ title: `Max Payne Co-op (${room})`, url: href });
          setPillFeedback('SHARED');
          return;
        } catch (err) {
          if (err?.name === 'AbortError') return;
        }
      }
      if (nav?.clipboard?.writeText) {
        try {
          await nav.clipboard.writeText(href);
          setPillFeedback('COPIED');
          return;
        } catch {}
      }
      triggerInvite();
    } finally {
      pillBtn.blur?.();
      document.getElementById('screen')?.focus?.();
    }
  });
  pillReady.addEventListener('click', e => {
    e.stopPropagation();
    if (st.role === 'client' && st.connected) st.setReady(!st.localReady);
    pillReady.blur?.();
    document.getElementById('screen')?.focus?.();
  });
  pillKick.addEventListener('click', e => {
    e.stopPropagation();
    kickPartner();
    pillKick.blur?.();
    document.getElementById('screen')?.focus?.();
  });
  pillStart.addEventListener('click', e => {
    e.stopPropagation();
    if (st.role !== 'client') jumpChapter('part1_level1');
    pillStart.blur?.();
    document.getElementById('screen')?.focus?.();
  });
  pillLeave.addEventListener('click', e => {
    e.stopPropagation();
    leaveRoom();
    pillLeave.blur?.();
    document.getElementById('screen')?.focus?.();
  });

  wireOverlayIsolation(lobbyEl);
  const scheduleHoverSpec = e => {
    const row = e.target?.closest?.('.cl-row');
    const lv = validLevel(row?.getAttribute?.('data-level') || row?.dataset?.level || '');
    if (!lv || lv === lastSpecLevel) return;
    if (hoverSpecTimer && hoverSpecLevel === lv) return;
    clearTimeout(hoverSpecTimer);
    hoverSpecLevel = lv;
    hoverSpecTimer = setTimeout(() => {
      hoverSpecTimer = 0;
      hoverSpecLevel = '';
      maybeSpeculativePrefetch(lv);
    }, 150);
  };
  lobbyList.addEventListener('mouseover', scheduleHoverSpec);
  lobbyList.addEventListener('focusin', scheduleHoverSpec);
  lobbyList.addEventListener('mouseleave', () => {
    if (hoverSpecTimer) { clearTimeout(hoverSpecTimer); hoverSpecTimer = 0; }
    hoverSpecLevel = '';
  });
  lobbyEl.addEventListener('click', e => {
    e.stopPropagation();
    const btn = e.target?.closest?.('button');
    if (!btn) return;
    if (btn.classList.contains('cl-join')) {
      const rm = btn.getAttribute?.('data-room') || btn.dataset?.room || '';
      if (rm) joinRoom(rm);
    } else if (btn.classList.contains('cl-quick')) {
      quickJoin();
    } else if (btn.classList.contains('cl-host') || btn.classList.contains('cl-host-inline')) {
      openRoom();
    } else if (btn.classList.contains('cl-code-btn')) {
      openCodeBar();
      btn.blur?.();
      return; // the code bar keeps focus on its input
    } else if (btn.classList.contains('cl-ref')) {
      refreshLobbies(false);
    } else if (btn.classList.contains('cl-tog')) {
      lobbyCollapsed = !lobbyCollapsed;
      drawLobby();
    }
    btn.blur?.();
    document.getElementById('screen')?.focus?.();
  });

  for (const t of ['keydown', 'keyup', 'keypress']) cap.addEventListener(t, e => {
    if (!captionInteractive) return;
    e.stopPropagation();
    if (t === 'keydown' && e.key === 'Escape') hideCaption();
  });

  function hideCaption() {
    clearTimeout(captionTimer); captionTimer = 0;
    const wasInteractive = captionInteractive;
    captionInteractive = false;
    cap.removeAttribute('data-show');
    cap.removeAttribute('data-interactive');
    cap.classList.remove('danger');
    capAct.innerHTML = '';
    if (wasInteractive) document.getElementById('screen')?.focus?.();
  }
  function inGameMenu() {
    const m = M(), g = m?._rn_gamestate_addr ? (m._rn_gamestate_addr() >>> 2) : 0;
    return !!g && m.HEAPU32[g + 3] === 1;
  }
  function showCaption(text, ms = 3200, danger = false, allowInMenu = false) {
    if (captionInteractive && !danger) return;
    if (inGameMenu() && !allowInMenu && !danger) return; // avoid redundant web toasts while inside the native menu
    if (captionInteractive && danger) hideCaption();
    clearTimeout(captionTimer);
    capTxt.textContent = text;
    capAct.innerHTML = '';
    cap.classList.toggle('danger', !!danger);
    cap.removeAttribute('data-interactive');
    cap.setAttribute('data-show', '');
    captionTimer = setTimeout(() => { if (!captionInteractive) hideCaption(); }, ms);
  }
  function inviteHref() {
    const inv = new URL(location.pathname, location.origin);
    inv.searchParams.set('coop', room);
    if (wsBaseParam) inv.searchParams.set('coop_ws', wsBaseParam);
    return inv.href;
  }
  async function triggerInvite() {
    if (!room) return;
    const href = inviteHref();
    const nav = typeof navigator !== 'undefined' ? navigator : null;
    if (!isMobile && nav?.clipboard?.writeText) {
      try {
        await nav.clipboard.writeText(href);
        showCaption(`INVITE COPIED · ${room}`, 3200, false, true);
        return;
      } catch { /* Safari async gesture restriction: fall through to 1-tap caption bar */ }
    }
    clearTimeout(captionTimer);
    captionInteractive = true;
    cap.classList.remove('danger');
    capTxt.textContent = `GAME ${room}`;
    capAct.innerHTML = '<button type=button class=cc-copy>Copy Link</button>' +
      (typeof nav?.share === 'function' ? '<button type=button class=cc-share>Share</button>' : '') +
      '<button type=button class=cc-x aria-label="Close">×</button>';
    cap.setAttribute('data-interactive', '');
    cap.setAttribute('data-show', '');
    capAct.querySelector('.cc-copy').onclick = async () => {
      try { await nav.clipboard.writeText(href); hideCaption(); showCaption(`INVITE COPIED · ${room}`, 3200, false, true); }
      catch { hideCaption(); showCaption(`GAME ${room}`, 6000, false, true); }
    };
    const sh = capAct.querySelector('.cc-share');
    if (sh) sh.onclick = async () => {
      try { await nav.share({ title: `Max Payne Co-op (${room})`, url: href }); hideCaption(); showCaption('INVITE SENT', 3200, false, true); }
      catch { hideCaption(); }
    };
    capAct.querySelector('.cc-x').onclick = hideCaption;
  }
  function openCodeBar() {
    clearTimeout(captionTimer);
    captionInteractive = true;
    cap.classList.remove('danger');
    capTxt.textContent = 'JOIN GAME';
    capAct.innerHTML = '<form style="display:flex;gap:6px;align-items:center">' +
      '<input name=code maxlength=256 autocomplete=off autocapitalize=characters spellcheck=false placeholder="GAME CODE OR LINK" aria-label="Game code">' +
      '<button type=submit>Join</button><button type=button class=cc-x aria-label="Close">×</button></form>';
    cap.setAttribute('data-interactive', '');
    cap.setAttribute('data-show', '');
    const inp = capAct.querySelector('input');
    inp.onpaste = e => {
      const raw = e.clipboardData?.getData('text') || '';
      const c = cleanRoomCode(raw);
      if (c) {
        e.preventDefault();
        inp.value = c;
        if (/[?&]coop=/i.test(raw)) { hideCaption(); joinRoom(c); }
      }
    };
    capAct.querySelector('form').onsubmit = e => {
      e.preventDefault();
      const c = cleanRoomCode(inp.value);
      if (c) { hideCaption(); joinRoom(c); } else inp.focus();
    };
    capAct.querySelector('.cc-x').onclick = hideCaption;
    setTimeout(() => inp.focus(), 20);
  }

  function isBootVisible() {
    const bootEl = typeof document.getElementById === 'function' ? document.getElementById('boot') : null;
    return !!(bootEl && bootEl.style && bootEl.style.display !== 'none' &&
      typeof bootEl.getBoundingClientRect === 'function' && bootEl.getBoundingClientRect().height > 0);
  }

  function drawPill() {
    const bootVis = isBootVisible();
    const show = !!room && st.linkState !== LINK_STATE.OFF && inGameMenu() && !bootVis;
    if (!show) {
      if (lastPillShow !== false) { pill.removeAttribute('data-show'); lastPillShow = false; }
      return;
    }
    let pSt;
    if (st.linkState === LINK_STATE.CONNECTING) pSt = 'LINKING';
    else if (!st.connected) pSt = st.role === 'client' ? 'HOST LEFT' : '1/2 OPEN';
    else if (st.linkState === LINK_STATE.FOLLOW_PENDING || st.linkState === LINK_STATE.FOLLOW_INFLIGHT) pSt = 'SYNCING';
    else if (st.linkState === LINK_STATE.SYNCING && (st.engineState === 3 || (!inGameMenu() && (st.peerLevel || st.level)))) pSt = 'SYNCING';
    else pSt = (st.role === 'host' ? st.peerReady : st.localReady) ? '2/2 READY' : '2/2';
    const isWait = !st.connected;
    if (lastPillWait !== isWait) { pill.classList.toggle('wait', isWait); lastPillWait = isWait; }
    // The title: where this game is. In a chapter its part and chapter; a client at the menu follows the host's; otherwise the host still has to pick one.
    const ttlLv = currentLiveLevel() || (st.role === 'client' ? validLevel(st.peerLevel) : '');
    const ttl = ttlLv ? chapterFull(ttlLv) : st.role === 'client' ? 'WAITING FOR THE HOST' : 'PICK A CHAPTER';
    if (lastPillTtl !== ttl) { pillTtl.textContent = ttl; lastPillTtl = ttl; }
    if (lastPillCode !== room) { pillCode.textContent = room; lastPillCode = room; }
    if (lastPillSt !== pSt) { pillSt.textContent = pSt; lastPillSt = pSt; }
    const nav = typeof navigator !== 'undefined' ? navigator : null;
    const baseBtn = (isMobile && typeof nav?.share === 'function') ? 'SHARE' : 'INVITE';
    const btnTxt = (pillFeedbackText && performance.now() < pillFeedbackUntil) ? pillFeedbackText : baseBtn;
    if (lastPillBtn !== btnTxt) { pillBtn.textContent = btnTxt; lastPillBtn = btnTxt; }

    const showReady = st.role === 'client' && st.connected && !currentLiveLevel();
    const readyTxt = st.localReady ? 'UNREADY' : 'READY';
    if (lastPillReadyShow !== showReady) { pillReady.style.display = showReady ? '' : 'none'; lastPillReadyShow = showReady; }
    if (showReady && lastPillReadyTxt !== readyTxt) { pillReady.textContent = readyTxt; lastPillReadyTxt = readyTxt; }
    if (lastPillReadyOn !== !!st.localReady) { pillReady.classList.toggle('on', !!st.localReady); lastPillReadyOn = !!st.localReady; }

    const showKick = st.role === 'host' && st.connected;
    if (lastPillKickShow !== showKick) { pillKick.style.display = showKick ? '' : 'none'; lastPillKickShow = showKick; }

    const leaveTxt = st.role === 'host' ? 'END' : 'LEAVE';
    if (lastPillLeaveTxt !== leaveTxt) { pillLeave.textContent = leaveTxt; lastPillLeaveTxt = leaveTxt; }

    // Guidance row: only on the main menu before any chapter runs; the pause menu inside a chapter stays clean.
    let hint = '', hintStart = false;
    if (!currentLiveLevel() && st.linkState !== LINK_STATE.CONNECTING) {
      if (st.role === 'host') {
        hint = st.connected
          ? (st.peerReady ? 'Partner ready · pick Chapters or New Game' : 'Partner joined · waiting for Ready')
          : 'Send code to partner · pick Chapters or New Game';
        hintStart = !st.connected || !!st.peerReady;
      } else if (st.role === 'client' && st.connected) {
        hint = 'Connected · mark Ready or pick a chapter to suggest';
      }
    }
    const hintSig = `${hint}|${hintStart ? 1 : 0}`;
    if (lastPillHint !== hintSig) {
      lastPillHint = hintSig;
      pillHint.style.display = hint ? '' : 'none';
      pillHintT.textContent = hint;
      pillStart.style.display = hintStart ? '' : 'none';
    }

    if (lastPillShow !== true) { pill.setAttribute('data-show', ''); lastPillShow = true; }
  }

  function drawLobby() {
    updateMenuEnteredAt();
    const bootVis = isBootVisible();
    const show = !room && st.linkState === LINK_STATE.OFF && inGameMenu() && !bootVis;
    if (!show) {
      wasLobbyVisible = false;
      if (lastLobbyShow !== false) { lobbyEl.removeAttribute('data-show'); lastLobbyShow = false; }
      return;
    }
    const now = performance.now();
    const hidden = typeof document !== 'undefined' && !!document.hidden;
    const shouldPoll = typeof fetch === 'function' && !hidden && (!wasLobbyVisible || now - lastLobbyFetchMs >= 4000);
    wasLobbyVisible = true;
    if (shouldPoll) {
      refreshLobbies(false, { background: true });
    }

    if (!lobbyFetchInflight && lastLobbyFetchMs > 0) lobbyAnswered = true;   // the first answer (or failure) ends the "looking" line
    const list = st.lobbies.slice(0, MB_MAX_LOBBIES);
    const hasGames = list.length > 0;
    const collapsed = lobbyCollapsed;
    const sig = `${hasGames ? 1 : 0}|${collapsed ? 1 : 0}|${lobbyAnswered ? 1 : 0}|${list.map(x => `${x.room}:${x.level || ''}:${x.inGame ? 1 : 0}:${x.shareCheats ? 1 : 0}`).join(';')}`;
    if (sig !== lastLobbySig) {
      lastLobbySig = sig;
      lobbyEl.classList.toggle('has-games', hasGames);
      lobbyEl.classList.toggle('collapsed', collapsed);
      lobbyCnt.textContent = hasGames ? `${list.length} OPEN` : '0 OPEN';
      lobbySub.textContent = hasGames ? 'Open public games · jump in' : lobbyAnswered ? 'No open games · open yours' : 'Looking for open games…';
      lobbyEmptyAct.style.display = (!hasGames && !collapsed) ? '' : 'none';
      lobbyRef.style.display = collapsed ? 'none' : '';
      lobbyTog.textContent = collapsed ? '+' : '−';
      lobbyTog.setAttribute('aria-label', collapsed ? 'Expand co-op panel' : 'Minimize co-op panel');
      lobbyTog.setAttribute('title', collapsed ? 'Expand' : 'Minimize');
      lobbyBody.style.display = (hasGames && !collapsed) ? '' : 'none';
      if (hasGames && !collapsed) {
        lobbyList.innerHTML = list.map(item => {
          const ch = item.level ? chapterFull(item.level) : 'NO CHAPTER YET';
          const meta = (item.inGame ? 'PLAYING' : 'IN MENU') + (item.shareCheats ? ' · CHEATS' : '');
          return `<div class="cl-row${item.inGame ? ' live' : ''}" data-level="${escHtml(item.level || '')}"><span class="cl-info"><span class="cl-ch">${escHtml(ch)}</span><span class="cl-meta">${escHtml(meta)}</span></span><button type="button" class="cl-join" data-room="${escHtml(item.room)}" aria-label="Join ${escHtml(ch)}">JOIN</button></div>`;
        }).join('');
      } else {
        lobbyList.innerHTML = '';
      }
    }
    if (lastLobbyShow !== true) { lobbyEl.setAttribute('data-show', ''); lastLobbyShow = true; }
    maybeSpeculativePrefetch();
  }

  function draw() {
    prevMenuVis = inGameMenu();
    drawCheats();
    if (!room) {
      if (lastHpShow !== false) { hpBar.removeAttribute('data-show'); lastHpShow = false; }
      drawPill();
      drawLobby();
      syncWpLoop();
      return;
    }
    transition('REFRESH');
    drawPill();
    drawLobby();
    const active = st.linkState === LINK_STATE.ACTIVE;
    const maxHp = playerMaxHp(st.peerDifficulty >= 0 ? st.peerDifficulty : st.localDifficulty);
    st.peerMaxHp = Math.round(maxHp);
    const hp = active && st.peerPos ? Math.max(0, Math.round(st.peerHp)) : 0;
    const pct = maxHp > 0 ? Math.round(Math.max(0, Math.min(1, hp / maxHp)) * 100) : 0;

    const localDown = active && (st.localFlags & 16) !== 0;
    const peerDown = active && (st.peerFlags & 16) !== 0;
    // Keep #coop-hp strictly showing Partner's health & silhouette (never hijacked by localDown).
    const fillXform = `scaleX(${peerDown ? 1 : pct / 100})`;
    if (lastHpFill !== fillXform) { hpFill.style.transform = fillXform; lastHpFill = fillXform; }
    if (hpPain?.setAttribute) {
      const painH = peerDown ? 60 : Math.round(((100 - pct) / 100) * 60);
      if (lastPainH !== painH) {
        hpPain.setAttribute('y', String(60 - painH));
        hpPain.setAttribute('height', String(painH));
        lastPainH = painH;
      }
    }
    const wantLbl = peerDown ? 'PARTNER DOWN · HOLD USE' : 'PARTNER';
    if (lastHpLbl !== wantLbl) { hpLbl.textContent = wantLbl; lastHpLbl = wantLbl; }
    if (peerDown && !wasPeerDown) {
      showCaption('PARTNER DOWN · HOLD USE NEXT TO THEM', 4000, true);
      hpBar.classList.add('flash');
      setTimeout(() => hpBar.classList.remove('flash'), 200);
    }
    wasPeerDown = peerDown;
    const wantLow = !peerDown && pct > 0 && pct <= 35;
    if (lastHpLow !== wantLow) { hpBar.classList.toggle('low', wantLow); lastHpLow = wantLow; }
    if (lastHpDowned !== peerDown) { hpBar.classList.toggle('downed', peerDown); lastHpDowned = peerDown; }
    const wantShow = active && !!st.peerPos;
    if (lastHpShow !== wantShow) { hpBar.toggleAttribute('data-show', wantShow); lastHpShow = wantShow; }

    // Show local downed respawn countdown in the crimson graphic-novel banner instead of overwriting Partner's silhouette.
    if (localDown) {
      downSince ||= performance.now();
      const left = Math.max(0, 30 - Math.floor((performance.now() - downSince) / 1000));
      if (!captionInteractive) {
        const downTxt = `DOWN · BACK UP IN ${left}S`;
        if (capTxt.textContent !== downTxt) capTxt.textContent = downTxt;
        if (!cap.classList.contains('danger')) cap.classList.add('danger');
        if (!cap.hasAttribute('data-show')) cap.setAttribute('data-show', '');
      }
    } else if (downSince) {
      downSince = 0;
      if (!captionInteractive && cap.classList.contains('danger')) hideCaption();
    }

    // Live 1s Idle Kick countdown caption on Client when warned.
    if (localAfkCountdownEnd > 0 && !captionInteractive) {
      const left = Math.ceil((localAfkCountdownEnd - performance.now()) / 1000);
      if (left > 0) {
        const afkTxt = `MOVE TO STAY · ${left}S`;
        if (capTxt.textContent !== afkTxt) capTxt.textContent = afkTxt;
        if (!cap.hasAttribute('data-show')) cap.setAttribute('data-show', '');
      } else {
        localAfkCountdownEnd = 0;
      }
    }
  }

  function refreshCanvasRect() {
    const el = document.getElementById('screen');
    cachedCanvasEl = el || null;
    if (el && typeof el.getBoundingClientRect === 'function') {
      const r = el.getBoundingClientRect();
      if (r && r.width > 0 && r.height > 0) {
        cachedCanvasRect = { left: r.left, top: r.top, width: r.width, height: r.height };
        return;
      }
    }
    cachedCanvasRect = null;
  }
  function bindCanvasObserver() {
    const el = document.getElementById('screen');
    if (!el || (cachedCanvasEl === el && rectObserver)) return;
    if (rectObserver) { try { rectObserver.disconnect(); } catch {} rectObserver = null; }
    refreshCanvasRect();
    if (typeof ResizeObserver === 'function') {
      try {
        rectObserver = new ResizeObserver(() => refreshCanvasRect());
        rectObserver.observe(el);
      } catch { rectObserver = null; }
    }
  }

  // A point in the camera room's frame (host/coop.c cam_view) -> page pixels, clamped to the frame edge with the arrow angle
  // when it is off screen. Shared by the partner marker and web/hint.js; null without a 3D camera.
  function projectMarker(px, py, pz) {
    if (!readCam()) return null;
    const vcx = px * camV[0] + py * camV[4] + pz * camV[8] + camV[12];
    const vcy = px * camV[1] + py * camV[5] + pz * camV[9] + camV[13];
    const vcz = px * camV[2] + py * camV[6] + pz * camV[10] + camV[14];
    const vcw = px * camV[3] + py * camV[7] + pz * camV[11] + camV[15];
    const cx = vcx * camP[0] + vcy * camP[4] + vcz * camP[8] + vcw * camP[12];
    const cy = vcx * camP[1] + vcy * camP[5] + vcz * camP[9] + vcw * camP[13];
    const cw = vcx * camP[3] + vcy * camP[7] + vcz * camP[11] + vcw * camP[15];

    if (!cachedCanvasRect) refreshCanvasRect();
    const canvasEl = cachedCanvasEl;
    let rectL = 0, rectT = 0, rectW = 0, rectH = 0, vpL = 0, vpT = 0, vpW = 0, vpH = 0;
    const r = cachedCanvasRect;
    if (canvasEl && r && r.width > 0 && r.height > 0) {
      const bw = canvasEl.gameW || canvasEl.width || 0, bh = canvasEl.gameH || canvasEl.height || 0;
      if (bw > 0 && bh > 0) {
        const k = Math.min(r.width / bw, r.height / bh);
        rectW = bw * k; rectH = bh * k;
        rectL = r.left + (r.width - rectW) * 0.5;
        rectT = r.top + (r.height - rectH) * 0.5;
        if (camVp[2] > 0 && camVp[3] > 0) {
          vpL = rectL + camVp[0] * k; vpT = rectT + camVp[1] * k;
          vpW = camVp[2] * k; vpH = camVp[3] * k;
        }
      } else {
        rectL = r.left; rectT = r.top; rectW = r.width; rectH = r.height;
      }
    }
    if (!rectW || !rectH) { rectW = window.innerWidth || 1280; rectH = window.innerHeight || 720; }
    if (!vpW || !vpH) { vpL = rectL; vpT = rectT; vpW = rectW; vpH = rectH; }
    const margin = isMobile ? 42 : 28, padTop = isMobile ? 48 : 28, padBot = isMobile ? 96 : 28;
    const minX = rectL + Math.min(margin, rectW * 0.25), maxX = rectL + rectW - Math.min(margin, rectW * 0.25);
    const minY = rectT + Math.min(padTop, rectH * 0.25), maxY = rectT + rectH - Math.min(padBot, rectH * 0.25);
    const midX = (minX + maxX) * 0.5, midY = (minY + maxY) * 0.5;
    const halfW = Math.max(1, (maxX - minX) * 0.5), halfH = Math.max(1, (maxY - minY) * 0.5);

    let sx = midX, sy = midY, offscreen = false, angleDeg = 0;
    if (cw > 1e-4) {
      const ndcX = cx / cw, ndcY = cy / cw;
      sx = vpL + (ndcX * 0.5 + 0.5) * vpW;
      sy = vpT + (0.5 - ndcY * 0.5) * vpH;
      if (sx < minX || sx > maxX || sy < minY || sy > maxY) {
        offscreen = true;
        const dx = sx - midX, dy = sy - midY;
        const t = Math.min(Math.abs(dx) > 1e-6 ? halfW / Math.abs(dx) : Infinity, Math.abs(dy) > 1e-6 ? halfH / Math.abs(dy) : Infinity);
        sx = midX + dx * t; sy = midY + dy * t;
        angleDeg = Math.atan2(dy, dx) * (180 / Math.PI);
      }
    } else {
      offscreen = true;
      let dx = vcx * (camP[0] > 0 ? camP[0] : 1), dy = -vcy * (camP[5] > 0 ? camP[5] : 1);
      if (Math.hypot(dx, dy) < 1e-5) { dx = 0; dy = 1; }
      const t = Math.min(Math.abs(dx) > 1e-6 ? halfW / Math.abs(dx) : Infinity, Math.abs(dy) > 1e-6 ? halfH / Math.abs(dy) : Infinity);
      sx = midX + dx * t; sy = midY + dy * t;
      angleDeg = Math.atan2(dy, dx) * (180 / Math.PI);
    }

    return { sx, sy, offscreen, angleDeg, rectL, rectT, rectW, rectH };
  }

  function hideWaypoint() {
    st.waypoint.visible = false;
    st.waypoint.offscreen = false;
    st.waypoint.downed = false;
    if (lastWpDisplay !== 'none') { wpM.style.display = 'none'; lastWpDisplay = 'none'; }
  }

  function updateWaypoint() {
    if (!room || !st.connected || st.engineState !== 3) { hideWaypoint(); return; }
    if (!readCam()) { hideWaypoint(); return; }
    let px = 0, py = 0, pz = 0, distM = 0, hasPos = false;
    const m = M();
    if (typeof m?._rn_coop_hud_data === 'function') {
      if (readHudData() && hudOut.valid === 1) {
        px = hudPos[0]; py = hudPos[1]; pz = hudPos[2]; distM = hudOut.dist;
        hasPos = Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(pz);
      }
    } else if (st.peerPos && st.localPos) {
      px = st.peerPos[0]; py = st.peerPos[1]; pz = st.peerPos[2];
      distM = Math.hypot(px - st.localPos[0], py - st.localPos[1], pz - st.localPos[2]);
      hasPos = true;
    }
    if (!hasPos) { hideWaypoint(); return; }

    const pr = projectMarker(px, py + 1.85, pz);
    if (!pr) { hideWaypoint(); return; }
    // Anchor desktop partner HUD inside Max Payne's own 4:3 HUD space just right of the Bullet Time hourglass + painkiller icon
    // so it NEVER collides with Max's silhouette on 4:3, 16:10, 16:9, or ultrawide viewports.
    if (!isMobile && pr.rectW > 0 && pr.rectH > 0) {
      const innerW = Math.min(pr.rectW, pr.rectH * (4 / 3));
      const innerL = pr.rectL + (pr.rectW - innerW) * 0.5;
      const wantL = `${Math.round(innerL + innerW * 0.165)}px`;
      const wantB = `${Math.max(12, Math.round((window.innerHeight || pr.rectH) - (pr.rectT + pr.rectH)) + 12)}px`;
      if (hpBar.style.left !== wantL) hpBar.style.left = wantL;
      if (hpBar.style.bottom !== wantB) hpBar.style.bottom = wantB;
    }
    const { sx, sy, offscreen, angleDeg } = pr;

    const downed = (st.peerFlags & 16) !== 0;
    const distRound = Math.max(0, Math.round(distM));
    const maxHp = playerMaxHp(st.peerDifficulty >= 0 ? st.peerDifficulty : st.localDifficulty);
    const hpFrac = maxHp > 0 ? Math.max(0, Math.min(1, st.peerHp / maxHp)) : 0;

    // Hide close-range on-screen marker (< 4 m) when partner is healthy to keep the frame clean.
    if (!downed && !offscreen && distM < 4.0) {
      st.waypoint.visible = false;
      st.waypoint.offscreen = false;
      st.waypoint.distM = Math.round(distM * 10) / 10;
      st.waypoint.downed = false;
      if (lastWpDisplay !== 'none') { wpM.style.display = 'none'; lastWpDisplay = 'none'; }
      return;
    }

    st.waypoint.visible = true;
    st.waypoint.offscreen = offscreen;
    st.waypoint.x = Math.round(sx);
    st.waypoint.y = Math.round(sy);
    st.waypoint.distM = Math.round(distM * 10) / 10;
    st.waypoint.downed = downed;

    if (lastWpDisplay !== 'flex') { wpM.style.display = 'flex'; lastWpDisplay = 'flex'; }
    if (lastWpOpacity !== '1') { wpM.style.opacity = '1'; lastWpOpacity = '1'; }
    const wpXform = offscreen
      ? `translate3d(${sx.toFixed(1)}px,${sy.toFixed(1)}px,0) translate(-50%,-50%)`
      : `translate3d(${sx.toFixed(1)}px,${sy.toFixed(1)}px,0) translate(-50%,-100%)`;
    if (lastWpTransform !== wpXform) { wpM.style.transform = wpXform; lastWpTransform = wpXform; }
    const wpCls = 'cw-m' + (offscreen ? ' off' : '') + (downed ? ' downed' : '');
    if (lastWpClass !== wpCls) { wpM.className = wpCls; lastWpClass = wpCls; }
    const arrowXform = offscreen ? `rotate(${angleDeg.toFixed(1)}deg)` : '';
    if (lastWpArrow !== arrowXform) { wpArrow.style.transform = arrowXform; lastWpArrow = arrowXform; }
    const fillXform = `scaleX(${Math.round(hpFrac * 100) / 100})`;
    if (lastWpFill !== fillXform) { wpFill.style.transform = fillXform; lastWpFill = fillXform; }
    const lblTxt = downed ? `REVIVE · HOLD USE · ${distRound}M` : (distM > 10 ? `PARTNER · ${distRound}M` : 'PARTNER');
    if (lastWpLbl !== lblTxt) { wpLbl.textContent = lblTxt; lastWpLbl = lblTxt; }
  }

  function wpShouldRun() {
    return !!(room && st.connected && st.engineState === 3);
  }
  function syncWpLoop() {
    if (wpShouldRun()) {
      if (!wpRaf && typeof requestAnimationFrame === 'function') {
        wpRaf = requestAnimationFrame(wpLoop);
      }
    } else {
      if (wpRaf && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(wpRaf);
      }
      wpRaf = 0;
      hideWaypoint();
    }
  }
  function wpLoop() {
    wpRaf = 0;
    if (!wpShouldRun()) { hideWaypoint(); return; }
    updateWaypoint();
    if (wpShouldRun() && typeof requestAnimationFrame === 'function') {
      wpRaf = requestAnimationFrame(wpLoop);
    }
  }

  // Solo stuck hint (web/hint.js): the same projection, marker look and caption box as the partner marker, no second renderer.
  function hudMarker(cls) {
    const el = document.createElement('div');
    el.className = 'cw-m ' + cls;
    el.innerHTML = '<span class="cw-lbl"></span><i class="cw-arrow"></i>';
    wpRoot.appendChild(el);
    return { el, lbl: el.firstChild, arrow: el.lastChild, cls, key: '' };
  }
  function hudPlace(mk, pr, label) {
    if (!pr) { if (mk.key !== 'none') { mk.el.style.display = 'none'; mk.key = 'none'; } return; }
    const key = `${pr.sx.toFixed(1)},${pr.sy.toFixed(1)},${pr.offscreen ? pr.angleDeg.toFixed(1) : ''},${label}`;
    if (key === mk.key) return;
    mk.key = key;
    mk.el.style.display = 'flex';
    mk.el.className = `cw-m ${mk.cls}${pr.offscreen ? ' off' : ''}`;
    mk.el.style.transform = `translate3d(${pr.sx.toFixed(1)}px,${pr.sy.toFixed(1)}px,0) translate(-50%,${pr.offscreen ? '-50%' : '-100%'})`;
    mk.arrow.style.transform = pr.offscreen ? `rotate(${pr.angleDeg.toFixed(1)}deg)` : '';
    if (mk.lbl.textContent !== label) mk.lbl.textContent = label;
  }
  window.MPHud = {
    project: projectMarker, marker: hudMarker, place: hudPlace,
    caption: (text, ms) => showCaption(text, ms),
    uncaption: text => { if (!captionInteractive && capTxt.textContent === text) hideCaption(); },
    downed: () => st.linkState === LINK_STATE.ACTIVE && (st.localFlags & 16) !== 0,
  };

  const add = () => {
    document.body.appendChild(cap);
    document.body.appendChild(hpBar);
    document.body.appendChild(wpRoot);
    document.body.appendChild(pill);
    document.body.appendChild(lobbyEl);
    bindCanvasObserver();
    addEventListener?.('resize', refreshCanvasRect, { passive: true });
    if (typeof screen !== 'undefined') screen?.orientation?.addEventListener?.('change', refreshCanvasRect, { passive: true });
    draw();
    syncWpLoop();
  };
  document.body ? add() : addEventListener('DOMContentLoaded', add);
  if (room) connect();
})();
