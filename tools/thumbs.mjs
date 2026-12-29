// How often a thumb gets the button it aimed at, on the real web/touch.js, no game (about 5 s). Every button is aimed at N times with
// a Gaussian miss of sd mm around its centre plus a constant bias (thumbs land low and to one side); 0.16 mm per CSS px.
//   node tools/thumbs.mjs [touch.js ...]     (default web/touch.js; pass an older copy to compare). It is a model of a thumb: the field
//   truth is the 'hud' beacon web/touch.js sends after 60 presses.
import { createRequire } from 'node:module'; import fs from 'node:fs';
const { chromium } = createRequire(import.meta.url)('playwright');
const files = process.argv.slice(2).length ? process.argv.slice(2) : ['web/touch.js'], css = fs.readFileSync('web/boot.css', 'utf8') + fs.readFileSync('web/launcher.css', 'utf8'), stop = fs.readFileSync('web/stop.js', 'utf8');
const b = await chromium.launch({ headless: true }); let bad = 0;
for (const [w, h] of [[844, 390], [667, 375], [915, 412], [740, 340], [1180, 820]]) for (const f of files) {
  const c = await b.newContext({ viewport: { width: w, height: h }, hasTouch: true }), p = await c.newPage(); p.on('pageerror', e => { bad = 1; console.log('PAGEERROR', e.message); });
  await p.route('**/*', r => r.fulfill({ contentType: 'text/html', body: `<!doctype html><meta name=viewport content="width=device-width"><style>${css} html,body{margin:0} canvas{position:fixed;inset:0;width:100%;height:100%}</style><canvas id=c></canvas>` }));
  await p.goto('http://hud.test/?touch=1'); await p.evaluate(() => { window.MP_DEVICE = 'phone'; }); await p.addScriptTag({ content: stop }); await p.addScriptTag({ content: fs.readFileSync(f, 'utf8') });
  const out = await p.evaluate(async () => {
    const log = []; window.__log = log;
    startTouch({ mode: () => 3, key: (k, d) => d && log.push('k' + k), button: (k, d) => d && log.push('b' + k), wheel: d => log.push('w' + d), move() {} }, document.getElementById('c'));
    await new Promise(r => setTimeout(r, 400));
    let seed = 7; const rnd = () => (seed = seed * 16807 % 2147483647) / 2147483647, g = () => Math.sqrt(-2 * Math.log(rnd())) * Math.cos(6.2831853 * rnd());
    const names = { Fire: 'b0', 'Bullet time': 'k42', Crouch: 'k46', Jump: 'k57', Use: 'k18', Reload: 'k19', 'Next weapon': 'w-120', 'Previous weapon': 'w120', Zoom: 'k18', Pause: 'k1', Painkillers: 'k15' };
    const vis = [...document.querySelectorAll('#touch .b')].filter(x => x.getBoundingClientRect().width), res = {}, off = [];
    for (const el of vis) { const r = el.getBoundingClientRect(); if (r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight) off.push(el.ariaLabel || el.getAttribute('aria-label')); }
    let id = 100;
    for (const [sd, bias] of [[2, 1], [3, 1.5]]) { let ok = 0, n = 0, wrong = 0; const worst = {};
      for (let k = 0; k < 150; k++) for (const el of vis) { const nm = el.getAttribute('aria-label'), want = names[nm]; if (!want) continue;
        const r = el.getBoundingClientRect(), x = r.left + r.width / 2 + (g() * sd + bias) / .16, y = r.top + r.height / 2 + (g() * sd + bias) / .16;
        log.length = 0; const t = document.elementFromPoint(Math.min(innerWidth - 1, Math.max(0, x)), Math.min(innerHeight - 1, Math.max(0, y)))?.closest('.b,canvas') || document.getElementById('c'), o = { bubbles: true, cancelable: true, pointerId: ++id, pointerType: 'touch', clientX: x, clientY: y };
        t.dispatchEvent(new PointerEvent('pointerdown', o)); const got = log.find(s => !['k17', 'k31', 'k30', 'k32'].includes(s)); window.dispatchEvent(new PointerEvent('pointercancel', o));
        n++; if (got === want) ok++; else { worst[nm] = (worst[nm] || 0) + 1; if (got) wrong++; } }
      const wst = Object.entries(worst).sort((a, b) => b[1] - a[1])[0]; res[`sd${sd}mm`] = `${(100 * ok / n).toFixed(1)}% right, ${(100 * wrong / n).toFixed(1)}% another button, worst ${wst ? wst[0] + ' ' + (100 - wst[1] / 1.5).toFixed(0) + '%' : '-'}`; }
    const need = vis.filter(x => names[x.getAttribute('aria-label')]).map(x => { const r = x.getBoundingClientRect(); return Math.min(r.width, r.height) * .16; });
    return { ...res, smallest_mm: +Math.min(...need).toFixed(1), off };
  });
  if (out.off.length) bad = 1;
  console.log(`${w}x${h} ${f.split('/').pop()}`, JSON.stringify(out));
  if (process.env.SHOT) await p.screenshot({ path: `${process.env.SHOT}_${w}_${f.split('/').pop()}.png` });
  await c.close();
}
await b.close(); process.exit(bad);
