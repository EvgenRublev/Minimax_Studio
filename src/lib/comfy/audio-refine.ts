export const AUDIO_SAMPLERS = ['euler', 'heun', 'res_multistep'] as const
export type AudioSampler = typeof AUDIO_SAMPLERS[number]
export type AudioMode = 'fix' | 'voice-over'
export interface AudioRefineOptions {
  cache?: boolean
  mode: AudioMode
  sampler: AudioSampler
  denoise: number
  refs: string[]
}
export const AUDIO_DEFAULTS = { mode: 'fix' as AudioMode, sampler: 'euler' as AudioSampler, denoise: 0.4, steps: 6, cache: false }
export const AUDIO_REF_FILE = /\.(wav|mp3|flac|ogg|m4a|opus|aac)$/i
export const AUDIO_FIX_PROMPT = 'Clear, natural sound synchronized with the scene. Preserve the voices, words, timing and ambience of the recording.'

export interface AudioRefineGraph extends AudioRefineOptions {
  fromOutput: boolean
  duration: number
}

/** Видео — контекст H3. В MP4 копируется оригинальный видеопоток. */
export function audioRefineNodes(audio: AudioRefineGraph, video: string, width: number, height: number,
  frames: number, prompt: string, steps: number, seed: number, sub: string) {
  const fix = audio.mode === 'fix'
  const source = { video, from_output: audio.fromOutput }
  const model = [audio.cache ? 'a_cache' : '46:37', 0]
  const refInputs: Record<string, [string, number]> = {}
  const refs: Record<string, unknown> = {}
  audio.refs.forEach((name, i) => {
    const id = `a_ref_${i}`
    refs[id] = { class_type: 'LoadAudio', inputs: { audio: name } }
    refInputs[`ref_audios.ref_audio_${i}`] = [id, 0]
    if (!prompt.includes(`<Audio ${i + 1}>`)) prompt += `\nSound reference: <Audio ${i + 1}>.`
  })
  return {
    ...refs,
    ...(audio.cache && { a_cache: { class_type: 'MiniMaxStudioAudioCache', inputs: { model: ['46:37', 0] } } }),
    '46:4': { class_type: 'VAELoader', inputs: { vae_name: 'minimax_h3_audio_vae_fp32.safetensors' } },
    r_src: { class_type: 'MiniMaxStudioAudioSource', inputs: {
      ...source, vae: ['46:3', 0], width, height, expected_frames: frames, with_audio: fix,
    } },
    ...(fix ? { r_aenc: { class_type: 'MiniMaxStudioRefineAudio', inputs: {
      audio: ['r_src', 2], vae: ['46:4', 0], grid: ['r_src', 1],
    } } } : {}),
    a_mask: { class_type: 'MiniMaxStudioAudioRefineMask', inputs: {
      video: ['r_src', 0], grid: ['r_src', 1], ...(fix && { audio: ['r_aenc', 0] }),
    } },
    // Нужен только conditioning, не второй полноразмерный пустой AV-латент.
    '46:11r': { class_type: 'MiniMaxH3ReferenceToVideo', inputs: {
      prompt, width, height, length: 5, clip: ['46:15', 0], ref_image_size: 'match',
      ...(audio.refs.length > 0 && { audio_vae: ['46:4', 0] }), ...refInputs,
    } },
    r_rst_pre: { class_type: 'MiniMaxStudioVRAMReset', inputs: {
      flow: ['a_mask', 0], gate: ['46:11r', 0], label: 'Audio Refine → H3',
    } },
    '46:31': { class_type: 'RandomNoise', inputs: { noise_seed: seed } },
    '46:18': { class_type: 'KSamplerSelect', inputs: { sampler_name: audio.sampler } },
    '46:33': { class_type: 'BasicScheduler', inputs: {
      model, scheduler: 'simple', steps, denoise: fix ? audio.denoise : 1,
    } },
    '46:29': { class_type: 'BasicGuider', inputs: { model, conditioning: ['46:11r', 0] } },
    '46:21': { class_type: 'SamplerCustomAdvanced', inputs: {
      noise: ['46:31', 0], guider: ['46:29', 0], sampler: ['46:18', 0],
      sigmas: ['46:33', 0], latent_image: ['r_rst_pre', 0],
    } },
    r_rst: { class_type: 'MiniMaxStudioVRAMReset', inputs: { flow: ['46:21', 0], label: 'Audio Refine → VAE' } },
    '46:14': { class_type: 'VAEDecodeAudio', inputs: { samples: ['r_rst', 0], vae: ['46:4', 0] } },
    '45': { class_type: 'MiniMaxStudioAudioSave', inputs: {
      ...source, version: ['r_src', 3], audio: ['46:14', 0], duration: audio.duration,
      filename_prefix: `${sub}Minimax_Studio_refine_audio`,
    } },
  }
}
