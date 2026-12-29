# Hosting your own copy

The page is static files. Any https host works if it sends three response headers on every file and answers Range
requests. The live copy at https://maxpayne.cc runs on Cloudflare R2 behind a Cloudflare zone; this file is that setup.

## What the host must do
| Need | Why |
|---|---|
| `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp`, `Cross-Origin-Resource-Policy: same-origin` on every response | the engine uses `SharedArrayBuffer` (pthreads); without `crossOriginIsolated` web/index.html refuses to boot |
| https | browsers give shared memory and OPFS only to a secure context |
| `Range` requests answered with 206 | host/files.c reads the game tree in pieces instead of downloading it |
| `/` serves `index.html` | object stores have no index page: add a URL rewrite |
| `out/<RN_V>/maxpayne.wasm` sent with `Content-Encoding: br`, `Content-Type: application/wasm` | the file holds the Brotli bytes; the browser decodes them |

`tools/serve.py` (development) and `tools/static_server.py` (local test of the package, with RTT and gzip pieces) send
the same three headers.

## Build the package
```bash
RN_BR=11 .venv/bin/python tools/recomp/build.py web     # or: tools/air.sh build-web --br 11 --pull
python3 tools/build_public.py --cdn                     # writes build/public-cdn
python3 tools/upload_r2.py <bucket> --dry-run           # objects, bytes and headers per pass; checks the package is fresh
```
The package holds your game tree under `game/`. Keep it private to you unless you have the right to share the data.

## Upload passes (tools/upload_r2.py, through an rclone remote `r2:`)
| Pass | What | Cache-Control | Notes |
|---|---|---|---|
| `game` | the install tree at `/game/<path>` | `public, max-age=86400` | first, so a cut-short upload still boots |
| `gamez` | `game-z/<sha256>.gz`, gzip pieces of the compressible game files | `public, max-age=31536000, immutable` + `Content-Encoding: gzip` | before `page`: a page with a new `game-z.json` asks for these names |
| `assets` | images, fonts, boot bundles, the rest | `no-cache` | sent when changed; `--resend` sends all, since an object keeps the header it was sent with |
| `img` | `img/<name>` = Brotli-compressed game PE images (`build_public.py`) | `no-cache` + `Content-Encoding: br` | shrinks first-open image fetch (8.2 MB -> ~2.1 MB on the wire) |
| `engine` | `out/<RN_V>/**.wasm` = the `.br` bytes | `public, max-age=31536000, immutable` + `Content-Encoding: br` | RN_V = hash of every engine file |
| `scripts` | `b/<hash>/*.{js,css}`, `out/<RN_V>/**.js` | `public, max-age=31536000, immutable` | the copies the page asks for: one build never mixes with another |
| `page` | `*.html`, root `*.js`, `*.json`, `*.webmanifest`, `*.md`, `*.txt`, `*.xml` | `no-cache` | last and every time; brings `engine` and `scripts` with it |
| `stale` | `out/maxpayne.{js,wasm}`, `out/lite/maxpayne.{js,wasm}` | `no-cache` | after the page: 42 bytes that send a page from before `out/<RN_V>/` to the new one (`tools/stale_page_test.mjs`) |

Both uploaders run `gate()` first: a red check uploads nothing. A new engine must match this checkout's sources (`check_contracts.py --strict-fresh`); a package whose
engine is byte for byte the one the site serves (`MP_LIVE`, default the public site) skips only that check.

`upload_r2.py` refuses to write without `MP_OWNER_GO=1` and `--owner-go`. `--only page,engine` sends a subset.
Never uploaded: `_headers` (R2 ignores it; the headers are zone rules), the local `*.gz` twins, `save/`.

## Cloudflare zone rules
| Rule | Match | Action |
|---|---|---|
| Response header transform | hostname eq `<domain>` | set the three headers above |
| URL rewrite | path eq `/` | rewrite to `/index.html` |
| Cache rule | hostname eq `<domain>` | eligible for cache, respect origin (one boot is hundreds of Range reads) |
| Browser Cache TTL | zone setting | 0 = respect origin; the default 4 h overrides `no-cache` and visitors run old scripts after an upload |

No access gate: no Cloudflare Access, bot challenge or WAF rule stands between a visitor and the page. Only `game/`
(original files) keeps `max-age=86400` at the edge; nothing else needs a purge after an upload.

## Check after an upload
Never ask for an engine file without `Accept-Encoding: br` (plain curl on macOS has none): on 2026-12-24 one such request left the Dallas edge with a
decoded copy it compresses again itself, 3.7 MB instead of 2.4 MB per first visit there, until that URL is purged or RN_V changes.
```bash
python3 tools/upload_r2.py <bucket> --verify-live https://<domain> --compare-dist   # headers, wasm sha256, RN_V, Range
node tools/webgate.mjs https://<domain>/ 240 build/webgate.png                      # reaches the main menu
```
Then play one level from the domain.

## Crash reports (optional)
`tools/crash/worker.js` is a Cloudflare Worker on `<domain>/crash` that stores the page's crash and funnel beacons in a
private R2 bucket; `tools/crash/deploy.sh` deploys it (same `MP_OWNER_GO` gate) and `tools/analytics/pull.py` reads them.
Credentials come from `~/.config/cloudflare/credentials.env` (`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`), never the repo.

## Cost (Cloudflare R2, 2026; confirm on their pricing page)
Storage $0.015/GB-month with 10 GB free; egress free; reads 10 M/month free, then $0.36/M. A boot is about 500 reads.

## Legal face
web/notice.html says what this is, that it is not affiliated with or endorsed by Remedy Entertainment, Rockstar Games
or Take-Two Interactive, that saves stay in the visitor's browser, and how to ask for a takedown. It is linked from the
boot screen and ships in the `page` pass. A fork replaces the takedown contact with its own.
