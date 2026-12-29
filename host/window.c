// Native playable window (macOS arm64): SDL3 owns the main thread (Cocoa requires it), the lifted game runs on its own
// thread. Every GPU_PRESENT frame of the native backend (host/gpu.c) is uploaded to a Metal texture and scaled to the
// window; keyboard and mouse go to host/input.c as DirectInput events. RN_WINDOW=0 keeps the old headless bench/oracle.
#ifndef __EMSCRIPTEN__
#include <SDL3/SDL.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int rn_main(int argc, char **argv);
void input_native_key(uint8_t dik, int down);
void input_native_button(int b, int down);
void input_native_motion(int dx, int dy, int dz);
int input_native_exclusive(void);

static pthread_mutex_t mu = PTHREAD_MUTEX_INITIALIZER;
static uint32_t *frame, fw, fh, fcap;
static volatile uint32_t fseq, quit_flag;

// host/gpu.c, game thread: the presented color target (0xAARRGGBB).
void win_frame(const uint32_t *argb, uint32_t w, uint32_t h) {
    if (!argb || !w || !h) return;
    pthread_mutex_lock(&mu);
    if (w * h > fcap) { free(frame); fcap = w * h; frame = malloc(4u * fcap); }
    memcpy(frame, argb, 4u * w * h);
    fw = w; fh = h; fseq++;
    pthread_mutex_unlock(&mu);
}

static uint8_t dik_of(SDL_Scancode s) {
    static const uint8_t letters[26] = {0x1e,0x30,0x2e,0x20,0x12,0x21,0x22,0x23,0x17,0x24,0x25,0x26,0x32,0x31,0x18,0x19,0x10,0x13,0x1f,0x14,0x16,0x2f,0x11,0x2d,0x15,0x2c};
    if (s >= SDL_SCANCODE_A && s <= SDL_SCANCODE_Z) return letters[s - SDL_SCANCODE_A];
    if (s >= SDL_SCANCODE_1 && s <= SDL_SCANCODE_9) return (uint8_t)(0x02 + s - SDL_SCANCODE_1);
    if (s >= SDL_SCANCODE_F1 && s <= SDL_SCANCODE_F10) return (uint8_t)(0x3b + s - SDL_SCANCODE_F1);
    switch (s) {
    case SDL_SCANCODE_0: return 0x0b; case SDL_SCANCODE_ESCAPE: return 0x01; case SDL_SCANCODE_RETURN: return 0x1c;
    case SDL_SCANCODE_SPACE: return 0x39; case SDL_SCANCODE_TAB: return 0x0f; case SDL_SCANCODE_BACKSPACE: return 0x0e;
    case SDL_SCANCODE_LSHIFT: return 0x2a; case SDL_SCANCODE_RSHIFT: return 0x36; case SDL_SCANCODE_LCTRL: return 0x1d;
    case SDL_SCANCODE_RCTRL: return 0x9d; case SDL_SCANCODE_LALT: return 0x38; case SDL_SCANCODE_RALT: return 0xb8;
    case SDL_SCANCODE_UP: return 0xc8; case SDL_SCANCODE_DOWN: return 0xd0; case SDL_SCANCODE_LEFT: return 0xcb;
    case SDL_SCANCODE_RIGHT: return 0xcd; case SDL_SCANCODE_MINUS: return 0x0c; case SDL_SCANCODE_EQUALS: return 0x0d;
    case SDL_SCANCODE_LEFTBRACKET: return 0x1a; case SDL_SCANCODE_RIGHTBRACKET: return 0x1b; case SDL_SCANCODE_SEMICOLON: return 0x27;
    case SDL_SCANCODE_APOSTROPHE: return 0x28; case SDL_SCANCODE_GRAVE: return 0x29; case SDL_SCANCODE_BACKSLASH: return 0x2b;
    case SDL_SCANCODE_COMMA: return 0x33; case SDL_SCANCODE_PERIOD: return 0x34; case SDL_SCANCODE_SLASH: return 0x35;
    case SDL_SCANCODE_CAPSLOCK: return 0x3a; case SDL_SCANCODE_F11: return 0x57; case SDL_SCANCODE_F12: return 0x58;
    case SDL_SCANCODE_HOME: return 0xc7; case SDL_SCANCODE_END: return 0xcf; case SDL_SCANCODE_PAGEUP: return 0xc9;
    case SDL_SCANCODE_PAGEDOWN: return 0xd1; case SDL_SCANCODE_INSERT: return 0xd2; case SDL_SCANCODE_DELETE: return 0xd3;
    default: return 0;
    }
}

