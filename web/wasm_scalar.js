// Post-link SIMD lowering for the engine and the CPU renderer's generated shaders.
// A vector occupies two i64 stack values, low half first. Function signatures and
// table slots stay fixed, so the same JS glue, split imports and warm list work.
'use strict';
globalThis.MPScalarWasm = (() => {
  const I32 = 0x7f, I64 = 0x7e, F32 = 0x7d, F64 = 0x7c, V128 = 0x7b;
  const check = (ok, message) => { if (!ok) throw new Error('scalar wasm: ' + message); };
  function uleb(n) {
    const b = [];
    do { const x = n & 127; n >>>= 7; b.push(x | (n ? 128 : 0)); } while (n);
    return b;
  }
  function i64(n) {
    const b = [0x42];
    n = BigInt.asIntN(64, BigInt(n));
    for (;;) {
      const x = Number(n & 127n);
      n >>= 7n;
      if (n === ((x & 64) ? -1n : 0n)) { b.push(x); return b; }
      b.push(x | 128);
    }
  }
  class Reader {
    constructor(bytes) { this.bytes = bytes; this.at = 0; }
    byte() { check(this.at < this.bytes.length, 'truncated module'); return this.bytes[this.at++]; }
    take(n) { check(this.at + n <= this.bytes.length, 'truncated section'); const start = this.at; this.at += n; return this.bytes.subarray(start, this.at); }
    u32() {
      let n = 0;
      for (let shift = 0; shift <= 28; shift += 7) {
        const k = this.byte();
        n += (k & 127) * 2 ** shift;
        if (!(k & 128)) { check(n <= 0xffffffff, 'u32 overflow'); return n; }
      }
      throw new Error('scalar wasm: invalid u32');
    }
    skipLeb() { while (this.byte() & 128) {} }
    vector(read) { const n = this.u32(); return Array.from({ length: n }, () => read()); }
    get more() { return this.at < this.bytes.length; }
  }
  const get = i => [0x20, ...uleb(i)];
  const set = i => [0x21, ...uleb(i)];
  const op = (code, ...args) => [...args.flat(), code];
  const and = (a, b) => op(0x83, a, b), or = (a, b) => op(0x84, a, b), sub = (a, b) => op(0x7d, a, b);
  const shl = (a, n) => n ? op(0x86, a, i64(n)) : a;
  const shr = (a, n) => n ? op(0x88, a, i64(n)) : a;
  const mask = (a, n) => n === 64 ? a : and(a, i64((1n << BigInt(n)) - 1n));
  const sign = (a, n) => n === 64 ? a : op({ 8: 0xc2, 16: 0xc3, 32: 0xc4 }[n], a);
  const bits = (v, n, k, signed = false) => {
    const start = n * k, a = shr(get(v[start >> 6]), start & 63);
    return signed ? sign(a, n) : mask(a, n);
  };
  const pack = (n, lane) => [0, 1].map(h => {
    const count = 64 / n;
    return Array.from({ length: count }, (_, k) => shl(mask(lane(h * count + k), n), n * k)).reduce(or);
  });
  const fromFloat = (a, n) => n === 32 ? op(0xad, op(0xbc, a)) : op(0xbd, a);
  const toFloat = (a, n) => n === 32 ? op(0xbe, op(0xa7, a)) : op(0xbf, a);
  const clamp = (a, lo, hi) => {
    const bound = (x, v, cmp) => op(0x1b, i64(v), x, op(cmp, x, i64(v)));
    return bound(bound(a, lo, 0x53), hi, 0x55);
  };
  const splat = (value, n) => {
    const half = n === 64 ? value : op(0x7e, mask(value, n), i64(0xffffffffffffffffn / ((1n << BigInt(n)) - 1n)));
    return half;
  };
  const all = (n, fn) => Array.from({ length: n }, (_, i) => fn(i));

  // Physical scalar opcodes and lane sizes for the integer and floating families.
  const intOps = new Map(), floatOps = new Map();
  function group(map, size, codes, ops) {
    codes.forEach((code, i) => { if (code) map.set(code, [size, ops[i]]); });
  }
  for (const [n, cmp, shift, add, subCode, mul, min, sat, truth] of [
    [8, 0x23, 0x6b, 0x6e, 0x71, 0, 0x76, 0x6f, 0x63],
    [16, 0x2d, 0x8b, 0x8e, 0x91, 0x95, 0x96, 0x8f, 0x83],
    [32, 0x37, 0xab, 0xae, 0xb1, 0xb5, 0xb6, 0, 0xa3],
    [64, 0, 0xcb, 0xce, 0xd1, 0xd5, 0, 0, 0xc3],
  ]) {
    if (cmp) group(intOps, n, all(10, i => cmp + i), all(10, i => 0x51 + i));
    if (min) group(intOps, n, all(4, i => min + i), ['min_s', 'min_u', 'max_s', 'max_u']);
    if (sat) group(intOps, n, [sat, sat + 1, sat + 3, sat + 4], ['add_s', 'add_u', 'sub_s', 'sub_u']);
    group(intOps, n, [shift, shift + 1, shift + 2, add, subCode, mul, truth, truth + 1],
      [0x86, 0x87, 0x88, 0x7c, 0x7d, 0x7e, 'all', 'mask']);
  }
  group(intOps, 64, all(6, i => 0xd6 + i), [0x51, 0x52, 0x53, 0x55, 0x57, 0x59]);
  for (const [n, cmp, round, math, base, unary] of [
    [32, 0x41, [0x67, 0x68, 0x69, 0x6a], 0xe4, 0x8b, 0xe0],
    [64, 0x47, [0x74, 0x75, 0x7a, 0x94], 0xf0, 0x99, 0xec],
  ]) {
    group(floatOps, n, all(6, i => cmp + i), all(6, i => (n === 32 ? 0x5b : 0x61) + i));
    group(floatOps, n, [...round, unary, unary + 1, unary + 3], [base + 2, base + 3, base + 4, base + 5, base, base + 1, base + 6]);
    group(floatOps, n, all(8, i => math + i), [...all(6, i => base + 7 + i), 'pmin', 'pmax']);
  }
  const laneTypes = [
    [8, I32, true], [8, I32], [8, I32], [16, I32, true], [16, I32], [16, I32],
    [32, I32], [32, I32], [64, I64], [64, I64], [32, F32], [32, F32], [64, F64], [64, F64],
  ];
  const replaces = [0x17, 0x1a, 0x1c, 0x1e, 0x20, 0x22];
  const intLoads = { 8: 0x31, 16: 0x33, 32: 0x35, 64: 0x29 };
  const intStores = { 8: 0x3c, 16: 0x3d, 32: 0x3e, 64: 0x37 };
  const scalarBits = (x, t) => t === I64 ? x : t === I32 ? op(0xad, x) : fromFloat(x, t === F32 ? 32 : 64);

  class Lower {
    constructor(base) { this.base = base; this.code = []; }
    // Six i64 temporaries for three operands plus one slot for splats/loads.
    temp(i) { return this.base + i; }
    scalar(type) { return this.base + ({ [I32]: 7, [F32]: 8, [F64]: 9 }[type] ?? 6); }
    put(...parts) { for (const p of parts) this.code.push(...p); }
    take(count) {
      const vs = all(count, i => [this.temp(2 * i), this.temp(2 * i + 1)]);
      for (const [lo, hi] of [...vs].reverse()) this.put(set(hi), set(lo));
      return vs;
    }
    single(type) { const k = this.scalar(type); this.put(set(k)); return get(k); }
    shuffle(r) {
      const indices = r.take(16), v = this.take(2).flat();
      for (let start = 0; start < 16; start += 8) {
        const chunks = [];
        for (let i = start; i < start + 8;) {
          const k = indices[i];
          let run = 1;
          while (i + run < start + 8 && (k & 7) + run < 8 && indices[i + run] === k + run) run++;
          chunks.push(shl(mask(shr(get(v[k >> 3]), (k & 7) * 8), run * 8), (i - start) * 8));
          i += run;
        }
        this.put(chunks.reduce(or));
      }
    }
    insert(v, n, k, x) {
      const l = k * n, shift = l & 63, clear = ~(((1n << BigInt(n)) - 1n) << BigInt(shift));
      this.put(...v.map((t, h) => h !== l >> 6 ? get(t) : n === 64 ? x : or(and(get(t), i64(clear)), shl(mask(x, n), shift))));
    }
    memory(code, r) {
      const align = r.u32(), offset = r.u32(), laneOp = code >= 0x54 && code <= 0x5b;
      check(align <= 4, 'unsupported vector memory argument');
      const store = code === 11 || (code >= 0x58 && code <= 0x5b);
      const lane = laneOp ? r.byte() : -1, v = (store || laneOp) ? this.take(1)[0] : null, addr = this.single(I32);
      const mem = (opcode, n, delta = 0, x = []) => offset + delta > 0xffffffff ?
        [0x00] : [...addr, ...x, opcode, ...uleb(Math.min(align, Math.log2(n / 8))), ...uleb(offset + delta)];
      const load = (n, delta = 0) => mem(intLoads[n], n, delta);
      const write = (n, delta, x) => mem(intStores[n], n, delta, x);
      if (code === 0) this.put(load(64), load(64, 8));
      else if (code === 11) {
        // Check the high half before either write so an out-of-bounds store leaves memory untouched.
        this.put(load(64, 8), [0x1a], write(64, 0, get(v[0])), write(64, 8, get(v[1])));
      } else if (laneOp) {
        const n = 8 << (code & 3);
        if (store) this.put(write(n, 0, bits(v, n, lane)));
        else this.insert(v, n, lane, load(n));
      } else if (code === 0x5c || code === 0x5d) this.put(load(code === 0x5c ? 32 : 64), i64(0));
      else {
        const n = code >= 7 ? 8 << (code - 7) : 8 << ((code - 1) >> 1);
        const t = this.temp(6);
        if (code >= 7) {
          this.put(load(n), set(t));
          const h = splat(get(t), n);
          this.put(h, h);
        } else {
          this.put(load(64), set(t));
          this.put(...pack(n * 2, k => bits([t], n, k, !!(code & 1))));
        }
      }
    }
    integer(size, code) {
      const cmp = typeof code === 'number' && code < 0x60;
      const shift = code >= 0x86 && code <= 0x88;
      const reduce = code === 'all' || code === 'mask';
      const amount = shift && and(op(0xad, this.single(I32)), i64(size - 1));
      const [a, b] = this.take(shift || reduce ? 1 : 2);
      if (reduce) {
        const lanes = all(128 / size, k => {
          const x = bits(a, size, k);
          return code === 'mask' ? op(0x74, op(0xa7, shr(x, size - 1)), [0x41, k])
            : op(0x52, x, i64(0));
        });
        this.put(lanes.reduce((x, y) => op(code === 'mask' ? 0x72 : 0x71, x, y)));
        return;
      }
      const signed = [0x53, 0x55, 0x57, 0x59, 0x87].includes(code) || String(code).endsWith('_s');
      this.put(...pack(size, k => {
        const x = bits(a, size, k, signed), y = shift ? amount : bits(b, size, k, signed);
        if (cmp) return sub(i64(0), op(0xad, op(code, x, y)));
        if (typeof code === 'number') return op(code, x, y);
        if (code.startsWith('min') || code.startsWith('max')) {
          const c = (code.startsWith('min') ? 0x53 : 0x55) + (signed ? 0 : 1);
          return op(0x1b, x, y, op(c, x, y));
        }
        const cap = 2 ** (size - (signed ? 1 : 0));
        return clamp(op(code.startsWith('add') ? 0x7c : 0x7d, x, y), signed ? -cap : 0, cap - 1);
      }));
    }
    float(size, code) {
      const base = size === 32 ? 0x8b : 0x99, cmp = code < base, pseudo = typeof code === 'string';
      const [a, b] = this.take(cmp || pseudo || code >= base + 7 ? 2 : 1);
      this.put(...pack(size, k => {
        const x = bits(a, size, k), fx = toFloat(x, size);
        if (!b) {
          if (code === base) return mask(x, size - 1);
          if (code === base + 1) return op(0x85, x, i64(1n << BigInt(size - 1)));
          return fromFloat(op(code, fx), size);
        }
        const y = bits(b, size, k), fy = toFloat(y, size);
        if (cmp) return sub(i64(0), op(0xad, op(code, fx, fy)));
        if (pseudo) {
          const less = size === 32 ? 0x5d : 0x63;
          return op(0x1b, y, x, code === 'pmin' ? op(less, fy, fx) : op(less, fx, fy));
        }
        return fromFloat(op(code, fx, fy), size);
      }));
    }
    simd(code, r) {
      if (code <= 11 || (code >= 0x54 && code <= 0x5d)) this.memory(code, r);
      else if (code === 12) {
        const data = new DataView(r.take(16).buffer, r.bytes.byteOffset + r.at - 16, 16);
        this.put(i64(data.getBigInt64(0, true)), i64(data.getBigInt64(8, true)));
      } else if (code === 13) this.shuffle(r);
      else if (code >= 0x0f && code <= 0x14) {
        const n = [8, 16, 32, 64, 32, 64][code - 0x0f], t = [I32, I32, I32, I64, F32, F64][code - 0x0f];
        const half = splat(scalarBits(this.single(t), t), n);
        this.put(half, half);
      } else if (code >= 0x15 && code <= 0x22) {
        const [n, t, signed] = laneTypes[code - 0x15], k = r.byte();
        if (replaces.includes(code)) {
          const x = scalarBits(this.single(t), t);
          this.insert(this.take(1)[0], n, k, x);
        } else {
          const x = bits(this.take(1)[0], n, k, signed);
          this.put(t === I64 ? x : t === I32 ? op(0xa7, x) : toFloat(x, n));
        }
      } else if (code >= 0x4d && code <= 0x53) {
        const [a, b, c] = this.take(code === 0x52 ? 3 : code === 0x4d || code === 0x53 ? 1 : 2);
        const not = x => op(0x85, x, i64(-1));
        if (code === 0x53) this.put(op(0x52, or(get(a[0]), get(a[1])), i64(0)));
        else for (let h = 0; h < 2; h++) {
          const x = get(a[h]), y = b && get(b[h]), z = c && get(c[h]);
          this.put(code === 0x4d ? not(x) : code === 0x4f ? and(x, not(y))
            : code === 0x52 ? or(and(x, z), and(y, not(z))) : op({ 0x4e: 0x83, 0x50: 0x84, 0x51: 0x85 }[code], x, y));
        }
      } else if (intOps.has(code)) this.integer(...intOps.get(code));
      else if (floatOps.has(code)) this.float(...floatOps.get(code));
      else if ([0x65, 0x66, 0x85, 0x86].includes(code)) {
        const vs = this.take(2), n = code < 0x80 ? 8 : 16, half = 64 / n, signed = !!(code & 1);
        const cap = 2 ** (n - (signed ? 1 : 0));
        this.put(...pack(n, k => clamp(bits(vs[k >= half ? 1 : 0], 2 * n, k % half, true), signed ? -cap : 0, cap - 1)));
      } else if ([0x87, 0xa7, 0xc7, 0x9c, 0xbc, 0xdc].some(k => code >= k && code < k + 4)) {
        const [first, n] = [[0x87, 16], [0xa7, 32], [0xc7, 64], [0x9c, 16], [0xbc, 32], [0xdc, 64]].find(([k]) => code >= k && code < k + 4);
        const mul = [0x9c, 0xbc, 0xdc].includes(first), [a, b] = this.take(mul ? 2 : 1);
        const flags = code - first, x = (v, k) => bits(v, n / 2, k + (flags & 1 ? 128 / n : 0), flags < 2);
        this.put(...pack(n, k => mul ? op(0x7e, x(a, k), x(b, k)) : x(a, k)));
      } else if (code === 0x82 || code === 0xba) {
        const [a, b] = this.take(2), mul = k => op(0x7e, bits(a, 16, k, true), bits(b, 16, k, true));
        this.put(...(code === 0x82 ? pack(16, k => clamp(op(0x87, op(0x7c, mul(k), i64(16384)), i64(15)), -32768, 32767))
          : pack(32, k => op(0x7c, mul(2 * k), mul(2 * k + 1)))));
      } else if (code === 0x5f || (code >= 0xf8 && code <= 0xfb)) {
        const [a] = this.take(1);
        this.put(...pack(code === 0x5f ? 64 : 32, k => {
          const x = bits(a, 32, k);
          if (code === 0x5f) return fromFloat(op(0xbb, toFloat(x, 32)), 64);
          if (code < 0xfa) return op(0xad, [...toFloat(x, 32), 0xfc, code - 0xf8]);
          return fromFloat(op(0xb2 + (code - 0xfa), op(0xa7, x)), 32);
        }));
      } else throw new Error('scalar wasm: unsupported SIMD opcode 0x' + code.toString(16));
    }
  }

  // Scalar instruction immediates in the engine and the renderer. Refuse new
  // encodings, rather than risk interpreting an immediate as an opcode.
  function skipScalar(op, r) {
    if (op === 2 || op === 3 || op === 4 || op === 6) {
      check(r.bytes[r.at] !== V128, 'vector block signature');
      r.skipLeb();
    } else if ([7, 8, 9, 12, 13, 16, 18, 20, 21, 24, 0xd2, 0xd5, 0xd6].includes(op) || (op >= 0x20 && op <= 0x26)) r.u32();
    else if (op === 14) { const n = r.u32(); for (let i = 0; i <= n; i++) r.u32(); }
    else if (op === 17 || op === 19) { r.u32(); r.u32(); }
    else if (op === 28) { const n = r.u32(); check(!r.take(n).includes(V128), 'vector select'); }
    else if (op >= 0x28 && op <= 0x3e) { check(r.u32() <= 3, 'scalar memarg'); r.u32(); }
    else if (op === 0x3f || op === 0x40) r.u32();
    else if (op === 0x41 || op === 0x42 || op === 0xd0) r.skipLeb();
    else if (op === 0x43 || op === 0x44) r.take(op === 0x43 ? 4 : 8);
    else if (op === 0xfc) {
      const k = r.u32();
      check(k <= 17, 'unsupported 0xfc opcode ' + k);
      if ([8, 10, 12, 14].includes(k)) r.u32();
      if (k >= 8) r.u32();
    } else if (op === 0xfe) {
      const k = r.u32();
      if (k === 3) r.u32();
      else { check(k <= 2 || (k >= 16 && k <= 78), 'unsupported atomic opcode ' + k); r.u32(); r.u32(); }
    } else check(op <= 1 || [5, 10, 11, 15, 25, 26, 27, 0xd1, 0xd3, 0xd4].includes(op) || (op >= 0x45 && op <= 0xc4),
      'unsupported opcode 0x' + op.toString(16));
  }
  function body(bytes, params, seen, vectorStack, origin) {
    // Most functions contain no SIMD, even as an immediate byte.
    if (!bytes.includes(0xfd) && !bytes.includes(V128)) return bytes;
    const r = new Reader(bytes), locals = r.vector(() => [r.u32(), r.byte()]);
    const scalar = new Map(), vectors = new Map(), groups = [];
    let index = params, newIndex = index;
    for (const [count, type] of locals) {
      groups.push([type === V128 ? 2 * count : count, type === V128 ? I64 : type]);
      for (let i = 0; i < count; i++, index++, newIndex++) {
        scalar.set(index, newIndex);
        if (type === V128) { vectors.set(index, newIndex); newIndex++; }
      }
    }
    const l = new Lower(newIndex);
    let changed = vectors.size > 0;
    while (r.more) {
      const at = r.at, code = r.byte();
      if (code === 0xfd) {
        const k = r.u32();
        seen?.add(k);
        l.simd(k, r);
        changed = true;
      } else if (vectorStack?.has(bytes.byteOffset - origin + at)) {
        if (code === 0x1a) l.put([0x1a, 0x1a]);
        else {
          if (code === 0x1c) { check(r.u32() === 1 && r.byte() === V128, 'invalid vector select type'); }
          else check(code === 0x1b, 'invalid vector stack offset');
          const c = l.single(I32), [a, b] = l.take(2);
          l.put(...a.map((t, h) => op(0x1b, get(t), get(b[h]), c)));
        }
        changed = true;
      } else if (vectors.size && code >= 0x20 && code <= 0x22) {
        const k = r.u32(), t = vectors.get(k);
        if (t === undefined) l.put([code, ...uleb(scalar.get(k) ?? k)]);
        else if (code === 0x20) l.put(get(t), get(t + 1));
        else {
          l.put(set(t + 1), set(t));
          if (code === 0x22) l.put(get(t), get(t + 1));
        }
      } else {
        skipScalar(code, r);
        l.put(bytes.subarray(at, r.at));
      }
    }
    if (!changed) return bytes;
    groups.push([7, I64], [1, I32], [1, F32], [1, F64]);
    return Uint8Array.from([...uleb(groups.length), ...groups.flatMap(([n, t]) => [...uleb(n), t]), ...l.code]);
  }
  function concat(parts) {
    const b = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) { b.set(p, at); at += p.length; }
    return b;
  }
  function lower(bytes, seen, vectorStack) {
    const r = new Reader(bytes), header = r.take(8), parts = [header];
    check(header.join() === '0,97,115,109,1,0,0,0', 'expected a core wasm module');
    let types = [], funcs = [];
    while (r.more) {
      const at = r.at, id = r.byte(), payload = r.take(r.u32()), s = new Reader(payload);
      if (id === 1) types = s.vector(() => {
        check(s.byte() === 0x60, 'expected function type');
        const args = s.take(s.u32()), res = s.take(s.u32());
        check(!args.includes(V128) && !res.includes(V128), 'vector function signature');
        return args.length;
      });
      if (id === 3) funcs = s.vector(() => s.u32());
      if (id === 10) {
        let i = 0;
        const bodies = s.vector(() => {
          const bin = body(s.take(s.u32()), types[funcs[i++]], seen, vectorStack, bytes.byteOffset);
          return [uleb(bin.length), bin];
        });
        const code = concat([uleb(bodies.length), ...bodies.flat()]);
        parts.push([10, ...uleb(code.length)], code);
      } else if (!(id === 0 && new TextDecoder().decode(s.take(s.u32())) === 'target_features')) parts.push(bytes.subarray(at, r.at));
    }
    return concat(parts);
  }
  return lower;
})();
