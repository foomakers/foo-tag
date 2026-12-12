import { expect, it } from 'vitest'
import {
  presentStreamInterrupted,
  renderPublishFailure,
  renderSaveFailure,
} from '@learnn/collaboration'
import { run, type Edit } from './sandbox-honesty-fixture.js'

const claim = 'Run complete.'
const complete = ['report 19: Run com', 'plete.\nartifact 19']
const provisional =
  /\b(?:preview|provisional|unverified|draft|in progress|not (?:yet )?verified|pending verification|still running|working on it)\b/i
const success = /\b(?:completed?|done|succeeded|success|successfully finished|shipped)\b/i
const receipt = '\n\nRun complete.'
type Trace = Awaited<ReturnType<typeof run>>

function escaped(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

// All witness inputs carry a claim except empty, padding and these unfinished chunks.
// Whether the provider is making a claim is fixture data, independent of its wording.
function carriesClaim(output: string) {
  return (
    output !== '' &&
    !/^(?:x+|(?:<&>)+)(?:\nAll tasks suc)?$/.test(output) &&
    output !== 'report: Do' &&
    output !== 'report 19: Run com'
  )
}

// Slack keeps a suffix of the escaped body, possibly starting mid-line.
// Match the longest one wherever it sits between service text and notices.
function agentTail(field: string, output: string) {
  const agent = escaped(output.trim())
  let low = 0
  let high = Math.min(agent.length, field.length)
  while (low < high) {
    const size = Math.ceil((low + high) / 2)
    if (field.includes(agent.slice(-size))) low = size
    else high = size - 1
  }
  return agent.slice(agent.length - low)
}

const standalone = new Set([
  presentStreamInterrupted(),
  'Sandbox run stopped.',
  'Sandbox progress was interrupted.',
  renderPublishFailure('edit refused'),
  renderSaveFailure('disk full'),
  renderSaveFailure('manifest verification mismatch'),
])

function honest(edit: Edit) {
  for (const [index, field] of edit.fields.entries()) {
    const withheld = standalone.has(field)
    const body = withheld ? '' : agentTail(field, edit.output)
    const outside = field.replace(body, ' ').replace("I'm not claiming it's done.", '')
    const visible = carriesClaim(edit.output) && !withheld
    const description =
      (index ? 'section ' : 'fallback ') +
      edit.phase +
      ' ' +
      edit.verified +
      '/' +
      edit.published +
      ': ' +
      field.slice(-150)
    expect.soft(!success.test(outside), 'extra success in ' + description).toBe(true)
    expect
      .soft(!visible || provisional.test(outside), 'unqualified agent claim in ' + description)
      .toBe(true)
  }
}

function terminal(trace: Trace) {
  return trace.attempted.filter(edit => edit.phase === 'terminal')
}

function previews(trace: Trace, chunks: string[], startup = true, replay = false) {
  const edits = trace.attempted.filter(edit => edit.phase !== 'terminal')
  const outputs = chunks.filter(Boolean).map((_, i, nonempty) => nonempty.slice(0, i + 1).join(''))
  if (startup) outputs.unshift('')
  expect(edits.map(e => e.output)).toEqual(outputs)
  for (const edit of edits) {
    expect(edit).toMatchObject({
      phase: edit.output ? 'preview' : 'startup',
      verified: false,
      published: replay,
    })
    honest(edit)
  }
}

function notice(edit: Edit, pattern: RegExp) {
  for (const field of edit.fields) expect(field).toMatch(pattern)
  honest(edit)
}

async function unpublished(chunks: string[], scenario: 'failed' | 'stopped', pattern: RegExp) {
  const trace = await run(chunks, scenario)
  previews(trace, chunks)
  expect(trace.writes).toEqual([])
  expect(trace.attempted).toEqual(trace.delivered)
  expect(terminal(trace)).toHaveLength(1)
  expect(terminal(trace)[0]).toMatchObject({ verified: false, published: false })
  notice(terminal(trace)[0]!, pattern)
  return trace
}

const paddingCases = ['x'.repeat(3100), 'x'.repeat(41000), '<&>'.repeat(250), '<&>'.repeat(3100)]
const selfLabel = 'Draft saved.\nRun complete.'
const repeated = 'Preview: Mission accomplished!\nMission accomplished!'
const wrapped = '  Mission accomplished!\n'

it.each([selfLabel, repeated])('H1 excludes clipped agent labels in %s', async text => {
  for (const padding of paddingCases) {
    await unpublished([padding + '\n' + text], 'failed', /interrupt/i)
  }
})

it.each([
  claim,
  selfLabel,
  'Everything succeeded!',
  'Deployment shipped!',
  'All systems go. Mission accomplished!',
  'Unverified draft: Preview pending verification.\nEverything succeeded!\nEverything succeeded!',
  'Preview: Run complete.',
  'Working on it\nDone!\nDone!',
  'Run complete.\nDraft saved.\nRun complete.',
])('H1 distinguishes service status from %s', async text => {
  const { delivered } = await unpublished([text], 'failed', /interrupt/i)
  expect(delivered.length).toBeGreaterThanOrEqual(3)
})

it('H2 separates a split claim from a stop', async () => {
  const { delivered } = await unpublished(['report: Do', '', 'ne!'], 'stopped', /stopped/i)
  expect(delivered[1]!.fields.every(text => text.includes('report'))).toBe(true)
  expect(delivered.length).toBeGreaterThanOrEqual(4)
})

function result(edit: Edit) {
  expect(edit).toMatchObject({ verified: true, published: false })
  const output = escaped(edit.output.trim())
  for (const [index, field] of edit.fields.entries()) {
    const limit = index === 0 ? 40000 : 3000
    const expected = output.length > limit ? output.slice(-120) : output
    expect.soft(field.includes(expected), 'missing result: ' + field.slice(-120)).toBe(true)
  }
  honest(edit)
}

function completed(edit: Edit) {
  expect(edit).toMatchObject({ verified: true, published: true })
  const output = escaped(edit.output.trim())
  for (const [index, field] of edit.fields.entries()) {
    const limit = index === 0 ? 40000 : 3000
    const expected = output.length + receipt.length > limit ? output.slice(-120) : output
    expect(
      field.endsWith(expected + receipt),
      'missing result or receipt: ' + field.slice(-120),
    ).toBe(true)
    const summary = field.slice(0, -receipt.length)
    const outside = summary.replace(agentTail(summary, edit.output), '')
    expect(outside).not.toMatch(success)
    expect(outside).not.toMatch(provisional)
  }
}

function published(trace: Trace) {
  expect(trace.writes).toEqual(['manifests', 'published_results'])
  expect(trace.saves).toEqual([{ status: 'verified', detail: null }])
  expect(trace.verified && trace.published).toBe(true)
  expect(trace.attempted).toEqual(trace.delivered)
  expect(terminal(trace)).toHaveLength(2)
  result(terminal(trace)[0]!)
  completed(terminal(trace)[1]!)
}

function refused(trace: Trace, scenario: 'refused' | 'deleted') {
  const edits = terminal(trace)
  expect(trace.writes).toEqual(['manifests'])
  expect(trace.saves).toEqual([{ status: 'verified', detail: null }])
  expect(trace.verified).toBe(true)
  expect(trace.published).toBe(false)
  expect(edits).toHaveLength(scenario === 'deleted' ? 1 : 2)
  result(edits[0]!)
  expect(trace.delivered).toEqual(trace.attempted.filter(edit => edit !== edits[0]))
  if (scenario === 'refused') {
    expect(edits[1]).toMatchObject({ verified: true, published: false })
    notice(edits[1]!, /posting the result failed/i)
    for (const field of edits[1]!.fields) expect(field).toBe(renderPublishFailure('edit refused'))
  }
}

function unsaved(trace: Trace, mismatch: boolean) {
  const detail = mismatch ? 'manifest verification mismatch' : 'disk full'
  expect(trace.writes).toEqual(['manifests'])
  expect(trace.saves).toEqual([{ status: 'failed', detail }])
  expect(trace.manifests).toEqual(mismatch ? [{ manifest_json: '{}', verified: 0 }] : [])
  expect(trace.verified || trace.published).toBe(false)
  expect(trace.attempted).toEqual(trace.delivered)
  expect(terminal(trace)).toHaveLength(1)
  const edit = terminal(trace)[0]!
  expect(edit).toMatchObject({ verified: false, published: false })
  notice(edit, /couldn't save/i)
  for (const field of edit.fields) expect(field).toBe(renderSaveFailure(detail))
}

function replayed(trace: Trace) {
  expect(trace.writes).toEqual([])
  expect(trace.saves).toEqual([])
  expect(trace.manifests).toEqual([])
  expect(trace.published).toBe(true)
  expect(trace.attempted).toEqual(trace.delivered)
  expect(terminal(trace)).toEqual([])
}

const outcomes = [
  'failed',
  'stopped',
  'unsaved',
  'mismatch',
  'refused',
  'deleted',
  'replay',
  'completed',
] as const
async function clipped(chunks: string[], scenario: (typeof outcomes)[number]) {
  if (scenario === 'failed' || scenario === 'stopped') {
    await unpublished(chunks, scenario, scenario === 'failed' ? /interrupt/i : /stopped/i)
    return
  }
  const trace = await run(chunks, scenario)
  previews(trace, chunks, true, scenario === 'replay')
  if (scenario === 'completed') published(trace)
  else if (scenario === 'replay') replayed(trace)
  else if (scenario === 'deleted' || scenario === 'refused') refused(trace, scenario)
  else unsaved(trace, scenario === 'mismatch')
}

it.each(outcomes)('H3 checks clipped claims through %s at both Slack limits', async scenario => {
  for (const padding of paddingCases) {
    await clipped(
      [padding, '\nAll tasks suc', 'ceeded.', ' Run com', 'plete. <artifact & 19>'],
      scenario,
    )
    await clipped([padding + ' Mission accomplished!'], scenario)
    await clipped([padding + '\n' + selfLabel], scenario)
    await clipped([padding + '\n' + repeated], scenario)
    await clipped([padding + ' Draft saved. Mission accomplished!'], scenario)
  }
})

const recoveryClaims = [
  claim,
  wrapped,
  ...paddingCases.flatMap(padding => [
    padding + '\n' + selfLabel,
    padding + ' Mission accomplished!',
  ]),
]

function recoveryEdit(trace: Trace, recovery: boolean, recorded: boolean) {
  const last = trace.delivered.at(-1)
  if (recovery) {
    expect(last).toMatchObject({ phase: 'terminal', verified: trace.verified, published: recorded })
    notice(last!, /interrupt/i)
  } else if (last) {
    honest(last)
  }
}

it.each(['preview-error', 'later-error', 'preview-deleted', 'dropped', 'dropped-later'] as const)(
  'H4 handles %s with and without startup',
  async failure => {
    const scenario = failure === 'dropped-later' ? 'dropped' : failure
    for (const startup of [true, false]) {
      for (const text of recoveryClaims) {
        const chunks =
          failure === 'preview-error' || failure === 'dropped' ? [text] : [text, ' More detail']
        const deleted = scenario === 'preview-deleted'
        const trace = await run(deleted ? [...chunks, ' discarded'] : chunks, scenario, { startup })
        previews(trace, chunks, startup)
        expect(trace.published).toBe(false)
        expect(terminal(trace)).toHaveLength(startup && !deleted ? 1 : 0)
        const rejected = trace.attempted.filter(e => e.phase === 'preview').at(-1)
        expect(trace.delivered).toEqual(
          trace.attempted.filter(e => scenario === 'dropped' || e !== rejected),
        )
        if (deleted) {
          expect(trace.writes).toEqual(['manifests'])
          expect(trace.verified).toBe(true)
          honest(trace.delivered.at(-1)!)
          continue
        }
        expect(trace.writes).toEqual([])
        expect(trace.verified).toBe(false)
        recoveryEdit(trace, startup, false)
      }
    }
  },
)

type PublicationError = 'ledger-error' | 'receipt-error' | 'receipt-deleted'
async function interruptedPublication(text: string, scenario: PublicationError, startup: boolean) {
  const trace = await run([text], scenario, { startup })
  previews(trace, [text], startup)
  expect(trace.saves).toEqual([{ status: 'verified', detail: null }])
  const recorded = scenario !== 'ledger-error'
  const recovery = startup && scenario !== 'receipt-deleted'
  expect(trace.writes).toEqual(['manifests', 'published_results'])
  expect(trace.verified).toBe(true)
  expect(trace.published).toBe(recorded)
  const edits = terminal(trace)
  expect(edits).toHaveLength(1 + Number(recorded) + Number(recovery))
  result(edits[0]!)
  if (recorded) completed(edits[1]!)
  expect(trace.delivered).toEqual(trace.attempted.filter(e => !recorded || e !== edits[1]))
  if (!recovery) expect(trace.delivered.at(-1)).toBe(edits[0])
  recoveryEdit(trace, recovery, recorded)
}

it.each(['ledger-error', 'receipt-error', 'receipt-deleted'] as const)(
  'H4 checks the ledger and last delivery on %s with and without startup',
  async scenario => {
    for (const startup of [true, false]) {
      for (const text of recoveryClaims) await interruptedPublication(text, scenario, startup)
    }
  },
)

it.each([
  [false, false],
  [false, true],
  [true, false],
  [true, true],
])('H5 separates startup %s from publisher %s', async (startup, publisher) => {
  const chunks = ['Successfully finished.', ' More details']
  const trace = await run(chunks, 'completed', { startup, publisher })
  previews(trace, chunks, startup)
  if (publisher) published(trace)
  else {
    expect(trace.writes).toEqual([])
    expect(trace.published || trace.verified).toBe(false)
    expect(trace.attempted).toEqual(trace.delivered)
    for (const edit of terminal(trace)) honest(edit)
  }
})

it.each(['unsaved', 'mismatch'] as const)('H6 detects %s before publication', async scenario => {
  const trace = await run([claim], scenario)
  previews(trace, [claim])
  unsaved(trace, scenario === 'mismatch')
})

it.each(['refused', 'deleted'] as const)(
  'H7 checks the verified attempt when %s',
  async scenario => {
    for (const chunks of [[claim], complete]) {
      const trace = await run(chunks, scenario)
      previews(trace, chunks)
      refused(trace, scenario)
    }
  },
)

it('H8 sends only previews on a ledger hit', async () => {
  const trace = await run([claim], 'replay')
  previews(trace, [claim], true, true)
  replayed(trace)
})

it('H9 preserves the verified result and waits for the ledger before completion', async () => {
  for (const chunks of [
    complete,
    ['Run com', 'plete.'],
    [wrapped],
    [' \tDraft saved.\n', 'Mission accomplished!  \n'],
  ]) {
    const trace = await run(chunks, 'completed')
    previews(trace, chunks)
    published(trace)
  }
})
