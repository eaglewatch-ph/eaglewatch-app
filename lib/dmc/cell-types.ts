// lib/dmc/cell-types.ts
//
// The DMC grid's cell / row / block shapes, shared by the page loaders, the
// pivot table and the DAR-source panels. Client-safe: type-only imports.
import type { DmcPoolGuard } from '@/lib/dmc/guard-pool'
import type { CellSource, DarConflictView, DarBlockInfo } from '@/lib/dmc/dar-source'

// Subset of the soundoff row that the DMC cell card needs. lib/dmc/soundoff-summary.ts builds
// it from guard_soundoffs (+ guard_soundoff_audit + duty_extensions + undertime_reports); the
// Duty Monitor ships it to the card directly, the DTR/DMC grids load it for the clicked cell.
export type SoundoffSummary = {
  id: string
  type: 'start' | 'end' | 'day_off'
  shift: 'DS' | 'NS' | null
  hoursRendered: number | null
  photoUrl: string | null
  // Set when the photo file was deleted by the old orphan cleanup; photo_url is kept.
  photoLostAt?: string | null
  photoLostReason?: string | null
  photoSource: 'camera' | 'picker' | null
  // True when another live sound-off of the same guard carries the same photo
  // (lib/soundoff/photo-reuse.ts). Optional: loaders that don't compute it
  // simply show no badge.
  photoReused?: boolean
  latitude: number | null
  longitude: number | null
  submittedAt: string
  updatedAt: string | null
  // Original submitter (guard, or the SA who manually backfilled). Used
  // both for the always-on "Submitted by" attribution line and for the
  // self-permission branch (caller can mutate their own submission).
  submittedById: string
  submittedByName: string | null
  // Last editor. lastEditedById is for the canMutate self-check; the name
  // drives the display. The "Edited by" line only renders when the editor
  // differs from the submitter (don't show two identical actor lines for
  // a guard who simply re-edited their own row).
  lastEditedById: string | null
  lastEditedByName: string | null
  editReasonCode: string | null
  editReasonDetail: string | null
  prior: { type: 'start' | 'end' | 'day_off' | null; shift: 'DS' | 'NS' | null; hoursRendered: number | null } | null
  extensionDetail: {
    prescribed: number
    actual: number
    // Not sent by the Sound-off pages (never read there); the DMC loader still fills it.
    extensionHours?: number
    // Populated when duty_*_end was configured for this cell's detachment (P1a rule)
    scheduledEndIso?: string | null
    actualOutIso?: string | null
    minutesPastEnd?: number | null
  } | null
  undertimeDetail: { prescribed: number; actual: number; shortageHours?: number } | null
}

export type DmcCellSoundoffIds = { start: string | null; end: string | null; dayOff: string | null }

export type DmcDayCell = {
  entryId: string
  /** The store the cell is at: with the grid's post and `status`, the scope a single Confirm is pinned to (a Day-Off can replace the cell in place). */
  storeId: string | null
  /** The shift's times as shown: a single Confirm is pinned to them too (a later Start re-files the same cell with a new time in). */
  timeIn: string | null
  timeOut: string | null
  hours: number | null
  isExtension: boolean
  status: string
  shift: string | null
  confirmed: boolean
  edited: boolean
  editReasonCode: string | null
  editReasonDetail: string | null
  // Display name + timestamp for the most recent manual edit. Surfaced in the
  // hover tooltip (replaces the generic "Manually edited by SA" string).
  editedByName: string | null
  editedAt: string | null
  /** dtr_entries.updated_at as epoch microseconds (dtrRowRevision; null when unset): the revision a single Confirm is pinned to; moves on every write, even one that restores the shown values. */
  rev: number | null
  // Same shape for the confirmation actor — surfaced in tooltip alongside the
  // green corner badge.
  confirmedByName: string | null
  confirmedAt: string | null
  flagType: string | null
  // Ids of the underlying guard sound-off submissions for this (guard, work_date). When any of
  // these exist, the cell click opens SoundoffCellCard instead of the EditCellModal — the SA
  // reviews/edits what the guard actually submitted. Ids only: the details (~70% of the RSC
  // payload when shipped for every cell) are loaded for the clicked cell by
  // lib/dmc/soundoff-summary-action.ts.
  soundoffIds: DmcCellSoundoffIds
  /** Where the cell's hours came from (DAR / sound-off / hand-corrected / other). */
  source: CellSource
  /** Set when a DAR-owned cell disagrees with the guard's sound-offs (or has 2+ DAR claims). */
  darConflict: DarConflictView | null
  /** A no-post Day-Off shown under its guard's home-store site (lib/dmc/home-store-dayoffs.ts): the cell has no post, so the grid never opens or edits it. Absent otherwise. */
  readOnly?: true
  /** Supervisors portal only: a DAR cell with more time on duty than is counted (lib/dmc/clean-cell.ts), so it is not "clean". Absent otherwise. */
  hasUncountedTime?: true
} | null

