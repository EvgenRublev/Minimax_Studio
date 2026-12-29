/** (правка 1453) Предпросмотр монтажки до экспорта. Для одного кадра открываем
 * только видимые в этот момент источники. Никаких временных MP4 и аудиопотоков. */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { renderGrainFilter } from '@/lib/montage-grain'

const run = promisify(execFile)

export type FrameClip = {
  src: string; width: number; height: number; fit: string; layer: boolean
  at: number; end: number; start: number; speed: number; grain?: number | null
  filters: string[]
  firstPts?: number
}

function input(c: FrameClip, seconds: number, duration?: number) {
  const from = c.start + seconds
  return ['-threads', '1', ...(from > 0.001 ? ['-ss', from.toFixed(4)] : []),
    ...(duration === undefined ? [] : ['-t', duration.toFixed(4)]), '-i', c.src]
}

/** При -ss между двумя исходными кадрами первый PTS может быть ненулевым.
 * Сохраняем его на время запроса, чтобы fps брал те же кадры, что и экспорт,
 * даже после перемотки или при переменной частоте исходника. */
async function firstPts(ffmpeg: string, c: FrameClip, signal: AbortSignal) {
  if (c.firstPts !== undefined) return c.firstPts
  const { stderr } = await run(ffmpeg, ['-nostdin', '-hide_banner', '-nostats', ...input(c, 0),
    '-map', '0:v:0', '-an', '-vf', 'showinfo=checksum=0', '-frames:v', '1', '-f', 'null', '-'],
  { windowsHide: true, timeout: 10000, signal })
  const pts = /Parsed_showinfo[^\n]*?\bn:\s*0\s+pts:\s*(-?\d+)/.exec(stderr)
  if (!pts) throw new Error('Не удалось определить время первого кадра клипа')
  c.firstPts = Number(pts[1])
  return c.firstPts
}

/** В порядке наложения: V1 + видимые слои снизу вверх. */
export async function montageFrame(ffmpeg: string, clips: FrameClip[], at: number,
  width: number, height: number, fps: number, signal: AbortSignal) {
  const visible: FrameClip[] = []
  for (const c of clips) {
    if (at < c.at - 1e-7 || at >= c.end - 1e-7) continue
    if (!c.layer || c.fit !== 'contain' || c.width * height === c.height * width) visible.length = 0
    visible.push(c)
  }
  const scale = Math.min(1, 960 / Math.max(width, height))
  const even = (x: number) => Math.max(2, Math.floor(x / 2) * 2)
  const w = even(width * scale), h = even(height * scale)
  const args = ['-nostdin', '-v', 'error', '-filter_complex_threads', '1']
  const graph = [`color=black:s=${w}x${h}:r=${fps}:d=1,format=yuv420p[base0]`]
  for (const [i, c] of visible.entries()) {
    // Перемотка на целые секунды с запасом до целевого кадра. Переносим
    // PTS в начало подрезанного клипа до смены скорости и ресемпла fps.
    // У слоёв setpts=PTS+at/TB в экспорте отбрасывает дробную часть сдвига.
    const frame = c.layer ? Math.round(at * fps) - Math.floor(c.at * fps)
      : Math.max(0, Math.floor((at - c.at) * fps + 1e-6))
    const offset = Math.max(0, Math.floor(frame * c.speed / fps - 0.5))
    const pts = offset ? `PTS+round(${offset}/TB)-(${await firstPts(ffmpeg, c, signal)})` : 'PTS-STARTPTS'
    const remaining = (c.end - c.at) * c.speed - offset
    args.push(...input(c, offset, remaining))
    const filters = [
      `setpts=(${pts})/${c.speed}`, 'tpad=stop_mode=clone:stop_duration=2', `fps=${fps}`,
      `trim=start_pts=${frame}:end_pts=${frame + 1}`, 'setpts=PTS-STARTPTS', ...c.filters, 'setsar=1',
    ]
    const ratio = Math.min(w / c.width, h / c.height)
    const contain = `scale=${even(c.width * ratio)}:${even(c.height * ratio)}`
    const cover = `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}`
    const start = `[${i}:v]${filters.join(',')}`
    const grain = renderGrainFilter(c.grain)
    const tail = `setsar=1,format=yuv420p${grain ? `,${grain}` : ''}[img${i}]`
    if (c.fit === 'blur') {
      graph.push(`${start},split=2[bg${i}][fg${i}]`, `[bg${i}]${cover},gblur=sigma=20[blur${i}]`,
        `[fg${i}]${contain}[center${i}]`, `[blur${i}][center${i}]overlay=(W-w)/2:(H-h)/2,${tail}`)
    } else {
      const fit = c.fit === 'cover' ? cover : c.fit === 'contain' ? contain : `scale=${w}:${h}`
      graph.push(`${start},${fit},${tail}`)
    }
    graph.push(`[base${i}][img${i}]overlay=(W-w)/2:(H-h)/2:shortest=1[base${i + 1}]`)
  }
  args.push('-filter_complex', graph.join(';'), '-map', `[base${visible.length}]`, '-an', '-frames:v', '1',
    '-threads', '1', '-c:v', 'mjpeg', '-q:v', '3', '-f', 'image2pipe', 'pipe:1')
  const { stdout } = await run(ffmpeg, args, { encoding: 'buffer', windowsHide: true, timeout: 15000, maxBuffer: 4 * 1024 * 1024, signal })
  if (stdout[0] !== 0xff || stdout[1] !== 0xd8) throw new Error(`Не удалось прочитать кадр на ${at} с`)
  return { at, width: w, height: h, jpeg: stdout.toString('base64') }
}
