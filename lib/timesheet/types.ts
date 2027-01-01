// lib/timesheet/types.ts
//
// The shape of the timesheet reads, written from the SQL that builds them: timesheet__facts, timesheet_read and timesheet_stores
// (supabase/migrations/20270402100100_timesheet_reads.sql) and the tables (20270402100050_timesheet_tables.sql). Types only.
import type { DutyDetachment } from '@/lib/dmc/store-duty-info'
import type { IdofEntry } from '@/types/master-lists'

export type Shift = 'DS' | 'NS'
/** A jsonb numeric. It can arrive as a string ("12.00"): coerce before any arithmetic. */
export type Numeric = number | string
export type OffKind = 'day_off' | 'absent' | 'leave'
export type DayKind = 'worked' | OffKind | 'other_store'
/** How a saved day came about. */
export type How = 'record' | 'rounded' | 'kept' | 'changed' | 'filled' | 'new_record'
export type ReasonCode =
  | 'left_early' | 'came_late' | 'relief_late' | 'wrong_entry' | 'two_stores' | 'no_reliever' | 'store_closed'
  | 'store_request' | 'training' | 'handover' | 'other'
export type KnownBy = 'store_manager' | 'store_logbook' | 'other_guard' | 'visited' | 'other'
/** The answers a saved day can still wait for. */
export type DayNeed = 'over_order' | 'repeat_fill'
export type RequestKind = 'two_stores' | 'over_order' | 'repeat_fill' | 'sent_up'
export type StoreLevel = 'office' | 'head_sa' | 'sa' | 'cover'

/** The app's time record of one guard and date at this store. `status` is dtr_entries.status: present, day_off, absent or leave. */
export type Rec = {
  guard_id: string
  work_date: string
  status: string
  hours_rendered: Numeric | null
  hours_worked: Numeric | null
  shift: Shift | null
  time_in: string | null
  time_out: string | null
  source: string | null
  edited: boolean
}

/** What another store says about a guard on this store's list. A store the viewer may not see: guard, date and kind, the rest null. */
export type Elsewhere = {
  guard_id: string
  work_date: string
  kind: 'worked' | OffKind
  from: 'record' | 'saved' | null
  hours: Numeric | null
  detachment_id: string | null
  client_has_page: boolean | null
}

export type SavedDay = {
  guard_id: string
  work_date: string
  kind: DayKind
  shift: Shift | null
  hours: Numeric | null
  how: How
  reason: ReasonCode | null
  known_by: KnownBy | null
  note: string | null
  needs: DayNeed[]
  version: number
  saved_by: string
  saved_at: string
  seen_record: Rec | null
  seen_elsewhere: Elsewhere[]
  /** What was seen at the save differs from the live record and the other stores' rows. */
  moved: boolean
  /** The worked hours at other stores differ from what was seen; only the yes or no. */
  elsewhere_changed: boolean
}

export type EmptyPost = {
  work_date: string
  shift: Shift
  posts: number
  reason: ReasonCode | null
  note: string | null
  saved_by: string
  saved_at: string
  version: number
}

/** A timesheet_requests row without its batch_id: the ones not yet answered, plus approved over_order and repeat_fill. */
export type OpenRequest = {
  id: string
  /** null: the request is about two stores and the viewer may not see the one that asked. */
  detachment_id: string | null
  half_start: string
  kind: RequestKind
  guard_id: string | null
  work_date: string | null
  shift: Shift | null
  other_detachment_id: string | null
  status: 'open' | 'held' | 'answered'
  with_days: boolean
  reason: ReasonCode | null
  note: string | null
  asked_by: string
  asked_at: string
  answer: string | null
  answered_by: string | null
  answered_at: string | null
  /** An approved over_order: the guards and hours of that date and shift office approved. */
  guards: number | null
  hours: Numeric | null
}

/** The shift lengths an SA gave for a store with no order on file. */
export type NoOrder = { ds: Numeric | null; ns: Numeric | null }

/** Guards and hours per date and shift, as a check keeps them. `h` is null where the order is not known. */
export type Orders = Record<string, { ds: { n: number; h: number | null }; ns: { n: number; h: number | null } }>

