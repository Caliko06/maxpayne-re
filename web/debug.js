// ?debug=1: a panel for players and forks. Level pick, the one-key cheats (host/cheats.c via input.js DIK map), RN_* env,
// the live log and the session download (telemetry.js F10). Page-only: the engine and the original code are unchanged.
(() => {
  const q = new URLSearchParams(location.search);
  if (!q.has('debug')) return;
  const LEVELS = ['part0_level1','part1_level1','part1_level1b','part1_level2','part1_level2b','part1_level3','part1_level3b',
    'part1_level4','part1_level5','part1_level6','part2_level0','part2_level1','part2_level2','part2_level2b','part2_level3',
    'part2_level4','part3_level1','part3_level2','part3_level2b','part3_level3','part3_level4','part3_level5','part3_level5b',
    'part3_level6','part3_level7'];   // web/level_hint.tsv column 1
  const css = document.createElement('style');
  css.textContent = `#dbg{position:fixed;top:8px;right:8px;z-index:99999;width:340px;max-height:70vh;display:flex;flex-direction:column;
    gap:6px;padding:8px;background:rgba(10,12,14,.88);color:#cfd6dc;font:12px/1.35 ui-monospace,Menlo,monospace;border:1px solid #333;border-radius:6px}
    #dbg.min>*:not(header){display:none} #dbg header{display:flex;justify-content:space-between;cursor:pointer;color:#fff}
    #dbg button,#dbg select,#dbg input{font:inherit;background:#1d2125;color:#e8e8e8;border:1px solid #3a3f44;border-radius:4px;padding:3px 6px}
    #dbg button:active{transform:scale(.97)} #dbg .row{display:flex;gap:4px;flex-wrap:wrap} #dbg input{flex:1;min-width:0}
    #dbg pre{margin:0;overflow:auto;flex:1;min-height:80px;max-height:40vh;white-space:pre-wrap;color:#9fb0bf}`;
  document.head.appendChild(css);
  const el = document.createElement('div');
  el.id = 'dbg';
  const cur = q.get('level') || '';
  el.innerHTML = `<header><b>debug</b><span id=dbgfps></span></header>
    <div class=row><select id=dbglvl>${LEVELS.map(l => `<option${l === cur ? ' selected' : ''}>${l}</option>`).join('')}</select>
      <button id=dbggo>load level</button></div>
    <div class=row><button data-k=Backquote>god</button><button data-k=Minus>all weapons</button><button data-k=Equal>noclip</button>
      <button data-k=F7>live numbers</button><button data-k=F8>mark</button><button data-k=F10>download log</button></div>
    <div class=row><input id=dbgenv placeholder="RN_* env, e.g. RN_JUMP=..." value="${(q.get('env') || '').replace(/"/g, '&quot;')}"><button id=dbgrun>reload</button></div>
    <pre id=dbglog></pre>`;
  const add = () => document.body.appendChild(el);
  document.body ? add() : addEventListener('DOMContentLoaded', add);
  el.querySelector('header').onclick = () => el.classList.toggle('min');
  // A new level drops &step: a milestone index belongs to the level it was picked for (web/ffwd.js stepsOf).
  const go = (k, v) => { const u = new URLSearchParams(location.search); v ? u.set(k, v) : u.delete(k); if (k === 'level') u.delete('step'); u.set('debug', '1'); location.search = u; };
  el.querySelector('#dbggo').onclick = () => go('level', el.querySelector('#dbglvl').value);
  el.querySelector('#dbgrun').onclick = () => go('env', el.querySelector('#dbgenv').value.trim());
  // The game reads keys on the canvas (input.js:103); a press then a release a frame later, like a player's tap.
  el.querySelectorAll('[data-k]').forEach(b => b.onclick = () => {
    const c = document.querySelector('canvas'), k = b.dataset.k, o = { code: k, key: k, bubbles: true };
    if (!c) return;
    c.dispatchEvent(new KeyboardEvent('keydown', o));
    setTimeout(() => c.dispatchEvent(new KeyboardEvent('keyup', o)), 50);
    c.focus();
  });
  const pre = el.querySelector('#dbglog'), fps = el.querySelector('#dbgfps');
  let n = 0, frames = 0, t0 = performance.now();
  (function tick() { frames++; requestAnimationFrame(tick); })();
  setInterval(() => {
    const t = performance.now();
    fps.textContent = `${(frames * 1000 / (t - t0)).toFixed(0)} fps (page)`; frames = 0; t0 = t;
    const L = typeof allLog !== 'undefined' ? allLog : [];   // index.html: the whole session log
    if (L.length !== n) { n = L.length; pre.textContent = L.slice(-60).join('\n'); pre.scrollTop = pre.scrollHeight; }
  }, 500);
})();
