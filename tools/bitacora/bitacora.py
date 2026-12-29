#!/usr/bin/env python3
"""Small ledger of ideas. An agent can only submit; the state is computed here; an author can only drop its own idea (why_dropped), never promote it.
  bitacora.py submit FILE.json    seal one idea (fields: FIELDS). Prints its code, nothing else
  bitacora.py judge [CODE ...]    run each 'verify' again, compare with the claim, look for the claimed tools in the transcript
  bitacora.py page OUT.html       page for the OWNER: ELI25 / Tech, no authors
Goals and research (the OWNER's words, private): metas.json and cruce.json in the data folder. Same tool as RE-NFSU tools/bitacora.
Data: $BITACORA or ~/.local/share/maxpayne-bitacora (0700). Same user = an agent COULD read it: 'judge' reports the ones that did."""
import hashlib, html, json, os, re, subprocess, sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
D = Path(os.environ.get("BITACORA", Path.home() / ".local/share/maxpayne-bitacora")); HERE = Path(__file__).resolve().parent
FIELDS = {"title": str, "eli25": str, "tech": str, "discipline": str, "source": str, "asked": bool, "unit": str, "better": str, "before": (int, float), "after": (int, float),
          "where": str, "player": str, "doubt": str, "tools": list, "verify": str, "cwd": str, "transcript": str}
OPTIONAL = {"why_dropped": str, "shot": str}
die = lambda m: sys.exit("bitacora: " + m)

ideas = lambda: [p for p in D.glob("*.json") if p.name not in ("metas.json", "cruce.json")]

def submit(f):
    x = json.loads(Path(f).read_text())
    for k, t in FIELDS.items():
        if k not in x or not isinstance(x[k], t) or x[k] == "": die(f"field '{k}' missing or wrong type")
    if set(x) - set(FIELDS) - set(OPTIONAL): die(f"unknown fields {set(x) - set(FIELDS) - set(OPTIONAL)}: the state is not yours to write")
    if x["better"] not in ("less", "more") or x["where"] not in ("iphone", "players", "mac"): die("better: less|more; where: iphone|players|mac")
    D.mkdir(parents=True, exist_ok=True); D.chmod(0o700); c = hashlib.sha256(x["title"].encode()).hexdigest()[:8]
    p = D / f"{c}.json"; p.write_text(json.dumps(x, ensure_ascii=False, indent=1)); p.chmod(0o600); (D / f"{c}.verdict").unlink(missing_ok=True); print(c)

def tools(x):
    """Claimed tool -> number of real calls. Text and calls that touch the ledger itself do not count."""
    n, peeked = dict.fromkeys(x["tools"], 0), 0
    for line in open(Path(x["transcript"]).expanduser(), errors="replace"):
        if '"tool_use"' not in line: continue
        try: blocks = json.loads(line)["message"]["content"]
        except (ValueError, KeyError, TypeError): continue
        for b in blocks if isinstance(blocks, list) else []:
            if b.get("type") != "tool_use": continue
            s = b["name"] + " " + json.dumps(b["input"])
            if "maxpayne-bitacora" in s: peeked += 1
            if "bitacora" in s: continue
            for t in n: n[t] += t.lower() in s.lower()
    return n, peeked

def judge(c):
    x = json.loads((D / f"{c}.json").read_text()); v = {}
    try:
        r = subprocess.run(x["verify"], shell=True, cwd=Path(x["cwd"]).expanduser(), capture_output=True, text=True, timeout=60)
        got = json.loads(r.stdout.strip().splitlines()[-1]); v["got"] = {k: got[k] for k in ("before", "after")}
        v["true"] = all(abs(got[k] - x[k]) <= max(.05 * abs(x[k]), 1e-9) for k in ("before", "after"))
    except (subprocess.TimeoutExpired, ValueError, KeyError, IndexError, TypeError) as e: v["true"], v["got"] = False, f"no result: {type(e).__name__}"
    try: v["tools"], v["peeked"] = tools(x)
    except OSError: v["tools"], v["peeked"] = dict.fromkeys(x["tools"], 0), 0
    b, a = (v["got"]["before"], v["got"]["after"]) if isinstance(v["got"], dict) else (0, 0)
    gain = (b / a if x["better"] == "less" else a / b) if a and b else 0
    v["gain"] = round(gain, 2)
    v["state"] = "no comprobado" if not v["true"] else "orden de magnitud" if gain >= 10 and not x.get("why_dropped") else "se persigue" if gain >= 1.1 and not x.get("why_dropped") else "se descarta"
    (D / f"{c}.verdict").write_text(json.dumps(v)); return c, x, v

def page(out):
    items = []
    for f in sorted(ideas()):
        x = json.loads(f.read_text()); p = f.with_suffix(".verdict"); v = json.loads(p.read_text()) if p.exists() else {"state": "sin juez", "tools": {}, "gain": 0, "true": None}
        items.append({**{k: x.get(k) for k in ("title", "eli25", "tech", "discipline", "source", "asked", "unit", "before", "after", "where", "player", "doubt", "why_dropped", "shot", "verify")}, **v})
    order = ["orden de magnitud", "se persigue", "se descarta", "no comprobado", "sin juez"]; items.sort(key=lambda i: (order.index(i["state"]), -i["gain"]))
    data = json.dumps({"goals": json.loads((D / "metas.json").read_text()), "cruce": json.loads((D / "cruce.json").read_text()), "items": items}, ensure_ascii=False).replace("<", "\\u003c").replace(str(Path.home()), "~")
    Path(out).write_text((HERE / "page.html").read_text().replace("/*DATA*/null", data)); print(out, len(items))

if __name__ == "__main__":
    a = sys.argv[1:]
    if a[:1] == ["submit"] and len(a) == 2: submit(a[1])
    elif a[:1] == ["judge"]:
        with ThreadPoolExecutor(3) as ex:
            for c, x, v in ex.map(judge, a[1:] or sorted(p.stem for p in ideas())): print(c, v["state"], "x%.2f" % v["gain"], v["got"], "tools", v["tools"], "ledger calls", v["peeked"], "|", x["title"])
    elif a[:1] == ["page"] and len(a) == 2: page(a[1])
    else: print(__doc__); sys.exit(2)
