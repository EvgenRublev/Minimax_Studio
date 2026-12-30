#!/usr/bin/env node
/**
 * (правки 1440, 1443) Ассистент обязан заново пересмотреть изображение, если файл
 * заменили, даже когда путь и размер остались прежними.
 *
 * Проверяет реальный llm-ref-digest.ts без GPU/LLM: временный cwd (чтобы не
 * трогать рабочий кэш), настоящие sharp-картинки и подменённый fetch, который
 * играет роль LLM. Сценарий: cached A → подмена того же файла на B → новый
 * digest, затем B снова берётся из кэша. Проверяем также итоговый запрос
 * маршрута чата, привязки истории, ожидание загрузок и выборку FFmpeg.
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'

const ROOT = process.cwd()
const require = createRequire(path.join(ROOT, 'package.json'))
const { transformSync } = require('next/dist/build/swc')
const sharp = require('sharp')
const cache = new Map()
const ffmpeg = path.join(ROOT, 'runtime', 'ffmpeg', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')

let pass = 0
let fail = 0
function check(ok, label) {
  if (ok) pass += 1
  else {
    fail += 1
    console.error('FAIL', label)
  }
}

function resolveTs(spec, from) {
  let target
  if (spec.startsWith('@/')) target = path.join(ROOT, 'src', spec.slice(2))
  else if (spec.startsWith('.')) target = path.resolve(path.dirname(from), spec)
  else return null
  for (const candidate of [
    target, `${target}.ts`, `${target}.tsx`, `${target}.js`, `${target}.json`,
    path.join(target, 'index.ts'), path.join(target, 'index.tsx'), path.join(target, 'index.js'),
  ]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate
  }
  throw new Error(`cannot resolve ${spec} from ${from}`)
}

let videoVision = true
function loadTs(file) {
  const abs = path.resolve(ROOT, file)
  if (cache.has(abs)) return cache.get(abs).exports
  const mod = { exports: {} }
  cache.set(abs, mod)
  const code = transformSync(fs.readFileSync(abs, 'utf8'), {
    filename: abs,
    jsc: { parser: { syntax: 'typescript', tsx: abs.endsWith('.tsx') }, target: 'es2022' },
    module: { type: 'commonjs' },
  }).code
  const localRequire = (spec) => {
    const target = resolveTs(spec, abs)
    if (!target) return require(spec)
    if (target.endsWith('app-config.ts')) return { getAppConfig: () => ({ comfyRoot: td, comfyCore: td,
      outputDir: path.join(td, 'output'), inputDir: path.join(td, 'input'), llmMaxOutputTokens: 2048, llmVideoVision: videoVision, llmModel: 'test' }) }
    if (target.endsWith('thumb.ts')) return { resolveFfmpeg: async () => ffmpeg }
    if (target.endsWith('vram-arbiter.ts')) return { startChat: async fn => ({ ok: true, result: await fn() }), noteLlmStreaming() {} }
    if (target.endsWith('staging.ts')) return { stagedPath: async () => null }
    if (target.endsWith(path.join('i18n', 'server.ts'))) return { st: s => s }
    if (target.endsWith(path.join('i18n', 'index.ts'))) return { t: s => s }
    if (target.endsWith('.json')) return JSON.parse(fs.readFileSync(target, 'utf8'))
    if (target.endsWith('llm-runner.ts')) {
      return { llmVisionAvailable: () => true, noteLlmActivity() {}, actualLlmContextSize: () => 32768,
        llmBackend: () => 'standard', activeLlmModelId: () => 'test-model', ensureLlm: async () => ({ ok: true }), LLM_PORT: 0 }
    }
    return loadTs(target)
  }
  new Function('exports', 'require', 'module', '__filename', '__dirname', code)(
    mod.exports, localRequire, mod, abs, path.dirname(abs),
  )
  return mod.exports
}

const td = fs.mkdtempSync(path.join(os.tmpdir(), 'h3assistantrefresh-'))
const file = path.join(td, 'same-ref.png')
await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 240, g: 30, b: 30 } } })
  .png().toFile(file)
const sizeA = fs.statSync(file).size
process.chdir(td) // CACHE_DIR = temp/data/assistant-ref-cache (load-time cwd)
let llmCalls = 0
let bonsaiDigestCalls = 0
let modelMessages, focusText, onVision, rawPixel
const realFetch = globalThis.fetch
globalThis.fetch = async (url, opts) => {
  if (String(url).endsWith('/v1/chat/completions')) {
    const body = JSON.parse(opts.body)
    bonsaiDigestCalls += 1
    check(body.stream === true, 'Bonsai-дайджест запрошен стримом (OpenAI SSE)')
    check(body.sse_ping_interval === 15, 'Bonsai-дайджест просит SSE-пинги раз в 15 с')
    const sse = ': ping\n\ndata: {"choices":[{"delta":{"content":"BONSAI "}}]}\n\n' +
      ': ping\n\ndata: {"choices":[{"delta":{"content":"GREEN"}}]}\n\ndata: [DONE]\n\n'
    return new Response(sse, {
      status: 200, headers: { 'content-type': 'text/event-stream' },
    })
  }
  if (String(url).endsWith('/chat')) {
    const body = JSON.parse(opts.body)
    // (правка 1460) Дайджест теперь тоже стриминговый: отличаем его от
    // основного чата по лимиту max_tokens (420 у дайджеста, 2048 у чата).
    if (body.max_tokens === 420) {
      check(body.stream === true, 'дайджест запрошен стримом (heartbeat удержит долгий префилл)')
      focusText = body.messages[1].content[0].text
      llmCalls += 1
      const pixels = await sharp(body.messages[1].content[1].image).resize(1, 1).raw().toBuffer()
      onVision?.(focusText)
      const text = pixels[0] > pixels[2] ? 'RED SQUARE — old digest' : 'BLUE CIRCLE — fresh digest'
      const mid = Math.floor(text.length / 2)
      const sse = `:hb\n\ndata: ${JSON.stringify({ delta: text.slice(0, mid) })}\n\n` +
        `:hb\n\ndata: ${JSON.stringify({ delta: text.slice(mid) })}\n\ndata: {"done":true}\n\n`
      return new Response(sse, {
        status: 200, headers: { 'content-type': 'text/event-stream' },
      })
    }
    modelMessages = body.messages
    const image = modelMessages.at(-1).content?.find?.(part => part.type === 'image')?.image
    rawPixel = image && await sharp(image).resize(1, 1).raw().toBuffer()
    return new Response('data: {"delta":"ok"}\n\ndata: {"done":true}\n\n')
  }
  throw new Error(`unexpected fetch in assistant-ref-refresh-test: ${String(url)}`)
}

try {
  const digest = loadTs('src/lib/llm-ref-digest.ts')
  const { contentTag } = loadTs('src/lib/reference-file.ts')
  const input = {
    ref: { path: 'same-ref.png', trigger: 'Picture 1', kind: 'image', intent: 'identity' },
    resolvedPath: file, backend: 'standard', modelId: 'test-model', videoVision: false,
  }

  const first = await digest.getReferenceDigest(input)
  check(first.ok === true && first.cached !== true && first.digest === 'RED SQUARE — old digest',
    'первый просмотр: digest создан')
  check(llmCalls === 1, 'первый просмотр вызвал vision-LLM один раз')
  const againA = await digest.getReferenceDigest(input)
  check(againA.ok === true && againA.cached === true && againA.digest === first.digest && llmCalls === 1,
    'тот же файл: digest берётся из кэша без повторного LLM')

  const tagA = await contentTag(file, sizeA)
  await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 30, g: 30, b: 240 } } })
    .png().toFile(file)
  const sizeB = fs.statSync(file).size
  const tagB = await contentTag(file, sizeB)
  check(sizeA === sizeB && tagA !== tagB, 'подмена: тот же путь и размер, но другой отпечаток содержимого')
  const priorBefore = await digest.findPriorDigest('same-ref.png', 'test-model', { size: sizeB, contentTag: tagB })
  check(priorBefore === null, 'старый path-index не принимается для нового содержимого (strict expect)')

  const after = await digest.getReferenceDigest(input)
  check(after.ok === true && after.cached !== true && after.digest !== first.digest
    && after.digest === 'BLUE CIRCLE — fresh digest' && llmCalls === 2,
    'после подмены изображение пересмотрено заново; старый digest не возвращён')
  const againB = await digest.getReferenceDigest(input)
  check(againB.ok === true && againB.cached === true && againB.digest === after.digest && llmCalls === 2,
    'новый digest закэширован; старого digest на этом месте нет')

  // (правка 1461) Bonsai-ветка дайджеста: OpenAI SSE с пингами и дельтами.
  const bonsaiFile = path.join(td, 'bonsai-ref.png')
  await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 30, g: 240, b: 30 } } })
    .png().toFile(bonsaiFile)
  const bonsai = await digest.getReferenceDigest({
    ...input,
    ref: { path: 'bonsai-ref.png', trigger: 'Picture B', kind: 'image', intent: 'identity' },
    resolvedPath: bonsaiFile, backend: 'bonsai',
  })
  check(bonsai.ok === true && bonsai.digest === 'BONSAI GREEN' && bonsaiDigestCalls === 1,
    'Bonsai: дайджест собирается из OpenAI SSE с пингами и дельтами')
  const { openAiSseToDelta } = loadTs('src/lib/llm-bonsai.ts')
  const enc = new TextEncoder()
  const converted = openAiSseToDelta(new ReadableStream({
    start(c) {
      c.enqueue(enc.encode(': ping\n\ndata: {"choices":[{"delta":{"content":"A"}}]}\n\n'))
      c.enqueue(enc.encode(': ping\n\n'))
      c.enqueue(enc.encode('data: [DONE]\n\n'))
      c.close()
    },
  }))
  const convertedText = await new Response(converted).text()
  check(convertedText.includes('"delta":"A"') && convertedText.includes(':hb\n\n'),
    'Bonsai-адаптер пробрасывает пинг как :hb (сторож видит живой префилл)')

  const refs = loadTs('src/lib/assistant-refs.ts')
  const prevEntries = [{ trigger: 'Picture 1', path: 'old-upload.png', name: 'ref.png', kind: 'image' }]
  const newEntries = [{ trigger: 'Picture 1', path: 'new-upload.png', name: 'ref.png', kind: 'image' }]
  const notice = refs.describeRefsChange(refs.serializeRefSnapshot(prevEntries), newEntries)
  check(notice.includes('РЕФЕРЕНСЫ ИЗМЕНИЛИСЬ') && notice.includes('<Picture 1>'),
    'обычная замена в UI (новый путь файла) даёт предупреждение «референсы изменились»')

  // (правка 1443) Изменения между прежними четырьмя пробами большого файла.
  const big = path.join(td, 'big.bin')
  const fd = fs.openSync(big, 'w')
  const size = 17 * 1024 * 1024
  try {
    fs.ftruncateSync(fd, size)
    const before = await contentTag(big, size)
    fs.writeSync(fd, Buffer.from([1]), 0, 1, 2 * 1024 * 1024)
    check(before !== await contentTag(big, size), 'замечена замена между пробами >16 МиБ')
  } finally { fs.closeSync(fd) }
  check(await digest.findPriorDigest('same-ref.png', 'test-model', null) === null, 'нет описания без подтверждения содержимого')

  const { POST } = loadTs('src/app/api/llm/chat/route.ts')
  const dir = path.join(td, 'input')
  fs.mkdirSync(dir, { recursive: true })
  const same = path.join(dir, 'same-ref.png')
  const red = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#f01e1e' } }).png().toBuffer()
  const gallery = loadTs('src/app/api/comfy/photo-to-ref/route.ts')
  async function importPhoto(folder, pixels) {
    const folderPath = path.join(td, 'output', folder)
    fs.mkdirSync(folderPath, { recursive: true })
    fs.writeFileSync(path.join(folderPath, 'frame.png'), pixels)
    const res = await gallery.POST(new Request('http://test/api/comfy/photo-to-ref', {
      method: 'POST', body: JSON.stringify({ path: `${folder}/frame.png` }),
    }))
    if (!res.ok) throw new Error(await res.text())
    return (await res.json()).name
  }
  const blue = fs.readFileSync(file)
  const a = await importPhoto('one', red), b = await importPhoto('two', blue)
  check(red.length === blue.length && a !== b && fs.readFileSync(path.join(dir, a)).equals(red) &&
    fs.readFileSync(path.join(dir, b)).equals(blue), 'галерея: разные PNG одинакового размера и имени не подменяют друг друга')
  check(await importPhoto('one', blue) === b, 'галерея: повторное добавление тех же байтов переиспользует копию')
  fs.writeFileSync(same, red)
  const history = []
  let previousRefVersion
  async function ask(text, references = [input.ref]) {
    const req = new Request('http://test/api/llm/chat', { method: 'POST', body: JSON.stringify({
      references, previousRefVersion, messages: [{ role: 'system', content: 'test' }, ...history, { role: 'user', content: text }],
    }) })
    const res = await POST(req)
    const response = await res.text()
    if (!res.ok) throw new Error(response)
    previousRefVersion = res.headers.get('x-h3-ref-version')
    check(refs.validRefVersion(previousRefVersion) && modelMessages.every(m => !('refVersion' in m)), 'версия дошла до клиента, скрыта от модели')
    return modelMessages[0].content
  }
  check((await ask('Сцена у реки')).includes('RED SQUARE'), 'сервер передал первое описание')
  const old = previousRefVersion
  history.push({ role: 'user', content: 'Сцена у реки', refVersion: old },
    { role: 'assistant', content: 'На <Picture 1> старый персонаж.\nsummary: сцена у реки', refVersion: old })
  fs.copyFileSync(file, same)
  const replaced = await ask('Продолжай')
  check(previousRefVersion !== old && replaced.includes('РЕФЕРЕНСЫ ИЗМЕНИЛИСЬ') && replaced.includes('BLUE CIRCLE'), 'перезапись по тому же пути замечена сервером')
  check(!JSON.stringify(modelMessages).includes('старый персонаж') && modelMessages[2].content.includes('сцена у реки'), 'сюжет сохранён без прежней внешности')
  const fresh = previousRefVersion
  const calls = llmCalls
  await ask('Следующий кадр')
  check(llmCalls === calls && !JSON.stringify(modelMessages).includes('старый персонаж'), 'повторный ход не возвращает старую внешность')
  check(refs.mentionsChangedRefs('<Picture 1>', old, fresh) && !refs.mentionsChangedRefs('<Picture 1>', fresh, fresh), 'старому и новому тегу соответствуют разные версии')
  check(refs.mentionsChangedRefs('<Picture 1>', fresh, refs.liveRefVersion(fresh, refs.serializeRefSnapshot(prevEntries), newEntries)), 'смена карточки до следующего сообщения отключает неверное превью')
  const two = [input.ref, { ...input.ref, trigger: 'Picture 2', path: 'second.png' }]
  fs.writeFileSync(path.join(dir, 'second.png'), red)
  await ask('Сохрани сюжет', two)
  check(!refs.mentionsChangedRefs('<Picture 1>', fresh, previousRefVersion), 'новый второй реф не меняет первый')
  const warm = llmCalls
  await ask('Рассмотри подробнее <Picture 2>, какого цвета одежда?', two)
  check(llmCalls === warm + 1 && focusText.includes('[Picture 2]') && focusText.includes('одежда'), 'только выбранный реф пересмотрен с вопросом')
  await ask('Продолжай', two)
  check(llmCalls === warm + 1, 'следующий ход снова использует общий кэш')
  fs.writeFileSync(same, red)
  await ask('Обнови сцену', two)
  check(llmCalls === warm + 2, 'замена на знакомый файл пересмотрена заново')
  fs.unlinkSync(same)
  const missing = await ask('Продолжай')
  check(!missing.includes('RED SQUARE') && JSON.stringify(modelMessages.at(-1)).includes('COULD NOT ATTACH'), 'отсутствующий файл без старого описания')
  fs.writeFileSync(same, 'broken image')
  const corrupt = await ask('Посмотри картинку')
  check(!corrupt.includes('RED SQUARE') && !rawPixel && JSON.stringify(modelMessages.at(-1)).includes('unreadable image'),
    'битый PNG: модель получает сообщение о недоступности вместо некорректного медиа')
  await ask('Без картинок', [])
  check(previousRefVersion === 'none' && !JSON.stringify(modelMessages).includes('старый персонаж'), 'пустой список снимает старые привязки')

  const legacy = [{ role: 'user', content: 'Сохрани движение камеры' },
    { role: 'assistant', content: 'На <Picture 1> прежнее лицо' }, { role: 'user', content: 'Продолжи' }]
  check(refs.scopeReferenceHistory(legacy, fresh) && !legacy[1].content.includes('прежнее лицо') &&
    legacy[0].content.includes('Сохрани движение камеры'), 'чат до обновления: пожелания сохранены, описание без версии снято')
  check(refs.mentionsChangedRefs('<Picture 1>', undefined, fresh), 'старый ответ без версии не показывает чужое превью')
  const extra = `p2:${'c'.repeat(24)}`
  const mixed = [{ role: 'assistant', content: '1. <Picture 1> — кот\n2. <Picture 2> — собака', refVersion: `${fresh},${extra}` },
    { role: 'user', content: 'Продолжи' }]
  refs.scopeReferenceHistory(mixed, fresh)
  check(mixed[0].content.includes('кот') && !mixed[0].content.includes('собака'), 'смешанный список: описание неизменившейся картинки сохранено')
  const imported = refs.buildReferenceSet({ extendSource: { path: 'copy.mp4', name: 'source.mp4', subfolder: 'gallery' },
    extendImageRefs: [] }, 'extend')
  check(imported[0].path === 'copy.mp4' && imported[0].intent === 'extend_source_input', 'продление анализирует импортированную копию H3')

  videoVision = false
  const beforeTagOnly = llmCalls
  for (const [kind, trigger, name] of [['audio', 'Audio 1', 'sound.wav'], ['video', 'Video 1', 'movie.mp4']]) {
    const list = [{ kind, trigger, path: name }]
    const location = path.join(dir, name)
    fs.writeFileSync(location, 'AAAA')
    await ask('Проверь', list)
    const original = previousRefVersion
    await ask('Ещё', list)
    check(previousRefVersion === original, `без распознавания ${trigger}: стабильная версия`)
    fs.writeFileSync(location, 'BBBB')
    const sys = await ask('Ещё', list)
    check(refs.mentionsChangedRefs(`<${trigger}>`, original, previousRefVersion) && sys.includes('РЕФЕРЕНСЫ ИЗМЕНИЛИСЬ') &&
      !rawPixel && llmCalls === beforeTagOnly, `${trigger}: замена без вызова распознавания`)
  }
  const gone = [{ kind: 'video', trigger: 'Video 1', path: 'movie.mp4', intent: 'control_source' }]
  await ask('Контроль', gone)
  check(JSON.stringify(modelMessages.at(-1)).includes('COULD NOT ATTACH'), 'удалённый ролик галереи не подменяется одноимённым input')
  const direct = refs.buildReferenceSet({controlnet: {controlType: 'direct', source: {filename: 'movie.mp4', inputSource: 'movie.mp4'}, refImages: []}}, 'controlnet')
  await ask('Контроль', direct)
  const audio = previousRefVersion
  check(!refs.mentionsChangedRefs('<Audio 1>', audio, audio), 'ControlNet Direct: звуковая дорожка связана с роликом')
  fs.writeFileSync(path.join(dir, 'movie.mp4'), 'CCCC')
  await ask('Контроль', direct)
  check(refs.mentionsChangedRefs('<Audio 1>', audio, previousRefVersion), 'ControlNet Direct: замена видео меняет привязку звука')
  videoVision = true
  history.length = 0
  const replaceWhileLooking = () => {
    fs.unlinkSync(same)
    fs.copyFileSync(file, same)
  }
  fs.writeFileSync(same, red)
  onVision = replaceWhileLooking
  const race = await ask('Рассмотри <Picture 1>')
  onVision = undefined
  check(!race.includes('RED SQUARE') && rawPixel?.[2] > rawPixel?.[0], 'файл изменился во время распознавания — ушла актуальная картинка')
  fs.writeFileSync(same, red)
  await ask('Сцена', two)
  onVision = text => { if (text.includes('[Picture 2]')) replaceWhileLooking() }
  const both = await ask('Рассмотри все картинки', two)
  onVision = undefined
  check(!both.includes('[Picture 1] file=') && both.includes('[Picture 2] file=') && rawPixel?.[2] > rawPixel?.[0],
    'первый файл изменился во время распознавания второго — проверены оба')

  const uploads = loadTs('src/lib/assistant-ref-uploads.ts')
  const done1 = uploads.beginReferenceUpload('photo'), done2 = uploads.beginReferenceUpload('photo')
  const ac = new AbortController()
  let sent = false
  const ready = uploads.waitForReferenceUploads('photo', ac.signal).then(() => { sent = true })
  done1(true)
  await uploads.waitForReferenceUploads('generate', ac.signal)
  check(!sent, 'параллельная загрузка ещё идёт, другая вкладка не ждёт')
  done2(true)
  await ready
  check(sent, 'после обеих загрузок вопрос отправляется')
  const failed = uploads.beginReferenceUpload('extend')
  const blocked = uploads.waitForReferenceUploads('extend', ac.signal).then(() => false, () => true)
  failed(false)
  check(await blocked, 'после ошибки загрузки старый файл не отправляется')
  const initialFailures = uploads.referenceUploadFailures('extend')
  uploads.beginReferenceUpload('extend')(false)
  check(await uploads.waitForReferenceUploads('extend', ac.signal, initialFailures).then(() => false, () => true),
    'ошибка полностью завершившейся загрузки во время чтения настроек останавливает отправку')
  await uploads.waitForReferenceUploads('extend', ac.signal)
  const cancel = uploads.beginReferenceUpload('generate')
  const stop = uploads.waitForReferenceUploads('generate', ac.signal).catch(e => e.name)
  ac.abort()
  check(await stop === 'AbortError', 'Стоп прерывает ожидание')
  let readyAfterStop = false
  const afterStop = uploads.waitForReferenceUploads('generate', new AbortController().signal).then(() => { readyAfterStop = true })
  await Promise.resolve()
  check(!readyAfterStop, 'Стоп не отменяет саму загрузку')
  cancel(true)
  await afterStop

  for (const slot of ['controlnet', 'extend', 'start', 'end']) {
    const mode = ['start', 'end'].includes(slot) ? 'generate' : slot
    const earlier = uploads.beginSourceUpload(slot)
    const waiting = uploads.waitForReferenceUploads(mode, new AbortController().signal).then(() => true, () => false)
    const later = uploads.beginSourceUpload(slot)
    earlier.finish(false)
    check(!earlier.current() && later.current(), `${slot}: поздний ответ первой загрузки проигнорирован`)
    await new Promise(resolve => setImmediate(resolve))
    later.finish(false)
    check(!await waiting, `${slot}: дождались ошибки второй загрузки`)
    const removed = uploads.beginSourceUpload(slot)
    uploads.discardSourceUpload(slot)
    check(!removed.current(), `${slot}: удаление не даёт вернуть исходник после загрузки`)
  }

  if (fs.existsSync(ffmpeg)) {
    const { sampleReferenceFrames } = loadTs('src/lib/llm-media.ts')
    for (const frames of [1, 64, 129]) {
      const video = path.join(td, `sample-${frames}.mp4`)
      execFileSync(ffmpeg, ['-loglevel', 'error', '-f', 'lavfi', '-i',
        `color=red:size=64x64:rate=4,drawbox=c=blue:t=fill:enable='eq(n,${frames - 1})'`,
        '-frames:v', String(frames), '-c:v', 'libx264', '-threads', '1', video])
      const samples = await sampleReferenceFrames(video, path.join(td, `frames-${frames}`), 12)
      const last = await sharp(samples.at(-1)).resize(1, 1).raw().toBuffer()
      check(samples.length === Math.min(12, frames) && last[2] > last[0], `последний кадр из ${frames} — синий`)
    }
  } else console.warn('SKIP: нет комплектного FFmpeg для проверки выборки')
  check(fs.readdirSync(path.join(td, 'models', 'llm', '_tmp_vision')).length === 0,
    'после диалога не осталось временных миниатюр и каталогов распознавания')
} catch (e) {
  fail += 1
  console.error('FAIL exception:', e?.stack || e)
} finally {
  globalThis.fetch = realFetch
  process.chdir(ROOT)
  fs.rmSync(td, { recursive: true, force: true })
}

console.log(`${pass} passed, ${fail} failed`)
if (fail) process.exit(1)
