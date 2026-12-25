import type { Notice } from './page'

/** A refused save that names a repository. */
export interface RepositoryRefusal {
  error?: string
  repo?: string
  problem?: string
  cause?: string
  installUrl?: string
}

const CAUSES: Record<string, string> = {
  'not-installed': 'non è installata su',
  suspended: 'è sospesa per',
  'permission-not-granted': 'non ha i permessi necessari su',
}

/** Why the repository was refused and how to fix it; undefined for any other refusal. */
export function repositoryNotice(body: RepositoryRefusal): Notice | undefined {
  const { error, repo, cause = '', installUrl } = body
  const refused = (text: string): Notice => ({ ok: false, text })
  if (error === 'invalid_repository')
    return refused(
      `${repo} non è valido: scrivi ogni repository come owner/name, e il default tra quelli ammessi. Niente è cambiato.`,
    )
  if (error === 'repository_locked')
    return refused(
      `Questo thread ha già una sandbox su ${repo}: per un altro repository apri un nuovo thread. Niente è cambiato.`,
    )
  if (error !== 'repository_refused') return undefined
  if (!installUrl)
    return refused(`Impossibile verificare ${repo} su GitHub: niente è cambiato. Riprova tra poco.`)
  return {
    ...refused(`La GitHub App ${CAUSES[cause] ?? 'non può usare'} ${repo}: niente è cambiato.`),
    link: { href: installUrl, label: 'Apri le installazioni della GitHub App' },
  }
}
