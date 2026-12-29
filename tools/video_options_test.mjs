// The launcher's options (?launcher=1): changing one video option on a desktop leaves the others as web/gpu.js runs them untouched.
// Usage: node tools/video_options_test.mjs
import { readFileSync } from 'node:fs'; import assert from 'node:assert/strict'; import vm from 'node:vm';
const web = new URL('../web/', import.meta.url), read = f => readFileSync(new URL(f, web), 'utf8');
const gpu = read('gpu.js'), num = re => +(gpu.match(re) ?? assert.fail(`gpu.js changed: ${re}`))[1];
const bare = { aniso: num(/includes\(outVideo\.aniso\) \? outVideo\.aniso : (\d+), nonDesktop/), fps: num(/FRAME_MS = 1000 \/ (\d+)/) };   // what gpu.js does with no `video`
const box = vm.createContext({ MP_DEVICE: 'desktop', URLSearchParams, location: { search: '' }, MPControls: { init: () => [] } });
box.window = box; vm.runInContext(read('launcher-options.js'), box);
const { OPTIONS, apply } = box.MPLaunch, video = opts => apply({ mode: 'new', opts }).video;
assert.equal(video({}), undefined, 'nothing touched: the untouched renderer');
let n = 0;
for (const o of OPTIONS.filter(o => o.video && o.id !== 'preset')) for (const { v } of o.values) {
  const got = video({ [o.id]: v });
  for (const k of ['aniso', 'fps']) if (o.id !== k) { assert.equal(got[k], bare[k], `${o.id}=${v} changes ${k}`); n++; }
  if (o.id === 'aniso' || o.id === 'fps') assert.equal(got[o.id], +v, `${o.id}=${v} is the player's pick`);
}
console.log(`video options PASS: ${n} values left alone`);
