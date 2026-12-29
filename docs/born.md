# The page opens on the running game (live; `?born=0` turns it off)
web/store.js keeps the running game in OPFS every 20 s, on Esc and when the tab goes away (changed 4 KB pages only, 2-8 ms); web/born.js wakes it on the next visit behind Continue / Menu.
Desktop threaded engine only: not phones, lite or co-op. A deploy with a new engine drops the kept world; saves stay.
- Speed: lab 155 ms to the first picture (median of 11). Players' PCs: 3.6 s for half, 7.2 s for one in ten: they read 250 MB or more from disk (that the disk is the cause is inferred).
  It goes on while bytes arrive, gives up after 20 s without any, and shows the last picture (localStorage `mp.born.pic`) and a byte bar. Until 2026-12-27 it gave up at 8 s: 162 of 551 PC visits.
- Disk: largest textures go to OPFS born/hd.<n>, at most 256 MB and a quarter of the free room (web/gpu_worker.js openFar). A game save without room makes the kept world give its own back (web/opfs.js, MPBorn.yield).
  With `?jtex=0` most of the largest textures are lost after a wake or a GPU loss; the default BC7 textures come back whole. WebGL 2 has no such file and loses them.
- NEXT for slow disks: world.<s> (136 MB) is read whole before the engine starts, gzip -1 makes it 49 MB; at 15 MB/s it is 11.4 of the 12.4 s. gpu.<s> reads 88 MB before a first picture that needs 27 of 440 textures (bornKeep `bytes`).
- Checks (DIST=<package>): tools/born_player.mjs (a visit), born_kill.mjs (56 kills), born_lose.mjs (GPU loss, KILL=1 dead process), born_full.mjs [port] [dist] [level] (full disk, EARLY=1), born_auto.mjs, born.mjs, moment.mjs.
  Slow PC: tools/slowboot.mjs --kinds born --disk 15 --click 1. NOT TRIED: a visible Chrome, Safari, Firefox, Windows.

# A first visitor wakes in a world the package brings (`?seed=1`; every fitting first visit when built with SEED_ON=1; `?seed=0` off)
window.RN_SEED in the page and packs/seed-<level>-<hash>/*.br: the first control of part0_level1, taken from this very engine. Who gets it: web/born.js (`G`). Everyone else, and any failure, gets the usual start.
Not for: another language than English, phones, 4 GB PCs, Firefox, no WebGPU, no OPFS, an engine it was not made on. It is of one picture size (the dump's, 1920x1080): other screens scale it.
- Make it (Mac with WebGPU, a package of this engine served on 5356): URL=http://localhost:5356/ DUMP=build/seed-dump node tools/seed_dump.mjs; node tools/lab/seed_jpeg.mjs build/seed-dump build/packs/part0_level1-hd-<id> http://localhost:5356/;
  then tools/build_public.py again takes build/seed-dump in, or by hand: node tools/firstframe_seed.mjs build/seed-dump <package>. A dump of an older engine is left out with a WARNING.
- Measure: tools/seed_visit.mjs (MODE=seed|menu). Who gets it and every fallback: tools/seed_check.mjs.

# Fast mode (`?mid=1`, the default on a desktop with WebGPU since 2026-12-25)
- part2_level2b against the build before: energy 407 / 686 mW, memory 1,700 / 2,165 MB, mouse to picture 10 / 57 ms, key to picture 69 / 66 ms. CPU time is not a gain to promise.
- The guard band (docs/debug.md) keeps walls and HUD whole on fast turns: 0 of 522 pictures bad on five maps, 280 of 1020 had holes without it.
- Compare builds with tools/verify.mjs new=<package> live=<package> (real New Game, both at once). Run both launch orders: waits follow the order, not the build. From New Game it writes 4 GB a browser. Look at its pictures.
  tools/mid/eye.mjs takes one browser at a time (evenness, energy). The campaign chain jumps between levels: it finds errors, it does not prove play.
