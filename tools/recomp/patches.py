"""PATCH table (AGENTS.md contract 3): every change to game code or data, in one place.

The lifter, the difftest and the loader (build/gen/table.c -> host/main.c) all see the patched images.
Each entry checks the original bytes first; a mismatch stops the build. Addresses are guest addresses
(census/images.json: the rebased DLL bases).
"""
import os

PATCHES = [
    # BRIDGE: the startup dialog's capture of the selected mode's 32-bit texture support, exe 0x408020 -> 0x404590
    # (byte 0x8a6307 = mode item +0x10 = P_DisplayMode::supports32BitTextures, e2mfc 0x1012f8b0). host/win32.c skips the
    # dialog (-skipstartup), so the byte stays 0 and 0x4043c0 turns "Texture Color Depth" 32-bit into 16-bit. The driver
    # builds every mode of our adapter with that flag set (P_DisplayMode ctor e2mfc 0x1012f100, param 8 = 1 at runtime).
    {"addr": 0x8a6307, "old": "00", "new": "01", "when": lambda: True},
]

# Menu keyboard on the left hand (rea/map/input.md 4). Every menu already has a keyboard: the menu container FUN_006354e0
# (called per typed key by the menu mode update 0x6313e0 and the item OnKey slot 0x20 first) switches on the VK through the byte
# table 0x635680 (index vk-8) into 0x63565c: 0 Esc/Backspace = back, 1 Enter = select, 2/4 Left/Right = item adjust (sliders,
# options), 3/5 Up/Down = focus move, 6 Delete, 7 F9, 8 = ignore. Only the arrow keys were wired, so the table gets the letters:
# W/S = Up/Down, A/D = Left/Right, Space = Enter, Q = Esc. An item that is capturing a key (X_MenuInputConfig 0x6382f0) or editing
# text (X_MenuInputField 0x637820) consumes the key first, so the controls screen can still bind W/A/S/D/Space/Q.
# The key rebind capture 0x4cd5c0 waits until Enter, NumEnter and mouse button 0 are released before it takes the next key
# (else the key that selected the item would bind itself). Space is a select key now, so the NumEnter check (DIK 0x9c, two
# sites) watches Space (DIK 0x39) instead; E is not a select key for that reason.
PATCHES += [
    {"addr": 0x635680 + vk - 8, "old": "08", "new": f"{idx:02x}", "when": lambda: True}
    for vk, idx in ((0x20, 1), (0x41, 2), (0x44, 4), (0x51, 0), (0x53, 5), (0x57, 3))
] + [
    {"addr": a, "old": "9c", "new": "39", "when": lambda: True} for a in (0x4cd61e, 0x4cd66d)
]
# Speed: loadJPG 0x10204200 clears each new image to (0, 0, 0, 0xff) with four byte stores per pixel (loop 0x1020437f, Ghidra and
# capstone agree), ~5% of the JPEG load phase. The same bytes as one dword store per pixel: mov dword [ecx-1], 0xff000000;
# add ecx, 4; dec edx; jne; then nops up to the original jmp 0x10204391. Registers and flags at the exit match (ecx past the end,
# edx 0, ZF 1). The function has setjmp/SEH, so a HOST_FUNCS entry cannot take it.
PATCHES += [
    {"addr": 0x1020437f, "old": "88410188018841ffc64102ff83c1044a75ee",
     "new": "c741ff000000ff" "83c104" "4a" "75f3" "9090909090", "when": lambda: True},
]

# Boot stall: rlmfc R_System::processorSpeedTest 0x10025450 spins on getAppAge (QueryPerformanceCounter) until 0.5 s pass
# (fadd qword [0x1002b048] at 0x10025497, the only reference; Ghidra rea/c/rlmfc.dll/10025450.c and capstone agree), so that
# determineProcessorSpeed 0x10025500 divides the R_Profile rdtsc cycles of that window by its length. Both clocks are the host's
# monotonic clock here (rn_rdtsc = 3.2 GHz, host/dispatch.c), so the ratio is the same over 10 ms: 0.49 s of the boot to the menu
# (CPU profile 2026-12-07). The exe primes it once at startup (0x40a4c0) and drops the return value.
PATCHES += [
    {"addr": 0x1002b048, "old": "000000000000e03f", "new": "7b14ae47e17a843f", "when": lambda: True},   # 0.5 -> 0.01 (double)
]

