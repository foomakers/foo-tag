import { describe, expect, it } from 'vitest'
import { orgRoleTests } from './contract-org-roles.js'
import type {
  CollaborationStore,
  InputCandidate,
  StorageFactory,
  ThreadSettingsStore,
} from './index.js'

const fresh = async (factory: StorageFactory): Promise<CollaborationStore> =>
  (await factory()).ports.collaboration

const conv = { teamId: 'T1', channelId: 'C1', threadTs: '100.0' }
const input = (n: number, over: Partial<InputCandidate> = {}): InputCandidate => ({
  ...conv,
  eventId: `E${n}`,
  text: `t${n}`,
  authorId: 'U1',
  eventTs: `${100 + n}.0`,
  messageTs: `${100 + n}.0`,
  ...over,
})
const key = (n: number) => ({ ...conv, eventId: `E${n}` })
const many = <T>(n: number, call: () => Promise<T>): Promise<T[]> =>
  Promise.all(Array.from({ length: n }, call))

function threadFollowTests(factory: StorageFactory): void {
  it('follows each thread only until the last authorized mention expires', async () => {
    const { inputs } = await fresh(factory)
    const duration = 60_000
    const start = 1_000_000
    expect(await inputs.isFollowing(conv, start, duration)).toBe(false)
    await inputs.recordMention(conv, start)
    expect(await inputs.isFollowing(conv, start, duration)).toBe(true)
    expect(await inputs.isFollowing(conv, start + duration - 1, duration)).toBe(true)
    expect(await inputs.isFollowing(conv, start + duration, duration)).toBe(false)

    const renewed = start + duration + 1
    await Promise.all([
      inputs.recordMention(conv, renewed),
      inputs.recordMention(conv, start),
      inputs.recordMention(conv, renewed),
    ])
    expect(await inputs.isFollowing(conv, start + duration - 1, duration)).toBe(true)
    expect(await inputs.isFollowing(conv, start + duration, duration)).toBe(false)
    expect(await inputs.isFollowing(conv, renewed, duration)).toBe(true)
    await inputs.register(input(1))
    expect(await inputs.isFollowing(conv, renewed + duration, duration)).toBe(false)
    for (const other of [
      { ...conv, teamId: 'T2' },
      { ...conv, channelId: 'C2' },
      { ...conv, threadTs: '102.0' },
    ]) {
      expect(await inputs.isFollowing(other, renewed, duration)).toBe(false)
    }
  })
}

function inputTests(factory: StorageFactory): void {
  it('register is an idempotent claim: of N parallel registrations exactly one is new', async () => {
    const { inputs } = await fresh(factory)
    const results = await many(5, () => inputs.register(input(1)))
    expect(results.filter(r => r.isNew)).toHaveLength(1)
    expect(await inputs.count()).toBe(1)
  })

  it('lease, consumeText and takeAttachmentNotice each have exactly one winner', async () => {
    const { inputs } = await fresh(factory)
    await inputs.register(input(1, { attachmentNoticePending: true }))
    expect((await many(5, () => inputs.takeAttachmentNotice(key(1)))).filter(Boolean)).toHaveLength(
      1,
    )
    expect((await many(5, () => inputs.lease(key(1)))).filter(Boolean)).toHaveLength(1)
    const texts = await many(5, () => inputs.consumeText(key(1)))
    expect(texts.filter(t => t !== undefined)).toEqual(['t1'])
  })

  it('consumeText: a rejected latest text writes nothing', async () => {
    const { inputs } = await fresh(factory)
    await inputs.register(input(1))
    await inputs.lease(key(1))
    expect(await inputs.consumeText(key(1), () => false)).toBeUndefined()
    expect(await inputs.consumeText(key(1), text => text === 't1')).toBe('t1')
  })

  it('leaseConversation: one caller wins the batch in event order and can recover it', async () => {
    const { inputs } = await fresh(factory)
    await inputs.register(input(3, { eventTs: '101.0' }))
    await inputs.register(input(2, { eventTs: '100.0' }))
    await inputs.register(input(1, { eventTs: '101.0' }))
    const won = (await many(3, () => inputs.leaseConversation(conv))).map(claims =>
      claims.map(i => i.eventId),
    )
    expect(won.filter(ids => ids.length)).toEqual([['E2', 'E1', 'E3']])
    expect(await inputs.recoverLeased()).toBe(3)
    expect((await inputs.leaseConversation(conv)).map(i => i.eventId)).toEqual(['E2', 'E1', 'E3'])
  })

  it('edit is a conditional write: an acted-on input keeps its text', async () => {
    const { inputs } = await fresh(factory)
    await inputs.register(input(1))
    const message = { ...conv, messageTs: '101.0', userId: 'U1', editedTs: '200.0' }
    await inputs.lease(key(1))
    await inputs.consumeText(key(1))
    expect(await inputs.edit(message, 'changed')).toBe('acted-on')
    expect((await inputs.findByMessageTs(message))?.text).toBe('t1')
  })
}

