import { expect, it } from 'vitest'
import { plainText, untrusted } from '@learnn/shared'
import { presentSkillList } from '../present.js'

const from = [{ repo: 'acme/skills', plugin: 'flow' }]

it('names the plugin skills left out, and why', () => {
  const text = presentSkillList(
    [{ name: 'refine', connectors: [] }],
    [
      { skill: 'refine', reason: 'repository', from },
      { skill: 'dup', reason: 'plugins', from: [...from, { repo: 'beta/tools', plugin: 'x' }] },
    ],
  )
  expect(plainText(text)).toBe(
    [
      'Runnable skills:',
      '• `refine`',
      'Plugin skills left out:',
      '• `refine` of `flow` (acme/skills): this repository has a skill with the same name.',
      '• `dup` of `flow` (acme/skills), `x` (beta/tools): these plugins have the same skill name.',
    ].join('\n'),
  )
})

it('names them when nothing is runnable, escaping third-party names', () => {
  const text = presentSkillList([], [{ skill: '<!channel>', reason: 'repository', from }])
  expect(text).toMatch(
    /^No runnable skills are available in this repository\.\nPlugin skills left out:/,
  )
  expect(text).toContain(untrusted('<!channel>'))
})