typedef struct { int argc; char **argv; } Args;
static void *game(void *p) {
    Args *a = p;
    int rc = rn_main(a->argc, a->argv);
    fprintf(stderr, "window: game returned %d\n", rc);
    quit_flag = 1;
    return NULL;
}

// RN_GPU=wgpu: no SDL renderer; the game thread renders and presents into the window's CAMetalLayer through
// host/gpu_wgpu.c. This thread only pumps events and publishes the window's pixel size.
extern void *rn_metal_layer;
extern volatile uint32_t rn_win_pw, rn_win_ph;
static void pump(SDL_Window *win, int *rel) {
    SDL_Event e;
    while (SDL_PollEvent(&e)) {
        switch (e.type) {
        case SDL_EVENT_QUIT: quit_flag = 1; break;
        case SDL_EVENT_KEY_DOWN: case SDL_EVENT_KEY_UP:
            if (e.key.scancode == SDL_SCANCODE_F12 && e.key.down && (e.key.mod & SDL_KMOD_GUI)) { quit_flag = 1; break; }
            if (!e.key.repeat) { uint8_t d = dik_of(e.key.scancode); if (d) input_native_key(d, e.key.down); }
            break;
        case SDL_EVENT_MOUSE_BUTTON_DOWN: case SDL_EVENT_MOUSE_BUTTON_UP: {
            int b = e.button.button == SDL_BUTTON_LEFT ? 0 : e.button.button == SDL_BUTTON_RIGHT ? 1 : e.button.button == SDL_BUTTON_MIDDLE ? 2 : -1;
            if (b >= 0) input_native_button(b, e.button.down);
            break; }
        case SDL_EVENT_MOUSE_MOTION: input_native_motion((int)e.motion.xrel, (int)e.motion.yrel, 0); break;
        case SDL_EVENT_MOUSE_WHEEL: input_native_motion(0, 0, (int)(e.wheel.y * 120)); break;
        }
    }
    int want = input_native_exclusive();
    if (want != *rel) { SDL_SetWindowRelativeMouseMode(win, want); *rel = want; }
}
static int wgpu_window(int argc, char **argv) {
    SDL_Window *win = SDL_CreateWindow("Max Payne (native arm64, WebGPU)", 1280, 960, SDL_WINDOW_RESIZABLE | SDL_WINDOW_METAL | SDL_WINDOW_HIGH_PIXEL_DENSITY);
    SDL_MetalView view = win ? SDL_Metal_CreateView(win) : NULL;
    if (!view) { fprintf(stderr, "window: %s\n", SDL_GetError()); return 2; }
    rn_metal_layer = SDL_Metal_GetLayer(view);
    int pw, ph; SDL_GetWindowSizeInPixels(win, &pw, &ph); rn_win_pw = (uint32_t)pw; rn_win_ph = (uint32_t)ph;
    fprintf(stderr, "window: wgpu on CAMetalLayer, %dx%d px\n", pw, ph);
    static Args a; a.argc = argc; a.argv = argv;
    pthread_attr_t at; pthread_attr_init(&at); pthread_attr_setstacksize(&at, 256u << 20);
    pthread_t th; pthread_create(&th, &at, game, &a);
    int rel = 0;
    while (!quit_flag) {
        pump(win, &rel);
        SDL_GetWindowSizeInPixels(win, &pw, &ph); rn_win_pw = (uint32_t)pw; rn_win_ph = (uint32_t)ph;
        SDL_Delay(2);
    }
    SDL_Quit();
    _exit(0);
}

