'use client'

/**
 * Настройки встроенного MCP-сервера (Настройки → MCP-сервер; правка 1410).
 *
 * Один тумблер открывает/закрывает локальный MCP-эндпоинт. Токен создаётся
 * при первом включении; кнопка «Новый токен» мгновенно отзывает старый.
 * Готовая JSON-конфигурация копируется одним нажатием — без ручной правки
 * файлов и командной строки.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  AlertCircleIcon,
  CopyIcon,
  EyeIcon,
  EyeOffIcon,
  FolderOpenIcon,
  Loader2Icon,
  PlugZapIcon,
  RefreshCwIcon,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { toast } from '@/lib/toast'
import { SettingsCard, SettingsField, SettingsNote, SettingsRow, SettingsToggle } from './settings-ui'

interface McpConfigView {
  enabled: boolean
  token: string
  url: string
  tools: string[]
  folders: { id: string; path: string }[]
  version: string
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export function McpSettingsPanel() {
  const { t: tt } = useTranslation()
  const [cfg, setCfg] = useState<McpConfigView | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [showToken, setShowToken] = useState(false)
  const [confirmRotate, setConfirmRotate] = useState(false)

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/mcp/config', { cache: 'no-store' })
      const data = await res.json().catch(() => null) as (McpConfigView & { error?: string }) | null
      if (!res.ok || !data) throw new Error(data?.error || `HTTP ${res.status}`)
      setCfg(data)
      setLoadError(null)
    } catch (err) {
      setLoadError(errText(err))
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const change = useCallback(async (action: 'enable' | 'disable' | 'rotate' | 'add-folder' | 'revoke-folder', id?: string) => {
    setBusy(action)
    try {
      const res = await fetch('/api/mcp/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, id }),
      })
      const data = await res.json().catch(() => null) as (McpConfigView & { error?: string }) | null
      if (!res.ok || !data) throw new Error(data?.error || `HTTP ${res.status}`)
      setCfg(data)
      setConfirmRotate(false)
      if (action === 'enable') toast.success(tt("MCP-сервер включён"))
      else if (action === 'disable') toast.success(tt("MCP-сервер выключен"))
      else if (action === 'rotate') toast.success(tt("Токен MCP обновлён. Старые подключения больше не работают."))
      else if (action === 'revoke-folder') toast.success(tt("Доступ к папке отозван"))
    } catch (err) {
      toast.error(tt("Не удалось изменить настройки MCP: {{p1}}", { p1: errText(err) }))
    } finally {
      setBusy(null)
    }
  }, [tt])

  const copy = useCallback(async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text)
      toast.success(tt("{{p1}} скопирован", { p1: label }))
    } catch {
      toast.error(tt("Не удалось скопировать"))
    }
  }, [tt])

  const clientConfig = useMemo(() => {
    if (!cfg) return ''
    return JSON.stringify({
      mcpServers: {
        'minimax-studio': {
          type: 'http',
          url: cfg.url,
        },
      },
    }, null, 2)
  }, [cfg])

  if (!cfg) {
    return (
      <SettingsCard icon={<PlugZapIcon className="w-4 h-4" />} title={tt("MCP-сервер")}>
        <div className="flex items-center gap-2 px-4 py-4 text-xs text-muted-foreground">
          {loadError ? (
            <>
              <AlertCircleIcon className="h-4 w-4 text-destructive" />
              <span className="min-w-0 flex-1 break-words">
                {tt("Не удалось загрузить настройки MCP: {{p1}}", { p1: loadError })}
              </span>
              <Button variant="outline" size="sm" className="h-7" onClick={() => void load()}>
                {tt("Повторить")}
              </Button>
            </>
          ) : (
            <>
              <Loader2Icon className="h-4 w-4 animate-spin" />
              {tt("Загрузка настроек MCP…")}
            </>
          )}
        </div>
      </SettingsCard>
    )
  }

  return (
    <div className="space-y-3">
      <SettingsCard
        icon={<PlugZapIcon className="w-4 h-4" />}
        title={tt("MCP-сервер")}
        description={tt("Управление студией из внешних ИИ-агентов по протоколу MCP (Streamable HTTP)")}
      >
        <SettingsRow
          label={tt("Разрешить внешним агентам управлять студией")}
          description={
            cfg.enabled
              ? tt("Локальные агенты подключаются без токена, запускают генерации и управляют файлами галереи и ассетов, включая удаление.")
              : tt("Включение даст локальным агентам доступ без токена к генерации и управлению файлами галереи и ассетов, включая удаление.")
          }
          right={
            <SettingsToggle
              checked={cfg.enabled}
              onChange={(next) => void change(next ? 'enable' : 'disable')}
              disabled={busy !== null}
              label={tt("MCP-сервер")}
            />
          }
        />
        <SettingsRow
          label={tt("Доступно инструментов")}
          description={tt("Генерация, живое превью, файлы и папки, галерея, ассеты, монтаж и доска")}
          right={<Badge variant="secondary" className="text-[10px]">{cfg.tools.length}</Badge>}
        />
        <details className="group px-4 py-3">
          <summary className="cursor-pointer select-none text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground">
            {tt("Показать список инструментов")}
          </summary>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {cfg.tools.map((name) => (
              <code
                key={name}
                className="rounded-md border border-border bg-[var(--surface-2)] px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground"
              >
                {name}
              </code>
            ))}
          </div>
        </details>
      </SettingsCard>

      {(cfg.enabled || cfg.folders?.length > 0) && (
        <SettingsCard icon={<FolderOpenIcon className="h-4 w-4" />} title={tt("Внешние папки")}
          description={tt("Все подключённые агенты смогут просматривать, копировать, переименовывать, перемещать и удалять файлы в этих папках и подпапках.")}>
          {cfg.folders?.map(({ id, path }) => (
            <SettingsRow key={id} label={<span className="break-all">{path}</span>}
              right={<Button type="button" variant="outline" size="sm" className="h-7 text-[11px]"
                disabled={busy !== null} onClick={() => void change('revoke-folder', id)}
                aria-label={tt("Отозвать доступ: {{path}}", { path })}>{tt("Отозвать доступ")}</Button>} />
          ))}
          {cfg.enabled && (
            <div className="flex flex-wrap items-center gap-2 px-4 py-3">
              <Button type="button" variant="outline" size="sm" className="h-8 text-[11px]" disabled={busy !== null}
                onClick={() => void change('add-folder')}>
                {busy === 'add-folder' ? <Loader2Icon className="h-3.5 w-3.5 animate-spin" /> : <FolderOpenIcon className="h-3.5 w-3.5" />}
                {tt("Добавить папку")}
              </Button>
              {!cfg.folders?.length && <span className="text-[11px] text-muted-foreground">{tt("Внешних папок нет")}</span>}
            </div>
          )}
        </SettingsCard>
      )}

      {cfg.enabled && (
        <>
          <SettingsCard
            icon={<PlugZapIcon className="w-4 h-4" />}
            title={tt("Подключение агента")}
            description={tt("Скопируйте готовую настройку в конфигурацию MCP вашего клиента")}
          >
            <SettingsField
              label={tt("Адрес MCP-сервера")}
              description={tt("Пока тумблер включён, локальный агент может подключиться по этому адресу без токена. Клиент должен поддерживать Streamable HTTP.")}
            >
              <div className="flex items-center gap-2">
                <code className="min-w-0 flex-1 truncate rounded-md border border-border bg-[var(--surface-1)] px-2.5 py-1.5 font-mono text-[11px]">
                  {cfg.url}
                </code>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-8 shrink-0 text-[11px]"
                  onClick={() => void copy(cfg.url, tt("Адрес"))}
                >
                  <CopyIcon className="mr-1.5 h-3.5 w-3.5" />
                  {tt("Копировать")}
                </Button>
              </div>
            </SettingsField>

            <SettingsField
              label={tt("Токен для сетевого доступа")}
              description={tt("Нужен только для подключения с другого устройства при включённом BIND_HOST. Локальным агентам на этом компьютере токен не нужен.")}
            >
              <div className="flex items-center gap-2">
                <code className="min-w-0 flex-1 overflow-hidden text-ellipsis rounded-md border border-border bg-[var(--surface-1)] px-2.5 py-1.5 font-mono text-[11px]">
                  {showToken ? cfg.token : cfg.token.replace(/./g, '•')}
                </code>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-8 shrink-0 text-[11px]"
                  onClick={() => setShowToken((v) => !v)}
                >
                  {showToken ? <EyeOffIcon className="mr-1.5 h-3.5 w-3.5" /> : <EyeIcon className="mr-1.5 h-3.5 w-3.5" />}
                  {showToken ? tt("Скрыть") : tt("Показать")}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-8 shrink-0 px-2"
                  title={tt("Копировать токен")}
                  aria-label={tt("Копировать токен")}
                  onClick={() => void copy(cfg.token, tt("Токен"))}
                >
                  <CopyIcon className="h-3.5 w-3.5" />
                </Button>
              </div>
            </SettingsField>

            <SettingsField
              label={tt("Настройка для локального MCP-клиента")}
              description={tt("Локальный JSON без токена — если клиенту нужна явная настройка MCP. Пока тумблер включён, доступ уже открыт.")}
            >
              <pre className="max-h-[160px] overflow-auto whitespace-pre-wrap break-all rounded-lg border border-border bg-[var(--surface-1)] px-3 py-2.5 font-mono text-[10.5px] leading-relaxed text-muted-foreground">
                {clientConfig}
              </pre>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  className="h-8 text-[11px]"
                  onClick={() => void copy(clientConfig, tt("Настройка MCP"))}
                >
                  <CopyIcon className="mr-1.5 h-3.5 w-3.5" />
                  {tt("Скопировать настройку")}
                </Button>
                {confirmRotate ? (
                  <>
                    <Button
                      type="button"
                      variant="destructive"
                      size="sm"
                      className="h-8 text-[11px]"
                      disabled={busy !== null}
                      onClick={() => void change('rotate')}
                    >
                      {busy === 'rotate' ? <Loader2Icon className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : null}
                      {tt("Да, заменить токен")}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-8 text-[11px]"
                      disabled={busy !== null}
                      onClick={() => setConfirmRotate(false)}
                    >
                      {tt("Отмена")}
                    </Button>
                  </>
                ) : (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-8 text-[11px]"
                    disabled={busy !== null}
                    onClick={() => setConfirmRotate(true)}
                  >
                    <RefreshCwIcon className="mr-1.5 h-3.5 w-3.5" />
                    {tt("Новый токен")}
                  </Button>
                )}
              </div>
              {confirmRotate && (
                <p className="mt-2 text-[11px] leading-snug text-destructive">
                  {tt("Старый токен перестанет работать сразу. Агентам понадобится новая настройка.")}
                </p>
              )}
            </SettingsField>
          </SettingsCard>

          <SettingsNote className="rounded-lg border border-border/60 bg-[var(--surface-1)] px-3.5 py-2.5">
            {tt("Сервер работает, пока открыта студия и включён тумблер. Для других устройств нужен токен. Агент не может менять разрешения. Удалённые через MCP файлы можно восстановить до очистки корзины.")}
          </SettingsNote>
        </>
      )}
    </div>
  )
}
