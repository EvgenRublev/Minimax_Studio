/** (правка 1458) Общие типы списка файловых проектов «Монтажа». */

export interface MontageProjectInfo {
  id: string
  name: string
  rev: number
  updatedAt: number
  createdAt: number
  /** Относительный путь файла проекта от корня студии: data/montage/<file>.json */
  file: string
}

export interface MontageProjectsResponse {
  ok: true
  projects: MontageProjectInfo[]
  activeId: string | null
  active: {
    rev: number
    updatedAt: number
    data: unknown
  } | null
}

export interface MontageProjectsMetaResponse {
  ok: true
  projects: MontageProjectInfo[]
  activeId: string | null
  active: {
    rev: number
    updatedAt: number
  } | null
}

export type MontageProjectAction =
  | { action: 'create'; name?: string; data?: unknown }
  | { action: 'select'; id: string }
  | { action: 'rename'; id: string; name: string }
  | { action: 'duplicate'; id: string }
  | { action: 'delete'; id: string }
