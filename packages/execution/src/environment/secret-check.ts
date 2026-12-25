import type { EnvironmentItem, SecretRefusal } from '@learnn/shared'
import { containsSecret } from '../out/out-checks.js'

const SECRET_SEGMENT = /(?:^|_)(?:SECRET|TOKEN|PASSWORD|KEY|CREDENTIAL)(?:_|$)/i

/** The first thing that looks like a secret; nothing secret may enter a sandbox. */
export function checkEnvironmentSecrets({
  name,
  setupScript,
  variables,
}: Pick<EnvironmentItem, 'name' | 'setupScript' | 'variables'>): SecretRefusal | undefined {
  if (containsSecret(name)) return { field: 'name', rule: 'value' }
  for (const { name: variable, value } of variables) {
    if (SECRET_SEGMENT.test(variable)) return { field: 'variables', variable, rule: 'name' }
    if (containsSecret(value)) return { field: 'variables', variable, rule: 'value' }
  }
  return containsSecret(setupScript) ? { field: 'setupScript', rule: 'value' } : undefined
}
