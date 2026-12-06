#!/usr/bin/env python3
"""Read-only Cloudflare traffic of the zone maxpayne.cc: 7 days by day and the last 24 h by hour.
Per row: uniques, page views, requests, GB served, status codes (200/206/304/404/499), plus the browser mix and top countries.
Credentials: ~/.config/cloudflare/credentials.env (CLOUDFLARE_API_TOKEN). Only GET and GraphQL queries; nothing is written
to Cloudflare. Prints a table and writes out/analytics/cf_traffic.json.
Usage: python3 tools/analytics/cf_traffic.py"""
import collections, datetime as dt, json, os, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
OUT = os.path.join(ROOT, "out/analytics/cf_traffic.json")
CRED = os.path.expanduser("~/.config/cloudflare/credentials.env")
ZONE_NAME = "maxpayne.cc"
STATUS = (200, 206, 304, 404, 499)
SUMS = """sum{requests bytes cachedRequests pageViews browserMap{pageViews uaBrowserFamily}
  countryMap{clientCountryName requests bytes} responseStatusMap{edgeResponseStatus requests}} uniq{uniques}"""


def token():
    for line in open(CRED):
        k, _, v = line.strip().partition("=")
        if k == "CLOUDFLARE_API_TOKEN":
            return v.strip().strip('"\'')
    raise SystemExit(f"cf_traffic: no CLOUDFLARE_API_TOKEN in {CRED}")


TOKEN = token()


def cf(path=None, query=None, variables=None):
    url = "https://api.cloudflare.com/client/v4/" + (path or "graphql")
    data = json.dumps({"query": query, "variables": variables}).encode() if query else None
    req = urllib.request.Request(url, data=data, headers={"Authorization": "Bearer " + TOKEN, "Content-Type": "application/json"})
    j = json.load(urllib.request.urlopen(req, timeout=60))
    if j.get("errors"):
        raise SystemExit(f"cloudflare: {j['errors']}")
    return j["result"] if path else j["data"]


def row(k, r):
    s = r["sum"]
    st = collections.Counter()
    for m in s["responseStatusMap"]:
        st[m["edgeResponseStatus"]] += m["requests"]
    return {"k": k, "uniques": r["uniq"]["uniques"], "pv": s["pageViews"], "requests": s["requests"],
            "cached": s["cachedRequests"], "gb": round(s["bytes"] / 1e9, 3),
            "status": {str(c): st[c] for c in STATUS}, "status_other": sum(n for c, n in st.items() if c not in STATUS),
            "browser": {m["uaBrowserFamily"]: m["pageViews"] for m in s["browserMap"]},
            "country": {m["clientCountryName"]: m["requests"] for m in s["countryMap"]}}


def merge(rows, field):
    c = collections.Counter()
    for r in rows:
        c.update(r[field])
    return c.most_common(10)


def main():
    zone = cf(f"zones?name={ZONE_NAME}")[0]["id"]
    now = dt.datetime.now(dt.timezone.utc)
    d0, h0 = (now - dt.timedelta(days=6)).date().isoformat(), (now - dt.timedelta(hours=24)).replace(minute=0, second=0, microsecond=0)
    q = """query($z:String!,$d0:Date!,$d1:Date!,$h0:Time!,$h1:Time!){viewer{zones(filter:{zoneTag:$z}){
      d:httpRequests1dGroups(limit:10,filter:{date_geq:$d0,date_leq:$d1},orderBy:[date_ASC]){dimensions{date} %s}
      h:httpRequests1hGroups(limit:30,filter:{datetime_geq:$h0,datetime_lt:$h1},orderBy:[datetime_ASC]){dimensions{datetime} %s}}}}""" % (SUMS, SUMS)
    z = cf(query=q, variables={"z": zone, "d0": d0, "d1": now.date().isoformat(),
                               "h0": h0.strftime("%Y-%m-%dT%H:%M:%SZ"), "h1": now.strftime("%Y-%m-%dT%H:%M:%SZ")})["viewer"]["zones"][0]
    days = [row(r["dimensions"]["date"], r) for r in z["d"]]
    hours = [row(r["dimensions"]["datetime"][:13], r) for r in z["h"]]
    out = {"zone": ZONE_NAME, "generated": now.strftime("%Y-%m-%dT%H:%M:%SZ"), "days": days, "hours": hours,
           "browser_7d": merge(days, "browser"), "country_7d": merge(days, "country")}
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, "w") as f:
        json.dump(out, f, indent=1)
    head = f"{'':13} {'uniq':>6} {'pv':>6} {'req':>8} {'GB':>8} " + " ".join(f"{c:>6}" for c in STATUS) + f" {'other':>6}"
    for name, rows in (("7 days, by UTC day", days), ("24 h, by UTC hour", hours)):
        print(f"{ZONE_NAME} {name}\n{head}")
        for r in rows:
            print(f"{r['k']:13} {r['uniques']:6} {r['pv']:6} {r['requests']:8} {r['gb']:8.3f} "
                  + " ".join(f"{r['status'][str(c)]:6}" for c in STATUS) + f" {r['status_other']:6}")
    print("browsers 7d (page views):", ", ".join(f"{k} {n}" for k, n in out["browser_7d"]))
    print("countries 7d (requests):", ", ".join(f"{k} {n}" for k, n in out["country_7d"]))
    print("->", OUT)


if __name__ == "__main__":
    main()
