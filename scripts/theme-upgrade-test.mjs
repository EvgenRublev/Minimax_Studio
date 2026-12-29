// (правка 1450) Стартовые скрипты из production HTML + настоящая синхронизация
// настроек. Хранилище и сервер изолированы от пользовательского профиля.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'

const require = createRequire(import.meta.url)
const { transformSync } = require('next/dist/build/swc')
const modules = new Map()
function load(name) {
  if (modules.has(name)) return modules.get(name)
  const filename = `src/${name.slice(2)}.ts`
  const { code } = transformSync(readFileSync(filename, 'utf8'), {
    filename, jsc: { parser: { syntax: 'typescript' }, target: 'es2022' }, module: { type: 'commonjs' },
  })
  const exports = {}
  new Function('exports', 'require', code)(exports, load)
  modules.set(name, exports)
  return exports
}

const values = new Map()
const localStorage = {
  getItem: key => values.get(key) ?? null,
  setItem: (key, value) => values.set(key, String(value)),
  removeItem: key => values.delete(key),
}
globalThis.window = Object.assign(new EventTarget(), { localStorage })
const { studioThemeKey } = load('@/lib/studio-themes')
const { pullPrefs, flushPrefs, PREFS_MIRROR_KEY } = load('@/lib/prefs-sync')
let snapshot, sent
globalThis.fetch = async (url, options) => {
  if (options.method === 'POST') sent = JSON.parse(options.body).data
  else assert.equal(url, `/api/settings?key=${PREFS_MIRROR_KEY}`)
  return { ok: true, json: async () => ({ snapshot }) }
}

for (const page of ['index', 'splash']) {
  const html = readFileSync(`.next/server/app/${page}.html`, 'utf8')
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map(match => match[1]).filter(code => code.includes('localStorage') && !code.includes('__next_f'))
  assert.ok(scripts.length, `${page}: нет стартового скрипта темы`)
  function open() {
    const classes = new Set()
    const root = {
      classList: { add: c => classes.add(c), remove: (...names) => names.forEach(c => classes.delete(c)) },
      style: { setProperty() {} }, setAttribute() {}, removeAttribute() {},
    }
    globalThis.document = { documentElement: root }
    for (const script of scripts) runInNewContext(script, { document, window, localStorage })
    return [...classes]
  }
  for (const legacy of [null, 'dark', 'light', 'aurora', 'new-year']) {
    values.clear()
    if (legacy) values.set('theme', legacy)
    assert.deepEqual(open(), ['new-year'], `${page}: предыдущая тема ${legacy}`)
    snapshot = { updatedAt: 10, data: { theme: legacy, 'h3-ui-scale': '90', 'h3-ui-lang': 'en' } }
    const setTheme = theme => localStorage.setItem(studioThemeKey, theme)
    assert.equal(await pullPrefs(setTheme), true)
    assert.equal(values.get('h3-ui-scale'), '90')
    assert.equal(values.get('h3-ui-lang'), 'en')
    assert.equal(values.get(studioThemeKey), 'new-year')
    for (const selected of ['light', 'dark', 'new-year']) {
      setTheme(selected)
      flushPrefs()
      assert.equal(sent[studioThemeKey], selected)
      assert.ok(!('theme' in sent))
      assert.deepEqual(open(), [selected])
      snapshot.updatedAt++
      await pullPrefs(setTheme)
      assert.equal(values.get(studioThemeKey), selected, 'Старое зеркало затёрло выбор')
    }
    snapshot = { updatedAt: 20, data: { [studioThemeKey]: 'light' } }
    await pullPrefs(setTheme)
    assert.deepEqual(open(), ['light'])
    values.set(studioThemeKey, 'invalid')
    assert.deepEqual(open(), ['new-year'])
  }
  console.log(`[theme-upgrade] ${page}: OK — 5 старых профилей, 3 темы, загрузка и сохранение настроек`)
}
