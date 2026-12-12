import { describe, expect, it } from 'vitest'
import { SUPERVISOR_FILABLE_MOVEMENT_TYPES } from '../available-types'
import { QUICK_FILE_PARAM, parseQuickFileDeepLink, quickFileHref, type QuickFileDeepLinkKey } from '../deep-link'

const KEYS: QuickFileDeepLinkKey[] = ['vacation_leave', 'swap_day_off', 'on_sick_leave', 'on_emergency_leave', 'request_back_to_duty']

describe('quick-file deep link', () => {
  it.each(KEYS)('%s round-trips through its href', (key) => {
    const href = quickFileHref(key)
    expect(href.startsWith('/dashboard/supervisors-portal/movements-requests?')).toBe(true)
    const value = new URL(href, 'http://x').searchParams.get(QUICK_FILE_PARAM)
    expect(value).toBe(key)
    expect(parseQuickFileDeepLink(value)).not.toBeNull()
  })

  it('maps VL and day-off swap to requests and the rest to movements', () => {
    expect(parseQuickFileDeepLink('vacation_leave')).toEqual({ kind: 'request', requestType: 'vacation_leave' })
    expect(parseQuickFileDeepLink('swap_day_off')).toEqual({ kind: 'request', requestType: 'swap_day_off' })
    expect(parseQuickFileDeepLink('on_sick_leave')).toEqual({ kind: 'movement', prefillType: 'on_sick_leave' })
    expect(parseQuickFileDeepLink('on_emergency_leave')).toEqual({ kind: 'movement', prefillType: 'on_emergency_leave' })
    expect(parseQuickFileDeepLink('request_back_to_duty')).toEqual({ kind: 'movement', prefillType: 'request_back_to_duty' })
  })

  it.each([null, undefined, '', 'nope', 'resigned', 'on_vacation_leave', '__proto__', 'constructor', 'toString'])(
    'rejects %j',
    (value) => {
      expect(parseQuickFileDeepLink(value)).toBeNull()
    },
  )

  it('every movement key is something a supervisor may file directly', () => {
    for (const key of KEYS) {
      const link = parseQuickFileDeepLink(key)!
      if (link.kind === 'movement') expect(SUPERVISOR_FILABLE_MOVEMENT_TYPES.has(link.prefillType)).toBe(true)
    }
  })
})
