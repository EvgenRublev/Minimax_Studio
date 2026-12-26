/**
 * (правка 1273) Библиотека пресетов-«добавок» к промпту: стиль, колор-грейд,
 * плёнка/оптика, ракурс/композиция. Фрагменты на английском — промпты H3
 * пишутся по-английски; русские подписи — только для UI.
 *
 * Механика: выбранный пресет доклеивается к промпту НАПРЯМУЮ (без ассистента)
 * на сервере, в /api/comfy/generate, перед служебным PHOTO_PROMPT_SUFFIX.
 * В сайдкар .meta.json, историю и поле ввода фрагменты не попадают — ровно
 * как суффикс «стоп-кадра» (правка 1208): выбор живёт в сторе вкладки, и
 * «Повторить» воспроизводит его оттуда.
 *
 * Источник формулировок — исследование dev-docs/presets-camera-grade-style.md
 * (официальные гайды MiniMax H3 + словари сообщества). Список «camera» —
 * статичные ракурсы/композиция: вкладка «Изображения» рисует один
 * замороженный кадр, движения камеры (push in, tracking) ему противоречат.
 *
 * Файл изошрен между клиентом и сервером — никаких next/серверных импортов.
 */

export type PresetCategory = 'style' | 'grade' | 'film' | 'camera' | 'motion'

export interface PromptPreset {
  /** стабиный id — уходит в тело запроса и лежит в персисте стора */
  id: string
  /** подпись для UI (русский; перевод для en — в i18n views.json по key=label) */
  label: string
  /** фрагмент промпта (английский) */
  fragment: string
}

/** Значение «ничего не добавлять» — общее для всех категорий. */
export const PRESET_NONE = 'none'

/** Подпись своего пресета в логах — у пользователя своей на сервере нет. */
export const CUSTOM_PRESET_LABEL = 'Свой пресет'

/**
 * Стиль. Первый токен каждого фрагмента совмещён с официальным стилевым
 * токеном H3 (Cinematic / live-action / 2D-animated / 3D CG / claymation /
 * watercolor / vintage film) — гайд требует называть стиль в начале описания
 * шота, и в хвосте промпта он тоже читается.
 */
