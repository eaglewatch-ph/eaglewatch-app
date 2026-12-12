// Who may change (edit / void) ONE guard sound-off row — a single rule shared by every write entry point
// (editGuardSoundoffWithReason, deleteGuardSoundoffSilent, deleteGuardSoundoff, updateGuardSoundoff, bulk Trash) and
// by the Sound-off History page, so a button never shows that the action will refuse.
//
//   'admin'      admin tier.
//   'own-report' the caller filed it AND it was not filed on behalf of someone else (`filed_on_behalf`, set by
//                createGuardSoundoffAsSA). No role test: a staff member keeps no "submitter" right over a row they
//                filed for a guard (R3-3), while a plain guard's own report (incl. the few they filed for another
//                guard themselves) keeps today's rights. Mirrors the guard_soundoffs UPDATE/DELETE policy arm.
//   'own-site'   ACTIVE sa / supervisor, the row's detachment AND the detachment of the row that anchors its DTR
//                cell are in the caller's own ∪ head-client set (getOwnSiteDetachmentIds). A DELETE also needs
//                EVERY cell the soft-delete trigger rebuilds (deleteCellsToLock: the ±2-day neighbourhood's rows and
//                anchors plus the existing dtr_entries cells) to sit in that set (R3-1, R1-B2): the trigger rebuilds
//                a neighbour's cell even when its anchor does not move, and that drops its confirmation.
//   'cover'      ACTIVE supervisor covering the row's detachment on the row's ANCHORED PHT work date. EDIT only —
//                never a delete (owner 2026-11-16). The anchor must sit at the covered detachment (R3-1).
//
// Fail closed everywhere: an inactive / unreadable profile, an unresolved anchor, a failed coverage RPC or an
// unreadable neighbourhood is NO right. Server-side; the facts are loaded by the caller.
import { isAdminRole } from '@/lib/roles'
import {
  resolveAnchor, loadGuardStartEndRows, deleteCellsAndDates, anchorFromSnapshot, type Anchor, type LockCell, type StartEndRow,
} from '@/lib/soundoff/edit-lock'

export type SoundoffWriteRight = 'admin' | 'own-report' | 'own-site' | 'cover' | null

export type WriteIdentity = {
  userId: string
  /** The profile is active (a deactivated / unreadable one gets NO right, whatever its stored roles say). */
  active: boolean
  /** Roles the profile may ACT on (activeRoles). */
  roles: readonly string[]
  /** getOwnSiteDetachmentIds (viewer_scope_detachment_ids): own assignments ∪ head-client ∪ store-assignment detachments. [] for non-staff. */
  ownSiteIds: readonly string[]
}

export type WriteRow = {
  id?: string
  guard_id: string
  type: string
  detachment_id: string | null
  submitted_at: string
  submitted_by: string | null
  filed_on_behalf: boolean | null | undefined
}

export type WriteDeps = {
  /** The row's authoritative anchor (service role, SQL soundoff_work_date). null = unreadable. */
  anchorOf: (row: WriteRow) => Promise<Anchor | null>
  /** A non-revoked coverage window of the caller covers (detachment, date). null = unknown (RPC error). */
  covers: (detachmentId: string, workDate: string) => Promise<boolean | null>
  /** Every cell a delete of the row rebuilds (deleteCellsToLock). null = unreadable. Needed only for op 'delete'. */
  deleteCells?: (row: WriteRow, anchor: Anchor) => Promise<LockCell[] | null>
}

/** The cells of a delete and every date they touch (the RPC's DTR pin asks for the dates). */
export type DeleteJudgement = { cells: LockCell[]; dates: string[] }

export const isStaffRoles = (roles: readonly string[]): boolean => roles.includes('sa') || roles.includes('supervisor')

/** One fixed refusal for "not found" and "no right", so existence is not an oracle (R3-7). */
export const SOUNDOFF_CHANGE_REFUSED = "You can't change this sound-off."

/** The refusal of a delete the caller may EDIT but whose neighbourhood holds a cell at a site that is not theirs (R1-B2 / R1-F2).
 *  Shown to someone who already holds the edit right, so it leaks nothing; wording mirrored by FlashToast's
 *  soundoff_delete_other_site key. */
export const SOUNDOFF_DELETE_OTHER_SITE = "This sound-off can't be deleted from here: removing it would also change this guard's records at another site. Ask an admin to delete it."

/** The two rights that need no site / coverage read: admin tier, or the caller's own (not on-behalf) report. */
export function directWriteRight(id: WriteIdentity, row: Pick<WriteRow, 'submitted_by' | 'filed_on_behalf'>): 'admin' | 'own-report' | null {
  if (!id.active) return null
  if (isAdminRole(id.roles)) return 'admin'
  if (row.submitted_by === id.userId && row.filed_on_behalf === false) return 'own-report'
  return null
}

