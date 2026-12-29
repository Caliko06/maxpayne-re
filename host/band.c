// ?mid=1: the game culls for every camera a picture may have, not only for the one of its step (web/midframe.js draws one draw list
// for several pictures and turns the camera to the newest mouse movement). The page asks for a band of turns (rn_mid_band); while it is
// set, the portal pass and the object pass keep what any camera of the band sees. The projection of the picture does not change.
// Off (plain mode): every hook returns at once. Sites: patches.py MID_HOOKS; functions: RTCam::getFirstSceneToRender 0x679e80,
// getSceneToRender 0x67a9f0, the portal recursion 0x678050 with its polygon clip 0x677840; e2mfc P_Camera::prepare 0x10114db0.
//
// All of it is in the camera's space (x right, y up, z ahead), as the portal pass is; only the object planes are in the world.
// Turning swings the camera round the player's shoulders, so the band is a set of eyes: 3 yaws x 3 pitches, each a ball of R metres
// (the walk between two steps, the arc between two eyes). An eye's frustum is that of the picture.
#include "rt.h"
#include "host.h"
#include <math.h>
#ifdef __EMSCRIPTEN__
#include <emscripten.h>
uint32_t rn_gamestate_addr(void);
#endif

// Shared with web/midframe.js. yaw, pitch: written by the page, radians each way (0: off). piv: the point the camera turns about, in its own
// space. The rest: what the last pass did.
static struct { float yaw, pitch, r; uint32_t frame, scenes, whole, twins, repeats, bad; float piv[3]; } band = {.r = .3f};
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
uint32_t rn_mid_band(void) { return (uint32_t)(uintptr_t)&band; }

enum { EYES = 9, SCENES = 256, ENTRY = 0x74, CLIP = 0x8b4760, NORMAL = 0x8b4744, POINT = 0x8b4750, POLY = 0x8b4714 };
typedef struct { uint16_t eyes; uint8_t whole; } Scene;     // eyes: which of them look through the portal; whole: some eye is past it
static float eye[EYES][3], lo[2], hi[2];                    // lo, hi: x/z and y/z of the widest frustum
static Scene scene[SCENES], next;
static int on;

