#!/bin/bash
# A test package of this checkout with the engine in web/out (brotli 3, not for upload): tools/rescue/pkg.sh <game dir> <dist> [checkout with build/packs]
set -e
P=${3:-}; [ -d build/packs ] || { [ -n "$P" ] && mkdir -p build && cp -cR "$P/build/packs" build/packs; }
W=web/launcher/art2/private; [ -d $W ] || { [ -n "$P" ] && mkdir -p $W && cp "$P/$W/"* $W/; }
for f in maxpayne.wasm maxpayne.deferred.wasm lite/maxpayne.wasm; do
  node -e 'const z=require("zlib"),f=require("fs"),n=process.argv[1];f.writeFileSync(n+".br",z.brotliCompressSync(f.readFileSync(n),{params:{[z.constants.BROTLI_PARAM_QUALITY]:3}}))' web/out/$f &
done; wait
python tools/build_public.py --cdn --game "$1" --dist "$2" | tail -3
