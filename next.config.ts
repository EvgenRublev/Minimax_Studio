import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // (правка 587) ignoreBuildErrors удалён: с ним продакшн-сборка отправлялась
  // с непроверенными типами (типовые ошибки вроде isTurbo жили в проде).
  // Проверка типов теперь выполняется на каждом `next build`.
  reactStrictMode: false,
  // (релиз) Исключаем из output-file-tracing тяжёлые рантаймы, к которым
  // приложение обращается по АБСОЛЮТНОМУ пути в рантайме, а не через
  // require(): ComfyUI (портативный Python + исходники), embedded Python
  // апскейлера, whisper-STT, ffmpeg и сборку Bonsai.
  //
  // ВНИМАНИЕ: на Windows эта опция НЕ работает — Next склеивает паттерн с
  // корнем проекта через path.join, получаются обратные слэши, а picomatch
  // считает их экранирующими символами (проверено на Next 16.1.1).
  // Реальное ужатие сборки делает scripts/prune-build.mjs — он обрезает
  // готовые манифесты .nft.json после сборки. Опция оставлена для
  // POSIX-сборок, где path.join даёт прямые слэши.
  outputFileTracingExcludes: {
    '*': [
      'ComfyUI/**',
      'ComfyUI-Easy-Install/**',
      'upscale/bin/**',
      'upscale/logs/**',
      'upscale/jobs/**',
      'stt/**',
      'runtime/**',
      'Bonsai_2_27B/**',
      '.local-input/**',
    ],
  },
  webpack: (config) => {
    // Bundle markdown files (e.g. the H3 prompt guide) as raw source strings.
    // (правка 716) Правило действует ТОЛЬКО для webpack. В Next 16 сборкой по
    // умолчанию является Turbopack, а он правила webpack() НЕ распознаёт
    // (см. node_modules/next/dist/docs/.../08-turbopack.md: «Turbopack replaces
    // webpack, so webpack() configs are not recognized»). Поэтому скрипты
    // dev/build теперь явно запускаются с --webpack (package.json), иначе
    // импорт './prompt-guide.md' (src/lib/h3-prompt-spec.ts) не имел бы
    // загрузчика и dev-сервер падал бы на каждом маршруте, тянущем его.
    if (!config.module) config.module = {};
    if (!config.module.rules) config.module.rules = [];
    config.module.rules.push({
      test: /\.md$/,
      type: "asset/source",
      // Исключаем node_modules: без exclude правило втягивало бы .md из
      // зависимостей в бандл как исходный код.
      exclude: /node_modules/,
    });

    // (правка 1352) Dev-компиляция Next 16 собирает instrumentation.ts под
    // все рантаймы (документация: файл работает и в Node.js, и в Edge —
    // node_modules/next/dist/docs/01-app/03-api-reference/03-file-conventions/
    // instrumentation.md), а она тянет Node-only модули: app-config,
    // extra-model-paths, refmod-config, refmod-purge (fs/path). В браузерной
    // и edge-компиляциях 'fs' у Next не в fallback-списке (в edge — только
    // process), и оверлей «Build Error: Can't resolve 'fs'/'path'» валил
    // каждый маршрут, включая /api/*. register() и так стоит под
    // NEXT_RUNTIME === 'nodejs', поэтому в этих рантаймах модули просто
    // заглушены — код их не исполняет. В Node-компиляции 'fs'/'path'
    // резолвятся нативно, fallback там не задействован.
    // ВАЖНО: в модулях клиентского графа импорты должны быть обычными
    // 'fs'/'path', без «node:»-префикса — схему «node:» webpack в браузерных
    // компиляциях не разбирает даже через alias/fallback (UnhandledSchemeError;
    // refmod-purge.ts переведён на обычные импорты в этой же правке).
    config.resolve = config.resolve || {};
    config.resolve.fallback = {
      ...(config.resolve.fallback || {}),
      fs: false,
      path: false,
    };
    return config;
  },
};

export default nextConfig;
