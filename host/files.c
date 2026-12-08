// Read-only access to the game folder (C:\MaxPayne = the game dir given on the command line) and the save folder
// (save/ next to it = My Documents, SAVE_DIR). Names match without case, like NTFS.
// Relative names resolve against the current directory (SetCurrentDirectoryA), which starts at C:\MaxPayne.
// Native: the folder on disk. Web: tools/serve.py; the game thread reads byte ranges with synchronous
// XHR (allowed in its worker), through a read-ahead buffer, so only what the game opens is fetched.
#include <ctype.h>
#include <strings.h>
#include <unistd.h>
#include <sys/stat.h>
#include "host.h"
#include "silent_music.inc"
#include "menu_patch.inc"
#ifdef __EMSCRIPTEN__
#include <pthread.h>
static void level_prefetch_start(void);
#endif

#ifdef __EMSCRIPTEN__
void d3d_load_checkpoint(void);
#endif

#define MAXF 256
// Web reads come in aligned blocks of BLOCK bytes kept in one cache shared by every handle (the game reopens the same archive
// many times and alternates between its index and its data); reads of BLOCK or more skip the cache.
#define BLOCK (256u << 10)
#define NBLOCKS 640                // 160 MB; RN_FILECACHE_MB lowers it on a phone profile (web/index.html)
#define SILENT_MUSIC_NAME "x_rn_silent.ras"
#define SILENT_MUSIC_PATH "@x_rn_silent.ras"
#define VIRTUAL_MENU_REL  "data/menu/menu.txt"
#define VIRTUAL_MENU_PATH "@data/menu/menu.txt"
static uint8_t *virtual_menu;
static uint64_t virtual_menu_size;
static int virtual_menu_state; // 0 = untried, 1 = ready, -1 = unavailable

// Decrypt in-place using R_File::decryptWithSeed (rlmfc.dll 0x100134a0; matches tools/ras.py decrypt()).
static void ras_decrypt(uint8_t *buf, size_t n, int32_t seed) {
    int32_t s = seed ? seed : 1;
    for (size_t i = 0; i < n; i++) {
        int32_t q = s / 0xb1;
        s = (int32_t)((uint32_t)s * 0xabu + (uint32_t)q * (uint32_t)(-0x763d));
        uint8_t r = (uint8_t)(i % 5u);
        uint8_t k = (uint8_t)(((i + 3u) * 6u) & 0xffu);
        uint8_t a = (uint8_t)((uint32_t)s & 0xffu);
        uint8_t b = buf[i];
        b = (uint8_t)((b << r) | (b >> (8u - r)));
        buf[i] = (uint8_t)((k ^ b) + a);
    }
}

