// lib/sa-payroll/corrections/types.ts
// CLIENT-SAFE types shared by the correction rules, the fix-options table and (later) the
// preview/apply actions and the dialog. No runtime imports of any kind.

export const CORRECTION_KINDS = ['correct_time', 'add_end', 'add_start', 'mark_day_off', 'trash'] as const
export type CorrectionKind = (typeof CORRECTION_KINDS)[number]

/** A row of sa_soundoffs as the correction code sees it (deleted rows INCLUDED). */
export type SoundoffRow = {
  id: string
  sa_id: string
  submitted_at: string
  type: 'start' | 'end' | 'day_off'
  status: 'on_duty' | 'day_off'
  shift: 'DS' | 'NS' | null
  deleted_at: string | null
}

export type CorrectionProposal = {
  saId: string
  soundoffId: string
  kind: CorrectionKind
  /** ISO instant; required for correct_time / add_end / add_start, forbidden for mark_day_off / trash. */
  proposedAt: string | null
  reason: string
}

/** Same two kinds the engine reports in OpenDuty.kind. */
export type OpenKind = 'unpaired_start' | 'orphan_end'

export type RuleCode =
  | 'reason_required' | 'reason_too_long'
  | 'target_missing' | 'wrong_sa' | 'not_open' | 'kind_not_offered' | 'on_duty_now'
  | 'time_required' | 'time_not_allowed' | 'time_in_future' | 'time_unchanged' | 'time_out_of_range'
  | 'end_not_after_start' | 'start_not_before_end' | 'gap_too_long' | 'time_clash'

/**
 * Outcome codes of the server-side preview (Task 8). It is the RuleCode set plus the refusals that
 * need the engine or the database: `still_open` (the fix leaves the target open — e.g. an End placed
 * after a STRAY second Start, which the engine keeps open and flags), `would_worsen` (some affected
 * cell gets more open duties), `settled_window` and `conflict` (stale fingerprint / row changed).
 */
export type PreviewRefusalCode = RuleCode | 'still_open' | 'would_worsen' | 'settled_window' | 'conflict'

/** One choice in the Fix dialog. */
export type FixOption = {
  kind: CorrectionKind
  /** Button / radio label. */
  label: string
  /** The spec's quoted sentence for the "I forgot…" options, with `__` where the time goes; null otherwise. */
  prompt: string | null
  /** The dialog must collect a Manila date + time for this option. */
  needsTime: boolean
}

/** What an Edit may change on one row. `cities` never reaches the duty engine (it cannot move a pairing); it is carried
 *  so one patch object can describe the whole Edit. */
export type SoundoffEditPatch = {
  type?: SoundoffRow['type']
  status?: SoundoffRow['status']
  shift?: SoundoffRow['shift']
  cities?: string[]
}

/**
 * The sound-off WRITES the guards judge (Edit, retag, Trash). Kept apart from CorrectionKind on purpose: these are not
 * correction-request kinds (no reason, no SQL correction row), only changes the duty engine must preview.
 *  - edit: type / status / shift of one live row (the instant never moves).
 *  - retag: two live Starts; the earlier stays a Start, the later becomes an End (tagAsStartEnd).
 *  - trash_many: n live rows moved to Trash.
 */
export type GuardChange =
  | { kind: 'edit'; soundoffId: string; patch: SoundoffEditPatch }
  | { kind: 'retag'; earlierId: string; laterId: string }
  | { kind: 'trash_many'; ids: string[] }
