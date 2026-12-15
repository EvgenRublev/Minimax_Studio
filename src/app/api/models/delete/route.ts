import { NextResponse } from 'next/server'
import { deleteModel } from '@/lib/model-downloader'
import { activeLlmModelId, llmBackend } from '@/lib/llm-runner'
import { st } from '@/lib/i18n/server'

export const dynamic = 'force-dynamic'

/**
 * POST /api/models/delete — удалить скачанные файлы модели (правка 139).
 *
 * Guards:
 *  • Активная LLM-квантизация (llm_assistant*, llm_assistant_qwen) — нельзя:
 *    сначала переключите модель ассистента в селекторе.
 *  • Bonsai выбрана ассистентом → основной квант PQ2_0, движок, mmproj —
 *    под замком (нужны запущенному бэкенду). Лёгкая optional PTQ1_0 —
 *    удаляется свободно: бэкенд подхватит её, только если PQ2_0 отсутствует.
 */
export async function POST(request: Request) {

  try {
    const body = await request.json().catch(() => ({}))
    const modelId: string = body.modelId || ''

    if (!modelId) {
      return NextResponse.json({ error: st("Укажите modelId") }, { status: 400 })
    }

    // (правка 164) Лёгкий квант Bonsai (optional) — не блокируем даже когда
    // Bonsai выбрана: бэкенд подхватит PTQ1_0, только если PQ2_0 отсутствует.
    // Удалять его — легитимное действие (освобождение места, когда PQ2_0 стоит).
    const isBonsaiLight = modelId === 'bonsai_model_light'

    // Основная модель Bonsai (PQ2_0), движок, mmproj — под замком, когда
    // Bonsai выбрана ассистентом: без них бэкенд не запустится.
    // (правка 1344) Набор 2.5 ('bonsai25_*') тоже под замком: он не проходит
    // под префикс 'bonsai_' (7-й символ — «2»), и раньше его можно было
    // удалить, пока 2.5 выбрана ассистентом.
    if (llmBackend() === 'bonsai' && (modelId.startsWith('bonsai_') || modelId.startsWith('bonsai25_')) && !isBonsaiLight) {
      return NextResponse.json(
        { error: st("Bonsai сейчас выбрана моделью ассистента. Сначала переключите модель ассистента (Настройки → LLM), затем удаляйте.") },
        { status: 409 },
      )
    }

    // Активная LLM-квантизация (Gemma/Qwen) — под замком.
    if (modelId === activeLlmModelId()) {
      return NextResponse.json(
        { error: st("Эта модель сейчас выбрана ассистентом. Сначала переключите модель ассистента (Настройки → LLM), затем удаляйте.") },
        { status: 409 },
      )
    }

    const result = deleteModel(modelId)
    if (!result.ok) {
      return NextResponse.json(result, { status: 404 })
    }

    return NextResponse.json({ ok: true })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    )
  }
}
