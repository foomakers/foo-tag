import {
  presentSkillUnavailable,
  presentSkillList,
  presentBudgetBlock,
  presentConnectorNotice,
  presentUncertainOperations,
  presentStatus,
  renderMemoryProposal,
  renderFinalResult,
} from '@learnn/collaboration'
export const source = { channelId: 'C1', threadTs: '1740000000.123456', authorId: 'U1' }
export const cases = (): Record<string, string | undefined> => ({
  unavailable: presentSkillUnavailable('x`<!channel>`y&'),
  list: presentSkillList([{ name: '<!here>', connectors: ['<!channel>', 'a&b'] }]),
  budget: presentBudgetBlock({ reason: '<x>' }),
  connector: presentConnectorNotice({
    connector: '<@U1>',
    event: 'unavailable',
    reason: 'revoked',
  }),
  uncertain: presentUncertainOperations([{ id: 1, type: 'a<b&', keyed: true }]),
  status: presentStatus({
    repo: 'a/b',
    channelId: 'C1',
    pending: 0,
    budget: {
      used: { run: 0, job: 0, day: 0 },
      limits: {},
      blocks: [{ scope: '<s>', reason: 'r&' }],
    },
    connectors: [{ name: '<c>', status: 'available', queued: 0 }],
    uncertain: [{ id: 2, type: 't>', keyed: false }],
  } as never),
  result: renderFinalResult({
    summary: 'Done',
    toolsRead: [],
    writes: [{ summary: 'Created', issue: { url: 'https://x/1', title: 'T & 1' } }],
    issueLinks: [{ url: 'https://x/2', title: 'B' }],
  }),
  proposal: renderMemoryProposal({ change: '<!channel> & wait' }, source)?.text,
})
