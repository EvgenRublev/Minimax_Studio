// (правка 1175, доработка 1181) Отправка файла в Telegram тем же ботом, что ведёт
// сессию.
//
// ВНИМАНИЕ: токен нигде не печатается — он читается из config.json бота и
// подставляется только в запрос. Ответ Telegram фильтруется: выводим только
// ok / message_id / размер, без тела.
//
// Почему тут ручной https.request, а не fetch: на этой сети DNS для
// api.telegram.org не работает (ENOTFOUND), поэтому bot.mjs уже ходит на него по
// зарезервированным IP (TG_FALLBACK_IPS). Здесь тот же приём: обычный запрос, а
// при сбое резолва — повтор на IP с корректным SNI/Host, иначе TLS-сертификат
// не совпадёт и соединение отвалится.
//
// Использование: node scripts/tg-send-file.mjs <путь_к_файлу> [подпись]
import fs from 'fs'
import path from 'path'
import https from 'https'
import { randomBytes } from 'crypto'

const BOT_DIR = 'C:/Users/PC/tools/telegram-opencode-bot'
const FILE = process.argv[2]
const CAPTION = process.argv.slice(3).join(' ').trim()
const TG_HOST = 'api.telegram.org'
// Те же адреса, что использует бот (официальные DC Telegram).
const FALLBACK_IPS = ['149.154.166.110', '149.154.167.99', '149.154.175.53', '91.108.56.130']

if (!FILE) {
  console.error('использование: node scripts/tg-send-file.mjs <файл> [подпись]')
  process.exit(2)
}
const abs = path.resolve(FILE)
if (!fs.existsSync(abs)) {
  console.error(`нет файла ${abs}`)
  process.exit(2)
}
const stat = fs.statSync(abs)
if (stat.size > 50 * 1024 * 1024) {
  console.error(`файл ${(stat.size / 1024 / 1024).toFixed(1)} МБ — Bot API отдаёт документы только до 50 МБ`)
  process.exit(2)
}

const cfg = JSON.parse(fs.readFileSync(path.join(BOT_DIR, 'config.json'), 'utf-8'))
const token = String(cfg.token || '')
if (!token || token.length < 30) {
  console.error('в конфиге бота нет рабочего токена')
  process.exit(2)
}
const chats = (cfg.allowedUserIds || []).map(String)
if (!chats.length) {
  console.error('в конфиге бота нет allowedUserIds — непонятно, в какой чат слать')
  process.exit(2)
}
const chatId = chats[0]

/** multipart/form-data с документом: поля + файл, границы случайные. */
function buildBody() {
  const boundary = `----h3${randomBytes(12).toString('hex')}`
  const parts = []
  const field = (name, value) =>
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`, 'utf-8')
  parts.push(field('chat_id', chatId))
  if (CAPTION) parts.push(field('caption', CAPTION.slice(0, 1000)))
  parts.push(Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="document"; filename="${path.basename(abs)}"\r\n` +
    `Content-Type: application/octet-stream\r\n\r\n`, 'utf-8'))
  parts.push(fs.readFileSync(abs))
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf-8'))
  return { boundary, body: Buffer.concat(parts) }
}

function post(host, { boundary, body }) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      host,
      port: 443,
      method: 'POST',
      path: `/bot${token}/sendDocument`,
      // при подключении по IP сертификат всё равно должен сверяться с именем
      servername: host === TG_HOST ? undefined : TG_HOST,
      headers: {
        'content-type': `multipart/form-data; boundary=${boundary}`,
        'content-length': body.length,
        ...(host === TG_HOST ? {} : { host: TG_HOST }),
      },
      timeout: 120_000,
    }, (res) => {
      let data = ''
      res.setEncoding('utf-8')
      res.on('data', (c) => { data += c })
      res.on('end', () => {
        let json = null
        try { json = JSON.parse(data) } catch { /* прокси-страница вместо JSON */ }
        resolve({ status: res.statusCode, json })
      })
    })
    req.on('timeout', () => req.destroy(new Error('таймаут запроса к Bot API')))
    req.on('error', reject)
    req.end(body)
  })
}

const payload = buildBody()
const errors = []
// Сначала как обычно (вдруг DNS починился), затем — по IP бота.
for (const host of [TG_HOST, ...FALLBACK_IPS]) {
  try {
    const sent = await post(host, payload)
    const ok = Boolean(sent.json && sent.json.ok)
    console.log(
      `[tg-send] через=${host === TG_HOST ? 'DNS' : 'IP'} чат=${chatId} файл=${path.basename(abs)} ` +
      `(${(stat.size / 1024 / 1024).toFixed(1)} МБ) → HTTP ${sent.status} ok=${ok}` +
      (ok ? ` message_id=${sent.json.result?.message_id}` : ` описание: ${String(sent.json?.description || '').slice(0, 200)}`),
    )
    process.exit(ok ? 0 : 1)
  } catch (e) {
    const msg = `${host}: ${e.code || ''} ${e.message}`.trim()
    errors.push(msg)
    // DNS не работает → сразу пробуем IP-адреса, не ждём по таймауту на каждом
    if (e.code === 'ENOTFOUND' || e.code === 'EAI_AGAIN') break
  }
}
for (const host of (errors[0] && /ENOTFOUND|EAI_AGAIN/.test(errors[0]) ? FALLBACK_IPS : [])) {
  try {
    const sent = await post(host, payload)
    const ok = Boolean(sent.json && sent.json.ok)
    console.log(
      `[tg-send] через=IP чат=${chatId} файл=${path.basename(abs)} (${(stat.size / 1024 / 1024).toFixed(1)} МБ) ` +
      `→ HTTP ${sent.status} ok=${ok}` +
      (ok ? ` message_id=${sent.json.result?.message_id}` : ` описание: ${String(sent.json?.description || '').slice(0, 200)}`),
    )
    process.exit(ok ? 0 : 1)
  } catch (e) {
    errors.push(`${host}: ${e.code || ''} ${e.message}`.trim())
  }
}
console.error(`[tg-send] не отправлено: ${errors.slice(0, 4).join(' | ')}`)
process.exit(1)