function passiveInputTests(factory: StorageFactory): void {
  it('claims passive inputs once in completed history outside the recoverable queue', async () => {
    const { ports, close } = await factory()
    const { inputs, reads } = ports.collaboration
    try {
      const passive = { ...input(1), passive: true }
      const claims = await many(5, () => inputs.register(passive))
      expect(claims.filter(claim => claim.isNew)).toHaveLength(1)
      expect(await inputs.recoverLeased()).toBe(0)
      expect.soft(await inputs.leaseConversation(conv)).toEqual([])
      expect.soft(await inputs.pendingCount(conv.channelId, conv.threadTs)).toBe(0)
      expect.soft(await reads.queueDepth()).toEqual({ available: true, value: 0 })
      expect.soft(await inputs.hasAddressed({ ...conv, authorId: 'U1' })).toBe(false)
      expect.soft(await inputs.register(input(1))).toEqual({ isNew: false })
      expect(await inputs.readConversation({ ...conv, limit: 5, deliveredOnly: true })).toEqual([
        expect.objectContaining({ eventId: 'E1', text: 't1', authorId: 'U1' }),
      ])
    } finally {
      await close()
    }
  })

  it('edits completed passive inputs by the original author and excludes deleted text', async () => {
    const { ports, close } = await factory()
    const { inputs } = ports.collaboration
    try {
      const passive = { ...input(1), passive: true }
      await inputs.register(passive)
      const message = { ...conv, messageTs: '101.0', userId: 'U1', editedTs: '202.0' }
      const query = { ...conv, limit: 5, excludeRevoked: true, deliveredOnly: true }
      expect(await inputs.edit(message, 'updated')).toBe('replaced')
      expect(await inputs.edit({ ...message, editedTs: '201.0' }, 'stale')).toBe('unknown')
      expect(await inputs.edit({ ...message, userId: 'U2' }, 'foreign')).toBe('unknown')
      expect(await inputs.readConversation(query)).toEqual([
        expect.objectContaining({ eventId: 'E1', text: 'updated', authorId: 'U1' }),
      ])
      expect(await inputs.remove(message)).toBe('revoked')
      expect(await inputs.readConversation(query)).toEqual([])
      expect(await inputs.register(passive)).toEqual({ isNew: false })
    } finally {
      await close()
    }
  })
}

function repositoryNoticeTest(factory: StorageFactory): void {
  it.each(['pending', 'leased'])(
    'claims a repository notice once and excludes the %s input',
    async state => {
      const { inputs, pendingInputs } = await fresh(factory)
      const registered = await inputs.register(input(1))
      if (!registered.isNew) throw new Error('test input was already registered')
      if (state === 'leased') {
        await pendingInputs.append('refusal-job', 't1', { inputId: registered.inputId })
        expect(await inputs.lease(key(1))).toBe(true)
      }
      expect(await inputs.claimRepositoryNotice(key(1), 'probe')).toBeUndefined()
      expect(await inputs.rejectWithRepositoryNotice(key(1), 'denied')).toBe(true)
      expect(await inputs.lease(key(1))).toBe(false)
      expect(await inputs.readConversation({ ...conv, limit: 10, excludeRevoked: true })).toEqual(
        [],
      )
      expect(await pendingInputs.countPending('refusal-job')).toBe(0)
      const ids = ['one', 'two', 'three']
      const claims = await Promise.all(ids.map(id => inputs.claimRepositoryNotice(key(1), id)))
      expect(claims.filter(Boolean)).toEqual(['denied'])
      const owner = ids[claims.indexOf('denied')]!
      await inputs.releaseRepositoryNotice(key(1), 'other')
      expect(await inputs.claimRepositoryNotice(key(1), 'other')).toBe(false)
      expect(await inputs.claimRepositoryNotice(key(1), owner)).toBe('denied')
      await inputs.releaseRepositoryNotice(key(1), owner)
      expect(await inputs.claimRepositoryNotice(key(1), 'other')).toBe('denied')
      expect(await inputs.claimRepositoryNotice(key(1), owner)).toBe(false)
    },
  )
}

function uncertainNoticeTest(factory: StorageFactory): void {
  it('lists a repository notice only while its claimed delivery is unconfirmed', async () => {
    const { inputs, reads } = await fresh(factory)
    const uncertain = async () => {
      const list = await reads.uncertainRepositoryNotices()
      if (!list.available) throw new Error('uncertain notices unavailable')
      return list.value
    }
    for (const n of [1, 2]) {
      await inputs.register(input(n))
      await inputs.rejectWithRepositoryNotice(key(n), 'denied')
    }
    expect(await uncertain()).toEqual([])
    await inputs.claimRepositoryNotice(key(1), 'one')
    await inputs.claimRepositoryNotice(key(2), 'two')
    const entry = (n: number) => ({ ...key(n), claimedAt: expect.any(String) })
    expect(await uncertain()).toEqual([entry(1), entry(2)])
    await inputs.confirmRepositoryNotice(key(1), 'other')
    expect(await uncertain()).toHaveLength(2)
    await inputs.confirmRepositoryNotice(key(1), 'one')
    expect(await uncertain()).toEqual([entry(2)])
    expect(await inputs.claimRepositoryNotice(key(1), 'other')).toBe(false)
    await inputs.releaseRepositoryNotice(key(2), 'two')
    expect(await uncertain()).toEqual([])
  })
}

