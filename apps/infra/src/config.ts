import type { Node } from 'constructs'

export const PROVIDERS = ['docker-pi', 'managed-agents'] as const

export type Provider = (typeof PROVIDERS)[number]

export interface TagConfig {
  provider: Provider
  instanceType: string
  volumeGib: number
  repoUrl: string
  ref: string
}

const DEFAULT_INSTANCE_TYPE: Record<Provider, string> = {
  'docker-pi': 't4g.medium',
  'managed-agents': 't4g.small',
}

export function readConfig(node: Node, provider: Provider): TagConfig {
  const volumeGib = Number(node.tryGetContext('volumeGib') ?? 30)
  if (!Number.isInteger(volumeGib) || volumeGib <= 0) {
    throw new Error('volumeGib must be a positive integer')
  }
  return {
    provider,
    instanceType: node.tryGetContext('instanceType') ?? DEFAULT_INSTANCE_TYPE[provider],
    volumeGib,
    repoUrl: node.tryGetContext('repoUrl') ?? 'https://github.com/learnn-com/learnn-tag.git',
    ref: node.tryGetContext('ref') ?? 'main',
  }
}