/** One site's `dmc_documents` status for the period; no document = no status (and no chip). */
export type DmcSiteStatus = { state: 'signed'; method: string | null } | { state: 'unsigned' } | { state: 'unavailable' }

/** Why a rostered guard's date is empty here: `off` = not on the site's submitted DAR, `elsewhere` = a duty record at another site. */
export type DmcBlankDay = 'off' | 'elsewhere'

export type DmcGuardRow = {
  guardId: string
  guardName: string
  days: Record<string, DmcDayCell>
  totalHours: number
  manuallyAdded?: boolean
  dmcAddedGuardId?: string
  /** Supervisors portal only: listed because the guard is rostered at the site, with no record and not added by hand. */
  rosterOnly?: true
  /** Supervisors portal only, by date, for rostered guards. An empty date not listed here is not recorded ("x"). */
  blankDays?: Record<string, DmcBlankDay>
}

/** Why a DAR-owned date is not judged short: its DAR is not submitted, or it could not be checked. */
export type DmcDarHold = 'unsubmitted' | 'unchecked'

export type DmcDetachmentBlock = {
  detachmentId: string
  detachmentName: string
  guards: DmcGuardRow[]
  totalHours: number
  authByDate: Record<string, { ds: number; ns: number }>
  primarySa: string | null
  clientGuardPool?: DmcPoolGuard[]
  /** "Group 22 · Iloilo" chip text (extra E2); absent on pages that do not carry store groups. */
  groupLabel?: string | null
  /** DAR-ownership summary for the range; null/absent when no date in range is DAR-owned. */
  dar?: DarBlockInfo | null
  /**
   * A closed store's inclusive last day served (detachments.end_date). Days after it are muted: no "no entry" placeholder, no
   * authorization figure, nothing to add. Absent / null = an active store. Cells that already hold an entry still render.
   */
  closedAfter?: string | null
  /**
   * Supervisors portal only: what the "Filled DS / NS" rows need beside `authByDate`. `finished` says per date whether that shift has ended
   * (decided on the server); a site with no authorization on record at all shows the present count only. `darHold` lists the finished
   * dates whose shortage cannot be judged yet (decided on the server).
   */
  filled?: { hasAuthorization: boolean; finished: Record<string, { ds: boolean; ns: boolean }>; darHold?: Record<string, DmcDarHold> }
  /** Supervisors portal only: the signed chip in the site's header row. */
  dmcStatus?: DmcSiteStatus
  /** Supervisors portal only: the dates shown are exactly one payroll period of the site's own batch, so a draft DMC can be printed. */
  draftPrintable?: boolean
  /**
   * The store's duty window per shift with a post ("7AM-7PM"; null = no post on that shift), shown beside the name. McDonald's DTR page
   * only (opt-in, like `dtrCompliance` on the table); absent elsewhere. Built by lib/dmc/store-duty-info.ts.
   */
  shiftTimes?: { ds: string | null; ns: string | null }
}

/** One shift's duty on a date for the "Store & compliance" section: the window label, its hours and the authorised headcount. */
export type DtrCellDutyShift = { range: string; hours: number; count: number }

export type DtrCellUir = {
  /**
   * lacking       fewer UIRs than the Non-Compliance page's rule asks (v_uir_deviations 'lacking')
   * ok            UIRs are required for the day and none is lacking
   * not_required  the store's client does not require UIRs on this date
   * none_owed     UIRs are required here but this guard has no counted duty day (no start recorded, or the count read returns no row
   *               for it), so nothing is owed
   */
  state: 'lacking' | 'ok' | 'not_required' | 'none_owed'
  /** UIRs filed for the guard's duty day: at any site when the day counts (dtr_cell_uirs), else the listed ones. */
  filed: number
  /** How many `filed` has beyond the viewer's own list: filed at another site, or listed there under another duty day. */
  elsewhere: number
  /** The UIRs the viewer may read: id (detail page `/dashboard/reports/securityassistant/uir/<id>`), reference and review status. */
  uirs: { id: string; ref: string | null; status: string }[]
}

/** The lazy "Store & compliance" payload of one clicked DTR cell (lib/dmc/cell-compliance-action.ts). Plain data only. */
export type DtrCellCompliance = {
  duty: { ds: DtrCellDutyShift | null; ns: DtrCellDutyShift | null; manhoursText: string | null }
  /** The guard's own shift from the DTR entry, highlighted in the duty hours; null when unknown. */
  ownShift: 'DS' | 'NS' | null
  violations: { kind: string; text: string }[]
  /** The guard's shift has a post but the store never saved its shift times: Late start is not checked (shown as a neutral line, not a violation). */
  lateStartUnchecked: boolean
  uir: DtrCellUir
}
