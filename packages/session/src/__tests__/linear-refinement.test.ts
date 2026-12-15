import { describe, it, expect } from 'vitest'
import { confirmedWrites, linearRefinementProposal } from '../skills/refinement.js'
import type { SkillRunInvocation } from '../skills/dispatch.js'

const inv = (input: string, over: Partial<SkillRunInvocation['grants']> = {}, skill = 'refine') =>
  ({
    channelId: 'C1',
    repo: 'learnn/x',
    skill,
    input,
    grants: { connectors: ['linear'], levels: ['write'], ...over },
  }) as SkillRunInvocation
const out = JSON.stringify({ summary: 's', refinedBody: 'b' })

describe('linearRefinementProposal', () => {
  it('maps an identifier to update and `new` to create', () => {
    expect(linearRefinementProposal(inv('ENG-12'), out)).toEqual({
      target: { kind: 'update', identifier: 'ENG-12' },
      summary: 's',
      refinedBody: 'b',
    })
    expect(linearRefinementProposal(inv('new'), out)?.target).toEqual({ kind: 'create' })
  })
  it('needs the linear connector, write level, a refine skill and a valid input', () => {
    expect(linearRefinementProposal(inv('ENG-1', { connectors: ['github'] }), out)).toBeUndefined()
    expect(linearRefinementProposal(inv('ENG-1', { levels: ['read'] }), out)).toBeUndefined()
    expect(linearRefinementProposal(inv('ENG-1', {}, 'other'), out)).toBeUndefined()
    expect(linearRefinementProposal(inv('eng-1'), out)).toBeUndefined()
  })
  it('rejects empty or malformed output', () => {
    expect(linearRefinementProposal(inv('ENG-1'), 'nope')).toBeUndefined()
    expect(
      linearRefinementProposal(inv('ENG-1'), JSON.stringify({ summary: 's', refinedBody: ' ' })),
    ).toBeUndefined()
  })
})

describe('confirmedWrites for a Linear receipt', () => {
  it('links the Linear issue once', () => {
    expect(
      confirmedWrites('r1', {
        runId: 'r1',
        target: 'ENG:ENG-1',
        result: { url: 'https://l/ENG-1' },
      }),
    ).toEqual([
      {
        kind: 'refinement.issue-updated',
        summary: 'Updated issue',
        issue: { title: 'ENG:ENG-1', url: 'https://l/ENG-1' },
      },
    ])
  })
})
