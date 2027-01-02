/** Only final assistant text, not native terminal, auth, account, tool or diagnostic output. */
export type PersonalAnswer = (answer: string) => void
const maximumAnswer = 12_000
export function shareableAssistantText(value: unknown) {
  if (typeof value !== 'string' || value.length > maximumAnswer || value.includes('\0'))
    return undefined
  // Defense in depth. Credentials must already be outside the model's tool and context boundary.
  return value
    .replace(
      /\b(?:sk-(?:ant-)?[A-Za-z0-9_-]{16,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g,
      '[redacted]',
    )
    .replace(/\b(ACCESS_TOKEN|OPENAI_API_KEY|ANTHROPIC_API_KEY)\s*[:=]\s*[^\s]+/gi, '$1=[redacted]')
}
