// Spec §3: admins are unscoped (Client filter narrows in SQL); an SA sees every
// store OR detachment they are assigned, across clients. Both sets are needed
// because UIRs are anchored on either column.
import type { StatsScope } from './types'

export function resolveUirStatsScope(
  access: { isAdmin: boolean; storeIds: string[]; detachmentIds: string[] },
): StatsScope {
  if (access.isAdmin) return { storeIds: null, detachmentIds: null }
  return { storeIds: [...access.storeIds], detachmentIds: [...access.detachmentIds] }
}
