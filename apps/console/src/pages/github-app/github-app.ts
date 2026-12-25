export type Repository = { repo: string } & (
  | { status: 'verified' | 'unknown' }
  | { status: 'blocked'; cause: 'not-installed' | 'suspended' | 'permission-not-granted' }
)

/** What `GET /api/github-app` answers. */
export interface GitHubApp {
  source: 'console' | 'environment' | null
  appId?: string
  environmentAppId?: string
  name?: string
  installUrl?: string
  problem?: 'unreadable' | 'refused' | 'unreachable'
  repositories: Repository[]
}

type Status = { label: string; variant?: 'primary' | 'secondary' }

export const verifiedCount = ({ repositories }: GitHubApp) =>
  repositories.filter(r => r.status === 'verified').length

export const allVerified = (app: GitHubApp) =>
  app.repositories.length > 0 && verifiedCount(app) === app.repositories.length

export const mustReplace = ({ problem }: GitHubApp) =>
  problem === 'unreadable' || problem === 'refused'

/** The access as a whole: verified only when the API said so of every repository. */
export function statusOf(app: GitHubApp): Status {
  if (!app.source) return { label: 'Non configurata' }
  if (mustReplace(app)) return { label: 'Credenziali da sostituire', variant: 'primary' }
  if (app.problem) return { label: 'Accesso sconosciuto' }
  if (!app.repositories.length) return { label: 'Nessun repository collegato' }
  if (allVerified(app)) return { label: 'Accesso verificato', variant: 'secondary' }
  if (verifiedCount(app)) return { label: 'Accesso parziale', variant: 'primary' }
  return app.repositories.every(r => r.status === 'blocked')
    ? { label: 'Accesso bloccato', variant: 'primary' }
    : { label: 'Accesso sconosciuto' }
}

export const countText = (app: GitHubApp) =>
  app.repositories.length
    ? `${verifiedCount(app)} su ${app.repositories.length} con accesso verificato`
    : 'Nessun repository collegato a un canale.'

export const sourceText = ({ source }: GitHubApp) =>
  `Fonte attiva · ${source === 'console' ? 'Console' : 'Ambiente'}`