export const PROMPT_PRESETS: Record<PresetCategory, PromptPreset[]> = {
  style: [
    {
      id: 'cinematic',
      label: 'Кино (блокбастер)',
      fragment:
        'Cinematic live-action look, anamorphic 35mm cinematography, shallow depth of field, teal-and-orange grade with warm skin and cool shadows, rolled-off highlights, fine film grain, dramatic motivated lighting.',
    },
    {
      id: 'arcane',
      label: 'Arcane (Fortiche)',
      fragment:
        'In the style of Arcane by Fortiche Productions, arcane artstyle, 2D-animated painterly 3D render with hand-painted textures, visible thick brushstrokes on faces and fabric, loose painterly background dissolving into concept-art brushwork, two-color light clash of warm amber key against hard cyan rim light, soot-and-brass industrial props, glowing hex crystals, flat-painted smoke and magic accents, dramatic cinematic lighting.',
    },
    {
      id: 'anime90',
      label: 'Аниме 90-х (сэл)',
      fragment:
        '2D-animated hand-drawn 1990s anime cel animation style, bold clean linework, painted static backgrounds, dramatic speed lines, saturated flat cel shading, retro anime color palette.',
    },
    {
      id: 'ghibli',
      label: 'Studio Ghibli',
      fragment:
        'Studio Ghibli style, Hayao Miyazaki aesthetic, 2D-animated painterly hand-drawn animation, soft watercolor backgrounds with lush detail, gentle cel-shaded characters, warm afternoon light, muted earthy palette, big cumulus clouds, cozy nostalgic mood.',
    },
    {
      id: 'pixar',
      label: 'Pixar / Disney 3D',
      fragment:
        'Pixar Disney 3D animation style, 3D CG stylized animated feature film look, expressive large-eyed characters, soft subsurface scattering on skin, warm rim lighting, clean volumetric lighting, slightly exaggerated proportions, high-detail hair and fabric, colorful optimistic palette.',
    },
    {
      id: 'clay',
      label: 'Лепка (claymation)',
      fragment:
        'Claymation stop-motion style, handmade plasticine figures with visible thumbprints in the clay, miniature handcrafted set, soft studio lighting on matte clay texture, charming handmade imperfections.',
    },
    {
      id: 'watercolor',
      label: 'Акварель',
      fragment:
        'Watercolor painting style, pigment blooming into wet paper, soft bleeding edges, visible paper grain, loose delicate brushwork, pastel washes, hand-painted look, tranquil muted colors.',
    },
    {
      id: 'inkwash',
      label: 'Тушь (ink wash)',
      fragment:
        'Traditional East Asian ink wash painting style, black brush strokes bleeding on rice paper, vast empty misty space, minimal palette with a single red accent, flowing calligraphic linework.',
    },
    {
      id: 'sincity',
      label: 'Comics-нуар (Sin City)',
      fragment:
        'In the style of Frank Miller\u2019s Sin City, high-contrast black-and-white comic noir, heavy flat ink shadows with selective spot color in one red accent, halftone shading in deep blacks, rain-slick surfaces, graphic novel framing.',
    },
    {
      id: 'vhs80',
      label: 'Ретро-VHS (80-е)',
      fragment:
        'Vintage film look, 1980s VHS tape aesthetic, slight color bleed and chromatic aberration, soft tracking lines, analog noise and scanline shimmer, warm fluorescent interiors, saturated magentas and cyans, camcorder framing.',
    },
    {
      id: 'gamecg',
      label: 'Игровой CG (синематик)',
      fragment:
        '3D CG real-time game cinematic, Unreal Engine render quality, physically based materials, dramatic rim lighting, cinematic color grading, AAA cutscene composition.',
    },
    {
      id: 'documentary',
      label: 'Документалистика',
      fragment:
        'Live-action documentary style, observational framing, natural available light, true-to-life colors, subtle lens breathing, photojournalist composition.',
    },
    {
      id: 'noir40',
      label: 'Плёночный нуар 40-х',
      fragment:
        '1940s film noir, vintage film black-and-white with deep venetian-blind shadows, hard single-source key light, cigarette haze in light beams, fedora-and-rain atmosphere, studio backlight glow.',
    },
    {
      id: 'anderson',
      label: 'Уэс Андерсон',
      fragment:
        'In the style of Wes Anderson, cinematic live-action, strictly centered symmetrical composition, planimetric flat-on staging, pastel dioramic color palette with mustard and blush accents, meticulous production design, deadpan tableau.',
    },
    {
      id: 'tarkovsky',
      label: 'Тарковски (советский космос)',
      fragment:
        'In the style of Andrei Tarkovsky, 1960s Soviet science-fiction cinema, vintage film look, muted green and earth tones, faded stock, fog and damp concrete, slow existential stillness, archaic machinery details.',
    },
  ],

  grade: [
    {
      id: 'tealorange',
      label: 'Тил-энд-оранж',
      fragment:
        'Hollywood teal-and-orange color grade, warm orange skin tones against teal-blue shadows, high-contrast blockbuster look, rolled-off highlights.',
    },
    {
      id: 'bleach',
      label: 'Bleach bypass',
      fragment:
        'Bleach bypass color grade, heavily desaturated, high contrast, silvery metallic tones, gritty raw look.',
    },
    {
      id: 'vintage',
      label: 'Винтажная плёнка',
      fragment:
        'Vintage film color grade, warm faded yellows, visible film grain, slightly washed reds, nostalgic analog look.',
    },
    {
      id: 'morandi',
      label: 'Моранди',
      fragment:
        'Morandi color palette, muted low-saturation grayish pastel tones, elegant calm and restrained.',
    },
    {
      id: 'cyberpunk',
      label: 'Киберпанк-неон',
      fragment:
        'Cyberpunk neon color grade, magenta and cyan neon from glowing signs over cold blue shadows, wet reflective night.',
    },
    {
      id: 'goldwarm',
      label: 'Тёплое золото',
      fragment:
        'Warm golden nostalgic color grade, honeyed warm tones, soft glow, memory-like.',
    },
    {
      id: 'blackgold',
      label: 'Чёрное золото',
      fragment:
        'Black-and-gold color grade, deep blacks with rich gold highlights, high-contrast luxury look.',
    },
    {
      id: 'hkretro',
      label: 'Гонконгское ретро 90-х',
      fragment:
        '1990s Hong Kong film color grade, warm tones with neon signs and a slight green tint, retro nostalgic dreamlike.',
    },
    {
      id: 'jppastel',
      label: 'Японский пастель',
      fragment:
        'Japanese fresh pastel color grade, bright airy low contrast, creamy whites, soft pastel tones.',
    },
    {
      id: 'darkmoody',
      label: 'Тёмный и тревожный',
      fragment:
        'Dark and moody color grade, crushed shadows, desaturated cold tones, suspenseful noir mood.',
    },
    {
      id: 'vividpop',
      label: 'Яркий поп',
      fragment:
        'High-saturation pop color grade, vivid punchy clashing colors, bright and energetic.',
    },
    {
      id: 'monochrome',
      label: 'Ч/б классика',
      fragment:
        'Cinematic black-and-white, classic monochrome, rich grayscale tonal range emphasizing light and texture.',
    },
    {
      id: 'creamyhaze',
      label: 'Кремовая дымка',
      fragment:
        'Creamy hazy color grade, low contrast faded matte, warm creamy whites, dreamy soft fog.',
    },
    {
      id: 'matrixgreen',
      label: 'Матричный зелёный',
      fragment:
        'Matrix-style green color grade, overall green tint, cold high-tech dystopian mood.',
    },
    {
      id: 'sodium',
      label: 'Натриевая лампа (городской зной)',
      fragment:
        'Sodium vapor color palette, monochromatic orange street lighting, hazy urban heat, deep shadow falloff.',
    },
    {
      id: 'dayfornight',
      label: 'День-ночь',
      fragment:
        'Day-for-night look, cool blue-dominated grade under overcast sky, night-for-day cinematography.',
    },
  ],

  film: [
    {
      id: 'portra',
      label: 'Kodak Portra 400',
      fragment:
        'Kodak Portra 400 film look, soft muted colors, gentle grain, forgiving skin tones, natural light.',
    },
    {
      id: 't500',
      label: 'Tungsten 500T (вечер/интерьер)',
      fragment:
        'Shot on 500T tungsten film stock, warm interior lights balanced against cool window light, fine grain.',
    },
    {
      id: 'cinestill',
      label: 'CineStill 800T (галейшн)',
      fragment:
        'CineStill 800T look, red halation glowing around neon highlights, push-processed grain, night city.',
    },
    {
      id: 'super8',
      label: 'Super-8',
      fragment:
        'Super-8 home film look, faded colors, heavy grain, slight gate weave, warm light leaks.',
    },
    {
      id: 'technicolor',
      label: 'Technicolor 50-х',
      fragment:
        'Vintage three-strip Technicolor look, saturated primaries, clean creamy skin, studio-lit depth.',
    },
    {
      id: 'anamorphic',
      label: 'Анаморфный широкий экран',
      fragment:
        'Anamorphic 35mm cinematography, stretched oval bokeh, subtle horizontal blue lens flare, wide letterbox feel.',
    },
    {
      id: 'grain35',
      label: '35-мм зерно',
      fragment:
        'Shot on 35mm film, soft natural grain, organic color response.',
    },
  ],

  // Статичные ракурсы/композиция — для вкладки «Изображения» (один кадр).
  // Движения камеры — отдельная категория «motion» (только видео): промпт
  // картинки заканчивается «still frame, frozen moment, no motion», и они
  // противоречили бы ему.
  camera: [
    {
      id: 'closeup',
      label: 'Крупный план',
      fragment:
        'A tight close-up shot framing the face, shallow depth of field, background softened.',
    },
    {
      id: 'medium',
      label: 'Средний план',
      fragment:
        'A medium shot framing the subject from the waist up, balanced composition.',
    },
    {
      id: 'wide',
      label: 'Общий план',
      fragment:
        'A wide establishing shot showing the full scene, the subject small within the environment.',
    },
    {
      id: 'macro',
      label: 'Макро',
      fragment:
        'A macro close-up with extreme fine detail, razor-thin depth of field, blurred background.',
    },
    {
      id: 'lowangle',
      label: 'Нижняя точка (снизу вверх)',
      fragment:
        'A low-angle shot looking up at the subject, emphasizing height and dominance.',
    },
    {
      id: 'highangle',
      label: 'Верхняя точка (сверху вниз)',
      fragment:
        'A high-angle shot looking down on the subject, emphasizing smallness and vulnerability.',
    },
    {
      id: 'dutch',
      label: 'Наклоненная камера',
      fragment:
        'A tilted Dutch angle framing with an off-level horizon, subtly unsettling.',
    },
    {
      id: 'pov',
      label: 'От первого лица (POV)',
      fragment:
        'A POV shot from the character\u2019s point of view at eye height.',
    },
    {
      id: 'ots',
      label: 'Через плечо',
      fragment:
        'An over-the-shoulder composition, the foreground shoulder softly framing the scene.',
    },
    {
      id: 'portrait85',
      label: 'Портрет 85mm (боке)',
      fragment:
        'Portrait photography framing, 85mm lens at f/1.8, creamy bokeh, subject sharply separated from the background.',
    },
    {
      id: 'tele',
      label: 'Телеобъектив (сжатие)',
      fragment:
        'Telephoto lens compression, distant background pushed close behind the subject, flat layered depth.',
    },
    {
      id: 'wide24',
      label: 'Широкий 24mm (с окружением)',
      fragment:
        'Wide-angle 24mm framing including rich environmental context, slight edge stretch, deep focus.',
    },
  ],

  // Движения камеры — только для видео. Формулировки идут по официальной
  // формуле гайда H3: тип движения + амплитуда + скорость, натуральной
  // фразой («The camera pushes in with small amplitude at slow speed»).
  // Термины вне официального списка (dolly zoom, rack focus, whip pan) —
  // описательные, работают как естественный язык.
  motion: [
    {
      id: 'static',
      label: 'Статичная камера',
      fragment: 'The camera holds a static shot, locked tripod framing, no movement.',
    },
    {
      id: 'pushin',
      label: 'Медленный наезд',
      fragment: 'The camera pushes in with small amplitude at slow speed toward the subject.',
    },
    {
      id: 'pullout',
      label: 'Отъезд с раскрытием',
      fragment: 'The camera pulls out with large amplitude at slow speed, gradually revealing the wider scene.',
    },
    {
      id: 'panleft',
      label: 'Панорама влево',
      fragment: 'The camera pans left with medium amplitude at slow speed.',
    },
    {
      id: 'panright',
      label: 'Панорама вправо',
      fragment: 'The camera pans right with medium amplitude at slow speed.',
    },
    {
      id: 'tiltup',
      label: 'Тилт вверх (раскрытие высоты)',
      fragment: 'The camera tilts up with large amplitude at slow speed.',
    },
    {
      id: 'truck',
      label: 'Проезд сбоку (параллакс)',
      fragment: 'The camera trucks right with medium amplitude at slow speed, foreground objects sliding past with parallax.',
    },
    {
      id: 'crane',
      label: 'Кран вверх (масштаб сцены)',
      fragment: 'The camera pedestals up with large amplitude at slow speed, rising to reveal the scale of the scene.',
    },
    {
      id: 'arc',
      label: 'Облёт вокруг объекта',
      fragment: 'The camera performs an arc shot around the subject at slow speed, keeping the subject centered.',
    },
    {
      id: 'tracking',
      label: 'Слежение за субъектом',
      fragment: 'A tracking shot follows the moving subject at walking pace, keeping constant distance.',
    },
    {
      id: 'handheld',
      label: 'Ручная камера (документальный стиль)',
      fragment: 'The camera shakes slightly with small organic handheld drifts, documentary feel.',
    },
    {
      id: 'whip',
      label: 'Резкий перевод (whip pan)',
      fragment: 'A fast whip pan with large amplitude blurs the transition to the new framing.',
    },
    {
      id: 'dollyzoom',
      label: 'Эффект Вертиго (dolly zoom)',
      fragment: 'A dolly zoom effect: the camera pushes in while the background seems to stretch away behind the subject.',
    },
    {
      id: 'rackfocus',
      label: 'Перевод фокуса (rack focus)',
      fragment: 'Rack focus shifts from the foreground object to the subject behind it, shallow depth of field throughout.',
    },
  ],
}

