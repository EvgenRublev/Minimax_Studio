"""CPU-only Refine regression test: no server, model weights or user files."""
import ast
import datetime
import importlib.util
import itertools
import json
import logging
import math
import os
from pathlib import Path
import re
from string import Template
import subprocess
import sys
import tempfile
from types import SimpleNamespace

import av
import imageio_ffmpeg
import numpy as np
from PIL import Image
from PIL.PngImagePlugin import PngInfo
import torch


ROOT = Path(__file__).resolve().parents[1]
torch.set_num_threads(1)
ffmpeg_path = imageio_ffmpeg.get_ffmpeg_exe()
logger = logging.getLogger('refine-test')
ENCODE_ARGS = ('utf-8', 'replace')
folder_paths = SimpleNamespace()
nodes = SimpleNamespace(NODE_CLASS_MAPPINGS={})
progress = []
audio_spec = importlib.util.spec_from_file_location('comfy.audio', ROOT / 'install/comfy-patches-0.33/comfy/audio.py')
audio_helpers = importlib.util.module_from_spec(audio_spec)
audio_spec.loader.exec_module(audio_helpers)
nested_spec = importlib.util.spec_from_file_location('comfy.nested_tensor', ROOT / 'ComfyUI/comfy/nested_tensor.py')
nested = importlib.util.module_from_spec(nested_spec)
nested_spec.loader.exec_module(nested)
node_helpers = SimpleNamespace(conditioning_set_values=lambda pos, values: [[c, {**d, **values}] for c, d in pos])
sys.modules.update(folder_paths=folder_paths, nodes=nodes, node_helpers=node_helpers,
                   **{'comfy.audio': audio_helpers, 'comfy.nested_tensor': nested,
                      'comfy.model_management': SimpleNamespace(throw_exception_if_processing_interrupted=lambda: None),
                      'comfy.utils': SimpleNamespace(ProgressBar=lambda n: SimpleNamespace(
                          update_absolute=lambda value, total=None: progress.append((value, total or n))))})
spec = importlib.util.spec_from_file_location('refine', ROOT / 'custom nodes/minimax_studio_refine/__init__.py')
refine = importlib.util.module_from_spec(spec)
spec.loader.exec_module(refine)


class VAE:
    """Encode only the start index of each temporal token; recover frame numbers on decode."""
    def encode(self, pixels):
        assert pixels.shape == (22, 32, 32, 3)
        return pixels[[0, 1, 5, 9, 13, 17, 18], :1, :1, :1].unsqueeze(0).movedim(-1, 1).mul(255).round()

    def decode(self, tokens):
        assert tokens.shape[2] in (7, 12)
        count = 22 if tokens.shape[2] == 7 else 39
        values = (tokens[0, 0, 0, 0, 0] + torch.arange(count)) % 256
        return (values / 255).view(1, count, 1, 1, 1).expand(1, count, 32, 32, 3)