# Dead R_Profile SEH frames (rlmfc.dll 0x10019ff0 ctor / 0x1001a080 dtor): both construct an MSVC SEH frame (fs:[0])
# before checking byte [0x1003e214] (always 0 unless -profile is passed) and returning immediately (ctor: mov eax, ecx; ret 4;
# dtor: ret). Kills 162+ dead SEH frames per frame. Opt out with RN_GUEST_PROFILE=1.
PATCHES += [
    {"addr": 0x10019ff0, "old": "6aff68988f0210", "new": "8bc1c204009090", "when": lambda: os.environ.get("RN_GUEST_PROFILE") in (None, "", "0")},
    {"addr": 0x1001a080, "old": "55", "new": "c3", "when": lambda: os.environ.get("RN_GUEST_PROFILE") in (None, "", "0")},
]

# HW-T&L Indexed Skinning Paradox (e2_d3d8_driver_mfc.dll 0x10414da6 inside FUN_10414ca0):
# When P_D3DSkinMesh::process (0x1041b290) passes *useD3DSkinning=1, FUN_10414ca0 checks caps->hwTnL (byte [caps+5]) and
# zeroes *useD3DSkinning (`c6 45 00 00` = `mov byte ptr [ebp], 0`), forcing x87 CPU skinning (0x1041b690) + dynamic VB upload
# every frame. NOPing 0x10414da6 keeps *useD3DSkinning=1 so P_D3DSkinMesh uploads ONE static FVF_XYZB*|LASTBETA_UBYTE4 VB
# and draws via D3DRS_INDEXEDVERTEXBLENDENABLE + D3DTS_WORLDMATRIX(0..N-1) (host/d3d8.c + host/ffp.c). Opt out with RN_HW_SKIN=0.
PATCHES += [
    {"addr": 0x10414da6, "old": "c6450000", "new": "90909090", "when": lambda: os.environ.get("RN_HW_SKIN") not in ("0",)},
]


