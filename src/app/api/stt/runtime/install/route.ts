/**
 * (правка 1378) Кнопка «установить компонент распознавания» для голосового ввода.
 *
 * GET  /api/stt/runtime/install — состояние установки + установлен ли рантайм;
 * POST /api/stt/runtime/install — запустить скачивание/установку (accept:true —
 *        согласие пользователя: панель заранее показывает, что и под какой
 *        лицензией ставится).
 *
 * Скачивание идёт в фоне, прогресс — через GET (UI опрашивает раз в 1,5 с).
 * Ошибки возвращаются машинными кодами, текст для человека подбирает UI.
 */
import { NextRequest, NextResponse } from 'next/server'
import { getAppConfig } from '@/lib/app-config'
import { localRequestGuard } from '@/lib/local-request-guard'
import {
  startSttRuntimeInstall,
  sttRuntimeInstallState,
  sttRuntimeInstalled,
} from '@/lib/stt-runtime-install'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  const blocked = localRequestGuard(req)
  if (blocked) return blocked
  try {
    const sttDir = getAppConfig().sttDir
    return NextResponse.json({
      state: sttRuntimeInstallState(),
      installed: sttRuntimeInstalled(sttDir),
    })
  } catch (err) {
    return NextResponse.json(
      { error: 'failed', details: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    )
  }
}

export async function POST(req: NextRequest) {
  const blocked = localRequestGuard(req)
  if (blocked) return blocked
  let accept = false
  try {
    const body = (await req.json().catch(() => null)) as { accept?: unknown } | null
    accept = body?.accept === true
  } catch {
    accept = false
  }
  if (!accept) {
    return NextResponse.json({ error: 'consent_required' }, { status: 400 })
  }
  try {
    const sttDir = getAppConfig().sttDir
    const r = startSttRuntimeInstall(sttDir)
    if (!r.ok) return NextResponse.json({ error: 'busy' }, { status: 409 })
    return NextResponse.json({
      ok: true,
      started: r.alreadyInstalled !== true,
      alreadyInstalled: r.alreadyInstalled === true,
    })
  } catch (err) {
    return NextResponse.json(
      { error: 'failed', details: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    )
  }
}
