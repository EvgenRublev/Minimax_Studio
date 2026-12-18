'use client'

import { useCallback, useEffect, useRef } from 'react'
import { toast } from '@/lib/toast'
import type { VideoGenerateParams } from '@/lib/comfy/video-config'
import { useGenProgress, type GenPhase } from '@/lib/gen-progress-store'
import { useGenQueue } from '@/lib/gen-queue-store'
import { acquireComfyTurn, isComfyTurnActive } from '@/lib/comfy-turn'
// (правка 259) глобальный сигнал перерисовки галерей после завершения джобов
import { useGalleryRefresh } from '@/lib/gallery-refresh-store'
import { useGenDurations } from '@/lib/gen-duration-store'
import { useGenStore } from '@/lib/gen-store'
import { notifyGenerationDone } from '@/lib/sound'
import { finalDimsFromMegapixels, framesForDuration, flfNominalDimensions, flfNominalFromMegapixels, clampLowResMP, computePass1Canvas, pass1EnforcesFloor, resolveGenerationFinalDims, MIN_FIRST_PASS_STEPS, PHOTO_DURATION_SECONDS } from '@/lib/comfy/minimax-h3-template' // (правка 1181)
// (правка 1164) Потолок «Свободного разрешения» по объёму VRAM — тот же, что у сервера.
import { getFreeResolutionCapMp } from '@/hooks/use-gpu-vram'
import { RESOLUTION_TO_ASPECT } from '@/lib/comfy/resolution-tiers'
import { t as tt } from '@/lib/i18n' // (правка 955)
// (правка 1175) выбранные ассеты (RefMod) — общий стор выбора для всех режимов
import { refModsForSubmit, useRefModSelection } from '@/lib/refmod-selection-store'
// (правка 1206) поля ассетов в сайдкаре собирает одна функция — её же зовёт
// серверный писатель меты (pending-meta), иначе наборы полей расходилились
import { metaAppliedRefMods } from '@/lib/meta-refmods'
// (правка 1262) латентный апскейлер: выбор бэкенда (3D/2D) и резкости — из
// настроек программы; нормализация общая, чтобы сайдкар и граф писали одно
import { clampSharpness, normalizeLatentUpscalerBackend } from '@/lib/comfy/latent-upscaler'

/** (правка 158) flf: вычисляем номинал из пресета + размеров кадра —
 *  ТОЖЕ формула, что и на сервере (body.targetDimensions в route.ts).
 *  Без этого «Повторить» (restore-from-meta) восстанавливает resolution
 *  из метаданных, но UI-бейдж/разрешение в форме не совпадает с реальным
 *  размером генерации (мета хранит итоговый outW×outH из computeOutputDimensions).
 */
function flfFinalResolution(p: {
  mode?: 'ref' | 't2v' | 'flf' | 'extend'
  firstFrameWidth?: number
  firstFrameHeight?: number
  resolution?: string
  finalResolution?: number
  freeResolution?: boolean
}): string | undefined {
  if (p.mode !== 'flf') return undefined
  if (!p.firstFrameWidth || !p.firstFrameHeight) return undefined
  if (!p.resolution) return undefined
  const match = p.resolution.match(/(\d+)\s*x\s*(\d+)/i)
  if (!match) return undefined
  const shortSide = Math.min(parseInt(match[1], 10), parseInt(match[2], 10))
  if (!shortSide) return undefined
  // (правка 887) свободный режим в «Кадрах»: номинал из MP + точная пропорция кадра
  // (free-режим в сторе эквивалентен finalResolution > 0 — см. toggleFreeResolution)
  if ((p.finalResolution ?? 0) > 0) {
    const dims = flfNominalFromMegapixels(p.firstFrameWidth, p.firstFrameHeight, p.finalResolution!)
    return `${dims.w}x${dims.h}`
  }
  const dims = flfNominalDimensions(shortSide, p.firstFrameWidth, p.firstFrameHeight)
  return `${dims.w}x${dims.h}`
}

export type { GenPhase }

const POLL_INTERVAL_MS = 1000
// (правка 263) Ограничение 60 мин убрано: длинные генерации (высокое
// разрешение, много кадров) могли не уложиться. Теперь поллинг идёт
// пока ComfyUI не вернёт done/error — либо пользователь прервёт.

/** Store of generation params for metadata (keyed by promptId). */
const genParamsMap = new Map<string, Record<string, unknown>>()

/* (fix H2) Эпоха прерываний: interrupt() во время 'submitting' (POST ещё в
 * полёте) раньше оставлял задачу-сироту в ComfyUI — cancel для неё послать
 * было нечем (prompt_id ещё нет), и после разрешения POST она тихо просилась
 * в GPU без UI-отслеживания. Теперь generate() замечает смену эпохи после
 * POST и сам отменяет вернувшийся prompt_id. */
let interruptEpoch = 0

/* (правка 1212) prompt_id'ы, которые отменил пользователь.
 * ComfyUI записи такого джоба в history ставит status_str='error' с сообщением
 * execution_interrupted (comfy_execution/jobs.py: 'error' + was_interrupted →
 * CANCELLED), поэтому поллеры рисовали красную «Ошибку генерации» ровно там,
 * где человек нажал «Остановить». Отметка держится на уровне модуля, а не в
 * abortFlagsRef хука: тот живёт до unmount вкладки, а после перехода
 * «Генерация → Изображения → обратно» rehydrate-эффект цеплял поллинг к
 * отменённой задаче заново — уже с ошибкой. Отметка живёт по TTL, а не
 * «до первого чтения»: её читают несколько поллеров (вкладки, очереди, галереи). */
const cancelRequestedPrompts = new Map<string, number>()
const CANCEL_MARK_TTL_MS = 5 * 60_000

/** Пометить задачу как отменённую пользователем (до /api/comfy/cancel). */
export function markGenCancelRequested(promptId: string | null | undefined): void {
  if (!promptId) return
  const now = Date.now()
  for (const [pid, ts] of cancelRequestedPrompts) {
    if (now - ts > CANCEL_MARK_TTL_MS) cancelRequestedPrompts.delete(pid)
  }
  cancelRequestedPrompts.set(promptId, now)
}

/** Эта задача отменена нами, а не упала? */
export function wasGenCancelRequested(promptId: string | null | undefined): boolean {
  if (!promptId) return false
  const ts = cancelRequestedPrompts.get(promptId)
  return ts !== undefined && Date.now() - ts < CANCEL_MARK_TTL_MS
}

/* (правка 328) Межвкладочный lock пост-обработки. Две вкладки браузера
 * держат одну persisted-очередь (localStorage h3-gen-queue) и ОБЕ re-attach'ат
 * поллинг одного prompt_id → обе видят done и обе выполняют doSave(): двойной
 * saveMetadata и двойной extend-concat. Теперь doSave выполняет только
 * вкладка, захватившая lock в localStorage (id вкладки + timestamp, TTL
 * 10 мин — concat длинных видео может идти десятки секунд). Вторая вкладка
 * просто наблюдает статусы. Lock НЕ снимаем по завершении — пусть истекает:
 * повторного срабатывания done-ветки у другой вкладки не будет, а гонка
 * «снял → другая вкладка тоже успела» исключена. Одиночную вкладку это не
 * ломает: её собственный lock всегда её же. */
const TAB_ID = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
const POSTPROC_LOCK_TTL_MS = 10 * 60 * 1000

function tryAcquirePostProcLock(promptId: string): boolean {
  if (typeof window === 'undefined') return true
  try {
    const key = `h3-postproc-lock:${promptId}`
    const raw = window.localStorage.getItem(key)
    if (raw) {
      const parsed = JSON.parse(raw) as { tab?: string; ts?: number }
      if (
        parsed.tab !== TAB_ID &&
        typeof parsed.ts === 'number' &&
        Date.now() - parsed.ts < POSTPROC_LOCK_TTL_MS
      ) {
        return false // другая вкладка уже делает пост-обработку
      }
    }
    window.localStorage.setItem(key, JSON.stringify({ tab: TAB_ID, ts: Date.now() }))
    // localStorage-запись между вкладками не атомарна: если другая вкладка
    // перезаписала нас в тот же миг — lock её.
    const verify = window.localStorage.getItem(key)
    if (verify) {
      const v = JSON.parse(verify) as { tab?: string }
      return v.tab === TAB_ID
    }
    return true
  } catch {
    return true // storage недоступен — поведение как раньше (одна вкладка)
  }
}

/* ── genParamsMap persistence (survives page reload) ──
 * Without this, a reload before the job finishes loses the params and the
 * finished video never gets its .meta.json sidecar. */
const GEN_PARAMS_STORAGE_KEY = 'h3_gen_params_v1'
const GEN_PARAMS_MAX_AGE_MS = 24 * 60 * 60 * 1000

function persistGenParams() {
  if (typeof window === 'undefined') return
  try {
    const now = Date.now()
    const fresh: Record<string, unknown> = {}
    for (const [pid, p] of genParamsMap) {
      if (typeof p.started_at === 'number' && now - p.started_at > GEN_PARAMS_MAX_AGE_MS) {
        genParamsMap.delete(pid)
        continue
      }
      fresh[pid] = p
    }
    window.localStorage.setItem(GEN_PARAMS_STORAGE_KEY, JSON.stringify(fresh))
  } catch { /* storage unavailable — keep in-memory only */ }
}

if (typeof window !== 'undefined') {
  try {
    const raw = window.localStorage.getItem(GEN_PARAMS_STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, Record<string, unknown>>
      const now = Date.now()
      for (const [pid, p] of Object.entries(parsed)) {
        if (p && typeof p.started_at === 'number' && now - p.started_at <= GEN_PARAMS_MAX_AGE_MS) {
          genParamsMap.set(pid, p)
        }
      }
    }
  } catch { /* corrupted storage — start fresh */ }
}

/**
 * (правка 124) Известные пресеты → строка соотношения сторон.
 * Ключи = ТОЧНЫЕ номиналы (финальные размеры): короткая сторона = «p»,
 * длинная = короткая × (A:B), чётные (yuv420p). Неизвестные значения
 * проходят эвристику соотношения ниже.
 * (правка 1164) Карта собирается из общего справочника тиров, поэтому
 * тиры 1440p/2160p в ней появляются сами — руками её поддерживать не нужно.
 */
const RES_TO_ASPECT: Record<string, string> = RESOLUTION_TO_ASPECT

/**
 * (правки 121, 124) Итоговые размеры видео в режиме свободного разрешения
 * (MP) — ТО же формула, что в шаблоне (finalDimsFromMegapixels): генерация
 * кратная 32 (бинарные MP узла), итог — максимальный вписанный
 * прямоугольник с точным соотношением. lowResMP больше не влияет на итог:
 * апскейлер работает в режиме «target dimensions».
 */
export function computeOutputDimensions(aspectRatio: string, megapixels: number): { w: number; h: number } {
  const d = finalDimsFromMegapixels(aspectRatio, megapixels)
  return { w: d.outW, h: d.outH }
}

/**
 * Drives the ComfyUI video generation lifecycle for MiniMax H3.
 *
 * Flow:
 *   1. Upload ref images to ComfyUI input/
 *   2. Submit workflow via /api/comfy/generate
 *   3. Poll /api/comfy/status?prompt_id=X until done
 *   4. Save metadata on completion
 */