static uint32_t u32le(const uint8_t *p) {
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static int read_exact(int fd, uint64_t off, uint8_t *buf, size_t n) {
    size_t got = 0;
    while (got < n) {
        int64_t r = gf_read(fd, off + got, buf + got, n - got);
        if (r <= 0) return -1;
        got += (size_t)r;
    }
    return 0;
}

// Synthesize loose data/menu/menu.txt in memory from the user's own x_data.ras + menu_patch.inc.
// R_File::load (0x10011e20) tries loose fopen before *.RAS, so this overrides x_data's menu.txt with zero
// CDN/edge-cache mismatch (versioned by maxpayne.wasm / RN_V) and works identically on web, OPFS, and native.
static int virtual_menu_ensure(void) {
    if (virtual_menu_state != 0) return virtual_menu_state > 0 ? 0 : -1;
    virtual_menu_state = -1;
    int fd = gf_open("C:/MaxPayne/x_data.ras");
    if (fd < 0) { rn_log("files: virtual menu skipped (x_data.ras open=%d)", fd); virtual_menu_state = 0; return -1; }
    uint8_t hdr[0x2c];
    if (read_exact(fd, 0, hdr, sizeof hdr) < 0 || memcmp(hdr, "RAS\0", 4) != 0) { gf_close(fd); return -1; }
    int32_t seed = (int32_t)u32le(hdr + 4);
    ras_decrypt(hdr + 8, 0x24, seed);
    uint32_t nfiles = u32le(hdr + 8), ndirs = u32le(hdr + 12), ftsize = u32le(hdr + 16), dtsize = u32le(hdr + 20);
    if (!nfiles || !ftsize || ftsize > (16u << 20) || dtsize > (16u << 20)) { gf_close(fd); return -1; }
    uint8_t *ft = malloc(ftsize), *dt = dtsize ? malloc(dtsize) : NULL;
    if (!ft || (dtsize && !dt)) { free(ft); free(dt); gf_close(fd); return -1; }
    if (read_exact(fd, 0x2c, ft, ftsize) < 0 || (dtsize && read_exact(fd, (uint64_t)0x2c + ftsize, dt, dtsize) < 0)) {
        free(ft); free(dt); gf_close(fd); return -1;
    }
    ras_decrypt(ft, ftsize, seed);
    if (dt) ras_decrypt(dt, dtsize, seed);
    // Find \data\menu\ directory index dynamically (falls back to 349 if dt scan misses; supports localized archives too).
    int32_t menu_dir = 349;
    if (dt) {
        size_t dp = 0;
        for (uint32_t d = 0; d < ndirs && dp < dtsize; d++) {
            uint8_t *nul = memchr(dt + dp, 0, dtsize - dp);
            if (!nul) break;
            if (!strcasecmp((const char *)(dt + dp), "\\data\\menu\\")) { menu_dir = (int32_t)d; break; }
            dp = (size_t)(nul - dt) + 17;
        }
        free(dt);
    }
    uint64_t base = (uint64_t)0x2c + ftsize + dtsize, rel = 0, menu_off = 0;
    uint32_t menu_sz = 0, menu_method = 0;
    size_t p = 0;
    for (uint32_t i = 0; i < nfiles && p < ftsize; i++) {
        uint8_t *nul = memchr(ft + p, 0, ftsize - p);
        if (!nul) break;
        size_t e = (size_t)(nul - ft);
        if (e + 0x29 > ftsize) break;
        uint32_t orig = u32le(ft + e + 1), stored = u32le(ft + e + 5), dir = u32le(ft + e + 13), method = u32le(ft + e + 21);
        if (!strcasecmp((const char *)(ft + p), "menu.txt") && (int32_t)dir == menu_dir) {
            menu_off = base + rel;
            menu_sz = orig;
            menu_method = method;
            break;
        }
        rel += stored;
        p = e + 0x29;
    }
    free(ft);
    if (!menu_sz || menu_method != 3 || menu_sz > (1u << 20)) {
        rn_log("files: virtual menu skipped (menu.txt dir=%d sz=%u method=%u)", menu_dir, menu_sz, menu_method);
        gf_close(fd);
        return -1;
    }
    char *orig = malloc(menu_sz + 1);
    if (!orig) { gf_close(fd); return -1; }
    if (read_exact(fd, menu_off, (uint8_t *)orig, menu_sz) < 0) { free(orig); gf_close(fd); return -1; }
    gf_close(fd);
    orig[menu_sz] = 0;

    // Same transforms and order as tools/ras.py cheats_menu(): menu center (header), difficulties unlocked (OnInit),
    // Chapters before Load Game, Co-op + Cheats before Credits. A missing center line only keeps the retail value.
    const char *p_off = strstr(orig, MENU_PATCH_OFFSET_OLD);
    const char *p_on = strstr(orig, MENU_PATCH_ONINIT_ANCHOR);
    const char *p_ch = strstr(orig, MENU_PATCH_CHAPTERS_ANCHOR);
    const char *p_cr = strstr(orig, MENU_PATCH_ANCHOR);
    size_t off_old_len = sizeof(MENU_PATCH_OFFSET_OLD) - 1, off_new_len = sizeof(MENU_PATCH_OFFSET_NEW) - 1;
    size_t on_anchor_len = sizeof(MENU_PATCH_ONINIT_ANCHOR) - 1;
    if (!p_on || !p_ch || !p_cr || p_on + on_anchor_len > p_ch || p_ch > p_cr) {
        rn_log("files: virtual menu skipped (anchors not found in x_data.ras menu.txt)");
        free(orig);
        return -1;
    }
    if (p_off && p_off + off_old_len > p_on) p_off = NULL;
    if (!p_off) rn_log("files: virtual menu keeps retail MenuTextOffsetY (line not found before OnInit)");
    size_t on_extra_len = sizeof(MENU_PATCH_ONINIT_EXTRA) - 1;
    size_t chap_len = sizeof(MENU_PATCH_CHAPTERS_PAGE) - 1;
    size_t pages_len = sizeof(MENU_PATCH_PAGES) - 1;
    size_t total = menu_sz - (p_off ? off_old_len : 0) + (p_off ? off_new_len : 0) + on_extra_len + chap_len + pages_len;
    uint8_t *out = malloc(total + 1);
    if (!out) { free(orig); return -1; }
    uint8_t *w = out;
    const char *r = orig;
#define MENU_COPY(src, n) do { size_t n_ = (size_t)(n); memcpy(w, (src), n_); w += n_; } while (0)
    if (p_off) {
        MENU_COPY(r, p_off - r);
        MENU_COPY(MENU_PATCH_OFFSET_NEW, off_new_len);
        r = p_off + off_old_len;
    }
    MENU_COPY(r, (p_on + on_anchor_len) - r);
    MENU_COPY(MENU_PATCH_ONINIT_EXTRA, on_extra_len);
    r = p_on + on_anchor_len;
    MENU_COPY(r, p_ch - r);
    MENU_COPY(MENU_PATCH_CHAPTERS_PAGE, chap_len);
    r = p_ch;
    MENU_COPY(r, p_cr - r);
    MENU_COPY(MENU_PATCH_PAGES, pages_len);
    r = p_cr;
    MENU_COPY(r, (orig + menu_sz) - r);
#undef MENU_COPY
    if ((size_t)(w - out) != total) {
        rn_log("files: virtual menu skipped (size %zu != %zu)", (size_t)(w - out), total);
        free(out);
        free(orig);
        return -1;
    }
    *w = 0;
    free(orig);
    virtual_menu = out;
    virtual_menu_size = (uint64_t)(w - out);
    virtual_menu_state = 1;
    rn_log("files: virtual %s ready (%llu B from x_data.ras)", VIRTUAL_MENU_REL, (unsigned long long)virtual_menu_size);
    return 0;
}
// Save files live whole in memory (data): changed there, written back whole by gf_flush and gf_close.
typedef struct {
    int used, refs, save, dirty, snap;      // snap: a read-only handle whose bytes were all read at open (a save)
    uint64_t size, cap;
    char real[512];
    FILE *f;
    uint8_t *data;
    const uint8_t *literal;
} GFile;
static GFile files[MAXF];
static char root[1024], save_root[1024];
static char last_open[512];
static int no_movies, no_hd, no_music;

static int flag_on(const char *name) {
    const char *s = getenv(name);
    return s && !strcmp(s, "1");
}

void files_set_root(const char *dir) {
    no_movies = flag_on("RN_NOMOVIES");
    no_hd = flag_on("RN_NOHD");
    no_music = flag_on("RN_NOMUSIC");
    snprintf(root, sizeof root, "%s", dir);
    snprintf(save_root, sizeof save_root, "%s/../save", dir);     // tools/serve.py serves the same save/
#ifdef __EMSCRIPTEN__
    level_prefetch_start();
#endif
#ifndef __EMSCRIPTEN__
    mkdir(save_root, 0755);
#endif
}

const char *files_last_open(void) { return last_open; }

// The caller supplies a game-relative path with slash separators.
static int omitted(const char *rel) {
    if (no_hd && !strncasecmp(rel, "data/database", 13) && (!rel[13] || rel[13] == '/')) return 1;
    if (no_music && (!strcasecmp(rel, "x_music.ras") || !strcasecmp(rel, SILENT_MUSIC_NAME))) return 1;
    if (!no_movies) return 0;
    if (!strncasecmp(rel, "movies", 6) && (!rel[6] || rel[6] == '/')) return 1;
    const char *ext = strrchr(rel, '.');
    return ext && (!strcasecmp(ext, ".mpg") || !strcasecmp(ext, ".bik") || !strcasecmp(ext, ".avi"));
}

static int omitted_entry(const char *dir, const char *name) {
    if (!no_movies && !no_hd && !no_music) return 0;
    char rel[1100];
    snprintf(rel, sizeof rel, "%s%s%s", dir, *dir ? "/" : "", name);
    return omitted(rel);
}
// The save folder is the user's My Documents: Max Payne keeps "Max Payne Savegames" there (exe 0x40f9e0,
// SHGetSpecialFolderPathA CSIDL_PERSONAL); host state (registry.tsv) sits next to it.
#define SAVE_DIR "C:/Documents and Settings/Player/My Documents"

static char cwd[512] = "C:/MaxPayne";
// An absolute name with '/' separators: relative names join the current directory, "\x" is on drive C:,
// and "." and ".." components are resolved.
static void absolute(const char *gpath, char *out, size_t n) {
    char p[1100];
    if (gpath[0] && gpath[1] == ':') snprintf(p, sizeof p, "%s", gpath);
    else if (gpath[0] == '\\' || gpath[0] == '/') snprintf(p, sizeof p, "C:%s", gpath);
    else snprintf(p, sizeof p, "%s/%s", cwd, gpath);
    for (char *q = p; *q; q++) if (*q == '\\') *q = '/';
    char *part[64];
    int np = 0;
    char *save;
    for (char *t = strtok_r(p + 2, "/", &save); t && np < 64; t = strtok_r(NULL, "/", &save)) {
        if (!strcmp(t, ".")) continue;
        if (!strcmp(t, "..")) { if (np) np--; continue; }
        part[np++] = t;
    }
    snprintf(out, n, "%c:", p[0]);
    for (int k = 0; k < np; k++) { strncat(out, "/", n - strlen(out) - 1); strncat(out, part[k], n - strlen(out) - 1); }
    if (np == 0) strncat(out, "/", n - strlen(out) - 1);
}
// C:\MaxPayne\a\b, or a\b relative to the current directory -> "a/b": 0 in the game folder, 1 in the save
// folder, -1 outside both. D:\ is the CD-ROM drive with the game disc in it; the OWNER's folder holds those files too.
static int game_rel(const char *gpath, char *rel, size_t n) {
    char p[512];
    absolute(gpath, p, sizeof p);
    const char *r = p;
    int save = 0, k = (int)strlen(SAVE_DIR);
    if (!strncasecmp(p, SAVE_DIR, k) && (p[k] == '/' || !p[k])) r = p + k + (p[k] == '/'), save = 1;
    else if (!strncasecmp(p, "C:/MaxPayne", 11) && (p[11] == '/' || !p[11])) r = p + 11 + (p[11] == '/');
    else if ((p[0] == 'D' || p[0] == 'd') && p[1] == ':' && (p[2] == '/' || !p[2])) r = p + 2 + (p[2] == '/');
    else if (p[0] && p[1] == ':') return -1;
    char *o = rel;
    for (; *r && (size_t)(o - rel) < n - 1; r++)
        if (!(*r == '/' && (o == rel || o[-1] == '/'))) *o++ = *r;     // drop empty components
    *o = 0;
    return save;
}

#ifdef __EMSCRIPTEN__
#include <emscripten.h>
// Where the files come from: RN_FILES (web/opfs.js) is a blob: URL of {game, save}, each [[path, size, blob URL]] (size -1 =
// a directory), for the game folder and saves the page keeps in OPFS; without it, tools/serve.py's /game-files.json and
// /save-files.json, read by path. Module.rnUrls maps "game/<path>" / "save/<path>" to the URL web_read asks.
EM_JS(void, web_files, (const char *opfs), {
    if (Module.rnFiles) return;
    opfs >>>= 0;
    var get = u => { var x = new XMLHttpRequest(); x.open('GET', u, false); x.send(); return JSON.parse(x.responseText); };
    var u = opfs ? UTF8ToString(opfs) : '';
    Module.rnUrls = new Map();
    if (u) {
        Module.rnFiles = get(u);
        for (const [p, n, b] of Module.rnFiles.game) Module.rnUrls.set('game/' + p, b);
        for (const [p, n, b] of Module.rnFiles.save) if (b) Module.rnUrls.set('save/' + p, b);
    } else Module.rnFiles = { game: get('/game-files.json'), save: null };
    // Compressible files also exist as 1 MB gzip pieces (tools/build_public.py gzip_pieces); a host without them answers 404.
    var z = { piece: 1, files: {} };
    try {
        var x = new XMLHttpRequest(); x.open('GET', '/game-z.json', false); x.send();
        if (x.status === 200) z = JSON.parse(x.responseText);
    } catch (e) {}
    Module.rnZ = z;
    Module.rnZc = new Map();
    var files = new Map(), dirs = new Set();
    for (const [p, n] of Module.rnFiles.game) {
        var low = p.toLowerCase();
        files.set(low, [p, n]);
        var parts = low.split('/');
        for (var k = 1; k < parts.length; k++) dirs.add(parts.slice(0, k).join('/'));
    }
    Module.rnIndex = { files: files, dirs: dirs };
});
// Every guest thread runs in its own worker with its own Module: each loads the index on its first use.
static void files_load(void) { web_files(getenv("RN_FILES")); }
// A level hint's bytes of a piece-backed file (web_read): its gzip pieces are fetched and dropped, so they wait in the browser's
// HTTP cache (immutable, on disk) instead of the phone's 32 MB block cache, which held 16 MB of a 117 MB hint and let the guest
// wait ~200 ms per miss for 20 s of part1_level1 (out/loadz1120/phone_log). 1 if it did that, 0 if the file has no pieces.
EM_JS(int, rn_zwarm, (const char *real), {
    var r = UTF8ToString(real >>> 0);
    return !Module.rnUrls.get(r) && Module.rnZ.files[r] ? 1 : 0;
});
EM_JS(int, web_warm, (const char *real, double off, double n), {
    var r = UTF8ToString(real >>> 0), names = Module.rnUrls.get(r) ? null : Module.rnZ.files[r], P = Module.rnZ.piece;
    if (!names) return 0;
    for (var k = Math.floor(off / P); k <= Math.floor((off + n - 1) / P) && k < names.length; k++) {
        try { var x = new XMLHttpRequest(); x.open('GET', '/game-z/' + names[k] + '.gz', false); x.responseType = 'arraybuffer'; x.send(); } catch (e) {}
    }
    return 1;
});
// A small text file of the site: fetch its UTF-8 byte length (or -1), then copy into a caller-sized buffer.
EM_JS(int, web_text_fetch, (const char *url), {
    try {
        var u = UTF8ToString(url >>> 0);
        var x = new XMLHttpRequest();
        x.open('GET', u, false);
        x.send();
        if (x.status !== 200) { err('files: ' + u + ': HTTP ' + x.status); return -1; }
        Module.rnLastText = x.responseText;
        return lengthBytesUTF8(x.responseText);
    } catch (e) { err('files: ' + UTF8ToString(url >>> 0) + ': ' + e.message); return -1; }
});
EM_JS(int, web_text_copy, (char *out, int cap), {
    var s = Module.rnLastText || '';
    Module.rnLastText = null;
    out >>>= 0;
    if (!out || cap <= 0) return 0;
    return stringToUTF8(s, out, cap);
});
// Index of game/: lower-case path -> [real path, size]; directories too.
EM_JS(double, web_lookup, (const char *rel, char *real, int realsz), {
    rel >>>= 0; real >>>= 0;
    var key = UTF8ToString(rel).toLowerCase();
    var e = Module.rnIndex.files.get(key);
    if (!e) return Module.rnIndex.dirs.has(key) || key === '' ? -2 : -1;
    stringToUTF8(e[0], real, realsz);
    return e[1];
});
// The save folder's index, "path\tsize\n" per entry (size -1 = a directory): its length.
EM_JS(int, web_save_index, (char *out, int outsz), {
    out >>>= 0;
    var list = Module.rnFiles.save;
    if (!list) { var x = new XMLHttpRequest(); x.open('GET', '/save-files.json', false); x.send(); list = JSON.parse(x.responseText); }
    var s = '';
    for (const [p, n] of list) s += p + '\t' + n + '\n';
    if (lengthBytesUTF8(s) >= outsz) return -1;
    return stringToUTF8(s, out, outsz);
});
// Names in a game directory, "name\tsize\n" (size -1 = a directory), into out; the count.
EM_JS(int, web_list, (const char *rel, char *out, int outsz), {
    rel >>>= 0; out >>>= 0;
    var dir = UTF8ToString(rel).toLowerCase(), seen = new Map();
    var add = (p, n) => {
        var low = p.toLowerCase();
        if (dir && !low.startsWith(dir + '/')) return;
        var rest = p.slice(dir ? dir.length + 1 : 0), k = rest.indexOf('/');
        if (k < 0) seen.set(rest, n); else if (!seen.has(rest.slice(0, k))) seen.set(rest.slice(0, k), -1);
    };
    for (const [low, e] of Module.rnIndex.files) add(e[0], e[1]);
    var s = '';
    for (const [name, n] of seen) s += name + '\t' + n + '\n';
    stringToUTF8(s, out, outsz);
    return seen.size;
});
// real is "game/<path>" or "save/<path>". A server that ignores Range sends the whole file (200): the part is cut from it.
EM_JS(int, web_read, (const char *real, double off, uint8_t *dst, int n), {
    real >>>= 0; dst >>>= 0;
    // The game has no answer to a failed read (it hangs on its loading screen), and a play over the internet makes hundreds
    // of requests: a dropped one (a phone changing cell, a 5xx at the edge) is asked again after 0.3, 1, 2, 4 s.
    var r = UTF8ToString(real), waits = [300, 1000, 2000, 4000];
    var get = (url, range, ok) => {
        for (var t = 0; ; t++) {
            try {
                var x = new XMLHttpRequest();
                x.open('GET', url, false);
                x.responseType = 'arraybuffer';
                if (range) x.setRequestHeader('Range', range);
                x.send();
                if (ok(x)) return x;
                err('files: ' + r + ' ' + url + ' ' + range + ': HTTP ' + x.status + ', try ' + (t + 1));
            } catch (e) { err('files: ' + r + ' ' + url + ' ' + range + ': ' + e.message + ', try ' + (t + 1)); }
            if (t === waits.length) return null;
            try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waits[t]); }
            catch (e) { var end = Date.now() + waits[t]; while (Date.now() < end) {} }
        }
    };
    var names = Module.rnUrls.get(r) ? null : Module.rnZ.files[r];     // a blob: of the page (web/opfs.js) wins
    if (names) {
        // Gzip pieces: the browser decodes them (Content-Encoding). This worker keeps its last 4, so the guest's 256 KB
        // blocks of one piece cost one request.
        var P = Module.rnZ.piece, done = 0;
        while (done < n) {
            var at = off + done, k = Math.floor(at / P), name = names[k], piece = Module.rnZc.get(name);
            if (!name) break;
            if (piece) Module.rnZc.delete(name);
            else {
                var x = get('/game-z/' + name + '.gz', null, x => x.status === 200);
                if (!x) return -1;
                piece = new Uint8Array(x.response);
                if (Module.rnZc.size >= 4) Module.rnZc.delete(Module.rnZc.keys().next().value);
            }
            Module.rnZc.set(name, piece);
            var a = piece.subarray(at - k * P, Math.min(piece.length, at - k * P + n - done));
            if (!a.length) break;
            HEAPU8.set(a, dst + done);
            done += a.length;
        }
        return done;
    }
    var url = Module.rnUrls.get(r) || '/' + r.split('/').map(encodeURIComponent).join('/');
    var x = get(url, 'bytes=' + off + '-' + (off + n - 1), x => x.status === 206 || (x.status === 200 && x.response.byteLength >= off + n));
    if (!x) return -1;
    var a = x.status === 206 ? new Uint8Array(x.response) : new Uint8Array(x.response, off, n);
    HEAPU8.set(a, dst);
    return a.length;
});
#endif

