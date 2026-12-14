// Which Edit / Delete controls the Sound-off History shows for one duty session, from the per-leg write rights
// (lib/soundoff/staff-write-access). Pure and client-safe: the page computes rights once, this turns them into plain data the
// three renderers (table row, day-off row, mobile card) share.
//
// A session has one edit target per row, so a session whose Start and End carry DIFFERENT rights — or either is staff-derived
// (own-site / cover), or whose End is the viewer's own report (#3342: the own End has its own edit window and no Delete) —
// shows Edit / Delete PER LEG (labelled Start / End); a session with one actionable leg, or two legs of the same admin right,
// keeps today's single control (on the Start, else the End, else the Day-off).
import type { SoundoffWriteRight } from '@/lib/soundoff/staff-write-access'

export type LegRights = { edit: SoundoffWriteRight; delete: SoundoffWriteRight }
export type LegKind = 'start' | 'end' | 'day_off'
export type ControlGroup = {
  leg: LegKind
  /** 'Start' / 'End' when the session shows per-leg controls; null for the single control. */
  label: 'Start' | 'End' | null
  id: string
  canEdit: boolean
  canDelete: boolean
}
export type SessionControls = {
  groups: ControlGroup[]
  /** The bulk-Trash checkbox: only when EVERY leg is the viewer's to bulk delete (admin / own report / own-site; the bulk action re-judges each row one at a time under the guard's lock). */
  bulkSelectable: boolean
}

type SessionLegs = { start: { id: string } | null; end: { id: string } | null; day_off: { id: string } | null }

const BULK_RIGHTS: ReadonlySet<SoundoffWriteRight> = new Set(['admin', 'own-report', 'own-site'])
const STAFF_RIGHTS: ReadonlySet<SoundoffWriteRight> = new Set(['own-site', 'cover'])

export function sessionControls(session: SessionLegs, rights: ReadonlyMap<string, LegRights>): SessionControls {
  const legs = (['start', 'end', 'day_off'] as const)
    .map((leg) => ({ leg, row: session[leg] }))
    .filter((l): l is { leg: LegKind; row: { id: string } } => !!l.row)
    .map((l) => ({ ...l, r: rights.get(l.row.id) ?? { edit: null, delete: null } }))
    // #3342: the database refuses a guard's OWN delete of an End (end_locked) and of a Start that has an End after it (start_has_end): no Delete (and no bulk checkbox) for those legs
    .map((l) => (l.r.delete === 'own-report' && (l.leg === 'end' || (l.leg === 'start' && !!session.end)) ? { ...l, r: { ...l.r, delete: null } } : l))

  const bulkSelectable = legs.length > 0 && legs.every((l) => BULK_RIGHTS.has(l.r.delete))
  const actionable = legs.filter((l) => l.r.edit !== null || l.r.delete !== null)
  if (actionable.length === 0) return { groups: [], bulkSelectable }

  const perLeg = actionable.length > 1 && (
    actionable[0].r.edit !== actionable[1].r.edit
    || actionable[0].r.delete !== actionable[1].r.delete
    || actionable.some((l) => STAFF_RIGHTS.has(l.r.edit))
    // #3342 R2-B1: a guard's own End is edited on its own page (the in-window edit); with the delete stripped both legs look alike, so it still gets its own labelled control
    || actionable.some((l) => l.leg === 'end' && l.r.edit === 'own-report')
  )
  const groups = (perLeg ? actionable : actionable.slice(0, 1)).map((l) => ({
    leg: l.leg,
    label: perLeg ? (l.leg === 'start' ? 'Start' : l.leg === 'end' ? 'End' : null) : null,
    id: l.row.id,
    canEdit: l.r.edit !== null,
    canDelete: l.r.delete !== null,
  } satisfies ControlGroup))
  return { groups, bulkSelectable }
}
