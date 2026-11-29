import { NextRequest, NextResponse } from 'next/server'
import { st } from '@/lib/i18n/server'
import { gpuVramTotalGb } from '@/lib/comfy/gpu-vram'
import {
  H3_RESOLUTION_PRESETS,
  H3_RESOLUTION_TIERS,
  freeMaxMpForVram,
  isTierAvailable,
  tierMegapixels,
  tierMinVramGb,
} from '@/lib/comfy/resolution-tiers'

/**
 * GET /api/comfy/model-options?model_type=minimax_h3_ref2va
 * Returns H3 model options for the UI.
 */
export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {

  const { searchParams } = new URL(req.url)
  const modelType = searchParams.get('model_type') || ''

  if (!modelType.includes('minimax_h3')) {
    return NextResponse.json({}, { status: 404 })
  }

  // (правка 1164) Объём VRAM нужен, чтобы помечать тиры 1440p/2160p и задать
  // потолок «Свободного разрешения». Значение кэшируется на 10 минут (gpu-vram),
  // поэтому цена — один запрос /system_stats на сессию; при недоступном ComfyUI
  // берётся nvidia-smi, при неудаче — null (тиры не блокируем, потолок базовый).
  const vramGb = await gpuVramTotalGb()

  return NextResponse.json({
    model_type: modelType,
    fps: 24,
    // Bounds of the H3 model: 60 = 2.5 s min, 719 = 17·42+5 ≈ 30 s max.
    // (правка 59) max повышен с 14.4 с (345) до 30 с — по факту модель
    // генерирует и 30-секундные ролики, реального жёсткого лимита 14.4 с нет.
    // (правка 55): min 124 — нижняя граница, backend сам поднимает ниже.
    // (правка 131) min снижен 124 → 42: минимум теперь ~2 с (42 кадра = 1.75 с
    // при 24 fps, ближайшее к 2 с значение на сетке 17n+5).
    // (правка 138) min повышен 42 → 60: минимум 2.5 с (60 кадров при 24 fps),
    // 1.75 с (42 кадра) полностью убрано из диапазона.
    // (правка 912) min снижен 60 → 24: порог длительности — 1 с (24 кадра при
    // 24 fps). Внутри запрос выравнивается по сетке 17n+5 (1 с → 39 кадров),
    // поэтому фактический минимум чуть больше секунды — это нормально.
    frames_minimum: 24,
    frames_maximum: 719,
    frames_steps: 17,
    default_num_inference_steps: 4,
    turbo_available: true,
    // (правка 124) Значения = ТОЧНОЕ итоговое разрешение (короткая сторона
    // = качество, соотношение точное). Генерация идёт чуть крупнее (каждая
    // ось поднята до кратного 32), в конце — кроп ровно до этого номинала:
    // 16:9 1080p → генерация 1920×1088 → итог 1920×1080.
    // (правка 1164) Таблица одна на всех: `resolution-tiers.ts`. Здесь к тиру
    // добавляется `min_vram_gb` — нижняя граница памяти, с которой тир имеет
    // смысл; клиент помечает такие тиры, а не прячет (выбор остаётся за
    // пользователем). Тиры 1440p/2160p раньше были только в Tile Upscale.
    resolution_presets: Object.fromEntries(
      H3_RESOLUTION_TIERS.map((tier) => [
        tier,
        {
          label: tier,
          values: H3_RESOLUTION_PRESETS[tier],
          megapixels: tierMegapixels(tier),
          min_vram_gb: tierMinVramGb(tier),
          available: isTierAvailable(tier, vramGb),
        },
      ]),
    ),
    resolution_preset_order: [...H3_RESOLUTION_TIERS],
    // (правка 1164) Потолок «Свободного разрешения»: 4 Мп базовый (1092),
    // 8.3 Мп = 4K на картах от 16 ГБ. Клиент использует это число как max у
    // ползунка и поля ввода; сервер пересчитывает его сам (см. generate route).
    free_resolution_max_mp: freeMaxMpForVram(vramGb),
    gpu_vram_gb: vramGb,
    minimax_h3_text_encoder_choices: [
      { value: 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors', label: st("Qwen3VL 32B (рекомендуется)") },
    ],
    minimax_h3_text_encoder_default: 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors',
    omni_reference_limits: { image: 9, video: 3, audio: 3, total: 15 },
    omni_reference_detail_choices: [
      ['Соответствовать выходу (рекомендуется)', 'match'],
      ['Максимальная детализация', 'max'],
    ],
  }, {
    // Static stub data — safe for the browser to cache for the session
    headers: { 'Cache-Control': 'private, max-age=300' },
  })
}
