import type { GroupWriteData, RelieverWriteData } from './types'

export type PgErrorLike = { code?: string | null; message?: string | null }

export const isDeadlock = (e: PgErrorLike | null | undefined): boolean => e?.code === '40P01'

/** SQLSTATEs raised by the store-group RPCs (Task 4). Unknown errors never leak their text. */
export function toGroupActionError(e: PgErrorLike): string {
  switch (e.code) {
    case '42501': return "You can't edit groups for this client."
    case 'SG409': return 'This group changed — refresh the page and try again.'
    case 'SG404':
    case 'SG422': return e.message?.trim() || 'That change is not allowed.'   // incl. 'Pick a branch from this group'
    case '40P01': return 'Another change was saving at the same moment — try again.'
    default: return "Couldn't save the group change. Try again."
  }
}

export function parseGroupResult(data: unknown): GroupWriteData {
  const d = (data ?? {}) as { store_group?: number | null; name?: string | null; prev_store_group?: number | null; prev_name?: string | null }
  return { storeGroup: d.store_group ?? null, name: d.name ?? null, prevStoreGroup: d.prev_store_group ?? null, prevName: d.prev_name ?? null }
}

export function parseRelieverResult(data: unknown): RelieverWriteData {
  const d = (data ?? {}) as { store_group?: number; reliever_id?: string | null; prev_reliever_id?: string | null }
  return { storeGroup: d.store_group ?? 0, relieverId: d.reliever_id ?? null, prevRelieverId: d.prev_reliever_id ?? null }
}
