/**
 * (правка 1318) Статус ускорения видео-референсов CodecOPSD для панели
 * Настроек: включено ли, есть ли ноды в запущенном ComfyUI, лежит ли файл
 * LoRA, и почему функция сейчас не работает.
 *
 * Только GET: изменение — обычный POST /api/config (поле codec_refs), чтобы
 * настройка жила в одном месте с остальными.
 */
import { NextRequest, NextResponse } from 'next/server'
import { localRequestGuard } from '@/lib/local-request-guard'
import { codecRefsStatus } from '@/lib/comfy/codec-refs-state'
import { CODEC_REFS_LORA_FILE, CODEC_REFS_PACK } from '@/lib/comfy/codec-refs'

export async function GET(req: NextRequest) {
  const blocked = localRequestGuard(req)
  if (blocked) return blocked
  try {
    const s = await codecRefsStatus()
    return NextResponse.json({
      ...s,
      pack: CODEC_REFS_PACK,
      lora_file: CODEC_REFS_LORA_FILE,
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}
