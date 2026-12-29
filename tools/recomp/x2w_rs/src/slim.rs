//! Slim direct calls in obj mode (Wave-2: A4x2/A4x4 always-back + A4x3/A4x5 ret-returning + cost gating).
//!
//! Full x2w_<e> takes 8 GPRs and returns 9 values (ret + 8 GPRs). Compiled x86 preserves ebx, ebp, esi, edi across
//! calls and rarely reads ecx/edx after a call. Functions that obey that convention get a slim body x2s_<e>:
//! - Abi::A4x2 / A4x4: cannot reach C/indirect/unwind -> (eax, ecx, edx, esp) -> (eax, esp) [or (+ecx, edx)].
//!   No return address is stored at [esp-4], loaded at ret, or checked at the call site.
//! - Abi::A4x3 / A4x5: preserves ebx/ebp/esi/edi across normal returns, may unwind ->
//!   (eax, ecx, edx, esp) -> (ret, eax, esp) [or (ret, eax, ecx, edx, esp)].
//!   Zero L_EXPRET param, zero inline unwind code: call site shares the function's `$slim_uw` block!
//!   At a Full->Slim unwind boundary, `$unwind` saves full registers once via `rn_slim_save`;
//!   at a Slim->Full boundary (or `x2w_<e>` adapter), `x2w_slim_uw` reloads them from `Ctx` if `Ctx.ret == ret`.
//!
//! Cost gating: a function only gets a slim body when its direct call-site + ret savings strictly exceed
//! the size of its `x2w_<e>` adapter (so every slim function is a net WASM size win).
use crate::fc::*;
use crate::front::{Image, Unsup, OT};
use crate::wasm::*;
use iced_x86::Mnemonic as M;
use rustc_hash::FxHashMap;

/// Key space of slim bodies in relocations and ModCfg::slim (obj.rs places them).
pub const SLIM: u32 = 1 << 29;
const CS: [u32; 4] = [3, 5, 6, 7];
const CS_MASK: u8 = (1 << 3) | (1 << 5) | (1 << 6) | (1 << 7);
const CD: u8 = (1 << 1) | (1 << 2);
const MARK: i64 = 0xc0de_0000;

#[derive(Clone, Copy)]
enum Ev {
    Use(u8),
    Kill(u8),
    Call(u32),
    ICall,
}

#[derive(Clone)]
struct N {
    ev: Vec<Ev>,
    succ: Vec<u32>,
    ret: bool,
    tail: Option<u32>,
}

/// What one function does with the registers the calling convention cares about.
#[derive(Clone)]
pub struct SlimSum {
    nodes: Vec<N>,
    /// Leaves only through ret, and every ret has ebx, ebp, esi, edi restored.
    keeps: bool,
    /// Callee-saved regs left changed that it never saved (e.g. __EH_prolog).
    helper: u8,
    /// Reads caller's ebx, ebp, esi, or edi for a reason other than saving it.
    reads_cs: bool,
    /// Direct callees reached while some of CS still holds the caller's value.
    passes: Vec<u32>,
    callees: Vec<u32>,
    icall: bool,
    /// Reads the return address slot [esp at entry] other than by ret.
    reads_ret: bool,
    /// Number of `ret` blocks.
    n_rets: usize,
}

