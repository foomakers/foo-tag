// Release notes generated from the commit subjects since the previous tag. Pure, so the
// shape is tested without touching git. No secrets are ever emitted (subjects only).

export interface NotesInput {
  tag: string
  previousTag: string | null
  commitSubjects: readonly string[]
}

export function generateNotes(input: NotesInput): string {
  const { tag, previousTag, commitSubjects } = input
  const range = previousTag ? `${previousTag}..${tag}` : `(initial release) → ${tag}`
  const lines = commitSubjects.map(s => `- ${s}`)
  const body = lines.length > 0 ? lines.join('\n') : '- No changes recorded since the previous tag.'
  return [`# ${tag}`, '', `Changes since ${range}:`, '', body, ''].join('\n')
}