export async function soundoffWriteRight(
  id: WriteIdentity,
  row: WriteRow,
  deps: WriteDeps,
  op: 'edit' | 'delete' = 'edit',
): Promise<SoundoffWriteRight> {
  const direct = directWriteRight(id, row)
  if (direct) return direct
  if (!id.active || !isStaffRoles(id.roles) || !row.detachment_id) return null

  try {
    const own = new Set(id.ownSiteIds)
    if (own.has(row.detachment_id)) {
      const anchor = await deps.anchorOf(row)
      if (!anchor?.anchorDetachmentId || !own.has(anchor.anchorDetachmentId)) return null
      if (op === 'edit') return 'own-site'
      const cells = deps.deleteCells ? await deps.deleteCells(row, anchor) : null
      return cells && cells.every((c) => own.has(c.detachmentId)) ? 'own-site' : null
    }

    // Cover is EDIT only, supervisors only.
    if (op !== 'edit' || !id.roles.includes('supervisor')) return null
    const anchor = await deps.anchorOf(row)
    if (!anchor || anchor.anchorDetachmentId !== row.detachment_id) return null
    return (await deps.covers(row.detachment_id, anchor.workDate)) === true ? 'cover' : null
  } catch {
    return null
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyClient = any

/** The deps an action uses: anchors / neighbourhood from the SERVICE ROLE (it sees every row), coverage from the
 *  caller's SESSION (viewer_covers answers for auth.uid()).
 *  `opts.preloaded` = the guard's neighbourhood the caller loaded ONCE (null = that read failed): the right, the lock cells and
 *  the neighbour check then all judge exactly the snapshot the locked RPC pins; no anchor or neighbourhood is read again (an
 *  End's anchor comes from the snapshot, never a separate resolveAnchor read). */
export function actionWriteDeps(
  session: AnyClient,
  admin: AnyClient,
  opts?: { preloaded: StartEndRow[] | null },
): WriteDeps & Required<Pick<WriteDeps, 'deleteCells'>> & {
  rowsOf: (row: WriteRow) => Promise<StartEndRow[] | null>
  deleteJudgement: (row: WriteRow, anchor: Anchor) => Promise<DeleteJudgement | null>
} {
  // One anchor read per row: the right and the period lock both need it.
  const anchors = new Map<string, Promise<Anchor | null>>()
  // ... and one neighbourhood read per row: a delete's right and its period lock both need it.
  const neighbourhoods = new Map<string, Promise<StartEndRow[] | null>>()
  const deleteCellMemo = new Map<string, Promise<DeleteJudgement | null>>()
  const rowsOf = (row: WriteRow): Promise<StartEndRow[] | null> => {
    if (opts) return Promise.resolve(opts.preloaded)
    const key = `${row.id ?? ''}|${row.guard_id}|${row.submitted_at}`
    let p = neighbourhoods.get(key)
    if (!p) { p = loadGuardStartEndRows(admin, row.guard_id, row.submitted_at); neighbourhoods.set(key, p) }
    return p
  }
  const deleteJudgement = (row: WriteRow, anchor: Anchor) => {
    const key = `${row.id ?? ''}|${row.guard_id}|${row.type}|${row.submitted_at}`
    let p = deleteCellMemo.get(key)
    if (!p) {
      p = (async () => {
        const rows = await rowsOf(row)
        if (!rows) return null
        const target = { id: row.id ?? '', guard_id: row.guard_id, type: row.type, submitted_at: row.submitted_at, detachment_id: row.detachment_id }
        return deleteCellsAndDates(admin, target, anchor, rows)
      })()
      deleteCellMemo.set(key, p)
    }
    return p
  }
  return {
    rowsOf,
    deleteJudgement,
    anchorOf: (row) => {
      const key = `${row.id ?? ''}|${row.guard_id}|${row.type}|${row.submitted_at}`
      let p = anchors.get(key)
      if (!p) { p = opts ? Promise.resolve(anchorFromSnapshot(opts.preloaded, row)) : resolveAnchor(admin, row); anchors.set(key, p) }
      return p
    },
    covers: async (detachmentId, workDate) => {
      const { data, error } = await session.rpc('viewer_covers', { p_detachment_id: detachmentId, p_date: workDate })
      return error ? null : data === true
    },
    deleteCells: async (row, anchor) => (await deleteJudgement(row, anchor))?.cells ?? null,
  }
}

export type CoverageWindow = { detachment_id: string; covering_from: string; covering_until: string }

/** The page's coverage test from ONE viewer_coverage_windows() read (both ends inclusive, ISO dates compare as text). */
export function coversFromWindows(
  windows: readonly CoverageWindow[],
): (detachmentId: string, workDate: string) => Promise<boolean> {
  return async (detachmentId, workDate) => windows.some((w) =>
    w.detachment_id === detachmentId && w.covering_from <= workDate && workDate <= w.covering_until)
}

/** Whether a staff-derived right still holds when the delete or edit is the one `right` allows: which controls a leg shows. */
export function controlsFor(right: SoundoffWriteRight): { edit: boolean; delete: boolean } {
  return { edit: right !== null, delete: right !== null && right !== 'cover' }
}

/** Loads the rights of a batch of rows for the History page: the same rule as the actions, with anchors resolved
 *  authoritatively (service role) only for rows a cheaper rule did not already decide. */
export async function soundoffWriteRights(
  id: WriteIdentity,
  rows: readonly (WriteRow & { id: string })[],
  deps: WriteDeps,
): Promise<Map<string, { edit: SoundoffWriteRight; delete: SoundoffWriteRight }>> {
  // Memoise the anchor per row: edit and delete both ask for it.
  const cache = new Map<string, Promise<Anchor | null>>()
  const memo: WriteDeps = {
    ...deps,
    anchorOf: (row) => {
      const key = (row as { id?: string }).id ?? `${row.guard_id}|${row.submitted_at}`
      let p = cache.get(key)
      if (!p) { p = deps.anchorOf(row); cache.set(key, p) }
      return p
    },
  }
  const entries = await Promise.all(rows.map(async (row) => {
    const edit = await soundoffWriteRight(id, row, memo, 'edit')
    // A page-level delete right never needs the neighbourhood read: an own-site edit right is the page's delete right, and the
    // action re-checks the neighbourhood (a refused delete redirects with the soundoff_delete_other_site flash). Cover never deletes.
    const del = edit === 'cover' ? null : edit
    return [row.id, { edit, delete: del }] as const
  }))
  return new Map(entries)
}
