#!/usr/bin/env node
// Minifies package files in place (tools/build_public.py; never run it on web/). Usage: node tools/minify.mjs <maps dir> <file>...
// .js: terser without top-level names (the page scripts share them); its map goes to <maps dir>/<name>.map, never into the package.
// .css: clean-css level 1 (no rule merging). .html: comments, spaces, inline scripts and styles.
// Read a crash's place back: node tools/minify.mjs --where <map file> <line>:<column>
// The minifiers are the ones emscripten ships (or terser, clean-css and html-minifier-terser in node_modules). None: exit 3, no change.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, extname, join } from 'node:path';
const emcc = (process.env.PATH || '').split(':').find(d => existsSync(join(d, 'emcc.py')));
const home = [
  process.env.EMSDK && join(process.env.EMSDK, 'upstream/emscripten'),
  emcc,
  '/opt/homebrew/opt/emscripten/libexec',
  '/usr/local/opt/emscripten/libexec',
  join(process.env.HOME || '', 'emsdk/upstream/emscripten'),
  dirname(import.meta.dirname),
].find(d => d && existsSync(join(d, 'node_modules/terser')));
if (!home) process.exit(3);
const need = createRequire(join(home, 'x.js'));
const [maps, ...files] = process.argv.slice(2);
if (maps === '--where') {
  const [line, column] = files[1].split(':').map(Number), { TraceMap, originalPositionFor } = need('@jridgewell/trace-mapping');
  console.log(originalPositionFor(new TraceMap(readFileSync(files[0], 'utf8')), { line, column: column - 1 }));
  process.exit(0);
}
const terser = need('terser'), js = { compress: { passes: 2 }, mangle: true, format: { comments: false } };
await Promise.all(files.map(async f => {
  const src = readFileSync(f, 'utf8'), name = basename(f), ext = extname(f);
  let out;
  if (ext === '.js') {
    const r = await terser.minify({ [name]: src }, { ...js, module: /^(import|export)\b/m.test(src), sourceMap: { filename: name } });
    out = r.code;
    const map = join(maps, (dirname(f).endsWith('/lite') ? 'lite-' : '') + name + '.map');
    mkdirSync(maps, { recursive: true }); writeFileSync(map, r.map);
  } else if (ext === '.css') {
    const r = new (need('clean-css'))({ level: 1, inline: false, rebase: false }).minify(src);
    if (r.errors.length) throw new Error(name + ': ' + r.errors.join('; '));
    out = r.styles;
  } else {
    out = await need('html-minifier-terser').minify(src, { removeComments: true, collapseWhitespace: true, conservativeCollapse: true, minifyCSS: { level: 1 }, minifyJS: js });
  }
  if (!out && src.trim()) throw new Error(name + ': empty result');
  if (out.length < src.length) writeFileSync(f, out);
}));
