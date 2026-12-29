// Native WebGPU executor (wgpu-native, Metal) for the packets of host/gpu.h: a C port of web/gpu.js run(), same
// pipelines, bind groups, GpuU uniforms, formats, depth, blend, clears and present (gamma LUT + desktop polish).
// RN_GPU=wgpu selects it (host/gpu.c gpu_submit); the CPU rasterizer stays the oracle: RN_GPU_ORACLE=1 runs both on
// every packet and RN_SHOT_FRAMES=a-b + --shot writes <shot>.<frame>.png (CPU) next to <shot>.<frame>.wgpu.png.
// It runs on the game thread, like the CPU backend; host/window.c hands it the SDL window's CAMetalLayer.
#ifdef RN_WGPU
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <webgpu.h>
#include <wgpu.h>
#include "gpu.h"

void *rn_metal_layer;                       // host/window.c: the window's CAMetalLayer (NULL: off-screen)
volatile uint32_t rn_win_pw, rn_win_ph;     // host/window.c: the window's size in pixels
const char *gpu_shot_path(void);            // host/gpu.c
void gpu_png(const char *path, const uint32_t *argb, uint32_t w, uint32_t h);

#define COLOR WGPUTextureFormat_BGRA8Unorm
#define DEPTH WGPUTextureFormat_Depth24Plus
#define SV(s) ((WGPUStringView){s, WGPU_STRLEN})

static WGPUInstance inst;
static WGPUAdapter adapter;
static WGPUDevice dev;
static WGPUQueue queue;
static WGPUSurface surface;
static WGPUTextureFormat screen_fmt = WGPUTextureFormat_BGRA8Unorm;
static uint32_t surf_w, surf_h;
static int errors, err_flag;

typedef struct {
    WGPUTexture tex; WGPUTextureView view;
    uint32_t w, h, depth, used;
    int has_clear, has_zclear; WGPUColor clear; float zclear;
    WGPUBindGroup screen_bg;
} Res;
typedef struct { WGPUBuffer buf; uint32_t size, used; } Buf;
typedef struct { char *code; uint32_t inputs[16], tex_mask, gen; WGPUShaderModule mod, swz[4]; uint32_t swz_mask[4]; } Shader;
typedef struct { uint32_t n, gen; uint32_t *el; } Decl;
static Res res[GPU_MAXID + 1];
static Buf bufs[GPU_MAXID + 1];
static Shader shaders[GPU_MAXID + 1];
static Decl decls[GPU_MAXID + 1];
static uint32_t gen_counter = 1;

static void on_error(WGPUDevice const *d, WGPUErrorType type, WGPUStringView msg, void *u1, void *u2) {
    (void)d; (void)u1; (void)u2;
    err_flag = 1;
    if (errors++ < 30) fprintf(stderr, "gpuw: webgpu error %d: %.*s\n", (int)type, (int)(msg.length == WGPU_STRLEN ? strlen(msg.data) : msg.length), msg.data);
}
static void on_adapter(WGPURequestAdapterStatus s, WGPUAdapter a, WGPUStringView m, void *u1, void *u2) {
    (void)m; (void)u2; if (s == WGPURequestAdapterStatus_Success) *(WGPUAdapter *)u1 = a;
}
static void on_device(WGPURequestDeviceStatus s, WGPUDevice d, WGPUStringView m, void *u1, void *u2) {
    (void)u2;
    if (s == WGPURequestDeviceStatus_Success) *(WGPUDevice *)u1 = d;
    else fprintf(stderr, "gpuw: device: %.*s\n", (int)(m.length == WGPU_STRLEN ? strlen(m.data) : m.length), m.data);
}
static void on_lost(WGPUDevice const *d, WGPUDeviceLostReason r, WGPUStringView m, void *u1, void *u2) {
    (void)d; (void)u1; (void)u2;
    if (r != WGPUDeviceLostReason_Destroyed) fprintf(stderr, "STOP gpuw: device lost %d: %.*s\n", (int)r, (int)(m.length == WGPU_STRLEN ? strlen(m.data) : m.length), m.data);
}

// ---- fixed objects ---------------------------------------------------------------------------------
static WGPUBindGroupLayout draw_bgl, clear_bgl, tex_bgls[16];
static WGPUPipelineLayout layouts[16], clear_layout;
static WGPUShaderModule clear_mod, screen_mod;
static WGPURenderPipeline clear_pipes[16], screen_pipe;
static WGPUBuffer clear_ring, screen_ubuf;
static WGPUBindGroup clear_bind;
static WGPUTexture lut, dummy;
static WGPUTextureView lut_view, dummy_view;
static WGPUSampler screen_smp;
static uint8_t lut_data[1024];
#define CLEAR_RING 256

static const char *clear_wgsl =
    "struct U { color: vec4f, z: f32 };\n"
    "@group(0) @binding(0) var<uniform> u: U;\n"
    "@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {\n"
    "  return vec4f(vec2f(f32((i << 1u) & 2u), f32(i & 2u)) * 2.0 - 1.0, u.z, 1.0);\n}\n"
    "@fragment fn fs() -> @location(0) vec4f { return u.color; }\n";

// web/gpu.js screenMod, with the frame letterboxed into the window: s.xy origin, s.zw size of the game image in pixels.
static const char *screen_wgsl_fmt =
    "@group(0) @binding(0) var src: texture_2d<f32>;\n"
    "@group(0) @binding(1) var lut: texture_2d<f32>;\n"
    "@group(0) @binding(2) var smp: sampler;\n"
    "@group(0) @binding(3) var<uniform> s: vec4f;\n"
    "const POLISH = %s;\n"
    "fn luma(c: vec3f) -> f32 { return dot(c, vec3f(0.299, 0.587, 0.114)); }\n"
    "fn fxaa(p: vec2f) -> vec3f {\n"
    "  let px = 1.0 / vec2f(textureDimensions(src));\n"
    "  let uv = p * px;\n"
    "  let m = textureSampleLevel(src, smp, uv, 0.0).rgb;\n"
    "  let lm = luma(m);\n"
    "  let nw = luma(textureSampleLevel(src, smp, uv + vec2f(-1.0, -1.0) * px, 0.0).rgb);\n"
    "  let ne = luma(textureSampleLevel(src, smp, uv + vec2f( 1.0, -1.0) * px, 0.0).rgb);\n"
    "  let sw = luma(textureSampleLevel(src, smp, uv + vec2f(-1.0,  1.0) * px, 0.0).rgb);\n"
    "  let se = luma(textureSampleLevel(src, smp, uv + vec2f( 1.0,  1.0) * px, 0.0).rgb);\n"
    "  let lo = min(lm, min(min(nw, ne), min(sw, se)));\n"
    "  let hi = max(lm, max(max(nw, ne), max(sw, se)));\n"
    "  if (hi - lo < max(0.04, hi * 0.15)) { return m; }\n"
    "  var d = vec2f(-((nw + ne) - (sw + se)), (nw + sw) - (ne + se));\n"
    "  let rd = max((nw + ne + sw + se) * 0.03125, 0.0078125);\n"
    "  d = clamp(d / (min(abs(d.x), abs(d.y)) + rd), vec2f(-8.0), vec2f(8.0)) * px;\n"
    "  let a = 0.5 * (textureSampleLevel(src, smp, uv + d * (1.0 / 3.0 - 0.5), 0.0).rgb + textureSampleLevel(src, smp, uv + d * (2.0 / 3.0 - 0.5), 0.0).rgb);\n"
    "  let b = a * 0.5 + 0.25 * (textureSampleLevel(src, smp, uv - d * 0.5, 0.0).rgb + textureSampleLevel(src, smp, uv + d * 0.5, 0.0).rgb);\n"
    "  let lb = luma(b);\n"
    "  return select(b, a, lb < lo || lb > hi);\n}\n"
    "@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {\n"
    "  return vec4f(vec2f(f32((i << 1u) & 2u), f32(i & 2u)) * 2.0 - 1.0, 0.0, 1.0);\n}\n"
    "@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {\n"
    "  let q = (p.xy - s.xy) / s.zw * vec2f(textureDimensions(src));\n"
    "  let t = select(textureSampleLevel(src, smp, q / vec2f(textureDimensions(src)), 0.0).rgb, fxaa(q), POLISH);\n"
    "  let c = clamp(vec3i(t * 255.0 + 0.5), vec3i(0), vec3i(255));\n"
    "  var o = vec3f(textureLoad(lut, vec2i(c.x, 0), 0).r, textureLoad(lut, vec2i(c.y, 0), 0).g, textureLoad(lut, vec2i(c.z, 0), 0).b);\n"
    "  if (POLISH) { o = mix(o, o * o * (3.0 - 2.0 * o), 0.18); o = clamp(mix(vec3f(luma(o)), o, 1.10), vec3f(0.0), vec3f(1.0)); }\n"
    "  return vec4f(o, 1.0);\n}\n";

