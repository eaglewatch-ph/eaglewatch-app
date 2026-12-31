'use server'

// The timesheet page's reads. SAs and the admin tier only; the database then returns only what that user may see, and toView decides what
// of it reaches the browser. The arguments come from the browser and are checked before they reach the database.
import { requireSectionView } from '@/lib/admin-rbac/require'
import { requireSaOrAdmin } from '@/lib/auth'
import { withRateLimit } from '@/lib/rate-limit/wrap'
import { isHalfStart } from '@/lib/timesheet/filters'
import { halfDates } from '@/lib/timesheet/half-month'
import { loadTimesheetReads, loadTimesheetStores } from '@/lib/timesheet/load'
import { servedStores, storeState } from '@/lib/timesheet/store-state'
import type { StoreRead } from '@/lib/timesheet/types'
import { onDate, toView, type StoreView } from '@/lib/timesheet/view'
import { isUuid } from '@/lib/uuid'

type Result<T> = { ok: true; data: T } | { error: string }

const RELOAD = 'Reload the page and try again.'
const NOT_LISTED = 'That store is not on your list.'
const DID_NOT_LOAD = 'The store did not load. Try again.'
const DAY_DID_NOT_LOAD = 'The day did not load. Try again.'

/** A denied role throws; a denied section is returned. */
async function gatedActor(): Promise<{ actor: string } | { error: string }> {
  const access = await requireSaOrAdmin()
  const gate = await requireSectionView('reports-sa')
  return gate.ok ? { actor: access.userId } : { error: gate.error }
}

const viewOf = (read: StoreRead, now: string): StoreView => toView(read, storeState(read, now))

export const openStore = withRateLimit(
  null,
  async (_user, detachmentId: string, halfStart: string): Promise<Result<StoreView>> => {
    const gate = await gatedActor()
    if ('error' in gate) return gate
    if (!isUuid(detachmentId) || typeof halfStart !== 'string' || !isHalfStart(halfStart)) return { error: RELOAD }
    try {
      const [read] = await loadTimesheetReads(gate.actor, [detachmentId], halfStart)
      return read ? { ok: true, data: viewOf(read, new Date().toISOString()) } : { error: NOT_LISTED }
    } catch (error) {
      console.error('[timesheet] store did not load', { detachmentId, error })
      return { error: DID_NOT_LOAD }
    }
  },
)

export const loadOneDay = withRateLimit(
  null,
  async (_user, halfStart: string, date: string): Promise<Result<StoreView[]>> => {
    const gate = await gatedActor()
    if ('error' in gate) return gate
    if (typeof halfStart !== 'string' || !isHalfStart(halfStart) || !halfDates(halfStart).includes(date)) return { error: RELOAD }
    try {
      const ids = servedStores(await loadTimesheetStores(gate.actor, halfStart)).map((r) => r.id)
      const reads = await loadTimesheetReads(gate.actor, ids, halfStart)
      // A store the list has and the reads do not is a read that did not load, not a store with nothing to show.
      if (reads.length !== ids.length) return { error: DAY_DID_NOT_LOAD }
      const now = new Date().toISOString()
      return { ok: true, data: reads.map((read) => onDate(viewOf(read, now), date)).filter((v) => v.dates.length) }
    } catch (error) {
      console.error('[timesheet] one day did not load', { error })
      return { error: DAY_DID_NOT_LOAD }
    }
  },
)
