// Lower the engine after the split so function indices and the warm table stay intact.
// Usage: node tools/recomp/scalar_wasm.mjs <out dir>
import '../../web/wasm_scalar.js';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [out = 'web/out'] = process.argv.slice(2);
const crate = fileURLToPath(new URL('./scalar_types/', import.meta.url));
const target = fileURLToPath(new URL('../../build/scalar-types/', import.meta.url));
const validator = join(target, 'release/scalar_types');
function run(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(cmd + ' failed with exit ' + result.status);
  return result.stdout;
}
run('cargo', ['build', '--locked', '--quiet', '--release', '--manifest-path', join(crate, 'Cargo.toml'),
  '--target-dir', target]);
for (const name of ['maxpayne.wasm', 'maxpayne.deferred.wasm', 'lite/maxpayne.wasm']) {
  const src = join(out, name), dst = join(out, 'scalar', name);
  if (name !== 'maxpayne.wasm' && !existsSync(src)) continue;
  const types = run(validator, [src], { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' });
  const vectorStack = new Set(types.trim().split(/\s+/).filter(Boolean).map(Number)), seen = new Set();
  const wasm = globalThis.MPScalarWasm(readFileSync(src), seen, vectorStack);
  mkdirSync(dirname(dst), { recursive: true });
  const tmp = dst + '.tmp';
  try {
    writeFileSync(tmp, wasm);
    run(validator, [tmp, '--no-simd']);
    renameSync(tmp, dst);
  } finally {
    rmSync(tmp, { force: true });
  }
  rmSync(dst + '.br', { force: true });
  console.log(`scalar/${name}: ${seen.size} SIMD opcodes lowered, ${vectorStack.size} vector select/drop sites, ${wasm.length} bytes`);
}