function closeUncertainNoticeTest(factory: StorageFactory): void {
  it('closes uncertain notices of one thread on a declaration, audited and never reopened', async () => {
    const { inputs, reads } = await fresh(factory)
    const by = { operatorId: 'U_ADMIN', declaration: 'reply seen in the thread' }
    for (const n of [1, 2, 3, 4]) {
      await inputs.register({ ...input(n), ...(n === 4 && { threadTs: 'other' }) })
      await inputs.rejectWithRepositoryNotice(key(n), 'denied')
    }
    for (const n of [1, 2, 4]) await inputs.claimRepositoryNotice(key(n), `claim-${n}`)
    await inputs.confirmRepositoryNotice(key(2), 'claim-2')

    const closed = (await many(3, () => inputs.closeUncertainRepositoryNotices(conv, by))).flat()
    expect(closed).toEqual([
      {
        ...key(1),
        closedBy: by.operatorId,
        closedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
        declaration: by.declaration,
      },
    ])
    // Neither the original sender nor a retry can reopen or resend a closed notice.
    await inputs.releaseRepositoryNotice(key(1), 'claim-1')
    expect(await inputs.claimRepositoryNotice(key(1), 'claim-1')).toBe(false)
    expect(await inputs.claimRepositoryNotice(key(1), 'other')).toBe(false)
    expect(await inputs.claimRepositoryNotice(key(3), 'claim-3')).toBe('denied')
    const left = await reads.uncertainRepositoryNotices()
    expect(left.available && left.value.map(n => n.eventId).sort()).toEqual(['E3', 'E4'])
  })
}

function pendingAddressingTest(factory: StorageFactory): void {
  it('R179-09 retains explicit addressing on queued inputs and accepts legacy rows', async () => {
    const { inputs, pendingInputs } = await fresh(factory)
    for (const [n, addressed] of [
      [1, false],
      [2, true],
      [3, undefined],
    ] as const) {
      const row = await inputs.register({
        ...input(n),
        ...(addressed === undefined ? {} : { addressed }),
      })
      if (!row.isNew) throw new Error('test input was already registered')
      await pendingInputs.append('J1', '', { inputId: row.inputId })
      const queued = await pendingInputs.takeNext(conv)
      expect.soft(queued && 'addressed' in queued ? queued.addressed : undefined).toBe(addressed)
      await inputs.consumeText(key(n))
    }
  })
}

function pendingTests(factory: StorageFactory): void {
  it('pending inputs are FIFO by seq, never by timestamp', async () => {
    const { inputs, pendingInputs } = await fresh(factory)
    for (const [n, ts] of [
      [1, '300.0'],
      [2, '200.0'],
      [3, '100.0'],
    ] as const) {
      const r = await inputs.register(input(n, { eventTs: ts, messageTs: ts }))
      if (r.isNew) await pendingInputs.append('J1', '', { inputId: r.inputId })
    }
    await pendingInputs.append('J2', 'a')
    await pendingInputs.append('J2', 'b')
    expect(await pendingInputs.listPending('J1')).toEqual(['t1', 't2', 't3'])
    expect((await pendingInputs.forDelivery('J2')).map(r => r.text)).toEqual(['a', 'b'])
    expect((await pendingInputs.takeNext(conv))?.eventId).toBe('E1')
  })

  it('append: of N parallel appends exactly one finds the queue empty', async () => {
    const { pendingInputs } = await fresh(factory)
    const first = await many(5, () => pendingInputs.append('J1', 'a'))
    expect(first.filter(Boolean)).toHaveLength(1)
  })

  it('takePending is an idempotent claim per input: parallel takers never share one', async () => {
    const { inputs, pendingInputs } = await fresh(factory)
    for (const n of [1, 2, 3]) {
      const r = await inputs.register(input(n))
      if (r.isNew) await pendingInputs.append('J1', '', { inputId: r.inputId })
    }
    const taken = (await many(3, () => pendingInputs.takePending('J1'))).flat()
    expect(taken.sort()).toEqual(['t1', 't2', 't3'])
    expect(await pendingInputs.countPending('J1')).toBe(0)
  })

  it('an acknowledged delivery leaves no row behind', async () => {
    const { pendingInputs } = await fresh(factory)
    await pendingInputs.append('J1', 'a')
    const [row] = await pendingInputs.forDelivery('J1')
    await row?.begin()
    expect(await row?.inDoubt()).toBe(true)
    await row?.accept()
    await row?.acknowledge()
    expect(await pendingInputs.forDelivery('J1')).toEqual([])
  })
}

function legacyQueueTests(factory: StorageFactory): void {
  it('migrates only the matching conversation and keeps sequence across queue IDs', async () => {
    const { pendingInputs } = await fresh(factory)
    const legacy = { ...conv, jobId: 'old-channel-queue' }
    await pendingInputs.append(legacy.jobId, 'older', { ...conv, messageTs: '101.0' })
    await pendingInputs.append(legacy.jobId, 'another workspace', {
      ...conv,
      teamId: 'T2',
      messageTs: '102.0',
    })
    await pendingInputs.append('previous-session', 'previous session')
    await pendingInputs.append(legacy.jobId, 'unscoped')
    await pendingInputs.append('new-thread-queue', 'newer', { ...conv, messageTs: '103.0' })

    expect(await pendingInputs.countPending('new-thread-queue', 'previous-session', legacy)).toBe(3)
    const rows = await pendingInputs.forDelivery('new-thread-queue', 'previous-session', legacy)
    expect(rows.map(row => row.text)).toEqual(['older', 'previous session', 'newer'])
    expect(await pendingInputs.listPending(legacy.jobId)).toEqual(['another workspace', 'unscoped'])
  })
}