impl FnCompiler {
    pub fn slim_scan(&self) -> SlimSum {
        let nn = self.nodes.len();
        let mut pos = vec![u32::MAX; nn];
        for (k, &x) in self.rpo_list.iter().enumerate() {
            pos[x] = k as u32;
        }
        // Forward: (CS regs holding caller's value, those saved by push, ecx/edx untouched since entry)
        let mut st: Vec<Option<(u8, u8, u8)>> = vec![None; nn];
        st[self.rpo_list[0]] = Some((CS_MASK, 0, CD));
        let step = |s: &mut (u8, u8, u8), i: &crate::front::Ins| -> bool {
            let reg = i.ops.first().filter(|o| o.t == OT::Reg && o.reg <= 7).map(|o| 1u8 << o.reg);
            match (i.mn, reg) {
                (M::Push, Some(r)) if r & s.0 != 0 => {
                    s.1 |= r;
                    return false;
                }
                (M::Pop, Some(r)) if r & CS_MASK != 0 => {
                    s.0 = if s.1 & r != 0 { s.0 | r } else { s.0 & !r };
                    return false;
                }
                (M::Leave, _) => {
                    let bad = s.0 & 0x20 != 0;
                    s.0 = if s.1 & 0x20 != 0 { s.0 | 0x20 } else { s.0 & !0x20 };
                    return bad;
                }
                (M::Call, _) if !i.far => {
                    s.2 = 0;
                    return i.gpr_r & s.0 != 0;
                }
                _ => {}
            }
            let (rs, _, ws, _) = self.insn_gpr_rw(i);
            let bad = rs & s.0 != 0;
            s.0 &= !(ws & CS_MASK);
            s.2 &= !ws;
            bad
        };
        let mut changed = true;
        while changed {
            changed = false;
            for &x in &self.rpo_list {
                let Some(mut s) = st[x] else { continue };
                for i in &self.nodes[x].insns {
                    step(&mut s, i);
                }
                for &y in &self.nodes[x].succ {
                    let m = st[y].map_or(s, |o| (o.0 & s.0, o.1 & s.1, o.2 & s.2));
                    if st[y] != Some(m) {
                        st[y] = Some(m);
                        changed = true;
                    }
                }
            }
        }
        let mut out = SlimSum {
            nodes: Vec::with_capacity(self.rpo_list.len()),
            keeps: true,
            helper: 0,
            reads_cs: false,
            passes: vec![],
            callees: vec![],
            icall: false,
            reads_ret: self.reads_ret_slot(),
            n_rets: 0,
        };
        let mut pushed = 0u8;
        let mut lost = 0u8;
        for &x in &self.rpo_list {
            let nd = &self.nodes[x];
            let mut n = N {
                ev: vec![],
                succ: nd.succ.iter().map(|&y| pos[y]).filter(|&y| y != u32::MAX).collect(),
                ret: false,
                tail: None,
            };
            let mut s = st[x].unwrap_or((0, 0, 0));
            for i in &nd.insns {
                let before = s;
                out.reads_cs |= step(&mut s, i);
                pushed |= s.1;
                if i.mn == M::Call && !i.far {
                    if i.gpr_r & CD != 0 {
                        n.ev.push(Ev::Use(i.gpr_r & CD));
                    }
                    let o = i.ops[0];
                    if o.t == OT::Imm {
                        n.ev.push(Ev::Call(o.imm as u32));
                        out.callees.push(o.imm as u32);
                        if before.0 != 0 {
                            out.passes.push(o.imm as u32);
                        }
                    } else {
                        n.ev.push(Ev::ICall);
                        out.icall = true;
                    }
                    continue;
                }
                let (rs, ks, _, _) = self.insn_gpr_rw(i);
                let rs = if i.mn == M::Push { rs & !before.2 } else { rs };
                if rs & CD != 0 {
                    n.ev.push(Ev::Use(rs & CD));
                }
                if ks & CD != 0 {
                    n.ev.push(Ev::Kill(ks & CD));
                }
            }
            match (nd.kind, &nd.term) {
                (NK::Tail(t), _) => {
                    out.keeps = false;
                    n.ret = true;
                    n.tail = t;
                }
                (NK::Trap(_), _) => {}
                (_, NT::Tail(t)) => {
                    out.keeps = false;
                    n.ret = true;
                    n.tail = Some(*t);
                }
                (_, NT::Ijmp | NT::DSwitch(_)) => {
                    out.keeps = false;
                    n.ret = true;
                }
                (_, NT::Ret) => {
                    n.ret = true;
                    out.n_rets += 1;
                    lost |= CS_MASK & !s.0;
                }
                _ => {}
            }
            if let Some(t) = n.tail {
                out.callees.push(t);
                if s.0 != 0 {
                    out.passes.push(t);
                }
            }
            out.nodes.push(n);
        }
        out.keeps &= lost == 0;
        out.helper = lost & !pushed;
        out
    }

    /// Straight from the entry, where esp is known: does anything read [esp at entry]?
    fn reads_ret_slot(&self) -> bool {
        let mut x = self.rpo_list[0];
        let mut o = 0i64;
        for _ in 0..8 {
            for i in &self.nodes[x].insns {
                if i.mn == M::Ret || i.mn == M::Call {
                    return false;
                }
                if i.mn == M::Pop && o == 0 {
                    return true;
                }
                if i.ops.iter().any(|p| p.t == OT::Mem && p.mem.base == 4 && p.mem.index > 7 && (0..4).contains(&(o + s32(p.mem.disp as i64)))) {
                    return true;
                }
                let esp = i.ops.first().map_or(false, |p| p.t == OT::Reg && p.reg == 4);
                match i.mn {
                    M::Push => o -= 4,
                    M::Pop => o += 4,
                    M::Sub if esp && i.ops[1].t == OT::Imm => o -= s32(i.ops[1].imm),
                    M::Add if esp && i.ops[1].t == OT::Imm => o += s32(i.ops[1].imm),
                    _ if i.gpr_w & 0x10 != 0 => return false,
                    _ => {}
                }
            }
            match self.nodes[x].succ.first() {
                Some(&y) if self.nodes[x].succ.len() == 1 => x = y,
                _ => return false,
            }
        }
        false
    }

