// The page's notices, one full-screen family (.nt in web/launcher.css): a fatal stop, a browser that cannot run the game, the
// iPhone Home Screen guide (web/touch.js). The raw log stays behind F2; beacons and log lines stay English.
// T(key): this visitor's language from menu_<lang>.json "page" (tools/menu_lang.py checks it), else the English below or the key
// itself, so a notice reads even when nothing more can be downloaded.
'use strict';
const MP_GITHUB = 'https://github.com/Caliko06/maxpayne-re/issues';
const PAGE_EN = {
  join: '<u>GitHub here</u>, for the love of the game. Any feedback or requests are welcome!',
  stop: 'The game stopped', no: 'The game can’t run here',
  memory: 'The browser ran out of memory.', memoryDo: 'Close other tabs and apps, then play the lighter version.',
  memoryLast: 'Close other tabs and apps, then reload. This is already the lightest version.',
  gpu: 'The browser lost its connection to the graphics card.', gpuDo: 'Reload in compatibility mode. If it stops again, restart the browser.',
  gpuLast: 'Restart the browser. If it stops again, update the graphics driver.',
  net: 'Part of the game did not download.', netDo: 'Check your connection and reload.',
  storage: 'The browser could not use its storage.', storageDo: 'Free some space, leave private browsing if you are in it, and reload.',
  game: 'The game closed with an error of its own.', engine: 'The game failed inside. It was nothing you did.',
  unknown: 'We don’t know why. The error does not say.', again: 'Reload and load your last save. If it stops in the same place, try another browser.',
  kept: 'Your saves are still here. What you played after the last one is lost.', held: 'Your place is saved in this tab. Reload to continue from here.',
  gone: 'This browser keeps no saves, so reloading starts over.',
  killed: 'The last tries closed while loading, probably for lack of memory. Starting a lighter version.',
  reload: 'Reload', lighter: 'Lighter version', webgl2: 'Compatibility mode', report: 'Copy report', log: 'Technical log',
  link: 'Copy link', chrome: 'Open in Chrome', tab: 'Open in its own tab', copied: 'Copied', failed: 'Could not copy',
  rHttp: 'This address is not secure.|Open the game over https://.', rSimd: 'This browser or processor is too old for the game.|Update the browser, or try a newer device.',
  rFrame: 'The game can’t run inside another page.|Open it in its own tab.', rApp: 'This app’s built-in browser can’t run the game.|Open it in Chrome.',
  rView: 'This browser window can’t run the game.|Open the link in Chrome or Safari, outside other apps and without a proxy or VPN.',
  rLoad: 'The graphics did not finish starting.|Reload the page.', rCrash: 'The browser turned the graphics card off after a crash.|Close every browser window, then open it again.',
  r32: 'This 32-bit browser can’t use your graphics card.|Install 64-bit Chrome from google.com/chrome.',
  soft: 'Playing without a graphics card. Turn on graphics acceleration in the browser for a better picture',
    rOff: 'The browser is not using a graphics card.|Turn on graphics acceleration in Settings > System and restart the browser. Already on? Update the graphics driver.',
  rNone: 'This browser has no graphics card to use.|Try another browser or device. Remote desktops and virtual machines often have none.',
  rOld: 'The graphics card or its driver is too old.|Update the graphics driver and the browser.',
  gHead: 'Play full screen', gSub: 'Add the game to your Home Screen and it opens without the browser bars.',
  g1: 'Tap <b>Share</b> {s}. It is in the browser bar or inside <b>···</b>.', g2: 'Scroll down and tap <b>Add to Home Screen</b> {a}.',
  g3: 'Leave <b>Open as Web App</b> on and tap <b>Add</b>.', gNote: 'Do it before you start: the Home Screen game keeps its own saves.',
  aSub: 'This app’s browser can’t add the game to your Home Screen. Safari can.', a1: 'Copy the link.', a2: 'Open <b>Safari</b> and paste it in the address bar.',
  a3: 'Tap the full screen button there.', stay: 'Keep playing here', turn: 'Turn your phone sideways', full: 'Go full screen',
  skip: 'Skip', retry: 'Try again', hudReset: 'Reset', hudDone: 'Done',
  langHead: 'Language', langNote: 'Changing the language reloads the page.', langPlayNote: 'Changing the language reloads the page. Save your game first.', close: 'Close',
};
const T = (k, v) => (window.MP_PAGE?.[k] || PAGE_EN[k] || k).replace(/\{(\w+)\}/g, (m, x) => v && x in v ? v[x] : m);
window.MPStop = (() => {
  // Only names a cause the stop's own text states; anything else is 'unknown'.
  function classify(s) {
    if (/out of (guest )?memory|\bOOM\b|allocation failed|could not allocate|cannot (enlarge|allocate) memory|no memory size fits|memory\.grow/i.test(s)) return 'memory';
    if (/MessageBoxA/.test(s)) return 'game';
    if (/^STOP (webgpu|gpuw?|gpu(_worker)?\.js|soft\.js)\b|device lost|context lost/i.test(s)) return 'gpu';
    if (/failed to fetch|load failed|network ?error|HTTP (status )?\d{3}|requires a callable|Import #\d+|incorrect response MIME/i.test(s)) return 'net';
    if (/QuotaExceeded|\[quota\]|NotReadableError|NoModificationAllowed|storage (is )?(full|off|denied)/i.test(s)) return 'storage';
    if (/RuntimeError|Aborted\(|wasm abort|\(at [0-9a-f]{8} tid/i.test(s)) return 'engine';
    return 'unknown';
  }
  // One notice. body: HTML of our own strings. acts: [label key, function or address]; the first is the action, 'log' and 'report'
  // sit apart. The keyboard is the notice's while it is on screen; onEscape: it can be left.
  function page(id, head, body, acts, note = '', onEscape = null) {
    const el = document.createElement('div');
    el.id = id; el.className = 'nt'; el.lang = window.MP_LANG;
    el.setAttribute('role', onEscape ? 'dialog' : 'alertdialog'); el.setAttribute('aria-modal', 'true');
    el.setAttribute('aria-labelledby', id + '-h'); el.setAttribute('aria-describedby', id + '-b');
    el.innerHTML = `<h1 id="${id}-h">${T(head)}</h1><div class="nt-b" id="${id}-b">${body}</div><div class="nt-a">${
      acts.map(([k, to]) => typeof to === 'string' ? `<a href="${to.replace(/["<>]/g, encodeURIComponent)}" data-act="${k}">${T(k)}</a>` : `<button type="button" data-act="${k}">${T(k)}</button>`).join('')
      }${note && `<p>${note}</p>`}</div>`;
    const all = [...el.querySelectorAll('[data-act]')];
    all.forEach((b, i) => b.addEventListener('click', () => { if (b.dataset.act === 'chrome') MPCrash.tap('intent'); acts[i][1].call?.(null, b); }));
    for (const e of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'touchstart', 'touchend', 'wheel']) el.addEventListener(e, x => x.stopPropagation());
    for (const type of ['keydown', 'keyup']) addEventListener(type, e => {
      if (!el.getClientRects().length) return;           // closed, or under the log
      e.stopImmediatePropagation();
      if (type === 'keyup') return;
      if (e.key === 'Escape') onEscape?.();
      else if (e.key === 'Tab') { e.preventDefault(); all[(all.indexOf(document.activeElement) + (e.shiftKey ? -1 : 1) + all.length) % all.length].focus(); }
    }, true);
    document.body.append(el);
    return el;
  }
  const open = el => { document.exitPointerLock?.(); el.hidden = false; el.querySelector('[data-act]').focus({ preventScroll: true }); };
  async function copy(text, b) {
    let ok = true;
    try { await navigator.clipboard.writeText(text); } catch {
      const x = Object.assign(document.createElement('textarea'), { value: text });
      b.after(x); x.select(); try { ok = document.execCommand('copy'); } catch { ok = false; } x.remove(); b.focus();
    }
    b.textContent = T(ok ? 'copied' : 'failed');
    if (!ok && text.length < 300) prompt('', text);         // a link the player can still copy by hand
  }
  const two = (why, todo, more) => `<p class="nt-l">${why}</p><div><p>${todo}</p>${more ? `<p class="nt-d">${more}</p>` : ''}</div>`;
  const reload = () => location.reload();

  // A browser that cannot run the game. text: 'cause|advice'.
  function refuse(text, acts = [['reload', reload]]) { open(page('mpstop', 'no', two(...text.split('|')), acts)); }

  let timer = 0, up = false;
  // ctx: { playing, next: the next lighter profile or '', gl2: WebGL 2 is worth a try, held: the place crosses a reload, ephemeral, recovering(), report() }
  // Recovery that reloads by itself decides within 700 ms (WebGL 2, the page and engine of two builds): never a flash.
  function show(stop, ctx) { clearTimeout(timer); timer = setTimeout(() => { if (!up && !ctx.recovering()) render(stop, ctx); }, 700); }
  function render(stop, ctx) {
    up = true;                                          // the first stop is the cause; later ones are its echo
    const kind = classify(stop), DO = { reload,
      lighter() { const u = new URL(location.href); u.searchParams.set('profile', ctx.next); location.replace(u); },
      webgl2() { try { sessionStorage.setItem('mp.forceWebGL2', '1'); } catch { /* storage off */ } reload(); },
      report: b => copy(`Max Payne: ${kind}\n${stop}\n\n${ctx.report()}`, b),
      log: () => document.body.classList.add('dbg') };
    const quote = kind === 'game' ? stop.replace(/^[\s\S]*MessageBoxA\s+/, '').replace(/"/g, '').slice(0, 160).replace(/[&<>]/g, c => `&#${c.charCodeAt()};`) : '';
    const todo = kind === 'memory' ? (ctx.next ? 'memoryDo' : 'memoryLast') : kind === 'gpu' ? (ctx.gl2 ? 'gpuDo' : 'gpuLast') : T(kind + 'Do') === kind + 'Do' ? 'again' : kind + 'Do';
    const keep = ctx.held ? 'held' : !ctx.playing ? '' : ctx.ephemeral ? 'gone' : 'kept';
    const acts = ['reload'];
    if (kind === 'gpu') { if (ctx.gl2) acts.unshift('webgl2'); } else if (ctx.next && kind !== 'net' && kind !== 'storage') acts[kind === 'memory' ? 'unshift' : 'push']('lighter');
    if (ctx.held) acts.sort((a, b) => (b === 'reload') - (a === 'reload'));
    const el = page('mpstop', 'stop', two(T(kind) + (quote && `<q>${quote}</q>`), T(todo), keep && T(keep)), [...acts, 'report', 'log'].map(a => [a, DO[a]]),
      `<a href="${MP_GITHUB}" target="_blank" rel="noopener" style="color:inherit;text-decoration:none">${T('join')}</a>`);
    el.dataset.kind = kind;
    open(el);
  }
  const LANG_NAMES = [['en', 'English'], ['es', 'Español'], ['pt', 'Português'], ['de', 'Deutsch'], ['fr', 'Français'], ['it', 'Italiano'],
    ['nl', 'Nederlands'], ['pl', 'Polski'], ['cs', 'Čeština'], ['tr', 'Türkçe'], ['ru', 'Русский'], ['uk', 'Українська']];
  let langDlg = null;
  function pickLang() {
    if (langDlg) { langDlg.remove(); langDlg = null; }
    const inLevel = !!(window.MPFF?.read?.()?.level);
    const close = () => { if (langDlg) { langDlg.hidden = true; document.getElementById('screen')?.focus?.({ preventScroll: true }); } };
    const btns = LANG_NAMES.map(([c, label]) => `<button type="button" data-lang="${c}"${c === window.MP_LANG ? ' aria-current="true" style="outline:2px solid currentColor"' : ''}>${label}</button>`).join('');
    langDlg = page('mplang', 'langHead', `<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:8px;max-width:560px">${btns}</div>`,
      [['close', close]], T(inLevel ? 'langPlayNote' : 'langNote'), close);
    langDlg.querySelectorAll('[data-lang]').forEach(b => b.addEventListener('click', () => {
      const code = b.dataset.lang;
      try { localStorage.setItem('mp.lang', code); } catch {}
      if (code === window.MP_LANG) return close();
      const u = new URL(location.href);
      u.searchParams.delete('lang');
      location.replace(u.href);
    }));
    open(langDlg);
  }
  window.MPPickLang = pickLang;
  return { show, refuse, page, open, copy, pickLang };
})();
