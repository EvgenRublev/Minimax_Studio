"""MiniMax H3 Studio: bounded RGB buffers around a continuous H3 latent (1442)."""

import logging
import os
import subprocess
import tempfile
import uuid
from contextlib import closing

import av
import folder_paths
import imageio_ffmpeg
import node_helpers
import nodes
import torch
from comfy.audio import resample
from comfy.nested_tensor import NestedTensor
from comfy.model_management import throw_exception_if_processing_interrupted
from comfy.utils import ProgressBar


def _source(name, from_output=False):
    root = os.path.realpath(folder_paths.get_output_directory() if from_output else folder_paths.get_input_directory())
    path = os.path.realpath(os.path.join(root, name))
    if (not name or (not from_output and os.path.basename(name) != name)
            or os.path.isabs(name) or ':' in name or '..' in name.replace('\\', '/').split('/')
            or os.path.commonpath([root, path]) != root or not os.path.isfile(path)):
        raise ValueError('Refine: исходное видео не найдено')
    return path


def _ffmpeg(path):
    return [imageio_ffmpeg.get_ffmpeg_exe(), '-nostdin', '-v', 'error', '-xerror',
            '-copyts', '-protocol_whitelist', 'file,pipe', '-i', path]


def _frames(path, width, height, skip, cap, first_only=False):
    # Use PTS (also for VFR). Only filtered RGB frames cross the pipe.
    filters = [] if first_only else ['setpts=PTS-STARTPTS', 'fps=24:round=near']
    if skip:
        filters.append(f'trim=start_frame={skip}')
    filters.append(f'scale={width}:{height}:flags=lanczos')
    args = _ffmpeg(path) + ['-map', '0:v:0', '-an', '-vf', ','.join(filters)]
    if cap:
        args += ['-frames:v', str(cap)]
    args += ['-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1']
    size = width * height * 3
    has_frame = False
    with tempfile.TemporaryFile() as errors, subprocess.Popen(
        args, stdout=subprocess.PIPE, stderr=errors,
        creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
    ) as proc:
        try:
            while True:
                throw_exception_if_processing_interrupted()
                data = bytearray(size)
                read = proc.stdout.readinto(data)
                if not read:
                    break
                if read != size:
                    raise ValueError('Refine: неполный кадр от FFmpeg')
                has_frame = True
                yield torch.frombuffer(data, dtype=torch.uint8).reshape(height, width, 3)
            if proc.wait():
                errors.seek(0)
                raise ValueError('Refine: ' + errors.read(500).decode('utf-8', 'replace'))
        finally:
            if proc.poll() is None:
                proc.kill()
    # A sub-half-frame source (e.g. one frame at 60 fps) rounds to zero.
    if not has_frame and not skip and not first_only:
        yield from _frames(path, width, height, 0, 1, first_only=True)


