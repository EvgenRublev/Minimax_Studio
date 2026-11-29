import { NextResponse } from 'next/server'
import { gpuVramTotalGb } from '@/lib/comfy/gpu-vram'
import {
  H3_RESOLUTION_TIERS,
  freeMaxMpForVram,
  isTierAvailable,
  tierMinVramGb,
} from '@/lib/comfy/resolution-tiers'

export const dynamic = 'force-dynamic'

/**
 * (правка 1164) GET /api/comfy/gpu-vram
 *
 * Объём видеопамяти и выводы из него для выбора разрешения: потолок
 * «Свободного разрешения» и доступность тиров 1440p / 2160p.
 *
 * Нужно потому, что список тиров теперь общий (см. resolution-tiers.ts), а
 * вкладка Refine цели в Мп не берёт из model-options — ей нужен отдельный
 * замер. Ответ кэшируется на 5 минут в браузере и на 10 минут на сервере
 * (gpu-vram.ts), потому что значение не меняется.
 *
 * Ответ:
 *   { ok, gb, free_max_mp, tiers: { [тир]: { min_vram_gb, available } } }
 *   • gb = null — объём не определился (AMD/CPU-only, ComfyUI не отвечает);
 *     тогда тиры не блокируются, а потолок «Свободного» остаётся базовым.
 */
export async function GET() {
  try {
    const gb = await gpuVramTotalGb()
    return NextResponse.json(
      {
        ok: true,
        gb,
        free_max_mp: freeMaxMpForVram(gb),
        tiers: Object.fromEntries(
          H3_RESOLUTION_TIERS.map((tier) => [
            tier,
            { min_vram_gb: tierMinVramGb(tier), available: isTierAvailable(tier, gb) },
          ]),
        ),
      },
      { headers: { 'Cache-Control': 'private, max-age=300' } },
    )
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      { status: 500 },
    )
  }
}
