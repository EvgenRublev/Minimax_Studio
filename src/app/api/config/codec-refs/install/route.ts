/**
 * (правка 1319) Кнопка «установить всё само» для ускорения видео-референсов.
 *
 * POST /api/config/codec-refs/install   — начать установку (нужен consent:true:
 *        студия сначала показывает, какой сторонний код и под какой лицензией
 *        ставится, и только после согласия пользователя качает его).
 * GET  /api/config/codec-refs/install   — состояние задачи + чего не хватает.
 *
 * Пользователь не должен лезть под капот (принцип новичка в AGENTS.md): все
 * шаги — скачивание пакета нод по запиненному коммиту, сверка sha256 колеса,
 * pip в портативный Python, загрузка весов штатным механизмом — делает программа.
 */
import { NextRequest, NextResponse } from 'next/server'
import { localRequestGuard } from '@/lib/local-request-guard'
import {
  codecRefsInstallState,
  codecRefsMissingParts,
  startCodecRefsInstall,
} from '@/lib/comfy/codec-refs-install'

export async function GET(req: NextRequest) {
  const blocked = localRequestGuard(req)
  if (blocked) return blocked
  try {
    return NextResponse.json({
      state: codecRefsInstallState(),
      missing_parts: await codecRefsMissingParts(),
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return NextResponse.json({ error: msg }, { status: 500 })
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
    // Согласие обязательно: ставим сторонний код и меняем окружение бэкенда.
    return NextResponse.json(
      { error: 'Требуется согласие на установку сторонних компонентов', consent_required: true },
      { status: 400 },
    )
  }
  const r = startCodecRefsInstall()
  if (!r.ok) {
    return NextResponse.json({ error: r.error }, { status: r.error === 'busy' ? 409 : 500 })
  }
  return NextResponse.json({ ok: true, started: !r.nothingNeeded })
}
