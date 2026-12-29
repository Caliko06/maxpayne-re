#!/usr/bin/env python3
"""Max Payne (maxpayne.cc) analytics: funnel and crash beacons into one data file the summary page renders.
Ported from RE-NFSU tools/analytics/pull.py. Sources (all read, nothing typed by hand):
  1. r2:maxpayne-crash: funnel beacons (mp-funnel-1: did the game reach play?) and crash reports (mp-crash-1),
     written by tools/crash/worker.js. Read with rclone (read only).
  2. Cloudflare zone traffic (httpRequests1hGroups, zone maxpayne.cc) and Web Analytics (RUM) when the zone has a site.
Offline (no Cloudflare, no credentials):
  --local-dir DIR  a bucket tree: DIR/funnel/YYYY-MM-DD/HHMMSS-id.json and DIR/YYYY-MM-DD/HHMMSS-id.json
  --ndjson FILE    one beacon per line (a dev capture such as build/crash_test.ndjson); the row's format says funnel or crash
  Offline runs take every row; the window is the rows' own first..last hour.
Usage: set -a; . ~/.config/cloudflare/credentials.env; set +a; python3 tools/analytics/pull.py [hours=48]
       python3 tools/analytics/pull.py --local-dir <dir> | --ndjson <file> [--out <dir>]
Writes <out>/data.js (default out/analytics/, gitignored: visitor data) and copies simple.html to <out>/index.html.
compare.py and phases.py import the functions below."""
import argparse, collections, datetime as dt, json, os, re, shutil, subprocess, sys, tempfile, urllib.parse, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
OUT = os.path.join(ROOT, "out/analytics")
BUCKET = "r2:maxpayne-crash"
ZONE_NAME = "maxpayne.cc"
EVS = ("open", "run", "stop", "left", "tap", "perf", "perf2")
WEB_DIMS = ("refererHost", "countryName", "deviceType", "userAgentBrowser", "userAgentOS", "requestPath")
ZONE_SUMS = ("requests", "cachedRequests", "bytes", "cachedBytes", "pageViews", "threats")
# Funnel fields the page breaks conversion down by (web/ funnel beacon, tools/crash/worker.js FUNNEL_FIELDS)
DIMS = ("profile", "compact", "nomovies", "device", "os", "br", "gpu", "opfs")
iso = lambda t: t.strftime("%Y-%m-%dT%H:%M:%SZ")
parse_iso = lambda s: dt.datetime.strptime(s[:19], "%Y-%m-%dT%H:%M:%S").replace(tzinfo=dt.timezone.utc)


# ---- Crash taxonomy. First match wins; the text is the error line and the file it came from (the boot log in head/tail
# always names WebGPU/OPFS, so it is not searched). One letter per class: the pages group by it.
CLASSES = [
    ("E foreign extension", ("chrome-extension://", "moz-extension://", "safari-web-extension://", "window.ethereum")),
    ("B no cross-origin isolation (COOP/COEP)", ("crossorigin", "cross-origin isolated", "sin aislamiento", "coop/coep", "sharedarraybuffer")),
    ("C WASM out of memory", ("webassembly.memory", "could not allocate", "heapalloc", "out of memory")),
    ("F network / wasm fetch", ("wasm load", "failed to fetch", "networkerror", "load failed")),
    ("D GPU unsupported or lost", ("no graphics adapter", "device lost", "webgpu", "webgl")),
    ("A audio", ("audio.js", "audioworklet", "audiocontext")),
    ("S storage (OPFS / saves)", ("local storage", "opfs", "quotaexceeded", "save")),
]


