import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

export interface LlmPage {
  url: string
  data: { title: string; description?: string }
  file: { path: string }
}

const DOCS = join(process.cwd(), 'content', 'docs')

const stripFrontmatter = (raw: string): string => raw.replace(/^---\n[\s\S]*?\n---\n*/, '')

export const getLLMText = async (page: LlmPage): Promise<string> => {
  const raw = await readFile(join(DOCS, page.file.path), 'utf8')
  return `# ${page.data.title} (${page.url})\n\n${page.data.description ? `${page.data.description}\n\n` : ''}${stripFrontmatter(raw).trim()}\n`
}

export const llmsIndex = (pages: LlmPage[]): string =>
  [
    '# LearnnTag',
    '',
    '> Slack-native agent that refines work with the team in a thread — documentation index.',
    '',
  ]
    .concat(
      pages.map(
        p => `- [${p.data.title}](${p.url})${p.data.description ? `: ${p.data.description}` : ''}`,
      ),
    )
    .join('\n') + '\n'