// RN_FILELOG: every guest read (file, offset, size) and, on the web, every request to the server; default runs print only errors.
static int filelog(void) { static int v = -1; if (v < 0) v = getenv("RN_FILELOG") != NULL; return v; }
#ifdef __EMSCRIPTEN__
// A synchronous request holds the GIL while the page answers: with RN_FILELOG, the ones that take 5 ms or more are logged.
static void slow_log(const char *what, const char *rel, uint64_t t0) {
    if (filelog() && now_us() - t0 >= 5000) rn_log("slow request %s %s: %.1f ms (GIL held)", what, rel, (double)(now_us() - t0) / 1000);
}
#endif
#ifdef __EMSCRIPTEN__
// The save folder lives in this table after one GET of its index: lookups, listings and reads of what this page wrote
// never wait for the server, and writes go out behind the game, in order, from the page's main thread (save_send). Each
// synchronous request cost 2-3 ms with the GIL held: a save (~20 of them) took 40-70 ms in one frame of play (#5).
// The page is the folder's only writer (each port has its own save folder, tools/serve.py).
typedef struct { char rel[256]; int dir; uint64_t size; uint8_t *data; } SaveEnt;   // data NULL: on the server, not read yet
static SaveEnt *saves;
static int nsaves, capsaves;
static SaveEnt *save_get(const char *rel) {
    for (int k = 0; k < nsaves; k++) if (!strcasecmp(saves[k].rel, rel)) return &saves[k];
    return NULL;
}
static SaveEnt *save_add(const char *rel, int dir) {
    SaveEnt *e = save_get(rel);
    if (e) return e;
    if (nsaves == capsaves) saves = realloc(saves, sizeof *saves * (capsaves = capsaves ? capsaves * 2 : 64));
    e = &saves[nsaves++];
    memset(e, 0, sizeof *e);
    snprintf(e->rel, sizeof e->rel, "%s", rel);
    e->dir = dir;
    return e;
}
static void save_index(void) {
    static int loaded;
    if (loaded) return;
    loaded = 1;
    static char list[1 << 18];
    files_load();
    if (web_save_index(list, sizeof list) < 0) { rn_log("save folder index too big"); return; }
    for (char *l = list, *next; *l; l = next) {
        char *e = strchr(l, '\n');
        if (e) { *e = 0; next = e + 1; } else next = l + strlen(l);     // the last line may lack its '\n'
        char *t = strchr(l, '\t');
        if (!t) continue;                                                // a malformed line: skip it
        *t = 0;
        double v = atof(t + 1);
        for (char *c = strchr(l, '/'); c; c = strchr(c + 1, '/')) { *c = 0; save_add(l, 1); *c = '/'; }   // its parents
        save_add(l, v < 0)->size = v < 0 ? 0 : (uint64_t)v;
    }
}
// The bytes of a save file: read from the server once, then kept. 0 = e->data holds e->size bytes.
static int save_bytes(SaveEnt *e) {
    if (e->data) return 0;
    char real[300];
    snprintf(real, sizeof real, "save/%s", e->rel);
    e->data = malloc(e->size ? e->size : 1);
    files_load();
    if (e->data && (!e->size || web_read(real, 0, e->data, (int)e->size) == (int)e->size)) return 0;
    free(e->data);
    e->data = NULL;
    return -1;
}
// PUT a file (p, n), PUT a directory (dir), or DELETE (del), queued on the page's main thread (FIFO, then one promise
// chain): the game thread does not wait. A failed request is a console error in the page log.
static void save_send(const char *rel, const uint8_t *p, uint64_t n, int dir, int del) {
    char *r = strdup(rel);
    uint8_t *b = p ? malloc(n ? n : 1) : NULL;
    if (!r || (p && !b)) {      // out of memory: an empty PUT would truncate the player's save to 0 bytes, so send nothing
        free(r);
        free(b);
        rn_log("save: out of memory, %s not written", rel);
        MAIN_THREAD_ASYNC_EM_ASM({ if (Module.rnSaveFailed) Module.rnSaveFailed('out of memory'); });
        return;
    }
    if (n) memcpy(b, p, n);
    MAIN_THREAD_ASYNC_EM_ASM({
        var r = $0 >>> 0;      // one var per statement: a top-level comma would split the macro argument
        var b = $1 >>> 0;
        var rel = UTF8ToString(r);
        var url = '/save/' + rel.split('/').map(encodeURIComponent).join('/') + ($3 ? '/' : '');
        var body = b ? HEAPU8.slice(b, b + $2) : null;
        var method = $4 ? 'DELETE' : 'PUT';
        _free(r);
        if (b) _free(b);
        var bad = why => Module.rnSaveFailed(method + ' ' + rel + ': ' + why);    // web/index.html: the player sees it
        if (Module.rnSave) { Module.rnSave(method, rel, $3, body).catch(e => bad(e.message)); return; }   // web/opfs.js: in order, in its worker
        Module.rnSaveQ = (Module.rnSaveQ || Promise.resolve()).then(() => fetch(url, { method: method, body: body }))
            .then(x => { if (!x.ok && !($4 && x.status === 404)) bad('HTTP ' + x.status); }, e => bad(e));   // deleting what is gone: done
    }, r, b, (int)n, dir, del);
}
#endif
// 0 = found (size set), 1 = a directory, -1 = missing, -2 = outside the game and save folders.
static int lookup(const char *gpath, char *real, size_t n, uint64_t *size) {
    char rel[512];
    int save = game_rel(gpath, rel, sizeof rel);
    if (save < 0) return -2;
    // BRIDGE: the guest requires music definitions even when the soundtrack archive is omitted (0x528dc0).
    if (!save && no_music && !strcasecmp(rel, SILENT_MUSIC_NAME)) {
        snprintf(real, n, "%s", SILENT_MUSIC_PATH);
        *size = sizeof silent_music;
        return 0;
    }
    // Virtual loose menu.txt (Co-op + Cheats + unlocked difficulties), spliced from the user's x_data.ras.
    if (!save && !strcasecmp(rel, VIRTUAL_MENU_REL) && virtual_menu_ensure() == 0) {
        snprintf(real, n, "%s", VIRTUAL_MENU_PATH);
        *size = virtual_menu_size;
        return 0;
    }
    if (!save && omitted(rel)) {
        if (filelog()) rn_log("files: omitted %s", rel);
        return -1;
    }
#ifdef __EMSCRIPTEN__
    files_load();
    if (save) {
        save_index();
        SaveEnt *e = *rel ? save_get(rel) : NULL;
        if (!*rel || (e && e->dir)) return 1;
        if (!e) return -1;
        snprintf(real, n, "save/%s", e->rel);
        *size = e->size;
        return 0;
    }
    char g[512];
    uint64_t t0 = now_us();
    double r = web_lookup(rel, g, sizeof g);
    slow_log("lookup", rel, t0);
    if (r == -2) return 1;
    if (r < 0) return -1;
    snprintf(real, n, "game/%s", g);
    *size = (uint64_t)r;
    return 0;
#else
    // Each component, matched without case against the directory on disk.
    snprintf(real, n, "%s", save ? save_root : root);
    for (char *c = rel; *c;) {
        char *e = strchr(c, '/');
        if (e) *e = 0;
        size_t len = strlen(real);
        snprintf(real + len, n - len, "/%s", c);
        struct stat sb;
        if (stat(real, &sb)) {
            real[len] = 0;
            DIR *d = opendir(real);
            int found = 0;
            struct dirent *de;
            while (d && (de = readdir(d)))
                if (!strcasecmp(de->d_name, c)) { snprintf(real + len, n - len, "/%s", de->d_name); found = 1; break; }
            if (d) closedir(d);
            if (!found) return -1;
        }
        if (!e) break;
        c = e + 1;
    }
    struct stat sb;
    if (stat(real, &sb)) return -1;
    if (S_ISDIR(sb.st_mode)) return 1;
    *size = (uint64_t)sb.st_size;
    return 0;
#endif
}

// 0 = a file, 1 = a directory, -1 = missing, -2 = outside the game folder.
int gf_stat(const char *gpath) {
    char real[512];
    uint64_t size;
    return lookup(gpath, real, sizeof real, &size);
}

