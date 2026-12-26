import { cp, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { capturePatch } from '../repository-workspace/patch.js'
import { savePatch, type PatchService } from '../repository-workspace/save-patch.js'
import type { StartJobRequest } from '../sandbox-provider.js'

/** A run without Connector access still has a service-assigned billing thread. */
function patchThread({ requester, thread, channelId }: StartJobRequest) {
  if (requester) return requester
  const [teamId, channel, threadTs, extra] = thread?.split('/') ?? []
  if (!teamId || channel !== channelId || !threadTs || extra !== undefined) return
  return { teamId, channelId, threadTs }
}

/** Pin independent objects before mounting. The sandbox can rewrite its entire .git. */
export async function preparePatch(
  service: PatchService | undefined,
  request: StartJobRequest,
  workspace: string,
  baseCommit: string,
) {
  const thread = patchThread(request)
  if (!service || !thread) return
  const { teamId, channelId, threadTs } = thread
  const { repo } = request
  const gitDir = await mkdtemp(join(tmpdir(), 'footag-base-'))
  const dispose = () => rm(gitDir, { recursive: true, force: true })
  try {
    await cp(join(workspace, '.git/objects'), join(gitDir, 'objects'), { recursive: true })
  } catch (error) {
    await dispose()
    throw error
  }
  return {
    dispose,
    async save(runId: string) {
      const outcome = await capturePatch({ workspace, gitDir, baseCommit })
        .then(patch => savePatch(service, { teamId, channelId, repo, baseCommit, runId, patch }))
        .catch(() => ({ status: 'failed' as const }))
      if (outcome.status !== 'unchanged')
        await service.report({ teamId, channelId, threadTs }, outcome)
      return outcome.status !== 'failed'
    },
  }
}
