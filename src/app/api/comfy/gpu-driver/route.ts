import { NextResponse } from 'next/server'
import { getGpuDriverInfo } from '@/lib/comfy/gpu-driver'

/**
 * (правка 1376) GET /api/comfy/gpu-driver
 *
 * Версия видеодрайвера и её пригодность для ComfyUI: движок работает на
 * CUDA 13 (torch 2.11.0+cu130), а CUDA 13.x требует драйвер ≥ 580
 * (таблица совместимости NVIDIA). Заставка опрашивает это после ~5 минут
 * ожидания — юзер получает объяснение с цифрами вместо вечно крутящегося
 * «Идёт загрузка ComfyUI…» (фидбек юзера 7.4.9: старый драйвер).
 *
 * Ответ:
 *   { ok, present, driver, driverMajor, gpuName, minMajor, stale, error }
 *   • present=false — nvidia-smi не ответил (карты NVIDIA нет / утилиты нет);
 *   • stale=true — драйвер есть, но мажорная версия < minMajor.
 */
export const dynamic = 'force-dynamic'

export async function GET() {
  const info = await getGpuDriverInfo()
  return NextResponse.json({ ok: true, ...info })
}