function allowlistTests(factory: StorageFactory): void {
  it('manageGrant is a conditional write: a non-admin changes nothing', async () => {
    const { allowlist } = await fresh(factory)
    await allowlist.seedFromConfig({ channelId: 'C1', allowlist: [], admins: ['A1'] })
    const change = { channelId: 'C1', targetId: 'U2', action: 'add', grant: 'allowlist' } as const
    expect(await allowlist.manageGrant({ ...change, operatorId: 'U9' })).toBe('admin-required')
    expect(await allowlist.isAllowed('C1', 'U2')).toBe(false)
    expect(await allowlist.manageGrant({ ...change, operatorId: 'A1' })).toBe('applied')
    expect(await allowlist.isAllowed('C1', 'U2')).toBe(true)
  })

  it('manageGrant removes one grant, and the access with the last one (#176)', async () => {
    const { allowlist } = await fresh(factory)
    await allowlist.seedFromConfig({ channelId: 'C1', allowlist: ['A1', 'U2'], admins: ['A1'] })
    const byAdmin = { channelId: 'C1', operatorId: 'A1', action: 'remove' } as const
    const remove = (targetId: string, grant: 'allowlist' | 'admin') =>
      allowlist.manageGrant({ ...byAdmin, targetId, grant })
    expect(await remove('U2', 'allowlist')).toBe('applied')
    expect(await remove('U2', 'allowlist')).toBe('applied')
    expect(await allowlist.isAllowed('C1', 'U2')).toBe(false)
    expect(await remove('A1', 'allowlist')).toBe('applied')
    expect(await allowlist.list('C1')).toEqual([{ slackUserId: 'A1', isAdmin: true }])
    expect(await remove('A1', 'admin')).toBe('applied')
    expect(await allowlist.list('C1')).toEqual([])
    expect(await remove('A1', 'admin')).toBe('admin-required')
  })

  it('seedFromConfig is an idempotent claim: of parallel seeds exactly one applies', async () => {
    const { allowlist } = await fresh(factory)
    await Promise.all(
      ['U1', 'U2', 'U3'].map(id =>
        allowlist.seedFromConfig({ channelId: 'C1', allowlist: [id], admins: [] }),
      ),
    )
    expect(await allowlist.list('C1')).toHaveLength(1)
  })
}

function questionTests(factory: StorageFactory): void {
  const ask = (expiresAt: number) => ({
    ...conv,
    jobId: 'J1',
    action: 'pick',
    prompt: 'which?',
    options: ['a', 'b'],
    requesterId: 'U1',
    expiresAt,
  })

  it('raiseIfNoneOpen: of N parallel calls exactly one raises', async () => {
    const { questions } = await fresh(factory)
    const question = ask(Date.now() + 60_000)
    const results = await many(5, () => questions.raiseIfNoneOpen(question))
    expect(results.filter(r => r.created)).toHaveLength(1)
    expect(new Set(results.map(r => r.question.id)).size).toBe(1)
  })

  it('answer: of N parallel clicks exactly one closes, the rest contribute', async () => {
    const { questions } = await fresh(factory)
    const q = await questions.raise(ask(Date.now() + 60_000))
    const admins = ['A1', 'A2', 'A3', 'A4']
    const outcomes = await Promise.all(
      admins.map(actorId =>
        questions.answer(q.id, { actorId, option: 'a', actionKey: actorId }, admins),
      ),
    )
    expect(outcomes.filter(o => o.kind === 'closed')).toHaveLength(1)
    expect(outcomes.filter(o => o.kind === 'contribution')).toHaveLength(3)
  })

  it('answer: refused and expired clicks leave no trace; a retried click is a duplicate', async () => {
    const { questions } = await fresh(factory)
    const open = await questions.raise(ask(Date.now() + 60_000))
    const click = { actorId: 'U1', option: 'a', actionKey: 'k1' }
    expect(await questions.answer(open.id, { ...click, actorId: 'U9' }, [])).toEqual({
      kind: 'refused',
    })
    expect((await questions.answer(open.id, click, [])).kind).toBe('closed')
    expect(await questions.answer(open.id, click, [])).toEqual({ kind: 'duplicate' })
    const expired = await questions.raise(ask(Date.now() - 1))
    expect(await questions.answer(expired.id, click, [])).toEqual({ kind: 'expired' })
    expect((await questions.find(expired.id))?.status).toBe('open')
  })
}

function ledgerTests(factory: StorageFactory): void {
  it('publish ledger: parallel records of one run are idempotent', async () => {
    const { publishLedger, reads } = await fresh(factory)
    expect(await publishLedger.has('r1')).toBe(false)
    await many(5, () => publishLedger.record('r1'))
    expect(await publishLedger.has('r1')).toBe(true)
    expect(await reads.collaborativeRefinements()).toBe(0)
  })

  it('queue depth counts registered inputs not yet processed', async () => {
    const { inputs, reads } = await fresh(factory)
    await inputs.register(input(1))
    await inputs.register(input(2))
    await inputs.markProcessed(key(1))
    expect(await reads.queueDepth()).toEqual({ available: true, value: 1 })
  })
}

