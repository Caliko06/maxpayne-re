// Compiles the functions of a frame before the woken game calls them (web/born.js). Chrome compiles a wasm function at its first call:
// the first frame spent 50 of its 55 ms on that, one function after another (2026-12-25). Several workers of this file share the list.
// A call is the only way to ask for it, so each function is called here on an instance of its own, over an empty private memory, with
// arguments past its end: it dies at its first access. The machine code belongs to the module, so the game's instance has it too.
'use strict';
function warm({ modules: [mod, deferred], slots, k, n }) {
  const t0 = performance.now(), no = () => { throw 0; }, imports = {}; let memory = null, ran = 0;
  for (const x of WebAssembly.Module.imports(mod)) {
    const m = imports[x.module] ||= {};
    m[x.name] = x.kind === 'memory' ? memory = new WebAssembly.Memory({ initial: 1024, maximum: 30720, shared: true })
      : x.kind === 'table' ? new WebAssembly.Table({ initial: 0, element: 'anyfunc' }) : x.kind === 'tag' ? new WebAssembly.Tag({ parameters: [] }) : x.kind === 'global' ? new WebAssembly.Global({ value: 'i32', mutable: true }, 0) : no;
  }
  const main = new WebAssembly.Instance(mod, imports).exports;
  new WebAssembly.Instance(deferred, { primary: main });
  const table = Object.values(main).filter(x => x instanceof WebAssembly.Table).sort((a, b) => b.length - a.length)[0], t1 = performance.now();
  for (let i = k; i < slots.length; i += n) {
    const f = table.get(slots[i]);
    if (f) { try { f(...Array(f.length).fill(-1024)); } catch { /* as meant */ } ran++; }
  }
  postMessage({ ready: t1 - t0, ran, ms: performance.now() - t1 });
}
// Worker 0 reads the engine kept beside the world (44 MB from here and compiled is 30 ms, from the HTTP cache 65: tools/wasm_lab.mjs)
// and passes it on to the page and to the others.
onmessage = async ({ data: m }) => {
  if (m.from) { m.from.onmessage = ({ data }) => warm({ ...data, ...m }); return; }
  try {
    const d = m.urls ? null : await (await navigator.storage.getDirectory()).getDirectoryHandle('born');
    const read = async k => {
      // Scalar worlds use the versioned HTTP cache so the shared OPFS engine files cannot mix variants.
      if (m.urls) {
        const res = await fetch(m.urls[k], { cache: 'force-cache' });
        if (!res.ok) throw new Error(`warm engine HTTP ${res.status}`);
        return new Uint8Array(await res.arrayBuffer());
      }
      const n = 'engine' + k;
      const f = await d.getFileHandle(n); let h; for (let k = 0; !h; k++) try { h = await f.createSyncAccessHandle(); } catch (e) { if (k > 200) throw e; await new Promise(r => setTimeout(r, 10)); }      // the page before a reload may still hold it
      const b = new Uint8Array(h.getSize());
      try { if (h.read(b, { at: 0 }) !== b.length) throw new Error('short read'); } finally { h.close(); }
      postMessage({ read: b.length });
      return b;
    };
    const [modules, slots] = await Promise.all([Promise.all([0, 1].map(k => read(k).then(b => WebAssembly.compile(b)))), read(2).then(b => new Uint32Array(b.buffer), () => new Uint32Array(0))]);
    postMessage({ modules });
    for (const p of m.to) p.postMessage({ modules, slots });
    warm({ modules, slots, k: 0, n: m.n });
  } catch (e) { postMessage({ error: String(e?.message || e) }); }
};
