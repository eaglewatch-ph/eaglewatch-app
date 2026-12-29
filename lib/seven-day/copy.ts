// Browser clipboard helpers for the 7th-day duty report: plain text only (no email mode). Throws on failure so the caller can toast.
// The origin is read in the click handler, never at render; the bulk header's date comes from the server (`todayPht`), never the client clock.
'use client'

import { formatSevenDayBulkCopy, formatSevenDayCopy, type SevenDayCopyItem } from './format-copy'
import type { SevenDayGroup } from './types'

export function sevenDayOrigin(): string {
  return typeof window !== 'undefined' && window.location?.origin ? window.location.origin : ''
}

export async function copySevenDay(group: SevenDayGroup, selectedDayIds: readonly string[]): Promise<void> {
  await navigator.clipboard.writeText(formatSevenDayCopy(group, selectedDayIds, sevenDayOrigin()))
}

export async function copySevenDayBulk(items: readonly SevenDayCopyItem[], todayPht: string): Promise<void> {
  await navigator.clipboard.writeText(formatSevenDayBulkCopy(items, sevenDayOrigin(), todayPht))
}
