#!/usr/bin/env python3
"""web/subs/<lang>.json, the subtitles web/subs.js shows, from the English transcript of tools/subs/transcribe.py.

  python3 tools/subs/translate.py [--langs pl,ru] [--cmd "claude-acc agy 1 -p"] [--jobs 6] [--check] [--tighten]

Reads build/subs/en.json (the transcript) and build/subs/fixes.json, the corrections by hand: { "<wav>": "text" | ["text per segment", ...] | null },
null = nothing is said there. Cuts long segments into readable lines, sends them in blocks to --cmd (a program that takes the prompt as its last
argument and prints the answer) and writes one file per language with the English times. Answers stay in build/subs/cache, so a rerun
asks only for what changed. --check only checks the files: same wavs, same times and numbers as the English. All of it is game text: never in git.
"""
import argparse, concurrent.futures, hashlib, json, os, re, shlex, subprocess, sys, tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
SRC, OUT, CACHE = (os.path.join(ROOT, p) for p in ("build/subs", "web/subs", "build/subs/cache"))
LANGS = {"pl": "Polish", "ru": "Russian", "de": "German", "pt": "Brazilian Portuguese", "uk": "Ukrainian", "tr": "Turkish",
         "es": "neutral Latin American Spanish", "fr": "French", "it": "Italian", "cs": "Czech", "nl": "Dutch"}      # web/subs.js LANGS
MAX = 90            # letters in one subtitle; a longer one is cut at a sentence, then at a comma
BLOCK = 110         # lines in one request
PROMPT = """You are a professional video game localizer. Translate the subtitles of the 2001 game Max Payne from English to {lang}.
Rules:
- Max Payne is a noir detective story. Max (a man) narrates in the past tense: dry, bitter, poetic metaphors and wordplay. Keep that voice and make it sound written by a native author, never literal. Mobsters, junkies, mercenaries and cops speak rough street language; keep the swearing at the same strength.
- One subtitle in, one subtitle out, with the same id. A sentence may run over several ids: translate it as a whole and cut it in the same places. Keep each line about as short as the English.
- Lines with the same file name are one recording, in order; a recording can be a dialogue between several people.
- Women: Michelle (Max's wife), Mona Sax and Lisa (twins), Nicole Horne, Candy Dawn, the V-addicted Ragna Rock crowd is mixed. Everyone else named is a man. Use the right gender everywhere.
- Keep names and places: Max Payne, Alex Balder, B.B., Jack Lupino, Vinnie Gognitti, Rico Muerte, Don Punchinello, Vladimir Lem, Boris Dime, Frankie Niagara, Alfred Woden, Jim Bravura, Aesir, Valhalla, Valkyr, V (the drug Valkyr), Ragna Rock, Cold Steel, Roscoe Street, Charon (the ship), Inner Circle may be translated. Norse myth names take their usual {lang} form.
- "Bullet time" is a slow motion move. "Payne" / "pain" puns: do what reads best.
{names}- No notes, no quotes around lines.
Answer with only one JSON object {{"id": "translation", ...}} holding every id.

{lines}"""

# Languages in Cyrillic write names in Cyrillic too; only these stay in Latin letters.
CYRILLIC = ("ru", "uk")
LATIN = {"NYPD", "DEA", "AGP", "NYCNN", "Microsoft", "FBI", "CIA", "SWAT"}
NAMES = "- Write every name of a person, place, ship, drug or company in Cyrillic, the usual form, declined as the grammar asks (Max Payne: Макс Пейн); Latin letters only for %s.\n" % ", ".join(sorted(LATIN))


def prompt(lang, lines):
    return PROMPT.format(lang=LANGS[lang], lines=lines, names=NAMES if lang in CYRILLIC else "")


def latin(lang, text):
    """The words a Cyrillic language left in Latin letters."""
    return [w for w in re.findall("[A-Za-z]{2,}", text) if w not in LATIN] if lang in CYRILLIC else []


def read(p):
    with open(p, encoding="utf-8") as f:
        return json.load(f)


def write(p, d):
    os.makedirs(os.path.dirname(p), exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(p))
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(d, f, ensure_ascii=False, separators=(",", ":"))
    os.chmod(tmp, 0o644)
    os.replace(tmp, p)


def pieces(text):
    """The readable lines of a segment: whole sentences up to MAX letters together, a longer sentence cut at commas, then at spaces."""
    def pack(parts):
        out = []
        for p in parts:
            if out and len(out[-1]) + 1 + len(p) <= MAX:
                out[-1] += " " + p
            else:
                out.append(p)
        return out
    out = []
    for s in re.split(r"(?<=[.!?])(?<!Mr\.)(?<!Ms\.)(?<!Dr\.)(?<!S\.O\.B\.)(?<!B\.B\.)\s+(?=[\"'A-Z0-9])", text.strip()):
        if len(s) <= MAX:
            out.append(s); continue
        for c in pack(re.split(r"(?<=[,;:])\s+", s)):
            out += [c] if len(c) <= MAX * 1.3 else pack(c.split())
    return pack(out)