static int save_rel(const char *gpath, char *rel, size_t n);
// Opens a game file: id >= 0, or -1 missing, -2 outside the folder, -3 a directory.
int gf_open(const char *gpath) {
    char real[512];
    uint64_t size = 0;
    int r = lookup(gpath, real, sizeof real, &size);
    if (r) return r == 1 ? -3 : r;
    for (int k = 0; k < MAXF; k++) {
        GFile *g = &files[k];
        if (g->used) continue;
        memset(g, 0, sizeof *g);
        if (!strcmp(real, SILENT_MUSIC_PATH)) g->literal = silent_music;
        else if (!strcmp(real, VIRTUAL_MENU_PATH)) g->literal = virtual_menu;
#ifndef __EMSCRIPTEN__
        if (!g->literal) {
            g->f = fopen(real, "rb");
            if (!g->f) return -1;
        }
#endif
        g->used = 1;
        g->refs = 1;
        g->size = size;
        snprintf(g->real, sizeof g->real, "%s", real);
#ifdef __EMSCRIPTEN__
        // A save is read whole at open, from the save folder's table (save_bytes): a later write never tears a load.
        char rel[512];
        if (save_rel(gpath, rel, sizeof rel) == 1) {
            SaveEnt *e = save_get(real + 5);
            g->cap = size;
            g->data = malloc(size ? size : 1);
            if (!e || save_bytes(e) || !g->data) { free(g->data); g->data = NULL; g->used = g->refs = 0; return -1; }
            memcpy(g->data, e->data, size);
            g->snap = 1;                                      // gf_read serves it from memory; the handle stays read-only
        }
#endif
        snprintf(last_open, sizeof last_open, "%s", gpath);
        return k;
    }
    return -1;
}
uint64_t gf_size(int id) { return files[id].size; }
void gf_retain(int id) {
    if (id >= 0 && id < MAXF && files[id].used) files[id].refs++;
}
void gf_close(int id) {
    if (id < 0 || id >= MAXF || !files[id].used) return;
    if (--files[id].refs > 0) return;
    gf_flush(id);
    if (files[id].f) { fclose(files[id].f); files[id].f = NULL; }
    free(files[id].data);
    files[id].data = NULL;
    files[id].used = 0;
}
// Reads up to n bytes at off; returns the count (short at the end of the file), -1 on an I/O error.
#ifdef __EMSCRIPTEN__
// One request to the server, counted for the telemetry (callers hold the GIL and no mutex).
static int timed_read(const char *real, uint64_t at, uint8_t *dst, uint32_t n) {
    files_load();
    uint64_t t0 = now_us();
    gil_release();
    int r = web_read(real, (double)at, dst, (int)n);
    uint64_t dt = now_us() - t0;
    gil_acquire();
    if (filelog()) { static int k; if (k++ < 40000) rn_log("fetch %s off %llu n %u -> %d %.1f ms", real, (unsigned long long)at, n, r, (double)dt / 1000); }
    rn_telem.read_ms += (double)dt / 1000;
    rn_telem.reads++;
    rn_telem.read_kb += (r > 0 ? (uint32_t)r : 0) >> 10;
    return r;
}
#endif
#ifdef __EMSCRIPTEN__
enum BlkState { BLK_FREE, BLK_PREFETCHED, BLK_USED };
typedef struct { uint64_t key, blk, used; uint8_t *p; uint32_t len; enum BlkState state; } Block;
// Guest and helper threads (level_prefetch below) share blocks[]; a read of the cache, a copy out of a block and an insert run under
// blk_mu, a request to the server never does (pattern of RE-NFSU host/files.c blk_mu, Blk pieces).
static pthread_mutex_t blk_mu = PTHREAD_MUTEX_INITIALIZER;
static int pre_count;                                  // BLK_PREFETCHED blocks (under blk_mu)
#define NINFLIGHT 12
static struct { uint64_t key, b0, b1; int on; } inflight[NINFLIGHT];   // requests on their way (under blk_mu): 0-3 the helpers, 4+ guests
static int in_flight(uint64_t key, uint64_t b) {
    for (int i = 0; i < NINFLIGHT; i++) if (inflight[i].on && inflight[i].key == key && b >= inflight[i].b0 && b <= inflight[i].b1) return 1;
    return 0;
}
static Block blocks[NBLOCKS];
static uint64_t block_clock;
static uint64_t path_key(const char *s) { uint64_t h = 1469598103934665603ull; for (; *s; s++) h = (h ^ (uint8_t)*s) * 1099511628211ull; return h; }
// Open addressing under blk_mu; zero is empty, other entries are block indexes + 1.
#define BLK_HASH_SIZE 1024u
static uint16_t block_hash[BLK_HASH_SIZE];
_Static_assert(NBLOCKS < BLK_HASH_SIZE, "block hash needs an empty slot");
static unsigned block_bucket(uint64_t key, uint64_t b) {
    uint64_t h = key ^ (b * 0x9e3779b97f4a7c15ull);
    h = (h ^ (h >> 30)) * 0xbf58476d1ce4e5b9ull;
    h = (h ^ (h >> 27)) * 0x94d049bb133111ebull;
    return (unsigned)(h ^ (h >> 31)) & (BLK_HASH_SIZE - 1);
}
static Block *block_find(uint64_t key, uint64_t b) {
    unsigned h = block_bucket(key, b);
    while (block_hash[h]) {
        Block *c = &blocks[block_hash[h] - 1];
        if (c->key == key && c->blk == b) return c;
        h = (h + 1) & (BLK_HASH_SIZE - 1);
    }
    return NULL;
}
// The sole lifecycle writer. Free slots may retain their allocation for reuse.
static void block_state(Block *c, enum BlkState state) {
    if (c->state == state) return;
    if (c->state == BLK_PREFETCHED) pre_count--;
    switch (state) {
    case BLK_FREE: {
        unsigned hole = block_bucket(c->key, c->blk);
        while (block_hash[hole] != (unsigned)(c - blocks + 1)) hole = (hole + 1) & (BLK_HASH_SIZE - 1);
        // Shift entries whose probe path crosses the hole, including across the table's end.
        unsigned h = (hole + 1) & (BLK_HASH_SIZE - 1);
        while (block_hash[h]) {
            Block *v = &blocks[block_hash[h] - 1];
            unsigned home = block_bucket(v->key, v->blk);
            if (((h - home) & (BLK_HASH_SIZE - 1)) >= ((h - hole) & (BLK_HASH_SIZE - 1))) {
                block_hash[hole] = block_hash[h]; hole = h;
            }
            h = (h + 1) & (BLK_HASH_SIZE - 1);
        }
        block_hash[hole] = 0;
        break;
    }
    case BLK_PREFETCHED: pre_count++; break;
    case BLK_USED: break;
    }
    if (c->state == BLK_FREE) {
        unsigned h = block_bucket(c->key, c->blk);
        while (block_hash[h]) h = (h + 1) & (BLK_HASH_SIZE - 1);
        block_hash[h] = (uint16_t)(c - blocks + 1);
    }
    c->state = state;
}
// One free or least recently used slot of the cache (limit: RN_FILECACHE_MB).
static int cache_limit(void) {
    static int limit;
    if (!limit) {   // callers hold blk_mu
        const char *s = getenv("RN_FILECACHE_MB");
        long mb = s ? strtol(s, NULL, 10) : 0;
        if (mb <= 0 || mb > NBLOCKS / 4) limit = NBLOCKS;
        else limit = (mb < 8 ? 8 : (int)mb) * 4;
    }
    return limit;
}
// Eviction order: a free slot, else the least recently used block the guest has read; a prefetched block nobody has read goes
// last (its request is paid for and its reader is coming: evicting it by age fetched 93 MB of part1_level1 twice on the phone,
// 291 blocks, RN_FILELOG "refetch evict-unread"). keep_pre: a helper never evicts one at all (under blk_mu); NULL when every slot is one.
static Block *block_slot(int keep_pre) {
    Block *v = NULL, *pv = NULL;
    for (int i = 0; i < cache_limit(); i++) {
        Block *c = &blocks[i];
        if (c->state == BLK_FREE) return c;
        if (c->state == BLK_PREFETCHED) { if (!keep_pre && (!pv || c->used < pv->used)) pv = c; continue; }
        if (!v || c->used < v->used) v = c;
    }
    if (!v) v = pv;
    if (v && v->state == BLK_PREFETCHED && filelog()) rn_log("refetch evict-unread blk %llu", (unsigned long long)v->blk);
    if (v) block_state(v, BLK_FREE);
    return v;
}
// Blocks the guest has already read from the server (hashed on file and block, under blk_mu; 2^20 bits = 128 KB). The level hint is
// in file order, the guest reads in its own: a helper that brought a block the guest already read and lost to the LRU paid the
// request twice. A hash collision only makes a helper skip a block the guest then fetches itself.
#define SEEN_BITS (1u << 20)
static uint32_t seen_bits[SEEN_BITS / 32];
static unsigned seen_h(uint64_t key, uint64_t blk) { return (unsigned)(((key ^ (blk * 0x9E3779B97F4A7C15ull)) * 0xD6E8FEB86659FD93ull) >> 44); }
static void seen_set(uint64_t key, uint64_t blk) { unsigned h = seen_h(key, blk); seen_bits[h >> 5] |= 1u << (h & 31); }
static int seen_get(uint64_t key, uint64_t blk) { unsigned h = seen_h(key, blk); return seen_bits[h >> 5] >> (h & 31) & 1; }
// The block b of the file (BLOCK bytes, fewer at its end): from the cache, else one request; the least recently used one makes room.
// Read-ahead: a miss on the block after the file's last miss doubles the run fetched in that one request (1, 2, 4 .. RA_MAX
// blocks), as a disk read-ahead does. Over the internet a load is request count x round trip (rea/map/load.md), and a level
// streams its archives mostly in order (2026-11-19: 72 of 175 archive reads to the menu started where the last one ended).
#define RA_MAX 16                  // 4 MB per request at most (1 MB when cache_limit() <= 128 blocks / 32 MB)
static Block *block_get(GFile *g, uint64_t b) {
    uint64_t key = path_key(g->real);
    Block *c;
    for (;;) {      // a helper or concurrent guest reader has this block on its way: wait for it without holding the GIL
        c = block_find(key, b);
        if (c) { c->used = ++block_clock; block_state(c, BLK_USED); seen_set(key, b); return c; }
        if (!in_flight(key, b)) break;
        pthread_mutex_unlock(&blk_mu);
        gil_release();
        usleep(1000);
        gil_acquire();
        pthread_mutex_lock(&blk_mu);
    }
    int ra_max = cache_limit() <= 32 * 4 ? 4 : RA_MAX;
    static uint64_t last_key, last_blk, run = 1;
    run = key == last_key && b == last_blk + 1 ? (run * 2 > (uint64_t)ra_max ? (uint64_t)ra_max : run * 2) : 1;
    uint64_t at = b * BLOCK, nb = 1;
    while (nb < run && (b + nb) * BLOCK < g->size && !block_find(key, b + nb) && !in_flight(key, b + nb)) nb++;   // a helper's blocks are not asked twice
    uint64_t want = g->size - at < nb * BLOCK ? g->size - at : nb * BLOCK;
    int slot = -1;
    for (int i = 4; i < NINFLIGHT; i++) if (!inflight[i].on) { slot = i; break; }
    static uint8_t *slot4_buf;
    static int slot4_cap;
    uint8_t *buf;
    int own_buf = 0;
    if (slot == 4) {
        if (!slot4_buf || slot4_cap < ra_max) {
            uint8_t *nbuf = realloc(slot4_buf, (size_t)ra_max * BLOCK);
            if (!nbuf) return NULL;
            slot4_buf = nbuf;
            slot4_cap = ra_max;
        }
        buf = slot4_buf;
    } else {
        buf = malloc((size_t)want);
        if (!buf) return NULL;
        own_buf = 1;
    }
    if (slot >= 0) {
        inflight[slot].key = key; inflight[slot].b0 = b; inflight[slot].b1 = b + nb - 1; inflight[slot].on = 1;   // the helpers skip it (desk_after: 233 MB vs 137 MB unique by 70 s)
    }
    char real[512];
    snprintf(real, sizeof real, "%s", g->real);
    pthread_mutex_unlock(&blk_mu);
    int r = timed_read(real, at, buf, (uint32_t)want);
    pthread_mutex_lock(&blk_mu);
    if (slot >= 0) inflight[slot].on = 0;
    if (r <= 0) { if (own_buf) free(buf); return NULL; }
    last_key = key; last_blk = b + nb - 1;
    Block *first = NULL;
    for (uint64_t k = 0; k < nb && k * BLOCK < (uint64_t)r; k++) {
        Block *v = block_find(key, b + k);
        if (!v) {
            v = block_slot(0);
            if (!v->p && !(v->p = malloc(BLOCK))) { if (own_buf) free(buf); return NULL; }
            uint32_t len = (uint64_t)r - k * BLOCK < BLOCK ? (uint32_t)((uint64_t)r - k * BLOCK) : BLOCK;
            memcpy(v->p, buf + k * BLOCK, len);
            v->key = key; v->blk = b + k; v->len = len; v->used = ++block_clock;
            block_state(v, BLK_USED);
        } else {
            v->used = ++block_clock;
            block_state(v, BLK_USED);
        }
        seen_set(key, b + k);
        if (!first) first = v;
    }
    if (own_buf) free(buf);
    if (first) first->used = ++block_clock;     // the block asked for is the newest
    return first;
}

