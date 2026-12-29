// Touch controls for phones and tablets: the same keys and mouse a keyboard player uses (input.js), so the game code does
// not change. Pattern from nfsu2-web touch.ts (MIT): the stick appears where the left thumb lands, a tap on a menu is a
// click, every touch is ours (touch-action none). Layout from Max Payne Mobile: fire button that also aims, drag to look.
'use strict';
const TK = { W: 0x11, A: 0x1e, S: 0x1f, D: 0x20, R: 0x13, SPACE: 0x39, C: 0x2e, E: 0x12, TAB: 0x0f, Q: 0x10, LSHIFT: 0x2a, ESC: 0x01 };   // rea/map/input.md 2
const LOOK = 2.5;       // mouse counts per CSS px of drag: a phone is narrower than a mouse's reach
const STICK = 50, DEAD = 11, MIN_PRESS = 85;
// Touch FSM states (single writer: dispatchTouch).
const T_IDLE = 0;
const T_STICK = 1;
const T_LOOK = 2;
const T_BUTTON = 3;
const T_TAP = 4;

// Where an iPhone (or an iPad whose browser has no fullscreen) can add the page to the Home Screen: 'safari', 'other' (Chrome,
// Firefox, Edge...: their own Share), 'app' (an app's built-in browser: it cannot). '' = not iOS.
function iosBrowser(ua = navigator.userAgent, touches = navigator.maxTouchPoints) {
  if (!/iPhone|iPad|iPod/.test(ua) && !(/Macintosh/.test(ua) && touches > 1)) return '';
  if (/FBAN|FBAV|Instagram|TikTok|musical_ly|BytedanceWebview|Line\/|Twitter|Snapchat|Pinterest|LinkedInApp|MicroMessenger|GSA\//i.test(ua)) return 'app';
  if (/CriOS|FxiOS|EdgiOS|OPT\/|OPiOS|DuckDuckGo|Brave/.test(ua)) return 'other';
  return /Safari\//.test(ua) && /Version\//.test(ua) ? 'safari' : 'app';
}

function startTouch(input, canvas) {
  const forced = new URLSearchParams(location.search).has('touch');
  if (!forced && window.MP_DEVICE === 'desktop') return;
  for (const t of ['gesturestart', 'gesturechange']) document.addEventListener(t, e => e.preventDefault(), { passive: false });   // Safari ignores user-scalable=no
  const blockTouch = e => e.preventDefault();
  canvas.addEventListener('touchstart', blockTouch, { passive: false });   // no synthetic mouse, no pointer lock
  canvas.style.touchAction = 'none';

  // A current mobile shooter's HUD (CoD Mobile, Fortnite; OWNER chose "clúster compacto" 2026-11-20): six controls in view at
  // most (Epic's mobile guide), the primary ones packed in the bottom-right thumb zone, buttons 6 px apart around FIRE as one
  // cluster; a weapon card above it (prev, next, reload); pause, painkillers, save and the layout editor top left; the stick rests
  // bottom left and moves under the thumb. A touch up to 26 px off goes to the nearest button (near()).
  // The system is the launcher's: its tokens (web/boot.css :root), ink glass, one red.
  const css = document.createElement('style');
  css.textContent = `/* Hallmark · component: phone game HUD · genre: atmospheric · theme: the launcher's tokens (brand) · states: rest, pressed, focus, tray open, hidden in menus · redesign: full · v2.0.0
 * critique: one compact cluster in the thumb corner, a weapon card, a tray for the rare keys; no floating discs across the screen
 * waive 24b: #nub margin -22% centres a 44% disc, geometry, not spacing */
    #touch { --k0: 1; --k: calc(var(--k0) * var(--u, 1)); --hud-glass: color-mix(in srgb, var(--ink) 42%, transparent); --hud-line: color-mix(in srgb, var(--paper2) 50%, transparent);
             --hud-glyph: var(--paper2); --hud-fire: var(--red); --hud-fire-line: var(--red-label); --hud-shade: color-mix(in srgb, var(--ink) 65%, transparent);
             --hud-rest: .5;
             position: fixed; inset: 0; pointer-events: none; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; }
    #touch .b { position: absolute; pointer-events: auto; touch-action: none; display: grid; place-items: center; padding: 0; margin: 0; appearance: none;
                width: calc(var(--s) * var(--k)); height: calc(var(--s) * var(--k)); border-radius: 50%; color: var(--hud-glyph);
                border: 1.5px solid var(--hud-line); background: var(--hud-glass); -webkit-tap-highlight-color: transparent; opacity: var(--hud-rest);
                transition: transform 100ms var(--E-std), background-color 100ms linear, color 100ms linear, opacity 100ms linear; }
    #touch .b svg { width: 46%; height: 46%; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
    #touch .b:focus-visible { outline: 2px solid var(--hud-glyph); outline-offset: 3px; }
    #touch .b.on { opacity: .88; background: var(--hud-glyph); color: var(--ink); border-color: var(--hud-glyph); transform: scale(.94); }
    #touch .fire { opacity: .6; border: 1.5px solid var(--hud-fire-line); background: color-mix(in srgb, var(--hud-fire) 20%, transparent); }
    #touch .fire svg { width: 48%; height: 48%; stroke-width: 1.75; }
    #touch .fire.on { background: var(--hud-fire); color: var(--hud-glyph); border-color: var(--hud-fire-line); }
    #touch .bt { box-shadow: inset 0 0 0 2.5px var(--hud-glass), inset 0 0 0 4px var(--hud-line); }
    #touch .bar { position: absolute; pointer-events: none; display: flex; align-items: stretch; height: calc(var(--h) * var(--k));
                  border: 1.5px solid var(--hud-line); background: var(--hud-glass); color: var(--hud-glyph); opacity: var(--hud-rest);
                  transition: opacity 100ms linear; }
    #touch .bar.on, #touch .bar.open { opacity: .88; }
    #touch .bar .b { position: relative; width: calc(var(--h) * var(--k) - 3px); height: auto; border: 0; border-radius: 0; background: transparent; opacity: 1; }
    #touch .bar .b + .b { border-inline-start: 1px solid var(--hud-line); }
    #touch .bar .b.on { background: var(--hud-glyph); color: var(--ink); transform: none; }
    #touch .card { border-radius: calc(14px * var(--k)); overflow: hidden; }
    #touch .bar .b { width: calc(54px * var(--k)); }
    #touch .menu-bar { border-radius: calc(14px * var(--k)); overflow: hidden; }
    #touch #stick { --d: calc(${STICK * 2}px * var(--k) * var(--z, 1)); position: absolute; left: calc(28px + env(safe-area-inset-left, 0px)); bottom: calc(24px + env(safe-area-inset-bottom, 0px));
                    opacity: .26; pointer-events: none; will-change: transform; width: var(--d); height: var(--d); border-radius: 50%;
                    border: 1.5px solid var(--hud-line); background: var(--hud-glass); }
    #touch #nub { position: absolute; left: 50%; top: 50%; width: 44%; height: 44%; margin: -22%; border-radius: 50%; background: var(--hud-line);
                  border: 1.5px solid var(--hud-glyph); }
    #touch.menu .play, #touch.away > * { display: none; }
    #touch.edit { z-index: 40; pointer-events: auto; touch-action: none; background: color-mix(in srgb, var(--ink) 62%, transparent); }
    #touch.edit > .menu-bar { display: none; }
    #touch.edit > [data-id] { opacity: 1; outline: 2px dashed var(--hud-line); outline-offset: 3px; pointer-events: auto; }
    #touch.edit > [data-id] * { pointer-events: none; }
    #touch.edit > [data-id].sel { outline: 3px solid var(--red-label); }
    #touch > .tools { display: none; }
    #touch.edit > .tools { position: absolute; left: 50%; top: calc(8px + env(safe-area-inset-top, 0px)); transform: translateX(-50%); display: flex; gap: 8px; z-index: 2; }
    #touch .tools button { min-width: 56px; min-height: 52px; padding: 0 16px; border: 1.5px solid var(--hud-line); border-radius: 12px; background: var(--ink); color: var(--paper2);
                           font: 700 17px/1 var(--font); white-space: nowrap; touch-action: none; }
    #touch .tools .ok { background: var(--red); color: var(--on); }
    #touch .tools button:active { transform: scale(.97); }
    #touch.menu:not(.novel) .pause { display: none; }
    #touch.full .fs { display: none; }
    #touch .fs { opacity: 1; border-color: var(--hud-glyph); }
    #touch .snd.off { color: var(--red-label); }
    @media (max-height: 360px) { #touch { --k0: .92; } }
    @media (min-height: 600px) and (min-width: 600px) { #touch { --k0: 1.15; } }
    @media (prefers-reduced-motion: reduce) { #touch .b, #touch .bar { transition: none; } #touch .b.on { transform: none; } }`;
  document.head.append(css);
  const svg = d => `<svg viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
  const ICON = {     // drawn here, 24-unit grid, stroked in the glyph colour
    fire: '<circle cx="12" cy="12" r="6.5"/><path d="M12 1.5v5M12 17.5v5M1.5 12h5M17.5 12h5"/><circle cx="12" cy="12" r=".6" fill="currentColor"/>',
    time: '<path d="M6.5 3h11M6.5 21h11M7.5 3c0 5 9 5 9 9s-9 4-9 9M16.5 3c0 5-9 5-9 9s9 4 9 9"/><path d="M10 18.5h4"/>',
    jump: '<path d="M12 19.5V5M6 11l6-6 6 6"/>',
    crouch: '<path d="M12 4v11M6.5 10l5.5 5.5 5.5-5.5M5 20h14"/>',
    reload: '<path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3"/><path d="M19.5 3.5v4.2h-4.2"/>',
    // A hand: the glyph mobile games put on interact (OWNER 2026-11-20 did not find Use behind a door-arrow).
    use: '<path d="M9.5 13V4.5a1.5 1.5 0 0 1 3 0V11M12.5 10.5a1.5 1.5 0 0 1 3 0V12M15.5 11.5a1.5 1.5 0 0 1 3 0v3a6.5 6.5 0 0 1-6.5 6.5h-1a5 5 0 0 1-4-2L4 15.5a1.5 1.5 0 0 1 2.4-1.8L9.5 16"/>',
    pill: '<g transform="rotate(-40 12 12)"><rect x="2.5" y="8.5" width="19" height="7" rx="3.5"/><path d="M12 8.5H6a3.5 3.5 0 0 0 0 7h6z" fill="currentColor"/></g>',
    zoom: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.5 15.5l5 5M10.5 7.5v6M7.5 10.5h6"/>',
    save: '<path d="M7 3.5h10v17l-5-4-5 4z"/>',
    pause: '<path d="M9 5.5v13M15 5.5v13"/>',
    move: '<path d="M12 3v18M3 12h18M9 6l3-3 3 3M9 18l3 3 3-3M6 9l-3 3 3 3M18 9l3 3-3 3"/>',
    prev: '<path d="M14.5 6l-6 6 6 6"/>',
    next: '<path d="M9.5 6l6 6-6 6"/>',
    full: '<path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/>',
    soundOn: '<path d="M11 5L6 9H3v6h3l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/>',
    soundOff: '<path d="M11 5L6 9H3v6h3l5 4V5z"/><path d="M16 9l5 6M21 9l-5 6"/>',
  };
  const root = document.createElement('div');
  root.id = 'touch';
  root.innerHTML = '<div id="stick" class="play" data-id="stick"><div id="nub"></div></div>';
  root.addEventListener('touchstart', blockTouch, { passive: false });
  document.getElementById('menupad')?.addEventListener('touchstart', blockTouch, { passive: false });
  document.body.append(root);
  const stick = root.querySelector('#stick'), nub = root.querySelector('#nub');

  // The cluster: FIRE in the corner, four discs on one ring 6 px out from it (angle in degrees, 180 = straight left, 90 = up).
  // Every length scales with --k on short screens; the safe areas come on top.
  // What a thumb hits depends on the distance between centres, not on the size drawn (tools/thumbs.mjs), so the two are apart: small
  // discs, far enough from each other, and every touch near them goes to the nearest one (near()). 0.16 mm per CSS px on a phone.
  const FIRE = 72, SAT = 46, FX = 34 + FIRE / 2, FY = 26 + FIRE / 2, RING = 88;
  const px = n => `calc(${n.toFixed(1)}px * var(--k)`;
  const edge = (side, n) => `${side}: ${px(n)} + env(safe-area-inset-${side}, 0px))`;
  const ring = deg => { const a = deg * Math.PI / 180; return [['right', FX - RING * Math.cos(a) - SAT / 2], ['bottom', FY + RING * Math.sin(a) - SAT / 2]]; };
  const key = k => [() => input.key(k, true), () => input.key(k, false)];
  // Explicit touch FSM state: all pointer transitions, stick WASD, button release timers, menu tap cancellation,
  // wake lock, and UI mode sync live here and transition through dispatchTouch().
  const touch = {
    state: T_IDLE,
    pointers: new Map(),   // pointerId -> { state: T_STICK|T_LOOK|T_BUTTON|T_TAP, ... }
    stickId: null,         // pointerId currently owning T_STICK
    wasd: 0,               // active WASD bitmask for T_STICK
    upTimers: new Map(),   // button el -> { id, up } for MIN_PRESS delayed release
    tapGen: 0,             // generation counter for clean tap() cancellation
    tapActive: false,      // true while an async menu tap() is in flight
    tapBtnDown: false,     // true while tap() holds mouse button 0 down
    wakeLock: null,        // Screen Wake Lock sentinel
    modeTimer: 0,          // periodic menu/play HUD visibility sync timer
  };
  function syncTouchState() {
    if (touch.tapActive) { touch.state = T_TAP; return; }
    let next = T_IDLE;
    for (const rec of touch.pointers.values()) next = rec.state;
    touch.state = next;
  }
  const WASD = [[1, TK.W], [2, TK.S], [4, TK.A], [8, TK.D]];
  function setWasd(next) {
    const diff = next ^ touch.wasd;
    if (!diff) return;
    for (let i = 0; i < 4; i++) {
      const bit = WASD[i][0];
      if (diff & bit) input.key(WASD[i][1], !!(next & bit));
    }
    touch.wasd = next;
  }
  function updateStick(rec, e) {
    let dx = e.clientX - rec.ox, dy = e.clientY - rec.oy;
    const n = Math.hypot(dx, dy);
    const R = rec.r; if (n > R) { dx *= R / n; dy *= R / n; }
    nub.style.transform = `translate(${dx}px, ${dy}px)`;
    if (n < DEAD) return setWasd(0);
    const a = Math.atan2(dy, dx) / Math.PI * 8;     // eight ways: each key holds 3/8 of the circle
    setWasd((a > -7 && a < -1 ? 1 : 0) | (a > 1 && a < 7 ? 2 : 0) | (Math.abs(a) > 5 ? 4 : 0) | (Math.abs(a) < 3 ? 8 : 0));
  }
  function moveLook(rec, e) {
    input.move((e.clientX - rec.x) * LOOK, (e.clientY - rec.y) * LOOK);
    rec.x = e.clientX; rec.y = e.clientY;
  }
  // A tap on a menu is a click at that place: put the game's cursor there, as the mouse does (web/input.js), then click. Relative
  // counts landed up to 15 units off, a line above or below. Each step waits 2 real game frames (RN_PACE.shown, 120 ms cap).
  const gameFrames = (n = 2, maxMs = 120) => new Promise(r => {
    const pace = window.RN_PACE;
    if (!pace) { setTimeout(r, maxMs); return; }
    const target = pace.shown + n, t0 = performance.now();
    const poll = () => {
      if (pace.shown >= target || performance.now() - t0 >= maxMs) return r();
      requestAnimationFrame(poll);
    };
    requestAnimationFrame(poll);
  });
  function cancelTap() {
    touch.tapGen++;
    if (touch.tapBtnDown) { touch.tapBtnDown = false; input.button(0, false); }
    touch.tapActive = false;
    syncTouchState();
  }
  async function runTap(cx, cy) {
    cancelTap();
    const gen = touch.tapGen;
    touch.tapActive = true;
    syncTouchState();
    try {
      const r = canvas.getBoundingClientRect();
      const gw = (window.MP_LITE && canvas.gameW) || canvas.width;
      const gh = (window.MP_LITE && canvas.gameH) || canvas.height;
      if (!r.width || !r.height || !gw || !gh) return;
      const s = Math.min(r.width / gw, r.height / gh);
      const w = gw * s, h = gh * s;
      const portrait = r.height > r.width;       // object-position in the page: top when upright, centred when sideways
      const w43 = Math.min(w, h * 4 / 3);        // the 640x480 menus stay centered 4:3 on a wide buffer
      const x = (cx - r.left - (r.width - w43) / 2) / w43 * 640, y = (cy - r.top - (portrait ? 0 : (r.height - h) / 2)) / h * 480;
      input.cursor(x, y, true);            // true: the row of a menu line counts as the line (host/cheats.c finger_row)
      // In a menu (mode 1) host/cheats.c menu_bridge_tick() consumes ring[6..7] before 0x6313e0 hitTest on the same frame.
      if (input.mode() !== 1) {
        await gameFrames(2);
        if (gen !== touch.tapGen) return;
      }
      touch.tapBtnDown = true;
      input.button(0, true);
      await gameFrames(2);
      if (gen !== touch.tapGen) return;
      touch.tapBtnDown = false;
      input.button(0, false);
    } finally {
      if (gen === touch.tapGen) { touch.tapActive = false; syncTouchState(); }
    }
  }
  // Single-writer transition/dispatch helper for the touch FSM.
  function dispatchTouch(action, id, e, extra) {
    if (action === 'reset') {
      for (const pid of [...touch.pointers.keys()]) dispatchTouch('cancel', pid);
      for (const [el, t] of touch.upTimers) { clearTimeout(t.id); touch.upTimers.delete(el); t.up(); }
      cancelTap();
      return;
    }
    if (action === 'down') {
      switch (extra.state) {
        case T_STICK: {
          if (touch.stickId !== null) return;
          touch.stickId = id;
          const rec = { state: T_STICK, ox: e.clientX, oy: e.clientY };
          stick.style.transform = ''; const at = stick.getBoundingClientRect(); rec.r = at.width / 2 || STICK;
          stick.style.transform = `translate3d(${rec.ox - at.left - rec.r}px, ${rec.oy - at.top - rec.r}px, 0)`; stick.style.opacity = '.7';
          touch.pointers.set(id, rec);
          updateStick(rec, e);
          break;
        }
        case T_LOOK:
          touch.pointers.set(id, { state: T_LOOK, x: e.clientX, y: e.clientY });
          break;
        case T_BUTTON: {
          const btn = extra.btn;
          const pending = touch.upTimers.get(btn.el);
          if (pending) { clearTimeout(pending.id); touch.upTimers.delete(btn.el); }
          btn.el.classList.add('on');
          btn.el.closest('.bar')?.classList.add('on');
          btn?.down?.();
          touch.pointers.set(id, { state: T_BUTTON, btn, x: e.clientX, y: e.clientY, t0: performance.now() });
          break;
        }
        case T_TAP:
          touch.pointers.set(id, { state: T_TAP, kind: extra.kind, key: extra.key, sx: e.clientX, sy: e.clientY });
          break;
      }
      syncTouchState();
      return;
    }
    const rec = touch.pointers.get(id);
    if (!rec) return false;
    if (action === 'move') {
      switch (rec.state) {
        case T_STICK: updateStick(rec, e); break;
        case T_LOOK: moveLook(rec, e); break;
        case T_BUTTON: if (rec.btn.look) moveLook(rec, e); break;
        case T_TAP: break;
      }
      return true;
    }
    if (action === 'up' || action === 'cancel') {
      touch.pointers.delete(id);
      switch (rec.state) {
        case T_STICK:
          if (touch.stickId === id) { touch.stickId = null; setWasd(0); stick.style.opacity = ''; stick.style.transform = ''; nub.style.transform = ''; }
          break;
        case T_LOOK:
          break;
        case T_BUTTON: {
          const btn = rec.btn;
          // Another finger may still hold the same button: only release once the last pointer on it lifts.
          let stillHeld = false;
          for (const other of touch.pointers.values()) if (other.state === T_BUTTON && other.btn === btn) { stillHeld = true; break; }
          if (stillHeld) break;
          btn.el.classList.remove('on');
          const barEl = btn.el.closest('.bar');
          if (barEl && !barEl.querySelector('.b.on')) barEl.classList.remove('on');
          // The game reads keys once a frame and acts on the change: a very short tap must still span a game frame.
          if (btn.up) {
            const pending = touch.upTimers.get(btn.el);
            if (pending) { clearTimeout(pending.id); touch.upTimers.delete(btn.el); }
            const rem = action === 'cancel' ? 0 : Math.max(0, MIN_PRESS - (performance.now() - rec.t0));
            if (rem > 0) {
              const tid = setTimeout(() => { touch.upTimers.delete(btn.el); btn.up(); }, rem);
              touch.upTimers.set(btn.el, { id: tid, up: btn.up });
            } else {
              btn.up();
            }
          }
          btn.after?.();
          break;
        }
        case T_TAP:
          if (action === 'up') {
            if (rec.kind === 'novel') { input.key(rec.key, true); gameFrames(2).then(() => input.key(rec.key, false)); }
            else runTap(rec.sx, rec.sy);
          }
          break;
      }
      syncTouchState();
    }
  }
  // One control: a button that holds its key while the finger is down. look: dragging it also aims. after: runs on release.
  const btns = [];
  const make = (name, icon, cls, [down, up], look, after) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'b ' + cls; b.setAttribute('aria-label', name); b.innerHTML = svg(ICON[icon]);
    const btn = { el: b, id: icon, down, up, look, after }; btns.push(btn);
    b.addEventListener('pointerdown', e => {
      e.preventDefault(); try { b.setPointerCapture?.(e.pointerId); } catch {}
      learn(btn, e); dispatchTouch('down', e.pointerId, e, { state: T_BUTTON, btn });
    });
    return b;
  };
  const put = (b, s, pairs) => { b.dataset.id = b.className.includes('fire') ? 'fire' : b.getAttribute('aria-label'); b.style.cssText = `--s: ${s}px;` + pairs.map(([side, n]) => edge(side, n)).join(';'); root.append(b); };
  put(make('Fire', 'fire', 'fire play', [() => input.button(0, true), () => input.button(0, false)], true), FIRE, [['right', 24], ['bottom', 20]]);
  put(make('Bullet time', 'time', 'bt play', key(TK.LSHIFT), true), SAT, ring(200));
  put(make('Crouch', 'crouch', 'play', key(TK.C), true), SAT, ring(154));
  put(make('Jump', 'jump', 'play', key(TK.SPACE), true), SAT, ring(108));
  put(make('Use', 'use', 'play', key(TK.E), true), SAT, ring(62));

  // A strip of buttons in one frame: the weapon card, the pause bar.
  const bar = (cls, h, pos, items) => {
    const el = document.createElement('div');
    el.className = 'bar ' + cls; if (cls.startsWith('card')) el.dataset.id = 'card'; el.style.cssText = `--h: ${h}px;` + pos.map(([side, n]) => edge(side, n)).join(';');
    el.append(...items); root.append(el); return el;
  };
  // The weapon card sits on the cluster: previous and next (the mouse wheel), reload, zoom.
  // It carries no name or ammo: the game draws those itself, bottom right.
  const wheel = d => [() => input.wheel(d), null];
  // Sniper zoom in retail Max Payne reads the Use key (TK.E, 0x12; rea/map/input.md 292-316), NOT dead TK.Q.
  // Placing Zoom directly on the weapon card makes scoping 1-tap while keeping drag-to-aim active when held.
  bar('card play', 40, [['right', 14], ['bottom', FY + RING * Math.sin(108 * Math.PI / 180) + SAT / 2 + 22]],
    [make('Previous weapon', 'prev', '', wheel(120)), make('Next weapon', 'next', '', wheel(-120)), make('Reload', 'reload', '', key(TK.R)), make('Zoom', 'zoom', '', key(TK.E), true)]);
  // Always in view, one tap each: a fight needs the painkillers, and nobody found them behind a "more" button.
  const fsBtn = make('Full screen', 'full', 'fs', [() => {}, null], false, () => goFull());
  const sndBtn = make('Sound', 'soundOn', 'snd', [() => globalThis.MPAudio?.toggle(), null]);
  const syncSndBtn = s => {
    const on = s ? s.on : true;
    sndBtn.innerHTML = svg(on ? ICON.soundOn : ICON.soundOff);
    sndBtn.classList.toggle('off', !on);
    sndBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    sndBtn.setAttribute('aria-label', on ? 'Mute sound' : 'Unmute sound');
  };
  if (globalThis.MPAudio) MPAudio.onChange(syncSndBtn);
  put(make('Painkillers', 'pill', 'play', key(TK.TAB)), SAT, [['left', 28 + STICK - SAT / 2], ['bottom', 24 + STICK * 2 + 22]]);
  bar('menu-bar', 38, [['left', 14], ['top', 10]], [fsBtn, sndBtn, make('Pause', 'pause', 'pause', key(TK.ESC)),  make('Quick save', 'save', 'play', key(0x3f)), make('Move and resize the buttons', 'move', 'play', [() => {}, null], false, () => edit(true))]);

  // ---- the player's own layout: drag any control, - / + for the one touched last (none: all of them). Kept in this browser as an
  // offset in px from the control's corner and a scale, so it survives another screen size; place() keeps it on the screen.
  const HUD_KEY = 'mp-hud', items = [...root.children].filter(el => el.dataset.id), PAUSE = 0xc5;
  let hud = { u: 1, c: {} }, sel = null, drag = null, paused = false;
  try { const v = JSON.parse(localStorage.getItem(HUD_KEY)); if (v?.c && v.u >= .7 && v.u <= 1.6) hud = v; } catch { /* no storage: the default */ }
  const own = el => hud.c[el.dataset.id] ||= { x: 0, y: 0, s: 1 };
  function layout() {
    root.style.setProperty('--u', hud.u);
    for (const el of items) {
      const o = hud.c[el.dataset.id]; if (el === stick) el.style.setProperty('--z', o?.s || 1); else el.style.scale = o ? o.s : '';
      el.style.translate = o ? `${o.x}px ${o.y}px` : '';
      const r = el.getBoundingClientRect(); if (!r.width || touch.stickId !== null) continue;
      const dx = Math.max(0, 2 - r.left) - Math.max(0, r.right - innerWidth + 2), dy = Math.max(0, 2 - r.top) - Math.max(0, r.bottom - innerHeight + 2);
      if (dx || dy) el.style.translate = `${(o?.x || 0) + dx}px ${(o?.y || 0) + dy}px`;
    }
  }
  const pick = el => { sel = el; for (const x of items) x.classList.toggle('sel', x === el); };
  const press = d => { input.key(d, true); setTimeout(() => input.key(d, false), 120); };
  function edit(on) {
    if (on === root.classList.contains('edit')) return;
    dispatchTouch('reset'); drag = null; pick(null);
    root.classList.toggle('edit', on);
    if (on ? !window.__mpCoop?.room : paused) { press(PAUSE); paused = on; }   // the game's own pause; a co-op game cannot stop
    if (!on) try { localStorage.setItem(HUD_KEY, JSON.stringify(hud)); } catch { /* no storage: this visit only */ }
    if (on) for (const [b, k] of [[reset, 'hudReset'], [ok, 'hudDone']]) b.textContent = T(k);
    layout();
  }
  const resize = f => {
    const lim = (v, a, b) => Math.round(Math.min(b, Math.max(a, v)) * 100) / 100;
    if (sel) own(sel).s = lim(own(sel).s * f, .6, 2); else hud.u = lim(hud.u * f, .7, 1.6);
    layout();
  };
  const tools = document.createElement('div'); tools.className = 'tools'; root.append(tools);
  const tool = (text, name, fn, cls = '') => { const b = document.createElement('button'); b.type = 'button'; b.className = cls; b.textContent = text; if (name) b.setAttribute('aria-label', name);
    b.addEventListener('pointerdown', e => { e.preventDefault(); e.stopPropagation(); }); b.addEventListener('pointerup', e => { e.stopPropagation(); fn(); }); tools.append(b); return b; };
  tool('\u2212', 'Smaller', () => resize(1 / 1.1)); tool('+', 'Bigger', () => resize(1.1));
  const reset = tool('', '', () => { hud = { u: 1, c: {} }; pick(null); layout(); }), ok = tool('', '', () => edit(false), 'ok');
  root.addEventListener('pointerdown', e => {
    if (!root.classList.contains('edit') || e.target.closest('.tools')) return;
    e.preventDefault(); e.stopPropagation();
    const el = e.target.closest('[data-id]'); pick(el);
    if (el) { const o = own(el), m = /(-?[\d.]+)px (-?[\d.]+)px/.exec(el.style.translate); if (m) { o.x = +m[1]; o.y = +m[2]; }   // from where it is seen
      drag = { id: e.pointerId, o, x: e.clientX - o.x, y: e.clientY - o.y }; }
  }, true);
  addEventListener('pointermove', e => { if (drag?.id === e.pointerId) { drag.o.x = Math.round(e.clientX - drag.x); drag.o.y = Math.round(e.clientY - drag.y); layout(); } });
  for (const t of ['pointerup', 'pointercancel']) addEventListener(t, e => { if (drag?.id === e.pointerId) drag = null; });
  addEventListener('resize', () => requestAnimationFrame(layout));

  // ---- where this player's thumb really lands. A touch that misses every disc by up to SLOP goes to the nearest one, measured from
  // that button's own learned centre. After 60 presses one anonymous beacon says how far real thumbs land from the drawn centres.
  const SLOP = 26, aim = new Map(); let hits = 0, saved = 0, sent = false;
  function learn(btn, e, caught = false) {
    const r = btn.el.getBoundingClientRect(); if (!r.width) return;
    const a = aim.get(btn.id) || { x: 0, y: 0, n: 0 }, w = 1 / Math.min(12, ++a.n), lim = v => Math.max(-SLOP, Math.min(SLOP, v));
    a.x += (lim(e.clientX - r.left - r.width / 2) - a.x) * w; a.y += (lim(e.clientY - r.top - r.height / 2) - a.y) * w; aim.set(btn.id, a);
    hits++; if (caught) saved++;
    if (hits < 60 || sent) return;
    sent = true;
    const top = [...aim].sort((p, q) => q[1].n - p[1].n).slice(0, 6).map(([k, v]) => `${k}${Math.round(v.x)},${Math.round(v.y)}x${v.n}`).join(' ');
    window.MPCrash?.tap(`hud ${innerWidth}x${innerHeight} near${saved}/${hits} own${Object.keys(hud.c).length || hud.u !== 1 ? 1 : 0} ${top}`.slice(0, 118));
  }
  function near(e) {
    let best = null, gap = SLOP;
    for (const b of btns) {
      const r = b.el.getBoundingClientRect(); if (!r.width) continue;
      const a = aim.get(b.id), ox = a && a.n > 5 ? a.x : 0, oy = a && a.n > 5 ? a.y : 0, x = e.clientX - ox, y = e.clientY - oy;
      const g = b.el.closest('.bar') ? Math.hypot(Math.max(r.left - x, 0, x - r.right), Math.max(r.top - y, 0, y - r.bottom))
        : Math.hypot(x - r.left - r.width / 2, y - r.top - r.height / 2) - r.width / 2;
      if (g < gap) { gap = g; best = b; }
    }
    return best;
  }

  canvas.addEventListener('pointerdown', e => {
    if (e.pointerType !== 'touch' && !forced) return;
    try { canvas.setPointerCapture?.(e.pointerId); } catch {}
    const mode = input.mode();
    // Graphic novel: its cursor speed depends on the frame time (0x49b6d0), so a tap cannot aim at its small buttons. Its keys
    // do the same work: right half next page, left half previous; ESC stops, then leaves (rea/map/graphicnovel.md 3).
    if (mode === 2) {
      dispatchTouch('down', e.pointerId, e, { state: T_TAP, kind: 'novel', key: e.clientX < innerWidth / 2 ? TK.A : TK.D });
      return;
    }
    if (mode !== 3) {
      dispatchTouch('down', e.pointerId, e, { state: T_TAP, kind: 'menu' });
      return;
    }
    if (root.classList.contains('away')) return;
    const btn = near(e);
    if (btn) { learn(btn, e, true); dispatchTouch('down', e.pointerId, e, { state: T_BUTTON, btn }); return; }
    dispatchTouch('down', e.pointerId, e, { state: e.clientX < innerWidth / 2 ? T_STICK : T_LOOK });
  });
  addEventListener('pointermove', e => { if (dispatchTouch('move', e.pointerId, e)) e.preventDefault(); }, { passive: false });
  addEventListener('pointerup', e => dispatchTouch('up', e.pointerId, e));
  // A cancelled touch is the phone's own gesture: it lets go of what it held, and a cancelled tap is no click.
  addEventListener('pointercancel', e => dispatchTouch('cancel', e.pointerId, e));

  // Fullscreen and landscape where the browser allows it (an iPhone does not: Add to Home Screen, manifest.json).
  // The screen stays on while the game runs.
  // A touch grants the gesture when the finger lifts (pointerup), not on pointerdown, so it is asked there and on every touch
  // until it holds: a refused or abandoned fullscreen comes back with the next tap.
  const canFullscreen = typeof document.documentElement.requestFullscreen === 'function';
  const asApp = matchMedia('(display-mode: fullscreen), (display-mode: standalone)');
  const isFull = () => !!document.fullscreenElement || asApp.matches || navigator.standalone === true;
  let lastFsTry = 0;
  const FS_COOLDOWN = 1200;
  function requestFs() {
    if (!canFullscreen || document.fullscreenElement) return;
    lastFsTry = performance.now();
    document.documentElement.requestFullscreen({ navigationUI: 'hide' }).then(() => screen.orientation?.lock?.('landscape')).catch(() => {});
  }
  function onTouchFs(e) {
    if (e.pointerType !== 'touch' || forced || !canFullscreen || document.fullscreenElement) return;
    if (performance.now() - lastFsTry <= FS_COOLDOWN) return;
    requestFs();
  }
  if (canFullscreen) addEventListener('pointerup', onTouchFs, true);
  // The Full screen button (top left, hidden once full): where the browser allows it, one tap; an iPhone only goes full screen
  // from the Home Screen (Safari has no fullscreen for a page there), so the button opens a three-step guide to add it.
  const SHARE = svg('<path d="M12 3.5v11M7.5 8 12 3.5 16.5 8"/><path d="M8 11.5H5.5v9h13v-9H16"/>');
  const ADD = svg('<rect x="4" y="4" width="16" height="16" rx="3.5"/><path d="M12 8.5v7M8.5 12h7"/>');
  const ios = iosBrowser();
  const closeGuide = () => { guide.hidden = true; canvas.focus?.({ preventScroll: true }); };
  const steps = (ios === 'app' ? ['a1', 'a2', 'a3'] : ['g1', 'g2', 'g3']).map(k => `<li>${T(k).replace(/ \{(.)\}(\S*)/, (_, i, end) => `<span>&nbsp;${i === 's' ? SHARE : ADD}${end}</span>`)}</li>`).join('');
  const guide = MPStop.page('fsguide', 'gHead', `<p class="nt-l">${T(ios === 'app' ? 'aSub' : 'gSub')}</p><ol>${steps}</ol>`,
    [...ios === 'app' ? [['link', copyLink]] : [], ['stay', closeGuide]], T('gNote'), closeGuide);
  guide.hidden = true;
  const openGuide = () => MPStop.open(guide);
  function goFull() {
    if (canFullscreen) {
      if (document.fullscreenElement || performance.now() - lastFsTry < 100) return;
      requestFs();
    } else if (ios) openGuide();
  }
  const rotateEl = document.getElementById('rotate');
  if (rotateEl && canFullscreen) {
    rotateEl.insertAdjacentHTML('beforeend', `<div class="nt-a"><button type="button" data-act>${T('full')}</button></div>`);
    let lastRotTap = 0;
    const onRotateTap = () => {
      const now = performance.now();
      if (now - lastRotTap < 400) return;
      lastRotTap = now;
      goFull();
    };
    rotateEl.addEventListener('pointerup', onRotateTap);
    rotateEl.addEventListener('click', onRotateTap);
  } else if (rotateEl) {
    // No full screen means no landscape lock (iPhone): with the phone's own rotation lock on, this page had no way out.
    // One in three iPhone visits starts upright (2026-12-23..25). The picture then sits at the top and the controls under it (place()).
    rotateEl.insertAdjacentHTML('beforeend', `<div class="nt-a"><button type="button" data-act>${T('stay')}</button></div>`);
    rotateEl.querySelector('button').addEventListener('click', () => { document.documentElement.classList.add('upright'); canvas.focus?.({ preventScroll: true }); });
  }
  const syncFull = () => root.classList.toggle('full', isFull() || (!canFullscreen && !ios));   // no way to full screen here: no button
  document.addEventListener('fullscreenchange', syncFull);
  asApp.addEventListener('change', syncFull);
  syncFull();
  // The guide on its own: in the game's menu, after the loading screen, never over a level, and not for someone who came by an
  // invite link (the Home Screen game opens without the room). First visit, then one reminder three days later; the button always.
  const GUIDE_KEY = 'mp-fsguide', AGAIN = 3 * 86400e3;
  let autoGuide = !canFullscreen && !!ios && !isFull() && !forced && !new URLSearchParams(location.search).has('coop'), menuSince = 0;
  if (autoGuide) try {
    const [n, at] = (localStorage.getItem(GUIDE_KEY) || '0').split(',').map(Number);
    if (n >= 2 || (n === 1 && Date.now() - (at || 0) < AGAIN)) autoGuide = false;
  } catch {}
  const covered = () => ['boot', 'mpl'].some(id => document.getElementById(id)?.getClientRects().length) || !!document.querySelector('#coop-cap[data-interactive]');
  function guideTick(mode) {
    if (!autoGuide) return;
    if (mode !== 1 || covered() || window.__mpCoop?.room) { menuSince = 0; return; }
    menuSince ||= performance.now();
    if (performance.now() - menuSince < 1200) return;
    autoGuide = false;
    if (isFull() || !guide.hidden) return;
    try { localStorage.setItem(GUIDE_KEY, `${(parseInt(localStorage.getItem(GUIDE_KEY), 10) || 0) + 1},${Date.now()}`); } catch {}
    openGuide();
  }
  const wake = () => { if (document.visibilityState === 'visible' && !touch.wakeLock) navigator.wakeLock?.request('screen').then(l => { touch.wakeLock = l; l.addEventListener('release', () => { touch.wakeLock = null; }); }).catch(() => {}); };
  document.addEventListener('visibilitychange', () => {
    wake();
    if (document.visibilityState !== 'visible') dispatchTouch('reset');   // no finger or tap stays pressed across an app switch
  });
  addEventListener('blur', () => dispatchTouch('reset'));                 // iOS Control Center / system alerts blur without visibilitychange
  wake();

  const portrait = matchMedia('(orientation: portrait)');
  let placeTimer = 0;
  const place = () => {
    const isPortrait = innerWidth && innerHeight ? innerHeight > innerWidth : portrait.matches;
    canvas.style.objectPosition = isPortrait ? '50% 0' : '';
  };
  const onOrient = () => {
    place();
    clearTimeout(placeTimer);
    placeTimer = setTimeout(place, 120);
  };
  portrait.addEventListener('change', onOrient);
  addEventListener('orientationchange', onOrient);
  addEventListener('resize', onOrient);
  window.visualViewport?.addEventListener('resize', onOrient);
  place(); layout();
  function syncMode() {
    const mode = input.mode(), inMenu = mode !== 3;
    guideTick(mode);
    root.classList.toggle('novel', mode === 2);
    const was = root.classList.contains('menu');
    if (root.classList.toggle('menu', inMenu)) edit(false);
    else { if (touch.tapActive) cancelTap(); if (was) layout(); }
  }
  touch.modeTimer = setInterval(syncMode, 250);
}
