import {
  providerIds,
  providerIsOn,
  savedInConsole,
  type ConfigStore,
  type ProviderId,
  type ProviderSettings,
} from '@learnn/shared'

export interface SetupDeps {
  config: Pick<ConfigStore, 'getWorkspace' | 'getProviderSettings'>
  /** What applies until the console saves. */
  environment: {
    slack: { botName: string } | undefined
    telegram: boolean
    providers: { settings: ProviderSettings; hasKey: (p: ProviderId) => boolean }
  }
}

export interface SetupState {
  slack: { source: 'console' | 'environment'; botName: string } | null
  telegram: boolean
  /** A provider that is on and has a model; null when none is. */
  provider: ProviderId | null
  /** The first incomplete step; null when setup is complete. */
  next: 'slack' | 'provider' | null
}

export async function readSetupState({ config, environment }: SetupDeps): Promise<SetupState> {
  const [workspace, stored] = await Promise.all([
    config.getWorkspace('slack'),
    config.getProviderSettings(),
  ])
  // An identity without `access` was seeded: it counts only while the environment has the tokens.
  const slack = workspace?.access
    ? { source: 'console' as const, botName: workspace.botName }
    : environment.slack
      ? { source: 'environment' as const, botName: environment.slack.botName }
      : null
  const { telegram, providers } = environment
  const settings = stored && savedInConsole(stored) ? stored : providers.settings
  const answers = (id: ProviderId) =>
    providerIsOn(settings, id, providers.hasKey) && settings.models.some(m => m.provider === id)
  const provider = providerIds.find(answers) ?? null
  const next = !slack && !telegram ? 'slack' : !provider ? 'provider' : null
  return { slack, telegram, provider, next }
}