// ---- web: the chosen level's files come ahead of the game (RN_LEVELHINT=<level id>, web/index.html) ----------------------------
// Port of RE-NFSU host/files.c pre_main/pre_spawn (NPRE helper threads on a request queue). /level_hint.tsv has lines
// "level \t path \t offset \t length [\t phone|desktop]". Helpers fetch them in order into blocks[]; the guest's reads then hit.
// Budget: the helpers stop while unread prefetched blocks fill a quarter of the cache (the rest is the guest's working set: at half,
// part1_level1 on the phone re-read 26 MB of blocks it had read and lost), and never evict one (block_slot keep_pre), so
// the guest's use frees room and nothing is evicted before it is read (RE-NFSU 0ab0b2d: the hint must fit the cache).
#define NPRE 4
#define PCHUNK 8                   // blocks per request (2 MB)
#define NPQ 4096
static struct { char real[256]; uint64_t b0, b1; } pq[NPQ];
static unsigned pq_head, pq_tail;  // under blk_mu

static void *pre_main(void *first);
void rn_threads_live(int d, const char *who);     // host/threads.c (RN_THREADLOG)
static void pre_start(void *first) {
    pthread_t t;
    pthread_attr_t a;
    pthread_attr_init(&a);
    pthread_attr_setdetachstate(&a, PTHREAD_CREATE_DETACHED);
    pthread_attr_setstacksize(&a, 256 << 10);
    rn_threads_live(1, "prefetch");     // before: pre_main may finish (empty queue) before pthread_create returns
    if (pthread_create(&t, &a, pre_main, first)) { rn_threads_live(-1, "prefetch"); rn_log("files: could not start a prefetch worker"); }
    pthread_attr_destroy(&a);
}

static void *pre_main(void *first) {
    uint8_t *buf = malloc(PCHUNK * BLOCK);
    if (!buf) { rn_threads_live(-1, "prefetch"); return NULL; }
    files_load();                  // each worker has its own Module.rnUrls
    if (first) {
        int sz = web_text_fetch("/level_hint.tsv");
        char *hint_text = sz >= 0 ? malloc((size_t)sz + 1) : NULL;
        int n = hint_text ? web_text_copy(hint_text, sz + 1) : -1;
        if (sz >= 0 && !hint_text) web_text_copy(NULL, 0);
        const char *lv = getenv("RN_LEVELHINT"), *ph = getenv("RN_LOWMEM") ? "phone" : "desktop";
        pthread_mutex_lock(&blk_mu);
        uint64_t kb = 0;
        for (char *l = n > 0 ? hint_text : 0; l && *l; ) {
            char id[64], path[256], dev[16] = "", real[300]; double off, len;
            int f = sscanf(l, "%63[^\t]\t%255[^\t]\t%lf\t%lf\t%15[^\t\n]", id, path, &off, &len, dev);
            if (f >= 4 && !strcmp(id, lv) && (f < 5 || !strcmp(dev, ph)) && len > 0) {
                for (char *p = path; *p; p++) if (*p == '\\') *p = '/';
                const char *rel = path + (path[0] == '/');   // tools/level_hint.py writes /game/<path>; cache keys are game/<path>
                if (!strncasecmp(rel, "game/", 5)) rel += 5;
                snprintf(real, sizeof real, "game/%s", rel);
                if (strlen(real) < 256 && !omitted(rel)) {
                    uint64_t b0 = (uint64_t)off / BLOCK, b1 = ((uint64_t)off + (uint64_t)len - 1) / BLOCK;
                    for (uint64_t b = b0; b <= b1 && pq_tail - pq_head < NPQ; b += PCHUNK) {
                        unsigned k = pq_tail++ % NPQ;
                        snprintf(pq[k].real, 256, "%s", real);
                        pq[k].b0 = b; pq[k].b1 = b + PCHUNK - 1 < b1 ? b + PCHUNK - 1 : b1;
                        kb += (pq[k].b1 - pq[k].b0 + 1) * (BLOCK >> 10);
                    }
                }
            }
            l = strchr(l, '\n'); if (l) l++;
        }
        const char *s = getenv("RN_NPRE");
        long workers = s && *s ? strtol(s, NULL, 10) :
            (flag_on("RN_COMPACT") || (flag_on("RN_LOWMEM") && cache_limit() <= 16 * 4) ? 1 : NPRE);
        if (workers < 1) workers = 1;
        if (workers > NPRE) workers = NPRE;
        rn_log("files: level prefetch %s: %u requests, %u KB, budget %u KB, %ld workers",
               lv, pq_tail, (unsigned)kb, cache_limit() / 4 * (BLOCK >> 10), pq_tail ? workers : 0);
        pthread_mutex_unlock(&blk_mu);
        free(hint_text);
        for (int k = 1; k < workers && pq_tail; k++) pre_start(NULL);
    }
    for (;;) {
        pthread_mutex_lock(&blk_mu);
        if (pq_head == pq_tail) { pthread_mutex_unlock(&blk_mu); break; }
        unsigned q = pq_head % NPQ;
        if (rn_zwarm(pq[q].real)) {     // no budget: the browser's cache holds it
            char real[256]; snprintf(real, sizeof real, "%s", pq[q].real);
            uint64_t b0 = pq[q].b0, b1 = pq[q].b1;
            pq_head++;
            pthread_mutex_unlock(&blk_mu);
            web_warm(real, (double)(b0 * BLOCK), (double)((b1 - b0 + 1) * BLOCK));
            continue;
        }
        uint32_t cap = cache_limit() / 4;
        if (cap < PCHUNK) cap = PCHUNK;     // a tiny cache: still one chunk at a time, never a wait that cannot end
        if ((uint32_t)pre_count + PCHUNK > cap) { pthread_mutex_unlock(&blk_mu); usleep(20000); continue; }
        uint64_t key = path_key(pq[q].real), b0 = pq[q].b0, b1 = pq[q].b1;
#define PRE_HAVE(x) (block_find(key, x) || in_flight(key, x) || seen_get(key, x))   // the guest or another helper got there first
        while (b0 <= b1 && PRE_HAVE(b0)) b0++;
        uint64_t e = b0;
        while (e < b1 && !PRE_HAVE(e + 1)) e++;      // one request covers a run of missing blocks, never blocks it already has
        if (e < b1) pq[q].b0 = e + 1; else pq_head++;    // the rest of the chunk stays queued
        b1 = b0 <= b1 ? e : b1;
        int slot = -1;
        for (int i = 0; i < 4 && b0 <= b1; i++) if (!inflight[i].on) { slot = i; break; }
        if (b0 > b1 || slot < 0) {      // nothing to bring, or all four lanes busy (cannot happen with NPRE 4 threads)
            pthread_mutex_unlock(&blk_mu); continue;
        }
        inflight[slot].key = key; inflight[slot].b0 = b0; inflight[slot].b1 = b1; inflight[slot].on = 1;
        char real[256]; snprintf(real, sizeof real, "%s", pq[q].real);
        pthread_mutex_unlock(&blk_mu);
        if (filelog()) rn_log("refetch helper %s blk %llu-%llu", real, (unsigned long long)b0, (unsigned long long)b1);
        int r = web_read(real, (double)(b0 * BLOCK), buf, (int)((b1 - b0 + 1) * BLOCK));   // not timed_read: rn_telem is the guest's
        pthread_mutex_lock(&blk_mu);
        for (uint64_t k = 0; r > 0 && k <= b1 - b0 && k * BLOCK < (uint64_t)r; k++) {
            if (block_find(key, b0 + k)) continue;
            Block *v = block_slot(1);
            if (!v) break;
            if (!v->p && !(v->p = malloc(BLOCK))) break;
            uint32_t len = (uint64_t)r - k * BLOCK < BLOCK ? (uint32_t)((uint64_t)r - k * BLOCK) : BLOCK;
            memcpy(v->p, buf + k * BLOCK, len);
            v->key = key; v->blk = b0 + k; v->len = len; v->used = ++block_clock;
            block_state(v, BLK_PREFETCHED);
        }
        inflight[slot].on = 0;
        pthread_mutex_unlock(&blk_mu);
    }
    free(buf);
    rn_threads_live(-1, "prefetch");
    return 0;
}

