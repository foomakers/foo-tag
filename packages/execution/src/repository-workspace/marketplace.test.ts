import { describe, expect, it } from 'vitest'
import { fakeGitHubRepository, type FakeCommit } from '../test-utils/fake-github-repository.js'
import { diffMarketplace, loadMarketplace, skillFilesAt } from './marketplace.js'

const A = 'a'.repeat(40)
const B = 'b'.repeat(40)
const FORK = 'f'.repeat(40)
const repo = 'acme/skills'

const skill = (name: string, extra = '') =>
  `---\nname: ${name}\ndescription: ${name} skill\n${extra}---\nDo it.\n`
const manifest = (plugins: object[], more: object = {}) =>
  JSON.stringify({ name: 'acme', owner: { name: 'Acme' }, plugins, ...more })
const market = (plugins: object[], files: FakeCommit = {}, more: object = {}): FakeCommit => ({
  '.claude-plugin/marketplace.json': manifest(plugins, more),
  ...files,
})
const notes = { name: 'release-notes', source: './plugins/release-notes' }
const files: FakeCommit = {
  'plugins/release-notes/skills/notes/SKILL.md': skill('notes', 'connectors: [github]\n'),
  'plugins/release-notes/skills/notes/scripts/run.sh': 'echo hi',
}

async function load(commits: Record<string, FakeCommit>, commit?: string) {
  const github = fakeGitHubRepository(repo, commits, { [FORK]: market([notes], files) })
  const result = await loadMarketplace({ repo, token: 't', fetch: github.fetch }, commit)
  return { result, urls: github.urls }
}

async function pluginsOf(commit: FakeCommit) {
  const { result } = await load({ [A]: commit })
  if (!result.ok) throw new Error(result.reason)
  return result.plugins
}

describe('loadMarketplace', () => {
  it('lists the plugins and skills of the head commit, every read naming a SHA', async () => {
    const { result, urls } = await load({ [A]: market([]), [B]: market([notes], files) })
    expect(result).toMatchObject({
      ok: true,
      commit: B,
      plugins: [
        {
          name: 'release-notes',
          skills: [
            {
              name: 'notes',
              description: 'notes skill',
              dir: 'plugins/release-notes/skills/notes',
              connectors: ['github'],
              levels: [],
            },
          ],
          errors: [],
        },
      ],
    })
    expect(urls.filter(url => !url.endsWith('/commits/HEAD')).every(url => url.includes(B))).toBe(
      true,
    )
  })

  it('reads an older commit of the default branch', async () => {
    const { result } = await load({ [A]: market([notes], files), [B]: market([]) }, A)
    expect(result).toMatchObject({ ok: true, commit: A, plugins: [{ name: 'release-notes' }] })
  })

  it.each([
    ['a commit GitHub does not know', 'c'.repeat(40)],
    ['a commit of a fork', FORK],
  ])('refuses %s', async (_, commit) => {
    const { result } = await load({ [A]: market([]) }, commit)
    expect(result).toEqual({ ok: false, reason: 'unknown-commit' })
  })

  it.each([
    ['no manifest', { 'README.md': 'x' }, 'no-manifest'],
    ['a manifest that is not JSON', { '.claude-plugin/marketplace.json': '{' }, 'invalid-manifest'],
    [
      'a manifest without owner',
      { '.claude-plugin/marketplace.json': '{"name":"a","plugins":[]}' },
      'invalid-manifest',
    ],
    ['a repeated plugin', market([notes, notes], files), 'invalid-manifest'],
    ['a plugin name with a path', market([{ ...notes, name: '../x' }], files), 'invalid-manifest'],
    [
      'too many plugins',
      market(Array.from({ length: 91 }, (_, i) => ({ name: `p${i}`, source: './p' }))),
      'too-large',
    ],
    [
      'too many skills',
      market(
        [notes],
        Object.fromEntries(
          Array.from({ length: 201 }, (_, i) => [
            `plugins/release-notes/skills/s${i}/SKILL.md`,
            skill(`s${i}`),
          ]),
        ),
      ),
      'too-large',
    ],
  ] as [string, FakeCommit, string][])('refuses %s', async (_, commit, reason) => {
    expect((await load({ [A]: commit })).result).toEqual({ ok: false, reason })
  })

  it('refuses a repository without a grant, or that GitHub hides, and leaks no token', async () => {
    const denied = async () => ({ ok: false as const, reason: 'unavailable' as const })
    const { fetch } = fakeGitHubRepository('other/repo', { [A]: {} })
    for (const token of [denied, 'ghs_secret'])
      expect(await loadMarketplace({ repo, token, fetch })).toEqual({
        ok: false,
        reason: 'unreadable',
      })
  })

  it('refuses a listing GitHub truncated', async () => {
    const { fetch } = fakeGitHubRepository(repo, { [A]: market([notes], files) })
    const truncated: typeof fetch = async (url, init) => {
      const response = await fetch(url, init)
      const json = async () => ({ ...((await response.json()) as object), truncated: true })
      return url.includes('/git/trees/') ? { ...response, json } : response
    }
    expect(await loadMarketplace({ repo, fetch: truncated })).toEqual({
      ok: false,
      reason: 'too-large',
    })
  })

  it.each([
    ['another repository', { source: { source: 'github', repo: 'evil/x', sha: B } }],
    ['a path that leaves the repository', { source: './plugins/../../x' }],
    ['a bare name without a plugin root', { source: 'release-notes' }],
    ['an absolute path', { source: '/etc' }],
  ])('lists a plugin sourced from %s as unsupported', async (_, source) => {
    const [plugin] = await pluginsOf(market([{ ...notes, ...source }], files))
    expect(plugin).toEqual({
      name: 'release-notes',
      skills: [],
      errors: [],
      unsupported: 'external-source',
    })
  })

  it('lists a plugin without skills as unsupported', async () => {
    const [plugin] = await pluginsOf(
      market([notes], { 'plugins/release-notes/commands/x.md': 'x' }),
    )
    expect(plugin?.unsupported).toBe('no-skills')
  })

  it('finds bare names under the plugin root', async () => {
    const [plugin] = await pluginsOf(
      market([{ ...notes, source: 'release-notes' }], files, {
        metadata: { pluginRoot: './plugins' },
      }),
    )
    expect(plugin?.skills.map(s => s.name)).toEqual(['notes'])
  })

  it('takes only the listed skills of an entry at the marketplace root', async () => {
    const all = { 'skills/one/SKILL.md': skill('one'), 'skills/two/SKILL.md': skill('two') }
    const entry = (name: string, skills?: string[]) => ({ name, source: './', skills })
    const plugins = await pluginsOf(
      market([entry('a', ['./skills/one']), entry('b'), entry('c', ['./skills'])], all),
    )
    expect(plugins.map(p => p.skills.map(s => s.name))).toEqual([
      ['one'],
      ['one', 'two'],
      ['one', 'two'],
    ])
  })

  it('excludes invalid skills, naming each with its reason', async () => {
    const root = 'plugins/release-notes/skills'
    const [plugin] = await pluginsOf(
      market([notes], {
        ...files,
        [`${root}/broken/SKILL.md`]: 'no frontmatter',
        [`${root}/empty/readme.md`]: 'x',
        [`${root}/linked/SKILL.md`]: { symlink: '/etc/passwd' },
        [`${root}/huge/SKILL.md`]: skill('huge'),
        [`${root}/huge/data.bin`]: 'x'.repeat(10 * 1024 * 1024 + 1),
        [`${root}/twin/SKILL.md`]: skill('same'),
        [`${root}/twin2/SKILL.md`]: skill('same'),
      }),
    )
    expect(plugin?.skills.map(s => s.name)).toEqual(['notes'])
    expect(plugin?.errors.map(e => e.skill).sort()).toEqual([
      'broken',
      'empty',
      'huge',
      'linked',
      'same',
    ])
  })
})

