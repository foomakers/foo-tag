import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export type ModelCall = {
  jobId: string
  runId: string
  model: string
  provider: string | undefined
}
export type Settlement = { settlementId: string; inputTokens: number; outputTokens: number }
/** `at`: when the usage was reported (epoch ms). Every retry charges that budget period. */
export type Usage = ModelCall & Settlement & { at: number }

function usageJournal(directory: string) {
  const fileFor = (id: string) => join(directory, `${id}.json`)
  return {
    async read() {
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const files = (await readdir(directory)).filter(file => file.endsWith('.json'))
      return Promise.all(
        files.map(async file => {
          const usage = JSON.parse(await readFile(join(directory, file), 'utf8')) as Usage
          return { ...usage, settlementId: file.slice(0, -'.json'.length) }
        }),
      )
    },
    async save(usage: Usage) {
      const file = fileFor(usage.settlementId)
      const temp = `${file}.tmp`
      await writeFile(temp, JSON.stringify(usage), { mode: 0o600, flush: true })
      await rename(temp, file)
    },
    remove: (id: string) => rm(fileFor(id), { force: true }),
  }
}

/** Keep each charge and its in-flight write until the ledger confirms it. */
export function createUsageSettlements(record: (usage: Usage) => unknown, directory?: string) {
  const pending = new Set<() => Promise<void>>()
  const journal = directory === undefined ? undefined : usageJournal(directory)
  let restored: Promise<void> | undefined
  const enqueue = (usage: Usage, saved = false) => {
    let writing: Promise<void> | undefined
    const write = () =>
      (writing ??= Promise.resolve()
        .then(async () => {
          if (journal && !saved) {
            await journal.save(usage)
            saved = true
          }
          await record(usage)
          await journal?.remove(usage.settlementId)
        })
        .then(
          () => void pending.delete(write),
          error => {
            writing = undefined
            throw error
          },
        ))
    pending.add(write)
    return write
  }
  const restore = async () => {
    for (const usage of (await journal?.read()) ?? []) enqueue(usage, true)
  }
  return {
    record: (usage: ModelCall & Settlement) => enqueue({ ...usage, at: Date.now() })(),
    async reconcile() {
      try {
        await (restored ??= restore().catch(error => {
          restored = undefined
          throw error
        }))
        while (pending.size) await Promise.all(Array.from(pending, write => write()))
        return true
      } catch {
        return false
      }
    },
  }
}