// ---- web: level packs (tools/level_pack.py) ---------------------------------------------------------------------------------
// Entering part1_level1 the engine reads 102 MB (HD) / 58 MB (light) of sparse extents of a few archives; as 256 KB blocks plus
// the hint above that cost 164 / 217 MB in ~520 / 560 requests. A pack is exactly those extents, recorded once per level and
// profile in first-read order, concatenated and cut into segments; each segment is one brotli object the browser decodes
// (Content-Encoding: br, Chrome and Safari; no DecompressionStream). /packs.tsv: "level \t hd|light \t id";
// /packs/<id>/index.tsv: "seg <count> <size>", "file <path>", "e <file> <off> <len>" in stream order; /packs/<id>/<k>.br.
// gf_read serves a byte inside an extent from its segment and every other byte from the block cache. Two helpers fetch the
// segments in order while the unread ones hold at most half the block cache's budget (16 MB on a phone); a segment is freed
// once every extent in it was read, or once the guest reads PK_LAG segments past it.
#define PK_LAG 4
typedef struct { uint64_t key, off, pos; uint32_t len; uint8_t done; } PkExt;
enum PkState { PK_NONE, PK_FLIGHT, PK_HERE, PK_GONE };
typedef struct { uint8_t *p; uint32_t len; int refs; enum PkState state; } PkSeg;
static pthread_mutex_t pk_mu = PTHREAD_MUTEX_INITIALIZER;
typedef struct {
    volatile int on;
    int slot;                      // 0 the boot pack (engine start to the first GM_Init), 1 the level pack
    unsigned gen;
    char id[80], level[64];
    PkExt *e; int ne; int *by;     // by: extent indexes sorted by (key, off)
    PkSeg *s; int ns; uint32_t seg; int next, top;
    int armed;                     // the engine named the level (GM_Init, a save); before, a boot read never takes from it
    int handed;                    // the page fetched every segment before the engine started (web/opfs.js): no request of ours
    uint64_t held, peak, hit_b, miss_b, gone_b; unsigned hit, miss, gone;   // gone: in the pack, but its segment was let go
    void *old[3];                  // the previous pack's arrays: a reader may still hold them, freed one start later
} Pack;
static Pack packs[2] = { { .slot = 0 }, { .slot = 1 } };
// web/opfs.js fetched the boot pack while the engine downloaded and hands its segments over as blob: URLs (manifest "packs").
EM_JS(int, pk_handed, (const char *url), {
    var p = Module.rnFiles && Module.rnFiles.packs;
    return p && p[UTF8ToString(url >>> 0)] ? 1 : 0;
});
EM_JS(int, pk_fetch, (const char *url, uint8_t *dst, int cap), {
    var u = UTF8ToString(url >>> 0), p = Module.rnFiles && Module.rnFiles.packs;
    if (p && p[u]) u = p[u];
    dst >>>= 0;
    for (var t = 0; t < 4; t++) {
        try {
            var x = new XMLHttpRequest();
            x.open('GET', u, false);
            x.responseType = 'arraybuffer';
            x.send();
            if (x.status === 200 && x.response.byteLength <= cap) { HEAPU8.set(new Uint8Array(x.response), dst); return x.response.byteLength; }
            err('files: ' + u + ': HTTP ' + x.status + ', ' + (x.response ? x.response.byteLength : 0) + ' B, try ' + (t + 1));
        } catch (e) { err('files: ' + u + ': ' + e.message + ', try ' + (t + 1)); }
        try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300 << t); } catch (e) {}
    }
    return -1;
});
static char *pk_text(const char *url) {
    int sz = web_text_fetch(url);
    char *t = sz >= 0 ? malloc((size_t)sz + 1) : NULL;
    if (!t) { if (sz >= 0) web_text_copy(NULL, 0); return NULL; }
    web_text_copy(t, sz + 1);
    return t;
}
static PkExt *pk_cmp_e;
static int pk_cmp(const void *a, const void *b) {
    const PkExt *x = &pk_cmp_e[*(const int *)a], *y = &pk_cmp_e[*(const int *)b];
    return x->key != y->key ? (x->key < y->key ? -1 : 1) : x->off < y->off ? -1 : x->off > y->off;
}
static void pk_report(Pack *P, const char *why) {     // under pk_mu
    if (P->id[0]) rn_log("files: pack %s %s: %u reads %.1f MB from the pack, %u reads %.1f MB not in it, %u reads %.1f MB let go, peak %.1f MB held",
                         P->level, why, P->hit, P->hit_b / 1048576.0, P->miss, P->miss_b / 1048576.0, P->gone, P->gone_b / 1048576.0, P->peak / 1048576.0);
}
static void pk_free_seg(Pack *P, PkSeg *s) {           // under pk_mu
    if (s->state == PK_HERE) { free(s->p); s->p = NULL; P->held -= s->len; }
    s->state = PK_GONE;
}
static void *pk_main(void *arg);
// The level about to load has a pack: start it (1), else 0. Runs on the thread that names the level; two small requests.
static int pk_start(int slot, const char *level, int armed) {
    Pack *P = &packs[slot];
    files_load();                  // pk_fetch asks Module.rnFiles for the page's copy of a segment
    const char *prof = getenv("RN_NOHD") ? "light" : "hd";
    static char *map;
    static int map_done;
    if (!map_done) { map_done = 1; map = pk_text("/packs.tsv"); }
    char id[80] = "";
    for (char *l = map; l && *l; ) {
        char lv[64], pf[16], x[80];
        if (sscanf(l, "%63[^\t]\t%15[^\t]\t%79[^\t\n]", lv, pf, x) == 3 && !strcasecmp(lv, level) && !strcmp(pf, prof)) { snprintf(id, sizeof id, "%s", x); break; }
        l = strchr(l, '\n'); if (l) l++;
    }
    pthread_mutex_lock(&pk_mu);
    int whole = 1;                  // asked again (boot hint, then GM_Init): keep it unless a segment was already let go
    for (int k = 0; k < P->ns && whole; k++) whole = P->s[k].state != PK_GONE;
    if (id[0] && !strcmp(id, P->id) && P->on && (whole || !P->armed)) { P->armed = armed; pthread_mutex_unlock(&pk_mu); return 1; }
    pk_report(P, "replaced");
    for (int k = 0; k < P->ns; k++) pk_free_seg(P, &P->s[k]);
    for (int k = 0; k < 3; k++) free(P->old[k]);
    P->old[0] = P->e; P->old[1] = P->by; P->old[2] = P->s;
    P->on = 0; P->gen++; P->id[0] = 0; P->e = NULL; P->by = NULL; P->s = NULL; P->ne = P->ns = 0;
    pthread_mutex_unlock(&pk_mu);
    if (!id[0]) return 0;
    char url[160];
    snprintf(url, sizeof url, "/packs/%s/index.tsv", id);
    int handed = pk_handed(url);
    char *t = pk_text(url);
    if (!t) return 0;
    int ns = 0, ne = 0, nf = 0, cap = 0, fcap = 0, bad = 0;
    uint32_t seg = 0;
    uint64_t *keys = NULL, pos = 0;
    PkExt *e = NULL;
    for (char *l = t; *l; ) {
        char path[300]; unsigned long long a, b; int f;
        if (sscanf(l, "seg %d %u", &ns, &seg) == 2) {}
        else if (sscanf(l, "file %299[^\n]", path) == 1) {
            if (nf == fcap) keys = realloc(keys, sizeof *keys * (fcap = fcap ? fcap * 2 : 64));
            keys[nf++] = path_key(path);
        } else if (sscanf(l, "e %d %llu %llu", &f, &a, &b) != 3 || f < 0 || f >= nf) bad++;   // every extent counts, or the stream positions shift
        else {
            if (ne == cap) e = realloc(e, sizeof *e * (cap = cap ? cap * 2 : 4096));
            e[ne++] = (PkExt){ keys[f], a, pos, (uint32_t)b, 0 };
            pos += b;
        }
        l = strchr(l, '\n'); if (!l) break; l++;
    }
    free(t); free(keys);
    if (bad || !ne || !ns || !seg || (uint64_t)ns * seg < pos || (uint64_t)(ns - 1) * seg >= pos) { free(e); rn_log("files: pack %s: bad index (%d lines)", id, bad); return 0; }
    int *by = malloc(sizeof *by * ne);
    PkSeg *s = calloc((size_t)ns, sizeof *s);
    for (int k = 0; k < ne; k++) by[k] = k;
    pk_cmp_e = e; qsort(by, ne, sizeof *by, pk_cmp);
    for (int k = 0; k < ns; k++) s[k].len = (uint32_t)((uint64_t)(k + 1) * seg <= pos ? seg : pos - (uint64_t)k * seg);
    for (int k = 0; k < ne; k++) for (uint64_t j = e[k].pos / seg; j <= (e[k].pos + e[k].len - 1) / seg; j++) s[j].refs++;
    pthread_mutex_lock(&pk_mu);
    snprintf(P->id, sizeof P->id, "%s", id); snprintf(P->level, sizeof P->level, "%s", level);
    P->e = e; P->ne = ne; P->by = by; P->s = s; P->ns = ns; P->seg = seg; P->next = 0; P->top = 0; P->armed = armed; P->handed = handed;
    P->held = P->peak = P->hit_b = P->miss_b = P->gone_b = 0; P->hit = P->miss = P->gone = 0;
    unsigned gen = P->gen;
    P->on = 1;
    pthread_mutex_unlock(&pk_mu);
    rn_log("files: pack %s %s: %d extents, %.1f MB in %d segments%s", level, prof, ne, pos / 1048576.0, ns, handed ? ", from the page" : "");
    for (int k = 0; k < (slot ? 2 : 0); k++) {     // the boot pack's segments come when the guest reads them (from the page's copy)
        pthread_t th; pthread_attr_t at;
        pthread_attr_init(&at); pthread_attr_setdetachstate(&at, PTHREAD_CREATE_DETACHED); pthread_attr_setstacksize(&at, 128 << 10);
        rn_threads_live(1, "pack");
        if (pthread_create(&th, &at, pk_main, (void *)(uintptr_t)(gen << 1 | (unsigned)slot))) rn_threads_live(-1, "pack");
        pthread_attr_destroy(&at);
    }
    return 1;
}
// Segment k into memory (under pk_mu, which it may drop): the caller's thread brings it when no helper is on it. NULL: gone.
static PkSeg *pk_get(Pack *P, int k, unsigned gen, int guest) {
    for (;;) {
        if (P->gen != gen) return NULL;
        PkSeg *s = &P->s[k];
        if (s->state == PK_HERE) return s;
        if (s->state == PK_GONE) return NULL;
        if (s->state == PK_FLIGHT) {
            pthread_mutex_unlock(&pk_mu);
            if (guest) gil_release();
            usleep(1000);
            if (guest) gil_acquire();
            pthread_mutex_lock(&pk_mu);
            continue;
        }
        s->state = PK_FLIGHT;
        P->held += s->len; if (P->held > P->peak) P->peak = P->held;
        uint32_t len = s->len;
        uint8_t *p = malloc(len);
        char url[160]; snprintf(url, sizeof url, "/packs/%s/%d.br", P->id, k);
        pthread_mutex_unlock(&pk_mu);
        if (guest) gil_release();
        int r = p ? pk_fetch(url, p, (int)len) : -1;
        if (guest) gil_acquire();
        pthread_mutex_lock(&pk_mu);
        if (P->gen != gen) { free(p); return NULL; }
        if (r != (int)len) { free(p); P->held -= len; s->state = PK_GONE; rn_log("files: pack segment %s: %d of %u B", url, r, len); return NULL; }
        s->p = p; s->state = PK_HERE;
    }
}
static void *pk_main(void *arg) {
    Pack *P = &packs[(uintptr_t)arg & 1];
    unsigned gen = (unsigned)((uintptr_t)arg >> 1);
    files_load();
    uint64_t budget = (uint64_t)cache_limit() / 2 * BLOCK;
    pthread_mutex_lock(&pk_mu);
    while (P->gen == gen) {
        while (P->next < P->ns && P->s[P->next].state != PK_NONE) P->next++;
        if (P->next >= P->ns) break;
        // Before the engine names the level (the boot hint), only while the boot pack comes from the page's memory, never ahead
        // of it on the line: on the 20 Mbit line the level pack's 45 MB queued ahead of the boot's own reads (level start
        // 49.6 s vs 27.0 s, public package, part1_level1 desktop).
        // And at most 16 MB ahead of its level: on desktop the whole 45 MB queued ahead of the boot's last reads (menu 33.3 s vs 24.8).
        uint64_t cap = P->armed ? budget : budget < (16u << 20) ? budget : (16u << 20);
        int wait = !P->armed && packs[0].on && !packs[0].handed;
        if (wait || (P->held && P->held + P->s[P->next].len > cap)) { pthread_mutex_unlock(&pk_mu); usleep(20000); pthread_mutex_lock(&pk_mu); continue; }
        pk_get(P, P->next, gen, 0);
    }
    pthread_mutex_unlock(&pk_mu);
    rn_threads_live(-1, "pack");
    return NULL;
}
// The read at of the file key: bytes copied out of the pack (0 = not in it; *end = where the pack's next extent of the file starts).
static uint32_t pk_read(Pack *P, uint64_t key, uint64_t at, uint8_t *dst, uint32_t want, uint64_t *end) {
    pthread_mutex_lock(&pk_mu);
    PkExt *e = P->e;
    unsigned gen = P->gen;
    if (!P->armed) { pthread_mutex_unlock(&pk_mu); return 0; }
    int lo = 0, hi = P->ne - 1, i = -1;
    while (lo <= hi) {                      // last extent at or before (key, at)
        int m = (lo + hi) / 2; PkExt *x = &e[P->by[m]];
        if (x->key < key || (x->key == key && x->off <= at)) { i = m; lo = m + 1; } else hi = m - 1;
    }
    PkExt *x = i >= 0 && e[P->by[i]].key == key ? &e[P->by[i]] : NULL;
    if (!x || at >= x->off + x->len) {
        int j = i + 1;
        if (j < P->ne && e[P->by[j]].key == key && e[P->by[j]].off < *end) *end = e[P->by[j]].off;
        uint64_t n = *end - at < want ? *end - at : want;
        if (P->on && P->gen == gen) { P->miss++; P->miss_b += n; }
        pthread_mutex_unlock(&pk_mu);
        return 0;
    }
    uint32_t n = x->off + x->len - at < want ? (uint32_t)(x->off + x->len - at) : want, got = 0;
    uint64_t p = x->pos + (at - x->off);
    while (got < n) {
        int k = (int)((p + got) / P->seg);
        PkSeg *s = pk_get(P, k, gen, 1);
        if (!s) { if (P->gen == gen) { P->gone++; P->gone_b += n - got; } break; }
        uint32_t o = (uint32_t)(p + got - (uint64_t)k * P->seg), m = s->len - o < n - got ? s->len - o : n - got;
        memcpy(dst + got, s->p + o, m);
        got += m;
        if (k > P->top) {
            P->top = k;
            // Only over the budget: the read order differs from the recording's (a chapter pick through web/ffwd.js read
            // segment 19 early), and freeing everything PK_LAG behind sent 17.6 MB of the pack back to the server as pieces.
            if (P->held > (uint64_t)cache_limit() / 2 * BLOCK)
                for (int j = 0; j < k - PK_LAG; j++) if (P->s[j].state == PK_HERE) pk_free_seg(P, &P->s[j]);
        }
    }
    if (P->gen == gen && got) {
        P->hit++; P->hit_b += got;
        if (at + got == x->off + x->len && !x->done) {
            x->done = 1;
            for (uint64_t j = x->pos / P->seg; j <= (x->pos + x->len - 1) / P->seg; j++)
                if (--P->s[j].refs <= 0 && P->s[j].state == PK_HERE) pk_free_seg(P, &P->s[j]);
            int left = 0;
            for (int j = 0; j < P->ns && !left; j++) left = P->s[j].state != PK_GONE && P->s[j].refs > 0;
            if (!left) pk_report(P, "read");
        }
        if (filelog() && P->hit % 200 == 0) pk_report(P, "so far");
    }
    pthread_mutex_unlock(&pk_mu);
    return got;
}
static void level_prefetch_start(void) {
    pk_start(0, "boot", 1);        // the boot pack, then the level's
    const char *e = getenv("RN_LEVELHINT");
    if (!e || !*e) return;
    if (pk_start(1, e, 0)) return; // a pack replaces the hint
    pre_start((void *)e);
}
#endif
// GM_Init names the next level (host/gamestate.c: [GM+0xb4] == 1, name at [GM+0xe0], handlers 0x4555f0 / 0x455890): its pack
// starts now, for every way into a level that goes through GM_Init (New Game, a chapter, the next level, the co-op follow).
void files_level_next(const char *level) {
#ifdef __EMSCRIPTEN__
    pk_start(1, level, 1);
#else
    (void)level;
#endif
}
// A save is about to load ([GM+0xb4] == 2: slot [GM+0xb8], or slot -1 and the path at [GM+0xbc], executor 0x451960 -> 0x40fff0):
// the level is the name in its chunk 0x10 (rea/map/files.md), "part<n>_level<n>[b]", the first such string in the file (chunk 1
// before it holds the description and a TGA thumbnail). The page's own copy of the save answers (save_bytes), so this is one
// scan of ~300 KB on the game thread, then the pack's two small requests.
void files_level_from_save(int slot, const char *path) {
#ifdef __EMSCRIPTEN__
    char name[64];
    const char *b = path && *path ? strrchr(path, '\\') : NULL;
    if (path && *path) snprintf(name, sizeof name, "%s", b ? b + 1 : path);
    else snprintf(name, sizeof name, "savegame%03d.mps", slot);           /* 0x868318 "%s\\savegame%03i.mps" */
    save_index();
    size_t nl = strlen(name);
    for (int k = 0; k < nsaves; k++) {
        size_t rl = strlen(saves[k].rel);
        if (saves[k].dir || rl < nl || strcasecmp(saves[k].rel + rl - nl, name) || (rl > nl && saves[k].rel[rl - nl - 1] != '/')) continue;
        if (save_bytes(&saves[k])) return;
        const uint8_t *d = saves[k].data;
        for (uint64_t i = 0; i + 12 < saves[k].size; i++) {
            if (memcmp(d + i, "part", 4) || !isdigit(d[i + 4]) || memcmp(d + i + 5, "_level", 6) || !isdigit(d[i + 11])) continue;
            char lv[32]; int n = 0;
            while (n < 31 && i + n < saves[k].size && (isalnum(d[i + n]) || d[i + n] == '_')) { lv[n] = (char)d[i + n]; n++; }
            lv[n] = 0;
            rn_log("files: save %s holds %s", name, lv);
            pk_start(1, lv, 1);
            return;
        }
        return;
    }
#else
    (void)slot; (void)path;
#endif
}
int64_t gf_read(int id, uint64_t off, uint8_t *dst, uint32_t n) {
#ifdef __EMSCRIPTEN__
    // Cached archive reads also separate long stretches of level initialization.
    d3d_load_checkpoint();
#endif
    GFile *g = &files[id];
    if (filelog()) { static int k; if (k++ < 40000) rn_log("fread %s off %llu n %u", g->real, (unsigned long long)off, n); }
    if (off >= g->size) return 0;
    if (n > g->size - off) n = (uint32_t)(g->size - off);
    if (g->literal) { memcpy(dst, g->literal + off, n); return n; }
    if (g->save || g->snap) { memcpy(dst, g->data + off, n); return n; }
#ifdef __EMSCRIPTEN__
    char real[512];
    snprintf(real, sizeof real, "%s", g->real);
    uint32_t done = 0;
    while (done < n) {
        uint64_t at = off + done;
        uint32_t want = n - done;
        if (packs[0].on || packs[1].on) {   // the packs first; a byte they lack comes below, up to their next extent
            uint64_t end = UINT64_MAX, key = path_key(real);
            uint32_t got = 0;
            for (int k = 0; k < 2 && !got; k++) if (packs[k].on) got = pk_read(&packs[k], key, at, dst + done, want, &end);
            if (got) { done += got; continue; }
            if (end - at < want) want = (uint32_t)(end - at);
        }
        if (want >= BLOCK) {        // large reads go straight to the destination, up to the first block a helper brought or is bringing
            uint64_t key = path_key(real), b = at / BLOCK, e = (at + want - 1) / BLOCK, k = b;
            pthread_mutex_lock(&blk_mu);
            while (k <= e && !block_find(key, k) && !in_flight(key, k)) k++;
            pthread_mutex_unlock(&blk_mu);
            if (k == b) goto cached;    // without this the prefetched level came twice (desk_after2: Part1_Level1.ldb 101 MB for 51)
            if (k <= e) want = (uint32_t)(k * BLOCK - at);
            if (filelog()) rn_log("refetch direct %s at %llu want %u", real, (unsigned long long)at, want);
            pthread_mutex_lock(&blk_mu);
            for (uint64_t x = b; x <= (at + want - 1) / BLOCK; x++) seen_set(key, x);
            pthread_mutex_unlock(&blk_mu);
            int r = timed_read(real, at, dst + done, want);
            if (r <= 0) return -1;
            done += (uint32_t)r;
            continue;
        }
    cached:
        pthread_mutex_lock(&blk_mu);      // the copy out of the block is under the lock too: a helper may evict it
        Block *b = block_get(g, at / BLOCK);
        if (!b) { pthread_mutex_unlock(&blk_mu); return -1; }
        uint32_t o = (uint32_t)(at - b->blk * BLOCK);
        if (o >= b->len) { pthread_mutex_unlock(&blk_mu); return done ? (int64_t)done : -1; }     // the server gave less than the file's size
        uint32_t k = b->len - o;
        if (k > want) k = want;
        memcpy(dst + done, b->p + o, k);
        pthread_mutex_unlock(&blk_mu);
        done += k;
    }
    return done;
#else
    if (fseeko(g->f, (off_t)off, SEEK_SET)) return -1;
    return (int64_t)fread(dst, 1, n, g->f);
#endif
}