static WGPUShaderModule module(const char *code) {
    WGPUShaderSourceWGSL src = WGPU_SHADER_SOURCE_WGSL_INIT;
    src.code = SV(code);
    WGPUShaderModuleDescriptor d = WGPU_SHADER_MODULE_DESCRIPTOR_INIT;
    d.nextInChain = &src.chain;
    return wgpuDeviceCreateShaderModule(dev, &d);
}
static WGPUTexture texture(uint32_t w, uint32_t h, uint32_t levels, WGPUTextureFormat f, WGPUTextureUsage usage) {
    WGPUTextureDescriptor d = WGPU_TEXTURE_DESCRIPTOR_INIT;
    d.size = (WGPUExtent3D){w, h, 1};
    d.mipLevelCount = levels ? levels : 1;
    d.format = f;
    d.usage = usage;
    return wgpuDeviceCreateTexture(dev, &d);
}
static WGPUBuffer buffer(uint64_t size, WGPUBufferUsage usage) {
    WGPUBufferDescriptor d = WGPU_BUFFER_DESCRIPTOR_INIT;
    d.size = size;
    d.usage = usage;
    return wgpuDeviceCreateBuffer(dev, &d);
}
static void write_tex(WGPUTexture t, uint32_t level, const void *p, uint32_t w, uint32_t h) {
    WGPUTexelCopyTextureInfo dst = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT;
    dst.texture = t; dst.mipLevel = level;
    WGPUTexelCopyBufferLayout lay = WGPU_TEXEL_COPY_BUFFER_LAYOUT_INIT;
    lay.bytesPerRow = 4 * w; lay.rowsPerImage = h;
    WGPUExtent3D sz = {w, h, 1};
    wgpuQueueWriteTexture(queue, &dst, p, 4u * w * h, &lay, &sz);
}
static WGPUBindGroupLayout uniform_bgl(uint64_t min_size) {
    WGPUBindGroupLayoutEntry e = WGPU_BIND_GROUP_LAYOUT_ENTRY_INIT;
    e.binding = 0;
    e.visibility = WGPUShaderStage_Vertex | WGPUShaderStage_Fragment;
    e.buffer.type = WGPUBufferBindingType_Uniform;
    e.buffer.hasDynamicOffset = 1;
    e.buffer.minBindingSize = min_size;
    WGPUBindGroupLayoutDescriptor d = WGPU_BIND_GROUP_LAYOUT_DESCRIPTOR_INIT;
    d.entryCount = 1; d.entries = &e;
    return wgpuDeviceCreateBindGroupLayout(dev, &d);
}
static WGPUBindGroupLayout tex_bgl(uint32_t mask) {
    if (tex_bgls[mask]) return tex_bgls[mask];
    WGPUBindGroupLayoutEntry e[2 * GPU_STAGES];
    int n = 0;
    for (int k = 0; k < GPU_STAGES; k++) if (mask >> k & 1) {
        e[n] = (WGPUBindGroupLayoutEntry)WGPU_BIND_GROUP_LAYOUT_ENTRY_INIT;
        e[n].binding = 2 * k; e[n].visibility = WGPUShaderStage_Fragment; e[n].sampler.type = WGPUSamplerBindingType_Filtering; n++;
        e[n] = (WGPUBindGroupLayoutEntry)WGPU_BIND_GROUP_LAYOUT_ENTRY_INIT;
        e[n].binding = 2 * k + 1; e[n].visibility = WGPUShaderStage_Fragment;
        e[n].texture.sampleType = WGPUTextureSampleType_Float; e[n].texture.viewDimension = WGPUTextureViewDimension_2D; n++;
    }
    WGPUBindGroupLayoutDescriptor d = WGPU_BIND_GROUP_LAYOUT_DESCRIPTOR_INIT;
    d.entryCount = (size_t)n; d.entries = e;
    return tex_bgls[mask] = wgpuDeviceCreateBindGroupLayout(dev, &d);
}
static WGPUPipelineLayout draw_layout(uint32_t mask) {
    if (layouts[mask]) return layouts[mask];
    WGPUBindGroupLayout g[2] = {draw_bgl, tex_bgl(mask)};
    WGPUPipelineLayoutDescriptor d = WGPU_PIPELINE_LAYOUT_DESCRIPTOR_INIT;
    d.bindGroupLayoutCount = 2; d.bindGroupLayouts = g;
    return layouts[mask] = wgpuDeviceCreatePipelineLayout(dev, &d);
}

static void configure_surface(uint32_t w, uint32_t h) {
    static int vsync = -1;
    if (vsync < 0) { const char *e = getenv("RN_VSYNC"); vsync = !(e && !strcmp(e, "0")); }
    WGPUSurfaceConfiguration c = WGPU_SURFACE_CONFIGURATION_INIT;
    c.device = dev; c.format = screen_fmt; c.usage = WGPUTextureUsage_RenderAttachment;
    c.width = w; c.height = h;
    c.alphaMode = WGPUCompositeAlphaMode_Opaque;
    c.presentMode = vsync ? WGPUPresentMode_Fifo : WGPUPresentMode_Immediate;
    wgpuSurfaceConfigure(surface, &c);
    surf_w = w; surf_h = h;
}