def check_grid():
    for n in [1, 2, 5, 7, 11, 17, 21, 22, 23, 38, 39, 40, 56, 73, 124, 226, 240, 243, 3591, 3592, 4320]:
        frames = (torch.full((32, 32, 3), i % 256, dtype=torch.uint8) for i in range(n))
        latent, first, count, grid, stats = refine._encode(frames, VAE(), 32, 32, True)
        assert first.shape == (1, 32, 32, 3) and float(first.max()) == 0
        assert count == n and grid == max(22, 5 + 17 * ((n + 11) // 17))
        assert len(stats['blocks']) == grid
        decoded = refine._OutputFrames(refine._decode(latent, VAE()), n, 28, 30, 2, 1)
        assert decoded[0].shape == (30, 28, 3)
        assert [round(float(p[0, 0, 0]) * 255) for p in decoded] == [i % 256 for i in range(n)], n
    print('PASS  21 lengths (1..4320): ordered frame IDs, crop, pad, grid, stats')


def check_seams():
    # Use H3's real temporal assembly on both sides. The mock neural transform
    # depends on the whole clip, exposing any use of prematurely padded tails.
    path = ROOT / 'ComfyUI/comfy/ldm/minimax/vae.py'
    if not path.exists():
        print('SKIP  installed H3 decoder not present')
        return
    parsed = ast.parse(path.read_text(encoding='utf-8-sig'))
    vae = next(item for item in parsed.body if getattr(item, 'name', '') == 'MiniMaxH3VideoVAE')
    names = {'encode_temporal', 'decode_temporal', 'blend', '_decode_temporal_chunks'}
    parsed.body = [item for item in vae.body if getattr(item, 'name', '') in names]
    methods = {}
    exec(compile(parsed, str(path), 'exec'), globals(), methods)
    class Codec(type('H3', (), methods)):
        clip_length = 17
        tokens_chunk_size, token_drop, token_overlap, vae_ratio_t = 5, 3, 2, 4
        frame_pre_padding, frame_overlap = 3, 5

        def _normalize_pixels(self, pixels):
            return pixels

        def _adaptive_encode(self, x):
            return x[:, :, ::4, :1, :1] + x[:, :, -1:, :1, :1]

        def encode(self, pixels):
            return self.encode_temporal(pixels.movedim(-1, 0).unsqueeze(0), 'cpu')

        def _adaptive_decode(self, z):
            return z.repeat_interleave(4, dim=2) + z[:, :, :1]

        def _finalize_pixels(self, p):
            return p

        def decode(self, z):
            n = 5 + (z.shape[2] - 2) // 5 * 17
            return self.decode_temporal(z, torch.empty(1, 3, n, 1, 1)).movedim(1, -1)

    codec = Codec()
    for k in (1, 2, 3, 14, 211):
        pixels = torch.arange(k * 17 + 5, dtype=torch.uint8).view(-1, 1, 1, 1).expand(-1, 32, 32, 3)
        encoded = refine._encode(iter(pixels), codec, 32, 32, False)[0]
        assert torch.equal(encoded['samples'], codec.encode(pixels.float() / 255)), ('encode', k)
        z = torch.arange(k * 5 + 2, dtype=torch.float32).view(1, 1, -1, 1, 1).expand(1, 3, -1, 1, 1)
        actual = torch.stack(list(refine._decode({'samples': z}, codec)))
        assert torch.equal(actual, codec.decode(z)[0]), ('decode', k)
    print('PASS  streamed seams exactly match H3 encode_temporal and decode_temporal on 5 lengths')


class AudioVAE:
    def encode(self, wave):
        assert wave.shape[0] == 1 and wave.shape[2] == 2
        assert wave.shape[1] % 800 == 0 and wave.shape[1] <= 12 * 32000
        return wave[:, ::800, :].transpose(1, 2).unsqueeze(1)


def check_audio():
    encoder = refine.NODE_CLASS_MAPPINGS['MiniMaxStudioRefineAudio']()
    for frames in (22, 39, 56, 73, 243, 481, 4323):
        count = round(frames * 40 / 24)
        ids = torch.arange(count, dtype=torch.float32)
        waveform = ids.repeat_interleave(800).view(1, 1, -1)
        source = torch.cat((waveform, -waveform), dim=1)
        latent, = encoder.encode({'waveform': source, 'sample_rate': 32000}, AudioVAE(), frames)
        assert torch.equal(latent['samples'][0, 0], torch.stack([ids, -ids]))
        assert progress[-1] == (count, count)
    guide = refine.NODE_CLASS_MAPPINGS['MiniMaxStudioRefineGuide']()
    pos, = guide.guide([[None, {'refs': 'ok'}]], video={'samples': 'plate'}, stats={'blocks': 1})
    cond, = guide.guide(pos, audio=latent)
    assert cond[0][1]['refs'] == 'ok' and cond[0][1]['tessera_flat_stats']['blocks'] == 1
    assert len(pos[0][1]['minimax_keyframes']) == 1
    assert cond[0][1]['minimax_keyframes'][1]['audio_latent'] is latent['samples']
    print('PASS  H3 audio: 7 lengths, stereo token order, <=12 s per call, joint guide')


def check_files(tmp):
    folder_paths.get_input_directory = lambda: str(tmp)
    for fps in (12, 24, 25, 30, 60):
        path = tmp / f'video {fps}.mp4'
        args = [ffmpeg_path, '-v', 'error', '-f', 'lavfi', '-i', f'testsrc2=s=32x32:r={fps}:d=10']
        if fps == 30:
            args += ['-f', 'lavfi', '-i', 'aevalsrc=0.05:d=10:s=48000', '-c:a', 'aac']
        subprocess.run(args + ['-c:v', 'libx264', '-threads', '1', str(path)], check=True)
        progress.clear()
        result = refine.MiniMaxStudioRefineEncode().encode(path.name, VAE(), 32, 32, 0, 0, False, True, 240)
        assert progress == [(min(240, i * 17 + 5), 240) for i in range(1, 15)]
        latent, _, audio, count, grid, guide, _ = result
        assert (count, grid) == (240, 243), (fps, count, grid)
        assert audio['waveform'].shape[-1] == 10 * audio['sample_rate']
        assert guide['waveform'].shape[-1] == round(243 / 24 * audio['sample_rate'])
        assert bool(audio['waveform'].abs().max() > 0) == (fps == 30)
        if fps == 30:
            encoded, = refine.MiniMaxStudioRefineAudio().encode(guide, AudioVAE(), grid)
            assert audio['waveform'].size(1) == 1 and audio['sample_rate'] == 48000
            assert encoded['samples'].shape == (1, 1, 2, 405)
            assert torch.equal(encoded['samples'][0, 0, 0], encoded['samples'][0, 0, 1])
            sound_test = latent, audio
        assert not guide['waveform'][..., audio['waveform'].shape[-1]:].count_nonzero()
        print(f'PASS  {fps} fps: {count} frames, audio {audio["sample_rate"]} Hz, 10 s')
    part = refine.MiniMaxStudioRefineEncode().encode(path.name, VAE(), 32, 32, 14, 38, False, False)
    assert part[3:5] == (38, 39)
    short = tmp / 'one-frame.mp4'
    subprocess.run([ffmpeg_path, '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=32x32:r=60',
                    '-frames:v', '1', '-c:v', 'libx264', '-threads', '1', str(short)], check=True)
    single = refine.MiniMaxStudioRefineEncode().encode(short.name, VAE(), 32, 32, 0, 0, False, True)
    assert single[3:5] == (1, 22)
    print('PASS  block progress, 38-frame trim, one-frame 60 fps input')
    return sound_test


def check_offsets(tmp):
    for late_video in (False, True):
        path = tmp / f'offset-{late_video}.mp4'
        delay = ['-itsoffset', '0.5']
        args = [ffmpeg_path, '-v', 'error'] + (delay if late_video else [])
        args += ['-f', 'lavfi', '-i', 'testsrc2=s=32x32:r=24:d=2'] + ([] if late_video else delay)
        args += ['-f', 'lavfi', '-i', 'aevalsrc=0.1:s=48000:d=1', '-fps_mode', 'passthrough',
                 '-c:v', 'libx264', '-threads', '1', '-c:a', 'aac', str(path)]
        subprocess.run(args, check=True)
        for skip in (0, 6):
            result = refine.MiniMaxStudioRefineEncode().encode(path.name, VAE(), 32, 32, skip, 0, False, True)
            assert result[3] == 48 - skip, (result[3], late_video, skip)
            wave = result[2]['waveform'][0, 0]
            active = (wave.abs() > 0.05).nonzero().flatten()
            start, end = (0, 0.5) if late_video else (0.5, 1.5)
            assert abs(float(active[0]) / 48000 - max(0, start - skip / 24)) < 0.01
            assert abs(float(active[-1]) / 48000 - (end - skip / 24)) < 0.01
    print('PASS  audio before/after first video frame and trimmed offsets within 10 ms')


def check_vhs(tmp, latent, audio):
    # Exercise the installed VideoCombine without importing a running ComfyUI.
    root = ROOT / 'ComfyUI/custom_nodes/comfyui-videohelpersuite'
    if not root.exists():
        print('SKIP  installed VHS not present')
        return
    globals().update(base_formats_dir=str(root / 'video_formats'),
                     ProgressBar=lambda n: SimpleNamespace(update=lambda i: None))
    for file, names in [('utils.py', ['merge_filter_args']),
                        ('nodes.py', ['flatten_list', 'iterate_format', 'apply_format_widgets', 'tensor_to_int',
                                      'tensor_to_bytes', 'ffmpeg_process', 'VideoCombine'])]:
        path = root / 'videohelpersuite' / file
        parsed = ast.parse(path.read_text(encoding='utf-8-sig'))
        parsed.body = [item for item in parsed.body if getattr(item, 'name', '') in names]
        exec(compile(parsed, str(path), 'exec'), globals())
    nodes.NODE_CLASS_MAPPINGS['VHS_VideoCombine'] = globals()['VideoCombine']
    folder_paths.get_output_directory = lambda: str(tmp)
    folder_paths.get_save_image_path = lambda prefix, dst: (dst, prefix, 0, '', prefix)
    output = refine.MiniMaxStudioRefineSave().save(240, audio, 'output', 28, 30, 2, 1, 'video/h264-mp4',
                                                  samples=latent, vae=VAE())
    with av.open(str(tmp / output['ui']['gifs'][0]['filename'])) as media:
        video = media.streams.video[0]
        sound = media.streams.audio[0]
        assert (video.frames, video.width, video.height, video.average_rate) == (240, 28, 30, 24)
        assert abs(float(sound.duration * sound.time_base) - 10) < 1 / 24
        assert np.abs(next(media.decode(audio=0)).to_ndarray()).max() > 0.01
    print('PASS  installed VHS muxed 240 frames, 24 fps, cropped 28x30, audio within one frame')


def core_methods(relative, names, cls=None, **extra):
    path = ROOT / 'ComfyUI/comfy' / relative
    module = ast.parse(path.read_text(encoding='utf-8-sig'))
    body = next(node.body for node in module.body if getattr(node, 'name', '') == cls) if cls else module.body
    module.body = [node for node in body if isinstance(node, ast.FunctionDef) and node.name in names]
    env = {'torch': torch, 'math': math, **extra}
    exec(compile(module, str(path), 'exec'), env)
    return {key: env[key] for key in names}


def check_audio_refine(tmp):
    folder_paths.get_output_directory = lambda: str(tmp)
    folder_paths.get_save_image_path = lambda prefix, dst: (dst, prefix, 1, '', prefix)
    def packets(file):
        with av.open(str(file)) as media:
            return [(p.pts, p.duration, bytes(p)) for p in media.demux(video=0) if p.size]
    for fps, fix in [(30, True), (60, False)]:
        name = f'video {fps}.mp4'
        src = tmp / name
        before = packets(src)
        latent, grid, guide, version = refine.MiniMaxStudioAudioSource().encode(name, fix, VAE(), 32, 32, 240, fix)
        assert bool(guide) == fix and grid == 243
        v = latent['samples'].expand(-1, 24, -1, 2, 2)
        a = {'samples': torch.ones(1, 32, 2, 405)} if fix else None
        av_seed, = refine.MiniMaxStudioAudioRefineMask().mask({'samples': v}, grid, a)
        video, audio = av_seed['samples'].unbind()
        vm, am = av_seed['noise_mask'].unbind()
        assert video is v and torch.all(audio == int(fix))
        assert vm.shape == v[:, :1].shape and am.shape == audio[:, :1].shape
        assert not vm.any() and am.all()
        utils = SimpleNamespace(**core_methods('utils.py', ['pack_latents', 'unpack_latents', 'reshape_mask', 'repeat_to_batch_size']))
        methods = core_methods('model_base.py', ['_pool_masks_to_token_grid', '_token_grid_masks', '_denoise_mask_values'],
                               'MiniMaxH3', utils=utils)
        h3 = type('H3', (), methods)()
        h3.diffusion_model = SimpleNamespace(patch_size=(1, 2, 2))
        packed, shapes = utils.pack_latents([utils.reshape_mask(vm, v.shape), utils.reshape_mask(am, audio.shape)])
        masks = h3._denoise_mask_values(packed, shapes)
        assert set(masks) == {'denoise_mask'} and not masks['denoise_mask'].any()
        track = {'waveform': torch.full((1, 2, 32000 * (11 if fix else 9)), 0.03), 'sample_rate': 32000}
        save = refine.MiniMaxStudioAudioSave().save
        out = save(name, fix, version, track, 10.0, 'Minimax_Studio_refine_audio')['ui']['gifs'][0]
        dest = tmp / out['filename']
        assert dest != src and packets(dest) == before == packets(src)
        with av.open(str(dest)) as media:
            assert len(media.streams.audio) == 1 and media.streams.video[0].average_rate == fps
            stream = media.streams.audio[0]
            assert stream.codec_context.name == 'aac' and stream.channels == 2
            assert abs(float(stream.duration * stream.time_base) - 10) < 0.01
        try:
            save(name, fix, 'changed', track, 10.0, 'Minimax_Studio_refine_audio')
            raise AssertionError('accepted changed video')
        except ValueError:
            pass
        assert not list(tmp.glob('*.part'))
        print(f'PASS  audio mask + {len(before)} identical video packets, {fps} fps, stereo AAC 10 s, fix={fix}')

    fractional = tmp / 'fractional.mp4'
    subprocess.run([ffmpeg_path, '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=32x32:r=30000/1001:d=2',
                    '-c:v', 'libx264', '-threads', '1', str(fractional)], check=True)
    for src in (tmp / 'offset-True.mp4', tmp / 'offset-False.mp4', fractional):
        version = refine.MiniMaxStudioAudioSource.IS_CHANGED(src.name, True)
        with av.open(str(src)) as media:
            v = media.streams.video[0]
            duration, rate = float(v.duration * v.time_base), v.average_rate
        out = save(src.name, True, version, track, duration, 'Minimax_Studio_refine_audio')['ui']['gifs'][0]
        dest = tmp / out['filename']
        with av.open(str(dest)) as media:
            v, a = media.streams.video[0], media.streams.audio[0]
            shift = float(v.start_time * v.time_base - a.start_time * a.time_base)
            assert abs(shift) < 0.01, (src.name, shift)
            assert v.average_rate == rate
        assert [p[2] for p in packets(src)] == [p[2] for p in packets(dest)]
    print('PASS  audio mux: early/late original soundtrack and 30000/1001 fps, unchanged video payload')


def check_audio_cache():
    # Exercise real INT4 packing and wrappers on tiny CPU blocks. No H3 weights or CUDA.
    from unittest.mock import patch
    cli = SimpleNamespace(disable_comfy_compiler=False)
    mm = SimpleNamespace(in_training=False, get_free_memory=lambda _: 20 << 30,
                         throw_exception_if_processing_interrupted=lambda: None, cast_to=lambda x, device: x)
    calls = []

    def attention(q, k, v, heads, **kwargs):
        calls.append((q.shape[2], k.shape[2], heads))
        return torch.nn.functional.scaled_dot_product_attention(q, k, v).transpose(1, 2).flatten(2)

    modules = {'comfy': SimpleNamespace(model_management=mm, quant_ops=SimpleNamespace(
                   ck=SimpleNamespace(rms_rope_split_half_=lambda *args, **kwargs: None))),
               'comfy.cli_args': SimpleNamespace(args=cli),
               'comfy.ldm.modules.attention': SimpleNamespace(AttentionTensorContainer=lambda t: t, optimized_attention=attention),
               'comfy.patcher_extension': SimpleNamespace(WrappersMP=SimpleNamespace(DIFFUSION_MODEL='forward', OUTER_SAMPLE='sample'))}
    cache_spec = importlib.util.spec_from_file_location('refine.frozen_cache', ROOT / 'custom nodes/minimax_studio_refine/frozen_cache.py')
    cache = importlib.util.module_from_spec(cache_spec)
    with patch.dict(sys.modules, modules):
        cache_spec.loader.exec_module(cache)
    assert cache._host_available() > 0
    cache._host_available = lambda: 16 << 30
    assert cache._fits(2 << 30, 'cpu', 2 << 30)
    assert not cache._fits(10 << 30, 'cpu', 2 << 30)
    assert not cache._fits(0, 'cpu', 19 << 30)
    with patch.object(logging, 'warning') as warning:
        assert refine.MiniMaxStudioAudioCache().patch(None) == (None,)
        warning.assert_called_once()
    norm = SimpleNamespace(weight=torch.ones(64), eps=1e-6)

    class Attn:
        heads, head_dim, q_norm, k_norm, comfy_attention = 2, 64, norm, norm, object()
        qkv_proj = staticmethod(lambda h: h.repeat(1, 3))
        out_proj = staticmethod(lambda h: h)

        def __call__(self, h, **kwargs):
            return h + 1

    h3 = 'ldm/minimax/model.py'
    ops = core_methods(h3, ['_mod_row', '_mod_gate', '_mod_scale_shift'])
    block_forward = core_methods(h3, ['forward'], 'DiTBlock', **ops)['forward']
    zero, one = torch.zeros(1, 128), torch.ones(1, 128)

    class Block:
        attn = Attn()
        forward = block_forward
        norm1 = norm2 = staticmethod(torch.clone)
        mlp = staticmethod(torch.zeros_like)
        adaln_proj = staticmethod(lambda t: (zero, zero, one, zero, zero, one))

    class Model:
        model_options = {}
        blocks = [Block(), Block()]

        def clone(self):
            return Model()

        def get_model_object(self, name):
            return self

        def set_model_patch_replace(self, fn, *args):
            self.block = fn

        def add_wrapper_with_key(self, name, key, fn):
            setattr(self, name, fn)

    model = cache.patch_model(Model())
    state = model.block.__self__
    layout = SimpleNamespace(signature=(1, 2), segments=[(0, 1, 'text'), (1, 3, 'audio'), (3, 8, 'video')])
    x = [torch.ones(1), torch.ones(1)]
    sizes = []

    def network(x, timestep, context, opts, **kwargs):
        h = torch.ones(8, 128)
        for i, block in enumerate(model.blocks):
            opts['block_index'] = i

            def original(args):
                sizes.append(len(args['img']))
                return {'img': block.forward(args['img'], None, args['mod_segments'], torch.ones(1, 1, 1),
                                             transformer_options=opts, attention=args.get('attention'))}

            h = model.block({'img': h, 'layout': layout, 'transformer_options': opts,
                             'mod_segments': [(0, 1, 0), (1, 3, 0), (3, 8, 0)]}, {'original_block': original})['img']
        return h

    def step():
        assert cli.disable_comfy_compiler
        return model.forward(network, x, None, torch.ones(1), {'minimax_head_chunks': 2},
                             minimax_payload={'layout': layout}, denoise_mask=torch.zeros(1))

    def sample():
        assert torch.all(step() == 7) and len(state.cache) == 2
        result = step()
        assert torch.all(result[3:] == 1) and torch.isfinite(result).all()
        assert sizes == [8, 8, 2, 2] and calls == [(2, 8, 1)] * 4
        raise InterruptedError('cancel')

    try:
        model.sample(sample)
        raise AssertionError('interruption swallowed')
    except InterruptedError:
        assert not state.cache and not state.active and not cli.disable_comfy_compiler
    sizes.clear()
    available = iter([16 << 30, 128 << 20])
    cache._host_available = lambda: next(available)
    model.sample(lambda: (step(), step()))
    assert sizes == [8, 8, 8, 8] and not state.cache and not cli.disable_comfy_compiler
    print('PASS  INT4 RAM cache: full build, audio rows, split heads, interrupt cleanup, RAM/commit and VRAM fallback')


if __name__ == '__main__':
    check_audio_cache()
    check_grid()
    check_seams()
    check_audio()
    with tempfile.TemporaryDirectory(prefix='refine-') as folder:
        tmp = Path(folder)
        check_vhs(tmp, *check_files(tmp))
        check_offsets(tmp)
        check_audio_refine(tmp)