const settingsOf = async (factory: StorageFactory): Promise<ThreadSettingsStore> =>
  (await fresh(factory)).threadSettings

function threadSettingsTests(factory: StorageFactory): void {
  it('thread settings: absent reads {}; round-trip; partial update keeps the other field', async () => {
    const s = await settingsOf(factory)
    expect(await s.getThreadSettings(conv)).toEqual({})
    await s.setThreadSettings(conv, { model: 'm1', effort: 'high' })
    expect(await s.getThreadSettings(conv)).toEqual({ model: 'm1', effort: 'high' })
    await s.setThreadSettings(conv, { model: 'm2' })
    expect(await s.getThreadSettings(conv)).toEqual({ model: 'm2', effort: 'high' })
    await s.setThreadSettings(conv, { effort: 'low' })
    expect(await s.getThreadSettings(conv)).toEqual({ model: 'm2', effort: 'low' })
  })

  it('thread settings: undefined clears only that field; clearing both reads {}', async () => {
    const s = await settingsOf(factory)
    await s.setThreadSettings(conv, { model: 'm1', effort: 'medium' })
    await s.setThreadSettings(conv, { model: undefined })
    expect(await s.getThreadSettings(conv)).toEqual({ effort: 'medium' })
    await s.setThreadSettings(conv, { model: 'm1', effort: undefined })
    expect(await s.getThreadSettings(conv)).toEqual({ model: 'm1' })
    await s.setThreadSettings(conv, { model: undefined, effort: undefined })
    expect(await s.getThreadSettings(conv)).toEqual({})
    await s.setThreadSettings(conv, { effort: 'high' })
    expect(await s.getThreadSettings(conv)).toEqual({ effort: 'high' })
  })
}

function threadEnvironmentTests(factory: StorageFactory): void {
  it('thread settings: the environment is set, replaced and cleared on its own', async () => {
    const s = await settingsOf(factory)
    await s.setThreadSettings(conv, { environmentId: 'e1' })
    expect(await s.getThreadSettings(conv)).toEqual({ environmentId: 'e1' })
    await s.setThreadSettings(conv, { model: 'm1' })
    await s.setThreadSettings(conv, { environmentId: 'e2' })
    expect(await s.getThreadSettings(conv)).toEqual({ model: 'm1', environmentId: 'e2' })
    await s.setThreadSettings(conv, { model: undefined })
    expect(await s.getThreadSettings(conv)).toEqual({ environmentId: 'e2' })
    await s.setThreadSettings(conv, { environmentId: undefined })
    expect(await s.getThreadSettings(conv)).toEqual({})
  })

  it('thread settings: an empty environment id is refused, writing nothing', async () => {
    const s = await settingsOf(factory)
    await expect(s.setThreadSettings(conv, { environmentId: '' })).rejects.toThrow()
    expect(await s.getThreadSettings(conv)).toEqual({})
  })
}

function threadConnectorTests(factory: StorageFactory): void {
  it('thread settings: the Connector selection is set, replaced and cleared on its own', async () => {
    const s = await settingsOf(factory)
    await s.setThreadSettings(conv, { connectors: ['crm', 'linear'] })
    expect(await s.getThreadSettings(conv)).toEqual({ connectors: ['crm', 'linear'] })
    await s.setThreadSettings(conv, { model: 'm1' })
    await s.setThreadSettings(conv, { connectors: ['linear'] })
    expect(await s.getThreadSettings(conv)).toEqual({ model: 'm1', connectors: ['linear'] })
    expect(await s.getThreadSettings({ ...conv, threadTs: '102.0' })).toEqual({})
    await s.setThreadSettings(conv, { model: undefined })
    expect(await s.getThreadSettings(conv)).toEqual({ connectors: ['linear'] })
    await s.setThreadSettings(conv, { connectors: undefined })
    expect(await s.getThreadSettings(conv)).toEqual({})
  })

  it('thread settings: an empty selection is kept, not read as none', async () => {
    const s = await settingsOf(factory)
    await s.setThreadSettings(conv, { connectors: [] })
    expect(await s.getThreadSettings(conv)).toEqual({ connectors: [] })
  })

  it('thread settings: a refused write leaves the previous settings intact', async () => {
    const s = await settingsOf(factory)
    await s.setThreadSettings(conv, { model: 'm1', connectors: ['crm'] })
    const bad = { model: 'm2', connectors: 'linear' }
    await expect(s.setThreadSettings(conv, bad as never)).rejects.toThrow()
    expect(await s.getThreadSettings(conv)).toEqual({ model: 'm1', connectors: ['crm'] })
  })
}