def stop_core(text):
    """Strip volatile thread/address info and JSON context from a STOP line for classification and grouping."""
    s = (text or "").strip()
    s = re.sub(r"\s*context\s+\{[^}]*\}\s*", " ", s)
    s = re.sub(r"\s*context\s+\{.*$", "", s)
    s = re.sub(r"^STOP\s+in\s+thread\s+[0-9a-f]+\s+at\s+[0-9a-f]+:\s*", "STOP ", s, flags=re.I)
    s = re.sub(r"\s*\(at\s+[0-9a-f]+\s+tid\s+[0-9a-f]+\)", "", s, flags=re.I)
    return " ".join(s.split())


def klass(r):
    text = f"{stop_core(r.get('stop'))} {r.get('filename') or ''}"
    low = text.lower()
    for name, keys in CLASSES:
        if any(k in low for k in keys):
            return name
    if r.get("opaque") or "script error" in low:
        return "I opaque Script error (iOS / cross-origin)"
    if "STOP" in text or re.search(r"runtimeerror|abort|exitprocess", low):
        return "H guest halt (STOP / RuntimeError / abort)"
    return "X other"


def browser(ua):
    if "iPhone" in ua or "iPad" in ua:
        return "iOS Safari"
    if "Edg/" in ua:
        return "Edge"
    if "Firefox" in ua:
        return "Firefox"
    if "Android" in ua:
        return "Android WebView" if "; wv" in ua else "Android Chrome"
    if "Chrome" in ua:
        return "Chrome"
    if "Safari" in ua:
        return "Safari"
    return ua.split("(")[0][:18] or "?"


# ---- Cloudflare (live mode only; offline runs never import credentials)
_cred, _site, _zone = {}, [], []


def cred():
    if not _cred:
        env_file = os.path.expanduser("~/.config/cloudflare/credentials.env")
        if os.path.exists(env_file) and ("CLOUDFLARE_API_TOKEN" not in os.environ or "CLOUDFLARE_ACCOUNT_ID" not in os.environ):
            for raw in open(env_file):
                s = raw.strip()
                if s and not s.startswith("#") and "=" in s:
                    k, v = s.split("=", 1)
                    os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))
        _cred.update(token=os.environ["CLOUDFLARE_API_TOKEN"], acct=os.environ["CLOUDFLARE_ACCOUNT_ID"])
    return _cred


def cf(path=None, query=None, variables=None):
    c = cred()
    url = "https://api.cloudflare.com/client/v4/" + (path or "graphql")
    data = json.dumps({"query": query, "variables": variables}).encode() if query else None
    req = urllib.request.Request(url, data=data, headers={"Authorization": "Bearer " + c["token"], "Content-Type": "application/json"})
    j = json.load(urllib.request.urlopen(req, timeout=60))
    if j.get("errors"):
        raise SystemExit(f"cloudflare: {j['errors']}")
    return j["result"] if path else j["data"]


def zone_id():
    if not _zone:
        _zone.append(cf(f"zones?name={ZONE_NAME}")[0]["id"])
    return _zone[0]


def site_tag():
    """The Web Analytics site of maxpayne.cc, or '' when the zone has none (then the page shows no visits)."""
    if not _site:
        _site.append(next((s["site_tag"] for s in cf(f"accounts/{cred()['acct']}/rum/site_info/list")
                           if s.get("ruleset", {}).get("zone_name") == ZONE_NAME), ""))
    return _site[0]


def rum(dim, since, now, limit=25):
    if not site_tag():
        return []
    q = """query($a:String!,$t:String!,$s:Time!,$u:Time!){viewer{accounts(filter:{accountTag:$a}){
      g:rumPageloadEventsAdaptiveGroups(limit:%d,filter:{siteTag:$t,datetime_geq:$s,datetime_lt:$u},orderBy:[sum_visits_DESC,count_DESC]){
        count sum{visits} dimensions{%s}}}}}""" % (limit, dim)
    g = cf(query=q, variables={"a": _cred["acct"], "t": site_tag(), "s": iso(since), "u": iso(now)})["viewer"]["accounts"][0]["g"]
    return [{"k": r["dimensions"][dim] or "", "visits": r["sum"]["visits"], "views": r["count"]} for r in g]


