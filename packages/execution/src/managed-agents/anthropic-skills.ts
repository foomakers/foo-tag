import type { SkillFile } from '../repository-workspace/marketplace.js'
import {
  DEFAULT_BASE_URL,
  defaultFetch,
  field,
  type AnthropicManagedAgentsOptions,
  type FetchResponse,
} from './anthropic-managed-agents.js'
import { ManagedAgentsSessionError, SkillRefusedError, type SkillsApi } from './sdk.js'

/** The version of the Skills API reference (ADR-023); it needs no beta header. */
const SKILLS_API_VERSION = '2026-10-21'
/** Everything else is about the key, the quota or the service. */
const REFUSALS = [400, 404, 409, 413, 422]
const MAX_REASON = 300

type Options = Pick<AnthropicManagedAgentsOptions, 'apiKey' | 'baseUrl' | 'fetch'>

/** Custom skills at Anthropic. Their versions are immutable. */
export class AnthropicSkillsApi implements SkillsApi {
  constructor(private readonly options: Options) {}

  async createSkill(name: string, files: readonly SkillFile[]) {
    const created = await this.upload('/v1/skills', name, files)
    return { skillId: textOf(created, 'id'), version: textOf(created, 'latest_version_id') }
  }

  async addVersion(skillId: string, name: string, files: readonly SkillFile[]) {
    const path = `/v1/skills/${encodeURIComponent(skillId)}/versions`
    return { version: textOf(await this.upload(path, name, files), 'id') }
  }

  /** All files go under one top directory, with `SKILL.md` at its root. */
  private async upload(path: string, name: string, files: readonly SkillFile[]): Promise<unknown> {
    const { apiKey, baseUrl = DEFAULT_BASE_URL, fetch = defaultFetch } = this.options
    const body = new FormData()
    for (const file of files)
      body.append('files[]', new Blob([new Uint8Array(file.content)]), `${name}/${file.path}`)
    const response = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { 'x-api-key': apiKey, 'anthropic-version': SKILLS_API_VERSION },
      body,
    })
    if (response.ok) return response.json()
    const { status } = response
    if (REFUSALS.includes(status)) throw new SkillRefusedError(status, await reasonOf(response))
    throw new ManagedAgentsSessionError(`skills request failed: ${status}`, status)
  }
}

async function reasonOf(response: FetchResponse): Promise<string> {
  const body = await response.json().catch(() => undefined)
  const message = field(field(body, 'error'), 'message')
  const status = `HTTP ${response.status}`
  return (typeof message === 'string' ? `${status}: ${message}` : status).slice(0, MAX_REASON)
}

function textOf(value: unknown, key: string): string {
  const text = field(value, key)
  if (typeof text !== 'string' || !text)
    throw new ManagedAgentsSessionError(`skills answer without ${key}`)
  return text
}