function threadRepositoryTests(factory: StorageFactory): void {
  it('thread settings: the repository is set, set to none and cleared on its own', async () => {
    const s = await settingsOf(factory)
    expect(await s.setThreadSettings(conv, { repo: 'org/web', model: 'm1' })).toBe(true)
    expect(await s.getThreadSettings(conv)).toEqual({ repo: 'org/web', model: 'm1' })
    await s.setThreadSettings(conv, { repo: '' })
    expect(await s.getThreadSettings(conv)).toEqual({ repo: '', model: 'm1' })
    await s.setThreadSettings(conv, { repo: undefined, model: undefined })
    expect(await s.getThreadSettings(conv)).toEqual({})
  })

  it('thread settings: a locked repository refuses the whole patch that names one', async () => {
    const s = await settingsOf(factory)
    await s.setThreadSettings(conv, { repo: 'org/web' })
    await s.lockRepository(conv, 'org/api')
    const locked = { repo: 'org/api', repoLocked: true }
    expect(await s.getThreadSettings(conv)).toEqual(locked)
    expect(await s.setThreadSettings(conv, { repo: 'org/web', model: 'm1' })).toBe(false)
    expect(await s.setThreadSettings(conv, { repo: undefined })).toBe(false)
    expect(await s.getThreadSettings(conv)).toEqual(locked)
    expect(await s.setThreadSettings(conv, { model: 'm1' })).toBe(true)
    await s.setThreadSettings(conv, { model: undefined })
    expect(await s.getThreadSettings(conv)).toEqual(locked)
  })

  it('thread settings: the first lock stays; other threads are free', async () => {
    const s = await settingsOf(factory)
    await s.lockRepository(conv, 'org/web')
    await s.lockRepository(conv, 'org/api')
    expect(await s.getThreadSettings(conv)).toEqual({ repo: 'org/web', repoLocked: true })
    const other = { ...conv, threadTs: '102.0' }
    expect(await s.setThreadSettings(other, { repo: 'org/api' })).toBe(true)
  })
}

const managedLock = {
  agent: 'managed-agents',
  environmentId: 'e1',
  model: 'm1',
  effort: 'low',
} as const
const managedFixed = {
  lockedAgent: 'managed-agents',
  environmentId: 'e1',
  model: 'm1',
  effort: 'low',
}

function threadSandboxTests(factory: StorageFactory): void {
  it('thread settings: a Managed Agents sandbox fixes environment, model and effort', async () => {
    const s = await settingsOf(factory)
    await s.setThreadSettings(conv, { model: 'm0', connectors: ['crm'] })
    expect(await s.lockSandbox(conv, managedLock)).toEqual({ ...managedFixed, connectors: ['crm'] })
    for (const patch of [
      { model: 'm2' },
      { model: undefined, connectors: [] },
      { effort: undefined },
      { environmentId: 'e2' },
    ])
      expect(await s.setThreadSettings(conv, patch)).toBe(false)
    expect(await s.getThreadSettings(conv)).toEqual({ ...managedFixed, connectors: ['crm'] })
    expect(await s.setThreadSettings(conv, { connectors: undefined })).toBe(true)
    expect(await s.getThreadSettings(conv)).toEqual(managedFixed)
  })

  it('thread settings: a locked model without effort clears the effort', async () => {
    const s = await settingsOf(factory)
    await s.setThreadSettings(conv, { effort: 'high' })
    expect(await s.lockSandbox(conv, { ...managedLock, effort: undefined })).toEqual({
      lockedAgent: 'managed-agents',
      environmentId: 'e1',
      model: 'm1',
    })
  })

  it.each(['pi', 'claude-code'] as const)(
    'thread settings: a %s sandbox fixes only the environment',
    async agent => {
      const s = await settingsOf(factory)
      await s.setThreadSettings(conv, { model: 'm0' })
      const locked = { lockedAgent: agent, environmentId: 'e1' }
      expect(await s.lockSandbox(conv, { ...managedLock, agent })).toEqual({
        ...locked,
        model: 'm0',
      })
      expect(await s.setThreadSettings(conv, { environmentId: undefined })).toBe(false)
      const patch = { model: 'm2', effort: 'high' } as const
      expect(await s.setThreadSettings(conv, patch)).toBe(true)
      expect(await s.getThreadSettings(conv)).toEqual({ ...locked, ...patch })
      expect(await s.setThreadSettings(conv, { model: undefined, effort: undefined })).toBe(true)
      expect(await s.getThreadSettings(conv)).toEqual(locked)
    },
  )
}

function threadLockRaceTests(factory: StorageFactory): void {
  it('thread settings: concurrent locks leave the first one, answered to all', async () => {
    const s = await settingsOf(factory)
    const answers = await Promise.all(
      ['e1', 'e2', 'e3'].map(environmentId =>
        s.lockSandbox(conv, { ...managedLock, environmentId }),
      ),
    )
    const stored = await s.getThreadSettings(conv)
    expect(answers).toEqual([stored, stored, stored])
    expect(await s.lockSandbox(conv, { ...managedLock, agent: 'pi' })).toEqual(stored)
    expect(await s.setThreadSettings({ ...conv, threadTs: '102.0' }, { model: 'm2' })).toBe(true)
  })

  it('thread settings: the repository and sandbox locks do not touch each other', async () => {
    const s = await settingsOf(factory)
    await s.lockRepository(conv, 'org/web')
    await s.lockSandbox(conv, managedLock)
    expect(await s.getThreadSettings(conv)).toEqual({
      ...managedFixed,
      repo: 'org/web',
      repoLocked: true,
    })
  })
}