# Host functions that answer a guest entry (tools/recomp/lift.py emits `if (host(c)) return;` at the entry; host/fast.c).
# Each returns 0 for any case it does not cover, so the lifted original still runs there.
HOST_FUNCS = {
    # D3DX same-size format convert, driver FUN_1043a907 (under FUN_1043be51): loads each row to floats (0x10440268) and
    # stores it (0x1043f137) per pixel. Every level 0 upload of a 32-bit image to an X8R8G8B8 texture comes here (35% of
    # the level load, RN_PROF). The float round trip gives back the same bytes, so a mask is exact (RN_FASTCHECK).
    0x1043a907: "rn_d3dx_convert",
    # msvcrt _ftol: truncates ST0 to edx:eax, saving and restoring the FPU control word in lifted memory operations.
    0x10801f14: "rn_ftol",
    # libjpeg 6a inside grphmfc (every level texture is a JPG). Float IDCT on software x87 with a _ftol call per sample: 40% of
    # the load. Same arithmetic and rounding in host C (host/fast.c), the color convert and the row copy too. RN_FASTCHECK compares.
    # libjpeg decompress_onepass 0x1020a080 (jdcoefct): the host runs the lifted body and lets a helper thread do its IDCTs; nothing in the
    # function reads their output rows, and it waits for the helper before it returns (13% of the load off the game thread).
    0x1020a080: "rn_jpeg_onepass",
    0x10210920: "rn_jpeg_idct",
    0x1020d570: "rn_jpeg_ycc",
    # Comic pages are 4:2:2 JPEGs: native triangle-filter chroma expansion, same edge pixels and alternating rounding.
    # Ghidra jinit_upsampler 0x1020cbc0 selects it; capstone 0x1020d0f0..0x1020d1b3 and Unicorn byte comparison agree.
    0x1020d0f0: "rn_jpeg_h2v1",
    0x102045e0: "rn_jpeg_row",
    # libjpeg jzero_far 0x10209780 (jutils): rep stosd + rep stosb of zero, per MCU from decompress_onepass. Lifted, one checked store
    # per dword: 3% of the level load (CPU profile 2026-12-07). Capstone 0x10209780..0x10209794 and Ghidra agree; RN_FASTCHECK compares.
    0x10209780: "rn_jzero_far",
    # RN_SPEEDLOG only: rlmfc R_System::determineProcessorSpeed (once, from getProcessorSpeed 0x100269d0) runs with the original
    # 0.5 s window and the patched one (0x1002b048 above) and logs both results; without the switch the lifted body runs.
    0x10025500: "rn_speed_log",
    # libjpeg decode_mcu (sequential Huffman, jdhuff) 0x1020b370: the next biggest sampled body of the JPEG phase after the IDCT. The
    # host decodes a whole MCU from bytes already in the source buffer and falls back to the lifted body for restarts, markers,
    # an empty buffer or a bad code. RN_FASTCHECK compares blocks, entropy state and source fields with the lifted run.
    0x1020b370: "rn_jpeg_huff",
    # G_Image::copyWithScale: the quicksave (F5) thumbnail, screen image -> small image, one areaSample (bilinear taps, x87 and
    # _ftol) per pixel. The lifted body stalls the game ~210 ms (RN_SAMPLE, rea/map/render.md). Same arithmetic in host C; the
    # globals 0x102169b0..0x102169e0 are written too. RN_FASTCHECK compares the image and the globals with the lifted body.
    0x10203be0: "rn_copy_with_scale",
    # e2mfc P_Map alpha from a grey map, caller FUN_10120370 (one x87 mul-add chain and a control-word switch per pixel, 10% of the load).
    0x10120e20: "rn_grey_alpha",
    # e2mfc 16x16 fixed-point bilinear scale (4 x87 fmul + fistp per pixel, 12% of the load). Only after its first-time guards.
    0x10120ee0: "rn_bilinear_scale",
    # grphmfc G_Image pixel buffer: operator new(count*4) + a per-pixel 00 00 00 ff fill loop (9% of the load).
    0x10203d20: "rn_new_pixels",
    # rlmfc R_Memory::copy: a forward byte copy by 32-byte MMX/x87/dword blocks, called for each JPEG source buffer
    0x10016730: "rn_memory_copy",
    # exe X_LevelDBImportMaterial import: upload and free each map right after it is decoded, not after all of them
    # (peak guest heap 1.25 GB in part0_level1 with the install's 4096x2048 maps). Changes the order of the uploads only.
    0x5dc360: "rn_ldb_import",
    # First-frame phase counters (host/host.h BP_*): time inside G_Image load-by-name and P_Map::buildDeviceTexture, bodies unchanged.
    0x10202800: "rn_bp_image",
    0x10120370: "rn_bp_build",
    # JPEG textures as coefficients (host/jtex.c, RN_JTEX=1 only; 0 and the lifted body otherwise): G_Image::loadBuffer, its copy constructor,
    # the driver's texture fill 0x1042e7c0 (lifted entry: its thunk 0x104014d8).
    0x10202db0: "rn_jtex_load",
    0x10202c60: "rn_jtex_copy",
    0x104014d8: "rn_jtex_fill",
    # exe collider query: all collidable objects of the rooms in reach, sorted along the movement (std::sort of 56-byte records), several
    # times per character and frame. host/fast.c sorts keys and writes each record once.
    0x649300: "rn_near_objects",
    # e2mfc P_Map::destruct -> releaseDeviceTexture 0x101209a0 -> driver readback 0x1042db00: a GPU_READ + pixel convert into an
    # image destruct frees next (41-59 ms on comic -> game). Skipped for that caller only (host/fast.c rn_map_readback).
    # The vtable slot holds the incremental-link thunk 0x10401b59 (jmp 0x1042db00), the lifted entry that holds the body.
    0x10401b59: "rn_map_readback",
    # msvcrt longjmp: a non-local return with no RtlUnwind, so it must set the state a catch continuation runs under.
    0x1081e40e: "rn_longjmp",
    # exe X_MenuMode::onKey: F1 opens the Cheats page (menu.txt id 6, tools/ras.py), every other key runs the original (host/cheats.c).
    0x42c020: "rn_cheats_key",
    # exe MaxPayne_MenuMode virtuals (Ghidra + capstone verified): custom Co-op & Cheats menu items (100..225) and toggles (10..29).
    # Each returns 0 for retail IDs so the lifted original runs verbatim (host/cheats.c).
    0x42a500: "rn_menu_item_select",    # slot 21, thiscall(id), ret 4: retail handles 2..6
    0x42a740: "rn_menu_item_enabled",   # slot 22, thiscall(id), ret 4: retail handles 5..10
    0x42b700: "rn_menu_set_toggle",     # slot 30, thiscall(id, val), ret 8: retail handles 1..8
    0x42b7b0: "rn_menu_get_toggle",     # slot 31, thiscall(id), ret 4: retail handles 1..8
    0x42bba0: "rn_menu_submenu_enabled",# slot 37, thiscall(id), ret 4: retail handles 0..5 (greys Open Games id 21 while in room)
    # exe X_Character sweep against another character (Ghidra + capstone), thiscall, ret 0x18: co-op's two heroes skip it.
    0x694ef0: "coop_hero_sweep",
    # exe X_Character::collectContacts character-collider dispatch (Ghidra + objdump), thiscall, ret 0x10:
    # skip only the P1/P2 manifold contact; without it the later contact solver pushes the heroes apart.
    0x695490: "coop_hero_contact",
    # exe R_Matrix4x3::operator* (__fastcall ecx=dst, edx=lhs, [esp+4]=rhs, ret 4; capstone 0x4f84f0..0x4f8854):
    # replaces SEH + 10 ctor calls + redundant copies + software x87 with exact native C (RN_FASTCHECK compares).
    0x4f84f0: "rn_mat4x3_mul",
    # Wave-2 RE hooks (pefile + capstone verified against build/img/):
    # e2_d3d8_driver_mfc.dll D3DXFilterTexture (called from 0x1042ea6a; stdcall ret 0x10): native 2x2 SWAR box-filter mipgen
    # in host/d3d8.c (skips ~2,650 guest mip LockRect/UnlockRect + lifted x87 float loops during level load).
    0x10433ec5: "rn_d3dx_filter_texture",
    # sndmfc.dll dirty-all sound loop (called from S_Listener update 0x103034a0; thiscall plain ret): skips walking all
    # active sounds when the listener's 48B orientation + 12B position ([ecx+0x111..+0x14d]) did not change.
    0x10303fc0: "rn_snd_dirty_all",
    # grphmfc.dll G_Color::G_Color(const G_FColor&) (thiscall ret 4): replaces 4x fnstcw/fldcw truncation with native C.
    0x10201410: "rn_g_color_from_fcolor",
    # exe X_Character::updateShadows (__thiscall ecx=X_Character*, 0 stack args, ret; capstone 0x68ba90..0x68c536):
    # skips rebuilding the 6-plane Sutherland-Hodgman shadow mesh (0x6dacc0) when a character moved < 1 mm with unchanged pose/room.
    0x68ba90: "rn_update_shadows",
}


