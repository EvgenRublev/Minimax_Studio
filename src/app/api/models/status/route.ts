import { NextResponse } from 'next/server'
import { getAllModelsStatus, BONSAI_DOWNLOAD_BUNDLES } from '@/lib/model-downloader'

export const dynamic = 'force-dynamic'

export async function GET() {
  const models = getAllModelsStatus()
  // (правка 1344) Карта наборов — для агрегации прогресса виртуальных LLM-id
  // ('llm_assistant_bonsai*'): у них нет записи в реестре, «модель» — набор
  // файлов, и чат-плашка собирает состояние из записей набора.
  return NextResponse.json({ models, llmBundles: BONSAI_DOWNLOAD_BUNDLES })
}