describe('diffMarketplace', () => {
  it('names added, changed and dropped plugins and skills between two commits', async () => {
    const at = (p: string, s: string) => `plugins/${p}/skills/${s}/SKILL.md`
    const entry = (name: string) => ({ name, source: `./plugins/${name}` })
    const before = await pluginsOf(
      market([entry('same'), entry('edited'), entry('gone'), entry('moved')], {
        [at('same', 's')]: skill('s'),
        [at('edited', 'kept')]: skill('kept'),
        [at('edited', 'touched')]: skill('touched'),
        [at('edited', 'removed')]: skill('removed'),
        [at('gone', 'g')]: skill('g'),
        [at('moved', 'm')]: skill('m'),
      }),
    )
    const after = await pluginsOf(
      market(
        [
          entry('same'),
          entry('edited'),
          entry('new'),
          { name: 'moved', source: { source: 'npm', package: 'x' } },
        ],
        {
          [at('same', 's')]: skill('s'),
          [at('edited', 'kept')]: skill('kept'),
          [at('edited', 'touched')]: skill('touched'),
          'plugins/edited/skills/touched/helper.py': 'print(1)',
          [at('edited', 'fresh')]: skill('fresh'),
          [at('new', 'n')]: skill('n'),
        },
      ),
    )
    expect(diffMarketplace(before, after)).toEqual({
      added: ['new'],
      dropped: ['gone', 'moved'],
      changed: [{ plugin: 'edited', added: ['fresh'], changed: ['touched'], dropped: ['removed'] }],
    })
    expect(diffMarketplace(before, before)).toEqual({ added: [], dropped: [], changed: [] })
  })
})

describe('skillFilesAt', () => {
  it('reads the regular files of a directory at the commit, by relative path', async () => {
    const dir = 'plugins/release-notes/skills/notes'
    const { fetch } = fakeGitHubRepository(repo, {
      [A]: market([notes], {
        ...files,
        [`${dir}/link`]: { symlink: '/etc/passwd' },
        [`${dir}2/SKILL.md`]: 'x',
      }),
      [B]: market([]),
    })
    const read = await skillFilesAt({ repo, fetch }, A)
    const found = await read(dir)
    expect(found.map(f => f.executable)).toEqual([false, false])
    expect(found.map(f => [f.path, Buffer.from(f.content).toString()])).toEqual([
      ['SKILL.md', files[`${dir}/SKILL.md`]],
      ['scripts/run.sh', 'echo hi'],
    ])
    await expect(read('plugins/none')).rejects.toThrow('Cannot read')
  })

  it('fails when the pinned commit is gone', async () => {
    const { fetch } = fakeGitHubRepository(repo, { [A]: {} })
    await expect(skillFilesAt({ repo, fetch }, B)).rejects.toThrow('Cannot read')
  })
})
