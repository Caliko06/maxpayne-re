// Playwright's WebKit has no --mute-audio: the OWNER heard the game (2026-12-27). Every WebKit context goes through mute(ctx) before its first page.
// The page's sound still runs (clock, worklet, meters), but what reaches the speakers passes a gain of 0.
export const mute = ctx => ctx.addInitScript(() => {
  const real = AudioNode.prototype.connect, quiet = new WeakMap();
  AudioNode.prototype.connect = function (to, ...rest) {
    if (!(to instanceof AudioDestinationNode)) return real.call(this, to, ...rest);
    let g = quiet.get(to); if (!g) { g = to.context.createGain(); g.gain.value = 0; real.call(g, to); quiet.set(to, g); }
    real.call(this, g, ...rest); return to;
  };
  const play = HTMLMediaElement.prototype.play; HTMLMediaElement.prototype.play = function () { this.muted = true; this.volume = 0; return play.call(this); };
  globalThis.__MUTED = true;
});