def web(since, now):
    w = {d: rum(d, since, now) for d in WEB_DIMS}
    w["hour"] = sorted(rum("datetimeHour", since, now, 100), key=lambda r: r["k"])
    return w


def zone(since, now):
    q = """query($z:String!,$s:Time!,$u:Time!){viewer{zones(filter:{zoneTag:$z}){
      h:httpRequests1hGroups(limit:200,filter:{datetime_geq:$s,datetime_lt:$u},orderBy:[datetime_ASC]){
        dimensions{datetime} sum{requests cachedRequests bytes cachedBytes pageViews threats}}}}}"""
    zh = cf(query=q, variables={"z": zone_id(), "s": iso(since), "u": iso(now)})["viewer"]["zones"][0]["h"]
    return zone_sum([{"k": r["dimensions"]["datetime"], **r["sum"]} for r in zh])


def zone_sum(hours):
    return {"hour": hours, "total": {k: sum(r[k] for r in hours) for k in ZONE_SUMS}}


def window(hours):
    now = dt.datetime.now(dt.timezone.utc).replace(minute=0, second=0, microsecond=0) + dt.timedelta(hours=1)
    return now - dt.timedelta(hours=hours), now


# ---- Beacon sources. Every row gets at_utc (server time) and lands in funnel or crash.
def key_time(day, name):
    """Server time from the object key: YYYY-MM-DD/HHMMSS-id.json (tools/crash/worker.js)."""
    try:
        return dt.datetime.strptime(day + name[:6], "%Y-%m-%d%H%M%S").replace(tzinfo=dt.timezone.utc)
    except ValueError:
        return None


def read_tree(root, since=None, now=None):
    """(funnel, crash) rows from a bucket tree on disk: funnel/<day>/*.json and <day>/*.json."""
    funnel, crash = [], []
    for dirpath, _, files in os.walk(root):
        rel = os.path.relpath(dirpath, root).split(os.sep)
        is_funnel = rel[0] == "funnel"
        day = rel[-1]
        for f in sorted(files):
            if not f.endswith(".json"):
                continue
            path = os.path.join(dirpath, f)
            t = key_time(day, f)
            for line in open(path, encoding="utf-8"):
                if not line.strip():
                    continue
                r = json.loads(line)
                tt = t or (parse_iso(r["ts"]) if r.get("ts") else dt.datetime.fromtimestamp(os.path.getmtime(path), dt.timezone.utc))
                if since and not (since <= tt < now):
                    continue
                r["at_utc"] = iso(tt)
                (funnel if is_funnel else crash).append(r)
    return funnel, crash


def read_ndjson(path):
    """(funnel, crash) rows from a newline-delimited capture. Time = the server `ts`, else the file's mtime."""
    funnel, crash, other = [], [], 0
    mtime = iso(dt.datetime.fromtimestamp(os.path.getmtime(path), dt.timezone.utc))
    for line in open(path, encoding="utf-8"):
        if not line.strip():
            continue
        r = json.loads(line)
        fmt = str(r.get("format") or "")
        r["at_utc"] = iso(parse_iso(r["ts"])) if r.get("ts") else mtime
        if "funnel" in fmt or (not fmt and r.get("ev") in EVS):
            funnel.append(r)
        elif "crash" in fmt:
            crash.append(r)
        else:
            other += 1
    if other:
        print(f"ndjson: {other} rows are neither funnel nor crash, skipped", file=sys.stderr)
    return funnel, crash