function threadSettingsIsolationTests(factory: StorageFactory): void {
  it('thread settings: threads are isolated by team, channel and threadTs', async () => {
    const s = await settingsOf(factory)
    await s.setThreadSettings(conv, { model: 'm1', effort: 'low' })
    for (const other of [
      { ...conv, teamId: 'T2' },
      { ...conv, channelId: 'C2' },
      { ...conv, threadTs: '102.0' },
    ]) {
      expect(await s.getThreadSettings(other)).toEqual({})
    }
  })

  it('thread settings: concurrent patches of different fields both survive', async () => {
    const s = await settingsOf(factory)
    await Promise.all([
      s.setThreadSettings(conv, { model: 'm1' }),
      s.setThreadSettings(conv, { effort: 'high' }),
    ])
    expect(await s.getThreadSettings(conv)).toEqual({ model: 'm1', effort: 'high' })
  })

  it('thread settings: unknown field or effort is rejected and nothing is written', async () => {
    const s = await settingsOf(factory)
    const bad = [
      { model: 'm1', apiKey: 'sk-secret' },
      { model: 'm1', effort: 'turbo' },
    ]
    for (const patch of bad) {
      await expect(s.setThreadSettings(conv, patch as never)).rejects.toThrow()
      expect(await s.getThreadSettings(conv)).toEqual({})
    }
  })
}

function consoleIdentityTests(factory: StorageFactory): void {
  const ada = { id: 'g-1', email: 'ada@example.com', name: 'Ada' }
  const session = { tokenHash: 'hash-1', userId: ada.id, expiresAt: 2_000 }

  it('records a console user once: later sign-ins keep the first record', async () => {
    const { consoleIdentity } = await fresh(factory)
    await consoleIdentity.createSession(session)
    expect(await consoleIdentity.findSessionUser('hash-1', 0)).toBeUndefined()
    await many(5, () => consoleIdentity.recordUser(ada))
    await consoleIdentity.recordUser({ ...ada, name: 'Changed' })
    expect(await consoleIdentity.findSessionUser('hash-1', 0)).toEqual(ada)
  })

  it('finds a session by token hash only until it expires', async () => {
    const { consoleIdentity } = await fresh(factory)
    await consoleIdentity.recordUser(ada)
    await consoleIdentity.createSession(session)
    expect(await consoleIdentity.findSessionUser('hash-1', 1_999)).toEqual(ada)
    expect(await consoleIdentity.findSessionUser('hash-1', 2_000)).toBeUndefined()
    expect(await consoleIdentity.findSessionUser('unknown', 0)).toBeUndefined()
  })

  it('deletes one session, leaving the user and their other sessions', async () => {
    const { consoleIdentity } = await fresh(factory)
    await consoleIdentity.recordUser(ada)
    await consoleIdentity.createSession(session)
    await consoleIdentity.createSession({ ...session, tokenHash: 'hash-2' })
    await consoleIdentity.deleteSession('hash-1')
    await consoleIdentity.deleteSession('hash-1')
    expect(await consoleIdentity.findSessionUser('hash-1', 0)).toBeUndefined()
    expect(await consoleIdentity.findSessionUser('hash-2', 0)).toEqual(ada)
  })
}

const user = { teamId: 'T1', userId: 'U1' }
const ada = { id: 'g-1', email: 'ada@example.com' }
const bob = { id: 'g-2', email: 'bob@example.com' }
const attempt = { tokenId: 't-1', user, generation: 0, account: ada, expiresAt: 2_000 }

function identityLinkTests(factory: StorageFactory): void {
  it('links one chat user to one account per workspace, found from both sides', async () => {
    const { identityLinks } = await fresh(factory)
    expect(await identityLinks.findByChatUser(user)).toEqual({ generation: 0 })
    expect(await identityLinks.findByAccount('T1', ada.id)).toBeUndefined()
    expect(await identityLinks.link(attempt)).toBe('linked')
    expect(await identityLinks.findByChatUser(user)).toEqual({ generation: 0, account: ada })
    expect(await identityLinks.findByAccount('T1', ada.id)).toEqual(user)
  })

  it('refuses a second link for either side, in that workspace only', async () => {
    const { identityLinks } = await fresh(factory)
    const other = { teamId: 'T1', userId: 'U2' }
    await identityLinks.link(attempt)
    expect(await identityLinks.link({ ...attempt, account: bob })).toBe('chat-user-linked')
    expect(await identityLinks.link({ ...attempt, user: other })).toBe('account-linked')
    expect(await identityLinks.findByChatUser(user)).toEqual({ generation: 0, account: ada })
    expect(await identityLinks.findByChatUser(other)).toEqual({ generation: 0 })
    expect(await identityLinks.findByAccount('T1', bob.id)).toBeUndefined()
    expect(await identityLinks.link({ ...attempt, user: { teamId: 'T2', userId: 'U1' } })).toBe(
      'linked',
    )
  })
}

