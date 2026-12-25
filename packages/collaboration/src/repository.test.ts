import { describe, expect, it } from 'vitest'
import {
  channelRepositories,
  isOnlyRepositoryName,
  matchRepository,
  resolveRepository,
} from './repository.js'

const allowed = ['org/api', 'org/web', 'acme/web']

describe('channelRepositories', () => {
  const binding = { repo: 'org/legacy' }

  it('reads a legacy `repo` as the one allowed repository and the default', () => {
    const legacy = { allowed: ['org/legacy'], defaultRepo: 'org/legacy' }
    expect(channelRepositories(binding, undefined)).toEqual(legacy)
    expect(channelRepositories(binding, {})).toEqual(legacy)
  })

  it('prefers the saved list, an empty one included', () => {
    expect(channelRepositories(binding, { repos: ['org/web'] })).toEqual({ allowed: ['org/web'] })
    expect(channelRepositories(binding, { repos: ['org/web'], defaultRepo: 'org/web' })).toEqual({
      allowed: ['org/web'],
      defaultRepo: 'org/web',
    })
    expect(channelRepositories(binding, { repos: [] })).toEqual({ allowed: [] })
  })

  it('gives nothing to a chat-only or an unknown channel', () => {
    expect(channelRepositories({}, undefined)).toEqual({ allowed: [] })
    expect(channelRepositories(undefined, { repos: ['org/web'] })).toEqual({ allowed: [] })
  })
})

describe('matchRepository', () => {
  it.each([
    ['org/api', 'org/api'],
    ['ORG/Api', 'org/api'],
    ['API', 'org/api'],
    ['web', undefined],
    ['org/other', undefined],
  ])('%s → %s', (name, repo) => {
    expect(matchRepository(allowed, name)).toBe(repo)
  })
})