def r2(prefix, since, now):
    """Copy the UTC days the window touches from r2:maxpayne-crash, keep keys inside the window."""
    tmp = tempfile.mkdtemp(prefix="mp-analytics-")
    days = sorted({(since + dt.timedelta(hours=h)).strftime("%Y-%m-%d") for h in range(int((now - since).total_seconds() // 3600) + 1)})
    for d in days:
        subprocess.run(["rclone", "copy", f"{BUCKET}/{prefix}{d}/", os.path.join(tmp, prefix, d), "--transfers", "32", "-q"], check=True)
    funnel, crash = read_tree(tmp, since, now)
    shutil.rmtree(tmp)
    return funnel if prefix == "funnel/" else crash


def add_source_args(p):
    p.add_argument("--local-dir", help="read a bucket tree on disk instead of R2 (no Cloudflare calls)")
    p.add_argument("--ndjson", help="read a newline-delimited beacon capture instead of R2 (no Cloudflare calls)")
    p.add_argument("--out", default=OUT, help="where data.js and the page go (default out/analytics/)")


def offline(args):
    return bool(args.local_dir or args.ndjson)


def load(args, hours):
    """(funnel, crash, since, now). Offline: every row, window = first..last hour of the rows."""
    if not offline(args):
        since, now = window(hours)
        return r2("funnel/", since, now), r2("", since, now), since, now
    funnel, crash = [], []
    if args.local_dir:
        f, c = read_tree(args.local_dir)
        funnel += f
        crash += c
    if args.ndjson:
        f, c = read_ndjson(args.ndjson)
        funnel += f
        crash += c
    ts = [r["at_utc"] for r in funnel + crash] or [iso(dt.datetime.now(dt.timezone.utc))]
    since = parse_iso(min(ts)).replace(minute=0, second=0)
    now = parse_iso(max(ts)).replace(minute=0, second=0) + dt.timedelta(hours=1)
    return funnel, crash, since, now


# ---- Funnel math (same rules as RE-NFSU, fields of the Max Payne beacon)
def pct(xs, p):
    xs = sorted(xs)
    return xs[min(len(xs) - 1, int(len(xs) * p))] if xs else 0


# Known outages: beacons in these [from, until) UTC windows are left out of every rate. None on maxpayne.cc yet.
OUTAGES = []
in_outage = lambda r: any(a <= r["at_utc"] < b for a, b in OUTAGES)


def clean(rows):
    return [r for r in rows if not in_outage(r)]


def ends(rows):
    """run/stop endings, one per (sid, ev): the client sends one ending per page load, a repeat is a duplicate."""
    seen, out = set(), []
    for r in rows:
        if r.get("ev") in ("run", "stop") and (r.get("sid"), r["ev"]) not in seen:
            seen.add((r.get("sid"), r["ev"]))
            out.append(r)
    return out


def is_soft_hidden(r):
    """Tab-hidden left while loading: not a final exit if a later run/stop arrives."""
    reason = r.get("reason") or ""
    return r.get("ev") == "left" and (reason == "hidden" or reason.startswith("hidden:"))


def measured(funnel):
    """Success over page loads that said 'open' (silent abandonment counts). Per sid the first ending by client clock wins.
    Endings with no 'open' in the window are `no_open` and stay out of the rates."""
    ordered = sorted(funnel, key=lambda r: (r.get("t") or 0, r["at_utc"]))
    opens, first, soft = {}, {}, {}
    for r in ordered:
        if r.get("ev") == "open":
            opens.setdefault(r.get("sid"), r)
        elif is_soft_hidden(r):
            soft.setdefault(r.get("sid"), r)   # tab hidden while loading: not an ending, a later run/stop wins
        elif r.get("ev") not in ("tap", "perf", "perf2"):   # a button click or a perf sample, not an ending
            first.setdefault(r.get("sid"), r)
    for k, r in soft.items():
        first.setdefault(k, r)
    if not opens:
        return None
    last = {k: v["ev"] for k, v in first.items() if k in opens}
    n = collections.Counter(last.values())
    return {"opens": len(opens), "run": n["run"], "stop": n["stop"], "left": n["left"], "silent": len(opens) - len(last),
            "rate": round(100 * n["run"] / len(opens), 1), "ends_rate": round(100 * n["run"] / max(1, n["run"] + n["stop"]), 1),
            "no_open": len(first) - len(last), "dups": sum(r.get("ev") not in ("tap", "perf", "perf2") for r in funnel) - len(opens) - len(first),
            "new_devices": sum(o.get("n") == 1 and not o.get("had") for o in opens.values()),
            "rescued": sum(r["ev"] == "run" and bool(r.get("coi")) for r in first.values())}


def button(funnel):
    """The two ways out of the in-app browser stop (web/index.html mpAct). Per sid: who was refused, who tapped ('tap'
    beacon, reason intent|copy), and who arrived with ?from= (said open) and of those reached play."""
    sids = lambda keep: {r.get("sid") for r in funnel if keep(r)}
    refused = lambda r: r.get("ev") == "stop" and (r.get("reason") or "").startswith("not cross-origin isolated")
    run = sids(lambda r: r.get("ev") == "run")
    out = {"refused": len(sids(refused)), "android": len(sids(lambda r: refused(r) and r.get("os") == "Android"))}
    for f in ("intent", "copy"):
        arrived = sids(lambda r: r.get("ev") == "open" and r.get("from") == f)
        out[f] = {"tap": len(sids(lambda r: r.get("ev") == "tap" and r.get("reason") == f)),
                  "open": len(arrived), "run": len(arrived & run)}
    return out


def perf(funnel):
    """'perf' beacons (web/index.html perfSample), one per visit: per device class, how many visits and the median of their
    frame p95, game CPU p50/p95 (ms per frame) and hitches per minute, plus the share of visits whose frame p95 holds the target."""
    out = []
    rows = [r for r in funnel if r.get("ev") == "perf" and r.get("frames")]
    for k in sorted({(r.get("device") or "?", r.get("gpu") or "?") for r in rows}):
        g = [r for r in rows if (r.get("device") or "?", r.get("gpu") or "?") == k]
        ok = sum(r.get("ft95", 1e9) <= 1.25 * 1000 / (r.get("target") or 60) for r in g)
        out.append({"k": f"{k[0]}/{k[1]}", "n": len(g), "ft95": pct([r["ft95"] for r in g], .5), "cpu50": pct([r["cpu50"] for r in g], .5),
                    "cpu95": pct([r["cpu95"] for r in g], .5), "hitch": pct([r.get("hitch", 0) for r in g], .5), "smooth": round(100 * ok / len(g), 1)})
    return out


def live_build(funnel, hours=2):
    """The build most beacons of the newest `hours` came from (a single newest beacon can be a cached old page)."""
    if not funnel:
        return ""
    t0 = iso(parse_iso(max(r["at_utc"] for r in funnel)) - dt.timedelta(hours=hours))
    return collections.Counter(r.get("v") or "?" for r in funnel if r["at_utc"] >= t0).most_common(1)[0][0]


def dim_value(r, k):
    v = r.get(k)
    if isinstance(v, bool):
        return "yes" if v else "no"
    return str(v) if v not in (None, "") else "?"


def group(rows, key):
    c = collections.defaultdict(lambda: {"run": 0, "stop": 0, "load": [], "warm": 0})
    for r in ends(rows):
        e = c[key(r)]
        e[r["ev"]] += 1
        e["warm"] += bool(r.get("warm"))
        if r["ev"] == "run":
            e["load"].append(r.get("load_ms", 0))
    return sorted(({"k": k, "run": e["run"], "stop": e["stop"], "rate": round(100 * e["run"] / max(1, e["run"] + e["stop"]), 1),
                    "warm": e["warm"], "p50": pct(e["load"], .5), "p90": pct(e["load"], .9)}
                   for k, e in c.items()), key=lambda x: -(x["run"] + x["stop"]))


def tel_summary(funnel, crash):
    live = live_build(funnel)
    deploy_at = min((r["at_utc"] for r in funnel if (r.get("v") or "?") == live), default="")
    funnel, crash = clean(funnel), clean(crash)
    real = measured(funnel)
    e = ends(funnel)
    runs = [r for r in e if r["ev"] == "run"]
    crash_sids = {r.get("sid") for r in crash if r.get("sid")}
    med = lambda k, rows: pct([r[k] for r in rows if r.get(k)], .5)
    return {
        "real": real, "button": button(funnel), "perf": perf(funnel), "sessions": len(e), "runs": len(runs), "stops": len(e) - len(runs),
        "beacons": dict(collections.Counter(r.get("ev") for r in funnel)),
        "warm": sum(bool(r.get("warm")) for r in e), "warm_run": sum(bool(r.get("warm")) for r in runs),
        "load": {"p50": pct([r.get("load_ms", 0) for r in runs], .5), "p90": pct([r.get("load_ms", 0) for r in runs], .9),
                 "cold_wasm_p50": med("wasm_ms", [r for r in runs if not r.get("warm")]),
                 "warm_wasm_p50": med("wasm_ms", [r for r in runs if r.get("warm")]),
                 "img_p50": med("img_ms", runs), "ff_p50": med("ff_ms", runs), "fe_p50": med("fe_ms", runs)},
        "dims": {k: group(funnel, lambda r, k=k: dim_value(r, k)) for k in DIMS},
        "country": group(funnel, lambda r: r.get("country") or "?")[:20],
        # memtry: wasm sizes the browser could not reserve before the one that ran; "" with valid profile = first size fit
        "memtry": group([r for r in funnel if "memtry" in r],
                        lambda r: r["memtry"] if r.get("memtry") else ("first fit" if (r.get("profile") and r.get("mem_mb")) else "failed/unknown")),
        "framed": sum(bool(r.get("framed")) for r in e),
        "hour": group(funnel, lambda r: r["at_utc"][:13]),
        "stop_reason": collections.Counter((stop_core(r.get("reason")) or "?")[:70] for r in e if r["ev"] == "stop").most_common(8),
        "live_build": live, "deploy_at": deploy_at,
        "by_build": group(funnel, lambda r: r.get("v") or "?"),
        "crash_after_run": sum(1 for r in runs if r.get("sid") in crash_sids),
    }


def crash_summary(crash, live):
    rows = [{"cls": klass(r), "browser": browser(r.get("ua") or ""), "v": r.get("v") or "", "country": r.get("country") or "",
             "phase": r.get("phase") or "", "device": r.get("device") or "", "profile": r.get("profile") or "",
             "at": r.get("at") or "", "stop": (r.get("stop") or "")[:140], "stop_group": (stop_core(r.get("stop")) or "")[:90], "at_utc": r["at_utc"]} for r in crash]
    return {
        "total": len(crash), "live": sum(r["v"] == live for r in rows),
        "cls": [{"k": k, "n": n, "live": sum(r["cls"] == k and r["v"] == live for r in rows)}
                for k, n in collections.Counter(r["cls"] for r in rows).most_common()],
        "browser": collections.Counter(r["browser"] for r in rows).most_common(8),
        "phase": collections.Counter(r["phase"] or "?" for r in rows).most_common(8),
        "by_build": collections.Counter(r["v"] for r in rows).most_common(),
        "hour": collections.Counter(r["at_utc"][:13] for r in rows).most_common(),
        "top": collections.Counter((r["cls"], r["stop_group"] or r["stop"][:90]) for r in rows).most_common(6),
        "latest": sorted(rows, key=lambda r: r["at_utc"])[-6:],
    }


def sources(args=None):
    if args is not None and offline(args):
        return {"tel": f"offline: {args.local_dir or ''} {args.ndjson or ''}".strip()}
    return {"web": f"Cloudflare Web Analytics rumPageloadEventsAdaptiveGroups site {(_site[0] or 'none')[:8] if _site else '?'}",
            "zone": f"Cloudflare GraphQL httpRequests1hGroups zone {ZONE_NAME}",
            "tel": f"{BUCKET}/funnel/<day>/ (mp-funnel-1, tools/crash/worker.js)",
            "crash": f"{BUCKET}/<day>/ (mp-crash-1), classes from tools/analytics/pull.py klass()"}


def previous(since, hours):
    t0 = since - dt.timedelta(hours=hours)
    allf = clean(r2("funnel/", t0, since))
    e = ends(allf)
    return {"since": iso(t0), "real": measured(allf), "visits": sum(r["visits"] for r in rum("deviceType", t0, since)),
            "hour": rum("datetimeHour", t0, since, 200), "starts": len(e), "starts_run": sum(r["ev"] == "run" for r in e),
            "p50": pct([r.get("load_ms", 0) for r in e if r["ev"] == "run"], .5), "crash": len(clean(r2("", t0, since)))}


def write_js(out, name, data):
    os.makedirs(out, exist_ok=True)
    with open(os.path.join(out, name), "w") as f:
        f.write("window.MP_DATA = " + json.dumps(data, ensure_ascii=False) + ";\n")


def report(tel, cr):
    """Plain text summary for the terminal (and tools/crash/test_worker.mjs)."""
    real = tel["real"]
    print(f"funnel: beacons {tel['beacons']} | endings {tel['sessions']} run {tel['runs']} stop {tel['stops']} warm {tel['warm']}"
          f" | load p50 {tel['load']['p50']} ms p90 {tel['load']['p90']} ms | live build {tel['live_build'] or '?'}")
    if real:
        print(f"opens {real['opens']}: run {real['run']} ({real['rate']}%) stop {real['stop']} left {real['left']} silent {real['silent']}")
    b = tel["button"]
    print(f"in-app stop: refused {b['refused']} (Android {b['android']}) | " + " | ".join(
        f"{name}: tapped {b[f]['tap']} arrived {b[f]['open']} played {b[f]['run']}" for f, name in (("intent", "Open in Chrome"), ("copy", "Copy link"))))
    for p in tel.get("perf", []):
        print(f"perf {p['k']}: {p['n']} visits, frame p95 {p['ft95']} ms, game CPU p50 {p['cpu50']} p95 {p['cpu95']} ms, hitches/min {p['hitch']}, smooth {p['smooth']}%")
    for k, rows in tel["dims"].items():
        print(f"  by {k:8s} " + " | ".join(f"{g['k']}: {g['run']}/{g['run'] + g['stop']} ({g['rate']}%)" for g in rows[:6]))
    print(f"crash: {cr['total']} reports, {tel['crash_after_run']} after a run")
    for c in cr["cls"]:
        print(f"  {c['n']:4d}  {c['k']}")


def main():
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    p.add_argument("hours", nargs="?", type=int, default=48, help="live window in hours (ignored offline)")
    add_source_args(p)
    args = p.parse_args()
    funnel, crash, since, now = load(args, args.hours)
    tel = tel_summary(funnel, crash)
    cr = crash_summary(clean(crash), tel["live_build"])
    hours = round((now - since).total_seconds() / 3600)
    data = {"generated": iso(dt.datetime.now(dt.timezone.utc)), "since": iso(since), "until": iso(now), "hours": hours,
            "offline": offline(args), "tel": tel, "crash": cr, "sources": sources(args)}
    if not offline(args):
        data.update(web=web(since, now), zone=zone(since, now), prev=previous(since, hours))
    write_js(args.out, "data.js", data)
    shutil.copy(os.path.join(HERE, "simple.html"), os.path.join(args.out, "index.html"))
    print(f"{iso(since)}..{iso(now)} ({hours} h) -> {os.path.join(args.out, 'index.html')}")
    if not offline(args):
        print(f"visits {sum(r['visits'] for r in data['web']['deviceType'])} | requests {data['zone']['total']['requests']}")
    report(tel, cr)


if __name__ == "__main__":
    main()
