"""Optional, approximate Audio Refine cache. Adapted from Adudeguyman/ComfyUI-H3-AudioRefine
@ d78d34f2f1100b0422047e9d784a3bdb4e1061d3, MIT (see LICENSE-AudioRefine).
Studio uses only the hidden-state INT4 variant, scoped to one sampling pass.
"""
import ctypes
import inspect
import logging
import os

import psutil
import torch

from comfy import model_management as mm, quant_ops
from comfy.cli_args import args as cli
from comfy.ldm.modules.attention import AttentionTensorContainer, optimized_attention
from comfy.patcher_extension import WrappersMP


_KEY = 'studio_audio_refine'
_GROUP = 128
_CHUNK = 4096
_RESERVE = 6 << 30
log = logging.getLogger('AudioRefine')


class _MemoryStatus(ctypes.Structure):
    _fields_ = [('length', ctypes.c_uint32), ('load', ctypes.c_uint32)] + [
        (key, ctypes.c_uint64) for key in ('physical', 'free_physical', 'limit', 'free_commit',
                                          'virtual', 'free_virtual', 'extended')]


def _host_available():
    # Available RAM alone is misleading on Windows with a small pagefile.
    if os.name == 'nt':
        status = _MemoryStatus()
        status.length = ctypes.sizeof(status)
        if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
            return 0
        return min(status.free_physical, status.free_commit)
    return psutil.virtual_memory().available


def _fits(remaining, device, peak):
    try:
        return (_host_available() >= _RESERVE + remaining * 1.1
                and mm.get_free_memory(device) >= peak + (2 << 30))
    except (OSError, AttributeError, RuntimeError):
        return False


