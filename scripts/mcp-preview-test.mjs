/** (правка 1451) Часть mcp-tools-test.mjs. Только локальные тестовые данные. */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { main, rpc } from './mcp-agent.mjs'

export async function testMcpPreview({ ROOT, cache, loadTs, check }) {
  const src = (name) => path.join(ROOT, 'src', name + '.ts')
  const jobId = 'from-ui+test'
  const config = { livePreview: true, comfyRoot: path.join(ROOT, 'ComfyUI') }
  const base = 'http://127.0.0.1:3000'
  let frame = null
  let status = 'running'
  let failPreview = false
  let previewCalls = 0
  let nextFrame = null
  let writes = 0
  let cover = null
  cache.set(src('lib/mcp/config'), { exports: {
    getStudioBaseUrl: () => base, getStudioVersion: () => '1.0.0', readMcpSettings: () => ({ enabled: true }),
  } })
  cache.set(src('lib/app-config'), { exports: { getAppConfig: () => config } })
  cache.set(src('lib/comfy/progress-tracker'), { exports: {
    getPreview: (id) => id === jobId ? frame : null, getStageInfo: () => ({ stage: 2, step: 1 }),
  } })
  const mcp = loadTs(src('app/api/mcp/route')).exports
  const preview = loadTs(src('app/api/comfy/preview/route')).exports
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const req = new Request(url, init)
    if (url === (process.env.MINIMAX_MCP_URL || base + '/api/mcp').trim()) {
      return mcp.POST(new Request(base + '/api/mcp', init))
    }
    if (req.method !== 'GET') writes++
    const { pathname, searchParams } = new URL(req.url)
    if (pathname === '/api/comfy/active') return Response.json({ ok: true, prompts: [jobId, 'queued-id'] })
    if (pathname === '/api/comfy/status') return Response.json({
      status, outputs: status === 'done' ? [{ filename: 'finished.mp4' }] : [],
    })
    if (pathname === '/api/comfy/progress') return Response.json({ progress: { percent: 61 }, stage: 2, step: 1 })
    if (pathname === '/api/comfy/file') return new Response(cover, { headers: { 'Content-Type': 'image/jpeg' } })
    if (pathname === '/api/comfy/preview') {
      previewCalls++
      if (failPreview) return Response.json({ error: 'preview down' }, { status: 503 })
      const res = await preview.GET(req)
      if (nextFrame && searchParams.has('after')) { frame = nextFrame; nextFrame = null }
      return res
    }
    return Response.json({ ok: true })
  }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-frames-'))
  try {
    config.outputDir = temp
    const call = (name, args = {}) => rpc('tools/call', { name, arguments: args })
    const tools = await rpc('tools/list', {})
    const schema = tools.tools.find((t) => t.name === 'studio_get_job').inputSchema.properties
    check(schema.include_preview && schema.preview_after && schema.preview_frames.maximum === 8,
      'MCP tools/list: опубликованы параметры живого превью')
    const id = (await call('studio_status')).structuredContent.active_jobs.job_ids[0]
    check(id === jobId, 'MCP: идентификатор задачи из интерфейса доступен через studio_status')
    const job = (args = {}) => call('studio_get_job', { job_id: id, ...args })
    const live = (args = {}) => job({ include_preview: true, ...args })
    const noImages = (r, why) => r.structuredContent?.preview_status === why && r.structuredContent.preview === null
      && r.content.length === 1 && !r.isError
    const plain = await job()
    check(!('preview' in plain.structuredContent) && plain.content.length === 1 && !previewCalls,
      'MCP: обычный опрос не обращается за превью')
    status = 'queued'
    check(noImages(await live(), 'queued') && !previewCalls, 'MCP: очередь без чужого превью')
    status = 'running'
    config.livePreview = false
    check(noImages(await live(), 'disabled') && !previewCalls, 'MCP: отключённое превью не запрашивается')
    config.livePreview = true
    check(noImages(await live(), 'pending'), 'MCP: до первого шага картинка не обязательна')
    const width = 64, height = 32
    const raw = { width, height, channels: 3 }
    const pixels = (v) => Buffer.alloc(width * height * 3, v)
    const jpeg = await sharp(pixels(90), { raw }).jpeg().toBuffer()
    cover = jpeg
    const entry = (mime, bytes) => ({ mime, image: bytes.toString('base64'), width, height, step: 3, total: 6, stage: 1, timestamp: 1000 })
    frame = { ...entry('image/jpeg', jpeg), step: 0 }
    check(noImages(await live(), 'pending'), 'MCP: шум KJ на шаге 0 скрыт маршрутом превью')
    frame.step = 3
    const photo = await live()
    const data = photo.structuredContent
    check(data.status === 'running' && data.progress_percent === 61 && data.stage === 2 && data.step === 1
      && data.preview?.pass === 1 && data.preview?.step === 3 && data.preview?.steps_total === 6
      && photo.content[1]?.type === 'image' && photo.content[1].data === frame.image
      && !JSON.stringify(data).includes(frame.image) && !photo.content[0].text.includes(frame.image),
      'MCP: JPEG в image, шаг картинки отделён от текущего шага, в JSON нет base64')
    check(noImages(await live({ job_id: 'other-job' }), 'pending'), 'MCP: кадр привязан к запрошенному job_id')
    check(noImages(await job({ preview_after: 1000 }), 'unchanged'), 'MCP: повтор секвенции исключён')
    const filtered = await (await preview.GET(new Request(`${base}/api/comfy/preview?prompt_id=${encodeURIComponent(id)}&after=1000`))).json()
    check(filtered.unchanged && filtered.preview === null, 'API превью: при ожидании повтора не передаём байты в MCP')
    nextFrame = { ...entry('image/png', await sharp(pixels(160), { raw }).png().toBuffer()), step: 0, total: 0, timestamp: 2000 }
    const updated = await job({ preview_after: 1000, wait_seconds: 1 })
    check(updated.structuredContent.preview?.timestamp === 2000 && updated.content[1]?.mimeType === 'image/jpeg',
      'MCP: ожидание нового превью и обычный PNG при step=total=0')

    const levels = [10, 40, 70, 100, 130, 160, 190, 220]
    const sequence = Buffer.concat(levels.map(pixels))
    const webp = await sharp(sequence, { raw: { ...raw, height: height * levels.length, pageHeight: height } })
      .webp({ lossless: true, delay: levels.map(() => 100) }).toBuffer()
    const verifySequence = async (result, numbers, format) => {
      const p = result.structuredContent?.preview
      const images = result.content.filter((b) => b.type === 'image')
      let ok = p?.source_mime === format && p?.source_frames === 8 && p?.frame_numbers.join() === numbers.join()
        && images.length === numbers.length && p.width === width && p.height === height
      for (const [i, image] of images.entries()) {
        const jpg = sharp(Buffer.from(image.data, 'base64'))
        const color = (await jpg.raw().toBuffer())[0]
        ok &&= image.mimeType === 'image/jpeg' && (await jpg.metadata()).format === 'jpeg'
          && Math.abs(color - levels[numbers[i] - 1]) < 6
      }
      check(ok, `MCP: ${format} → JPEG, порядок проверен по пикселям [${numbers}]`)
    }
    frame = entry('image/webp', webp)
    await verifySequence(await live(), [1, 3, 6, 8], frame.mime)
    await verifySequence(await job({ preview_frames: 1 }), [5], frame.mime)
    await verifySequence(await live({ preview_frames: 8 }), [1, 2, 3, 4, 5, 6, 7, 8], frame.mime)
    const short = await sharp(sequence.subarray(0, width * height * 3 * 2), { raw: { ...raw, height: height * 2, pageHeight: height } })
      .webp({ lossless: true, delay: [100, 100] }).toBuffer()
    frame = entry('image/webp', short)
    const pair = await live()
    check(pair.structuredContent.preview?.frame_numbers.join() === '1,2' && pair.content.length === 3,
      'MCP: короткое превью без дублирования кадров')
    frame = entry('image/webp', webp)
    check((await live({ preview_frames: 9 })).isError, 'MCP: схема ограничивает размер секвенции')

    const dest = path.join(temp, 'sequence')
    let saved
    await main(['call', 'studio_get_job', JSON.stringify({ job_id: id }), '--save-preview', dest], (r) => { saved = r })
    check(saved.preview_paths?.length === 4 && saved.preview_paths.every((f, i) => f === path.join(dest, `frame-0${i + 1}.jpg`)
      && fs.readFileSync(f).readUInt16BE() === 0xffd8), 'MCP CLI: сохранены все четыре JPEG по порядку')

    const ffmpeg = await loadTs(src('lib/thumb')).exports.resolveFfmpeg()
    if (ffmpeg) {
      const mp4 = execFileSync(ffmpeg, ['-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${width}x${height}`,
        '-i', 'pipe:0', '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
        '-f', 'mp4', 'pipe:1'], { input: sequence, windowsHide: true, timeout: 8000 })
      frame = entry('video/mp4', mp4)
      await verifySequence(await live(), [1, 3, 6, 8], frame.mime)
      await verifySequence(await live({ preview_frames: 3 }), [1, 5, 8], frame.mime)
      const item_id = 'finished.mp4'
      fs.writeFileSync(path.join(temp, item_id), mp4)
      const card = await call('studio_get_gallery_item', { item_id })
      check(card.content.length === 2 && card.content[1].data === cover.toString('base64'),
        'MCP: обычная карточка готового видео сохраняет обложку')
      const film = await call('studio_get_gallery_item', { item_id, preview_frames: 4 })
      const colors = []
      for (const block of film.content.slice(1)) {
        colors.push((await sharp(Buffer.from(block.data, 'base64')).raw().toBuffer())[0])
      }
      check(film.structuredContent.preview_frames === 3 && colors.length === 3
        && [10, 130, 220].every((expected, i) => Math.abs(expected - colors[i]) < 6),
        `MCP: готовое короткое видео → начало, середина и конец [${colors}]`)
      fs.writeFileSync(path.join(temp, 'broken.mp4'), 'broken')
      const fallback = await call('studio_get_gallery_item', { item_id: 'broken.mp4', preview_frames: 4 })
      check(fallback.structuredContent.preview_warning && fallback.content[1]?.data === cover.toString('base64'),
        'MCP: при ошибке извлечения кадров остаётся обложка')
    } else console.log('SKIP  MCP: для MP4 требуется FFmpeg')

    frame = entry('image/webp', Buffer.from('broken'))
    check(noImages(await live(), 'unavailable'), 'MCP: повреждённое превью сохраняет статус')
    failPreview = true
    const unavailable = await live()
    check(noImages(unavailable, 'unavailable') && unavailable.structuredContent.progress_percent === 61,
      'MCP: сбой API превью не скрывает ход генерации')
    const before = previewCalls
    for (status of ['done', 'error', 'unknown']) {
      const result = await live()
      check(noImages(result, 'terminal') && previewCalls === before && result.structuredContent.status === status
        && (status !== 'done' || result.structuredContent.output_item_ids[0] === 'finished.mp4'),
        `MCP: ${status} без устаревшего превью`)
    }
    check(writes === 0, 'MCP: просмотр превью обходится без записей в API студии')
  } finally {
    globalThis.fetch = origFetch
    fs.rmSync(temp, { recursive: true, force: true })
  }
}