def english():
    """{wav base: [[start, end, text], ...]}, corrected and cut."""
    raw, fixes, out = read(f"{SRC}/en.json"), read(f"{SRC}/fixes.json"), {}
    unknown = set(fixes) - set(raw)
    if unknown:
        raise SystemExit(f"fixes.json names no wav of the transcript: {sorted(unknown)}")
    for wav, v in raw.items():
        segs = v["segs"]
        if wav in fixes:
            f = fixes[wav]
            if f is None:
                continue
            if isinstance(f, str):
                segs = [[segs[0][0] if segs else 0, max(v["dur"], .5), f]]
            elif len(f) != len(segs):
                raise SystemExit(f"fixes.json {wav}: {len(f)} texts for {len(segs)} segments")
            else:
                segs = [[s[0], s[1], t] for s, t in zip(segs, f) if t]
        lines = []
        for i, (a, b, text) in enumerate(segs):
            parts = pieces(text)
            b = max(b, a + .4)
            total, t = sum(map(len, parts)), a
            for p in parts:
                e = t + (b - a) * len(p) / total
                lines.append([round(t, 2), round(e, 2), p]); t = e
        for i, l in enumerate(lines):          # long enough to read (17 letters a second), never over the next line
            stop = lines[i + 1][0] if i + 1 < len(lines) else v["dur"] + 1.5
            l[1] = round(max(l[1], min(stop, max(l[1] + .3, l[0] + max(1.2, len(l[2]) / 17)))), 2)
        if lines:
            out[re.sub(r"\.wav$", "", wav)] = lines
    return out


def parse(answer):
    m = re.search(r"\{.*\}", answer, re.S)
    try:
        return json.loads(m[0]) if m else {}
    except ValueError:
        return {}


def ask(lang, block, cmd):
    """[(wav, i, text)] -> their translations, from the cache or from cmd (three tries, each for what is still missing)."""
    prompt_rules = prompt(lang, "")
    path = f"{CACHE}/{lang}/{hashlib.sha256((prompt_rules + json.dumps(block)).encode()).hexdigest()[:20]}.json"
    if os.path.exists(path):
        return read(path)
    got, why = {}, ""
    for _ in range(3):
        lines, last = [], None
        for n, (wav, _i, text) in enumerate(block):
            if str(n) in got:
                continue
            if wav != last:
                lines.append(f"[{wav}]"); last = wav
            lines.append(f"{n}: {text}")
        r = subprocess.run([*shlex.split(cmd), prompt(lang, "\n".join(lines))], capture_output=True, text=True, stdin=subprocess.DEVNULL, cwd=tempfile.gettempdir(), timeout=600)
        why = (r.stderr or r.stdout)[-300:]
        got |= {k: v.strip() for k, v in parse(r.stdout).items() if k.isdigit() and int(k) < len(block) and isinstance(v, str) and v.strip()}
        if len(got) == len(block):
            write(path, [got[str(n)] for n in range(len(block))])
            return read(path)
    raise RuntimeError(f"{lang}: {len(block) - len(got)} of {len(block)} lines without an answer: {why}")


def blocks(en):
    out = [[]]
    for wav, lines in en.items():
        if out[-1] and len(out[-1]) + len(lines) > BLOCK:
            out.append([])
        out[-1] += [(wav, i, l[2]) for i, l in enumerate(lines)]
    return out


SHORTER = """You are a professional subtitler. These {lang} subtitles of the game Max Payne pass too fast to read. Shorten each one to at most the
number of letters given, spaces included: keep the meaning, the tone and the names, drop filler words, never cut a sentence off.
A line may be part of a sentence that goes on in the next subtitle: it must still fit there. The English is only for the meaning.
Answer with only one JSON object {{"id": "shorter text", ...}} holding every id.

{lines}"""
FAST = 25           # letters a second nobody follows; a shorter text is asked for at 21


