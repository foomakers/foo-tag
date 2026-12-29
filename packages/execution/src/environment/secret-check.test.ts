import { describe, expect, it } from 'vitest'
import { checkEnvironmentSecrets } from './secret-check.js'

// Built at runtime: no literal here may look like a key to the CI secret scan.
const secret = ['sk', 'ant', 'api03', 'a1B2'.repeat(8)].join('-')
const awsKey = 'AKIA' + 'Z'.repeat(16)

const clean = {
  name: 'Pi EC2',
  setupScript: 'pnpm install',
  variables: [{ name: 'NODE_ENV', value: 'test' }],
}
const withVariables = (...variables: { name: string; value: string }[]) => ({
  ...clean,
  variables,
})

describe('checkEnvironmentSecrets', () => {
  it('passes a clean environment', () => {
    expect(checkEnvironmentSecrets(clean)).toBeUndefined()
  })

  it.each(['API_TOKEN', 'api_key', 'SECRET', 'DB_PASSWORD_FILE', 'AWS_CREDENTIAL', 'Key_Id'])(
    'refuses the variable name %s',
    variable => {
      expect(checkEnvironmentSecrets(withVariables({ name: variable, value: 'x' }))).toEqual({
        field: 'variables',
        variable,
        rule: 'name',
      })
    },
  )

  it.each(['KEYBOARD', 'MONKEY_ID', 'TOKENIZER', 'NODE_ENV'])(
    'accepts the variable name %s',
    name => {
      expect(checkEnvironmentSecrets(withVariables({ name, value: 'x' }))).toBeUndefined()
    },
  )

  it.each([
    ['provider key', secret],
    ['AWS key id', awsKey],
  ])('refuses a %s as value, without echoing it', (_name, value) => {
    const refusal = checkEnvironmentSecrets(withVariables({ name: 'A', value }))
    expect(refusal).toEqual({ field: 'variables', variable: 'A', rule: 'value' })
    expect(JSON.stringify(refusal)).not.toContain(value)
  })

  it.each([
    ['setupScript', { ...clean, setupScript: `echo start\nexport A=${secret}\n` }],
    ['name', { ...clean, name: `Pi ${secret}` }],
  ])('refuses a secret in %s, without echoing it', (field, environment) => {
    const refusal = checkEnvironmentSecrets(environment)
    expect(refusal).toEqual({ field, rule: 'value' })
    expect(JSON.stringify(refusal)).not.toContain(secret)
  })

  it('applies the name rule before the value rule', () => {
    expect(checkEnvironmentSecrets(withVariables({ name: 'API_TOKEN', value: secret }))).toEqual({
      field: 'variables',
      variable: 'API_TOKEN',
      rule: 'name',
    })
  })

  it('reports the first offending variable', () => {
    const environment = withVariables(
      { name: 'NODE_ENV', value: 'test' },
      { name: 'A', value: secret },
      { name: 'API_TOKEN', value: 'x' },
    )
    expect(checkEnvironmentSecrets(environment)).toEqual({
      field: 'variables',
      variable: 'A',
      rule: 'value',
    })
  })
})
