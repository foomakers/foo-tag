import {
  DeleteParameterCommand,
  GetParameterCommand,
  PutParameterCommand,
  type SSMClient,
} from '@aws-sdk/client-ssm'
import { describe, expect, it } from 'vitest'
import { ssmKeys } from '../ssm-secrets.js'

const PATH = '/foo-tag/test/keys'
const KEY = 'sk-sentinel-12345678'

const named = (name: string, message = name) => Object.assign(new Error(message), { name })

/** Parameter Store reduced to versions of a name, as the adapter uses it. */
function fakeSsm(failure?: Error) {
  const versions = new Map<string, string[]>()
  const sent: unknown[] = []
  const put = ({ Name = '', Value = '' }: PutParameterCommand['input']) => {
    const values = [...(versions.get(Name) ?? []), Value]
    versions.set(Name, values)
    return { Version: values.length }
  }
  const get = ({ Name = '' }: GetParameterCommand['input']) => {
    const [name = '', version] = Name.split(':')
    const values = versions.get(name)
    if (!values) throw named('ParameterNotFound')
    const Value = values[Number(version) - 1]
    if (Value === undefined) throw named('ParameterVersionNotFound')
    return { Parameter: { Value } }
  }
  const send = async (
    command: PutParameterCommand | GetParameterCommand | DeleteParameterCommand,
  ) => {
    if (failure) throw failure
    sent.push(command.input)
    if (command instanceof DeleteParameterCommand) {
      if (!versions.delete(command.input.Name ?? '')) throw named('ParameterNotFound')
      return {}
    }
    return command instanceof PutParameterCommand ? put(command.input) : get(command.input)
  }
  return { client: { send } as unknown as SSMClient, sent }
}

describe('keys in Parameter Store', () => {
  it('writes one SecureString per key and reads the version it was given', async () => {
    const { client, sent } = fakeSsm()
    const keys = ssmKeys(PATH, client)
    expect(await keys.put('provider/openai', KEY)).toBe('provider/openai:1')
    expect(await keys.put('provider/openai', 'replaced-key')).toBe('provider/openai:2')
    expect(sent[0]).toEqual({
      Name: `${PATH}/provider/openai`,
      Value: KEY,
      Type: 'SecureString',
      Overwrite: true,
    })
    expect(await keys.get('provider/openai:1')).toBe(KEY)
    expect(await keys.get('provider/openai:2')).toBe('replaced-key')
    expect(sent.at(-1)).toEqual({ Name: `${PATH}/provider/openai:2`, WithDecryption: true })
  })

  it('reads the Slack secrets by reference (#174)', async () => {
    const keys = ssmKeys(PATH, fakeSsm().client)
    for (const name of ['slack/bot-token', 'slack/signing-secret'])
      expect(await keys.get(await keys.put(name, KEY))).toBe(KEY)
  })

  it('reads an absent key or version as undefined', async () => {
    const keys = ssmKeys(PATH, fakeSsm().client)
    expect(await keys.get('provider/openai:1')).toBeUndefined()
    await keys.put('provider/openai', KEY)
    expect(await keys.get('provider/openai:9')).toBeUndefined()
  })

  it('never repeats what the service said: its message can quote the value', async () => {
    const { client } = fakeSsm(named('ValidationException', `Value '${KEY}' is not valid`))
    const keys = ssmKeys(PATH, client)
    const failure = await keys.put('provider/openai', KEY).catch((e: unknown) => e)
    expect(String(failure)).toContain('ValidationException')
    expect(JSON.stringify([String(failure), Object.entries(failure as object)])).not.toContain(KEY)
    expect((failure as Error).cause).toBeUndefined()
  })

  it('reads only a key reference', async () => {
    const { client, sent } = fakeSsm()
    expect(await ssmKeys(PATH, client).get('../env')).toBeUndefined()
    expect(sent).toEqual([])
  })

  it('deletes a GitHub App key by its reference, once or twice (#177)', async () => {
    const { client, sent } = fakeSsm()
    const keys = ssmKeys(PATH, client)
    const ref = await keys.put('github-app/0f3c', KEY)
    expect(await keys.get(ref)).toBe(KEY)
    await keys.delete(ref)
    expect(sent.at(-1)).toEqual({ Name: `${PATH}/github-app/0f3c` })
    expect(await keys.get(ref)).toBeUndefined()
    await keys.delete(ref)
  })

  it('deletes only a GitHub App key, and says nothing of a failure but its name (#177)', async () => {
    const { client, sent } = fakeSsm()
    await ssmKeys(PATH, client).delete('../env:1')
    await ssmKeys(PATH, client).delete('provider/openai:1')
    expect(sent).toEqual([])
    const failing = ssmKeys(PATH, fakeSsm(named('AccessDenied', `no '${KEY}'`)).client)
    const failure = await failing.delete('github-app/0f3c:1').catch((e: unknown) => e)
    expect(String(failure)).toContain('AccessDenied')
    expect(String(failure)).not.toContain(KEY)
  })
})
