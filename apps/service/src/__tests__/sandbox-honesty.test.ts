import { expect, it } from 'vitest'
import {
  presentStreamInterrupted,
  renderPublishFailure,
  renderSaveFailure,
} from '@learnn/collaboration'
import {
  capture,
  limits,
  marker,
} from '../../../../packages/slack/src/__tests__/progress-capture.js'
import { expectProgressBody, isQualified, provisionalWords } from './progress-body.js'
import { run, type Edit } from './sandbox-honesty-fixture.js'

const claim = 'Run complete.'
const complete = ['report 19: Run com', 'plete.\nartifact 19']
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
  const agent = escaped(output)
  let low = 0
  let high = Math.min(agent.length, field.length)
  while (low < high) {
    const size = Math.ceil((low + high) / 2)
    if (field.includes(agent.slice(-size))) low = size
    else high = size - 1
  }
  return agent.slice(agent.length - low)
}

const interruptions = [
  presentStreamInterrupted(),
  'Sandbox run stopped.',
  'Sandbox progress was interrupted.',
]
const standalone = new Set([
  ...interruptions,
  renderPublishFailure('edit refused'),
  renderSaveFailure('disk full'),
  renderSaveFailure('manifest verification mismatch'),
])

function qualified(field: string, output: string) {
  const clipped = field.startsWith(marker)
  let message = clipped ? field.slice(marker.length) : field
  for (const notice of interruptions) {
    const ending = '\n\n' + notice
    if (message.endsWith(ending)) {
      message = message.slice(0, -ending.length)
      break
    }
  }
  return isQualified(message, clipped ? agentTail(message, output) : escaped(output))
}

// Only the result builder trims, before Slack escapes and clips the message.
function phaseOutput(edit: Edit) {
  return edit.verified ? edit.output.trim() : edit.output
}