function identityLinkRaceTests(factory: StorageFactory): void {
  it('lets one of N concurrent links win, whichever side they share', async () => {
    const { identityLinks } = await fresh(factory)
    const accounts = await Promise.all(
      [1, 2, 3, 4, 5].map(n =>
        identityLinks.link({ ...attempt, account: { id: `g-${n}`, email: `${n}@example.com` } }),
      ),
    )
    expect(accounts.sort()).toEqual([...Array(4).fill('chat-user-linked'), 'linked'])
    const users = await Promise.all(
      [1, 2, 3, 4, 5].map(n =>
        identityLinks.link({ ...attempt, user: { teamId: 'T2', userId: `U${n}` } }),
      ),
    )
    expect(users.sort()).toEqual([...Array(4).fill('account-linked'), 'linked'])
  })

  it('links nothing for another generation of the chat user', async () => {
    const { identityLinks } = await fresh(factory)
    expect(await identityLinks.link({ ...attempt, generation: 1 })).toBe('stale')
    expect(await identityLinks.findByChatUser(user)).toEqual({ generation: 0 })
    expect(await identityLinks.findByAccount('T1', ada.id)).toBeUndefined()
  })
}

function identityUnlinkTests(factory: StorageFactory): void {
  it('unlinks one generation once; nothing started before it can link or unlink again', async () => {
    const { identityLinks } = await fresh(factory)
    expect(await identityLinks.unlink(user, 0)).toBe('stale')
    await identityLinks.link(attempt)
    expect(await identityLinks.unlink(user, 1)).toBe('stale')
    expect(await identityLinks.findByChatUser(user)).toEqual({ generation: 0, account: ada })
    const outcomes = await many(5, () => identityLinks.unlink(user, 0))
    expect(outcomes.sort()).toEqual([...Array(4).fill('stale'), 'unlinked'])
    expect(await identityLinks.findByChatUser(user)).toEqual({ generation: 1 })
    expect(await identityLinks.findByAccount('T1', ada.id)).toBeUndefined()

    expect(await identityLinks.link(attempt)).toBe('stale')
    expect(await identityLinks.link({ ...attempt, generation: 1, account: bob })).toBe('linked')
    expect(await identityLinks.unlink(user, 0)).toBe('stale')
    expect(await identityLinks.findByChatUser(user)).toEqual({ generation: 1, account: bob })
    expect(await identityLinks.link({ ...attempt, user: { teamId: 'T1', userId: 'U2' } })).toBe(
      'linked',
    )
  })

  it('leaves no link when an old confirmation races the unlink', async () => {
    const { identityLinks } = await fresh(factory)
    await identityLinks.link(attempt)
    await Promise.all([
      identityLinks.unlink(user, 0),
      ...[1, 2, 3].map(() => identityLinks.link({ ...attempt, account: bob })),
    ])
    expect(await identityLinks.findByChatUser(user)).toEqual({ generation: 1 })
    expect(await identityLinks.findByAccount('T1', bob.id)).toBeUndefined()
  })

  it('unlinks in one workspace only', async () => {
    const { identityLinks } = await fresh(factory)
    const elsewhere = { teamId: 'T2', userId: 'U1' }
    await identityLinks.link(attempt)
    await identityLinks.link({ ...attempt, user: elsewhere })
    await identityLinks.unlink(user, 0)
    expect(await identityLinks.findByChatUser(elsewhere)).toEqual({ generation: 0, account: ada })
  })
}

function linkTokenTests(factory: StorageFactory): void {
  it('redeems a token once and hands the redemption out once', async () => {
    const { identityLinks } = await fresh(factory)
    expect(await identityLinks.takeRedeemed('t-1', 0)).toBeUndefined()
    const redeemed = await many(5, () => identityLinks.redeemToken(attempt, 0))
    expect(redeemed.filter(Boolean)).toHaveLength(1)
    const taken = await many(5, () => identityLinks.takeRedeemed('t-1', 1_999))
    expect(taken.filter(Boolean)).toEqual([attempt])
    expect(await identityLinks.redeemToken(attempt, 1_999)).toBe(false)
    expect(await identityLinks.takeRedeemed('t-1', 1_999)).toBeUndefined()
  })

  it('never hands out an expired redemption', async () => {
    const { identityLinks } = await fresh(factory)
    await identityLinks.redeemToken(attempt, 0)
    expect(await identityLinks.takeRedeemed('t-1', 2_000)).toBeUndefined()
  })
}

/** Collaboration port contract: idempotent claims, conditional writes, FIFO by seq. */
export function describeCollaborationContract(factory: StorageFactory): void {
  describe('collaboration ports', () => {
    threadFollowTests(factory)
    inputTests(factory)
    passiveInputTests(factory)
    repositoryNoticeTest(factory)
    uncertainNoticeTest(factory)
    closeUncertainNoticeTest(factory)
    pendingTests(factory)
    pendingAddressingTest(factory)
    legacyQueueTests(factory)
    allowlistTests(factory)
    questionTests(factory)
    ledgerTests(factory)
    threadSettingsTests(factory)
    threadConnectorTests(factory)
    threadRepositoryTests(factory)
    threadSandboxTests(factory)
    threadLockRaceTests(factory)
    threadEnvironmentTests(factory)
    threadSettingsIsolationTests(factory)
    consoleIdentityTests(factory)
    identityLinkTests(factory)
    identityLinkRaceTests(factory)
    identityUnlinkTests(factory)
    linkTokenTests(factory)
    orgRoleTests(factory)
  })
}
