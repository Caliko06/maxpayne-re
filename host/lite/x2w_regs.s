# Lite build (host/coro.c): the x2w guest-CPU registers are wasm globals, per instance. The pthread build has one
# instance per thread; the lite build has one for all coroutines, so a switch saves and restores them
# (tools/recomp/x2w_rs/src/obj.rs global_names: fs h fcw mxcsr xb ctx st0 st1 mem memsz; st0/st1 are i64).
	.globaltype	x2w_fs, i32
	.globaltype	x2w_h, i32
	.globaltype	x2w_fcw, i32
	.globaltype	x2w_mxcsr, i32
	.globaltype	x2w_xb, i32
	.globaltype	x2w_ctx, i32
	.globaltype	x2w_mem, i32
	.globaltype	x2w_memsz, i32
	.globaltype	x2w_st0, i64
	.globaltype	x2w_st1, i64
	.text
	.globl	rn_co_regs_save
	.type	rn_co_regs_save,@function
rn_co_regs_save:
	.functype	rn_co_regs_save (i32) -> ()
	local.get	0
	global.get	x2w_fs
	i32.store	0
	local.get	0
	global.get	x2w_h
	i32.store	4
	local.get	0
	global.get	x2w_fcw
	i32.store	8
	local.get	0
	global.get	x2w_mxcsr
	i32.store	12
	local.get	0
	global.get	x2w_xb
	i32.store	16
	local.get	0
	global.get	x2w_ctx
	i32.store	20
	local.get	0
	global.get	x2w_mem
	i32.store	24
	local.get	0
	global.get	x2w_memsz
	i32.store	28
	local.get	0
	global.get	x2w_st0
	i64.store	32
	local.get	0
	global.get	x2w_st1
	i64.store	40
	end_function
	.globl	rn_co_regs_load
	.type	rn_co_regs_load,@function
rn_co_regs_load:
	.functype	rn_co_regs_load (i32) -> ()
	local.get	0
	i32.load	0
	global.set	x2w_fs
	local.get	0
	i32.load	4
	global.set	x2w_h
	local.get	0
	i32.load	8
	global.set	x2w_fcw
	local.get	0
	i32.load	12
	global.set	x2w_mxcsr
	local.get	0
	i32.load	16
	global.set	x2w_xb
	local.get	0
	i32.load	20
	global.set	x2w_ctx
	local.get	0
	i32.load	24
	global.set	x2w_mem
	local.get	0
	i32.load	28
	global.set	x2w_memsz
	local.get	0
	i64.load	32
	global.set	x2w_st0
	local.get	0
	i64.load	40
	global.set	x2w_st1
	end_function