int main(int argc, char **argv) {
    const char *w = getenv("RN_WINDOW");
    if (w && !strcmp(w, "0")) return rn_main(argc, argv);
    if (!getenv("RN_SECS")) setenv("RN_SECS", "0", 1);         // no 60 s bench watchdog when playing
    if (!SDL_Init(SDL_INIT_VIDEO)) { fprintf(stderr, "window: %s\n", SDL_GetError()); return rn_main(argc, argv); }
    const char *gpu = getenv("RN_GPU");
    if (gpu && !strcmp(gpu, "wgpu")) return wgpu_window(argc, argv);
    SDL_Window *win; SDL_Renderer *r;
    if (!SDL_CreateWindowAndRenderer("Max Payne (native arm64)", 1280, 960, SDL_WINDOW_RESIZABLE, &win, &r)) {
        fprintf(stderr, "window: %s\n", SDL_GetError()); return 2;
    }
    SDL_SetRenderVSync(r, 1);
    fprintf(stderr, "window: renderer %s\n", SDL_GetRendererName(r));
    static Args a; a.argc = argc; a.argv = argv;
    pthread_attr_t at; pthread_attr_init(&at); pthread_attr_setstacksize(&at, 256u << 20);
    pthread_t th; pthread_create(&th, &at, game, &a);
    SDL_Texture *tex = NULL; uint32_t tw = 0, th_ = 0, seen = 0, *local = NULL, lcap = 0;
    int rel = 0;
    uint64_t t0 = SDL_GetTicks(); unsigned shown = 0;
    while (!quit_flag) {
        SDL_Event e;
        while (SDL_PollEvent(&e)) {
            switch (e.type) {
            case SDL_EVENT_QUIT: quit_flag = 1; break;
            case SDL_EVENT_KEY_DOWN: case SDL_EVENT_KEY_UP:
                if (e.key.scancode == SDL_SCANCODE_F12 && e.key.down && (e.key.mod & SDL_KMOD_GUI)) { quit_flag = 1; break; }
                if (!e.key.repeat) { uint8_t d = dik_of(e.key.scancode); if (d) input_native_key(d, e.key.down); }
                break;
            case SDL_EVENT_MOUSE_BUTTON_DOWN: case SDL_EVENT_MOUSE_BUTTON_UP: {
                int b = e.button.button == SDL_BUTTON_LEFT ? 0 : e.button.button == SDL_BUTTON_RIGHT ? 1 : e.button.button == SDL_BUTTON_MIDDLE ? 2 : -1;
                if (b >= 0) input_native_button(b, e.button.down);
                break; }
            case SDL_EVENT_MOUSE_MOTION: input_native_motion((int)e.motion.xrel, (int)e.motion.yrel, 0); break;
            case SDL_EVENT_MOUSE_WHEEL: input_native_motion(0, 0, (int)(e.wheel.y * 120)); break;
            }
        }
        int want = input_native_exclusive();
        if (want != rel) { SDL_SetWindowRelativeMouseMode(win, want); rel = want; }
        int fresh = 0; uint32_t w2 = 0, h2 = 0;
        pthread_mutex_lock(&mu);
        if (fseq != seen) {
            seen = fseq; w2 = fw; h2 = fh;
            if (w2 * h2 > lcap) { free(local); lcap = w2 * h2; local = malloc(4u * lcap); }
            memcpy(local, frame, 4u * w2 * h2); fresh = 1;
        }
        pthread_mutex_unlock(&mu);
        if (!fresh) { SDL_Delay(1); continue; }
        if (!tex || tw != w2 || th_ != h2) {
            if (tex) SDL_DestroyTexture(tex);
            tex = SDL_CreateTexture(r, SDL_PIXELFORMAT_XRGB8888, SDL_TEXTUREACCESS_STREAMING, (int)w2, (int)h2);
            SDL_SetTextureScaleMode(tex, SDL_SCALEMODE_LINEAR);
            tw = w2; th_ = h2;
        }
        SDL_UpdateTexture(tex, NULL, local, (int)(4 * w2));
        int ww, wh; SDL_GetRenderOutputSize(r, &ww, &wh);
        float s = (float)ww / w2 < (float)wh / h2 ? (float)ww / w2 : (float)wh / h2;
        SDL_FRect dst = {(ww - w2 * s) / 2, (wh - h2 * s) / 2, w2 * s, h2 * s};
        SDL_SetRenderDrawColor(r, 0, 0, 0, 255); SDL_RenderClear(r);
        SDL_RenderTexture(r, tex, NULL, &dst);
        SDL_RenderPresent(r);
        if (++shown % 120 == 0) { double sec = (SDL_GetTicks() - t0) / 1000.0; fprintf(stderr, "window: %u frames shown, %.1f fps avg\n", shown, shown / sec); }
    }
    SDL_Quit();
    _exit(0);
}
#endif
