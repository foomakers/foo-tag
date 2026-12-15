import { getLLMText } from '@/lib/get-llm-text'
import { source } from '@/lib/source'

export const dynamic = 'force-static'

export const GET = async () =>
  new Response((await Promise.all(source.getPages().map(getLLMText))).join('\n\n'), {
    headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
  })
