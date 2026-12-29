// Waits until the player really has control in a ?level= page: the loading screen gone, the autopilot (web/ffwd.js) done, game mode, controls
// free for <ms>. The game itself is in play and in control under the loading screen too, at 4x: a run that starts there measures nothing.
export const playing = (page, ms = 2500, timeout = 150000) => page.waitForFunction(ms => {
  const s = window.MPFF?.read?.(), boot = document.getElementById('boot');
  const ok = s?.mode === 3 && (s.control & 7) === 1 && MPFF.state.state === 'idle' && !(boot && boot.checkVisibility?.({ opacityProperty: true }));
  window.__since = ok ? window.__since || performance.now() : 0; return __since && performance.now() - __since > ms;
}, ms, { timeout, polling: 100 });