describe('resolveRepository', () => {
  const resolve = (text: string, thread = {}, defaultRepo?: string) =>
    resolveRepository({ allowed, ...(defaultRepo && { defaultRepo }) }, thread, text)

  it.each([
    ['fix the login in org/web', 'org/web'],
    ['Fix the login in ORG/WEB.', 'org/web'],
    ['the API returns 500', 'org/api'],
    ['see https://github.com/org/api/issues/3', 'org/api'],
    ['see <https://github.com/acme/web.git|acme/web>', 'acme/web'],
    ['use org/api for the web page', 'org/api'],
  ])('named: %s', (text, repo) => {
    expect(resolve(text)).toEqual({ kind: 'use', repo, source: 'named' })
  })

  it('a bare name shared by two allowed repositories asks for owner/name', () => {
    expect(resolve('fix web')).toEqual({ kind: 'ambiguous', candidates: ['org/web', 'acme/web'] })
  })

  it('two repositories named in one message are ambiguous too', () => {
    const candidates = ['org/api', 'org/web']
    expect(resolve('copy org/api into org/web')).toEqual({ kind: 'ambiguous', candidates })
  })

  it('an ambiguous name that includes the thread repository keeps it', () => {
    expect(resolve('fix web', { repo: 'acme/web' })).toEqual({
      kind: 'use',
      repo: 'acme/web',
      source: 'thread',
    })
  })

  it.each([
    'use evil/site',
    'lavora su evil/site',
    'repo evil/site please',
    'read github.com/evil/site',
    'https://github.com/evil/site/pull/1',
    'fix org/secret',
    'evil/site',
    'fix the login of repo evil/site',
    'please use evil/site',
    'use evil/site please',
    'use evil/site for this',
    'usa evil/site per favore',
  ])('refuses a repository that is not allowed: %s', text => {
    expect(resolve(text, {}, 'org/web')).toMatchObject({ kind: 'not-allowed' })
  })

  describe('an unknown `x/y` that may be a repository, a branch or a module', () => {
    const phrases = [
      ['can you work on evil/site and add tests', 'evil/site'],
      ['use evil/site to fix the login', 'evil/site'],
      ['fix the login on evil/site', 'evil/site'],
      ['fix the login in evil/site', 'evil/site'],
      ['fix the login on the evil/site repo', 'evil/site'],
      ['puoi lavorare su evil/site e sistemare i test', 'evil/site'],
      ['please use evil/site and fix the login', 'evil/site'],
      ['use `evil/site`, then fix the login', 'evil/site'],
      ['fix the api on evil/site', 'evil/site'],
      ['use evil/site instead of org/web and fix the login', 'evil/site'],
      ['work on auth/login and add tests', 'auth/login'],
      ['work on feature/login and add tests', 'feature/login'],
      ['use next/image, not img', 'next/image'],
      ['switch to evil/site and fix the login', 'evil/site'],
      ['fix the login for evil/site', 'evil/site'],
      ['work with evil/site and fix the login', 'evil/site'],
      ['sistema il login di evil/site', 'evil/site'],
      ['run the tests against evil/site', 'evil/site'],
      ['clone evil/site and fix the login', 'evil/site'],
      ['fix evil/site', 'evil/site'],
      ['evil/site: fix the login', 'evil/site'],
      ['(evil/site) fix the login', 'evil/site'],
      ['upgrade vercel/next.js and fix the login', 'vercel/next.js'],
      ['fix the login in evil/site/pull/1', 'evil/site'],
    ] as const

    it.each(phrases)('asks before using the default or the thread choice: %s', (text, name) => {
      expect(resolve(text, {}, 'org/web')).toMatchObject({ kind: 'unsure', name })
      expect(resolve(text, { repo: 'org/web' })).toMatchObject({ kind: 'unsure', name })
    })

    it.each(phrases)('is ignored once the sandbox exists: %s', text => {
      const locked = { repo: 'org/web', repoLocked: true as const }
      expect(resolve(text, locked)).toEqual({ kind: 'use', repo: 'org/web', source: 'thread' })
    })

    it('proposes the repository that would be used', () => {
      const text = 'work on feature/login and add tests'
      expect(resolve(text, { repo: 'org/api' }, 'org/web')).toMatchObject({ repo: 'org/api' })
      expect(resolve(text, {}, 'org/web')).toMatchObject({ repo: 'org/web' })
      expect(resolve(text)).toEqual({ kind: 'none' })
    })

    it.each([
      'work on feature/login in org/api',
      'work on feature/login for https://github.com/org/api/issues/3',
    ])('is settled by the full name of an allowed repository: %s', text => {
      expect(resolve(text, {}, 'org/web')).toEqual({
        kind: 'use',
        repo: 'org/api',
        source: 'named',
      })
    })
  })

  it.each([
    'read and/or write',
    'open src/index.ts',
    'work on src/utils',
    'on apps/service/src',
    'see https://example.com/org/web',
    'apiary and webs',
    '',
  ])('a path or a lookalike names nothing: %j', text => {
    expect(resolve(text)).toEqual({ kind: 'none' })
  })

  it.each([
    'what shipped on 12/24?',
    'improve our notes on CI/CD',
    'work on CI/CD',
    'use async/await in the handler',
    'use async/await and add tests',
    'please use try/catch and log the error',
    'work on components/Button.tsx and add tests',
    'work on CI/CD and add tests',
    'what shipped on 12/24/2026?',
    'fix the bug in components/ui/Button.tsx',
    'fix server/routes/login.ts.',
    'fix `internal/auth/login.go`, then add tests',
    'fix server/routes/login.js:12',
    'fix backend/main.py',
    'backend/main.py',
    'bump config/base.toml and theme/main.scss',
    'compare client/server and read/write',
    'riassumi le note su client/server',
    'check the repo and/or the wiki',
    'install https://github.com/apps/foo-tag/installations/new',
    'see https://github.com/orgs/acme/projects/3',
    'read github.com/features/actions',
    'read https://docs.github.com/en/actions',
    'see https://gist.github.com/someone/abc123',
  ])('ordinary text or a non-repository GitHub link names nothing: %s', text => {
    expect(resolve(text, {}, 'org/web')).toMatchObject({ kind: 'use', source: 'default' })
    const locked = { repo: 'org/web', repoLocked: true as const }
    expect(resolve(text, locked)).toMatchObject({ kind: 'use', source: 'thread' })
  })

  it('falls back to the thread choice, then to the default, then to nothing', () => {
    const thread = { repo: 'org/api' }
    expect(resolve('hello', thread, 'org/web')).toEqual({
      kind: 'use',
      repo: 'org/api',
      source: 'thread',
    })
    expect(resolve('hello', {}, 'org/web')).toEqual({
      kind: 'use',
      repo: 'org/web',
      source: 'default',
    })
    expect(resolve('hello')).toEqual({ kind: 'none' })
  })

  it('`nessuno` skips the default; naming a repository later sets it', () => {
    expect(resolve('hello', { repo: '' }, 'org/web')).toEqual({ kind: 'none' })
    expect(resolve('use org/api', { repo: '' }, 'org/web')).toMatchObject({ repo: 'org/api' })
  })

  it('the last one named wins over the thread choice', () => {
    expect(resolve('now org/api', { repo: 'org/web' })).toEqual({
      kind: 'use',
      repo: 'org/api',
      source: 'named',
    })
  })

  it('a thread choice that is no longer allowed resolves again', () => {
    expect(resolve('hello', { repo: 'org/gone' }, 'org/web')).toMatchObject({
      repo: 'org/web',
      source: 'default',
    })
  })

  describe('once the sandbox exists', () => {
    const locked = { repo: 'org/web', repoLocked: true as const }

    it('keeps the repository, whatever a bare name says', () => {
      expect(resolve('the api is down', locked)).toEqual({
        kind: 'use',
        repo: 'org/web',
        source: 'thread',
      })
    })

    it('answers another full name with the lock', () => {
      expect(resolve('fix org/api', locked)).toEqual({ kind: 'locked', repo: 'org/web' })
    })

    it('refuses a repository removed from the channel', () => {
      const gone = { repo: 'org/gone', repoLocked: true as const }
      expect(resolve('go on', gone, 'org/web')).toEqual({ kind: 'not-allowed', repo: 'org/gone' })
    })
  })

  it('names nothing in a channel with no allowed repository', () => {
    expect(resolveRepository({ allowed: [] }, {}, 'use org/web')).toEqual({ kind: 'none' })
  })
})

describe('isOnlyRepositoryName', () => {
  it.each(['org/web', 'use org/web', '`org/web`.', 'usa il repo web'])('%s', text => {
    expect(isOnlyRepositoryName(text, 'org/web')).toBe(true)
  })
  it.each(['fix org/web', 'org/web login fails'])('not %s', text => {
    expect(isOnlyRepositoryName(text, 'org/web')).toBe(false)
  })
})