static void init(void) {
    WGPUInstanceDescriptor id = WGPU_INSTANCE_DESCRIPTOR_INIT;
    inst = wgpuCreateInstance(&id);
    if (rn_metal_layer) {
        WGPUSurfaceSourceMetalLayer ml = WGPU_SURFACE_SOURCE_METAL_LAYER_INIT;
        ml.layer = rn_metal_layer;
        WGPUSurfaceDescriptor sd = WGPU_SURFACE_DESCRIPTOR_INIT;
        sd.nextInChain = &ml.chain;
        surface = wgpuInstanceCreateSurface(inst, &sd);
    }
    WGPURequestAdapterOptions ao = WGPU_REQUEST_ADAPTER_OPTIONS_INIT;
    ao.powerPreference = WGPUPowerPreference_HighPerformance;
    ao.compatibleSurface = surface;
    WGPURequestAdapterCallbackInfo ac = WGPU_REQUEST_ADAPTER_CALLBACK_INFO_INIT;
    ac.mode = WGPUCallbackMode_AllowProcessEvents; ac.callback = on_adapter; ac.userdata1 = &adapter;
    wgpuInstanceRequestAdapter(inst, &ao, ac);
    for (int i = 0; !adapter && i < 1000; i++) wgpuInstanceProcessEvents(inst);
    if (!adapter) { fprintf(stderr, "STOP gpuw: no adapter\n"); exit(1); }
    WGPUAdapterInfo info = WGPU_ADAPTER_INFO_INIT;
    wgpuAdapterGetInfo(adapter, &info);
    fprintf(stderr, "gpuw: adapter %.*s (%.*s)\n", (int)info.device.length, info.device.data, (int)info.description.length, info.description.data);
    WGPUDeviceDescriptor dd = WGPU_DEVICE_DESCRIPTOR_INIT;
    dd.uncapturedErrorCallbackInfo.callback = on_error;
    dd.deviceLostCallbackInfo.mode = WGPUCallbackMode_AllowProcessEvents;
    dd.deviceLostCallbackInfo.callback = on_lost;
    WGPURequestDeviceCallbackInfo dc = WGPU_REQUEST_DEVICE_CALLBACK_INFO_INIT;
    dc.mode = WGPUCallbackMode_AllowProcessEvents; dc.callback = on_device; dc.userdata1 = &dev;
    wgpuAdapterRequestDevice(adapter, &dd, dc);
    for (int i = 0; !dev && i < 1000; i++) wgpuInstanceProcessEvents(inst);
    if (!dev) { fprintf(stderr, "STOP gpuw: no device\n"); exit(1); }
    queue = wgpuDeviceGetQueue(dev);
    if (surface) {
        WGPUSurfaceCapabilities caps = WGPU_SURFACE_CAPABILITIES_INIT;
        wgpuSurfaceGetCapabilities(surface, adapter, &caps);
        screen_fmt = caps.formatCount ? caps.formats[0] : WGPUTextureFormat_BGRA8Unorm;
        for (size_t k = 0; k < caps.formatCount; k++) if (caps.formats[k] == WGPUTextureFormat_BGRA8Unorm) screen_fmt = caps.formats[k];
        configure_surface(rn_win_pw ? rn_win_pw : 1280, rn_win_ph ? rn_win_ph : 960);
    }

    draw_bgl = uniform_bgl(GPU_USTEP);
    clear_bgl = uniform_bgl(32);
    WGPUPipelineLayoutDescriptor pd = WGPU_PIPELINE_LAYOUT_DESCRIPTOR_INIT;
    pd.bindGroupLayoutCount = 1; pd.bindGroupLayouts = &clear_bgl;
    clear_layout = wgpuDeviceCreatePipelineLayout(dev, &pd);
    clear_mod = module(clear_wgsl);
    clear_ring = buffer(256 * CLEAR_RING, WGPUBufferUsage_Uniform | WGPUBufferUsage_CopyDst);
    WGPUBindGroupEntry be = WGPU_BIND_GROUP_ENTRY_INIT;
    be.binding = 0; be.buffer = clear_ring; be.size = 32;
    WGPUBindGroupDescriptor bd = WGPU_BIND_GROUP_DESCRIPTOR_INIT;
    bd.layout = clear_bgl; bd.entryCount = 1; bd.entries = &be;
    clear_bind = wgpuDeviceCreateBindGroup(dev, &bd);

    lut = texture(256, 1, 1, WGPUTextureFormat_RGBA8Unorm, WGPUTextureUsage_TextureBinding | WGPUTextureUsage_CopyDst);
    lut_view = wgpuTextureCreateView(lut, NULL);
    for (int i = 0; i < 256; i++) { lut_data[4 * i] = lut_data[4 * i + 1] = lut_data[4 * i + 2] = (uint8_t)i; lut_data[4 * i + 3] = 255; }
    write_tex(lut, 0, lut_data, 256, 1);
    dummy = texture(1, 1, 1, WGPUTextureFormat_RGBA8Unorm, WGPUTextureUsage_TextureBinding | WGPUTextureUsage_CopyDst);
    dummy_view = wgpuTextureCreateView(dummy, NULL);
    static const uint8_t black[4] = {0, 0, 0, 255};
    write_tex(dummy, 0, black, 1, 1);

    if (surface || getenv("RN_GPU_SCREEN_SHOT")) {
        const char *classic = getenv("RN_CLASSIC");
        char code[6000];
        snprintf(code, sizeof code, screen_wgsl_fmt, classic && *classic && strcmp(classic, "0") ? "false" : "true");
        screen_mod = module(code);
        WGPUColorTargetState ct = WGPU_COLOR_TARGET_STATE_INIT;
        ct.format = screen_fmt;   // off-screen: BGRA8Unorm, as the surface
        WGPUFragmentState fs = WGPU_FRAGMENT_STATE_INIT;
        fs.module = screen_mod; fs.entryPoint = SV("fs"); fs.targetCount = 1; fs.targets = &ct;
        WGPURenderPipelineDescriptor rd = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
        rd.vertex.module = screen_mod; rd.vertex.entryPoint = SV("vs");
        rd.fragment = &fs;
        screen_pipe = wgpuDeviceCreateRenderPipeline(dev, &rd);
        WGPUSamplerDescriptor sd = WGPU_SAMPLER_DESCRIPTOR_INIT;
        sd.magFilter = sd.minFilter = WGPUFilterMode_Linear;
        screen_smp = wgpuDeviceCreateSampler(dev, &sd);
        screen_ubuf = buffer(16, WGPUBufferUsage_Uniform | WGPUBufferUsage_CopyDst);
    }
}

// ---- samplers, texture bind groups, pipelines (caches) ---------------------------------------------
typedef struct { uint32_t key; WGPUSampler s; } SmpE;
static SmpE smps[256]; static int nsmp;
static const WGPUAddressMode ADDRESS[6] = {0, WGPUAddressMode_Repeat, WGPUAddressMode_MirrorRepeat, WGPUAddressMode_ClampToEdge, WGPUAddressMode_ClampToEdge, WGPUAddressMode_ClampToEdge};
static uint32_t skey(const uint32_t *t) { return (t[T_AU] << 4 | t[T_AV]) << 12 | t[T_MAG] << 8 | t[T_MIN] << 4 | t[T_MIP] | t[T_ANISO] << 20; }
static WGPUSampler sampler(const uint32_t *t) {
    uint32_t key = skey(t);
    for (int k = 0; k < nsmp; k++) if (smps[k].key == key) return smps[k].s;
    WGPUSamplerDescriptor d = WGPU_SAMPLER_DESCRIPTOR_INIT;
    uint32_t au = t[T_AU] < 6 ? t[T_AU] : 0, av = t[T_AV] < 6 ? t[T_AV] : 0;
    d.addressModeU = ADDRESS[au] ? ADDRESS[au] : WGPUAddressMode_Repeat;
    d.addressModeV = ADDRESS[av] ? ADDRESS[av] : WGPUAddressMode_Repeat;
    d.magFilter = t[T_MAG] >= 2 ? WGPUFilterMode_Linear : WGPUFilterMode_Nearest;
    d.minFilter = t[T_MIN] >= 2 ? WGPUFilterMode_Linear : WGPUFilterMode_Nearest;
    d.mipmapFilter = t[T_MIP] ? WGPUMipmapFilterMode_Linear : WGPUMipmapFilterMode_Nearest;
    if (!t[T_MIP]) d.lodMaxClamp = 0;
    static int aniso = -1;      // web/gpu.js: 16 on desktop; RN_GPU_ANISO=1 turns it off (closer to the CPU oracle's trilinear)
    if (aniso < 0) { const char *e = getenv("RN_GPU_ANISO"); aniso = e ? atoi(e) : 16; if (aniso < 1) aniso = 1; if (aniso > 16) aniso = 16; }
    if (t[T_MIN] >= 2 && t[T_MAG] >= 2 && t[T_MIP]) d.maxAnisotropy = (uint16_t)aniso;
    WGPUSampler s = wgpuDeviceCreateSampler(dev, &d);
    if (nsmp < 256) smps[nsmp++] = (SmpE){key, s};
    return s;
}

