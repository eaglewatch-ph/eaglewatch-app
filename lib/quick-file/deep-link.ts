// lib/quick-file/deep-link.ts
//
// `/dashboard/supervisors-portal/movements-requests?file=<key>` opens the QuickFile modal on load, so the Guard
// Guide can send a supervisor straight to the right form. Pure. An ALLOW-LIST of five keys: anything else is null,
// so a crafted `?file=` can never reach a movement type a supervisor may not file.
import type { RequestType } from '@/lib/guard-requests/types'

export const QUICK_FILE_PARAM = 'file'

const BASE_PATH = '/dashboard/supervisors-portal/movements-requests'

export type QuickFileDeepLinkKey =
  | 'vacation_leave'
  | 'swap_day_off'
  | 'on_sick_leave'
  | 'on_emergency_leave'
  | 'request_back_to_duty'

export type QuickFileDeepLink =
  | { kind: 'request'; requestType: Extract<RequestType, 'vacation_leave' | 'swap_day_off'> }
  | { kind: 'movement'; prefillType: 'on_sick_leave' | 'on_emergency_leave' | 'request_back_to_duty' }

const LINKS: Readonly<Record<QuickFileDeepLinkKey, QuickFileDeepLink>> = {
  vacation_leave: { kind: 'request', requestType: 'vacation_leave' },
  swap_day_off: { kind: 'request', requestType: 'swap_day_off' },
  on_sick_leave: { kind: 'movement', prefillType: 'on_sick_leave' },
  on_emergency_leave: { kind: 'movement', prefillType: 'on_emergency_leave' },
  request_back_to_duty: { kind: 'movement', prefillType: 'request_back_to_duty' },
}

/** The deep link for a `?file=` value, or null when it is not one of the allowed keys. */
export function parseQuickFileDeepLink(value: string | null | undefined): QuickFileDeepLink | null {
  if (!value || !Object.prototype.hasOwnProperty.call(LINKS, value)) return null
  return LINKS[value as QuickFileDeepLinkKey]
}

/** The Movements & Requests URL that opens the given form. */
export function quickFileHref(key: QuickFileDeepLinkKey): string {
  return `${BASE_PATH}?${QUICK_FILE_PARAM}=${key}`
}