/**
 * Разбор выбора из тела запроса: возвращает фрагменты в порядке доклейки
 * (ракурс → движение → стиль → грейд → плёнка). 'none', пустые и неизвестные
 * id пропускаются молча — старый персист или чужой клиент не должны ронять
 * генерацию.
 *
 * (правка 1332) СВОИ пресеты пользователя в серверном справочнике не живут:
 * id лежат в localStorage вкладки, а их фрагменты приходят рядом картой
 * `custom` (id → текст). Выбранный id ищется сначала в PROMPT_PRESETS, затем
 * в `custom`; и там и там ничего — молчаливый пропуск.
 *
 * (правка 1338) Правки встроенных пресетов: клиент шлёт `overrides`
 * (id → правленый фрагмент) из своего override-стора; для выбранного id из
 * каталога она СТАВИТСЯ ВЫШЕ фрагмента каталога. Старый клиент без карты —
 * прежнее поведение байт-в-байт.
 */
export function resolvePresetFragments(
  sel: Partial<Record<PresetCategory, string>> | undefined,
  custom?: Record<string, string>,
  overrides?: Record<string, string>,
): Array<{ category: PresetCategory; id: string; label: string; fragment: string }> {
  if (!sel) return []
  const out: Array<{ category: PresetCategory; id: string; label: string; fragment: string }> = []
  for (const cat of ['camera', 'motion', 'style', 'grade', 'film'] as const) {
    const id = sel[cat]
    if (!id || id === PRESET_NONE) continue
    const preset = PROMPT_PRESETS[cat].find((p) => p.id === id)
    if (preset) {
      // (правка 1338) правка пользователя важнее каталога кода
      const ov = overrides?.[id]
      const frag = typeof ov === 'string' && ov.trim() ? ov.trim() : preset.fragment
      out.push({ category: cat, id, label: preset.label, fragment: frag })
      continue
    }
    // (правка 1332) свой пресет: id живёт в localStorage вкладки, фрагмент
    // приходит картой — серверного справочника о нём не знает
    const frag = custom?.[id]
    if (typeof frag === 'string' && frag.trim()) {
      out.push({ category: cat, id, label: CUSTOM_PRESET_LABEL, fragment: frag.trim() })
    }
  }
  return out
}
