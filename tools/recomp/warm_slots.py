"""census/warm_frame.txt (names, tools/warm_list.mjs) -> web/out/maxpayne.warm.bin: the table slots of those functions, u32 LE, same order."""
import re, struct, sys

def leb(b, p, signed=False):
    v = s = 0
    while True:
        c = b[p]; p += 1; v |= (c & 0x7f) << s; s += 7
        if not c & 0x80: break
    if signed and c & 0x40: v -= 1 << s
    return v, p

def slots(wasm, names):
    """wasm: the module before the split, with its name section."""
    b, p, fn, at = wasm, 8, {}, {}
    want = set(names)
    while p < len(b):
        sid = b[p]; n, p = leb(b, p + 1); end = p + n
        if sid == 9:
            cnt, q = leb(b, p)
            for _ in range(cnt):
                flags, q = leb(b, q)
                if flags & 1: raise SystemExit(f"warm_slots: element segment kind {flags} not handled")
                if flags & 2: _, q = leb(b, q)
                if b[q] != 0x41: raise SystemExit("warm_slots: element offset is not a constant")
                off, q = leb(b, q + 1, True); q += 1
                if flags & 2: q += 1
                m, q = leb(b, q)
                for k in range(m):
                    f, q = leb(b, q); at.setdefault(f, off + k)
        elif sid == 0:
            ln, q = leb(b, p)
            if b[q:q + ln] == b"name":
                q += ln
                while q < end:
                    sub = b[q]; sz, q = leb(b, q + 1); stop = q + sz
                    if sub == 1:
                        cnt, r = leb(b, q)
                        for _ in range(cnt):
                            i, r = leb(b, r); ln, r = leb(b, r)
                            s = b[r:r + ln].decode(); r += ln
                            if s in want: fn[s] = i
                    q = stop
        p = end
    return [at[fn[s]] for s in names if s in fn and fn[s] in at]

if __name__ == "__main__":
    names = open(sys.argv[2]).read().split()
    got = slots(open(sys.argv[1], "rb").read(), names)
    open(sys.argv[3], "wb").write(struct.pack(f"<{len(got)}I", *got))
    print(f"[warm] {len(got)} of {len(names)} functions have a table slot -> {sys.argv[3]}")
