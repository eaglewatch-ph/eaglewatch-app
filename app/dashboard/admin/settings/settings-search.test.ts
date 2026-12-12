import { describe, it, expect } from 'vitest'
import { filterSettingsTabs } from './settings-search'
import { SETTINGS_IN_PAGE_TABS } from './tabs'

const allIds = SETTINGS_IN_PAGE_TABS.map((t) => t.id)

describe('filterSettingsTabs', () => {
  it('returns all tab ids for an empty/whitespace query', () => {
    expect(filterSettingsTabs('')).toEqual(allIds)
    expect(filterSettingsTabs('   ')).toEqual(allIds)
  })
  it('matches by visible label (case-insensitive)', () => {
    expect(filterSettingsTabs('messaging')).toEqual(['notifications'])
    expect(filterSettingsTabs('LINK')).toEqual(['link-sharing'])
  })
  it('matches by keyword that is not in the label', () => {
    expect(filterSettingsTabs('sms')).toEqual(['notifications'])
    expect(filterSettingsTabs('viber')).toEqual(['notifications'])
    expect(filterSettingsTabs('promotion')).toEqual(['documents'])
    expect(filterSettingsTabs('allowance')).toEqual(['documents'])
    expect(filterSettingsTabs('inspection')).toEqual(['link-sharing'])
    expect(filterSettingsTabs('signature')).toEqual(['assignment-order'])
    expect(filterSettingsTabs('proposal')).toEqual(['assignment-order'])
  })
  it('returns [] when nothing matches', () => {
    expect(filterSettingsTabs('zzzz-no-match')).toEqual([])
  })
})
