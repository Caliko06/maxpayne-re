// The page as an iPhone sees it: Playwright's WebKit (Safari's engine, headless, own empty profile), memory of its processes second by second.
//   node tools/iphone.mjs <port> <secs> <out dir> name=<package or http://host:port>[?query] ...      Runs the names one after another; one process per name to run them together.
import { mute } from './lab/mute.mjs';
import { webkit, devices } from 'playwright';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
const [port, secs, out, ...builds] = process.argv.slice(2); let p = +port; fs.mkdirSync(out, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const tree = root => { // every process below ours, and WebKit's own services started since (launchd owns them, not us)
  const rows = execFileSync('ps', ['-Ao', 'pid=,ppid=,command='], { maxBuffer: 1e8 }).toString().split('\n').map(l => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean);
  return rows.filter(r => /webkit-\d+/.test(r[3]) && /WebContent|GPU|Networking/.test(r[3]) && !root.has(r[1])).map(r => [r[1], /WebContent/.test(r[3]) ? 'web' : /GPU/.test(r[3]) ? 'gpu' : 'net']); };
const foot = pid => { try { const s = execFileSync('footprint', ['-p', pid, '-f', 'bytes', '--noCategories'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString(); const m = s.match(/Footprint:\s*(\d+)/i) || s.match(/phys_footprint:\s*(\d+)/); return m ? +m[1] / 1048576 : 0; } catch { return 0; } };
for (const b of builds) {
  const [, name, dir, query = ''] = b.match(/^([^=]+)=([^?]+)\??(.*)$/); const before = new Set(tree(new Set()).map(x => x[0]));
  const url = /^http/.test(dir), srv = url ? null : spawn('python3', ['tools/static_server.py', String(++p), dir], { stdio: 'ignore' }); await sleep(900);
  const br = await webkit.launch({ headless: true }), ctx = await br.newContext({ ...devices['iPhone 15 landscape'], serviceWorkers: 'allow' }), page = (await mute(ctx), await ctx.newPage());
  const log = []; let dead = ''; const t0 = Date.now(), s = () => ((Date.now() - t0) / 1000).toFixed(1);
  page.on('console', m => log.push(`${s()} ${m.text()}`)); page.on('pageerror', e => log.push(`${s()} PAGEERROR ${e.message}`)); page.on('crash', () => { dead ||= s(); log.push(`${s()} TAB DIED`); });
  await page.goto(`${url ? dir : `http://localhost:${p}`}/?nolauncher&${query}`).catch(e => log.push('goto ' + e.message));
  const mem = [], keep = page.getByText('Keep playing here'); let mine = [];
  while (Date.now() - t0 < secs * 1000 && !dead) { const m = { t: +s(), web: 0, gpu: 0, net: 0 }; if (m.t < 10) mine = tree(before); for (const [pid, k] of mine) m[k] += foot(pid);   // a second test may start after 10 s
    mem.push(m); if (await keep.isVisible().catch(() => false)) await keep.tap({ timeout: 1500 }).then(() => log.push(`${s()} tapped Keep playing here`)).catch(() => {}); await sleep(1000); }
  const facts = dead ? {} : await Promise.race([page.evaluate(() => ({ gpu: !!navigator.gpu, shim: !!navigator.gpu_js, dev: window.MP_DEVICE, prof: window.MP_PROFILE, iso: crossOriginIsolated, shown: globalThis.RN_PACE?.shown, body: document.body.innerText.slice(0, 200) })).catch(e => ({ err: e.message })), sleep(5000)]);
  if (!dead) await Promise.race([page.screenshot({ path: `${out}/${name}.png` }).catch(() => {}), sleep(8000)]);
  fs.writeFileSync(`${out}/${name}.log`, log.join('\n')); fs.writeFileSync(`${out}/${name}.mem.json`, JSON.stringify(mem));
  console.log(`== ${name} ${dead ? 'TAB DIED at ' + dead + ' s' : 'alive'}`, JSON.stringify(facts));
  console.log('   t:web/gpu MB', mem.filter((_, i) => i % Math.ceil(mem.length / 14) === 0).map(m => `${m.t.toFixed(0)}:${m.web.toFixed(0)}/${m.gpu.toFixed(0)}`).join(' '), '| peak', Math.max(...mem.map(m => m.web + m.gpu)).toFixed(0));
  await Promise.race([br.close(), sleep(5000)]); srv?.kill();
}
process.exit(0);