def tighten(lang, cmd):
    """Asks once for a shorter text of every line that passes too fast; keeps an answer only if it is shorter. -> (fast before, fast after)"""
    p = f"{OUT}/{lang}.json"
    d, en = read(p), read(f"{OUT}/en.json")
    rate = lambda l: len(l[2]) / max(.1, l[1] - l[0])
    fast = [(k, i) for k, v in d.items() for i, l in enumerate(v) if rate(l) > FAST and len(l[2]) > 12]
    if fast:
        lines = [f"{n}: (at most {max(10, int(21 * (d[k][i][1] - d[k][i][0])))}) {d[k][i][2]}   [English: {en[k][i][2]}]" for n, (k, i) in enumerate(fast)]
        r = subprocess.run([*shlex.split(cmd), SHORTER.format(lang=LANGS[lang], lines="\n".join(lines))], capture_output=True, text=True, stdin=subprocess.DEVNULL, cwd=tempfile.gettempdir(), timeout=600)
        for n, t in parse(r.stdout).items():
            if n.isdigit() and int(n) < len(fast) and isinstance(t, str) and t.strip():
                l = d[fast[int(n)][0]][fast[int(n)][1]]
                if len(t.strip()) < len(l[2]) and not latin(lang, t):
                    l[2] = t.strip()
        write(p, d)
    return len(fast), sum(rate(l) > FAST and len(l[2]) > 12 for v in d.values() for l in v)


def problems(en, langs):
    bad = []
    for lang in langs:
        p = f"{OUT}/{lang}.json"
        if not os.path.exists(p):
            bad.append(f"{p}: missing"); continue
        d = read(p)
        bad += [f"{lang}: {k}: missing or not in the English" for k in sorted(set(en) ^ set(d))]
        for k in set(en) & set(d):
            if [l[:2] for l in d[k]] != [l[:2] for l in en[k]]:
                bad.append(f"{lang}: {k}: other times than the English")
            for a, b in zip(en[k], d[k]):
                if len(b[2]) > 2.2 * len(a[2]) + 25:
                    bad.append(f"{lang}: {k}: too long: {b[2]}")
                if latin(lang, b[2]):
                    bad.append(f"{lang}: {k}: not in Cyrillic: {b[2]}")
        same = [k for k in set(en) & set(d) for a, b in zip(en[k], d[k]) if a[2] == b[2] and len(re.findall(r"\b[a-z]{3,}", a[2])) > 2] if lang != "en" else []
        bad += [f"{lang}: {k}: still English" for k in same]
    return bad


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--langs", default=",".join(LANGS)); ap.add_argument("--cmd", default="claude-acc agy 1 -p")
    ap.add_argument("--jobs", type=int, default=6); ap.add_argument("--check", action="store_true")
    ap.add_argument("--tighten", action="store_true", help="then ask for a shorter text of the lines that pass too fast")
    a = ap.parse_args()
    langs, en = a.langs.split(","), english()
    if not a.check:
        write(f"{OUT}/en.json", en)
        # A recording whose English did not change since its language was written keeps its translation (<lang>.src.json: that English).
        kept, todo = {}, {}
        for lang in langs:
            old, src = (read(p) if os.path.exists(p) else {} for p in (f"{OUT}/{lang}.json", f"{CACHE}/{lang}.src.json"))
            text = lambda v: [l[2] for l in v]
            kept[lang] = {w: text(old[w]) for w in en if w in old and w in src and text(src[w]) == text(en[w]) and len(old[w]) == len(en[w]) and not any(latin(lang, l[2]) for l in old[w])}
            todo[lang] = blocks({w: v for w, v in en.items() if w not in kept[lang]})
        print(f"{len(en)} files, {sum(map(len, en.values()))} lines; blocks to ask: {', '.join(f'{k} {len(v)}' for k, v in todo.items())}", flush=True)
        with concurrent.futures.ThreadPoolExecutor(a.jobs) as pool:
            jobs = {lang: [pool.submit(ask, lang, b, a.cmd) for b in todo[lang] if b] for lang in langs}
            for lang, fs in jobs.items():
                try:
                    texts = [f.result() for f in fs]
                except (RuntimeError, subprocess.TimeoutExpired) as e:
                    print(str(e)[:600], flush=True); continue
                got = dict(kept[lang])
                for b, ts in zip(todo[lang], texts):
                    for (wav, _i, _t), t in zip(b, ts):
                        got.setdefault(wav, []).append(t)
                write(f"{OUT}/{lang}.json", {w: [[*l[:2], t] for l, t in zip(v, got[w])] for w, v in en.items()})
                write(f"{CACHE}/{lang}.src.json", en)
                print(f"{lang} written", flush=True)
    if a.tighten:
        with concurrent.futures.ThreadPoolExecutor(a.jobs) as pool:
            for lang, (n, left) in zip(langs, pool.map(lambda x: tighten(x, a.cmd), langs)):
                print(f"{lang}: {n} lines too fast, {left} after", flush=True)
    bad = problems(en, ["en", *langs])
    print("\n".join(bad) or f"subs: en, {', '.join(langs)} ok")
    return bool(bad)


if __name__ == "__main__":
    sys.exit(main())
