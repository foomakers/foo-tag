/** Outcome of settling a run workspace after the save. */
export type WorkspaceSettlement = 'cleaned' | 'checkpoint_failed'

/**
 * Clean the run workspace only after a verified save. On an unverified save the
 * workspace is kept (`checkpoint_failed`) so the result is not lost.
 */
export async function settleWorkspace(
  save: { readonly verified: boolean },
  dispose: () => Promise<void>,
): Promise<WorkspaceSettlement> {
  if (!save.verified) return 'checkpoint_failed'
  await dispose()
  return 'cleaned'
}