// ---- writes: only inside the save folder; the game folder is read-only ------------------------

static int save_rel(const char *gpath, char *rel, size_t n) { return game_rel(gpath, rel, n); }

static int put_whole(const char *rel, const char *real, const uint8_t *p, uint64_t n) {
#ifdef __EMSCRIPTEN__
    (void)real;
    SaveEnt *e = save_add(rel, 0);
    uint8_t *d = malloc(n ? n : 1);
    if (!d || e->dir) { free(d); return -1; }
    if (n) memcpy(d, p, n);
    free(e->data);
    e->data = d;
    e->size = n;
    save_send(e->rel, p, n, 0, 0);
    return 0;
#else
    (void)rel;
    FILE *f = fopen(real, "wb");
    if (!f) return -1;
    size_t w = n ? fwrite(p, 1, n, f) : 0;
    return fclose(f) || w != n ? -1 : 0;
#endif
}

// The real path (native) of a save path that may not exist yet: its parent must be a directory.
static int save_target(const char *gpath, char *rel, char *real, size_t n) {
    if (save_rel(gpath, rel, 512) != 1) return -2;
    char parent[600];
    snprintf(parent, sizeof parent, "%s", gpath);
    char *s = strrchr(parent, '\\');
    if (!s) s = strrchr(parent, '/');
    if (!s) return -2;
    *s = 0;
    char preal[512];
    uint64_t sz;
    if (lookup(parent, preal, sizeof preal, &sz) != 1) return -3;
#ifdef __EMSCRIPTEN__
    snprintf(real, n, "save/%s", rel);
#else
    snprintf(real, n, "%s/%s", preal, s + 1);
#endif
    return 0;
}

