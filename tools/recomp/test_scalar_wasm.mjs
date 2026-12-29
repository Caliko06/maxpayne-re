// Differential tests against native Wasm SIMD. Run on a SIMD-capable Node.
import '../../web/wasm_scalar.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const signatures = {
  'i>v': '00 01 02 03 04 05 06 07 08 09 0a 0f 10 11 5c 5d',
  'iv>': '0b 58 59 5a 5b',
  '>v': '0c',
  'vv>v': '0d 23 24 25 26 27 28 29 2a 2b 2c 2d 2e 2f 30 31 32 33 34 35 36 37 38 39 3a 3b 3c 3d 3e 3f 40 41 42 43 44 45 46 47 48 49 4a 4b 4c 4e 4f 50 51 65 66 6e 6f 70 71 72 73 76 77 78 79 82 85 86 8e 8f 90 91 92 93 95 96 97 98 99 9c 9d 9e 9f ae b1 b5 b6 b7 b8 b9 ba bc bd be bf ce d1 d5 d6 d7 d8 d9 da db dc dd de df e4 e5 e6 e7 e8 e9 ea eb f0 f1 f2 f3 f4 f5 f6 f7',
  'j>v': '12',
  'f>v': '13',
  'd>v': '14',
  'v>i': '15 16 18 19 1b 53 63 64 83 84 a3 a4 c3 c4',
  'vi>v': '17 1a 1c 6b 6c 6d 8b 8c 8d ab ac ad cb cc cd',
  'v>j': '1d',
  'vj>v': '1e',
  'v>f': '1f',
  'vf>v': '20',
  'v>d': '21',
  'vd>v': '22',
  'v>v': '4d 5f 87 88 89 8a a7 a8 a9 aa c7 c8 c9 ca 67 68 69 6a 74 75 7a 94 e0 e1 e3 ec ed ef f8 f9 fa fb',
  'vvv>v': '52',
  'iv>v': '54 55 56 57',
};

const testedOpcodes = new Set(Object.values(signatures).flatMap(codes => codes.split(' ').map(code => parseInt(code, 16))));
const leb = n => n < 128 ? [n] : [n & 127 | 128, ...leb(n >>> 7)];
const section = (id, body) => [id, ...leb(body.length), ...body];
const simd = (op, ...immediate) => [0xfd, ...leb(op), ...immediate];
const addr = [0x20, 0]; // effective address for memory ops, kept separate from values
const input = { v: simd(0, 0, 0), i: [0x28, 0, 0], j: [0x29, 0, 0], f: [0x2a, 0, 0], d: [0x2b, 0, 0] };
const output = { v: simd(11, 0, 0), i: [0x36, 0, 0], j: [0x37, 0, 0], f: [0x38, 0, 0], d: [0x39, 0, 0] };
const at = n => [0x41, n];
const cells = [8, 24, 40], dst = 56;
const module = code => {
  const body = [0, ...code, 0x0b];
  return Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0,
    ...section(1, [1, 0x60, 1, 0x7f, 0]), ...section(3, [1, 0]), ...section(5, [1, 0, 1]),
    ...section(7, [2, 1, 109, 2, 0, 1, 102, 0, 0]), ...section(10, [1, ...leb(body.length), ...body])]);
};
let seed = 0x12345678;
function random() {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return seed >>> 0;
}
const edge32 = [0, 0x80000000, 0x7f800000, 0xff800000, 0x7fc00000, 0x7fa12345, 0xff812345,
  0x00000001, 0x007fffff, 0x3f800000, 0xbf800000, 0x4effffff, 0x4f000000, 0xcf000000, 0x4f800000,
  0x7fffffff, 0xffffffff, 0x80008000, 0x7fff7fff, 0x00800080, 0x007f007f, 0x00010001, 31, 32, 64];
const edge64 = [0n, 0x8000000000000000n, 0x7ff0000000000000n, 0xfff0000000000000n, 0xfff8000000000123n,
  0x7ff0000000000042n, 1n, 0x3ff0000000000000n, 0xbff0000000000000n, 0x7fffffffffffffffn];
