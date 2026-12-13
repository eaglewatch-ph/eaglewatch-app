import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import { REQUEST_TYPE_LABEL, type RequestType } from '@/lib/guard-requests/types'

const PRIORITY: Record<string, number> = {
  flagged: 0,
  needs_review: 1,
  pending: 2,
}

export function sortRecentActivity<T extends { status: string; date: string }>(items: T[]): T[] {
  return [...items].sort((a, b) => {
    const pa = PRIORITY[a.status] ?? 10
    const pb = PRIORITY[b.status] ?? 10
    if (pa !== pb) return pa - pb
    return b.date.localeCompare(a.date)
  })
}

// A raw key as readable words when no canonical label exists ("some_new_key" -> "Some new key"), never "undefined".
function readableKey(key: string): string {
  const words = key.replace(/_/g, ' ').trim()
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : '—'
}

/** Plain name of a movement key (`request_back_to_duty` -> "Request Back to Duty"). */
export function movementActivityLabel(key: string | null | undefined): string {
  if (!key) return '—'
  return Object.hasOwn(MOVEMENT_LABEL, key) ? MOVEMENT_LABEL[key] : readableKey(key)
}

/** Plain name of a guard-request key (`vacation_leave` -> "Vacation Leave"). */
export function requestActivityLabel(key: string | null | undefined): string {
  if (!key) return '—'
  return Object.hasOwn(REQUEST_TYPE_LABEL, key) ? REQUEST_TYPE_LABEL[key as RequestType] : readableKey(key)
}
