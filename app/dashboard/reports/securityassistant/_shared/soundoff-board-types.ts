// What the Sound-off board gets on top of buildSoundoffPageData: small batched reads, one per page load, never one per guard.
// Types and the one rule both sides need, so the server loader (soundoff-board-extras.ts) and the client board share one contract.
import type { ShiftStatus } from '@/lib/soundoff/shift-board'

/** A shift that needs action offers "File for a guard" unless it reads one of these: a guard is not missing there (No End has its own button). */
export const NO_FILE_FOR: readonly ShiftStatus[] = ['no_end', 'ended_time_unknown']

/** One guard's incident reports (UIR) on one duty date. Counted once per guard and date, at ANY store. */
export type UirMark = {
  /** The Start's Manila date: the date its reports count on. A 12:15 AM Start sits on the night before on the board, but counts here on its own date. */
  date: string
  /** null = could not be checked (failed read, or the day is not counted). Never show null as "No UIR". */
  count: number | null
  needed: number
  /** Whether this store owed reports on `date`; null = could not be checked. Only `true` may ever warn. */
  owed: boolean | null
}

export type CallGuard = {
  /** '' = the post is not linked to an employee record (nothing to open). */
  guardId: string
  name: string
  phone: string
  /** He worked this same shift here most recently: listed first. */
  lastWorkedThisShift: boolean
}

export type BoardExtras = {
  /** Keyed by the duty's `startId`, or its `endId` when no Start is known. */
  uirMarks: Record<string, UirMark>
  /** Reports filed at the store during the shift by guards who have no duty line there. Keyed by store id; a store without any is left out. */
  otherReports: Record<string, { DS: number; NS: number; LAST?: number }>
  /** Guards on day 5 or 6 in a row, by guard id. */
  streaks: Record<string, number>
  /** Guards to call for a shift reading No Start, keyed `${storeId}:${'DS' | 'NS' | 'LAST'}` (LAST = last night). Only guards with a number. */
  callGuards: Record<string, CallGuard[]>
  /** The store's own posts linked to an employee, in post order, by store id: for "File for a guard", on every date. No phone. */
  assignedGuards?: Record<string, { guardId: string; name: string }[]>
  /** The group reliever by the group's first store on the page (the Manpower rule): null = vacant; no key = not read, or the
   *  store that holds the post is not on the page. Today only. */
  relievers?: Record<string, string | null>
  /** A non-admin's own sites whose payroll period is open, for the viewed date and the night before: where a filed Start or End is accepted. */
  openToFile?: { day: string[]; lastNight: string[] }
}

export type GuardUirDay = {
  date: string
  /** Reports counted that duty date, any store; null = not counted or could not be checked. */
  count: number | null
  /** 'duty' = a counted duty day; 'off' = a FILED day off and no duty; 'none' = nothing on record at the viewer's stores (never "absent" or "off"). */
  kind: 'duty' | 'off' | 'none'
  owed: boolean | null
  short: boolean
}

export type GuardUirMonth = {
  /** YYYY-MM */
  month: string
  days: GuardUirDay[]
  /** Newest report the viewer may read. */
  lastUir: { id: string; ref: string | null; date: string; storeName: string | null } | null
}