    pub fn slim_mark(&mut self, cx: &Cx, abi: Abi) {
        if cx.m.slim_check && cx.m.obj && matches!(abi, Abi::A4x2 | Abi::A4x3) {
            for r in [1u32, 2] {
                self.c.i32(MARK + r as i64);
                self.c.set(r);
            }
        }
    }

    pub fn slim_save(&mut self, cx: &Cx) {
        self.c.gget(cx.m.g_ctx);
        self.c.get(L_RT);
        for r in 0..8 {
            self.c.get(r);
        }
        self.c.call(cx.m.f_slimsave, false);
    }

    /// Push this slim function's return tuple during unwind (ret, eax, [ecx, edx], esp).
    pub fn slim_return_vals(&mut self) {
        if matches!(self.abi, Abi::A4x3 | Abi::A4x5) {
            self.c.get(L_RT);
        }
        self.c.get(0);
        if matches!(self.abi, Abi::A4x4 | Abi::A4x5) {
            self.c.get(1);
            self.c.get(2);
        }
        self.c.get(4);
    }

    pub fn slim_entry(&mut self, cx: &Cx) {
        if cx.m.slim_check && self.abi != Abi::Full {
            for r in CS {
                self.c.i32(MARK + r as i64);
                self.c.set(r);
            }
        }
    }

    /// `ret imm` of a slim body (xmm already stored).
    pub fn slim_ret(&mut self, cx: &Cx, imm: i64) -> Result<(), Unsup> {
        if !self.transparent && self.depth >= 1 {
            let l = self.st(0, None)?;
            self.c.get(l);
            self.st_gset(cx, cx.m.g_st0);
        }
        if cx.m.slim_check && !cx.m.intr.contains_key(&self.entry) {
            for (k, r) in CS.into_iter().enumerate() {
                self.c.get(r);
                self.c.i32(MARK + r as i64);
                self.c.op(XOR);
                if k > 0 {
                    self.c.op(OR);
                }
            }
            self.c.ops(&[IF, 0x40]);
            self.c.gget(cx.m.g_ctx);
            self.c.i32(self.entry as i64);
            for r in [0u32, 1, 2, 3] {
                self.c.get(r);
            }
            self.c.i32(0);
            for r in [5u32, 6, 7] {
                self.c.get(r);
            }
            self.c.call(cx.m.f_slimsave, false);
            self.c.op(END);
        }
        let with_ret = matches!(self.abi, Abi::A4x3 | Abi::A4x5);
        if with_ret {
            self.c.get(4);
            self.c.add_gmem();
            self.c.ld(32);
        }
        self.c.get(4);
        self.c.i32(4 + imm);
        self.c.op(ADD);
        self.c.set(4);
        self.c.get(0);
        if matches!(self.abi, Abi::A4x4 | Abi::A4x5) {
            self.c.get(1);
            self.c.get(2);
        }
        self.c.get(4);
        self.c.op(RETURN);
        Ok(())
    }
}