int gf_create(const char *gpath, int disp, int *existed) {
    char rel[512], real[512];
    uint64_t size = 0;
    int r = lookup(gpath, real, sizeof real, &size), save = save_rel(gpath, rel, sizeof rel);
    if (r == -2 || save != 1) return r == -2 ? -2 : -5;     // outside, or the read-only game folder
    if (r == 1) return -3;
    *existed = r == 0;
    if (r == 0 && disp == 1) return -4;                       // CREATE_NEW
    if (r != 0 && (disp == 3 || disp == 5)) return -1;        // OPEN_EXISTING, TRUNCATE_EXISTING
    if (r != 0) {
        int t = save_target(gpath, rel, real, sizeof real);
        if (t) return t == -3 ? -6 : t;                       // -6: the folder does not exist
    }
    int k = 0;
    while (k < MAXF && files[k].used) k++;
    if (k == MAXF) return -1;
    GFile *g = &files[k];
    memset(g, 0, sizeof *g);
    g->used = g->refs = g->save = 1;
    snprintf(g->real, sizeof g->real, "%s", real);
    g->cap = size > 4096 ? size : 4096;
    if (!(g->data = calloc(1, g->cap))) { g->used = g->refs = g->save = g->cap = 0; return -1; }
    if (r == 0 && disp != 2 && disp != 5) {                   // keep the contents
#ifdef __EMSCRIPTEN__
        SaveEnt *e = save_get(real + 5);
        if (!e || save_bytes(e)) { gf_close(k); return -1; }
        memcpy(g->data, e->data, size);
#else
        FILE *f = fopen(real, "rb");
        if (!f || fread(g->data, 1, size, f) != size) { if (f) fclose(f); free(g->data); g->data = NULL; g->used = g->refs = 0; return -1; }
        fclose(f);
#endif
        g->size = size;
    } else g->dirty = 1;                                      // created or truncated: exists from now on
    // A file that existed keeps its old bytes on the server until the game closes the new one: a save is never half-empty.
    if (g->dirty && r != 0) gf_flush(k);
    snprintf(last_open, sizeof last_open, "%s", gpath);
    return k;
}

int gf_is_save(int id) { return files[id].save; }

int64_t gf_write(int id, uint64_t off, const uint8_t *src, uint32_t n) {
    GFile *g = &files[id];
    if (!g->save) return -1;
    // A save is small; guard off and n separately so off+n cannot wrap uint64_t around g->cap or loop cap*=2 to 0.
    if (off > (1ull << 31) || n > (1ull << 31) - off) return -1;
    if (off + n > g->cap) {
        uint64_t cap = g->cap ? g->cap : 4096;
        while (off + n > cap) cap *= 2;
        uint8_t *d = realloc(g->data, cap);
        if (!d) return -1;                                    // the old buffer stays valid and owned by g
        g->data = d;
        memset(g->data + g->cap, 0, cap - g->cap);
        g->cap = cap;
    }
    memcpy(g->data + off, src, n);
    if (off + n > g->size) g->size = off + n;
    g->dirty = 1;
    return n;
}

int gf_truncate(int id, uint64_t size) {
    GFile *g = &files[id];
    if (!g->save) return -1;
    if (size > g->size) { uint8_t z = 0; if (gf_write(id, size - 1, &z, 1) < 0) return -1; }
    else if (g->data && size < g->size) memset(g->data + size, 0, g->size - size);
    g->size = size;
    g->dirty = 1;
    return 0;
}

int gf_flush(int id) {
    GFile *g = &files[id];
    if (!g->save || !g->dirty) return 0;
    char rel[512];
    snprintf(rel, sizeof rel, "%s", g->real + (strncmp(g->real, "save/", 5) ? 0 : 5));
    uint64_t t0 = now_us();
    if (put_whole(rel, g->real, g->data, g->size)) return -1;
    rn_telem.save_ms += (double)(now_us() - t0) / 1000;     // web/telemetry.js: save windows
    rn_telem.saves++;
    rn_telem.save_kb += (uint32_t)(g->size >> 10);
    g->dirty = 0;
    return 0;
}

// 0 made, 1 already there, -1 the parent is missing, -2 outside the save folder.
// CopyFileA / MoveFileA (the quicksave backup copies slot 1 to slot 2: exe 0x410486). dst must be in the save folder.
// 0 done, -1 source missing or unreadable, -2 dst outside the save folder or an I/O error; fail_if_exists = 1 gives -3.
int gf_copy(const char *src, const char *dst, int fail_if_exists, int move) {
    int in = gf_open(src);
    if (in < 0) return -1;
    uint64_t n = gf_size(in);
    uint8_t *buf = malloc(n ? n : 1);
    if (!buf) { gf_close(in); return -2; }
    int64_t got = n ? gf_read(in, 0, buf, (uint32_t)n) : 0;
    gf_close(in);
    int existed = 0, out = got == (int64_t)n ? gf_create(dst, fail_if_exists ? 1 : 2, &existed) : -1, r = 0;
    if (out < 0) r = out == -4 ? -3 : -2;
    else {
        if (n && gf_write(out, 0, buf, (uint32_t)n) != (int64_t)n) r = -2;
        gf_close(out);
    }
    free(buf);
    if (!r && move) gf_delete(src);
    return r;
}
int gf_mkdir(const char *gpath) {
    char rel[512], real[512];
    int r = gf_stat(gpath);
    if (r == 1) return 1;
    if (r == 0) return 1;
    int t = save_target(gpath, rel, real, sizeof real);
    if (t) return t == -3 ? -1 : -2;
#ifdef __EMSCRIPTEN__
    save_send(save_add(rel, 1)->rel, NULL, 0, 1, 0);
    return 0;
#else
    return mkdir(real, 0755) ? -1 : 0;
#endif
}

// 0 deleted, -1 missing, -2 outside the save folder.
int gf_delete(const char *gpath) {
    char rel[512], real[512];
    uint64_t size;
    if (save_rel(gpath, rel, sizeof rel) != 1) return -2;
    if (lookup(gpath, real, sizeof real, &size) != 0) return -1;
#ifdef __EMSCRIPTEN__
    SaveEnt *e = save_get(real + 5);
    if (!e) return -1;
    save_send(e->rel, NULL, 0, 0, 1);
    free(e->data);
    *e = saves[--nsaves];
    return 0;
#else
    return unlink(real) ? -1 : 0;
#endif
}

static int wild(const char *p, const char *s) {
    for (; *p; p++, s++) {
        if (*p == '*') { for (; ; s++) { if (wild(p + 1, s)) return 1; if (!*s) return 0; } }
        if (!*s || (*p != '?' && tolower((unsigned char)*p) != tolower((unsigned char)*s))) return 0;
    }
    return !*s;
}

// SetCurrentDirectoryA: 0, -1 not a directory, -2 outside both folders.
int gf_set_cwd(const char *gpath) {
    char real[512], abs[512];
    uint64_t sz;
    int r = lookup(gpath, real, sizeof real, &sz);
    if (r == -2) return -2;
    if (r != 1) return -1;
    absolute(gpath, abs, sizeof abs);
    snprintf(cwd, sizeof cwd, "%s", abs);
    return 0;
}
// GetCurrentDirectoryA: the current directory with '\' separators.
void gf_get_cwd(char *out, size_t n) {
    snprintf(out, n, "%s", cwd);
    for (char *q = out; *q; q++) if (*q == '/') *q = '\\';
}

// Entry k (0 = first) of dir\pattern: 0 found (name, is_dir, size), -1 none, -2 outside both folders.
int gf_find(const char *gpath, int k, char *name, size_t n, int *is_dir, uint64_t *size) {
    char dir[600];
    snprintf(dir, sizeof dir, "%s", gpath);
    char *s = strrchr(dir, '\\');
    char *slash = strrchr(dir, '/');
    if (slash && (!s || slash > s)) s = slash;
    const char *pat = s ? s + 1 : dir;
    char patc[256];
    snprintf(patc, sizeof patc, "%s", pat);
    if (s) *s = 0; else snprintf(dir, sizeof dir, ".");
    if (!strcmp(patc, "*.*")) snprintf(patc, sizeof patc, "*");
    char rel[512], real[512];
    uint64_t sz;
    int save = game_rel(dir, rel, sizeof rel);
    if (save < 0) return -2;
    int r = lookup(dir, real, sizeof real, &sz);
    if (r == -2) return -2;
    if (r != 1 && !(save && !*rel)) return -1;
    if (!save && !*rel && no_music && wild(patc, SILENT_MUSIC_NAME) && !k--) {
        snprintf(name, n, "%s", SILENT_MUSIC_NAME);
        *is_dir = 0;
        *size = sizeof silent_music;
        return 0;
    }
#ifdef __EMSCRIPTEN__
    static char list[65536];
    if (save) {     // the save folder's table: the names one level under rel
        size_t rl = strlen(rel);
        for (int i = 0; i < nsaves; i++) {
            const char *p = saves[i].rel;
            if (rl && (strncasecmp(p, rel, rl) || p[rl] != '/')) continue;
            if (rl) p += rl + 1;
            if (strchr(p, '/') || !*p) continue;
            if (wild(patc, p) && !k--) { snprintf(name, n, "%s", p); *is_dir = saves[i].dir; *size = saves[i].size; return 0; }
        }
        return -1;
    }
    files_load();
    uint64_t t0 = now_us();
    web_list(rel, list, sizeof list);
    slow_log("list", rel, t0);
    for (char *l = list, *next; *l; l = next) {
        char *e = strchr(l, '\n');
        if (e) { *e = 0; next = e + 1; } else next = l + strlen(l);     // a truncated list: its last line has no '\n'
        char *t = strchr(l, '\t');
        if (!t) continue;
        *t = 0;
        double v = atof(t + 1);
        if (!omitted_entry(rel, l) && wild(patc, l) && !k--) { snprintf(name, n, "%s", l); *is_dir = v < 0; *size = v < 0 ? 0 : (uint64_t)v; return 0; }
    }
    return -1;
#else
    DIR *d = opendir(real);
    if (!d) return -1;
    struct dirent *de;
    while ((de = readdir(d)))
        if (strcmp(de->d_name, ".") && strcmp(de->d_name, "..") &&
            (save || !omitted_entry(rel, de->d_name)) && wild(patc, de->d_name) && !k--) {
            char p[1100];
            struct stat sb;
            snprintf(p, sizeof p, "%s/%s", real, de->d_name);
            stat(p, &sb);
            snprintf(name, n, "%s", de->d_name);
            *is_dir = S_ISDIR(sb.st_mode);
            *size = (uint64_t)sb.st_size;
            closedir(d);
            return 0;
        }
    closedir(d);
    return -1;
#endif
}

// State the layer keeps for the PC, not the game: save/<name> (DirectInput user maps). The whole file in
// dst (at most n bytes): its length, -1 missing. layer_store replaces it.
int layer_load(const char *name, uint8_t *dst, int n) {
    char p[600];
    snprintf(p, sizeof p, SAVE_DIR "/%s", name);
    int id = gf_open(p);
    if (id < 0) return -1;
    int64_t r = gf_read(id, 0, dst, gf_size(id) < (uint64_t)n ? (uint32_t)gf_size(id) : (uint32_t)n);
    gf_close(id);
    return (int)r;
}
int layer_store(const char *name, const uint8_t *src, int n) {
    char p[600];
    int existed;
    snprintf(p, sizeof p, SAVE_DIR "/%s", name);
    int id = gf_create(p, 2, &existed);                          // CREATE_ALWAYS
    if (id < 0) return -1;
    int r = gf_write(id, 0, src, (uint32_t)n) == n ? 0 : -1;
    gf_close(id);
    return r;
}