export type RosterSpan = { guard_id: string; from_date: string; to_date: string; via: 'assigned' | 'unclear' | 'added' | 'record' | 'saved' }

/** A timesheet_periods row without its key. A covering SA gets status, checked_by and checked_at only. */
export type Period = {
  status: 'open' | 'checked'
  checked_by: string | null
  checked_at: string | null
  sa_employee_id?: string | null
  checked_orders?: Orders | null
  checked_roster?: RosterSpan[] | null
  no_order?: NoOrder | null
  no_order_reason?: string | null
  no_order_by?: string | null
  no_order_at?: string | null
  copied_by?: string | null
  copied_at?: string | null
  copied_print?: string | null
  version?: number
}

export type Silent = { guard_id: string; before: [boolean, boolean]; sounded_now: boolean }

/** The IDOF columns the duty helpers read, and no others. */
export type DutyIdof = Pick<
  IdofEntry,
  | 'post_type' | 'request_type' | 'start_date' | 'end_date' | 'hours_per_day'
  | 'sun_ds_count' | 'mon_ds_count' | 'tue_ds_count' | 'wed_ds_count' | 'thu_ds_count' | 'fri_ds_count' | 'sat_ds_count'
  | 'sun_ns_count' | 'mon_ns_count' | 'tue_ns_count' | 'wed_ns_count' | 'thu_ns_count' | 'fri_ns_count' | 'sat_ns_count'
>

export type StoreFacts = {
  detachment_id: string
  half_start: string
  half_end: string
  store: DutyDetachment & { client_id: string; dar_owns_hours_from: string | null }
  idofs: DutyIdof[]
  /** The dates of the half month the store was served. */
  served: string[]
  roster: RosterSpan[]
  records: Rec[]
  elsewhere: Elsewhere[]
  relief: { guard_id: string; work_date: string; arrived: boolean; reason: string | null }[]
  days: SavedDay[]
  empty_posts: EmptyPost[]
  /** Open or held, here or as the other store of a two_stores one; plus approved over_order and repeat_fill. */
  requests: OpenRequest[]
  period: Period | null
  silent: Silent[]
}

export type StoreRead = {
  detachment_id: string
  level: StoreLevel
  can_write: boolean
  /** null for a covering SA, who writes nothing. */
  stamp: string | null
  facts: StoreFacts
  names: Record<string, string>
  own_guard_ids: string[]
  /** The shift most of a guard's records have, in this and the two half months before. */
  usual_shift: Record<string, Shift>
  /** Slots 1-4 here; slot 5 of any store in the same group is the group's reliever. */
  offers: { guard_id: string | null; name: string; slot: number }[]
  /** Per request not yet answered: may the actor answer it, who can, may the actor take it back. */
  answers: Record<string, { may: boolean; by: 'head_sa' | 'office'; take_back: boolean }>
  /** Guard and date of this store's days whose other half still waits for head office at another store. Missing reads as none. */
  here_waits?: { guard_id: string; work_date: string }[]
  /** The guards added by hand to this store in this half month (timesheet_guards). Missing reads as none. */
  added?: { id: string; guard_id: string; from_date: string; to_date: string }[]
}

/** One entry of a day's history (timesheet_history), newest first. `who` is the person's name. */
export type HistoryRow = {
  at: string
  who: string | null
  action: string
  kind: DayKind | null
  hours: Numeric | null
  shift: Shift | null
  reason: ReasonCode | null
  known_by: KnownBy | null
  note: string | null
}

/** One store of the list (timesheet_stores). Closed stores come too, with `served` false. */
export type StoreRow = {
  id: string
  name: string
  area: string | null
  store_group: number | null
  store_group_name: string | null
  type: 'roving' | 'franchise' | 'company'
  sas: { employee_id: string; name: string | null }[]
  compare: boolean
  level: StoreLevel
  can_write: boolean
  /** The days a covering SA covers; null for a store the viewer holds otherwise. */
  cover_dates: string[] | null
  /** At least one day of the half month was served. */
  served: boolean
  /** null: not checked. */
  checked_at: string | null
}