def _pack(h):
    # Ordinary pageable RAM; never leave pinned buffers in PyTorch's host pool.
    rows, dim = h.shape
    packed = torch.empty((rows, dim // 2), device='cpu', dtype=torch.uint8, pin_memory=False)
    scales = torch.empty((rows, dim // _GROUP), device='cpu', dtype=torch.float16, pin_memory=False)
    for start in range(0, rows, _CHUNK):
        mm.throw_exception_if_processing_interrupted()
        part = slice(start, start + _CHUNK)
        g = h[part].reshape(-1, dim // _GROUP, _GROUP).float()
        scale = g.abs().amax(dim=-1, keepdim=True).clamp(min=1e-8) / 7.0
        q = (torch.round(g / scale).clamp(-7, 7) + 7).to(torch.uint8).view(-1, dim)
        packed[part].copy_(q[:, 0::2] | (q[:, 1::2] << 4))
        scales[part].copy_(scale.squeeze(-1))
    return packed, scales


def _unpack(cache, audio, a, b):
    packed, scales = cache
    rows, half = packed.shape
    out = audio.new_empty((rows, half * 2))
    for start in range(0, rows, _CHUNK):
        mm.throw_exception_if_processing_interrupted()
        part = slice(start, start + _CHUNK)
        p = packed[part].to(audio.device)
        q = torch.stack((p & 15, p >> 4), dim=-1).view(len(p), -1, _GROUP)
        v = (q.float() - 7) * scales[part].to(audio.device).float().unsqueeze(-1)
        out[part].copy_(v.view(len(p), -1))
    out[a:b].copy_(audio)
    return out


def _audio_attention(attn, h, a, b, rope, options):
    # Same QKV + split-half RoPE as H3, with queries only for the target audio.
    heads, dim = attn.heads, attn.head_dim
    q, k, v = attn.qkv_proj(h).split(heads * dim, dim=-1)
    q, k, v = (t.view(1, len(h), heads, dim) for t in (q, k, v))
    qw = mm.cast_to(attn.q_norm.weight, device=h.device)
    kw = mm.cast_to(attn.k_norm.weight, device=h.device)
    quant_ops.ck.rms_rope_split_half_(q, k, rope, qw, kw, epsilon=attn.q_norm.eps, rot_dim=rope.shape[-3] * 2)
    q, k, v = q[:, a:b].transpose(1, 2), k.transpose(1, 2), v.transpose(1, 2)
    chunks = max(1, min(heads, options.get('minimax_head_chunks', 1)))
    results = []
    for j in range(chunks):
        lo, hi = j * heads // chunks, (j + 1) * heads // chunks
        tensors = (AttentionTensorContainer(t[:, lo:hi]) for t in (q, k, v))
        results.append(optimized_attention(*tensors, hi - lo, preferred_attention=attn.comfy_attention,
                                           mask=None, skip_reshape=True, transformer_options=options))
    return attn.out_proj((results[0] if chunks == 1 else torch.cat(results, dim=-1)).squeeze(0))


class _Pass:
    def __init__(self, blocks):
        self.blocks = blocks
        self.cache = []
        self.active = False
        self.signature = None

    def bypass(self, reason):
        log.info('Audio Refine: cache skipped (%s), using full H3 blocks', reason)
        self.active = False
        self.cache.clear()

    def sample(self, executor, *args, **kwargs):
        # The build and reuse steps allocate differently. aimdo must not replay
        # the allocation graph of one for the other. Restore even on interrupt.
        previous = cli.disable_comfy_compiler
        try:
            self.active = True
            cli.disable_comfy_compiler = True
            return executor(*args, **kwargs)
        finally:
            cli.disable_comfy_compiler = previous
            self.active = False
            self.cache.clear()
            self.signature = None

    def forward(self, executor, x, timestep, context, transformer_options, **kwargs):
        if self.active:
            video = kwargs.get('denoise_mask')
            audio = kwargs.get('audio_denoise_mask')
            layout = (kwargs.get('minimax_payload') or {}).get('layout')
            # H3 omits audio_denoise_mask when all of its entries are one.
            if (video is None or layout is None or mm.in_training or float(video.max()) != 0
                    or (audio is not None and float(audio.min()) != 1)):
                self.bypass('unexpected masks or layout')
            else:
                # Only BasicGuider with one conditioning and frozen video is supported.
                signature = (layout.signature, tuple(layout.segments), tuple(context.shape),
                             float(context.float().sum()), float(x[0].float().sum()))
                if self.signature is None:
                    self.signature = signature
                elif self.signature != signature or len(self.cache) != len(self.blocks):
                    self.bypass('conditioning changed')
        return executor(x, timestep, context, transformer_options, **kwargs)

    def block(self, args, extra):
        original = extra['original_block']
        if not self.active:
            return original(args)
        x = args['img']
        options = args['transformer_options']
        i = options['block_index']
        attn = self.blocks[i].attn
        rows, dim = x.shape
        span = next(((a, b) for a, b, kind in args['layout'].segments if kind == 'audio'), None)
        row = next((r for a, b, r in args['mod_segments'] if (a, b) == span and isinstance(r, int)), None)
        if row is None or dim % _GROUP or i > len(self.cache):
            self.bypass('unsupported block layout')
            return original(args)
        a, b = span
        building = len(self.cache) < len(self.blocks)
        # Check before every allocation; a different process can consume the
        # remaining commit while H3 is still computing its first pass.
        remaining = (len(self.blocks) - len(self.cache)) * rows * (dim // 2 + 2 * (dim // _GROUP))
        peak = rows * (dim * 4 + 3 * attn.heads * attn.head_dim * 4)
        if (building or i == 0) and not _fits(remaining, x.device, peak):
            self.bypass('RAM, Windows commit or VRAM limit')
            return original(args)
        if building:
            def capture(h, rope_freqs, transformer_options):
                try:
                    self.cache.append(_pack(h))
                except (MemoryError, torch.OutOfMemoryError):
                    self.bypass('cache allocation failed')
                return attn(h, rope_freqs=rope_freqs, transformer_options=transformer_options)
            return original({**args, 'attention': capture})

        def reuse(h, rope_freqs, transformer_options):
            return _audio_attention(attn, _unpack(self.cache[i], h, a, b), a, b, rope_freqs, transformer_options)

        # The original block still owns AdaLN, gates and MLP (including ChunkFF).
        result = original({**args, 'img': x[a:b], 'mod_segments': [(0, b - a, row)], 'attention': reuse})
        x[a:b].copy_(result['img'])
        return {'img': x}


def patch_model(model):
    blocks = model.get_model_object('diffusion_model').blocks
    options = model.model_options.get('transformer_options', {})
    if (not hasattr(cli, 'disable_comfy_compiler') or not hasattr(quant_ops.ck, 'rms_rope_split_half_')
            or not len(blocks) or not hasattr(blocks[0].attn, 'comfy_attention')
            or 'attention' not in inspect.signature(blocks[0].forward).parameters
            or options.get('patches_replace', {}).get('dit')):
        raise RuntimeError('incompatible H3 blocks')
    patched = model.clone()
    state = _Pass(blocks)
    for i in range(len(blocks)):
        patched.set_model_patch_replace(state.block, 'dit', 'double_block', i)
    patched.add_wrapper_with_key(WrappersMP.DIFFUSION_MODEL, _KEY, state.forward)
    patched.add_wrapper_with_key(WrappersMP.OUTER_SAMPLE, _KEY, state.sample)
    return patched
