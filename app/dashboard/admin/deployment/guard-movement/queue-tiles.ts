// app/dashboard/admin/deployment/guard-movement/queue-tiles.ts
//
// Pure builder for the Queue's four count tiles (#2609 PR 3b-1). Every number comes from the sections' EXACT counts
// (so it follows the search / detachment / type filters and counts rows past page 1) plus two small page reads the
// page does itself: the approved requests whose guard is already back on duty, and the age of the oldest waiting
// request. Plain data in, plain data out: it crosses the server -> client boundary as props.

import type { GmSectionId } from '@/lib/movements/queue-filter'

export type QueueTile = {
  key: 'waiting' | 'approved' | 'oldest' | 'flagged'
  label: string
  value: string
  hint?: string
  /** Section the tile jumps to (`#queue-section-<id>`); null = nothing to jump to. */
  targetSectionId: GmSectionId | null
  tone: 'neutral' | 'yellow' | 'red'
}

const RBTD_WAITING = ['rbtd_pending', 'rbtd_needs_review', 'rbtd_flagged'] as const
const UNAVAILABLE = '—'

export function buildQueueTiles(a: {
  countBySection: Record<GmSectionId, number>
  /** Sections whose count read failed: a tile that sums one shows a dash, never a made-up number. */
  failedSections?: readonly GmSectionId[]
  /** Approved requests whose guard is already on duty (counted in `approved_back_to_duty`, left out of the tile); null = that read failed. */
  approvedOnDuty: number | null
  /** The oldest waiting request: PHT days since it was filed and the section that holds it; null = none waiting; 'unavailable' = a read failed. */
  oldestWaiting: { days: number; sectionId: GmSectionId } | 'unavailable' | null
}): QueueTile[] {
  const c = a.countBySection
  const failed = (...ids: GmSectionId[]) => ids.some((id) => a.failedSections?.includes(id))
  const waitingFailed = failed(...RBTD_WAITING)
  const flaggedFailed = failed('rbtd_flagged', 'flagged')
  const approvedFailed = failed('approved_back_to_duty') || a.approvedOnDuty === null
  const waiting = RBTD_WAITING.reduce((n, id) => n + (c[id] ?? 0), 0)
  const waitingTarget: GmSectionId | null = !waitingFailed && waiting > 0 ? (RBTD_WAITING.find((id) => (c[id] ?? 0) > 0) ?? null) : null
  const onDuty = a.approvedOnDuty ?? 0
  const approved = Math.max(0, (c.approved_back_to_duty ?? 0) - onDuty)
  const flagged = (c.rbtd_flagged ?? 0) + (c.flagged ?? 0)
  const o = a.oldestWaiting === 'unavailable' ? null : a.oldestWaiting
  const d = o?.days ?? null

  return [
    { key: 'waiting', label: 'Waiting for return approval', value: waitingFailed ? UNAVAILABLE : String(waiting), targetSectionId: waitingTarget, tone: 'neutral' },
    {
      key: 'approved',
      label: 'Approved, waiting for Assignment Order',
      value: approvedFailed ? UNAVAILABLE : String(approved),
      ...(!approvedFailed && onDuty > 0 ? { hint: `+ ${onDuty} already on duty` } : {}),
      targetSectionId: !failed('approved_back_to_duty') && (c.approved_back_to_duty ?? 0) > 0 ? 'approved_back_to_duty' : null,
      tone: 'neutral',
    },
    {
      key: 'oldest',
      label: 'Oldest waiting',
      value: d === null ? UNAVAILABLE : d === 1 ? '1 day' : `${d} days`,
      targetSectionId: o?.sectionId ?? null,
      tone: d !== null && d >= 3 ? 'red' : d !== null && d >= 1 ? 'yellow' : 'neutral',
    },
    {
      key: 'flagged',
      label: 'Flagged',
      value: flaggedFailed ? UNAVAILABLE : String(flagged),
      targetSectionId: flaggedFailed ? null : (c.rbtd_flagged ?? 0) > 0 ? 'rbtd_flagged' : flagged > 0 ? 'flagged' : null,
      tone: !flaggedFailed && flagged > 0 ? 'red' : 'neutral',
    },
  ]
}