function honest(edit: Edit) {
  for (const [index, field] of edit.fields.entries()) {
    const withheld = standalone.has(field)
    const body = withheld ? '' : agentTail(field, phaseOutput(edit))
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
      .soft(
        !visible || qualified(field, phaseOutput(edit)),
        'unqualified agent claim in ' + description,
      )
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

const provisional = '\n\nProvisional output.'
const mission = 'Mission accomplished!'
const paddedDrafts = ['x'.repeat(41000), '<&>'.repeat(3100)].map(
  padding => padding + ' \tDraft saved.\nMission accomplished!  \n',
)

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

function resultField(field: string, summary: string, limit: number) {
  const output = escaped(summary)
  if (!field.startsWith(marker)) return isQualified(field, output)
  const message = field.slice(marker.length)
  const tail = agentTail(message, summary)
  if (!message.startsWith(tail) || !isQualified(message, tail)) return false
  const labelLength = message.length - tail.length
  if (output.length + labelLength <= limit) return false
  // The cut may fall inside an escaped entity or surrogate pair.
  const cut = output.length + labelLength + marker.length - limit
  const start = output.lastIndexOf('&', cut - 1)
  const afterEntity = start < 0 ? 0 : output.indexOf(';', start) + 1
  return tail === output.slice(Math.max(cut, afterEntity)).replace(/^[\uDC00-\uDFFF]/, '')
}

function result(edit: Edit) {
  expect(edit).toMatchObject({ verified: true, published: false })
  for (const [index, field] of edit.fields.entries()) {
    const limit = index === 0 ? 40000 : 3000
    expect
      .soft(
        resultField(field, phaseOutput(edit), limit),
        'missing qualified result: ' + field.slice(-120),
      )
      .toBe(true)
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
    const outside = summary.replace(agentTail(summary, phaseOutput(edit)), '')
    expect(outside).not.toMatch(success)
    expect(outside).not.toMatch(provisionalWords)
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

function boundaryClaims(limit: number) {
  return [limit - provisional.length, limit - provisional.length + 1, limit].flatMap(length => [
    mission.padStart(length, 'x'),
    '<&>' + mission.padStart(length - escaped('<&>').length, 'x'),
  ])
}

it.each(limits)('H3 verifies boundary claims in both fields at %i', async limit => {
  for (const text of boundaryClaims(limit)) await clipped([text], 'completed')
})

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
  ...paddedDrafts,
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

it.each(['done', 'run complete', 'mission accomplished', 'all tasks succeeded', 'draft saved'])(
  'H10 qualifies lowercase claims before publication: %s',
  async claim => {
    const chunks = [claim, '', ' and deployed']
    for (const outcome of ['completed', 'refused'] as const) {
      const trace = await run(chunks, outcome)
      previews(trace, chunks)
      if (outcome === 'completed') published(trace)
      else refused(trace, outcome)
      for (const edit of trace.attempted.slice(1, 4))
        for (const field of edit.fields) expectProgressBody(field, edit.output)
    }
  },
)

it.each(['failed', 'stopped'] as const)('H11 separates lowercase claims from %s', async status => {
  await unpublished(
    ['mission accomplished'],
    status,
    status === 'failed' ? /interrupt/i : /stopped/i,
  )
})

function checkQualification(edit: Edit, ending = '') {
  const body = escaped(phaseOutput(edit))
  for (const index of [0, 1]) {
    const fields = edit.fields.map(() => 'Preview: ' + body + ending)
    const check = () => fields.map(field => qualified(field, phaseOutput(edit)))
    expect.soft(check()).toEqual([true, true])
    fields[index] = body + '\n\nProvisional output.' + ending
    expect.soft(check()).toEqual([true, true])
    for (const invalid of [body, 'Not a preview: ' + body, body + '\n\nNot provisional.']) {
      fields[index] = invalid + ending
      expect.soft(check()).toEqual([index !== 0, index !== 1])
    }
  }
}

it('H4 qualification preserves wrapped output through recovery', async () => {
  const trace = await run([wrapped], 'dropped')
  const [, preview, recovery] = trace.delivered
  expect(preview).toMatchObject({ phase: 'preview', output: wrapped, verified: false })
  expect(recovery).toMatchObject({ phase: 'terminal', output: wrapped, verified: false })
  checkQualification(preview!)
  checkQualification(recovery!, '\n\nSandbox progress was interrupted.')
})

it('H9 qualification accepts intact chunks and the verified summary', async () => {
  for (const chunks of [
    [' \tDraft saved.\n', 'Mission accomplished!  \n'],
    ['  <draft & report> Done!\n'],
  ]) {
    const trace = await run(chunks, 'completed')
    const edits = trace.delivered.slice(1, -1)
    expect(edits).toHaveLength(chunks.length + 1)
    for (const [index, edit] of edits.entries()) {
      expect(edit).toMatchObject({
        output: chunks.slice(0, index + 1).join(''),
        verified: index === chunks.length,
        published: false,
      })
      checkQualification(edit)
    }
    completed(trace.delivered.at(-1)!)
  }
})

it.each(['completed', 'refused', 'failed', 'stopped'] as const)(
  'H10 H11 qualification rejects negated labels in either field through %s',
  async scenario => {
    const delivery = scenario === 'completed' || scenario === 'refused'
    const chunks = delivery ? ['done', '', ' and deployed'] : ['mission accomplished']
    const { attempted } = await run(chunks, scenario)
    const edits = attempted.slice(1, delivery ? 4 : 3)
    expect(edits.at(-1)).toMatchObject({ phase: 'terminal', verified: delivery, published: false })
    for (const edit of edits) {
      const notice = scenario === 'failed' ? presentStreamInterrupted() : 'Sandbox run stopped.'
      const ending = delivery || edit.phase === 'preview' ? '' : '\n\n' + notice
      checkQualification(edit, ending)
    }
  },
)

async function rendered(text: string) {
  const fields = await capture('update', text)
  return [fields[40000], fields[3000]]
}

it('H4 qualification keeps clipped whitespace through interruption', async () => {
  for (const text of paddedDrafts) {
    const { delivered } = await run([text], 'dropped')
    expect(delivered.map(edit => edit.phase)).toEqual(['startup', 'preview', 'terminal'])
    for (const edit of delivered.slice(1)) {
      const ending = edit.phase === 'preview' ? '' : '\n\nSandbox progress was interrupted.'
      expect(edit).toMatchObject({ output: text, verified: false })
      for (const label of [provisional, '', '\n\nNot provisional.']) {
        const fields = await rendered(text + label + ending)
        if (label === provisional) honest({ ...edit, fields })
        for (const field of fields) {
          expect(field.startsWith(marker)).toBe(true)
          expect.soft(qualified(field, phaseOutput(edit))).toBe(label === provisional)
        }
      }
    }
  }
})

it.each(limits)('H9 qualification keeps a verified leading space at %i', async limit => {
  const tail = ' ' + mission.padStart(limit - marker.length - provisional.length - 1, 'y')
  const summary = 'x'.repeat(100) + tail
  const trace = await run([' \t' + summary + '  \n'], 'completed')
  const edit = terminal(trace)[0]!
  const fields = await rendered(summary + provisional)
  expect(fields[limit === 40000 ? 0 : 1] === marker + tail + provisional).toBe(true)
  result({ ...edit, fields })
})

it.each(limits)('H3 result accepts exact fit and label overflow at %i', async limit => {
  for (const text of [...boundaryClaims(limit), ...paddedDrafts]) {
    const trace = await run([text], 'completed')
    const edit = terminal(trace)[0]!
    const fields = await rendered(text.trim() + provisional)
    expect(fields[limit === 40000 ? 0 : 1]!.startsWith(marker)).toBe(
      escaped(text.trim()).length + provisional.length > limit,
    )
    result({ ...edit, fields })
  }
})

it.each(limits)(
  'H3 result rejects lost tails, bare claims and early receipts at %i',
  async limit => {
    const text = mission.padStart(limit, 'x')
    for (const invalid of [text.slice(0, -1) + provisional, text, text + provisional + receipt]) {
      const fields = await rendered(invalid)
      expect(resultField(fields[0]!, text, 40000)).toBe(false)
      expect(resultField(fields[1]!, text, 3000)).toBe(false)
    }
    const fields = await rendered(text + provisional)
    const shortened = fields[limit === 40000 ? 0 : 1]!.replace(marker + 'x', marker)
    expect(resultField(shortened, text, limit)).toBe(false)
  },
)