typedef struct { uint32_t mask, ids[GPU_STAGES], sk[GPU_STAGES]; WGPUBindGroup bg; } TexE;
static TexE *tcache; static uint32_t tcap, tcount;
static uint64_t mix64(uint64_t h) { h ^= h >> 33; h *= 0xff51afd7ed558ccdull; h ^= h >> 33; h *= 0xc4ceb9fe1a85ec53ull; h ^= h >> 33; return h; }
static uint64_t hash_words(const uint32_t *w, int n) { uint64_t h = 0x9e3779b97f4a7c15ull; for (int k = 0; k < n; k++) h = mix64(h ^ w[k]) + k; return h; }
static void tcache_grow(void);
static WGPUBindGroup empty_bg;
static WGPUBindGroup tex_bind(const uint32_t *h, uint32_t mask) {
    if (!mask) {
        if (!empty_bg) { WGPUBindGroupDescriptor d = WGPU_BIND_GROUP_DESCRIPTOR_INIT; d.layout = tex_bgl(0); empty_bg = wgpuDeviceCreateBindGroup(dev, &d); }
        return empty_bg;
    }
    TexE k;
    memset(&k, 0, sizeof k);
    k.mask = mask;
    for (int s = 0; s < GPU_STAGES; s++) if (mask >> s & 1) {
        const uint32_t *t = h + D_TEX + D_TEXN * s, id = t[T_ID];
        k.ids[s] = id && res[id].view && !res[id].depth ? id : 0xffffffffu - id;   // missing: never matches a real one created later
        k.sk[s] = skey(t);
    }
    if (tcount * 2 >= tcap) tcache_grow();
    uint32_t i = (uint32_t)hash_words(&k.mask, 1 + 2 * GPU_STAGES) & (tcap - 1);
    for (;; i = (i + 1) & (tcap - 1)) {
        TexE *e = &tcache[i];
        if (!e->bg) break;
        if (!memcmp(e, &k, 4 * (1 + 2 * GPU_STAGES))) return e->bg;
    }
    WGPUBindGroupEntry en[2 * GPU_STAGES];
    int n = 0;
    for (int s = 0; s < GPU_STAGES; s++) if (mask >> s & 1) {
        const uint32_t *t = h + D_TEX + D_TEXN * s;
        Res *r = k.ids[s] == t[T_ID] ? &res[t[T_ID]] : NULL;
        en[n] = (WGPUBindGroupEntry)WGPU_BIND_GROUP_ENTRY_INIT; en[n].binding = 2 * s; en[n].sampler = sampler(t); n++;
        en[n] = (WGPUBindGroupEntry)WGPU_BIND_GROUP_ENTRY_INIT; en[n].binding = 2 * s + 1; en[n].textureView = r ? r->view : dummy_view; n++;
    }
    WGPUBindGroupDescriptor d = WGPU_BIND_GROUP_DESCRIPTOR_INIT;
    d.layout = tex_bgl(mask); d.entryCount = (size_t)n; d.entries = en;
    k.bg = wgpuDeviceCreateBindGroup(dev, &d);
    tcache[i] = k; tcount++;
    return k.bg;
}
static void tcache_put_all(TexE *old, uint32_t n) {
    for (uint32_t j = 0; j < n; j++) if (old[j].bg) {
        uint32_t i = (uint32_t)hash_words(&old[j].mask, 1 + 2 * GPU_STAGES) & (tcap - 1);
        while (tcache[i].bg) i = (i + 1) & (tcap - 1);
        tcache[i] = old[j]; tcount++;
    }
}
static void tcache_grow(void) {
    TexE *old = tcache; uint32_t n = tcap;
    tcap = tcap ? tcap * 2 : 4096; tcache = calloc(tcap, sizeof *tcache); tcount = 0;
    tcache_put_all(old, n); free(old);
}
// A texture went away: drop the bind groups that hold it (and every placeholder for its id), then rehash.
static void tcache_forget(uint32_t id) {
    int hit = 0;
    for (uint32_t j = 0; j < tcap; j++) if (tcache[j].bg)
        for (int s = 0; s < GPU_STAGES; s++) if (tcache[j].mask >> s & 1 && (tcache[j].ids[s] == id || tcache[j].ids[s] == 0xffffffffu - id)) {
            wgpuBindGroupRelease(tcache[j].bg); tcache[j].bg = NULL; hit = 1; break;
        }
    if (!hit) return;
    TexE *old = tcache; uint32_t n = tcap;
    tcache = calloc(tcap, sizeof *tcache); tcount = 0;
    tcache_put_all(old, n); free(old);
}

enum { K_VS, K_PS, K_DECL, K_STRIDE, K_TOPO, K_STRIP, K_DEPTH, K_CULL, K_BLEND, K_CWRITE, K_GENS, K_GENP, K_GEND, K_N };
typedef struct { uint32_t k[K_N]; WGPURenderPipeline p; int bad; } PipeE;
static PipeE *pcache; static uint32_t pcap, pcount;
static const WGPUCompareFunction CMP[9] = {0, WGPUCompareFunction_Never, WGPUCompareFunction_Less, WGPUCompareFunction_Equal, WGPUCompareFunction_LessEqual,
    WGPUCompareFunction_Greater, WGPUCompareFunction_NotEqual, WGPUCompareFunction_GreaterEqual, WGPUCompareFunction_Always};
static const WGPUBlendFactor BLEND[12] = {0, WGPUBlendFactor_Zero, WGPUBlendFactor_One, WGPUBlendFactor_Src, WGPUBlendFactor_OneMinusSrc, WGPUBlendFactor_SrcAlpha,
    WGPUBlendFactor_OneMinusSrcAlpha, WGPUBlendFactor_DstAlpha, WGPUBlendFactor_OneMinusDstAlpha, WGPUBlendFactor_Dst, WGPUBlendFactor_OneMinusDst, WGPUBlendFactor_SrcAlphaSaturated};
static const WGPUBlendOperation BLENDOP[6] = {0, WGPUBlendOperation_Add, WGPUBlendOperation_Subtract, WGPUBlendOperation_ReverseSubtract, WGPUBlendOperation_Min, WGPUBlendOperation_Max};
// D3DDECLTYPE -> vertex format (as web/gpu.js VFMT). D3DCOLOR is BGRA in memory: wgpu-native 29 panics on
// Unorm8x4BGRA ("invalid vertex format 41"), so it binds as Unorm8x4 and the WGSL reads (i.vN.bgra), gpu.js's fallback.
static const WGPUVertexFormat VFMT[17] = {WGPUVertexFormat_Float32, WGPUVertexFormat_Float32x2, WGPUVertexFormat_Float32x3, WGPUVertexFormat_Float32x4,
    WGPUVertexFormat_Unorm8x4, 0, 0, 0, WGPUVertexFormat_Unorm8x4, WGPUVertexFormat_Snorm16x2, WGPUVertexFormat_Snorm16x4, WGPUVertexFormat_Unorm16x2,
    WGPUVertexFormat_Unorm16x4, 0, 0, WGPUVertexFormat_Float16x2, WGPUVertexFormat_Float16x4};
static int complain(const char *fmt, uint32_t a, uint32_t b) { static int n; if (n++ < 20) { fprintf(stderr, "gpuw: "); fprintf(stderr, fmt, a, b); fputc('\n', stderr); } return 0; }

