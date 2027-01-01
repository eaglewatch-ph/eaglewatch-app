// lib/timesheet/config.ts
//
// Every setting of the timesheet page lives here, so a second client is a change to this file and not to the rules. Pure: safe on the client.
import type { KnownBy, ReasonCode } from './types'

/** Hours up to this far above the ordered length are offered rounded down; a clock this far short of the record's hours is a warning. */
export const ROUND_MINUTES = 30

/** A duty is over (and a day with nothing reads "?") this long after its shift ends. */
export const END_GRACE_MINUTES = 120

/** The guard-shift lengths the client orders, shortest first. */
export const ORDER_LENGTHS = [10, 12] as const

/** Hours a person can type: half-hour steps. */
export const HOUR_STEP = 0.5
export const MIN_HOURS = 0.5
export const MAX_HOURS = 24

/** The sheet's columns for one day, in its own order. */
export const SHEET_COLUMNS = ['hours', 'uir', 'remarks'] as const

export const REASON_LABELS: Record<ReasonCode, string> = {
  left_early: 'Left early',
  came_late: 'Came late',
  relief_late: 'The reliever was late',
  wrong_entry: 'The record was typed wrong',
  two_stores: 'On record at two stores',
  no_reliever: 'No reliever',
  store_closed: 'The store was closed',
  store_request: 'The store asked for it',
  training: 'Training',
  handover: 'Handover',
  other: 'Other (write it down)',
}

export const KNOWN_BY_LABELS: Record<KnownBy, string> = {
  store_manager: 'The store manager confirmed it',
  store_logbook: 'Store logbook or photo',
  other_guard: 'The guard before or after confirmed it',
  visited: 'I was at the store',
  other: 'Other (write it down)',
}
