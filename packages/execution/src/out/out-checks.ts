import type {
  OutCheckConfig,
  OutCheckResult,
  OutFile,
  SkipReason,
  SkippedFile,
} from './out.types.js'

/**
 * Deterministic content-level secret patterns scanned before upload. This is the
 * sandbox-exit gate (no secret leaves the sandbox); the CI secret-scan is a
 * separate layer. Patterns stay conservative — a match withholds the file.
 */
const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/, // AWS access key id
  /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/, // chat-client tokens
  /\bgh[pousr]_[0-9A-Za-z]{20,}\b/, // GitHub tokens
  /\bsk-(?:[0-9A-Za-z]{20,}\b|(?:ant|proj|or|svcacct|admin)-[0-9A-Za-z_-]{20,})/, // provider secret keys
  /\b(?:api[_-]?key|secret|password|token)\s*[:=]\s*['"][^'"]{8,}['"]/i,
]

/** True when the content matches any known secret pattern. */
export function containsSecret(content: string): boolean {
  return SECRET_PATTERNS.some(pattern => pattern.test(content))
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot === -1 ? '' : name.slice(dot + 1).toLowerCase()
}

function byteLength(content: string): number {
  return Buffer.byteLength(content, 'utf8')
}

/** The first failing check for a file, or `null` when it passes all of them. */
function firstFailure(file: OutFile, config: OutCheckConfig): SkipReason | null {
  if (!config.allowedExtensions.includes(extensionOf(file.name))) return 'disallowed-format'
  if (byteLength(file.content) > config.maxBytes) return 'oversize'
  if (containsSecret(file.content)) return 'secret-detected'
  return null
}

/**
 * Classify an `/out` set (AC-2): format → size → secret, in order. Passing files
 * proceed; a failing file is skipped with its reason and never returned as
 * passing — a secret-bearing file is withheld, the rest attach.
 */
export function checkOutFiles(
  files: readonly OutFile[],
  config: OutCheckConfig,
): OutCheckResult {
  const passed: OutFile[] = []
  const skipped: SkippedFile[] = []
  for (const file of files) {
    const reason = firstFailure(file, config)
    if (reason) skipped.push({ name: file.name, reason })
    else passed.push(file)
  }
  return { passed, skipped }
}