# Lifted entries the frontend cannot see, walked from here as roots (frontend.py).
# Driver: the returns of _setjmp3 that a longjmp comes back to. The driver alone imports longjmp
# (D3DX JPEG 0x1043c6cd, PNG 0x1043d09e and 0x10444934 in its image decoders, tried in turn by FUN_1043d885). grphmfc's error
# exit 0x102044f0 throws a C++ exception, so loadJPG's setjmp return 0x10204263 is never jumped to.
# msvcrt: the first and last handler of the math records sinh 0x1083aeaa, cosh 0x1083aeca, tanh 0x1083aeea, exp 0x1083af2e.
# The records are unaligned and these values appear once each, so the frontend's packed-table rule misses them; every regular
# argument went to "no lifted function". Only MSVCP60 imports one of them (exp); the exe imports none.
LIFT_SEEDS = {"e2_d3d8_driver_mfc.dll": (0x1043c6d2, 0x1043d0a3, 0x10444939),
              "msvcrt.dll": (0x1082c5b2, 0x1082c62a, 0x1082c60f, 0x1082c637, 0x1082c5d6, 0x1082c651, 0x1082c6b3, 0x1082c73b)}


# Host hooks that run before the instruction at an address, registers saved and reloaded around them. host/widescreen.c.
MID_HOOKS = {
    0x40c020: "moment_top",             # one turn of the game's own loop (0x40bcf6: do frame while al): host/moment.c
    0x10114da5: "rn_ws_camera",         # e2mfc P_Camera::validate: wider tangents for the screen
    0x67a12d: "rn_ws_portal_first",     # getFirstSceneToRender: portal frustum as wide as the view
    0x67aeba: "rn_ws_portal_next",      # getSceneToRender: the same
    0x67a428: "rn_band_first",          # host/band.c (?mid=1): the first scene of the portal pass, cull for a band of turns
    0x678ae0: "rn_band_facing",         # ... a portal faces the camera?
    0x678f5c: "rn_band_edge",           # ... its polygon against one edge of the opening before
    0x6793ae: "rn_band_plane",          # ... and against that opening's plane
    0x67975d: "rn_band_add",            # ... a scene is added
    0x67afa2: "rn_band_view",           # getSceneToRender: the scene's rectangle
    0x67b1df: "rn_band_cull",           # ... the planes its objects are culled with
    0x10116574: "rn_band_prepare",      # e2mfc P_Camera::prepare, its end: the same planes when the renderer asks again
    0x10108594: "rn_ws_sprite",         # e2mfc P_Sprite::executeAlways: fades cover the wide screen
    # X_Character::setHealth entry/commit. Every successful character HP write passes 0x69625b;
    # the entry captures the requested (pre-clamp) HP so co-op can replicate lethal damage too.
    # X_Character::causeDamageFromHit entry/ret: who dealt the damage (arg3), so co-op replicates only hits the local player caused.
    0x695eb0: "coop_hit_begin",
    0x695fac: "coop_hit_end",
    0x695fb0: "coop_dmg_begin",
    0x69625b: "coop_dmg_commit",
    0x69627e: "coop_dmg_end",
}