static int ident(char c) { return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_'; }
// bgra: vs inputs bound as Unorm8x4 that hold D3DCOLOR: i.vN -> (i.vN.bgra).
static WGPUShaderModule shader_mod(Shader *s, uint32_t bgra) {
    WGPUShaderModule *slot = &s->mod;
    if (bgra) {
        int k = 0;
        while (k < 4 && s->swz[k] && s->swz_mask[k] != bgra) k++;
        if (k == 4) k = 3;
        slot = &s->swz[k];
        if (*slot && s->swz_mask[k] != bgra) { wgpuShaderModuleRelease(*slot); *slot = NULL; }
        s->swz_mask[k] = bgra;
    }
    if (*slot) return *slot;
    const char *code = s->code;
    char *tmp = NULL;
    if (bgra) {
        size_t n = strlen(code), o = 0, refs = 0;
        for (const char *q = code; (q = strstr(q, "i.v")); q += 3) refs++;
        tmp = malloc(n + 8 * refs + 1);      // each reference grows by 7 bytes
        for (size_t i = 0; i < n;) {
            if (code[i] == 'i' && code[i + 1] == '.' && code[i + 2] == 'v' && (i == 0 || !ident(code[i - 1]))) {
                size_t j = i + 3; int v = 0;
                while (code[j] >= '0' && code[j] <= '9') v = v * 10 + code[j++] - '0';
                if (j > i + 3 && !ident(code[j]) && v < 16 && bgra >> v & 1) {
                    o += (size_t)sprintf(tmp + o, "(i.v%d.bgra)", v);
                    i = j;
                    continue;
                }
            }
            tmp[o++] = code[i++];
        }
        tmp[o] = 0;
        code = tmp;
    }
    err_flag = 0;
    *slot = module(code);
    if (err_flag) fprintf(stderr, "gpuw: WGSL refused:\n%s\n", code);
    free(tmp);
    return *slot;
}
static WGPURenderPipeline make_pipe(const uint32_t *h, int has_depth, int *bad) {
    Shader *vs = &shaders[h[D_VS]], *ps = &shaders[h[D_PS]];
    Decl *dc = &decls[h[D_DECL]];
    *bad = 1;
    if (!vs->code || !ps->code || !dc->el) return NULL;
    WGPUVertexAttribute at[16];
    int n = 0;
    uint32_t bgra = 0;
    for (int k = 0; k < 16; k++) {
        uint32_t inp = vs->inputs[k];
        if (!inp) continue;
        uint32_t usage = inp >> 8 & 255, index = inp & 255;
        int found = -1;
        for (uint32_t j = 0; j < dc->n; j++) {
            uint32_t w0 = dc->el[2 * j], w1 = dc->el[2 * j + 1];
            if ((w0 & 0xffff) == 0 && (w1 >> 16 & 255) == usage && w1 >> 24 == index) { found = (int)j; break; }
        }
        if (found < 0) return complain("vs input usage %u/%u not in the declaration", usage, index), NULL;
        uint32_t type = dc->el[2 * found + 1] & 255;
        if (type > 16 || !VFMT[type]) return complain("vertex element type %u (%u)", type, 0), NULL;
        if (type == 4) bgra |= 1u << k;
        at[n].nextInChain = NULL;
        at[n].format = VFMT[type]; at[n].offset = dc->el[2 * found] >> 16; at[n].shaderLocation = (uint32_t)k; n++;
    }
    uint32_t topo = h[D_TOPO];
    WGPUPrimitiveTopology tp = topo == 2 ? WGPUPrimitiveTopology_LineList : topo == 3 ? WGPUPrimitiveTopology_LineStrip :
                               topo == 4 ? WGPUPrimitiveTopology_TriangleList : topo == 5 ? WGPUPrimitiveTopology_TriangleStrip : 0;
    if (!tp) return complain("topology %u%u", topo, 0), NULL;
    WGPUBlendState bs; int blend = 0;
    if (h[D_BLEND]) {
        uint32_t src = h[D_SRCB], dst = h[D_DSTB], op = h[D_BOP];
        WGPUBlendFactor s = src < 12 ? BLEND[src] : 0, d = dst < 12 ? BLEND[dst] : 0;
        if (src == 12) { s = WGPUBlendFactor_SrcAlpha; d = WGPUBlendFactor_OneMinusSrcAlpha; }
        if (src == 13) { s = WGPUBlendFactor_OneMinusSrcAlpha; d = WGPUBlendFactor_SrcAlpha; }
        if (op >= 4) { s = WGPUBlendFactor_One; d = WGPUBlendFactor_One; }
        if (!s || !d || op >= 6 || !BLENDOP[op]) return complain("blend %u/%u", src, dst), NULL;
        bs.color = (WGPUBlendComponent){BLENDOP[op], s, d};
        bs.alpha = bs.color;
        blend = 1;
    }
    WGPUVertexBufferLayout vl = WGPU_VERTEX_BUFFER_LAYOUT_INIT;
    vl.stepMode = WGPUVertexStepMode_Vertex; vl.arrayStride = h[D_STRIDE]; vl.attributeCount = (size_t)n; vl.attributes = at;
    WGPUColorTargetState ct = WGPU_COLOR_TARGET_STATE_INIT;
    ct.format = COLOR; ct.blend = blend ? &bs : NULL; ct.writeMask = h[D_CWRITE] & 15;
    WGPUFragmentState fs = WGPU_FRAGMENT_STATE_INIT;
    fs.module = shader_mod(ps, 0); fs.entryPoint = SV("main"); fs.targetCount = 1; fs.targets = &ct;
    WGPUDepthStencilState ds = WGPU_DEPTH_STENCIL_STATE_INIT;
    ds.format = DEPTH;
    ds.depthWriteEnabled = h[D_ZEN] && h[D_ZWRITE] ? WGPUOptionalBool_True : WGPUOptionalBool_False;
    ds.depthCompare = h[D_ZEN] && h[D_ZFUNC] >= 1 && h[D_ZFUNC] <= 8 ? CMP[h[D_ZFUNC]] : WGPUCompareFunction_Always;
    WGPURenderPipelineDescriptor rd = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
    rd.layout = draw_layout(ps->tex_mask & 15);
    rd.vertex.module = shader_mod(vs, bgra); rd.vertex.entryPoint = SV("main"); rd.vertex.bufferCount = 1; rd.vertex.buffers = &vl;
    rd.primitive.topology = tp;
    rd.primitive.frontFace = WGPUFrontFace_CW;
    rd.primitive.cullMode = h[D_CULL] == 3 ? WGPUCullMode_Back : h[D_CULL] == 2 ? WGPUCullMode_Front : WGPUCullMode_None;
    if (topo == 3 || topo == 5) rd.primitive.stripIndexFormat = h[D_IB_FMT] ? WGPUIndexFormat_Uint16 : WGPUIndexFormat_Uint32;
    rd.depthStencil = has_depth ? &ds : NULL;
    rd.fragment = &fs;
    err_flag = 0;
    WGPURenderPipeline p = wgpuDeviceCreateRenderPipeline(dev, &rd);
    if (err_flag) { complain("pipeline refused (vs %u ps %u), its draws are skipped", h[D_VS], h[D_PS]); if (p) wgpuRenderPipelineRelease(p); return NULL; }
    *bad = 0;
    return p;
}
static uint32_t npipes;
static void pcache_grow(void) {
    PipeE *old = pcache; uint32_t n = pcap;
    pcap = pcap ? pcap * 2 : 4096; pcache = calloc(pcap, sizeof *pcache); pcount = 0;
    for (uint32_t j = 0; j < n; j++) if (old[j].p || old[j].bad) {
        uint32_t i = (uint32_t)hash_words(old[j].k, K_N) & (pcap - 1);
        while (pcache[i].p || pcache[i].bad) i = (i + 1) & (pcap - 1);
        pcache[i] = old[j]; pcount++;
    }
    free(old);
}
static WGPURenderPipeline pipeline(const uint32_t *h, int has_depth) {
    uint32_t topo = h[D_TOPO], blend = h[D_BLEND];
    PipeE e = {{h[D_VS], h[D_PS], h[D_DECL], h[D_STRIDE], topo, (topo == 3 || topo == 5) ? (h[D_IB_FMT] ? 1u : 0u) : 0u,
                has_depth ? (h[D_ZEN] ? 1 + h[D_ZWRITE] * 2 + h[D_ZFUNC] * 4 : 64) : 0xffffffffu, h[D_CULL],
                blend ? 1 | h[D_SRCB] << 4 | h[D_DSTB] << 12 | h[D_BOP] << 20 : 0, h[D_CWRITE],
                shaders[h[D_VS]].gen, shaders[h[D_PS]].gen, decls[h[D_DECL]].gen}, NULL, 0};
    static PipeE *last;
    if (last && !memcmp(last->k, e.k, sizeof e.k)) return last->p;
    if (pcount * 2 >= pcap) { pcache_grow(); last = NULL; }
    uint32_t i = (uint32_t)hash_words(e.k, K_N) & (pcap - 1);
    for (;; i = (i + 1) & (pcap - 1)) {
        PipeE *c = &pcache[i];
        if (!c->p && !c->bad) break;
        if (!memcmp(c->k, e.k, sizeof e.k)) { if (c->p) last = c; return c->p; }
    }
    e.p = make_pipe(h, has_depth, &e.bad);
    npipes++;
    pcache[i] = e; pcount++;
    if (e.p) last = &pcache[i];
    return e.p;
}

// ---- encoder and passes (web/gpu.js passState) --------------------------------------------------------
static WGPUCommandEncoder enc;
static WGPURenderPassEncoder pass;
static Res *pass_rt, *pass_ds;
static uint32_t enc_n = 1, pass_draws, clear_n;
static WGPURenderPipeline cur_pipe;
static int vp_valid; static uint32_t vp[6];
static WGPUBindGroup cur_tex;
static WGPUBuffer cur_vb, cur_ib; static uint64_t cur_vb_off, cur_vb_sz; static int cur_ib_fmt;
static WGPUBuffer vbuf, ibuf, ubuf; static uint64_t vcap, icap, ucap;
static WGPUBindGroup ubind;
static uint32_t frames, draws, skipped, nopresent;

static void ensure_enc(void) { if (!enc) enc = wgpuDeviceCreateCommandEncoder(dev, NULL); }
static void reset_bindings(void) { cur_pipe = NULL; vp_valid = 0; cur_tex = NULL; cur_vb = NULL; cur_ib = NULL; cur_vb_off = cur_vb_sz = ~0ull; cur_ib_fmt = -1; }
static void end_pass(void) {
    if (!pass) return;
    wgpuRenderPassEncoderEnd(pass);
    wgpuRenderPassEncoderRelease(pass);
    pass = NULL; pass_rt = pass_ds = NULL; pass_draws = 0;
    reset_bindings();
}
static void flush_enc(void) {
    end_pass();
    if (!enc) return;
    WGPUCommandBuffer cb = wgpuCommandEncoderFinish(enc, NULL);
    wgpuQueueSubmit(queue, 1, &cb);
    wgpuCommandBufferRelease(cb);
    wgpuCommandEncoderRelease(enc);
    enc = NULL; enc_n++; clear_n = 0;
}
static void open_pass(Res *rt, Res *ds) {
    end_pass();
    ensure_enc();
    WGPURenderPassColorAttachment ca = WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
    ca.view = rt->view; ca.loadOp = rt->has_clear ? WGPULoadOp_Clear : WGPULoadOp_Load; ca.storeOp = WGPUStoreOp_Store; ca.clearValue = rt->clear;
    WGPURenderPassDepthStencilAttachment da = WGPU_RENDER_PASS_DEPTH_STENCIL_ATTACHMENT_INIT;
    if (ds) { da.view = ds->view; da.depthLoadOp = ds->has_zclear ? WGPULoadOp_Clear : WGPULoadOp_Load; da.depthStoreOp = WGPUStoreOp_Store; da.depthClearValue = ds->zclear; }
    WGPURenderPassDescriptor pd = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
    pd.colorAttachmentCount = 1; pd.colorAttachments = &ca; pd.depthStencilAttachment = ds ? &da : NULL;
    pass = wgpuCommandEncoderBeginRenderPass(enc, &pd);
    rt->has_clear = 0;
    if (ds) ds->has_zclear = 0;
    pass_rt = rt; pass_ds = ds; pass_draws = 0;
    reset_bindings();
}
static void settle(Res *t) { open_pass(t, NULL); end_pass(); }
static WGPUColor argb(uint32_t v) { return (WGPUColor){(v >> 16 & 255) / 255.0, (v >> 8 & 255) / 255.0, (v & 255) / 255.0, (v >> 24) / 255.0}; }
static WGPURenderPipeline clear_pipe(int has_depth, uint32_t flags) {
    uint32_t key = 1 | (has_depth ? 2 : 0) | (flags & 3) << 2;
    if (clear_pipes[key]) return clear_pipes[key];
    WGPUColorTargetState ct = WGPU_COLOR_TARGET_STATE_INIT;
    ct.format = COLOR; ct.writeMask = flags & 1 ? WGPUColorWriteMask_All : WGPUColorWriteMask_None;
    WGPUFragmentState fs = WGPU_FRAGMENT_STATE_INIT;
    fs.module = clear_mod; fs.entryPoint = SV("fs"); fs.targetCount = 1; fs.targets = &ct;
    WGPUDepthStencilState ds = WGPU_DEPTH_STENCIL_STATE_INIT;
    ds.format = DEPTH; ds.depthWriteEnabled = flags & 2 ? WGPUOptionalBool_True : WGPUOptionalBool_False; ds.depthCompare = WGPUCompareFunction_Always;
    WGPURenderPipelineDescriptor rd = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
    rd.layout = clear_layout;
    rd.vertex.module = clear_mod; rd.vertex.entryPoint = SV("vs");
    rd.depthStencil = has_depth ? &ds : NULL;
    rd.fragment = &fs;
    return clear_pipes[key] = wgpuDeviceCreateRenderPipeline(dev, &rd);
}
static void do_clear(const uint32_t *a) {
    Res *rt = a[0] && res[a[0]].tex ? &res[a[0]] : NULL, *ds = a[1] && res[a[1]].tex ? &res[a[1]] : NULL;
    uint32_t flags = a[2];
    if (!rt) return;
    uint32_t x0 = a[6], y0 = a[7], x1 = a[8], y1 = a[9];
    if (!(flags & 3)) return;
    float z; memcpy(&z, &a[4], 4);
    int full = x0 == 0 && y0 == 0 && x1 == rt->w && y1 == rt->h;
    int in_pass = pass && rt == pass_rt && ds == pass_ds;
    if (full && (!in_pass || pass_draws == 0)) {
        end_pass();
        if (flags & 1) { rt->has_clear = 1; rt->clear = argb(a[3]); }
        if ((flags & 2) && ds) { ds->has_zclear = 1; ds->zclear = z; }
        return;
    }
    if (!in_pass) open_pass(rt, ds);
    if (clear_n == CLEAR_RING) { flush_enc(); open_pass(rt, ds); }
    uint32_t off = 256 * clear_n++;
    WGPUColor c = argb(a[3]);
    float cd[5] = {(float)c.r, (float)c.g, (float)c.b, (float)c.a, z};
    wgpuQueueWriteBuffer(queue, clear_ring, off, cd, sizeof cd);
    wgpuRenderPassEncoderSetPipeline(pass, clear_pipe(pass_ds != NULL, flags)); cur_pipe = NULL;
    wgpuRenderPassEncoderSetBindGroup(pass, 0, clear_bind, 1, &off);
    wgpuRenderPassEncoderSetViewport(pass, 0, 0, (float)pass_rt->w, (float)pass_rt->h, 0, 1); vp_valid = 0;
    if (x1 > pass_rt->w) x1 = pass_rt->w;
    if (y1 > pass_rt->h) y1 = pass_rt->h;
    if (x1 > x0 && y1 > y0) {
        wgpuRenderPassEncoderSetScissorRect(pass, x0, y0, x1 - x0, y1 - y0);
        wgpuRenderPassEncoderDraw(pass, 3, 1, 0, 0);
    }
    wgpuRenderPassEncoderSetScissorRect(pass, 0, 0, pass_rt->w, pass_rt->h);
    pass_draws++;
}
static void do_draw(const uint32_t *h) {
    if (!h[D_RT] || !res[h[D_RT]].tex || res[h[D_RT]].depth) { skipped++; return; }
    Res *rt = &res[h[D_RT]], *ds = h[D_DS] && res[h[D_DS]].tex ? &res[h[D_DS]] : NULL;
    WGPURenderPipeline p = pipeline(h, ds != NULL);
    if (!p) { skipped++; return; }
    uint32_t mask = shaders[h[D_PS]].tex_mask & 15;
    for (int k = 0; k < GPU_STAGES; k++) if (mask >> k & 1) {
        uint32_t id = h[D_TEX + D_TEXN * k + T_ID];
        if (id && res[id].tex) { res[id].used = enc_n; if (res[id].has_clear) settle(&res[id]); }
    }
    if (!pass || rt != pass_rt || ds != pass_ds) open_pass(rt, ds);
    if (p != cur_pipe) { wgpuRenderPassEncoderSetPipeline(pass, p); cur_pipe = p; }
    if (!vp_valid || memcmp(vp, h + D_VP, sizeof vp)) {
        float zmin, zmax; memcpy(&zmin, &h[D_VP + 4], 4); memcpy(&zmax, &h[D_VP + 5], 4);
        wgpuRenderPassEncoderSetViewport(pass, (float)h[D_VP], (float)h[D_VP + 1], (float)h[D_VP + 2], (float)h[D_VP + 3], zmin, zmax);
        memcpy(vp, h + D_VP, sizeof vp); vp_valid = 1;
    }
    uint32_t uoff = h[D_UOFF];
    wgpuRenderPassEncoderSetBindGroup(pass, 0, ubind, 1, &uoff);
    WGPUBindGroup b = tex_bind(h, mask);
    if (b != cur_tex) { wgpuRenderPassEncoderSetBindGroup(pass, 1, b, 0, NULL); cur_tex = b; }
    if (h[D_VB_ID]) {
        Buf *rb = &bufs[h[D_VB_ID]];
        if (!rb->buf) { skipped++; return; }
        rb->used = enc_n;
        if (cur_vb != rb->buf || cur_vb_off != 0 || cur_vb_sz != WGPU_WHOLE_SIZE) {
            wgpuRenderPassEncoderSetVertexBuffer(pass, 0, rb->buf, 0, WGPU_WHOLE_SIZE);
            cur_vb = rb->buf; cur_vb_off = 0; cur_vb_sz = WGPU_WHOLE_SIZE;
        }
    } else {
        uint64_t voff = h[D_VOFF], vsz = (uint64_t)h[D_NVERT] * h[D_STRIDE];
        if (cur_vb != vbuf || cur_vb_off != voff || cur_vb_sz != vsz) {
            wgpuRenderPassEncoderSetVertexBuffer(pass, 0, vbuf, voff, vsz);
            cur_vb = vbuf; cur_vb_off = voff; cur_vb_sz = vsz;
        }
    }
    uint32_t nidx = h[D_NIDX]; int32_t base = (int32_t)h[D_BASEVTX];
    if (nidx) {
        int fmt16 = h[D_IB_FMT] != 0;
        WGPUBuffer ib = ibuf;
        if (h[D_IB_ID]) {
            Buf *rb = &bufs[h[D_IB_ID]];
            if (!rb->buf) { skipped++; return; }
            rb->used = enc_n; ib = rb->buf;
        }
        if (cur_ib != ib || cur_ib_fmt != fmt16) {
            wgpuRenderPassEncoderSetIndexBuffer(pass, ib, fmt16 ? WGPUIndexFormat_Uint16 : WGPUIndexFormat_Uint32, 0, WGPU_WHOLE_SIZE);
            cur_ib = ib; cur_ib_fmt = fmt16;
        }
        wgpuRenderPassEncoderDrawIndexed(pass, nidx, 1, fmt16 ? h[D_IOFF] >> 1 : h[D_IOFF] >> 2, base, 0);
    } else wgpuRenderPassEncoderDraw(pass, h[D_NVERT], 1, (uint32_t)base, 0);
    pass_draws++; draws++;
}

static void grow(WGPUBuffer *b, uint64_t *cap, uint64_t need, WGPUBufferUsage usage) {
    if (*b && need <= *cap) return;
    uint64_t c = *cap * 2 > need ? *cap * 2 : need;
    if (c < (1u << 20)) c = 1u << 20;
    if (*b) wgpuBufferRelease(*b);
    *b = buffer(c, usage | WGPUBufferUsage_CopyDst);
    *cap = c;
}
static void upload(const uint8_t *vtx, uint32_t nvtx, const uint8_t *idx, uint32_t nidx, const uint8_t *uni, uint32_t nuni) {
    nvtx = (nvtx + 3) & ~3u; nidx = (nidx + 3) & ~3u;
    WGPUBuffer old_u = ubuf;
    grow(&vbuf, &vcap, nvtx, WGPUBufferUsage_Vertex);
    grow(&ibuf, &icap, nidx + 4, WGPUBufferUsage_Index);
    grow(&ubuf, &ucap, nuni + GPU_USTEP, WGPUBufferUsage_Uniform);
    if (ubuf != old_u || !ubind) {
        if (ubind) wgpuBindGroupRelease(ubind);
        WGPUBindGroupEntry e = WGPU_BIND_GROUP_ENTRY_INIT;
        e.binding = 0; e.buffer = ubuf; e.size = GPU_USTEP;
        WGPUBindGroupDescriptor d = WGPU_BIND_GROUP_DESCRIPTOR_INIT;
        d.layout = draw_bgl; d.entryCount = 1; d.entries = &e;
        ubind = wgpuDeviceCreateBindGroup(dev, &d);
    }
    if (nvtx) wgpuQueueWriteBuffer(queue, vbuf, 0, vtx, nvtx);
    if (nidx) wgpuQueueWriteBuffer(queue, ibuf, 0, idx, nidx);
    if (nuni) wgpuQueueWriteBuffer(queue, ubuf, 0, uni, nuni);
}

static void free_res(uint32_t id) {
    Res *t = &res[id];
    if (t->tex) {
        if (t->used == enc_n || t == pass_rt || t == pass_ds) flush_enc();
        if (t->screen_bg) wgpuBindGroupRelease(t->screen_bg);
        wgpuTextureViewRelease(t->view);
        wgpuTextureDestroy(t->tex);
        wgpuTextureRelease(t->tex);
    }
    memset(t, 0, sizeof *t);
    tcache_forget(id);
}
static void free_buf(uint32_t id) {
    Buf *b = &bufs[id];
    if (!b->buf) return;
    if (b->used == enc_n || cur_vb == b->buf || cur_ib == b->buf) flush_enc();
    wgpuBufferDestroy(b->buf);
    wgpuBufferRelease(b->buf);
    memset(b, 0, sizeof *b);
}

static int map_done;
static void on_map(WGPUMapAsyncStatus s, WGPUStringView m, void *u1, void *u2) { (void)m; (void)u1; (void)u2; map_done = s == WGPUMapAsyncStatus_Success ? 1 : -1; }
// A color target or texture level to tight BGRA8 rows (GPU_READ, and the oracle shots).
static void readback(Res *t, uint32_t level, uint32_t w, uint32_t h, uint8_t *dst) {
    if (t->has_clear) settle(t);
    end_pass();
    uint32_t row = (4 * w + 255) & ~255u;
    WGPUBuffer b = buffer((uint64_t)row * h, WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst);
    ensure_enc();
    WGPUTexelCopyTextureInfo src = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT;
    src.texture = t->tex; src.mipLevel = level;
    WGPUTexelCopyBufferInfo bi = WGPU_TEXEL_COPY_BUFFER_INFO_INIT;
    bi.buffer = b; bi.layout.bytesPerRow = row; bi.layout.rowsPerImage = h;
    WGPUExtent3D sz = {w, h, 1};
    wgpuCommandEncoderCopyTextureToBuffer(enc, &src, &bi, &sz);
    flush_enc();
    WGPUBufferMapCallbackInfo mc = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
    mc.mode = WGPUCallbackMode_AllowProcessEvents; mc.callback = on_map;
    map_done = 0;
    wgpuBufferMapAsync(b, WGPUMapMode_Read, 0, (size_t)row * h, mc);
    while (!map_done) { wgpuDevicePoll(dev, 1, NULL); wgpuInstanceProcessEvents(inst); }
    if (map_done > 0) {
        const uint8_t *p = wgpuBufferGetConstMappedRange(b, 0, (size_t)row * h);
        for (uint32_t y = 0; y < h; y++) memcpy(dst + (size_t)y * 4 * w, p + (size_t)y * row, 4u * w);
        wgpuBufferUnmap(b);
    } else fprintf(stderr, "gpuw: readback failed\n");
    wgpuBufferDestroy(b);
    wgpuBufferRelease(b);
}

// web/gpu.js's screen pass: the game frame letterboxed into a w x h target, through the gamma LUT and the desktop polish.
static void screen_pass(Res *rt, WGPUTextureView view, uint32_t tw, uint32_t th) {
    uint32_t w = rt->w, h = rt->h;
    float s = (float)tw / w < (float)th / h ? (float)tw / w : (float)th / h;
    float box[4] = {(tw - w * s) / 2, (th - h * s) / 2, w * s, h * s};
    wgpuQueueWriteBuffer(queue, screen_ubuf, 0, box, sizeof box);
    if (!rt->screen_bg) {
        WGPUBindGroupEntry e[4];
        for (int k = 0; k < 4; k++) { e[k] = (WGPUBindGroupEntry)WGPU_BIND_GROUP_ENTRY_INIT; e[k].binding = (uint32_t)k; }
        e[0].textureView = rt->view; e[1].textureView = lut_view; e[2].sampler = screen_smp; e[3].buffer = screen_ubuf; e[3].size = 16;
        WGPUBindGroupDescriptor d = WGPU_BIND_GROUP_DESCRIPTOR_INIT;
        d.layout = wgpuRenderPipelineGetBindGroupLayout(screen_pipe, 0); d.entryCount = 4; d.entries = e;
        rt->screen_bg = wgpuDeviceCreateBindGroup(dev, &d);
        wgpuBindGroupLayoutRelease(d.layout);
    }
    ensure_enc();
    WGPURenderPassColorAttachment ca = WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
    ca.view = view; ca.loadOp = WGPULoadOp_Clear; ca.storeOp = WGPUStoreOp_Store; ca.clearValue = (WGPUColor){0, 0, 0, 1};
    WGPURenderPassDescriptor pd = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
    pd.colorAttachmentCount = 1; pd.colorAttachments = &ca;
    WGPURenderPassEncoder sp = wgpuCommandEncoderBeginRenderPass(enc, &pd);
    wgpuRenderPassEncoderSetPipeline(sp, screen_pipe);
    wgpuRenderPassEncoderSetBindGroup(sp, 0, rt->screen_bg, 0, NULL);
    wgpuRenderPassEncoderSetViewport(sp, box[0], box[1], box[2], box[3], 0, 1);
    wgpuRenderPassEncoderDraw(sp, 3, 1, 0, 0);
    wgpuRenderPassEncoderEnd(sp);
    wgpuRenderPassEncoderRelease(sp);
    flush_enc();
}
static double now_ms(void) { struct timespec ts; clock_gettime(CLOCK_MONOTONIC, &ts); return ts.tv_sec * 1e3 + ts.tv_nsec / 1e6; }
static void present(const uint32_t *a) {
    Res *rt = &res[a[0]];
    uint32_t w = a[1], h = a[2];
    if (!rt->tex) return;
    if (rt->has_clear) settle(rt);
    end_pass();
    // RN_SHOT_FRAMES=a-b with --shot: this backend's frame as <shot>.<frame>.wgpu.png (the CPU writes <shot>.<frame>.png).
    static int lo = -1, hi = -1;
    if (lo == -1) { const char *e = getenv("RN_SHOT_FRAMES"); lo = -2; if (e && sscanf(e, "%d-%d", &lo, &hi) != 2) lo = -2; }
    if (gpu_shot_path() && (int)frames >= lo && (int)frames <= hi) {
        uint32_t *px = malloc(4u * w * h);
        readback(rt, 0, w, h, (uint8_t *)px);
        char path[600];
        snprintf(path, sizeof path, "%s.%u.wgpu.png", gpu_shot_path(), frames);
        gpu_png(path, px, w, h);
        free(px);
        if (screen_pipe && !surface) {      // RN_GPU_SCREEN_SHOT=1: the same frame after the screen pass, 1280x960, <shot>.<frame>.screen.png
            Res o = {0};
            o.w = 1280; o.h = 960;
            o.tex = texture(1280, 960, 1, COLOR, WGPUTextureUsage_RenderAttachment | WGPUTextureUsage_CopySrc);
            o.view = wgpuTextureCreateView(o.tex, NULL);
            screen_pass(rt, o.view, 1280, 960);
            uint32_t *sp = malloc(4u * 1280 * 960);
            readback(&o, 0, 1280, 960, (uint8_t *)sp);
            snprintf(path, sizeof path, "%s.%u.screen.png", gpu_shot_path(), frames);
            gpu_png(path, sp, 1280, 960);
            free(sp);
            wgpuTextureViewRelease(o.view); wgpuTextureDestroy(o.tex); wgpuTextureRelease(o.tex);
        }
    }
    if (surface) {
        uint32_t pw = rn_win_pw, ph = rn_win_ph;
        if (pw && ph && (pw != surf_w || ph != surf_h)) configure_surface(pw, ph);
        WGPUSurfaceTexture st = WGPU_SURFACE_TEXTURE_INIT;
        wgpuSurfaceGetCurrentTexture(surface, &st);
        if (st.status == WGPUSurfaceGetCurrentTextureStatus_Outdated || st.status == WGPUSurfaceGetCurrentTextureStatus_Lost) {
            if (st.texture) wgpuTextureRelease(st.texture);
            configure_surface(surf_w, surf_h);
            wgpuSurfaceGetCurrentTexture(surface, &st);
        }
        if (st.status == WGPUSurfaceGetCurrentTextureStatus_SuccessOptimal || st.status == WGPUSurfaceGetCurrentTextureStatus_SuccessSuboptimal) {
            WGPUTextureView view = wgpuTextureCreateView(st.texture, NULL);
            screen_pass(rt, view, surf_w, surf_h);
            wgpuSurfacePresent(surface);
            wgpuTextureViewRelease(view);
        }
        else { if (nopresent++ < 3) fprintf(stderr, "gpuw: surface texture status %d\n", (int)st.status); flush_enc(); }
        if (st.texture) wgpuTextureRelease(st.texture);
    } else flush_enc();
    // RN_GPU_SYNC=1: wait for the GPU at every present (honest frame times for off-screen runs; no CPU/GPU overlap).
    static int sync = -1;
    if (sync < 0) { const char *e = getenv("RN_GPU_SYNC"); sync = e && strcmp(e, "0"); }
    if (sync) wgpuDevicePoll(dev, 1, NULL);
    // Frame time over the last 100 presents.
    static double t_last; double t = now_ms();
    if (frames < 3 || frames % 100 == 0) {
        fprintf(stderr, "gpuw: frame %u: %u draws, %u skipped, %u pipelines, %u not shown, %.2f ms/frame\n", frames, draws, skipped, npipes, nopresent, t_last ? (t - t_last) / 100 : 0);
        if (frames % 100 == 0) t_last = t;
    }
    frames++; draws = 0; skipped = 0;
}

// One packet, in order (web/gpu.js run()).
void gpuw_packet(const uint32_t *w, uint32_t n, const uint8_t *vtx, uint32_t nvtx, const uint8_t *idx, uint32_t nidx,
                 const uint8_t *uni, uint32_t nuni, const uint8_t *blob) {
    if (!dev) init();
    upload(vtx, nvtx, idx, nidx, uni, nuni);
    for (uint32_t i = 0; i < n;) {
        uint32_t op = w[i] & 0xff, len = w[i] >> 8;
        const uint32_t *a = w + i + 1;
        i += 1 + len;
        switch (op) {
        case GPU_DRAW: do_draw(a); break;
        case GPU_CLEAR: do_clear(a); break;
        case GPU_SHADER: {
            Shader *s = &shaders[a[0]];
            free(s->code);
            if (s->mod) wgpuShaderModuleRelease(s->mod);
            for (int k = 0; k < 4; k++) if (s->swz[k]) wgpuShaderModuleRelease(s->swz[k]);
            memset(s, 0, sizeof *s);
            uint32_t ntok = a[2], m = a[3];
            s->code = malloc(m + 1);
            memcpy(s->code, (const uint8_t *)(a + 21 + ntok), m);
            s->code[m] = 0;
            memcpy(s->inputs, a + 4, sizeof s->inputs);
            s->tex_mask = a[20];
            s->gen = gen_counter++;
            break;
        }
        case GPU_DECL: {
            Decl *d = &decls[a[0]];
            free(d->el);
            d->n = a[1];
            d->el = malloc(8u * a[1] + 4);
            memcpy(d->el, a + 2, 8u * a[1]);
            d->gen = gen_counter++;
            break;
        }
        case GPU_TEXTURE: case GPU_TARGET: {
            free_res(a[0]);
            Res *t = &res[a[0]];
            t->w = a[1]; t->h = a[2];
            if (op == GPU_TEXTURE)
                t->tex = texture(a[1], a[2], a[3], COLOR, WGPUTextureUsage_TextureBinding | WGPUTextureUsage_CopyDst | WGPUTextureUsage_CopySrc);
            else if (a[3]) { t->depth = 1; t->tex = texture(a[1], a[2], 1, DEPTH, WGPUTextureUsage_RenderAttachment); }
            else t->tex = texture(a[1], a[2], 1, COLOR, WGPUTextureUsage_RenderAttachment | WGPUTextureUsage_TextureBinding | WGPUTextureUsage_CopySrc);
            t->view = wgpuTextureCreateView(t->tex, NULL);
            break;
        }
        case GPU_TEXDATA: {
            Res *t = &res[a[0]];
            if (!t->tex) { complain("data for texture %u%u", a[0], 0); break; }
            if (t->used == enc_n) flush_enc();
            write_tex(t->tex, a[1], blob + a[4], a[2], a[3]);
            break;
        }
        case GPU_FREE: free_res(a[0]); break;
        case GPU_BUF: {
            free_buf(a[0]);
            uint32_t sz = (a[1] + 3) & ~3u;
            if (sz < 4) sz = 4;
            bufs[a[0]].buf = buffer(sz, (a[2] ? WGPUBufferUsage_Index : WGPUBufferUsage_Vertex) | WGPUBufferUsage_CopyDst);
            bufs[a[0]].size = sz;
            break;
        }
        case GPU_BUFDATA: {
            Buf *b = &bufs[a[0]];
            if (!b->buf) { complain("data for buffer %u%u", a[0], 0); break; }
            if (b->used == enc_n) flush_enc();
            if (a[1] + a[2] <= b->size) wgpuQueueWriteBuffer(queue, b->buf, a[1], blob + a[3], a[2]);
            break;
        }
        case GPU_FREE_BUF: free_buf(a[0]); break;
        case GPU_GAMMA: {
            const uint16_t *r = (const uint16_t *)(blob + a[0]);
            for (int k = 0; k < 256; k++) for (int c = 0; c < 3; c++) lut_data[4 * k + c] = (uint8_t)(r[256 * c + k] >> 8);
            write_tex(lut, 0, lut_data, 256, 1);
            break;
        }
        case GPU_READ: {
            Res *t = &res[a[0]];
            if (t->tex && !t->depth) readback(t, a[1], a[2], a[3], (uint8_t *)(uintptr_t)((uint64_t)a[5] << 32 | a[4]));
            break;
        }
        case GPU_PRESENT: present(a); break;
        default: fprintf(stderr, "STOP gpuw: unknown command %u\n", op); exit(1);
        }
    }
    flush_enc();
    wgpuDevicePoll(dev, 0, NULL);
}
#endif
