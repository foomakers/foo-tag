/** What `GET /api/setup` answers. */
export interface SetupState {
  slack: { source: 'console' | 'environment'; botName: string } | null
  telegram: boolean
  /** A provider that is on and has a model. */
  provider: string | null
  /** The first incomplete step. */
  next: 'slack' | 'provider' | null
  /** Opens Slack's "create app" page, prefilled. */
  manifestUrl: string
}

/** The bot permissions the prefilled app asks for. */
export function manifestScopes(manifestUrl: string): string[] {
  const manifest = new URL(manifestUrl).searchParams.get('manifest_json')
  return JSON.parse(manifest ?? '{}').oauth_config?.scopes?.bot ?? []
}