export function useVideoGen() {
  const progressStore = useGenProgress()
  const queue = useGenQueue()

  const timersRef = useRef<Map<string, ReturnType<typeof setInterval>>>(new Map())
  const abortFlagsRef = useRef<Map<string, boolean>>(new Map())

  const clearTimer = useCallback((pid: string) => {
    const timer = timersRef.current.get(pid)
    if (timer) {
      clearInterval(timer)
      timersRef.current.delete(pid)
    }
    abortFlagsRef.current.delete(pid)
  }, [])

  const clearAllTimers = useCallback(() => {
    for (const pid of timersRef.current.keys()) {
      const timer = timersRef.current.get(pid)!
      clearInterval(timer)
    }
    timersRef.current.clear()
    abortFlagsRef.current.clear()
  }, [])

  useEffect(() => clearAllTimers, [clearAllTimers])

  /** Save metadata file when generation completes. */
  const saveMetadata = useCallback(async (
    promptId: string,
    outputs: Array<{ filename: string; subfolder: string }>,
    durationMs?: number | null,
  ) => {
    const params = genParamsMap.get(promptId)
    if (!params || !outputs.length) return
    try {
      // (правка 260) Сайдкар на КАЖДОМ видеовыходе джоба (клипы extend,
      // куски рефайна и т.п.), а не только на первом. Дедуп по имени.
      const vids = outputs.filter((o) => o.filename?.match(/\.(mp4|webm|mov)$/i))
      // (правка 1181) «Изображения»: видеовыходов нет, а сайдкар нужен на каждом
      // PNG джоба (режим «все кадры» — на пяти). .latent главным не считаем.
      const photoImgs = params.photo === true
        ? outputs.filter((o) => /\.(png|jpe?g|webp)$/i.test(o.filename ?? ''))
        : []
      const list = photoImgs.length ? photoImgs : (vids.length ? vids : [outputs[0]])
      // (правка 375) Латент-пайплайн: путь сохранённого AV-латента (выход
      // ноды '46:49') уходит в сайдкар как latent_file — серверная финализация
      // (pending-meta) пишет то же поле, здесь симметрично для клиентского пути.
      // (правка 383, актуализировано правкой 417) Только для джобов с ОДНИМ
      // видео: у extend латент не пишется вовсе (латент-пайплайн extend
      // откачен), а страж «одно видео» защищает мультивыходные джобы от
      // несоответствия «один латент — много файлов».
      // (правка 420) У extend латент ТОЛЬКО один (combined, пост-сборка), но
      // он соответствует ИТОГУ склейки, а не extclip-файлам — сюда не идёт;
      // клиент прикладывает его к метe combined в вызове /api/comfy/concat.
      const isExtendJob = params.generation_mode === 'extend'
      const latentOut = vids.length === 1 && !isExtendJob
        ? outputs.find((o) => o.filename?.match(/\.latent$/i))
        : undefined
      const latentFile = latentOut
        ? `${latentOut.subfolder ? latentOut.subfolder + '/' : ''}${latentOut.filename}`
        : null
      const seen = new Set<string>()
      let i = 0
      for (const o of list) {
        const key = `${o.subfolder || ''}/${o.filename}`
        if (seen.has(key)) continue
        seen.add(key)
        await fetch('/api/comfy/metadata', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            filename: o.filename,
            subfolder: o.subfolder || '',
            params: {
              ...params,
              // Real generation time (execution time) — the same value the
              // gallery badge shows. Only recorded when server-measured
              // (execution_ms from WS events). No fallback — better nothing
              // than a wrong number.
              ...(durationMs != null && { generation_time: Math.round(durationMs / 1000) }),
              ...(list.length > 1 && { output_index: i }),
              ...(latentFile && { latent_file: latentFile }),
              job_id: promptId,
            },
          }),
        }).catch(() => {})
        i++
      }
    } catch { /* non-critical */ }
    // Clean up
    genParamsMap.delete(promptId)
    persistGenParams()
  }, [])

  /* (правка 336) Очистка extclip-клипов при error/cancel extend-задачи.
   * Раньше Minimax_Studio_extclip_* удалялись только после УСПЕШНОГО concat
   * (правка 291): при ошибке/отмене клипы-мусор оставались в output/ и
   * были видны в галерее. Фильтр mtime ≥ started_at − 10с и по своей
   * подпапке — чужие клипы параллельной extend-задачи не трогаем. */
  const cleanupExtendClips = useCallback(async (promptId: string) => {
    const params = genParamsMap.get(promptId)
    if (params?.generation_mode !== 'extend') return
    try {
      const filesRes = await fetch('/api/comfy/files?type=video&include_hot=1')
      if (!filesRes.ok) return
      const filesData = await filesRes.json()
      const startedAtSec = ((params.started_at as number) || Date.now()) / 1000 - 10
      const ownSub = (params.output_subfolder || '') as string
      const clips = (filesData.files ?? []).filter(
        (f: { filename?: string; subfolder?: string; mtime?: number }) =>
          /^Minimax_Studio_extclip_\d+/i.test(f.filename || '') &&
          (f.subfolder || '') === ownSub &&
          typeof f.mtime === 'number' && f.mtime >= startedAtSec,
      )
      for (const f of clips) {
        try {
          await fetch('/api/comfy/delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ filename: f.filename, subfolder: f.subfolder || '' }),
          })
        } catch { /* файл просто останется в output/ — не критично */ }
      }
    } catch { /* non-critical */ }
  }, [])

  /**
   * (правка 1212) Сброс живой карточки, если она следила за этой задачей.
   * Без этого «Остановить» оставляло карточку в 'running' (кнопка висела), а
   * следующий поллер превращал прерывание в красную «Ошибку генерации».
   */
  const resetCardIfTracking = useCallback((pid: string | null | undefined) => {
    if (!pid) return
    const card = useGenProgress.getState().video
    if (card.promptId === pid && ['submitting', 'queued', 'running'].includes(card.phase)) {
      useGenProgress.getState().resetVideoGen()
    }
  }, [])

  /**
   * (правка 1212) Чистый финал ОТМЕНЁННОЙ задачи: элемент очереди → 'cancelled',
   * карточка → idle, поллинг снят. ComfyUI за прерванный прогон пишет в history
   * status_str='error' с сообщением execution_interrupted, и без этой развилки
   * вкладка показывала красную «Ошибку генерации» там, где пользователь сам
   * нажал «Остановить».
   */
  const finishCancellation = useCallback((pid: string, qid: string) => {
    clearTimer(pid)
    const qi = useGenQueue.getState().items.find((i) => i.id === qid)
    if (qi && !['done', 'error'].includes(qi.status)) useGenQueue.getState().setStatus(qid, 'cancelled')
    resetCardIfTracking(pid)
    void cleanupExtendClips(pid)
  }, [clearTimer, cleanupExtendClips, resetCardIfTracking])

  // (фикс M4) pollUntilDone ОБЯЗАН быть стабильным (стабильные deps): его
  // идентичность стоит в deps эффекта реанимации ниже. Раньше в deps был
  // `queue` — объект состояния из useGenQueue(), который меняется при КАЖДОМ
  // обновлении стора (progress-тики раз в секунду и т.д.) → pollUntilDone
  // пересоздавался → эффект реанимации перезапускался на каждом тике и
  // (фикс M3) убивал свежие 'submitting'-задачи, чей POST ещё был в полёте:
  // «Отправка прервана перезагрузкой страницы» без всякой перезагрузки,
  // видео генерировалось, а очередь показывала «Ошибка». Теперь все вызовы
  // идут через useGenQueue.getState() — замыкание на живой стор, deps пустые.
  const pollUntilDone = useCallback(
    (promptId: string, queueId: string, startedAt: number) => {
      if (timersRef.current.has(promptId)) return

      // When this prompt actually started EXECUTING (first 'running' poll).
      let runningSince: number | null = null
      // True once a poll saw this prompt 'queued' behind other jobs — such a
      // video counts from its actual execution start; a job that went
      // straight to execution counts from the button press (startedAt).
      let sawQueued = false
      // Счётчик подряд идущих ответов 'unknown' (ComfyUI недоступен)
      let unknownCount = 0
      // Guard от наложения тиков: если fetch статуса/прогресса длится дольше
      // интервала, два тика concurrently увидят 'done' и ветка завершения
      // сработает дважды (двойные метаданные, звук, запись длительности).
      let tickInFlight = false

      const timer = setInterval(async () => {
        if (tickInFlight) return
        tickInFlight = true
        try {
          await tick()
        } finally {
          tickInFlight = false
        }
      }, POLL_INTERVAL_MS)

      async function tick() {
        const aborted = abortFlagsRef.current.get(promptId)
        if (aborted || wasGenCancelRequested(promptId)) {
          // (правка 1212) abortFlagsRef живёт до unmount вкладки, поэтому
          // отмену держит ещё и модульная отметка cancelRequestedPrompts:
          // иначе после «Генерация → Изображения → обратно» поллер цеплялся к
          // отменённой задаче и рисовал красную ошибку прерывания.
          resetCardIfTracking(promptId)
          clearTimer(promptId)
          return
        }

        // The queue item was cancelled (or removed) elsewhere — stop tracking.
        // Without this, a cancelled prompt keeps polling forever: ComfyUI no
        // longer knows it, so getStatus falls back to 'queued' forever.
        // (фикс) Также останавливаем если элемент в terminal-статусе (error/done):
        // rehydration effect мог пометить его ошибкой, но поллинг всё ещё активен
        // и без этого guard вызовал setStatus('running') — resurrection error → running.
        const qItem = useGenQueue.getState().items.find((i) => i.promptId === promptId)
        if (!qItem || qItem.status === 'cancelled' || qItem.status === 'error' || qItem.status === 'done') {
          // (правка 336) Отмена пришла извне (QueueIndicator): extclip-мусор
          // extend-задачи тоже чистим — успешного concat уже не будет.
          if (qItem?.status === 'cancelled') void cleanupExtendClips(promptId)
          // (правка 1212) Элемент отменён (или удалён вместе с отменой) — карточка,
          // которая за ним следила, уходит в idle. Иначе «Остановить» висит, а
          // ComfyUI-ответ «execution_interrupted» показывается как ошибка.
          if (qItem?.status === 'cancelled' || (!qItem && wasGenCancelRequested(promptId))) {
            resetCardIfTracking(promptId)
          }
          clearTimer(promptId)
          return
        }


        try {
          const res = await fetch(`/api/comfy/status?prompt_id=${encodeURIComponent(promptId)}`)
          if (!res.ok) {
            // (правка 491) Не-OK (502 — ComfyUI лёг/перезапускается) раньше
            // просто пропускал тик: unknownCount не рос, и при мёртвом ComfyUI
            // карточка крутилась бесконечно. Считаем как 'unknown'-тик.
            unknownCount++
            if (unknownCount >= 20) {
              clearTimer(promptId)
              const errMsg = 'ComfyUI не отвечает (сервер выключен или перезапускается)'
              useGenQueue.getState().setStatus(queueId, 'error', errMsg)
              useGenProgress.getState().setVideoError(errMsg)
              useGenProgress.getState().setVideoPhase('error')
            }
            return
          }
          const s = await res.json()

          // Re-check after await: user may have cancelled while request was in-flight.
          // Without this, a 'error' status from ComfyUI (which reports cancelled
          // prompts as errors) would overwrite the clean post-cancel state.
          // (правка 1212) Тот же ре-check читает и модульную отметку отмены:
          // abortFlagsRef вкладки живёт только до её unmount.
          if (abortFlagsRef.current.get(promptId) || wasGenCancelRequested(promptId)) {
            resetCardIfTracking(promptId)
            clearTimer(promptId)
            return
          }
          const qItem2 = useGenQueue.getState().items.find((i) => i.promptId === promptId)
          if (!qItem2 || qItem2.status === 'cancelled') {
            if (qItem2?.status === 'cancelled' || wasGenCancelRequested(promptId)) resetCardIfTracking(promptId)
            clearTimer(promptId)
            return
          }

          // ComfyUI недоступен (перезапуск/крах): не считаем это «queued» —
          // после N подряд неответов честно падаем в ошибку, иначе карточка
          // крутилась бы «В очереди…» весь часовой таймаут.
          if (s.status === 'unknown') {
            // (правка 1212) Задачу отменили → её нет ни в history, ни в очереди:
            // это ожидаемый финал, а не сбой. Ждать 20 тиков и показывать
            // «Задача не найдена в ComfyUI» — тот же ложный красный баннер.
            if (wasGenCancelRequested(promptId)) {
              finishCancellation(promptId, queueId)
              return
            }
            unknownCount++
            // (фикс) Порог 20 вместо 10: во время активной генерации
            // ComfyUI event-loop заблокирован GPU-операциями, и отдельные
            // /history запросы могут не уложиться в 30с → ложный 'unknown'.
            // 20 × 1с = 20с непрерывного недоступа — это уже реальный сбой.
            if (unknownCount >= 20) {
              clearTimer(promptId)
              // Честная диагностика: 'unknown' бывает в двух случаях:
              //  1) ComfyUI не отвечает (сервер выключен/перезапускается)
              //  2) ComfyUI отвечает, но prompt_id отсутствует в history
              //     и queue — задача отклонена или потеряна
              const isNotFound = s.detail?.includes('не найдена') || s.detail?.includes('отклонена')
              const errMsg = isNotFound
                ? 'Задача не найдена в ComfyUI — возможно, была отклонена при отправке или ComfyUI был перезапущен'
                : 'ComfyUI не отвечает (сервер выключен или перезапускается)'
              useGenQueue.getState().setStatus(queueId, 'error', errMsg)
              useGenProgress.getState().setVideoError(errMsg)
              useGenProgress.getState().setVideoPhase('error')
              return
            }
            return
          }
          unknownCount = 0

          // ── Progress from WebSocket tracker ──
          if (s.status === 'running' || s.status === 'queued') {
            // Fetch progress percentage from WebSocket tracker
            try {
              const progRes = await fetch(`/api/comfy/progress?prompt_id=${encodeURIComponent(promptId)}`)
              if (progRes.ok) {
                const progData = await progRes.json()
                if (progData.progress) {
                  const pct = progData.progress.percent
                  useGenQueue.getState().setProgress(queueId, pct, 100)
                  // Only update shared progress store for the RUNNING prompt
                  if (s.status === 'running') {
                    useGenProgress.getState().setVideoProgress(pct, 100)
                  }
                }
                // (правка 950) Текущий узел + шаг + время на узле: карточка
                // показывает «3D-апскейлер · 2:14» вместо голых 0%/50%.
                if (s.status === 'running' && (progData.node || progData.title)) {
                  useGenProgress.getState().setVideoStage({
                    node: typeof progData.node === 'string' ? progData.node : null,
                    title: typeof progData.title === 'string' ? progData.title : null,
                    step: typeof progData.step === 'number' ? progData.step : null,
                    total: typeof progData.total === 'number' ? progData.total : null,
                    elapsedMs: typeof progData.nodeMs === 'number' ? progData.nodeMs : null,
                  })
                }
              }
            } catch { /* non-critical */ }

            // Update phase and queue status
            if (s.status === 'running') {
              if (runningSince === null) runningSince = Date.now()
              // (фикс) Terminal-status guard: элемент мог стать error/done/cancelled
              // между guard в начале tick() и этим вызовом (race с rehydration).
              const guardItem = useGenQueue.getState().items.find((i) => i.id === queueId)
              if (guardItem && ['done', 'error', 'cancelled'].includes(guardItem.status)) {
                clearTimer(promptId)
                return
              }
              const cur = useGenProgress.getState().video
              if (cur.promptId !== promptId) {
                // The card must follow the job that is actually EXECUTING —
                // previews/progress are keyed to the executing prompt. Take
                // the card over (forced) from a merely-queued or dead prompt.
                const tracked = useGenQueue.getState().items.find((i) => i.promptId === cur.promptId)
                const trackedRunning = tracked
                  ? tracked.status === 'running'
                  : cur.phase === 'running'
                if (!trackedRunning) {
                  useGenProgress.getState().startVideoGen(promptId, true)
                }
              }
              if (useGenProgress.getState().video.phase !== 'running') {
                useGenProgress.getState().setVideoPhase('running')
              }
              useGenQueue.getState().setStatus(queueId, 'running')
            } else {
              // This prompt is waiting behind other jobs — its duration
              // timer must start only when its turn comes.
              sawQueued = true
              // (фикс) Terminal-status guard для queued-ветки
              const guardItem = useGenQueue.getState().items.find((i) => i.id === queueId)
              if (guardItem && ['done', 'error', 'cancelled'].includes(guardItem.status)) {
                clearTimer(promptId)
                return
              }
              // Only set 'queued' in shared store if no other item is running
              const anyRunning = useGenQueue.getState().items.some(
                (i) => i.status === 'running' && i.id !== queueId
              )
              useGenQueue.getState().setStatus(queueId, 'queued')
              const cur = useGenProgress.getState().video
              if (!anyRunning && cur.phase !== 'running') {
                // Карточка может следить за ЗАВЕРШЁННОЙ/отменённой задачей
                // (напр., прошлой генерацией) — забираем её на эту queued,
                // иначе карточка опрашивает мёртвый prompt и осциллирует
                // «Готово»/«В очереди».
                const tracked = cur.promptId
                  ? useGenQueue.getState().items.find((i) => i.promptId === cur.promptId)
                  : null
                const trackedActive = tracked
                  ? ['submitting', 'queued', 'running'].includes(tracked.status)
                  : false
                if (!trackedActive) {
                  useGenProgress.getState().startVideoGen(promptId, true)
                } else {
                  useGenProgress.getState().setVideoPhase('queued')
                }
              }
            }
          } else if (s.status === 'error') {
            // (правка 1212) Прерванный /interrupt прогон ComfyUI описывает как
            // error (status_str='error' + execution_interrupted). Если задачу
            // отменили мы — это чистая отмена, а не красный баннер.
            if (wasGenCancelRequested(promptId)) {
              finishCancellation(promptId, queueId)
              return
            }
            clearTimer(promptId)
            const label = s.detail || 'Ошибка генерации'
            useGenQueue.getState().setStatus(queueId, 'error', label)
            useGenProgress.getState().setVideoError(label)
            useGenProgress.getState().setVideoPhase('error')
            void cleanupExtendClips(promptId) // (правка 336) extclip-мусор при error
          } else if (s.status === 'done') {
            clearTimer(promptId)
            // REAL generation time from ComfyUI WS execution events
            // (server-measured). Single source of truth for BOTH the gallery
            // Single source of truth: server-measured execution time from
            // ComfyUI WebSocket events. Poll-based estimates are unreliable
            // (startedAt = button press, not execution start) and cause the
            // gallery badge to show less time than the .meta.json sidecar.
            // If the tracker missed the events, durationMs stays null and we
            // simply don't record a duration (better nothing than wrong).
            const execMs = typeof s.execution_ms === 'number' && s.execution_ms > 0
              ? s.execution_ms
              : null
            // Fallback-цепочка (серверные WS-события потеряны):
            //  1) runningSince — момент, когда тик впервые увидел 'running'
            //     (чистое время исполнения, без ожидания в очереди);
            //  2) Date.now() - startedAt — только если задача НИ РАЗУ не была
            //     в очереди за чужими работами (иначе в бейдж уезжали бы
            //     минуты ожидания — противоречило «better nothing than wrong»).
            let durationMs: number | null = execMs
            if (durationMs === null) {
              if (runningSince !== null) durationMs = Date.now() - runningSince
              else if (!sawQueued) durationMs = Date.now() - startedAt
            }
            useGenQueue.getState().setStatus(queueId, 'done')
            useGenProgress.getState().setVideoPhase('done')
            useGenProgress.getState().setVideoProgress(100, 100)
            // (правка 259) Явный сигнал всем галереям (не только фазовый
            // staggered-reload): гарантирует перерисовку в ЛЮБОЙ смонтиро-
            // ванной вкладке сразу по завершении джоба.
            useGalleryRefresh.getState().bump()
            // Notification sound (if enabled) — (правка 1113) общий хелпер
            notifyGenerationDone()
            // Save metadata with output filename
            // Fallback: if history returns no outputs, find the newest video file from the output dir
            const doSave = async () => {
              let outputs = s.outputs
              const _genParamsEarly = genParamsMap.get(promptId)
              const _isExtend = (_genParamsEarly?.generation_mode === 'extend')
              // (правка 194) extend: каждый клип пишет СВОЯ VHS_VideoCombine
              // (после pass 2) — файлы Minimax_Studio_extclip_<i>_*; сортируем
              // по индексу клипа. include_hot=1: задача уже done — файлы
              // финальные, а 4-секундный HOT_SKIP иначе мог скрыть свежие.
              if (_isExtend) {
                outputs = []
                try {
                  const filesRes = await fetch('/api/comfy/files?type=video&include_hot=1')
                  if (filesRes.ok) {
                    const filesData = await filesRes.json()
                    const startedAtSec = startedAt / 1000 - 10 // mtime skew allowance
                    const ownSub = (_genParamsEarly?.output_subfolder || '') as string
                    const clipFiles = (filesData.files ?? [])
                      .map((f: { filename?: string; subfolder?: string; mtime?: number }) => {
                        const m = /^Minimax_Studio_extclip_(\d+)/.exec(f.filename || '')
                        return { index: m ? parseInt(m[1], 10) : -1, f }
                      })
                      .filter((x: { index: number; f: { subfolder?: string; mtime?: number } }) =>
                        x.index >= 0 &&
                        (x.f.subfolder || '') === ownSub &&
                        typeof x.f.mtime === 'number' && x.f.mtime >= startedAtSec)
                      .sort((a: { index: number }, b: { index: number }) => a.index - b.index)
                    if (clipFiles.length > 0) {
                      outputs = clipFiles.map((x: { f: { filename: string; subfolder?: string } }) => ({
                        filename: x.f.filename,
                        subfolder: x.f.subfolder || '',
                        type: 'output',
                      }))
                    }
                  }
                } catch { /* ignore */ }
                if (outputs.length === 0) {
                  console.warn('[concat] extend: файлы клипов Minimax_Studio_extclip_<i> не найдены в output/')
                }
              } else if (!outputs || outputs.length === 0) {
                try {
                  const filesRes = await fetch('/api/comfy/files?type=video')
                  if (filesRes.ok) {
                    const filesData = await filesRes.json()
                    const startedAtSec = startedAt / 1000 - 10 // mtime skew allowance
                    const ownSub = (_genParamsEarly?.output_subfolder || '') as string
                    const fresh = (filesData.files ?? []).filter(
                      (f: { hasMeta?: boolean; mtime?: number; subfolder?: string; filename?: string }) =>
                        (f.subfolder || '') === ownSub &&
                        typeof f.mtime === 'number' && f.mtime >= startedAtSec,
                    )
                    if (fresh.length > 0) {
                      outputs = fresh.map((f: { filename: string; subfolder?: string }) => ({
                        filename: f.filename,
                        subfolder: f.subfolder || '',
                        type: 'output',
                      }))
                    }
                  }
                } catch { /* ignore */ }
              }
              // Record the duration against the actual VIDEO output — using
              // the same fallback filename the metadata save uses, so the
              // gallery badge appears even when history returned no outputs.
              const badgeFilename =
                outputs?.find((o) => o.filename?.match(/\.(mp4|webm|mov|m4v)$/i))?.filename ||
                outputs?.[0]?.filename ||
                undefined
              if (durationMs !== null) {
                useGenDurations.getState().record(durationMs, 'video', badgeFilename)
              }
              if (outputs?.length) {
                // (правка 180) CRITICAL: saveMetadata удаляет params из genParamsMap.
                // Нужно сохранить params ДО вызова, иначе concat не увидит
                // extend_source_video и пропустит склейку.
                const storedParams = genParamsMap.get(promptId)
                const srcVideo = storedParams?.extend_source_video as string | null | undefined
                await saveMetadata(promptId, outputs, durationMs)
                // (правка 194) extend: N-way склейка — исходное видео + все
                // клипы (клипы уже отсортированы по индексу; между собой их
                // сгенерировала цепочка motion-context, швы бесшовные).
                if (srcVideo && _isExtend) {
                  // (правка 384, ОТКАЧЕНА правкой 417) Ветка metaOnly для
                  // собранного воркфлоу combined-файла удалена вместе с
                  // латент-комбайном extend. Склейка снова ВСЕГДА ffmpeg:
                  // исходник + extclip_<i> → /api/comfy/concat.
                  const inputs = [
                    { name: srcVideo, kind: 'source' as const, subfolder: '' },
                    // (правка 420) .latent (combined, пост-сборка) в склейку
                    // не идёт — только видеофайлы клипов.
                    ...outputs
                      .filter((o: { filename?: string }) => !o.filename?.match(/\.latent$/i))
                      .map((o: { filename: string; subfolder?: string }) => ({
                        name: o.filename,
                        kind: 'output' as const,
                        subfolder: o.subfolder || '',
                      })),
                  ]
                  try {
                    const concatRes = await fetch('/api/comfy/concat', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      // (правка 193) 0.5-секундный crossfade на стыке «оригинал →
                      // первый клип» был заметен как «фэйд»; 3 кадра (0.125 с)
                      // сглаживают скачок между съёмкой и рендером, но не читаются
                      // как растворение. Между клипами переходы не нужны — там
                      // единая цепочка генерации (xfade с малым fade только на
                      // стыке source|clip0, дальше running-формула уменьшает
                      // перекрытие каждого следующего стыка до тех же 3 кадров).
                      // (правка 210/213) Клип 0 начинается с 17-кадрового
                      // перекрытия хвоста исходника (узел сохраняет их при срезе
                      // seed-префикса) — режем те же 0.708 с с КОНЦА исходника,
                      // чтобы шов лёг на перекрытие, а не на стык двух декодов.
                      // (правка 229) Стык «исходник → клип 0»: 16 кадров
                      // пере-декодированного конца исходника, кроссфейд
                      // 8 кадров (0.33с, «подлиннее» по просьбе) смешивает
                      // ОДНИ И ТЕ ЖЕ моменты — без двоения.
                      // (правка 210/213) Клип 0 начинается с 17-кадрового
                      // перекрытия хвоста исходника (узел сохраняет их при срезе
                      // seed-префикса) — режем те же 0.708 с с КОНЦА исходника,
                      // чтобы шов лёг на перекрытие, а не на стык двух декодов.
                      // (правка 249) fade = 3/24 c (3 кадра) — короткое сглаживание
                      // скачка (VAE-раундтрип, микроконтраст) на стыке двух
                      // независимых декодов. НЕ смешиваем 22 кадра warmup клипа i>0
                      // с хвостом клипа i-1: warmup — регенерация под conditioning,
                      // не копия, и xfade 22 кадра перемешивает близкие, но не
                      // идентичные изображения → двоение/наложение (правка 244 дала
                      // именно это). 3 кадра — достаточно для сглаживания скачка,
                      // но не читаются как "растворение" и не двоит.
                      // (правки 210/213, 229) Стык "исходник → клип 0": seed-латент
                      // (идеальная копия хвоста), перекрытие 17 кадров, xfade 8 кадров
                      // смешивает копию с оригиналом — без двоения, не трогаем.
                      // (правка 250) Гармонизация 248+249: context_length = 22
                      // (шаблон) даёт warmup-префикс из 22 ДУБЛИРОВАННЫХ моментов
                      // хвоста клипа i-1 (замер SSIM: 0.93+ в зоне якоря, 0.58-0.72
                      // за ней). fade 3 кадра смешивает только ближайшие кадры;
                      // ОСТАЛЬНЫЕ 19 кадров warmup срезаются головной подрезкой —
                      // иначе таймлайн отыграл бы повтор ~0.8 с на каждом стыке.
                      // [исходник, клип0 (без подрезки), клип1..N (19/24 с головы)]
                      // (правка 251) Выравнивание стыка «исходник → клип 0»:
                      // клип содержит ровно seamOverlapFrames=17 дублированных
                      // кадров хвоста. Бесшовный xfade требует Trim+Fade ≤ 17
                      // (пары моментов совпадают). Было 16+8=24 — фейд на 7 кадров
                      // уходил за пределы дублирования: исходник и клип показывали
                      // РАЗНЫЕ моменты → двоение на движении (стало заметно на
                      // нативном разрешении однопроходной схемы). 9+8=17 — фейд
                      // смешивает попарно совпадающие кадры.
                      // (правка 252) Латент-маскирующая цепочка: файлы клипов
                      // уже без дублированных голов (preserved-голова срезана в
                      // воркфлоу) — межклиповые стыки жёсткие (fade 1 кадр =
                      // технический xfade, повтора контента нет). Стык «исходник →
                      // клип 0» прежний: 17 дублированных кадров, Trim 9 + Fade 8
                      // = 17 (правка 251).
                      // (правка 976) preserved-голова клипа 0 — перерисованный
                      // (правка 982) Стык без перекрытия кадров: клип 0 начинается
                      // с нового кадра, а цвет/движение на шве выравнивает
                      // Python-постобработка (порт ComfyUI-MiniMax-H3-Extender:
                      // seam_fade + optical flow). Это убирает и «растворение»,
                      // и резкий скачок.
                      // (правка 1090) Чистый hard cut показался слишком резким:
                      // граница монтажа приходилась ровно на ПЕРВЫЙ свободный кадр
                      // клипа — самое слабое место непрерывности (модель на этом
                      // шаге меняет позу, межкадровая разница падает с ~9 до ~3.5).
                      // Теперь стык перекрывается 8-кадровым xfade: подрезка головы
                      // клипа (17 кадров) остаётся, а фейд смешивает последние 8
                      // кадров исходника с первыми 8 НОВЫМИ кадрами, то есть разрыв
                      // «размазан» через границу, а не показан одним кадром.
                      // Дублированных кадров при этом нет: таймлайн короче на 8
                      // кадров, позиция стыка в итоговом файле не меняется.
                      body: JSON.stringify({
                        inputs,
                        // (правка 1097) БЕСШОВНЫЙ СТЫК КАЖДОГО КЛИПА: файлы
                        // клипов i>0 теперь несут SEAM_BLEND_FRAMES (12)
                        // кадров
                        // дублированного хвоста предыдущего клипа, поэтому
                        // каждый стык перекрывается xfade ровно по ДУБЛЯМ —
                        // смешиваются попарно совпадающие изображения, фейд
                        // невидим и не двоит. Раньше fade=0 давал hard cut на
                        // границе двух независимых декодов (видимый скачок).
                        fade: 12 / 24,
                        // Стык «исходник → клип 0»: 17 дублированных кадров,
                        // Trim 5 + Fade 12 = 17 — смешиваются совпадающие
                        // моменты, таймлайн не отыгрывает повтор.
                        seamFadeSeconds: 12 / 24,
                        headTrims: [0, 5 / 24],
                        sourceTrimSeconds: 0,
                        // (правка 1104) Обрезать конец ролика до сетки H3
                        // (17k+5) — ровно та длина, до которой обрезан
                        // combined-латент: Refine снова идёт lossless.
                        extendGridTrim: true,
                        seamPolish: true,
                        outName: 'Minimax_Studio_combined',
                        // (правка 364) Итоговый склеенный файл — в ту же
                        // подпапку output, куда писались клипы задачи (папка
                        // оригинала при галерея-источнике, правка 363).
                        outSubfolder: (_genParamsEarly?.output_subfolder || '') as string,
                        // (правка 260) Метаданные ИТОГОВОГО файла продления:
                        // параметры джоба + исходник, из которого сделано
                        // продолжение. Список кликов добавит concat-роут.
                        meta: {
                          ..._genParamsEarly,
                          generation_mode: 'extend',
                          workflow: 'extend-latent-chain-combined',
                          source_video: _genParamsEarly.extend_source_video
                            ? { name: _genParamsEarly.extend_source_video }
                            : null,
                          // (правка 420) latent_file у combined-меты extend —
                          // ВЕРНУЛСЯ в новом качестве: воркфлоу пост-сборкой
                          // (после сэмплеров, модель не участвует) сохраняет
                          // combined-латент того же таймлайна, что ffmpeg-склейка
                          // (перекрытие шва 17 кадров съедается Trim 9 + xfade 8).
                          // Рефайн/тайловый апскейл итога стартуют lossless.
                          ...(() => {
                            // (правка 553) Ищем в s.outputs — ИСХОДНОМ ответе
                            // ComfyUI. Для extend переменная outputs выше была
                            // полностью перезаписана списком видеоклипов
                            // (extclip_*.mp4 из /api/comfy/files?type=video),
                            // куда .latent-файл combined не попадает — find
                            // всегда возвращал undefined, latent_file никогда
                            // не записывался в мету итога, и lossless-рефайн
                            // продлённого видео шёл по mp4-пути с повторным
                            // VAEEncode — ровно то, что правка 420 исключала.
                            const lo = (s.outputs ?? []).find((o: { filename?: string }) => o.filename?.match(/\.latent$/i))
                            return lo
                              ? {
                                latent_file: `${lo.subfolder ? lo.subfolder + '/' : ''}${lo.filename}`,
                                // кадры/разрешение для резолвера — фактические итога:
                                // probe-поля допишет concat-роут (ffprobe combined).
                              }
                              : {}
                          })(),
                          // (правка 264) Время генерации ИТОГОВОГО файла продления:
                          // серверное execution_ms ComfyUI (то же значение, что
                          // уходит в .meta.json отдельных клипов) — бейдж превью
                          // и «Время генерации» в MetaDialog берут generation_time.
                          ...(durationMs !== null
                            ? { generation_time: Math.round(durationMs / 1000) }
                            : {}),
                        },
                      }),
                    })
                    if (concatRes.ok) {
                      const concatData = await concatRes.json()
                      toast.success(tt("Склеено: {{p1}}", { p1: concatData.filename }), { duration: 5000 })
                      // (правка 259) Склейка завершается ПОСЛЕ фазы 'done' —
                      // её фазовые перезагрузки к этому моменту давно отработали,
                      // и итоговое видео не появлялось в галереях до ручного
                      // обновления. Сигналим явно.
                      useGalleryRefresh.getState().bump()
                      // (правка 291) Удаляем промежуточные клипы Minimax_Studio_extclip_<i>
                      // из output/ — пользователь видит только ИТОГОВЫЙ склеенный
                      // файл. Если пользователь захочет повторить генерацию, он
                      // может пере-запустить — клипы пересоздадутся. Удаляем
                      // тихим фоном (ошибка удаления не критична: файл просто
                      // останется в output/ и будет виден в галерее).
                      for (const o of outputs) {
                        if (!o.filename?.match(/^Minimax_Studio_extclip_\d+/i)) continue
                        try {
                          await fetch('/api/comfy/delete', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                              filename: o.filename,
                              subfolder: o.subfolder || '',
                            }),
                          })
                        } catch (delErr) {
                          console.warn('[extend] clip cleanup failed:', o.filename, delErr)
                        }
                      }
                    } else {
                      const errData = await concatRes.json().catch(() => ({}))
                      console.warn(`[concat] FAILED:`, errData.error || concatRes.status)
                      toast.error(tt("Автосклейка не удалась"), { description: errData.error, duration: 6000 })
                    }
                  } catch (ce) {
                    console.warn('[concat] request error:', ce)
                    toast.error(tt("Автосклейка: ошибка сети"), { duration: 5000 })
                  }
                }
              } else {
                genParamsMap.delete(promptId)
                persistGenParams()
              }
            }
            // (правка 328) Пост-обработку (saveMetadata + extend-concat +
            // удаление клипов) выполняет только ОДНА вкладка — держатель
            // lock'а. Остальные вкладки просто наблюдают статусы.
            if (tryAcquirePostProcLock(promptId)) {
              void doSave()
            }
          }
        } catch {
          /* transient network blip — keep polling */
        }
      }

      timersRef.current.set(promptId, timer)
    },
    [clearTimer, saveMetadata, cleanupExtendClips, resetCardIfTracking, finishCancellation]
  )

  // Re-hydrate on mount: re-attach polling for every ACTIVE queue item that
  // survived a page reload (the queue store is persisted). Also point the
  // shared progress card at an active item when it came back idle.
  // (фикс M4) Эффект выполняется ТОЛЬКО на монтировании: pollUntilDone теперь
  // стабилен (см. комментарий выше). Раньше из-за нестабильного pollUntilDone
  // эффект перезапускался на каждом обновлении стора.
  // (fix M3, M4) 'submitting' без prompt_id ≠ сразу «ошибка»: POST /generate
  // летит до 120 с (AbortSignal.timeout(120_000)). Мгновенная пометка ошибки
  // убивала свежие задачи (POST завершался, видео генерировалось, а очередь
  // показывала «Ошибка» и бросала отслеживание). Даём отправке полный таймаут
  // POST + запас; если prompt_id так и не пришёл — только тогда ошибка.
  useEffect(() => {
    const items = useGenQueue.getState().items
    const SUBMIT_GRACE_MS = 150_000 // POST timeout (120 с) + запас
    const graceTimers: ReturnType<typeof setTimeout>[] = []
    for (const it of items) {
      if (it.status !== 'submitting' || it.promptId) continue
      const giveUp = () => {
        const cur = useGenQueue.getState().items.find((x) => x.id === it.id)
        if (cur && cur.status === 'submitting' && !cur.promptId) {
          useGenQueue.getState().setStatus(it.id, 'error', 'Отправка прервана перезагрузкой страницы')
        }
      }
      // (правка 331) Сначала пробуем восстановить prompt_id по clientToken:
      // сервер мог уже поставить задачу в ComfyUI, пока страница
      // перезагружалась. Ретраи до конца grace-окна (POST на сервере мог
      // ещё идти — запись в журнале появится только после постановки).
      if (it.clientToken) {
        const token = it.clientToken
        const tryRecover = async (): Promise<boolean> => {
          try {
            const r = await fetch(`/api/comfy/inflight?token=${encodeURIComponent(token)}`)
            if (!r.ok) return false
            const d = (await r.json()) as { prompt_id?: string }
            if (!d.prompt_id) return false
            const cur = useGenQueue.getState().items.find((x) => x.id === it.id)
            if (cur && cur.status === 'submitting' && !cur.promptId) {
              useGenQueue.getState().setPromptId(it.id, d.prompt_id)
              abortFlagsRef.current.set(d.prompt_id, false)
              pollUntilDone(d.prompt_id, it.id, it.createdAt)
            }
            return true
          } catch {
            return false
          }
        }
        void tryRecover()
        const retry = setInterval(() => {
          const cur = useGenQueue.getState().items.find((x) => x.id === it.id)
          if (!cur || cur.status !== 'submitting' || cur.promptId) {
            clearInterval(retry)
            return
          }
          void tryRecover().then((ok) => {
            if (ok) clearInterval(retry)
          })
        }, 5000)
        graceTimers.push(retry)
      }
      const left = SUBMIT_GRACE_MS - (Date.now() - it.createdAt)
      if (left <= 0) {
        giveUp()
      } else {
        graceTimers.push(setTimeout(giveUp, left))
      }
    }
    for (const it of items) {
      if (!it.promptId) continue
      // (правка 716) Только ВИДЕО-задачи. Раньше фильтра по типу не было, и
      // видео-поллер цеплялся к refine-элементам (у них тоже есть promptId):
      // по 'done' он ставил им 'done' ДО собственной финализации refine-очереди
      // и записывал фиктивную видео-длительность. Глобальный поллер в
      // queue-indicator.tsx этот случай исключает — здесь тоже исключаем.
      if (it.type !== 'video') continue
      if (!['submitting', 'queued', 'running'].includes(it.status)) continue
      if (timersRef.current.has(it.promptId)) continue
      // (правка 1212) Отменённую задачу заново НЕ подхватываем: ComfyUI ещё
      // несколько секунд отдаёт по ней execution_interrupted, и новый поллер
      // нарисовал бы «Ошибку» вместо отмены — ровно тот случай, когда ошибка
      // появлялась после перехода на другую вкладку и обратно.
      if (wasGenCancelRequested(it.promptId)) continue
      abortFlagsRef.current.set(it.promptId, false)
      pollUntilDone(it.promptId, it.id, it.createdAt)
    }
    const cur = useGenProgress.getState().video
    // (правка 1212) Карточка следит за отменённой задачей — чистим её сразу,
    // иначе вкладка навсегда остаётся «идёт генерация» с висящей «Остановить».
    if (cur.phase !== 'idle' && wasGenCancelRequested(cur.promptId)) {
      useGenProgress.getState().resetVideoGen()
    }
    if (cur.phase === 'idle' || !cur.promptId) {
      // (правка 1023) Только ВИДЕО-задачи. Раньше сюда попадала любая
      // активная задача (Refine/ControlNet/…), и вкладки «Генерация»/
      // «Продление» считали чужую генерацию своей: показывали «Остановить»
      // и путали состояние очереди. Чужие задачи идут через свои job-сторы.
      const next =
        items.find((i) => i.type === 'video' && i.status === 'running' && i.promptId && !wasGenCancelRequested(i.promptId)) ??
        items.find((i) => i.type === 'video' && ['submitting', 'queued'].includes(i.status) && i.promptId && !wasGenCancelRequested(i.promptId))
      if (next?.promptId) {
        useGenProgress.getState().startVideoGen(next.promptId)
      }
    }
    return () => {
      for (const t of graceTimers) clearTimeout(t)
    }
  }, [pollUntilDone])

  // (правка 1413) MCP-задача может появиться в общей очереди уже после
  // монтирования вкладки. Подхватываем её тем же поллером, что и обычную
  // генерацию: карточка «Генерация» получает прогресс/этап, а по завершении
  // срабатывают общий финал и обновление галереи.
  useEffect(() => {
    for (const it of queue.items) {
      if (it.type !== 'video' || !it.promptId) continue
      if (!['submitting', 'queued', 'running'].includes(it.status)) continue
      if (timersRef.current.has(it.promptId)) continue
      if (wasGenCancelRequested(it.promptId)) continue
      abortFlagsRef.current.set(it.promptId, false)
      pollUntilDone(it.promptId, it.id, it.createdAt)
    }
  }, [queue.items, pollUntilDone])

  /**
   * Submit a video generation job via ComfyUI.
   * Reference images must already be uploaded to ComfyUI input/
   * (their filenames are in params.references[].path).
   */
  const generate = useCallback(
    async (params: VideoGenerateParams) => {
      const queueId = queue.enqueue(
        'video',
        // (правка 1181) картинка — тот же тракт и та же очередь, но подпись
        // карточки должна говорить «Изображение», а не «Видео».
        params.photoMode === true
          ? `${tt('Изображение')}: ${params.prompt?.slice(0, 50) || ''}`
          : params.prompt?.slice(0, 50) || tt('Видео'),
        // (правка 1202) пропорция канвы этой задачи — из снимка параметров
        // клика, поэтому живая карточка не поедет, если соотношение сторон
        // поменяют уже во время генерации.
        params.previewAspect,
      )

      // (правка 331) clientToken для inflight-восстановления: если страницу
      // перезагрузят, пока POST /generate в полёте, сервер всё равно поставит
      // задачу и журналирует token → prompt_id; rehydrate-эффект найдёт его
      // через GET /api/comfy/inflight вместо «Отправка прервана».
      // (правка 1236) Токен можно передать СВОИМ: тогда вызывающий (например,
      // «Перегенерация» с Доски) находит элемент очереди сразу, не дожидаясь
      // resolve() — enqueue синхронный, а generate() ещё ждёт свой ход в шлюзе.
      const clientToken =
        (typeof params.clientToken === 'string' && params.clientToken)
        || (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`)
      queue.setClientToken(queueId, clientToken)

      // (правка 1201) СНИМОК выбора ассетов на момент нажатия «Генерировать».
      // generate() ждёт свой ход в общей очереди (acquireComfyTurn), а
      // refMods/refModHint читались из стора УЖЕ после получения хода. Итог:
      // ассет, снятый во время первой генерации, молча исчезал из прогонов
      // №2 и №3, стоящих в очереди. Всё остальное уже зафиксировано в params
      // (вкладки собирают его из getState() в момент клика) — здесь только то,
      // что хук дотягивал сам.
      const genMode = params.mode ?? 'ref'
      const photoMode = params.photoMode === true
      const modsSkipped = genMode === 'extend' || (photoMode && genMode === 't2v')
      // (правка 1236) «Перегенерация» с Доски приносит ассеты из сайдкара в
      // самих params: их снимок из UI-выбора в этот момент показывал бы чужой
      // набор (пользователь мог сменить полосу ассетов, не трогая доску).
      const modsOverride = Array.isArray(params.refMods) ? params.refMods : null
      const selectedMods = modsSkipped ? undefined : refModsForSubmit(photoMode ? 'photo' : 'generate')
      const refModsSnapshot = modsSkipped
        ? undefined
        : (modsOverride ?? (selectedMods
          ? selectedMods.map((m) => ({ id: m.id, strength: m.strength }))
          : undefined))
      const refModHintSnapshot = typeof params.refModHint === 'boolean'
        ? params.refModHint
        : modsSkipped
          ? undefined
          : useRefModSelection.getState().hint
      // (правка 1201) extend: имя исходника для авто-склейки — тоже снимок.
      // Фолбэк читался из стора уже после получения хода и мог подставить то
      // видео, которое выбрали, пока задача стояла в очереди.
      const extendSourceFallback = genMode === 'extend'
        ? useGenStore.getState().video.extendSourceVideoPath
        : ''

      // (единая очередь) Ждём свой ход ДО отправки в ComfyUI. Пока ждём,
      // элемент висит «В очереди»; после хода шлюз сам ставит 'submitting'.
      // Если элемент отменили/удалили в ожидании — просто выходим.
      const granted = await acquireComfyTurn(queueId)
      if (!granted || !isComfyTurnActive(queueId)) {
        // (правка 1315) Раньше это был ТИХИЙ выход: пользователь жал «Генерировать»,
        // карточка исчезала, а почему — ни в логе, ни в интерфейсе. Теперь строка
        // есть: без неё жалоба «ничего не происходит» нерасплетается.
        const left = useGenQueue.getState().items.find((i) => i.id === queueId)
        console.warn(
          `[comfy-turn] задача ${queueId} снята до отправки в ComfyUI: ` +
          `ход=${granted ? 'дан' : 'не дан'}, статус=${left ? left.status : 'элемент удалён из очереди'}`,
        )
        return
      }

      // Немедленно показываем «Отправка…» на чистой карточке — БЕЗ данных
      // прошлой задачи. Шлюз уже гарантирует, что другая видео-генерация
      // сейчас не выполняется; более поздние видео в статусе 'queued' не
      // должны блокировать сброс карточки для только что получившей ход.
      const hasActiveInQueue = useGenQueue.getState().items.some(
        (i) => i.type === 'video' && i.status === 'running' && i.id !== queueId
      )
      if (!hasActiveInQueue) {
        useGenProgress.getState().beginVideoSubmit()
      }

      try {
        // Build MiniMaxH3Params from VideoGenerateParams
        // Extract ref image filenames (ComfyUI input/ filenames)
        // (правка 146) режим генерации: в t2v/flf картинки/видео-рефы не идут
        // (кадры — отдельными полями firstFrame/lastFrame)
        // (правка 1201) genMode и photoMode сняты выше — до ожидания очереди.
        const refImages: string[] = []
        const refVideos: Array<{ path: string; includeAudio: boolean; compress?: boolean }> = []
        const refAudios: string[] = []
        // (правка 304) Параллельный массив обрезок аудио-рефов (AudioTrim).
        const refAudioTrims: Array<{ start: number; end: number | null } | undefined> = []
        // (правка 918) Громкость аудио-рефа (audioVolume) в граф не уходит:
        // ползунок в редакторе обрезки нужен только для прослушивания.
        // (правка 161) extend: картинки-рефы идут через extendRefs, не refImages
        if (genMode === 'extend') {
          // extend-режим: рефы из params.extendRefs или из references
          if (params.extendRefs?.length) {
            for (const path of params.extendRefs) {
              if (path && !/^[A-Za-z]:[\\/]/.test(path) && !path.startsWith('/')) {
                refImages.push(path)
              }
            }
          } else if (params.references?.length) {
            for (const ref of params.references) {
              if (ref.kind === 'image' && ref.path) {
                if (!/^[A-Za-z]:[\\/]/.test(ref.path) && !ref.path.startsWith('/')) {
                  refImages.push(ref.path)
                }
              }
            }
          }
        } else if (params.references?.length) {
          for (const ref of params.references) {
            if (!ref.path) continue
            if (/^[A-Za-z]:[\\/]/.test(ref.path) || ref.path.startsWith('/')) {
              throw new Error(
                `Файл «${ref.path}» загружен в старую систему. Удалите его и загрузите заново.`,
              )
            }
            if (ref.kind === 'image') {
              if (genMode === 'ref') refImages.push(ref.path)
            } else if (ref.kind === 'video') {
              if (genMode === 'ref') refVideos.push({ path: ref.path, includeAudio: ref.includeAudio !== false, compress: ref.compress === true })
            } else if (ref.kind === 'audio') {
              refAudios.push(ref.path)
              // (правка 304) Обрезка: добавляем только если реально задана —
              // иначе undefined (нода AudioTrim не вставляется).
              const s = ref.trimStart ?? 0
              const e = ref.trimEnd ?? null
              refAudioTrims.push(s > 0 || (e != null && e > 0) ? { start: s, end: e } : undefined)
            }
          }
        }
        // No references required — the hybrid model supports prompt-only generation

        // (правка 124) Два режима:
        //  • пресет (известные WxH) — это ТОЧНЫЙ номинал: сервер делает
        //    gen = ceil32(nominal), апскейлер «target dimensions», кроп →
        //    ровно номинал (16:9 1080p: 1920×1088 → 1920×1080);
        //  • свободное разрешение (finalResolution > 0) / неизвестные WxH —
        //    MP-путь (finalDimsFromMegapixels: бинарные MP узла + вписанный кроп).
        let aspectRatio = '16:9 (Widescreen)'
        let qualityFinalRes: number | null = null
        let presetDims: { w: number; h: number } | null = null

        // (правка 152) В режиме flf соотношение сторон берётся из первого кадра
        if (genMode === 'flf' && params.firstFrameWidth && params.firstFrameHeight) {
          const ratio = params.firstFrameWidth / params.firstFrameHeight
          if (Math.abs(ratio - 21/9) < 0.2) aspectRatio = '21:9 (Ultrawide)'
          else if (Math.abs(ratio - 16/9) < 0.15) aspectRatio = '16:9 (Widescreen)'
          else if (Math.abs(ratio - 9/16) < 0.15) aspectRatio = '9:16 (Portrait Widescreen)'
          else if (Math.abs(ratio - 1) < 0.1) aspectRatio = '1:1 (Square)'
          else if (Math.abs(ratio - 4/3) < 0.15) aspectRatio = '4:3 (Standard)'
          else if (Math.abs(ratio - 3/4) < 0.15) aspectRatio = '3:4 (Portrait Standard)'
          else if (Math.abs(ratio - 3/2) < 0.15) aspectRatio = '3:2 (Photo)'
          else if (Math.abs(ratio - 2/3) < 0.15) aspectRatio = '2:3 (Portrait Photo)'
          else aspectRatio = '16:9 (Widescreen)'
          // (правка 155) В flf используем номинальные размеры из пресета (480p/720p/1080p),
          // а не фиксированные 0.7 MP. Это позволяет выбрать 480p или 720p и получать
          // соответствующее разрешение (480×854 vs 720×1280 для 9:16), а не одинаковое.
          // (правка 157) Ориентация берётся из КАДРА, не из пресета UI: короткая
          // сторона = заданное качество (min(w,h)), длинная = короткая × (fw/fh) —
          // точная пропорция первого кадра. Горизонтальный кадр + любой пресет
          // (480p/720p/1080p) → всегда горизонтальное видео.
          if (params.resolution) {
            const match = params.resolution.match(/(\d+)\s*x\s*(\d+)/i)
            if (match) {
              const pw = parseInt(match[1], 10)
              const ph = parseInt(match[2], 10)
              const shortSide = Math.min(pw, ph)
              // (правка 887) свободное разрешение в «Кадрах»: номинальные размеры
              // из MP (ползунок) при ТОЧНОЙ пропорции первого кадра. Как и с
              // пресетом, они уходят в targetDimensions — flf остаётся
              // single-pass, апскейлер делает early-return.
              // free-режим эквивалентен finalResolution > 0 (см. toggleFreeResolution).
              const freeMP = params.finalResolution ?? 0
              const dims = freeMP > 0
                ? flfNominalFromMegapixels(params.firstFrameWidth!, params.firstFrameHeight!, freeMP)
                : flfNominalDimensions(shortSide, params.firstFrameWidth, params.firstFrameHeight)
              presetDims = { w: dims.w, h: dims.h }
              // MP для метаданных (не используется в расчёте, только для информации)
              qualityFinalRes = Math.round((dims.w * dims.h / 1_000_000) * 100) / 100
            } else {
              qualityFinalRes = 0.7
            }
          } else {
            qualityFinalRes = 0.7
          }
        } else if (params.resolution) {
          // Exact preset match first; unknown resolutions use ratio heuristic.
          aspectRatio = RES_TO_ASPECT[params.resolution] ?? aspectRatio
          const match = params.resolution.match(/(\d+)\s*x\s*(\d+)/i)
          if (match) {
            const w = parseInt(match[1], 10)
            const h = parseInt(match[2], 10)
            if (RES_TO_ASPECT[params.resolution]) {
              // (правка 124) Известный пресет: WxH — и есть точный номинал
              presetDims = { w, h }
            } else {
              const ratio = w / h
              if (Math.abs(ratio - 21/9) < 0.2) aspectRatio = '21:9 (Ultrawide)'
              else if (Math.abs(ratio - 16/9) < 0.15) aspectRatio = '16:9 (Widescreen)'
              else if (Math.abs(ratio - 9/16) < 0.15) aspectRatio = '9:16 (Portrait Widescreen)'
              else if (Math.abs(ratio - 1) < 0.1) aspectRatio = '1:1 (Square)'
              else if (Math.abs(ratio - 4/3) < 0.15) aspectRatio = '4:3 (Standard)'
              else if (Math.abs(ratio - 3/4) < 0.15) aspectRatio = '3:4 (Portrait Standard)'
              else if (Math.abs(ratio - 3/2) < 0.15) aspectRatio = '3:2 (Photo)'
              else if (Math.abs(ratio - 2/3) < 0.15) aspectRatio = '2:3 (Portrait Photo)'
              else aspectRatio = '16:9 (Widescreen)'
            }
            // Derive final resolution (MP) directly from pixel count
            // (метаданные + MP-путь для неизвестных WxH)
            const totalPx = w * h
            qualityFinalRes = Math.round((totalPx / 1_000_000) * 100) / 100
          }
        }

        // Duration: videoLength is frame count, convert to seconds at 24fps.
        // Keep duration as an exact float (NO integer rounding) so the server's
        // frames formula round-trips on the 17n+5 grid (правка 55).
        const fps = 24
        // (правка 912) минимум 1 с (24 кадра при 24 fps); сетка 17n+5 поднимет
        // значение до ближайшего валидного числа кадров
        // (правка 1181) «Изображения» — служебная длительность: 22 кадра =
        // 22/24 с (правка 1186), картинка = ПЕРВЫЙ кадр этого клипа.
        // (правка 1201) photoMode снят выше — до ожидания очереди.
        const duration = photoMode ? PHOTO_DURATION_SECONDS : Math.max(1, (params.videoLength ?? 60) / fps)
        // Actual frame count the server will produce (node 46:19) — for metadata.
        const videoLengthFrames = framesForDuration(duration, fps)

        // Final resolution: explicit override (>0) > quality-derived > default
        // (правка 1164) Свободный MP-путь зажимается потолком по объёму VRAM —
        // тем же, каким его зажимает сервер (freeMaxMpForVram). Без этого
        // подпись в сайдкаре обещала бы канву больше, чем реально посчитал
        // воркфлоу (например, значение 8.3 Мп, сохранённое с карты 24 ГБ, на
        // машине со 12 ГБ). Пресетные размеры (qualityFinalRes) не трогаем:
        // они едут через targetDimensions, а не через MP.
        const finalResolution = (params.finalResolution && params.finalResolution > 0)
          ? Math.min(getFreeResolutionCapMp(), params.finalResolution)
          : qualityFinalRes ?? 0.7
        // (правка 124) Точные размеры — только для известного пресета и без
        // свободного режима. Шаблон (сервер) из них делает gen = ceil32 и
        // финальный кроп; метаданные — тот же расчёт ниже.
        // (правка 153) В режиме flf single-pass: если есть presetDims — используем их,
        // иначе шаблон рассчитывает из lowRes (finalRes MP).
        // (правка 155) В flf с пресетом (480p/720p/1080p) targetDimensions = номинал,
        // чтобы 480p и 720p давали разные разрешения (480×854 vs 720×1280 для 9:16).
        // (правка 887) В flf свободный режим тоже отдаёт ТОЧНЫЕ размеры через
        // targetDimensions (MP × пропорция кадра), поэтому freeMode (расчёт по
        // квантованному aspect) для flf не применяется.
        const freeMode = genMode !== 'flf' && (params.finalResolution ?? 0) > 0
        const targetDimensions = presetDims && !freeMode
          ? { width: presetDims.w, height: presetDims.h }
          : undefined

        // Actual seed: resolve random (-1) to a concrete value so metadata stores it
        const actualSeed = (params.seed ?? -1) < 0 ? Math.floor(Math.random() * 2 ** 31) : (params.seed ?? -1)

        const body = {
          prompt: params.prompt,
          clientToken, // (правка 331) inflight-восстановление prompt_id
          mode: genMode, // (правка 146) ref | t2v | flf | extend
          // (правка 1181) «Изображения»: картинка = ОДИН кадр 22-кадрового
          // клипа, вывод — SaveImage вместо mp4, папка та же, что выбрана для вывода
          // (правка 1257). Цепочка референсов, ассеты и разрешения — общие с
          // «Генерацией».
          ...(photoMode ? { photoMode: true } : {}),
          // (правки 1273/1274) пресеты-добавки (картинки и видео): id уходят
          // как есть, справочник знает только сервер — один источник правды.
          ...(params.promptPresets ? { promptPresets: params.promptPresets } : {}),
          // (правка 1332) свои пресеты: id → фрагмент (справочник клиентский)
          ...(params.promptPresetsCustom ? { promptPresetsCustom: params.promptPresetsCustom } : {}),
          // (правка 1338) правки встроенных пресетов: id → правленый фрагмент
          ...(params.promptPresetsOverrides ? { promptPresetsOverrides: params.promptPresetsOverrides } : {}),
          pipeline: genMode === 'extend' ? 'full' : (params.pipeline || 'full'), // draft | full
          // (правка 1181) В «Изображениях» качество прохода — такой же выбор
          // пользователя, как в «Генерации»: «Полное» идёт на firstSamplerSteps +
          // sigmaVariant, «Драфт» — одним проходом на draftSteps. Поэтому
          // draftSteps для фото тоже передаются (photo-view кладёт туда те же
          // шаги, что и в поле «Шаги драфта»).
          draftSteps: genMode === 'extend' ? undefined : (params.draftSteps != null ? Math.max(MIN_FIRST_PASS_STEPS, params.draftSteps) : undefined),
          firstFrame: genMode === 'flf' ? params.firstFrame : undefined,
          lastFrame: genMode === 'flf' ? params.lastFrame : undefined,
          firstFrameWidth: genMode === 'flf' ? params.firstFrameWidth : undefined,
          firstFrameHeight: genMode === 'flf' ? params.firstFrameHeight : undefined,
          refImages,
          refVideos: refVideos.length > 0 ? refVideos : undefined,
          refAudios: refAudios.length > 0 ? refAudios : undefined,
          refAudioTrims: refAudioTrims.some(Boolean) ? refAudioTrims : undefined, // (правка 304)
          // (правка 918) refAudioVolumes сюда больше не кладём: громкость в
          // редакторе обрезки — только для прослушивания, модель получает 100%.
          // ref + аудио-реф: Audio Guide вместо ref_audio + сохранение
          // оригинальной дорожки. В t2v/flf не нужно: там гайд уже штатный.
          audioGuide: genMode === 'ref' && params.audioGuide === true && refAudios.length > 0
            ? true
            : undefined,
          keepOriginalAudio: genMode === 'ref' && params.audioGuide === true && refAudios.length > 0
            ? true
            : undefined,
          aspectRatio,
          duration,
          seed: actualSeed,
          targetDimensions, // (правка 124) точный номинал — приоритет над MP
          finalResolution,
          lowResMP: params.lowResMP ?? 0.2,
          // (правка 890) кламп MIN_FIRST_PASS_STEPS — синхронно с шаблоном
          firstSamplerSteps: Math.max(MIN_FIRST_PASS_STEPS, params.firstSamplerSteps ?? 6),
          // Всего шагов расписания pass 1. Раньше поле не доходило до
          // сервера — шаблон всегда брал 2× сплита («6 из 12»), и слайдер
          // «Всего шагов» в UI ни на что не влиял. Дефолт — 6/6.
          firstSamplerTotalSteps: Math.max(MIN_FIRST_PASS_STEPS, params.firstSamplerTotalSteps ?? params.firstSamplerSteps ?? 6),
          sigmaVariant: params.sigmaVariant || '3step',
          pass2Sampler: params.pass2Sampler || 'euler', // (правка 69)
          // (правка 1153) refiner-LoRA (ползунок «Детализация») — сервер
          // применит её только к Pass 2 двухпроходного режима.
          refinerDetail: genMode === 'extend' ? undefined : params.refinerDetail,
          pass1Sampler: params.pass1Sampler || 'euler', // (правка 70)
          pass1Scheduler: params.pass1Scheduler || 'simple', // (правка 70)
          refImageSize: params.referenceDetail || 'match', // (правка 58)
          // (правка 1175) Ассеты (RefMod): своя полоса выбора в панели референсов.
          // В «Продлении» не шлём — у Extender другой тракт и свои референсы,
          // а сервер на неизвестном имени ответил бы отказом всему прогону.
          // (правка 1181) «Изображения» выбирают ассеты отдельно ('photo').
          // (правка 1190) в картинках режима «Текст» ассетов нет: полоса скрыта
          // в UI, и в запрос они не уходят, даже если выбор в сторе остался.
          // (правка 1201) значения берутся из СНИМКА, сделанного до ожидания
          // своей очереди, — иначе снятый позже ассет пропадал у всех прогонов,
          // которые ещё стояли в очереди.
          refMods: refModsSnapshot,
          // (правка 1176) дописывать ли описания ассетов в промпт (общий флаг)
          refModHint: refModHintSnapshot,
          sparseAttention: params.sparseAttention === true, // (правка 387) Sol-Attn default OFF
          sparseTau: params.sparseTau, // (правка 466)
          sparseStartPercent: params.sparseStartPercent, // (правка 466)
          sparseEndPercent: params.sparseEndPercent, // (правка 466)
          sparseMinTokens: params.sparseMinTokens, // (правка 466)
          sparseExtraTokens: params.sparseExtraTokens, // (правка 466)
          vedaAttention: params.vedaAttention === true, // (правка 301)
          vedaGeneratedSparsity: params.vedaGeneratedSparsity, // (правка 403)
          vedaReferenceSparsity: params.vedaReferenceSparsity, // (правка 403)
          vedaFullAttentionLayers: params.vedaFullAttentionLayers, // (правка 403)
          vedaFullAttentionSteps: params.vedaFullAttentionSteps, // (правка 403)
          vedaVerbose: params.vedaVerbose === true, // (правка 403)
          lowVramAttention: params.lowVramAttention !== false,
          chunkFeedForward: params.chunkFeedForward !== false,
          chunkFFChunks: params.chunkFFChunks ?? 2,
          chunkFFThreshold: params.chunkFFThreshold ?? 4096,
          // (правка 1089) bounded attention: пользовательская настройка; сервер
          // решает по ней + VRAM (auto = вкл. на картах <12 ГБ).
          boundedAttentionMode: params.boundedAttention ?? 'auto', // (правка 1131)
          // (правка 1095) размеры кусков attention-цепочки (head_chunks и
          // token_chunk; 0 = авторазмер по VRAM, который знает только сервер).
          lowVramHeadChunks: params.lowVramHeadChunks ?? 0,
          boundedTokenChunk: params.boundedTokenChunk ?? 0,
          // (правка 1131) авто-временные окна: длинный клип сам режется на окна,
          // если прогноз пика VRAM выше бюджета карты.
          autoContextWindows: params.autoContextWindows !== false,
          // (правка 1313) «не дробить ничего» — сервер снимает узлы LowVRAM /
          // Bounded / ChunkFF и авто-окна целиком
          h3Splitting: params.h3Splitting === 'off' ? 'off' : 'auto',
          latentUpscaler3D: params.latentUpscaler3D !== false, // (правка 806)
          // (правка 1262) бэкенд апскейлера и резкость — из настроек программы
          latentUpscalerBackend: normalizeLatentUpscalerBackend(params.latentUpscalerBackend),
          latentUpscalerSharpness: clampSharpness(params.latentUpscalerSharpness),
          // (правка 829) «Зациклено»: только не в extend. Шаблон патчит модель
          // (MiniMaxStudioLoop) и декодирует через MiniMaxStudioLoopDecode.
          loop: genMode !== 'extend' && params.loop === true ? true : undefined,
          loopPadClips: genMode !== 'extend' && params.loop === true ? params.loopPadClips : undefined,
          loopViews: genMode !== 'extend' && params.loop === true ? params.loopViews : undefined,
          outputSubfolder: params.outputSubfolder || '', // (правка 91)
          // (правка 161) extend-режим: клипы + рефы (refImages → extendRefs)
          extendClips: genMode === 'extend' ? (params.extendClips || []) : undefined,
          extendRefs: genMode === 'extend' ? refImages : undefined,
          // (правка 164) extend: исходное видео для продления
          extendSourceVideo: genMode === 'extend' ? params.extendSourceVideo : undefined,
          extendSourceName: genMode === 'extend' ? params.extendSourceName : undefined, // (правка 385)
          extendSourceSubfolder: genMode === 'extend' ? params.extendSourceSubfolder : undefined, // (правка 385)
          // (правка 423) extend: двухпроходный режим (low-res → апскейл → рефайн)
          extendTwoPass: genMode === 'extend' ? false : undefined, // (правка 979) только один проход
          // Шаги клипа продления: undefined = «авто» (фолбэк шаблона —
          // firstSamplerSteps, а клиент при наличии меты исходника подставляет
          // его pass1_steps сам). Раньше поле терялось здесь — значение из UI
          // молча игнорировалось и клипы всегда шли с firstSamplerSteps.
          extendClipSteps: genMode === 'extend' ? params.extendClipSteps : undefined,
        }

        const myEpoch = interruptEpoch
        // (правка 141, фикс Phase 4) Таймаут 120 с: сервер может ждать
        // освобождения mutex (фоновая выгрузка, выгрузка LLM) + upload
        // референсов + submit. 60 с было мало: AbortSignal убивал запрос,
        // а сервер продолжал работу → «двойная» задача в ComfyUI.
        // 120 с достаточно для всех нормальных сценариев.
        const res = await fetch('/api/comfy/generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(120_000),
        })

        const data = await res.json()
        if (!res.ok || !data.prompt_id) {
          // (правка 141) Логируем статус и тело ответа — для диагностики
          // «третье видео не добавляется».
          console.error(`[gen] generate() failed: HTTP ${res.status}`, data)
          throw new Error(data.error || `Не удалось отправить задачу в ComfyUI (HTTP ${res.status}).`)
        }

        const promptId = data.prompt_id as string
        // (правка 1131) План VRAM из ответа сервера: прогноз пика и выбранное
        // окно. Виден в DevTools, когда прогон уходит окнами.
        if (data.vramPlan) console.info('[vram-plan]', data.vramPlan)

        // (fix H2) Пользователь нажал «Отмена», пока POST был в полёте:
        // задача уже в ComfyUI, но UI её не отслеживает. Отменяем её на
        // сервере сразу и НЕ запускаем поллинг/карточку.
        if (interruptEpoch !== myEpoch || !isComfyTurnActive(queueId)) {
          // (правка 1315) Причина видна в логе: без неё выглядит как «ничего не
          // происходит», хотя задача была принята ComfyUI и снята нами.
          console.warn(
            `[comfy-turn] задача ${queueId} снята после постановки в ComfyUI ` +
            `(prompt_id ${promptId}): ${interruptEpoch !== myEpoch ? 'пользователь остановил очередь' : 'элемент очереди ушёл в терминальный статус, пока шёл POST'}`,
          )
          // Остановить уже принятую ComfyUI-задачу. Не оставляем её
          // «сиротой», если очередь отменили, пока POST был в полёте.
          // (правка 1212) Помечаем prompt_id отменённым ДО cancel — иначе
          // поллер/галерея увидят execution_interrupted как ошибку.
          markGenCancelRequested(promptId)
          await fetch('/api/comfy/cancel', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ prompt_id: promptId }),
          }).catch(() => {})
          genParamsMap.delete(promptId)
          persistGenParams()
          queue.remove(queueId)
          return
        }

        queue.setPromptId(queueId, promptId)
        abortFlagsRef.current.set(promptId, false)

        // Staged references (uploaded while ComfyUI was down) have been
        // transferred server-side — update the stored paths so previews
        // and future generations use the real ComfyUI input/ names.
        const transfers = (data.staged_transfers ?? {}) as Record<string, string>
        if (Object.keys(transfers).length > 0) {
          const store = useGenStore.getState()
          for (const ref of store.video.refs) {
            const mapped = transfers[ref.path]
            if (mapped && mapped !== ref.path) {
              store.updateVideoRef(ref.id, { path: mapped })
            }
          }
        }

        // (правки 121, 124 → 930) ACTUAL финальные размеры — ТОТ ЖЕ расчёт, что
        // в шаблоне: единая resolveGenerationFinalDims. Прежние копии для flf и
        // «Драфта» округляли канвас до 32 ДО расчёта итога, поэтому бейдж и
        // сайдкар писали округлённый размер (1920×1088, 864×480) вместо
        // выбранного пресета (1920×1080, 854×480).
        const draft = genMode !== 'extend' && params.pipeline === 'draft'
        const finalDims = resolveGenerationFinalDims({
          targetDimensions,
          aspect: aspectRatio,
          finalResMP: finalResolution,
          singleCanvas: genMode === 'flf' || draft,
        })
        const metaOutW = finalDims.outW
        const metaOutH = finalDims.outH

        // Store params for metadata saving.
        // Reference paths go through staged_transfers so the sidecar records
        // the real ComfyUI input/ names, not the local staged ones.
        // (правка 302) extend: рефы идут через params.extendRefs (refImages),
        // а params.references пуст — без этой ветки у extend-джобов сайдкары
        // (и клипов, и combined) записывали references: [] и рефайн/апскейл
        // теряли якоря идентичности.
        const metaReferences = genMode === 'extend'
          ? refImages.map((p) => ({
              type: 'image',
              path: transfers[p] ?? p,
              role: params.references?.find((r) => r.kind === 'image' && r.path === p)?.imageIntent || '',
            }))
          : (params.references ?? []).map((r) => ({
              type: r.kind,
              path: transfers[r.path] ?? r.path,
              role: r.imageIntent || '',
              // (правка 785) include_audio для видео-рефов: без него сайдкар
              // не запоминал снятую галочку «использовать звук», и «Повторить»
              // возвращал её включённой — генерация падала на видео без звука.
              ...(r.kind === 'video' && { include_audio: r.includeAudio !== false }),
              ...(r.kind === 'video' && r.compress === true && { compress: true }),
            }))
        // (правка 470) flf: первый кадр — в references сайдкара (якорь
        // идентичности для рефайна; раньше references у flf-видео были пусты
        // и цепочка якорей обрывалась на первом же рефайне). Дедуп по path.
        if (genMode === 'flf' && params.firstFrame) {
          const ffPath = transfers[params.firstFrame] ?? params.firstFrame
          if (ffPath && !metaReferences.some((r) => r.path === ffPath)) {
            metaReferences.unshift({ type: 'image', path: ffPath, role: '' })
          }
        }
        genParamsMap.set(promptId, {
          prompt: params.prompt,
          generation_mode: genMode, // (правка 146) ref | t2v | flf
          // (правка 1181) метка пиксельного джоба: сайдкар пишется на каждом
          // PNG, а «Править»/«Повторить» возвращаются во вкладку «Изображения».
          ...(photoMode ? { photo: true } : {}),
          ...(genMode === 'ref' && params.audioGuide === true && refAudios.length > 0 && {
            audio_guide: true,
            keep_original_audio: true,
          }),
          ...(genMode === 'flf' && {
            first_frame: transfers[params.firstFrame ?? ''] ?? params.firstFrame ?? null,
            last_frame: transfers[params.lastFrame ?? ''] ?? params.lastFrame ?? null,
            // (правка 157) Размеры первого кадра — для «Повторить»: без них
            // ориентация из кадра не восстановится и flf снова сломается.
            first_frame_width: params.firstFrameWidth ?? null,
            first_frame_height: params.firstFrameHeight ?? null,
            // (правка 158) Итоговый номинал flf (WxH из flfNominalDimensions) —
            // «Повторить» восстанавливает ТОЧНО эти размеры, а не UI-пресет.
            flf_resolution: flfFinalResolution(params) ?? null,
          }),
          // Папка вывода этой задачи — для fallback-поиска выходного файла
          // (фильтр по своей подпапке, чтобы не украсть чужой файл)
          output_subfolder: params.outputSubfolder || '',
          model_type: 'minimax_h3_ref2va',
          workflow: draft ? 'draft-single-pass' : 'two-pass-latent-upscaler',
          pipeline: draft ? 'draft' : 'full',
          // (правка 1161) Refiner-LoRA «Детализация»: берём ЧЕСТНОЕ значение из
          // ответа сервера (0 — если это драфт, сила 0 или файла нет на диске),
          // а не из настроек UI. Иначе сайдкар врал бы, что лора была в графе.
          // По имени `refiner_detail` — как в Refine и Tile Upscale.
          ...(Number(data.applied_refiner_detail) > 0
            ? { refiner_detail: Number(data.applied_refiner_detail) }
            : {}),
          // (правка 1206) Ассеты (RefMod), которые реально сели в граф. Пишутся
          // той же функцией, что и в серверной мете: у сайдкара merge по job_id,
          // и расходящиеся наборы полей означали бы, что «кто записал последним»
          // решает, есть ли в метаданных ассеты. Значения берём из ОТВЕТА сервера
          // (разрешённый набор), а не из выбора в UI — к моменту записи их могли
          // и снять.
          ...metaAppliedRefMods(data.applied_refmods, data.refmods_tokens, data.refmods_skipped),
          // (правка 829) «Зациклено»: в mp4 ровно один цикл — на 5 кадров
          // меньше запроса. В сайдкар пишем фактическую длину файла (как для
          // refine/extend): «Повторить» подаст это число, а узел 46:19 снова
          // снапнет его до 17k+5 — запрос выйдет тот же.
          ...(genMode !== 'extend' && params.loop === true && {
            loop: true,
            loop_frames: Math.max(17, videoLengthFrames - 5),
            loop_pad_clips: params.loopPadClips ?? 1,
            loop_views: params.loopViews ?? 1,
          }),
          seed: actualSeed,
          resolution: `${metaOutW}x${metaOutH}`,
          aspect_ratio: aspectRatio,
          final_resolution_mp: finalResolution,
          // (правка 810) Фактическая канва pass 1 (а не слайдер): floor — ½ Мп
          // и 1/2.25 финальной площади, сверху — ползунок (правка 1209).
          // Extend пишет слайдер, как и раньше.
          low_res_mp: (() => {
            if (genMode === 'extend') return params.lowResMP ?? 0.2
            const p1 = computePass1Canvas(
              aspectRatio,
              finalDims,
            clampLowResMP(params.lowResMP ?? 0.2, finalResolution),
            targetDimensions,
            genMode === 'flf' || draft,
            pass1EnforcesFloor({ lowResMP: params.lowResMP ?? 0.2, photoMode }),
          )
            return Math.round(((p1.w * p1.h) / (1024 * 1024)) * 1000) / 1000
          })(),
          video_length: genMode !== 'extend' && params.loop === true
            ? Math.max(17, videoLengthFrames - 5)
            : videoLengthFrames,
          duration_seconds: (genMode !== 'extend' && params.loop === true
            ? Math.max(17, videoLengthFrames - 5)
            : videoLengthFrames) / fps,
          fps,
          // Extend: фактические шаги КЛИПА (override > шаги исходника/first) —
          // мету результата читает следующее продление как «авто».
          pass1_steps: genMode === 'extend'
            ? Math.max(MIN_FIRST_PASS_STEPS, params.extendClipSteps ?? params.firstSamplerSteps ?? 6)
            : Math.max(MIN_FIRST_PASS_STEPS, params.firstSamplerSteps ?? 6),
          pass1_total_steps: Math.max(MIN_FIRST_PASS_STEPS, params.firstSamplerTotalSteps ?? params.firstSamplerSteps ?? 6),
          ...(draft && { draft_steps: Math.max(MIN_FIRST_PASS_STEPS, params.draftSteps ?? 6) }),
          pass2_steps: { '3step': 3, '4step': 4, '5step': 5, '6step': 6, '7step': 7 }[params.sigmaVariant || '3step'] ?? 3,
          sigma_variant: params.sigmaVariant || '3step',
          pass2_sampler: params.pass2Sampler || 'euler', // (правка 69)
          pass1_sampler: params.pass1Sampler || 'euler', // (правка 70)
          pass1_scheduler: params.pass1Scheduler || 'simple', // (правка 70)
          // (правка 1162) ни одна лора не включена автоматически; силы
          // пользовательских лор живут в loras.json, применённые LoRA перечислены в `lora`.
          minimax_h3_reference_detail: params.referenceDetail || 'match', // (правка 58) — meta-dialog уже умеет показывать это поле
          sparse_attention: params.sparseAttention === true, // (правки 168→387) Sol-Attn default OFF
          // (правка 466) настройки Sol-Attn в сайдкар — «Повторить» восстанавливает
          ...(params.sparseAttention === true && {
            sparse_tau: params.sparseTau ?? 1.3,
            sparse_start_percent: params.sparseStartPercent ?? 0.2,
            sparse_end_percent: params.sparseEndPercent ?? 1.0,
            sparse_min_tokens: params.sparseMinTokens ?? 12288,
            sparse_extra_tokens: params.sparseExtraTokens ?? 256,
          }),
          veda_attention: params.vedaAttention === true, // (правка 301)
          // (правка 403) veda-настройки в сайдкар — «Повторить» восстанавливает
          ...(params.vedaAttention === true && {
            veda_generated_sparsity: params.vedaGeneratedSparsity ?? '90%',
            veda_reference_sparsity: params.vedaReferenceSparsity ?? '90%',
            veda_full_attention_layers: params.vedaFullAttentionLayers ?? '',
            veda_full_attention_steps: params.vedaFullAttentionSteps ?? '',
            veda_verbose: params.vedaVerbose === true,
          }),
          low_vram_attention: params.lowVramAttention !== false,
          chunk_feed_forward: params.chunkFeedForward !== false,
          // (правка 1089) режим bounded attention как выбор пользователя
          // (фактическое решение принимает сервер по VRAM).
          bounded_attention_mode: params.boundedAttention ?? 'auto', // (правка 1131)
          // (правка 1095) размеры кусков attention-цепочки — для «Повторить».
          low_vram_head_chunks: params.lowVramHeadChunks ?? 0,
          bounded_token_chunk: params.boundedTokenChunk ?? 0,
          auto_context_windows: params.autoContextWindows !== false, // (правка 1131)
          latent_upscaler_3d: params.latentUpscaler3D !== false, // (правка 806)
          // (правка 1262) чем апскейлили латент и с какой резкостью — чтобы
          // «Повторить» и перегенерация с Доски собрали ТОТ ЖЕ тракт
          latent_upscaler_backend: normalizeLatentUpscalerBackend(params.latentUpscalerBackend),
          latent_upscaler_sharpness: clampSharpness(params.latentUpscalerSharpness),
          ...(params.chunkFeedForward !== false
            ? {
                chunk_ff_chunks: params.chunkFFChunks ?? 2,
                chunk_ff_threshold: params.chunkFFThreshold ?? 4096,
              }
            : {}),
          // Поле `lora` не дублируем: сервер сам пишет фактически применённые
          // LoRA (customLoras) в pending-meta.
          references: metaReferences,
          // extend-режим: имя исходного видео (для авто-конкатенации после генерации)
          // (правка 174) Safeguard: если params.extendSourceVideo пустой, пробуем
          // восстановить из store (пользователь мог загрузить видео, но path потерялся)
          extend_source_video: (() => {
            if (genMode !== 'extend') return null
            if (params.extendSourceVideo) return params.extendSourceVideo
            // (правка 1201) фолбэк берётся из снимка клика, а не из live-стора
            if (extendSourceFallback) {
              return extendSourceFallback
            }
            return null
          })(),
          // (правка 176) Сколько клипов в этой задаче — для N-way склейки.
          extend_clips_count: genMode === 'extend' ? (params.extendClips?.length || 0) : 0,
          // (правка 423) extend: двухпроходный режим — в сайдкар
          ...(genMode === 'extend' && { extend_two_pass: false }), // (правка 979)
          // (правка 303) extend: ВСЯ цепочка промптов клипов (осмысленные,
          // trim; «.» тестовых клипов отбрасываем) — в сайдкары клипов и
          // combined-файла. concat-роут дописывает перед ними цепочку
          // исходника → полный путь «исходник → клип 1 → … → клип N».
          ...(genMode === 'extend' && (() => {
            const chain = (params.extendClips ?? [])
              .map((c) => (c.prompt || '').trim())
              .filter((p) => /[a-zA-Zа-яА-ЯёЁ\u00c0-\u024f\u0400-\u04ff]{2,}/.test(p))
            return chain.length > 0 ? { extend_prompts: chain } : {}
          })()),
          started_at: Date.now(),
        })
        persistGenParams()

        pollUntilDone(promptId, queueId, Date.now())
        useGenProgress.getState().startVideoGen(promptId)
        // (правка 1236) идентификатор элемента очереди — вызывающему (Доска);
        // задачи «в очереди» тот отслеживает по clientToken, см. выше.
        return queueId
      } catch (err) {
        // (фикс Phase 4) Детальная диагностика: логируем ТОЧНУЮ ошибку,
        // включая HTTP-статус и тело ответа. Это видно в DevTools console.
        const isTimeout = err instanceof DOMException && err.name === 'AbortError'
        const isNetwork = err instanceof TypeError && /fetch|network/i.test(err.message)
        let errMsg: string
        if (isTimeout) {
          errMsg = 'Таймаут запроса (120 с). Сервер, вероятно, ждёт освобождения GPU. Попробуйте ещё раз.'
        } else if (isNetwork) {
          errMsg = 'Веб-сервер недоступен (ERR_CONNECTION_REFUSED). Убедитесь, что start.bat запущен.'
        } else {
          errMsg = err instanceof Error ? err.message : String(err)
        }
        // (правка 141) Если ComfyUI не запущен — показываем понятное сообщение
        const isComfyDown = /ComfyUI не отвечает|Failed to load resource|502|Bad Gateway|ERR_CONNECTION_REFUSED/i.test(errMsg)
        const displayMsg = isComfyDown
          ? 'ComfyUI не запущен или не отвечает. Запустите start.bat и подождите, пока ComfyUI запустится (30-90 секунд).'
          : errMsg
        console.error(`[gen] generate() CAUGHT: type=${isTimeout ? 'timeout' : isNetwork ? 'network' : 'other'}`, err, `| displayMsg: ${displayMsg}`)
        queue.setStatus(queueId, 'error', displayMsg)
        // Явный тост: 409 от vram-arbiter (ассистент занят VRAM) и другие
        // ошибки отправки должны быть видны сразу, а не только в очереди задач
        toast.error(tt("Генерация не отправлена"), { description: displayMsg, duration: 8000 })
        const cur = useGenProgress.getState().video
        if (cur.phase === 'idle' || cur.phase === 'done' || cur.phase === 'error' || cur.phase === 'submitting') {
          useGenProgress.getState().setVideoPhase('error')
          useGenProgress.getState().setVideoError(displayMsg)
        }
      }
    },
    [queue, pollUntilDone]
  )

  /**
   * (правка 931) «Остановить» под превью отменяет ТОЛЬКО текущую задачу —
   * ту, за которой следит карточка (или которая реально выполняется).
   * Остальные элементы очереди остаются: шлюз comfy-turn освобождает ход и
   * следующая задача стартует автоматически. Раньше здесь отменялись ВСЕ
   * видео-элементы (submitting/queued/running) — один клик убивал всю очередь.
   * (правка 1212) Отмена становится видимой СРАЗУ: ComfyUI- cancel уезжает в
   * фон, а карточка и элемент очереди гасятся до него; прерванный прогон
   * помечается как отменённый, чтобы execution_interrupted не показался ошибкой.
   */
  const interrupt = useCallback(async () => {
    const card = useGenProgress.getState().video
    const activeVideo = useGenQueue
      .getState()
      .items.filter((i) => i.type === 'video' && ['submitting', 'queued', 'running'].includes(i.status))
    // Текущая: карточка → promptId; иначе выполняющаяся; иначе отправляемая
    // (POST в полёте, promptId ещё нет). Только queued — не трогаем: при
    // активной генерации «текущая» найдётся раньше, а кнопка Stop видна лишь
    // на активной карточке.
    const current =
      (card.promptId ? activeVideo.find((i) => i.promptId === card.promptId) : undefined) ??
      activeVideo.find((i) => i.status === 'running') ??
      activeVideo.find((i) => i.status === 'submitting')
    if (!current) {
      // (правка 1212) Задачи в очереди уже нет, а карточка всё ещё «идёт
      // генерация» — это и есть висящая «Остановить»: элемент удалён, а карточку
      // никто не сбросил. Молчать нельзя: чистим карточку.
      if (['submitting', 'queued', 'running'].includes(card.phase)) {
        markGenCancelRequested(card.promptId)
        useGenProgress.getState().resetVideoGen()
        toast.info(tt("Генерация отменена"))
      }
      return
    }

    // (fix H2) Ломаем эпоху: если у ТЕКУЩЕЙ задачи POST /generate ещё в
    // полёте, её продолжение увидит смену и отменит уже принятую задачу.
    // Эпоха захватывается после acquireComfyTurn, поэтому на ожидающие
    // следующие задачи инкремент не влияет.
    interruptEpoch++

    // Set abort flag FIRST — prevents the in-flight poll response from
    // overwriting the clean state with a spurious 'error'.
    if (current.promptId) {
      abortFlagsRef.current.set(current.promptId, true)
      // (правка 1212) Та же отметка на уровне модуля: её переживут unmount
      // вкладки и второй поллер, поэтому «Генерация → Изображения → обратно»
      // больше не превращает отмену в красный баннер.
      markGenCancelRequested(current.promptId)
    }
    useGenQueue.getState().setStatus(current.id, 'cancelled')

    // (правка 1212) UI гасим ДО отмены в ComfyUI. /api/comfy/cancel — это
    // /queue, /interrupt и перепроверка (таймауты по 5 с), а во время GPU-шага
    // ComfyUI отвечает медленно: пока ждали этот POST, кнопка «Остановить»
    // выглядела мёртвой.
    if (current.promptId) clearTimer(current.promptId)
    // Сбрасываем карточку, только если она следила за отменённой задачей —
    // иначе следующая генерация «подхватит» карточку как обычно.
    if (card.promptId === current.promptId || (!current.promptId && card.phase === 'submitting')) {
      useGenProgress.getState().resetVideoGen()
    }
    // Remove cancelled item from queue
    useGenQueue.getState().remove(current.id)

    toast.info(tt("Генерация отменена"))

    if (current.promptId) {
      const pid = current.promptId
      try {
        await fetch('/api/comfy/cancel', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt_id: pid }),
        })
      } catch (e) {
        // (правка 1212) Баннера нет — карточка уже чистая. В консоль пишем:
        // если ComfyUI отмену не взял, задача продолжит рендериться, и это
        // должно быть видно в логе.
        console.warn('[gen] /api/comfy/cancel не прошёл:', e)
      }
      // (правка 336) extclip-мусор при cancel — до удаления params из Map.
      await cleanupExtendClips(pid)
      genParamsMap.delete(pid)
      persistGenParams()
    }
  }, [cleanupExtendClips, clearTimer])

  const reset = useCallback(() => {
    clearAllTimers()
    useGenProgress.getState().resetVideoGen()
  }, [clearAllTimers])

  return {
    phase: progressStore.video.phase,
    error: progressStore.video.error,
    promptId: progressStore.video.promptId,
    progressValue: progressStore.video.progressValue,
    progressMax: progressStore.video.progressMax,
    executingNode: progressStore.video.executingNode,
    executingTitle: progressStore.video.executingTitle,
    nodeStep: progressStore.video.nodeStep,
    nodeTotal: progressStore.video.nodeTotal,
    nodeElapsedMs: progressStore.video.nodeElapsedMs,
    statusMessage: progressStore.video.statusMessage,
    generate,
    interrupt,
    reset,
  }
}
