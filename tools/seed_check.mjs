// Who gets the shipped world (web/born.js RN_SEED / RN_SEED_PHONE), and that everyone else, and every failure, still reaches the game's own main menu.
//   URL=http://localhost:5420/ OUT=build/s21/check [BROWSER=chromium|webkit] node tools/seed_check.mjs [case,...]      (tools/static_server.py on a package that has desktop + phone seeds)
import { chromium, webkit, devices } from 'playwright'; import { mkdirSync } from 'node:fs'; import { mute } from './lab/mute.mjs';
const { URL: base, OUT = 'build/s21/check', RN_CHROME, RN_WEBKIT, BROWSER = 'chromium' } = process.env, sleep = ms => new Promise(r => setTimeout(r, ms)); mkdirSync(OUT, { recursive: true });
const seedFile = n => ({ route: x => x.route(`**/packs/seed-*/${n}.br`, r => r.fulfill({ status: 404, body: '' })) });
const CASES = {
  play: { gate: true, then: 'play' },                                                              // desktop EN: button, kept world, reload wakes in it
  menu: { gate: true, then: 'menu' },                                                              // Menu at the gate
  spanish: { locale: 'es-MX', gate: true, then: 'play', langCheck: true },
  polish: { locale: 'pl-PL', gate: true, then: 'play', langCheck: /GRAJ|Graj/ },                        // desktop PL: the 7-font languages (pl, cs, tr, ru, uk)
  phone_pl: { mobile: true, locale: 'pl-PL', gate: true, then: 'play', once: true, langCheck: /GRAJ|Graj/ },                         // desktop ES: wakes from desktop seed with Spanish UI & Esc menu
  phone: { mobile: true, gate: true, then: 'play', once: true },                                   // phone EN: wakes from phone seed, taps Play, Esc menu works
  phone_es: { mobile: true, locale: 'es-MX', gate: true, then: 'play', once: true, langCheck: true }, // phone ES: wakes from phone seed with Spanish UI & Esc menu
  phone_menu: { mobile: true, gate: true, then: 'menu' },                                          // phone Menu at the gate -> usual main menu
  phone_webgl2: { mobile: true, gate: true, then: 'play', once: true, init: () => { Object.defineProperty(Navigator.prototype, 'gpu', { get: () => undefined }); } },
  small_phone: { mobile: true, gate: true, then: 'play', once: true, init: () => { Object.defineProperty(Navigator.prototype, 'deviceMemory', { get: () => 4 }); } },
  returning: { init: () => localStorage.setItem('mp-fit', '{}') },
  no_opfs: { gate: true, then: 'play', once: true, init: () => { delete StorageManager.prototype.getDirectory; } },
  opfs_refused: { gate: true, then: 'play', once: true, init: () => { StorageManager.prototype.getDirectory = () => Promise.reject(new DOMException('no', 'SecurityError')); },
    route: x => x.route('**/store.js', async r => { const a = await r.fetch(); await r.fulfill({ response: a, body: "StorageManager.prototype.getDirectory = () => Promise.reject(new DOMException('no', 'SecurityError'));" + await a.text() }); }) },
  no_webgpu: { init: () => { Object.defineProperty(Navigator.prototype, 'gpu', { get: () => undefined }); } },
  small_pc: { init: () => { Object.defineProperty(Navigator.prototype, 'deviceMemory', { get: () => 4 }); } },
  old_seed: { route: x => x.route(u => u.pathname === '/', async r => { const a = await r.fetch(); await r.fulfill({ response: a, body: (await a.text()).replace(/(RN_SEED(?:_PHONE)?=\{.*?"build":")\w+/g, '$1other') }); }) },
  world_404: { gate: true, ...seedFile('world') }, gpu_404: { gate: true, ...seedFile('gpu') }, late_404: { gate: true, then: 'play', once: true, ...seedFile('late') },
};
const isWk = BROWSER === 'webkit';
const b = isWk
  ? await webkit.launch({ headless: true, ...(RN_WEBKIT ? { executablePath: RN_WEBKIT } : {}) })
  : await chromium.launch({ headless: true, args: '--use-angle=metal --ignore-gpu-blocklist --enable-unsafe-webgpu --mute-audio'.split(' '), ...(RN_CHROME ? { executablePath: RN_CHROME } : {}) });
let bad = 0;
const defaultCases = isWk ? ['phone', 'phone_es', 'phone_menu'] : Object.keys(CASES);
for (const name of (process.argv[2]?.split(',') || defaultCases)) {
  const c = CASES[name];
  const ctxOpts = isWk && c.mobile
    ? { ...devices['iPhone 15 landscape'], locale: c.locale || 'en-US' }
    : { viewport: c.mobile ? { width: 852, height: 393 } : { width: 1280, height: 720 }, screen: c.mobile ? { width: 852, height: 393 } : { width: 1920, height: 1080 }, locale: c.locale || 'en-US', ...(c.mobile ? { isMobile: true, hasTouch: true } : {}) };
  const x = await b.newContext(ctxOpts);
  await mute(x); if (c.init) await x.addInitScript(c.init); if (c.route) await c.route(x); const p = await x.newPage(), log = [], langLog = [];
  p.on('console', m => { const t = m.text(); if (/STOP|born: (left|not)/.test(t)) log.push(t.slice(0, 160)); if (/born: lang patch/.test(t)) langLog.push(t); });
  const st = () => p.evaluate(() => { const s = window.RN_M && window.MPFF?.read?.(), g = document.getElementById('borngate'); return { seed: !!window.MPBorn?.seed, on: !!window.MPBorn?.on, gate: !!g && !g.hidden, words: g?.innerText.replace(/\s+/g, ' '), glass: !!window.MPBorn?.glassAt, saves: window.MPBorn?.saves || 0, mode: s?.mode, fade: s?.flags >> 8 & 15, play: s?.mode === 3 && !!(s.control & 1) && !MPBorn.held, launcher: !!document.querySelector('.launcher, #launcher'), level: s?.level, lang: window.MP_LANG }; }).catch(() => ({}));
  const until = async (f, s) => { let v; for (const e = Date.now() + s * 1000; Date.now() < e; await sleep(60)) { v = await st(); if (f(v)) return v; } return null; }, say = (ok, s) => { if (!ok) bad++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${s}${log.length ? ' | ' + log.join(' | ') : ''}`); };
  const devQ = c.mobile ? '&device=phone' : '';
  await p.goto(base + '?crash=0' + devQ + (process.env.QUERY || ''), { waitUntil: 'commit' }); await p.evaluate(() => 0).catch(() => {}); await sleep(300);
  const first = await until(v => v.seed !== undefined, 10), got = await until(v => v.gate || v.mode === 1, 5);
  const left = () => log.some(l => /born: left, failed/.test(l));       // a refused file: the page may be on its second start already
  if (!!first?.seed !== !!c.gate && !(c.gate && !c.then && left())) { say(false, `seed ${first?.seed}, wanted ${!!c.gate}`); await x.close(); continue; }
  if (!c.gate) { const v = c.mobile ? await until(v => v.launcher || v.mode === 1, 20) : await until(v => v.mode === 1 && v.fade === 1, 60); await p.screenshot({ path: `${OUT}/${name}.png` }); say(!!v, c.mobile ? 'no seed; the page of a phone' : `no seed; main menu ${v ? 'reached' : 'NOT reached'}`); await x.close(); continue; }
  if (c.then) { const g = await until(v => v.gate && v.glass, 60); await sleep(300); await p.screenshot({ path: `${OUT}/${name}_gate.png` }); if (!g) { say(false, 'no picture at the gate'); await x.close(); continue; }
    if (c.then === 'menu') {
      if (c.mobile) await p.locator('#borngate .menu').tap(); else await p.click('#borngate .menu');
      const v = await until(v => !v.seed && v.mode === 1 && v.fade === 1, 60); await p.screenshot({ path: `${OUT}/${name}.png` }); say(!!v, `gate "${g.words}"; Menu ${v ? 'brings' : 'does NOT bring'} the main menu`);
    } else {
      if (c.mobile) await p.locator('#borngate .go').tap(); else await p.keyboard.press('Enter');
      const v = await until(v => v.play, 20); say(!!v, `gate "${g.words}"; ${c.mobile ? 'tap Play' : 'Enter'}: ${v ? 'in ' + v.level : 'no play'}`);
      if (v) {
        if (c.langCheck) {
          const okLang = langLog.length > 0 && (c.langCheck === true ? /JUGAR|Jugar/i.test(g.words || '') && /MENÚ|Menú/i.test(g.words || '') : c.langCheck.test(g.words || ''));
          say(okLang, `${c.locale} gate "${g.words}" & patch: ${langLog[0] || 'MISSING'}`);
        }
        if (!c.once) { const k = await until(v => v.saves > 0, 60); say(!!k, 'the world is kept while playing'); }
        await p.keyboard.press('Escape'); const m = await until(v => v.mode === 1, 8); await sleep(700); await p.screenshot({ path: `${OUT}/${name}_esc.png` }); say(!!m, 'Esc opens the menu');
        if (!c.once) { await p.goto(base + '?crash=0'); const w = await until(v => v.gate && v.glass, 30); await sleep(300); await p.screenshot({ path: `${OUT}/${name}_again.png` }); say(w && !w.seed, `next visit wakes in the player's own world: "${w?.words}"`);
          // The browser killed that start (no pagehide, the ratchet still armed): the next load must not wake the same world again.
          await x.addInitScript(() => { if (top === window && !sessionStorage.getItem('t.killed')) { sessionStorage.setItem('t.killed', '1'); sessionStorage.setItem('mp.ratchet.v1', JSON.stringify({ cur: 'medium', armed: true, at: Date.now(), strikes: 0 })); } });
          await p.goto(base + '?crash=0'); const k2 = await until(v => v.mode === 1 || v.gate, 90); say(!!k2 && !k2.gate && !k2.on && k2.mode === 1, 'after a killed start: no wake, the main menu'); }
      }
    }
  } else { const v = await until(v => !v.seed && v.mode === 1 && v.fade === 1, 90); await p.screenshot({ path: `${OUT}/${name}.png` }); say(v && left(), `the usual start after the failure: main menu ${v ? 'reached' : 'NOT reached'}`); }
  await x.close();
}
await b.close(); console.log(bad ? `${bad} FAILED` : 'ALL PASS'); process.exit(+!!bad);
