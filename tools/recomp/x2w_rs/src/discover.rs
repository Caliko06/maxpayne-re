//! Fast Rust PE32 function discoverer (`x2w_rs discover --exe PE --out funcs.tsv`).
//! Replaces 90-180s single-threaded Python Capstone scans with <0.5s native iced-x86 discovery
//! while rejecting .rdata ASCII-string false positives at discovery time.
use iced_x86::{Code, Decoder, DecoderError, DecoderOptions, FlowControl, Mnemonic as M, OpKind, Register};
use rustc_hash::{FxHashMap, FxHashSet};
use std::collections::VecDeque;
use std::fmt::Write as _;
use std::time::Instant;

fn u16a(b: &[u8], i: usize) -> u16 {
    if i + 2 <= b.len() { u16::from_le_bytes([b[i], b[i + 1]]) } else { 0 }
}
fn u32a(b: &[u8], i: usize) -> u32 {
    if i + 4 <= b.len() { u32::from_le_bytes([b[i], b[i + 1], b[i + 2], b[i + 3]]) } else { 0 }
}

fn is_bad_insn(ins: &iced_x86::Instruction, in_text: &impl Fn(u32) -> bool) -> bool {
    if ins.code() == Code::INVALID {
        return true;
    }
    let m = ins.mnemonic();
    if matches!(
        m,
        M::In | M::Out | M::Insb | M::Insw | M::Insd | M::Outsb | M::Outsw | M::Outsd
            | M::Cli | M::Sti | M::Hlt | M::Iret | M::Iretd | M::Iretq
            | M::Les | M::Lds | M::Lfs | M::Lgs | M::Lss
            | M::Aam | M::Aad | M::Das | M::Daa | M::Aaa | M::Aas
            | M::Into | M::Bound | M::Retf | M::Enter | M::Xlatb | M::Salc | M::Int1 | M::Arpl
            | M::Syscall | M::Sysenter | M::Sysexit | M::Sysret
            | M::Lgdt | M::Lidt | M::Lldt | M::Ltr | M::Sgdt | M::Sidt | M::Sldt | M::Str
            | M::Invd | M::Wbinvd | M::Invlpg | M::Rdmsr | M::Wrmsr | M::Rdpmc | M::Rsm
            | M::Verr | M::Verw | M::Lar | M::Lsl | M::Clts
    ) {
        return true;
    }
    // Reject far branches/calls and 16-bit push/pop of segment registers
    if matches!(ins.flow_control(), FlowControl::Call | FlowControl::UnconditionalBranch | FlowControl::ConditionalBranch) {
        if matches!(ins.op0_kind(), OpKind::FarBranch16 | OpKind::FarBranch32) {
            return true;
        }
        if matches!(ins.op0_kind(), OpKind::NearBranch16 | OpKind::NearBranch32) {
            let t = ins.near_branch32();
            if !in_text(t) {
                return true;
            }
        }
    }
    if matches!(m, M::Push | M::Pop) && ins.op_count() == 1 && ins.op0_kind() == OpKind::Register {
        if matches!(ins.op0_register(), Register::ES | Register::CS | Register::SS | Register::DS | Register::FS | Register::GS) {
            // `push fs` / `pop fs` rarely occurs in 32-bit user code except SEH; reject ES/CS/SS/DS/GS
            if ins.op0_register() != Register::FS {
                return true;
            }
        }
    }
    if ins.segment_prefix() != Register::None && ins.segment_prefix() != Register::FS {
        return true;
    }
    false
}

/// Validate a candidate code entry point by decoding up to 16 straight-line instructions.
fn looks_like_code(img: &[u8], base: u32, va: u32, in_text: &impl Fn(u32) -> bool) -> bool {
    if !in_text(va) {
        return false;
    }
    let off = (va - base) as usize;
    if off >= img.len() {
        return false;
    }
    // Reject obvious padding bytes at entry
    let b0 = img[off];
    if b0 == 0xcc || b0 == 0x00 {
        return false;
    }
    let end = (off + 256).min(img.len());
    let mut dec = Decoder::with_ip(32, &img[off..end], va as u64, DecoderOptions::NONE);
    let mut ins = iced_x86::Instruction::default();
    let mut n = 0;
    while dec.can_decode() && n < 16 {
        dec.decode_out(&mut ins);
        if ins.code() == Code::INVALID && dec.last_error() == DecoderError::NoMoreBytes {
            break;
        }
        if is_bad_insn(&ins, in_text) {
            return false;
        }
        n += 1;
        match ins.flow_control() {
            FlowControl::Return | FlowControl::UnconditionalBranch | FlowControl::IndirectBranch => {
                // Single-instruction stub like `ret`, `jmp rel32`, `jmp [iat]` is valid!
                return true;
            }
            FlowControl::Exception => return false,
            _ => {}
        }
    }
    n >= 3
}