/// Fill cfg.abi and cfg.slim: choose slim bodies when direct call-site savings beat the adapter cost.
pub fn select(im: &Image, cfg: &mut ModCfg, entries: &[u32], ok: &[bool], sums: &FxHashMap<u32, SlimSum>, export_x2w: &rustc_hash::FxHashSet<u32>) {
    let n = entries.len();
    let idx: FxHashMap<u32, usize> = entries.iter().enumerate().map(|(k, &e)| (e, k)).collect();
    let plain = SlimSum {
        nodes: vec![],
        keeps: true,
        helper: 0,
        reads_cs: false,
        passes: vec![],
        callees: vec![],
        icall: false,
        reads_ret: false,
        n_rets: 1,
    };
    let sum: Vec<Option<&SlimSum>> = entries.iter().map(|e| if cfg.intr.contains_key(e) { Some(&plain) } else { sums.get(e) }).collect();

    // ebx, ebp, esi, edi: who reads the caller's values
    let mut reads_cs: Vec<bool> = sum.iter().map(|s| s.map_or(false, |s| s.reads_cs)).collect();
    loop {
        let mut changed = false;
        for k in 0..n {
            if let (false, Some(s)) = (reads_cs[k], sum[k]) {
                if s.passes.iter().any(|t| idx.get(t).map_or(false, |&j| reads_cs[j])) {
                    reads_cs[k] = true;
                    changed = true;
                }
            }
        }
        if !changed {
            break;
        }
    }

    // ecx, edx: read at entry (reads), read by a caller after the return (after)
    let mut reads = vec![0u8; n];
    let mut after = vec![0u8; n];
    for k in 0..n {
        if sum[k].is_none() {
            let end = entries.get(k + 1).copied().unwrap_or(entries[k] + 0x1000).min(entries[k] + 0x4000);
            for a in entries[k]..end.saturating_sub(4) {
                let o = (a - im.base) as usize;
                if o + 5 <= im.img.len() && im.img[o] == 0xe8 {
                    let t = a.wrapping_add(5).wrapping_add(u32::from_le_bytes(im.img[o + 1..o + 5].try_into().unwrap()));
                    if let Some(&j) = idx.get(&t) {
                        after[j] = CD;
                    }
                }
            }
        }
    }
    let live = |s: &SlimSum, at_ret: u8, reads: &[u8], site: &mut dyn FnMut(Option<u32>, u8)| -> u8 {
        let m = s.nodes.len();
        let rd = |t: u32| idx.get(&t).map_or(0, |&j| reads[j]);
        let mut lin = vec![0u8; m];
        let run = |k: usize, lin: &[u8], site: &mut dyn FnMut(Option<u32>, u8)| -> u8 {
            let nd = &s.nodes[k];
            let mut l = nd.succ.iter().fold(0u8, |a, &y| a | lin[y as usize]);
            if nd.ret {
                l |= at_ret | nd.tail.map_or(0, &rd);
            }
            for e in nd.ev.iter().rev() {
                match *e {
                    Ev::Use(u) => l |= u,
                    Ev::Kill(u) => l &= !u,
                    Ev::Call(t) => {
                        site(Some(t), l);
                        l |= rd(t);
                    }
                    Ev::ICall => site(None, l),
                }
            }
            l
        };
        loop {
            let mut changed = false;
            for k in (0..m).rev() {
                let l = run(k, &lin, &mut |_, _| ());
                if l != lin[k] {
                    lin[k] = l;
                    changed = true;
                }
            }
            if !changed {
                break;
            }
        }
        for k in 0..m {
            run(k, &lin, site);
        }
        lin.first().copied().unwrap_or(0)
    };
    loop {
        let mut changed = false;
        for k in 0..n {
            if let Some(s) = sum[k] {
                let v = live(s, 0, &reads, &mut |_, _| ());
                if v != reads[k] {
                    reads[k] = v;
                    changed = true;
                }
            }
        }
        if !changed {
            break;
        }
    }
    let mut isites;
    loop {
        let mut changed = false;
        isites = 0;
        for k in 0..n {
            let Some(s) = sum[k] else { continue };
            let at_ret = after[k];
            for nd in &s.nodes {
                if let Some(&j) = nd.tail.and_then(|t| idx.get(&t)) {
                    if after[j] | at_ret != after[j] {
                        after[j] |= at_ret;
                        changed = true;
                    }
                }
            }
            live(s, at_ret, &reads, &mut |t, l| {
                if l == 0 {
                    return;
                }
                match t {
                    Some(t) => {
                        if let Some(&j) = idx.get(&t) {
                            if after[j] | l != after[j] {
                                after[j] |= l;
                                changed = true;
                            }
                        }
                    }
                    None => isites += 1,
                }
            });
        }
        if !changed {
            break;
        }
    }

    // Count actual (non-inlined) direct call sites per callee for exact byte-profitability gating.
    let mut direct_calls = vec![0usize; n];
    for (k, &e) in entries.iter().enumerate() {
        if export_x2w.contains(&e) {
            after[k] = CD;
            direct_calls[k] += 10;
        }
    }
    for k in 0..n {
        if !ok[k] || cfg.c_only.contains(&entries[k]) {
            continue;
        }
        if let Some(s) = sum[k] {
            for &t in &s.callees {
                if !cfg.snippets.contains_key(&t) {
                    if let Some(&j) = idx.get(&t) {
                        direct_calls[j] += 1;
                    }
                }
            }
        }
    }

    let mut why = vec![5u8; n];
    for k in 0..n {
        let e = entries[k];
        why[k] = match sum[k] {
            _ if !ok[k] || cfg.c_only.contains(&e) => 0,
            None => 0,
            Some(_) if cfg.force_full.contains(&e) => 1,
            Some(s) if !s.keeps => 2,
            Some(_) if reads_cs[k] => 3,
            Some(s) if s.callees.iter().any(|t| idx.get(t).and_then(|&j| sum[j]).map_or(false, |c| c.helper != 0)) => 4,
            Some(s) if s.icall || s.reads_ret => 5,
            Some(_) => 6,
        };
    }
    loop {
        let mut changed = false;
        for k in 0..n {
            if why[k] == 6
                && sum[k].unwrap().callees.iter().any(|t| {
                    !cfg.snippets.contains_key(t)
                        && if let Some(&j) = idx.get(t) {
                            why[j] != 6
                        } else {
                            !matches!(cfg.abi.get(t), Some(Abi::A4x2 | Abi::A4x4))
                        }
                })
            {
                why[k] = 5;
                changed = true;
            }
        }
        if !changed {
            break;
        }
    }

    // Cost gate: only emit slim body + adapter when net WASM size strictly decreases.
    // A4x2/A4x4: adapter ~44B, call site saves ~40B (A4x2) / ~36B (A4x4), ret saves ~20B -> profitable at >= 1 direct call.
    // A4x3/A4x5: adapter ~58B, call site saves ~20B (A4x3) / ~16B (A4x5), ret saves ~12B -> profitable at >= 3 (A4x3) / >= 4 (A4x5) calls.
    // Note: if an A4x2/A4x4 callee gets gated off (0 non-inlined calls, e.g. only snippet-inlined), propagate so callers don't assume it's A4x2/A4x4.
    let mut gated = vec![false; n];
    loop {
        let mut changed = false;
        for k in 0..n {
            if gated[k] || why[k] < 5 {
                continue;
            }
            let cd = after[k] != 0;
            let dc = direct_calls[k];
            let rets = sum[k].map_or(1, |s| s.n_rets.min(1));
            let (adapter, per_call, per_ret) = match (why[k], cd) {
                (6, false) => (44usize, 40usize, 20usize),
                (6, true) => (48, 36, 16),
                (5, false) => (58, 20, 12),
                _ => (62, 16, 8),
            };
            if dc * per_call + rets * per_ret <= adapter {
                gated[k] = true;
                changed = true;
            }
        }
        for k in 0..n {
            if !gated[k] && why[k] == 6 {
                let s = sum[k].unwrap();
                if s.callees.iter().any(|t| {
                    !cfg.snippets.contains_key(t)
                        && if let Some(&j) = idx.get(t) {
                            gated[j] || why[j] != 6
                        } else {
                            !matches!(cfg.abi.get(t), Some(Abi::A4x2 | Abi::A4x4))
                        }
                }) {
                    why[k] = 5;
                    changed = true;
                }
            }
        }
        if !changed {
            break;
        }
    }

    let mut count = [0usize; 10];
    for k in 0..n {
        let e = entries[k];
        let bucket = if gated[k] {
            9
        } else {
            match (why[k], after[k] != 0) {
                (w @ 0..=4, _) => w as usize,
                (w, cd) => {
                    let abi = [[Abi::A4x3, Abi::A4x5], [Abi::A4x2, Abi::A4x4]][w as usize - 5][cd as usize];
                    cfg.abi.insert(e, abi);
                    cfg.slim.insert(e, SLIM | k as u32);
                    5 + 2 * (w as usize - 5) + cd as usize
                }
            }
        };
        count[bucket] += 1;
        if std::env::var_os("X2W_SLIM_WHY").is_some() {
            eprintln!("slim {e:x} {bucket}");
        }
    }
    eprintln!(
        "slim calls: {} A4x3, {} A4x5, {} A4x2, {} A4x4; full: {} C, {} forced, {} tail/unrestored, {} reads_cs, {} helper, {} cost-gated; {} icall cd",
        count[5], count[6], count[7], count[8], count[0], count[1], count[2], count[3], count[4], count[9], isites
    );
}
