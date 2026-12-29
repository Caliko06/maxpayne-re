// Subtitles of every spoken line: comic voices, in-level lines, enemies. host/dsound.c calls Module.rnSub(name, playing, fresh)
// when a voice file starts or stops; the toggle is Options > Sound > Subtitles (id 24, host/cheats.c), kept here in localStorage
// and written into the menu bridge (MenuBridge.subs, offset 20) so the game names its voices only when someone reads them.
// The text is subs/<lang>.json: { "<wav base name>": [[start s, end s, "line"], ...] }, made from the owner's own copy by
// tools/subs. It is not in git; tools/build_public.py puts it in the package.
(() => {
  const KEY = 'mp.subs', MB_MAGIC = 0x554E454D, MB_SUBS = 20;
  const LANG = window.MP_LANG || 'en';
  let saved = null;
  try { saved = localStorage.getItem(KEY); } catch {}
  let on = saved === null ? LANG !== 'en' : saved === '1';       // no choice yet: on for whoever does not read English first
  let table = null, loading = false, el = null, raf = 0, bridge = 0, shown = '';
  const cues = new Map();                                        // wav base name -> { acc, t0, playing, rank }

  function load() {
    if (table || loading) return;
    loading = true;
    fetch(`subs/${LANG}.json`, { cache: 'no-cache', priority: 'low' })
      .then(r => (r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status))))
      .then(j => { table = j; kick(); })
      .catch(e => console.log(`subs: no subs/${LANG}.json (${e.message})`))   // tried again when the toggle goes on
      .finally(() => { loading = false; });
  }

  // The bridge exists once the wasm runs; write the choice into it so the menu shows it and dsound names the voices.
  function syncBridge() {
    const m = window.RN_M;
    if (m?.rnSetSubs) { m.rnSetSubs(on); return; }
    if (!bridge && m && typeof m._rn_menu_bridge === 'function' && m.HEAPU32) {
      const p = m._rn_menu_bridge() >>> 0;
      if (p && m.HEAPU32[p >>> 2] === MB_MAGIC) bridge = p;
    }
    if (bridge) window.RN_M.HEAPU32[(bridge + MB_SUBS) >>> 2] = on ? 1 : 0;
    else setTimeout(syncBridge, 500);
  }

  function box() {
    if (el) return el;
    el = document.createElement('div');
    el.id = 'subs';
    el.lang = LANG;
    el.style.cssText = 'position:fixed;left:0;right:0;z-index:5;pointer-events:none;text-align:center;color:#fff;' +
      'font:600 16px/1.25 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;padding:0 12%;text-wrap:balance;' +
      'text-shadow:0 0 3px #000,0 0 3px #000,1px 1px 2px #000;display:none;white-space:pre-line';
    // The dark band keeps the text readable over the comic's light balloons and over snow.
    el.appendChild(document.createElement('span')).style.cssText = 'background:rgba(0,0,0,.62);padding:.08em .4em;border-radius:.2em;-webkit-box-decoration-break:clone;box-decoration-break:clone';
    document.body.appendChild(el);
    return el;
  }

  // Place the line near the bottom of the picture (#screen is object-fit: contain, so the picture can be letterboxed).
  function place() {
    if (!shown) return;
    const c = document.getElementById('screen');
    const vw = innerWidth, vh = innerHeight;
    const w = (window.MP_LITE && c?.gameW) || c?.width, h = (window.MP_LITE && c?.gameH) || c?.height;
    const ar = w && h ? w / h : 4 / 3;
    const ph = Math.min(vh, vw / ar);
    el.style.bottom = `${Math.round((vh - ph) / 2 + ph * 0.17)}px`;   // above the graphic novel button bar (bottom ~15% of the picture)
    el.style.fontSize = `${Math.max(15, Math.round(ph * 0.042))}px`;
  }

  const at = (c, t) => c.acc + (c.playing ? (t - c.t0) / 1000 : 0);

  // Two lines at most: the comic and Max before level talk, enemies last; the newest first among equals.
  function frame() {
    raf = 0;
    const t = performance.now(), lines = [];
    let live = false;
    for (const [key, c] of cues) {
      const segs = table?.[key], s = at(c, t);
      if (table && (!segs?.length || s > segs[segs.length - 1][1] + 1)) { cues.delete(key); continue; }
      if (!c.playing) continue;
      live = true;
      const seg = segs?.find(g => s >= g[0] && s < g[1]);
      if (seg) lines.push([c.rank, -c.t0, seg[2]]);
    }
    lines.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const text = on ? [...new Set(lines.map(l => l[2]))].slice(0, 2).join('\n') : '';
    if (text !== shown) {
      shown = text;
      const e = box();
      e.firstChild.textContent = text;
      e.style.display = text ? 'block' : 'none';
      place();
    }
    if (on && live) raf = requestAnimationFrame(frame);
  }
  function kick() { if (!raf) raf = requestAnimationFrame(frame); }

  // fresh = the voice starts at its first frame; a non-fresh Play of the same file resumes the clock after a pause.
  function rnSub(name, playing, fresh) {
    const path = String(name).toLowerCase(), key = path.slice(path.lastIndexOf('\\') + 1).replace(/\.wav$/, '');
    const t = performance.now(), c = cues.get(key);
    if (playing) {
      if (!c || fresh) cues.set(key, { acc: 0, t0: t, playing: true, rank: path.startsWith('enemy') ? 2 : /^ingame/.test(path) && !/_(cam|max)/.test(key) ? 1 : 0 });
      else if (!c.playing) { c.t0 = t; c.playing = true; }
    } else if (c?.playing) {
      c.acc = at(c, t);
      c.playing = false;
    }
    kick();
  }

  function set(v) {
    on = !!v;
    try { localStorage.setItem(KEY, on ? '1' : '0'); } catch {}
    if (on) load();
    syncBridge();
    kick();
  }

  window.MPSubs = { set, get on() { return on; }, lang: LANG };
  const hook = () => {
    if (!window.RN_M) return setTimeout(hook, 200);
    window.RN_M.rnSub = rnSub;
  };
  hook();
  if (on) load();
  syncBridge();
  addEventListener('resize', place);
})();
