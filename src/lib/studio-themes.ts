/** Shared by next-themes, the pre-hydration script and preference sync. */
export const defaultStudioTheme = 'new-year'
export const studioThemes = ['dark', 'light', defaultStudioTheme]

// (правка 1450) Старые версии сами сохраняли 'theme' = 'dark' даже без выбора.
// Новый ключ общий для next-themes и зеркала: один раз применяем новый стандарт,
// затем сохраняем любой выбор пользователя, в том числе «Минимал».
export const studioThemeKey = 'h3-theme-v2'
