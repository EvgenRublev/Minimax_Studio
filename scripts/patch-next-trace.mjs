#!/usr/bin/env node
/**
 * scripts/patch-next-trace.mjs — (правка 1375) страховка трассировки от EPERM.
 *
 * Why: next-trace-entrypoints-plugin (внутри next) оборачивает readlink и stat
 * и глотает только EINVAL/ENOENT/UNKNOWN (у stat — ENOENT/ENOTDIR). Чужой
 * мусорный файл с кривыми правами в Temp даёт EPERM — и весь `next build`
 * падает на нём. Патч дописывает EPERM в список глотимых кодов.
 *
 * Файлы лежат в node_modules, их пересобирает `npm ci`, поэтому патч
 * идемпотентен и вызывается из scripts/build.mjs ПЕРЕД каждой сборкой
 * (вручную править node_modules бессмысленно — их сотрёт установка).
 *
 * Запуск отдельно: `node scripts/patch-next-trace.mjs`.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const TARGETS = [
  'node_modules/next/dist/build/webpack/plugins/next-trace-entrypoints-plugin.js',
  'node_modules/next/dist/esm/build/webpack/plugins/next-trace-entrypoints-plugin.js',
];

const NEEDLE = "(e.code === 'EINVAL' || e.code === 'ENOENT' || e.code === 'UNKNOWN')";
const PATCHED = "(e.code === 'EINVAL' || e.code === 'ENOENT' || e.code === 'UNKNOWN' || e.code === 'EPERM')";

/**
 * Пропатчить двойники плагина. Возвращает число изменённых файлов.
 * @param {string} cwd корень проекта
 */
export function patchNextTrace(cwd = process.cwd()) {
  let changed = 0;
  let skipped = 0;
  for (const rel of TARGETS) {
    const p = join(cwd, rel);
    if (!existsSync(p)) {
      console.warn(`[trace-patch] нет файла ${rel} — пропуск`);
      skipped++;
      continue;
    }
    const src = readFileSync(p, 'utf8');
    if (src.includes(PATCHED)) continue; // уже пропатчен — повторный запуск ничего не делает
    if (!src.includes(NEEDLE)) {
      console.warn(`[trace-patch] иголка не найдена в ${rel} — другая версия Next?`);
      skipped++;
      continue;
    }
    writeFileSync(p, src.replace(NEEDLE, PATCHED), 'utf8');
    changed++;
    console.log(`[trace-patch] EPERM добавлен в readlink-враппер: ${rel}`);
  }
  if (skipped) console.warn(`[trace-patch] файлов без правки: ${skipped}`);
  return changed;
}

// Прямой запуск: node scripts/patch-next-trace.mjs
if (process.argv[1] && /patch-next-trace\.mjs$/.test(process.argv[1])) {
  patchNextTrace();
}