fn _unused_placeholder() {}

pub fn run_discover(exe: &str, out_tsv: &str, extra_seeds: &[u32]) {
    let t0 = Instant::now();
    let data = std::fs::read(exe).expect("read exe");
    let pe = u32a(&data, 0x3c) as usize;
    assert_eq!(&data[pe..pe + 4], b"PE\0\0", "not a PE32 file");
    let nsec = u16a(&data, pe + 6) as usize;
    let optsz = u16a(&data, pe + 20) as usize;
    let opt = pe + 24;
    let entry_rva = u32a(&data, opt + 16);
    let base = u32a(&data, opt + 28);
    let al = u32a(&data, opt + 32);
    let size_hdr = u32a(&data, opt + 60) as usize;
    let ndirs = u32a(&data, opt + 92) as usize;
    let sec0 = opt + optsz;

    struct Sec { va: u32, vs: u32, rs: u32, rp: u32, ch: u32 }
    let secs: Vec<Sec> = (0..nsec)
        .map(|k| {
            let s = sec0 + 40 * k;
            Sec { vs: u32a(&data, s + 8), va: u32a(&data, s + 12), rs: u32a(&data, s + 16), rp: u32a(&data, s + 20), ch: u32a(&data, s + 36) }
        })
        .collect();

    let mut img: Vec<u8> = data[..size_hdr.min(data.len())].to_vec();
    let mut exec_ranges: Vec<(u32, u32)> = vec![];
    let mut data_ranges: Vec<(u32, u32)> = vec![];
    for s in &secs {
        let a = s.rp as usize;
        let b = (s.rp as usize + s.rs as usize).min(data.len());
        let raw = if a < data.len() { &data[a..b] } else { &[] };
        let va = s.va as usize;
        if img.len() < va + raw.len() {
            img.resize(va + raw.len(), 0);
        }
        img[va..va + raw.len()].copy_from_slice(raw);
        let alv = if al > 0 { (s.vs + al - 1) / al * al } else { s.vs };
        let hi = base + s.va + s.vs.max(s.rs.min(alv));
        if s.ch & 0x2000_0000 != 0 {
            exec_ranges.push((base + s.va, base + s.va + raw.len().min((hi - (base + s.va)) as usize) as u32));
        } else if !raw.is_empty() {
            data_ranges.push((base + s.va, base + s.va + raw.len() as u32));
        }
    }
    if exec_ranges.is_empty() {
        for s in &secs {
            if s.ch & 0x0000_0020 != 0 {
                let a = s.rp as usize;
                let b = (s.rp as usize + s.rs as usize).min(data.len());
                let raw_len = if a < data.len() { b - a } else { 0 };
                if raw_len > 0 {
                    exec_ranges.push((base + s.va, base + s.va + raw_len as u32));
                }
            }
        }
        if exec_ranges.is_empty() {
            // Unpacked / dumped binaries (e.g., MaxPayne.exe) can strip MEM_EXECUTE & CNT_CODE;
            // fall back to the section containing AddressOfEntryPoint.
            for s in &secs {
                let alv = if al > 0 { (s.vs + al - 1) / al * al } else { s.vs };
                let span = s.vs.max(s.rs.min(alv));
                if entry_rva >= s.va && entry_rva < s.va + span {
                    let a = s.rp as usize;
                    let b = (s.rp as usize + s.rs as usize).min(data.len());
                    let raw_len = if a < data.len() { b - a } else { 0 };
                    if raw_len > 0 {
                        exec_ranges.push((base + s.va, base + s.va + raw_len as u32));
                    }
                }
            }
        }
        data_ranges.retain(|r| !exec_ranges.contains(r));
    }
    let in_text = |va: u32| -> bool { exec_ranges.iter().any(|&(lo, hi)| lo <= va && va < hi) };
    let in_img = |va: u32| -> bool { va >= base && ((va - base) as usize) + 4 <= img.len() };

    // Map func_va -> source ("entry", "export", "call", "data", "prologue")
    let mut funcs: FxHashMap<u32, &'static str> = FxHashMap::default();
    let mut q: VecDeque<u32> = VecDeque::new();
    let mut visited_bb: FxHashSet<u32> = FxHashSet::default();

    let add_fn = |va: u32, src: &'static str, funcs: &mut FxHashMap<u32, &'static str>, q: &mut VecDeque<u32>| {
        if !in_text(va) {
            return;
        }
        let prio = |s: &str| match s { "entry" => 5, "export" => 4, "call" => 3, "data" => 2, _ => 1 };
        match funcs.get(&va) {
            Some(&old) => {
                if prio(src) > prio(old) {
                    funcs.insert(va, src);
                }
            }
            None => {
                funcs.insert(va, src);
                q.push_back(va);
            }
        }
    };

    // 1. Entry point + explicit extra_seeds (e.g. from wk-win32 heal)
    if entry_rva != 0 {
        add_fn(base + entry_rva, "entry", &mut funcs, &mut q);
    }
    for &va in extra_seeds {
        add_fn(va, "entry", &mut funcs, &mut q);
    }

    // 2. Exports (if any, e.g. DLLs or exported callbacks)
    if ndirs > 0 {
        let erva = u32a(&data, opt + 96) as usize;
        if erva != 0 && erva + 40 <= img.len() {
            let nfuncs = u32a(&img, erva + 20) as usize;
            let f_rva = u32a(&img, erva + 28) as usize;
            for k in 0..nfuncs.min(65536) {
                let rva = u32a(&img, f_rva + 4 * k);
                if rva != 0 && in_text(base + rva) {
                    add_fn(base + rva, "export", &mut funcs, &mut q);
                }
            }
        }
    }

    // 3. Validated aligned 4-byte code pointers in non-exec sections (vtables, callbacks, CRT tables)
    let mut rejected_data = 0usize;
    for &(dlo, dhi) in &data_ranges {
        let mut a = (dlo - base) as usize;
        let end = ((dhi - base) as usize).min(img.len());
        while a + 4 <= end {
            let v = u32a(&img, a);
            if in_text(v) {
                if looks_like_code(&img, base, v, &in_text) {
                    add_fn(v, "data", &mut funcs, &mut q);
                } else {
                    rejected_data += 1;
                }
            }
            a += 4;
        }
    }

    // Track instruction-interior bytes so pass 2 prologue scan never splits an already-decoded function.
    let mut covered = vec![false; img.len()];
    let mut ins = iced_x86::Instruction::default();
    let mut insns_decoded = 0usize;

    let walk = |q: &mut VecDeque<u32>,
                visited_bb: &mut FxHashSet<u32>,
                funcs: &mut FxHashMap<u32, &'static str>,
                covered: &mut [bool],
                ins: &mut iced_x86::Instruction,
                insns_decoded: &mut usize| {
        while let Some(bb_va) = q.pop_front() {
            if !in_text(bb_va) || !visited_bb.insert(bb_va) {
                continue;
            }
            let off = (bb_va - base) as usize;
            let sec_hi = exec_ranges.iter().find(|&&(lo, hi)| lo <= bb_va && bb_va < hi).map(|&(_, hi)| hi).unwrap_or(bb_va);
            let end = ((sec_hi - base) as usize).min(img.len());
            if off >= end {
                continue;
            }
            let mut dec = Decoder::with_ip(32, &img[off..end], bb_va as u64, DecoderOptions::NONE);
            while dec.can_decode() {
                let ip = dec.ip() as u32;
                if ip != bb_va && visited_bb.contains(&ip) {
                    break;
                }
                dec.decode_out(ins);
                *insns_decoded += 1;
                if is_bad_insn(ins, &in_text) {
                    break;
                }
                let ioff = (ip - base) as usize;
                let ilen = ins.len();
                for b in ioff..(ioff + ilen).min(covered.len()) {
                    covered[b] = true;
                }
                for k in 0..ins.op_count() {
                    if ins.op_kind(k) == OpKind::Immediate32 {
                        let imm = ins.immediate32();
                        if in_text(imm) && !funcs.contains_key(&imm) {
                            let toff = (imm - base) as usize;
                            let prev = if toff > 0 { img[toff - 1] } else { 0xcc };
                            let ok_boundary = toff < covered.len()
                                && (!covered[toff] || visited_bb.contains(&imm) || prev == 0xcc || prev == 0x90 || prev == 0xc3);
                            if ok_boundary && looks_like_code(&img, base, imm, &in_text) {
                                add_fn(imm, "data", funcs, q);
                            }
                        }
                    }
                }
                match ins.flow_control() {
                    FlowControl::Call => {
                        if matches!(ins.op0_kind(), OpKind::NearBranch32 | OpKind::NearBranch16) {
                            let t = ins.near_branch32();
                            if in_text(t) {
                                add_fn(t, "call", funcs, q);
                            }
                        }
                    }
                    FlowControl::ConditionalBranch => {
                        if matches!(ins.op0_kind(), OpKind::NearBranch32 | OpKind::NearBranch16) {
                            let t = ins.near_branch32();
                            if in_text(t) && !visited_bb.contains(&t) {
                                q.push_back(t);
                            }
                        }
                    }
                    FlowControl::UnconditionalBranch => {
                        if matches!(ins.op0_kind(), OpKind::NearBranch32 | OpKind::NearBranch16) {
                            let t = ins.near_branch32();
                            if in_text(t) && !visited_bb.contains(&t) {
                                q.push_back(t);
                            }
                        }
                        break;
                    }
                    FlowControl::IndirectBranch => {
                        if ins.op0_kind() == OpKind::Memory && ins.memory_index_scale() == 4 {
                            let tbl = ins.memory_displacement32();
                            if in_img(tbl) {
                                let mut toff = (tbl - base) as usize;
                                for _ in 0..512 {
                                    if toff + 4 > img.len() { break; }
                                    let tgt = u32a(&img, toff);
                                    if !in_text(tgt) { break; }
                                    if !visited_bb.contains(&tgt) {
                                        q.push_back(tgt);
                                    }
                                    toff += 4;
                                }
                            }
                        }
                        break;
                    }
                    FlowControl::Return | FlowControl::Exception => break,
                    _ => {}
                }
            }
        }
    };

    // Pass 1: Walk all entry, export, and validated data-pointer seeds (covers >95% of real code).
    walk(&mut q, &mut visited_bb, &mut funcs, &mut covered, &mut ins, &mut insns_decoded);

    // Pass 2: Scan ONLY uncovered bytes after real function-boundary padding (cc/90 run or ret+align) for prologues.
    for &(tlo, thi) in &exec_ranges {
        let s0 = (tlo - base) as usize;
        let s1 = ((thi - base) as usize).min(img.len());
        let mut p = s0;
        while p + 3 < s1 {
            if !covered[p] && p >= 2 {
                let p1 = img[p - 1];
                let p2 = img[p - 2];
                let strong_pad = (p1 == 0xcc && p2 == 0xcc) || (p1 == 0x90 && p2 == 0x90) || (p1 == 0xcc && (p & 0xf) == 0);
                let b0 = img[p];
                let b1 = img[p + 1];
                let b2 = img[p + 2];
                let hit = ((p1 == 0xcc || p1 == 0x90 || p1 == 0xc3) && ((b0 == 0x55 && b1 == 0x8b && b2 == 0xec) || (b0 == 0x55 && b1 == 0x89 && b2 == 0xe5)))
                    || (strong_pad && (p & 0xf) == 0 && matches!(b0, 0x53 | 0x55 | 0x56 | 0x57 | 0x83 | 0x81 | 0xa1 | 0x6a | 0x8b));
                if hit {
                    let va = base + p as u32;
                    if looks_like_code(&img, base, va, &in_text) {
                        add_fn(va, "prologue", &mut funcs, &mut q);
                    }
                }
            }
            p += 1;
        }
    }
    walk(&mut q, &mut visited_bb, &mut funcs, &mut covered, &mut ins, &mut insns_decoded);

    // Emit sorted TSV matching front.rs format (`hex_va\tsource`)
    let mut keys: Vec<u32> = funcs.keys().copied().collect();
    keys.sort_unstable();
    let mut out = String::with_capacity(keys.len() * 16);
    out.push_str("# va\tsource\n");
    let mut cnt_call = 0usize;
    let mut cnt_data = 0usize;
    let mut cnt_pro = 0usize;
    for &va in &keys {
        let s = funcs[&va];
        match s { "call" => cnt_call += 1, "data" => cnt_data += 1, "prologue" => cnt_pro += 1, _ => {} }
        let _ = writeln!(out, "{:08x}\t{}", va, s);
    }
    if let Some(p) = std::path::Path::new(out_tsv).parent() {
        let _ = std::fs::create_dir_all(p);
    }
    std::fs::write(out_tsv, out).expect("write tsv");
    let dt = t0.elapsed().as_secs_f64();
    println!(
        "[discover] {} functions in {:.3}s (call={}, data={}, prologue={}, rejected_garbage={}, decoded={})",
        keys.len(), dt, cnt_call, cnt_data, cnt_pro, rejected_data, insns_decoded
    );
}