def host_func(entry):
    return HOST_FUNCS.get(entry)


def active():
    return [p for p in PATCHES if p["when"]()]


def apply(img, base, size=None):
    """Patch a bytearray image mapped at base; patches of other images (outside base..base+size) are skipped."""
    for p in active():
        if size is not None and not base <= p["addr"] < base + size:
            continue
        o, old, new = p["addr"] - base, bytes.fromhex(p["old"]), bytes.fromhex(p["new"])
        if o >= len(img):   # .bss past the raw data: zero by the PE format; the loader writes it in guest memory
            if old.strip(b"\0"): raise SystemExit(f"PATCH {p['addr']:#x}: .bss starts as zero")
            continue
        if len(old) != len(new) or bytes(img[o:o + len(old)]) != old:
            raise SystemExit(f"PATCH {p['addr']:#x}: original bytes do not match")
        img[o:o + len(new)] = new


def c_table():
    """C arrays the loader applies to guest memory after it maps the sections."""
    ps = active()   # a trailing 0 keeps the arrays non-empty
    return (f"const uint32_t rn_patch_count = {len(ps)};\n"
            "const uint32_t rn_patch_addr[] = {" + "".join(f"0x{p['addr']:x}," for p in ps) + "0};\n"
            "const char *const rn_patch_hex[] = {" + "".join(f'"{p["new"]}",' for p in ps) + "0};\n")