const nanWidth = op => {
  if ([0x5f, 0x74, 0x75, 0x7a, 0x94, 0xef, 0xf0, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5].includes(op)) return 8;
  if ([0x67, 0x68, 0x69, 0x6a, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9].includes(op)) return 4;
  return 0;
};
function runPair(op, body, variants, addressCases = [96], typed = new Set()) {
  const orig = module(body), lowered = globalThis.MPScalarWasm(orig, undefined, typed);
  const [simdInstance, scalarInstance] = [orig, lowered].map(bytes => new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports);
  const a = new Uint8Array(simdInstance.m.buffer), b = new Uint8Array(scalarInstance.m.buffer);
  const staged = new Uint8Array(144), d = new DataView(staged.buffer);
  const outA = new DataView(a.buffer), outB = new DataView(b.buffer);
  let cases = 0, nanPayloads = 0;
  for (const address of addressCases) {
    for (let k = 0; k < variants; k++) {
      for (let i = 0; i < staged.length; i += 4) d.setUint32(i, random(), true);
      if (k < edge32.length ** 2) {
        for (let h = 0; h < 4; h++) {
          d.setUint32(cells[0] + h * 4, edge32[(k + h) % edge32.length], true);
          d.setUint32(cells[1] + h * 4, edge32[(Math.floor(k / edge32.length) + h) % edge32.length], true);
        }
      }
      if (nanWidth(op) === 8 && k < edge64.length ** 2) {
        for (let h = 0; h < 2; h++) {
          d.setBigUint64(cells[0] + h * 8, edge64[(k + h) % edge64.length], true);
          d.setBigUint64(cells[1] + h * 8, edge64[(Math.floor(k / edge64.length) + h) % edge64.length], true);
        }
      }
      a.set(staged); b.set(staged);
      a.fill(0x69, a.length - 16); b.fill(0x69, b.length - 16);
      const trapped = f => { try { f(address); return false; } catch (e) { assert(e instanceof WebAssembly.RuntimeError); return true; } };
      const where = `op 0x${op.toString(16)}, case ${k}, address ${address}`;
      assert.equal(trapped(simdInstance.f), trapped(scalarInstance.f), where);
      // IEEE-754 results allowed to be any arithmetic NaN by the Wasm spec.
      // All bit-preserving operations still compare every bit, including NaNs.
      const n = nanWidth(op);
      if (n) {
        for (let j = dst; j < dst + 16; j += n) {
          const f = n === 8 ? 'getFloat64' : 'getFloat32';
          if (Number.isNaN(outA[f](j, true)) && Number.isNaN(outB[f](j, true)) &&
              a.subarray(j, j + n).some((v, i) => v !== b[j + i])) {
            nanPayloads++;
            a.set(b.subarray(j, j + n), j);
          }
        }
      }
      assert.deepEqual(a.subarray(0, staged.length), b.subarray(0, staged.length), where);
      assert.deepEqual(a.subarray(-16), b.subarray(-16), where + ' (end of memory)');
      cases++;
    }
  }
  return [cases, nanPayloads];
}
function main(files) {
  for (const file of files) {
    const seen = new Set();
    globalThis.MPScalarWasm(readFileSync(file), seen);
    assert.deepEqual([...seen].filter(code => !testedOpcodes.has(code)), [], file + ': untested SIMD opcodes');
  }
  let cases = 0, nanPayloads = 0;
  const record = (...args) => { const [n, p] = runPair(...args); cases += n; nanPayloads += p; };
  for (const [sig, codes] of Object.entries(signatures)) {
    const [from, to] = sig.split('>');
    for (const hex of codes.split(' ')) {
      const op = parseInt(hex, 16), memory = op <= 11 || (op >= 0x54 && op <= 0x5d);
      const lane = (op >= 0x15 && op <= 0x22) || (op >= 0x54 && op <= 0x5b);
      const lanes = op >= 0x54 ? 16 >> (op & 3) : op <= 0x17 ? 16 : op <= 0x1a ? 8 : op <= 0x1c || (op >= 0x1f && op <= 0x20) ? 4 : 2;
      const variants = lane ? lanes : op === 12 || op === 13 ? 32 : 1;
      for (let k = 0; k < variants; k++) {
        const immediate = memory ? [0, 3] : [];
        if (lane) immediate.push(k);
        if (op === 12 || op === 13) for (let i = 0; i < 16; i++) immediate.push(random() & (op === 12 ? 255 : 31));
        const args = [...from].flatMap((t, i) => memory && i === 0 ? addr : [...at(cells[i]), ...input[t]]);
        const instr = simd(op, ...immediate);
        const body = to ? [...at(dst), ...args, ...instr, ...output[to]] : [...args, ...instr];
        record(op, body, 768);
        if (memory) record(op, body, 2, [0, 97, 65516, 65520, 65524, 65532, 65535, -4, -1]);
      }
    }
  }
  const v = [...at(cells[0]), ...input.v], w = [...at(cells[1]), ...input.v];
  for (const [op, select] of [[0x1a, [0x1a]], [0x1b, [0x1b]], [0x1c, [0x1c, 1, 0x7b]]]) {
    const prefix = op === 0x1a ? v : [...at(dst), ...v, ...w, ...at(cells[2]), ...input.i];
    const body = [...prefix, ...select, ...(op === 0x1a ? [] : output.v)];
    const offset = module(body).length - body.length - 1 + prefix.length;
    record(op, body, 768, [96], new Set([offset]));
  }
  console.log(`PASS ${testedOpcodes.size} SIMD opcodes + 3 vector stack instructions, ${cases} cases, ${nanPayloads} spec-permitted NaN payload differences`);
}
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main(process.argv.slice(2));
