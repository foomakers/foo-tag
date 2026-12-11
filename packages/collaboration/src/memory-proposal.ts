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
  const escaped = change.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  const suggestion = `Suggested change to ${target}:\n${escaped}`
  const thread = `https://app.slack.com/archives/${source.channelId}/p${source.threadTs.replace('.', '')}`
  const text = `Repository memory proposal from <@${source.authorId}> · <${thread}|source thread>\n${suggestion}\nApply this suggestion through a pull request.`
  return text.length <= 40_000 ? { suggestion, text } : null
}
