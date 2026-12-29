#!/bin/bash
# On the second machine, from the copied checkout: records one frame of each level (LEVELS) and runs the variants on it.
# bash tools/lab/aa_air.sh setup | capture <level> <secs> | sheet <level> <variant> ...
set -e; export PATH=$HOME/mp/node/bin:$PATH; S=$HOME/mp/final-src
export RN_CHROME=${RN_CHROME:-$( [ -x $HOME/.local/bin/chrome-bot ] && echo $HOME/.local/bin/chrome-bot || echo "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")}
case $1 in
setup) mkdir -p build/cap; [ -d web/out ] || cp -cR $S/web/out web/out; ln -sfn $S/node_modules node_modules; ln -sfn $S/build/img build/img; for x in launcher maps; do [ -d $S/build/$x ] && cp -cR $S/build/$x build/ || true; done
  curl -s -o /dev/null localhost:5261/ || (nohup python3 tools/serve.py ~/Games/maxpayne-cc 5261 > build/s5261.log 2>&1 &); sleep 2; curl -s -o /dev/null -w 'serve %{http_code}\n' localhost:5261/; echo chrome: $RN_CHROME;;
capture) L=$2; TAG=$L RN_VIEW=1280x590 node tools/soft_capture.mjs "http://127.0.0.1:5261/?crash=0&nolauncher=1&nomovies=1&gpuworker=0&mid=0&gl=webgl2&jpg=0&jtex=0&profile=compact&level=$L&env=RN_SCREEN=1388x640" build/cap "$L@${3:-4}" 1 2>&1 | tail -1;;
sheet) L=$2; shift 2; node tools/lab/aa_sheet.mjs build/cap/$L.pkt build/sheet-$L "$@";;
esac
