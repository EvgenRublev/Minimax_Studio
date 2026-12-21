/**
 * (правка 1421) Единая подготовка промптов продления: и вкладка «Продление»,
 * и MCP-инструмент studio_extend_video обязаны давать модели один и тот же
 * якорь <Video 1> и директиву удержания сцены/камеры.
 *
 * Раньше текст жил только внутри extend-view.tsx. Модуль без импортов —
 * безопасен и для клиента, и для серверных схем MCP.
 */

export const EXTEND_CAMERA_LOCK =
  'You are continuing the reference video <Video 1>: keep the exact same scene, location, environment, lighting and time of day as shown in <Video 1>; the same characters with the same appearance and clothing. Continue exactly the same camera angle, framing and camera movement as the reference video; keep the same subject position and shot. Do not change the location, do not introduce a new setting or new characters, do not cut to a new shot.'

/**
 * Дописать <Video 1> и (если промпт ещё не говорит про ракурс/сцену) директиву
 * удержания камеры. Точная копия логики, которая раньше была в extend-view.
 */
export function lockExtendPrompt(prompt: string, hasSourceVideo = true): string {
  let result = prompt.trim()
  if (!hasSourceVideo || !result) return result
  if (!/<Video 1>/i.test(result)) result = `<Video 1> ${result}`
  if (!/camera angle|ракурс|same scene|same location/i.test(result)) {
    result = `${result} ${EXTEND_CAMERA_LOCK}`
  }
  return result
}