static float dot(const float *a, const float *b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
static int unit(float *n) { float l = sqrtf(dot(n, n)); if (!(l > 1e-6f)) return 0; for (int i = 0; i < 3; i++) n[i] /= l; return 1; }
static void get3(Ctx *c, uint32_t a, float *v) { memcpy(v, c->mem + a, 12); }
static void put3(Ctx *c, uint32_t a, const float *v) { memcpy(c->mem + a, v, 12); }
static void spin(float q[9], const float a[3], float ang) {  // web/midframe.js spin
    float co = cosf(ang), si = sinf(ang), t = 1 - co;
    for (int r = 0; r < 9; r += 3) {
        float x = q[r], y = q[r + 1], z = q[r + 2], k = (x * a[0] + y * a[1] + z * a[2]) * t;
        q[r] = x * co + (a[1] * z - a[2] * y) * si + a[0] * k;
        q[r + 1] = y * co + (a[2] * x - a[0] * z) * si + a[1] * k;
        q[r + 2] = z * co + (a[0] * y - a[1] * x) * si + a[2] * k;
    }
}
static int index_of(Ctx *c, uint32_t cam, uint32_t entry) { return (int)((entry - ld(c, cam + 0x5dc, 4)) / ENTRY); }
static Scene of(int i) { return i >= 0 && i < SCENES ? scene[i] : (Scene){(1 << EYES) - 1, 1}; }

// The call of the recursion 0x67a428, ecx = the RTCam: its first scene (the camera's room) has its polygon, the picture's four corners at z = 1.
void rn_band_first(Ctx *c) {
    on = band.yaw > 0;
    if (!on) return;
    uint32_t cam = c->r[ECX], e = ld(c, cam + 0x5dc, 4), poly = ld(c, cam + 0x618, 4);
    float T[12], corner[4][3], up[3], *p = band.piv;
    memcpy(T, c->mem + e + 0x1c, 48);                       // room to camera, row vectors
    memcpy(corner, c->mem + poly, 48);
    get3(c, e + 0x1c + 12, up);
#ifdef __EMSCRIPTEN__
    const uint32_t *gs = (const uint32_t *)(uintptr_t)rn_gamestate_addr();
    if ((gs[351] & 7) != 1) p[0] = p[1] = p[2] = 0;         // a scene: no mouse turns the camera
    else if (gs[336] == gs[367] && gs[336] == ld(c, e + 0x6c, 4)) {   // the player's shoulders, in the camera's room; in another room: where they were last
        float w[3]; memcpy(w, gs + 6, 12); w[1] += 1.5f;
        for (int i = 0; i < 3; i++) p[i] = w[0] * T[i] + w[1] * T[3 + i] + w[2] * T[6 + i] + T[9 + i];
        if (!(p[2] > .2f && p[2] < 8 && fabsf(p[0]) < 3 && fabsf(p[1]) < 3)) p[0] = p[1] = p[2] = 0;
    }
#endif
    lo[0] = lo[1] = 1e9f; hi[0] = hi[1] = -1e9f;
    for (int i = 0; i < EYES; i++) {
        float q[9] = {1, 0, 0, 0, 1, 0, 0, 0, 1}, right[3] = {1, 0, 0};
        spin(q, right, band.pitch * (float)(i / 3 - 1)); spin(q, up, band.yaw * (float)(i % 3 - 1));
        for (int k = 0; k < 3; k++) eye[i][k] = p[k] - (p[0] * q[k] + p[1] * q[3 + k] + p[2] * q[6 + k]);
        for (int j = 0; j < 4; j++) {
            float v[3]; for (int k = 0; k < 3; k++) v[k] = corner[j][0] * q[k] + corner[j][1] * q[3 + k] + corner[j][2] * q[6 + k];
            for (int k = 0; k < 2; k++) { float s = v[2] > .15f ? v[k] / v[2] : v[k] > 0 ? 7.f : -7.f; if (s < lo[k]) lo[k] = s; if (s > hi[k]) hi[k] = s; }
        }
    }
    for (int j = 0; j < 4; j++) for (int k = 0; k < 2; k++) corner[j][k] = corner[j][k] < 0 ? lo[k] : hi[k];
    memcpy(c->mem + poly, corner, 48);
    scene[0] = (Scene){(1 << EYES) - 1, 1};
    band.whole = band.twins = 0;
}

// 0x678ae0, st(0) = how far the camera is in front of the portal: the farthest eye that can look through it. A portal some eye may have walked
// through shows that eye the whole next room.
void rn_band_facing(Ctx *c) {
    if (!on) return;
    uint32_t cam = ld(c, c->r[EBP] - 0x18, 4), e = ld(c, cam + 0x5dc, 4) + ld(c, c->r[EBP] - 0x20, 4);
    Scene from = of(index_of(c, cam, e));
    float n[3], p[3], best = -1; get3(c, NORMAL, n); get3(c, POINT, p);
    next = (Scene){0, 0};
    if ((int)ld(c, e + 0x70, 4) > 0) {                      // the way back
        float m[3], q[3], d[3]; get3(c, e + 4, m); get3(c, e + 0x10, q);
        for (int k = 0; k < 3; k++) d[k] = p[k] - q[k];
        if (dot(n, m) < -.999f && fabsf(dot(m, d)) < .05f) { *fr(c, 0) = -1; band.twins++; return; }
    }
    int past = 0;
    for (int i = 0; i < EYES; i++) {
        if (!(from.eyes >> i & 1)) continue;
        float d = dot(n, eye[i]) - dot(n, p);
        if (d > 0) next.eyes |= 1 << i;
        if (d <= band.r) past = 1;
        if (d + band.r > best) best = d + band.r;
    }
    if (past) next.whole = 2;                               // near the opening itself, or only near its plane? decide() asks, when the polygon is there
    *fr(c, 0) = best;
}

static void clip_none(Ctx *c, int all) {
    const float n[3] = {0, 0, all ? 1 : -1}, p[3] = {0, 0, -1e6f};
    put3(c, CLIP + 4, n); put3(c, CLIP + 0x10, p); st(c, c->r[ESP] + 8, CLIP, 4);
}
static void decide(Ctx *c) {
    if (next.whole != 2) return;
    uint32_t v = ld(c, POLY, 4), a = ld(c, v + 4, 4), z = ld(c, v + 8, 4);
    float l[3] = {1e9f, 1e9f, 1e9f}, h[3] = {-1e9f, -1e9f, -1e9f};
    for (; a < z; a += 12) { float x[3]; get3(c, a, x); for (int k = 0; k < 3; k++) { if (x[k] < l[k]) l[k] = x[k]; if (x[k] > h[k]) h[k] = x[k]; } }
    next.whole = 0;
    for (int i = 0; i < EYES && !next.whole; i++) {
        int in = 1;                                         // the way from the camera to this eye, as a box
        for (int k = 0; k < 3; k++) in &= fmaxf(eye[i][k], 0) + band.r >= l[k] && fminf(eye[i][k], 0) - band.r <= h[k];
        next.whole = (uint8_t)in;
    }
    if (next.whole) band.whole++;
}

// 0x678f5c: the portal's polygon is cut by the plane through one edge of the opening before it and the camera; kept: n (x - p) < 0. For the
// first scene and a room some eye is in, the edge is one of the frustum: the plane goes out to the farthest eye. For an opening it turns about
// the edge until every eye is behind it.
void rn_band_edge(Ctx *c) {
    if (!on) return;
    decide(c);
    if (next.whole || !next.eyes) { clip_none(c, !next.whole); return; }
    uint32_t cam = c->r[ESI], e = ld(c, cam + 0x5dc, 4) + ld(c, c->r[EBP] - 0x20, 4), verts = ld(c, cam + 0x618, 4);
    int i = (int)ld(c, c->r[EBP] - 0x24, 4), j = i + 1 == (int)ld(c, e + 0x50, 4) ? (int)ld(c, e + 0x4c, 4) : i + 1;
    Scene from = of(index_of(c, cam, e));
    float a[3], b[3], n[3]; get3(c, verts + 12 * i, a); get3(c, verts + 12 * j, b); get3(c, CLIP + 4, n);
    if (from.whole) {
        float far = -1e9f, p[3];
        for (int k = 0; k < EYES; k++) { float d = dot(n, eye[k]); if (d > far) far = d; }
        for (int k = 0; k < 3; k++) p[k] = n[k] * (far + band.r);
        put3(c, CLIP + 0x10, p); return;
    }
    float s[3], w[3], q[3]; int have = 0;
    for (int k = 0; k < 3; k++) s[k] = b[k] - a[k];
    #define PLANE(c0) do { for (int k = 0; k < 3; k++) w[k] = (c0)[k] - a[k]; n[0] = s[1] * w[2] - s[2] * w[1]; n[1] = s[2] * w[0] - s[0] * w[2]; n[2] = s[0] * w[1] - s[1] * w[0]; } while (0)
    for (int k = 0; k < EYES; k++) {
        if (!(from.eyes >> k & 1)) continue;
        if (have) { float d[3] = {eye[k][0] - a[0], eye[k][1] - a[1], eye[k][2] - a[2]}; if (dot(n, d) >= 0) continue; }
        PLANE(eye[k]); if (!unit(n)) { clip_none(c, 0); return; }
        memcpy(q, eye[k], 12); have = 1;
    }
    for (int k = 0; k < 3; k++) q[k] -= band.r * n[k];
    PLANE(q); if (!unit(n)) { clip_none(c, 0); return; }
    put3(c, CLIP + 4, n); put3(c, CLIP + 0x10, a);
}
// 0x6793ae: ... and by the plane of that opening itself.
void rn_band_plane(Ctx *c) {
    if (!on) return;
    uint32_t e = ld(c, c->r[ESP] + 8, 4), cam = c->r[ECX];
    if (next.whole || of(index_of(c, cam, e)).whole) clip_none(c, 0);
}
// 0x67975d: a scene is added for what is left of the polygon.
void rn_band_add(Ctx *c) {
    if (!on) return;
    uint32_t cam = ld(c, c->r[EBP] - 0x18, 4), v = ld(c, POLY, 4), a = ld(c, v + 4, 4);
    int i = index_of(c, cam, ld(c, cam + 0x5e0, 4));
    if (next.whole && ld(c, v + 0xc, 4) - a >= 48) {        // the frustum again, in the order of the first scene
        float p[4][3] = {{lo[0], hi[1], 1}, {hi[0], hi[1], 1}, {hi[0], lo[1], 1}, {lo[0], lo[1], 1}};
        memcpy(c->mem + a, p, 48); st(c, v + 8, a + 48, 4); next.eyes = (1 << EYES) - 1;
    } else next.whole = 0;
    if (i >= 0 && i < SCENES) scene[i] = next;
}

// 0x67afa2, the call of setSubViewport with its four floats on the stack: the whole picture. Rooms share the depth buffer; only the first one
// clears it.
void rn_band_view(Ctx *c) {
    if (!on) return;
    const float all[4] = {0, 0, 640, 480};
    memcpy(c->mem + c->r[ESP], all, 16);
}

// The renderer computes the camera's planes again when it draws the scene (P_Camera::prepare from 0x10118ec0 and 0x1011be60): 0x10116574, its
// end, puts these back.
static float keep[5][6]; static uint32_t keep_cam;
static void planes(Ctx *c, uint32_t P) {
    for (int k = 0; k < 4; k++) memcpy(c->mem + P + 0x244 + 0x1c * k, keep[k], 24);
    memcpy(c->mem + P + 0x218, keep[4], 12);
}
void rn_band_prepare(Ctx *c) { if (on && c->r[ESI] == keep_cam && keep_cam) planes(c, keep_cam); }

// 0x67b1df, after P_Camera::prepare: the planes objects are culled with. +0x208 near, +0x240.. left, right, top, bottom, 0x1c bytes each:
// normal +4 (out of the view), point +0x10.
void rn_band_cull(Ctx *c) {
    if (!on) return;
    uint32_t cam = c->r[ESI], cur = ld(c, cam + 0x5f8, 4), e = ld(c, ld(c, cam + 0x5ec, 4) + 4 * cur, 4), P = cam + 0x132;
    Scene s = of(index_of(c, cam, e));
    uint32_t verts = ld(c, cam + 0x618, 4), v0 = ld(c, e + 0x4c, 4), v1 = ld(c, e + 0x50, 4);
    float M[12]; memcpy(M, c->mem + P + 0x5c, 48);          // the camera in the world: three axes and its place
    static uint8_t seen;
    if (!seen) {                                            // once, on the engine's own planes: left, right, top, bottom, looking out?
        seen = 1;
        for (int side = 0; side < 4; side++) { float n[3]; get3(c, P + 0x244 + 0x1c * side, n); int k = side >> 1; if (!(dot(n, M + 3 * k) * (side == 0 || side == 3 ? -1 : 1) > .1f && dot(n, M + 6) < -.1f)) band.bad |= 1u << side; }
    }
    for (int side = 0; side < 4; side++) {
        float n[3], p[3], m[3] = {0, 0, 0}, far = 1e9f;
        int k = side >> 1; float sg = side == 0 || side == 3 ? 1.f : -1.f;
        // Inside: sg x[k] - slope z >= far.
        float slope = sg > 0 ? lo[k] : -hi[k];
        m[k] = sg; m[2] = -slope;
        for (int i = 0; i < EYES; i++) { float d = dot(m, eye[i]) - band.r * sqrtf(1 + slope * slope); if (d < far) far = d; }
        if (!s.whole && v1 > v0) {
            float t = 1e9f, g = 1e9f;
            for (uint32_t v = v0; v < v1; v++) {
                float x[3]; get3(c, verts + 12 * v, x);
                for (int i = 0; i < EYES; i++) {
                    if (!(s.eyes >> i & 1)) continue;
                    float z = x[2] - eye[i][2] - band.r, y = sg * (x[k] - eye[i][k]) - band.r; y = z > .05f ? y / (y < 0 ? z : z + 2 * band.r) : -20;
                    if (y < t) t = y;
                }
            }
            if (t > slope) {
                m[2] = -t;
                for (uint32_t v = v0; v < v1; v++) { float x[3]; get3(c, verts + 12 * v, x); float d = dot(m, x); if (d < g) g = d; }
                far = g;
            }
        }
        float l = 1 / sqrtf(dot(m, m)); for (int i = 0; i < 3; i++) { n[i] = -l * (m[0] * M[i] + m[1] * M[3 + i] + m[2] * M[6 + i]); p[i] = M[9 + i] - l * far * n[i]; }
        memcpy(keep[side], n, 12); memcpy(keep[side] + 3, p, 12);
    }
    float z = 0; for (int i = 0; i < EYES; i++) if (eye[i][2] < z) z = eye[i][2];
    float p[3]; for (int i = 0; i < 3; i++) p[i] = M[9 + i] + (z - band.r) * M[6 + i];
    memcpy(keep[4], p, 12); keep_cam = P;
    planes(c, P);
    if (!cur) {                                             // for the page's log: the same room twice under one matrix would be drawn twice
        uint32_t a = ld(c, cam + 0x5dc, 4), z1 = ld(c, cam + 0x5e0, 4); band.scenes = (z1 - a) / ENTRY; band.repeats = 0; band.frame++;
        for (uint32_t i = a; i < z1; i += ENTRY) for (uint32_t j = a; j < i; j += ENTRY)
            if (ld(c, i + 0x6c, 4) == ld(c, j + 0x6c, 4) && fabsf(ldf(c, i + 0x40) - ldf(c, j + 0x40)) + fabsf(ldf(c, i + 0x48) - ldf(c, j + 0x48)) < .01f) { band.repeats++; break; }
    }
}