def _audio(path, skip, frames, grid, require_track=False):
    with av.open(path, options={'protocol_whitelist': 'file,pipe'}) as media:
        video = media.streams.video[0]
        video_start = float((video.start_time or 0) * video.time_base)
        stream = next(iter(media.streams.audio), None)
        if stream is None and require_track:
            raise ValueError('Refine: звуковая дорожка не найдена. Выберите «Новая озвучка».')
        rate = stream.rate if stream else 32000
        channels = 1 if stream and stream.channels == 1 else 2
    count = round(frames * rate / 24)
    # The sampler needs the padded duration. The muxer only sees real samples.
    wave = torch.zeros((1, channels, round(grid * rate / 24)), dtype=torch.float32)
    if stream is not None:
        # Match setpts=PTS-STARTPTS on the video. Preserve initial silence
        # when the audio starts late, or discard sound before the first frame.
        sync = f'asetpts=PTS-({video_start:.9f})/TB,aresample=async=1:first_pts=0'
        args = _ffmpeg(path) + ['-map', '0:a:0', '-vn', '-af', sync, '-ss', str(skip / 24),
                                '-t', str(frames / 24), '-ac', str(channels), '-ar', str(rate),
                                '-f', 'f32le', 'pipe:1']
        result = subprocess.run(args, capture_output=True, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        if result.returncode:
            raise ValueError('Refine: ' + result.stderr[:500].decode('utf-8', 'replace'))
        if result.stdout:
            data = torch.frombuffer(bytearray(result.stdout), dtype=torch.float32).view(-1, channels)[:count]
            wave[0, :, :len(data)] = data.T
    return ({'waveform': wave[:, :, :count], 'sample_rate': rate},
            {'waveform': wave, 'sample_rate': rate})


def _encode(frames, vae, width, height, measure, expected_frames=0):
    # H3: 17k+5 frames -> 5k+2 tokens. Only the final block may contribute
    # the two tokens computed with right padding (see H3 encode_temporal).
    block = torch.empty((22, height, width, 3), dtype=torch.float32)
    used = count = 0
    parts, stats = [], []
    progress = ProgressBar(expected_frames) if expected_frames else None
    first = None
    while True:
        start = used
        while used < 22:
            frame = next(frames, None)
            if frame is None:
                break
            block[used].copy_(frame).div_(255)
            used += 1
            count += 1
        if used == start:
            break
        if first is None:
            first = block[:1].clone()
        if used < 22:
            # Repeat the tail, including for sources shorter than the pad.
            pad = 22 - used
            for i in range(pad):
                block[used + i].copy_(block[max(0, used - pad) + i % used])
        if measure:
            for batch in block[start:].split(4):
                gray = batch.mean(-1).unsqueeze(1)
                energy = (4 * gray[:, :, 1:-1, 1:-1] - gray[:, :, :-2, 1:-1]
                          - gray[:, :, 2:, 1:-1] - gray[:, :, 1:-1, :-2] - gray[:, :, 1:-1, 2:]).square()
                kernel = (min(128, height - 2), min(128, width - 2))
                stats.append(torch.nn.functional.avg_pool2d(energy, kernel, ceil_mode=True,
                                                             count_include_pad=False).squeeze(1))
        latent = vae.encode(block).cpu()
        if latent.shape[2] != 7:
            raise ValueError('Refine: неверная временная сетка VAE H3')
        parts.append(latent[:, :, :5].clone())
        if progress is not None:
            progress.update_absolute(count, max(count, expected_frames))
        if used < 22:
            break
        block[:5].copy_(block[17:])
        used = 5
    if not count:
        raise ValueError('Refine: не удалось прочитать кадры видео')
    grid = 17 * len(parts) + 5
    parts.append(latent[:, :, 5:])
    evidence = {'blocks': torch.cat(stats), 'px_x': 128, 'px_y': 128} if stats else {}
    return {'samples': torch.cat(parts, dim=2)}, first, count, grid, evidence


class MiniMaxStudioRefineEncode:
    CATEGORY = 'MiniMax Studio'
    FUNCTION = 'encode'
    RETURN_TYPES = ('LATENT', 'IMAGE', 'AUDIO', 'INT', 'INT', 'AUDIO', 'H3_REFINE_STATS')
    RETURN_NAMES = ('video', 'first', 'audio', 'frames', 'grid', 'guide_audio', 'stats')

    @classmethod
    def INPUT_TYPES(cls):
        return {'required': {
            'video': ('STRING',), 'vae': ('VAE',),
            'width': ('INT', {'min': 32, 'max': 16384}), 'height': ('INT', {'min': 32, 'max': 16384}),
            'skip': ('INT', {'min': 0}), 'cap': ('INT', {'min': 0}),
            'measure': ('BOOLEAN',), 'with_audio': ('BOOLEAN',),
        }, 'optional': {'expected_frames': ('INT', {'min': 0})}}

    @classmethod
    def IS_CHANGED(cls, video, **kwargs):
        stat = os.stat(_source(video))
        return (stat.st_size, stat.st_mtime_ns)

    def encode(self, video, vae, width, height, skip, cap, measure, with_audio, expected_frames=0):
        path = _source(video)
        with closing(_frames(path, width, height, skip, cap)) as frames:
            latent, first, count, grid, stats = _encode(frames, vae, width, height, measure, expected_frames)
        audio, guide_audio = _audio(path, skip, count, grid) if with_audio else (None, None)
        return latent, first, audio, count, grid, guide_audio, stats


class MiniMaxStudioAudioSource:
    """Encode only the conditioning video and, for partial denoise, the current soundtrack."""
    CATEGORY = 'MiniMax Studio'
    FUNCTION = 'encode'
    RETURN_TYPES = ('LATENT', 'INT', 'AUDIO', 'STRING')
    RETURN_NAMES = ('video', 'grid', 'audio', 'version')

    @classmethod
    def INPUT_TYPES(cls):
        return {'required': {
            'video': ('STRING',), 'from_output': ('BOOLEAN',), 'vae': ('VAE',),
            'width': ('INT', {'min': 32, 'max': 16384}), 'height': ('INT', {'min': 32, 'max': 16384}),
            'expected_frames': ('INT', {'min': 1, 'max': 3592}), 'with_audio': ('BOOLEAN',),
        }}

    @classmethod
    def IS_CHANGED(cls, video, from_output, **kwargs):
        stat = os.stat(_source(video, from_output))
        return f'{stat.st_size}:{stat.st_mtime_ns}'

    def encode(self, video, from_output, vae, width, height, expected_frames, with_audio):
        path = _source(video, from_output)
        version = self.IS_CHANGED(video, from_output)
        with closing(_frames(path, width, height, 0, 3593)) as frames:
            latent, _, count, grid, _ = _encode(frames, vae, width, height, False, expected_frames)
        if count > 3592 or abs(expected_frames - count) > 1:
            raise ValueError('Refine: проверьте длительность исходного видео')
        audio = _audio(path, 0, count, grid, require_track=True)[1] if with_audio else None
        return latent, grid, audio, version


class MiniMaxStudioAudioRefineMask:
    CATEGORY = 'MiniMax Studio'
    FUNCTION = 'mask'
    RETURN_TYPES = ('LATENT',)

    @classmethod
    def INPUT_TYPES(cls):
        return {'required': {'video': ('LATENT',), 'grid': ('INT', {'min': 22})},
                'optional': {'audio': ('LATENT',)}}

    def mask(self, video, grid, audio=None):
        v = video['samples']
        tokens = round(grid * 40 / 24)
        if v.ndim != 5 or v.shape[1] != 24 or (v.shape[2] - 2) * 17 != (grid - 5) * 5:
            raise ValueError('Refine: нужен видеолатент H3 на сетке исходного ролика')
        shape = (v.shape[0], 32, 2, tokens)
        a = audio['samples'] if audio is not None else v.new_zeros(shape)
        if a.shape != shape:
            raise ValueError('Refine: длительность аудио не совпадает с видео')
        return ({'samples': NestedTensor((v, a)),
                 'noise_mask': NestedTensor((torch.zeros_like(v[:, :1]), torch.ones_like(a[:, :1])))},)


class MiniMaxStudioAudioCache:
    CATEGORY = 'MiniMax Studio'
    FUNCTION = 'patch'
    RETURN_TYPES = ('MODEL',)

    @classmethod
    def INPUT_TYPES(cls):
        return {'required': {'model': ('MODEL',)}}

    def patch(self, model):
        try:
            # Lazy: the optional accelerator must not affect video/photo or rollback cores.
            from .frozen_cache import patch_model
            return (patch_model(model),)
        except (ImportError, AttributeError, RuntimeError, TypeError, ValueError) as error:
            logging.warning('Audio Refine: cache unavailable, using exact sampling: %s', error)
            return (model,)


class MiniMaxStudioAudioSave:
    CATEGORY = 'MiniMax Studio'
    FUNCTION = 'save'
    RETURN_TYPES = ()
    OUTPUT_NODE = True

    @classmethod
    def INPUT_TYPES(cls):
        return {'required': {
            'video': ('STRING',), 'from_output': ('BOOLEAN',), 'version': ('STRING',),
            'audio': ('AUDIO',), 'duration': ('FLOAT', {'min': 0.001, 'max': 150.0}),
            'filename_prefix': ('STRING',),
        }}

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        return float('nan')  # A repeated seed still saves a separate result.

    def save(self, video, from_output, version, audio, duration, filename_prefix):
        path = _source(video, from_output)
        def check_version():
            if MiniMaxStudioAudioSource.IS_CHANGED(video, from_output) != version:
                raise ValueError('Refine: исходник изменился. Выберите видео заново.')
        check_version()
        root = os.path.realpath(folder_paths.get_output_directory())
        prefix = os.path.realpath(os.path.join(root, filename_prefix))
        if os.path.commonpath([root, prefix]) != root or os.path.basename(prefix) != 'Minimax_Studio_refine_audio':
            raise ValueError('Refine: неверная папка результата')
        directory, base, counter, subfolder, _ = folder_paths.get_save_image_path(filename_prefix, root)
        filename = f'{base}_{counter:05}_{uuid.uuid4().hex[:8]}-audio.mp4'
        output = os.path.join(directory, filename)
        temp = output + '.part'
        wave = audio['waveform'][0].detach().float().cpu()
        rate = int(audio['sample_rate'])
        if wave.ndim != 2 or wave.shape[0] not in (1, 2) or not wave.shape[1] or not torch.isfinite(wave).all():
            raise ValueError('Refine: модель вернула некорректную звуковую дорожку')
        # The encoder aligns audio to the first picture. The old audio may have
        # started earlier, so the container start is not a reliable origin.
        with av.open(path, options={'protocol_whitelist': 'file,pipe'}) as media:
            stream = media.streams.video[0]
            video_start = float((stream.start_time or 0) * stream.time_base)
        # Only trim/pad the audio. -shortest can silently cut off the last video packets.
        args = [imageio_ffmpeg.get_ffmpeg_exe(), '-nostdin', '-v', 'error', '-xerror', '-n',
                '-copyts', '-itsoffset', f'{-video_start:.9f}',
                '-protocol_whitelist', 'file,pipe', '-i', path, '-f', 'f32le', '-ar', str(rate),
                '-ac', str(wave.shape[0]), '-i', 'pipe:0', '-map', '0:v:0', '-map', '1:a:0',
                '-c:v', 'copy', '-af', f'apad,atrim=end_sample={round(duration * rate)}',
                 '-c:a', 'aac', '-ac', '2', '-b:a', '192k', '-movflags', '+faststart', '-f', 'mp4', temp]
        try:
            throw_exception_if_processing_interrupted()
            result = subprocess.run(args, input=wave.T.contiguous().numpy().tobytes(), capture_output=True,
                                    creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
            if result.returncode:
                raise ValueError('Refine: не удалось сохранить видеопоток в MP4. ' + result.stderr[:350].decode('utf-8', 'replace'))
            throw_exception_if_processing_interrupted()
            check_version()
            os.rename(temp, output)
        finally:
            if os.path.exists(temp):
                os.remove(temp)
        return {'ui': {'gifs': [{'filename': filename, 'subfolder': subfolder, 'type': 'output', 'format': 'video/mp4'}]}}


class MiniMaxStudioRefineAudio:
    """One H3 audio latent for the AV seed and the matching frame-zero guide."""

    CATEGORY = 'MiniMax Studio'
    FUNCTION = 'encode'
    RETURN_TYPES = ('LATENT',)

    @classmethod
    def INPUT_TYPES(cls):
        return {'required': {'audio': ('AUDIO',), 'vae': ('VAE',), 'grid': ('INT', {'min': 1})}}

    def encode(self, audio, vae, grid):
        # H3 temporal_shape: 40 audio tokens/s, 800 samples/token at 32 kHz.
        tokens = round(grid * 40 / 24)
        wave = resample(audio['waveform'], audio['sample_rate'], 32000)
        length = tokens * 800
        if wave.size(-1) < length:
            wave = torch.nn.functional.pad(wave, (0, length - wave.size(-1)))
        wave = wave[..., :length].expand(-1, 2, -1).movedim(1, -1)
        # Ten seconds of output, with a second of context on either side.
        parts = []
        progress = ProgressBar(tokens)
        for start in range(0, tokens, 400):
            throw_exception_if_processing_interrupted()
            end = min(start + 400, tokens)
            left, right = max(0, start - 40), min(tokens, end + 40)
            latent = vae.encode(wave[:, left * 800:right * 800])
            if latent.size(-1) != right - left:
                raise ValueError('Refine: неверная длина аудиолатента H3')
            parts.append(latent[..., start - left:end - left].cpu().clone())
            progress.update_absolute(end)
        return ({'samples': torch.cat(parts, dim=-1)},)


class MiniMaxStudioRefineGuide:
    CATEGORY = 'MiniMax Studio'
    FUNCTION = 'guide'
    RETURN_TYPES = ('CONDITIONING',)

    @classmethod
    def INPUT_TYPES(cls):
        return {'required': {'positive': ('CONDITIONING',)}, 'optional': {
            'video': ('LATENT',), 'stats': ('H3_REFINE_STATS',), 'audio': ('LATENT',)}}

    def guide(self, positive, video=None, stats=None, audio=None):
        keyframes = list(positive[0][1].get('minimax_keyframes', []))
        if video is not None:
            keyframes.append({'resolved_frame_index': 0, 'latent': video['samples']})
        if audio is not None:
            keyframes.append({'resolved_frame_index': 0, 'audio_latent': audio['samples']})
        values = {'minimax_keyframes': keyframes}
        if stats:
            values['tessera_flat_stats'] = stats
        return (node_helpers.conditioning_set_values(positive, values),)


def _decode(samples, vae):
    z = samples['samples']
    if z.is_nested:
        z = z.tensors[0]
    blocks, remainder = divmod(z.shape[2] - 2, 5)
    if remainder or blocks < 1:
        raise ValueError('Refine: неверная длина латента H3')
    for b in range(blocks):
        throw_exception_if_processing_interrupted()
        # Decode with the preceding block. Its final five pixels in time are
        # provisional: keep them only after H3 blends both sides of the seam.
        pixels = vae.decode(z[:, :, 5 * max(0, b - 1):2 + 5 * (b + 1)])
        if pixels.ndim == 5:
            pixels = pixels.flatten(0, 1)
        if len(pixels) != (39 if b else 22):
            raise ValueError('Refine: декодер вернул неполный блок видео')
        yield from pixels[17 if b else 0:None if b == blocks - 1 else -5]
        del pixels


class _OutputFrames:
    """VHS reads len(), the first image for dimensions, then one iterator."""

    def __init__(self, frames, count, width, height, x, y):
        self.count = count
        self.frames = self._crop(iter(frames), width, height, x, y)
        # Do not pin the whole first decoded segment while VHS writes the rest.
        self.first = next(self.frames).clone()

    def _crop(self, frames, width, height, x, y):
        for _ in range(self.count):
            frame = next(frames, None)
            if frame is None or frame.shape[0] < y + height or frame.shape[1] < x + width:
                raise ValueError('Refine: декодер не вернул все кадры нужного размера')
            yield frame[y:y + height, x:x + width, :3].cpu()

    def __len__(self):
        return self.count

    def __getitem__(self, index):
        if index != 0:
            raise IndexError(index)
        return self.first

    def __iter__(self):
        yield self.first
        yield from self.frames


class MiniMaxStudioRefineSave:
    CATEGORY = 'MiniMax Studio'
    FUNCTION = 'save'
    RETURN_TYPES = ('VHS_FILENAMES',)
    OUTPUT_NODE = True

    @classmethod
    def INPUT_TYPES(cls):
        return {'required': {
            'frames': ('INT', {'min': 1}), 'audio': ('AUDIO',), 'filename_prefix': ('STRING',),
            'width': ('INT', {'min': 1}), 'height': ('INT', {'min': 1}),
            'x': ('INT', {'min': 0}), 'y': ('INT', {'min': 0}),
            'format': (['video/h264-mp4', 'video/h265-mp4', 'video/nvenc_h264-mp4', 'video/nvenc_h265-mp4'],),
        }, 'optional': {
            'samples': ('LATENT',), 'vae': ('VAE',), 'images': ('IMAGE',),
            'crf': ('INT',), 'bitrate': ('INT',),
        }, 'hidden': {'unique_id': 'UNIQUE_ID', 'extra_pnginfo': 'EXTRA_PNGINFO'}}

    def save(self, frames, audio, filename_prefix, width, height, x, y, format,
             samples=None, vae=None, images=None, crf=12, bitrate=16, unique_id=None, extra_pnginfo=None):
        source = _decode(samples, vae) if images is None else images
        stream = _OutputFrames(source, frames, width, height, x, y)
        settings = {'bitrate': bitrate, 'megabit': True} if 'nvenc' in format else {'crf': crf}
        if format == 'video/h264-mp4':
            settings['trim_to_audio'] = False
        # Reuse VHS's output naming, selected encoder, audio mux and history.
        combine = nodes.NODE_CLASS_MAPPINGS['VHS_VideoCombine']()
        return combine.combine_video(frame_rate=24, loop_count=0, images=stream, audio=audio,
                                     filename_prefix=filename_prefix, format=format, pix_fmt='yuv420p',
                                     save_metadata=False, save_output=True, pingpong=False,
                                     extra_pnginfo=extra_pnginfo, unique_id=unique_id, **settings)


NODE_CLASS_MAPPINGS = {
    'MiniMaxStudioAudioSource': MiniMaxStudioAudioSource,
    'MiniMaxStudioAudioCache': MiniMaxStudioAudioCache,
    'MiniMaxStudioAudioRefineMask': MiniMaxStudioAudioRefineMask,
    'MiniMaxStudioAudioSave': MiniMaxStudioAudioSave,
    'MiniMaxStudioRefineEncode': MiniMaxStudioRefineEncode,
    'MiniMaxStudioRefineAudio': MiniMaxStudioRefineAudio,
    'MiniMaxStudioRefineGuide': MiniMaxStudioRefineGuide,
    'MiniMaxStudioRefineSave': MiniMaxStudioRefineSave,
}
