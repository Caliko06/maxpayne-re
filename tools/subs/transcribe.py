#!/usr/bin/env python3
"""English transcript of every spoken line of the game, from the owner's own copy: the graphic novel voices, the in-level lines, the enemies.

  python tools/subs/transcribe.py <game dir> <out.json> [--asr MODEL] [--only name,...]

Which files speak: every Filename in the sound scripts (*.txt of x_data.ras) under story\\, ingame\\, enemy\\ and characters\\max\\, minus the
effects by name (NOT_SPEECH). Out: { "<wav base name, lower case>": {"path", "dur", "segs": [[start s, end s, "text"], ...]} }.
Game-derived: stays out of git (build/). Needs mlx-whisper (Apple Silicon, second machine). Restarts where it stopped.
"""
import argparse, io, json, os, re, sys, time, wave
import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "tools"))
import ras  # noqa: E402

SPOKEN = re.compile(r'^(story|ingame|enemy|characters\\max)\\', re.I)
NOT_SPEECH = re.compile(r'death|gethit|pain|painkillers|bodyfall|slomo|slow_motion|dodge|jump|land_|_left_|_right_|leather|rat_|scuff|hit\d', re.I)
NAMES = ("Max Payne, Michelle, Alex Balder, B.B., DEA, NYPD, Valkyr, V, Jack Lupino, Don Angelo Punchinello, Vinnie Gognitti, Rico Muerte, "
         "Finito brothers, Mona Sax, Lisa, Vladimir Lem, Boris Dime, Frankie Niagara, Jim Bravura, Alfred Woden, Nicole Horne, Aesir, Asgard, "
         "Ragna Rock, Ragnarok, Cold Steel, Roscoe Street, Captain BaseBallBat-Boy, Candy Dawn, Beretta, Inner Circle.")


def spoken(game):
    """[(base name, path)] in script order, each once."""
    f, _, _, files, _ = ras.read(os.path.join(game, "x_data.ras"))
    out = {}
    with f:
        for x in files:
            if x["name"].lower().endswith(".txt"):
                text = re.sub(r"//[^\n]*", "", ras.extract(f, x).decode("latin-1"))
                for p in re.findall(r'Filename\s*=\s*"?([^";\n]+?\.wav)', text, re.I):
                    if SPOKEN.match(p) and not NOT_SPEECH.search(p.split("\\")[-1]):
                        out.setdefault(p.split("\\")[-1].lower(), p)
    return list(out.items())


def mono16k(blob):
    with wave.open(io.BytesIO(blob)) as w:
        ch, bits, rate, raw = w.getnchannels(), w.getsampwidth() * 8, w.getframerate(), w.readframes(w.getnframes())
    x = (np.frombuffer(raw, np.uint8).astype(np.float32) - 128) / 128 if bits == 8 else np.frombuffer(raw, "<i2").astype(np.float32) / 32768
    x = x.reshape(-1, ch).mean(axis=1)
    t = np.arange(0, len(x) / rate, 1 / 16000)
    return np.interp(t, np.arange(len(x)) / rate, x).astype(np.float32), len(x) / rate


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("game"); ap.add_argument("out")
    ap.add_argument("--asr", default="mlx-community/whisper-large-v3-turbo")
    ap.add_argument("--only", default="")
    a = ap.parse_args()
    import mlx_whisper
    todo = spoken(a.game)
    if a.only:
        todo = [t for t in todo if t[0] in a.only.lower().split(",")]
    done = json.load(open(a.out)) if os.path.exists(a.out) else {}
    f, _, _, files, _ = ras.read(os.path.join(a.game, "x_english.ras"))
    by, t0, lost = {x["name"].lower(): x for x in files}, time.time(), []
    with f:
        for i, (n, p) in enumerate(todo):
            if n in done:
                continue
            if n not in by:
                lost.append(n); continue
            audio, dur = mono16k(ras.extract(f, by[n]))
            r = mlx_whisper.transcribe(audio, path_or_hf_repo=a.asr, language="en", condition_on_previous_text=False,
                                       initial_prompt=NAMES if dur > 4 else None, word_timestamps=dur > 4, hallucination_silence_threshold=2 if dur > 4 else None)
            done[n] = {"path": p, "dur": round(dur, 2), "segs": [[round(float(s["start"]), 2), round(min(float(s["end"]), dur), 2), s["text"].strip()]
                                                                for s in r["segments"] if s["text"].strip()]}
            if i % 20 == 0:
                print(f"{i + 1}/{len(todo)} {time.time() - t0:.0f} s", flush=True)
                json.dump(done, open(a.out, "w"))
    json.dump(done, open(a.out, "w"), ensure_ascii=False, indent=0)
    print(f"done {len(done)} files, {sum(len(v['segs']) for v in done.values())} lines, {time.time() - t0:.0f} s; not in x_english.ras: {lost}")


if __name__ == "__main__":
    main()
