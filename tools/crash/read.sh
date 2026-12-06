#!/bin/sh
# The crash reports maxpayne.cc sent, one UTC day (default today): count per class, stop line and browser, then the newest 3 in full.
# Usage: tools/crash/read.sh [YYYY-MM-DD]   (needs the rclone remote r2:, read only)
D=${1:-$(date -u +%F)}
rclone cat "r2:maxpayne-crash/$D/" | PYTHONPATH="$(dirname "$0")/../analytics" python3 -c '
import sys, json, collections
from pull import klass, browser
rows = [json.loads(l) for l in sys.stdin if l.strip()]
print(len(rows), "reports")
c = collections.Counter((klass(r), (r.get("stop") or "")[:90], browser(r.get("ua") or "")) for r in rows)
for k, n in c.most_common(20): print(n, " | ".join(k))
for r in rows[-3:]: print(json.dumps(r, indent=1)[:3000])'
