#pragma once
#include "host.h"
void jtex_scope(int d);                                 // +1/-1: inside an import or build whose image can only become a texture
void jtex_real(Ctx *c, uint32_t px);                    // px about to be read: a stub becomes its pixels
int jtex_alpha(Ctx *c, uint32_t dst, uint32_t src, uint32_t w, uint32_t h);   // 1: both were stubs, now one with alpha
uint32_t late_tex_id(Ctx *c, uint32_t tex, uint32_t *w, uint32_t *h, uint32_t *levels, uint32_t *fmt);   // host/d3d8.c; 0: not a plain managed texture
void late_tex_put(Ctx *c, uint32_t id, int gone);       // its levels live on the GPU only
void d3d_load_checkpoint(void);
