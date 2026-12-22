import { mention, threadLink, untrusted } from '@learnn/shared'

interface ProposalSource {
  readonly channelId: string
  readonly threadTs: string
  readonly authorId: string
}

function memoryTarget(target: unknown): string {
  if (target === 'AGENTS.md') return target
  if (typeof target === 'string' && target.startsWith('.pair/adoption/')) {
    const parts = target.slice('.pair/adoption/'.length).split('/')
    if (
      parts.every(
        part =>
          /^[\p{L}\p{N}_.-][\p{L}\p{M}\p{N}_ .-]*$/u.test(part) && part !== '.' && part !== '..',
      )
    )
      return target
  }
  return 'AGENTS.md or a file under .pair/adoption/'
}

export function renderMemoryProposal(input: unknown, source: ProposalSource) {
  if (
    !input ||
    typeof input !== 'object' ||
    !('change' in input) ||
    typeof input.change !== 'string'
  )
    return null
  const change = input.change.trim()
  if (!change || /\p{Cc}/u.test(change.replace(/[\n\r\t]/g, ''))) return null

  const target = memoryTarget('target' in input ? input.target : undefined)
  const heading = `Suggested change to ${target}:\n`
  const thread = threadLink('source thread', source.channelId, source.threadTs)
  const text = `Repository memory proposal from ${mention(source.authorId)} · ${thread}\n${heading}${untrusted(change)}\nApply this suggestion through a pull request.`
  const suggestion = heading + change
  return text.length <= 40_000 ? { suggestion, text } : null
}
