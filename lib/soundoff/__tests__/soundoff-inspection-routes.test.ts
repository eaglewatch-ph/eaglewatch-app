// lib/soundoff/__tests__/soundoff-inspection-routes.test.ts
import { describe, it, expect } from 'vitest'
import {
  SOUNDOFF_PATH,
  INSPECTION_LIST_PATH,
  INSPECTION_DETAIL_BASE,
  SOUNDOFF_TABS,
  activeSoundoffTab,
  canOpenSoundoffInspection,
} from '../soundoff-inspection-routes'

describe('SOUNDOFF_TABS', () => {
  it('is Sound-off, McDonald\'s, Planet Sports, Other Detachments — in that order, no Planet Sports detachment tab', () => {
    expect(SOUNDOFF_TABS.map((t) => t.label)).toEqual(['Sound-off', "McDonald's Inspection", 'Planet Sports Inspection', 'Other Detachments Inspection'])
    expect(SOUNDOFF_TABS.map((t) => t.href)).toEqual([SOUNDOFF_PATH, INSPECTION_LIST_PATH.mcdo, INSPECTION_LIST_PATH.planet_sports, INSPECTION_LIST_PATH.other_det])
  })
  it('lists live under the sound-off page; details stay at the old client addresses', () => {
    const { other_det, ...underSoundoff } = INSPECTION_LIST_PATH
    for (const p of Object.values(underSoundoff)) expect(p.startsWith(SOUNDOFF_PATH + '/inspection/')).toBe(true)
    // Other Detachments keeps its original address (detail/new/share/offline/payroll links point at it)
    expect(other_det).toBe('/dashboard/reports/securityassistant/inspection/det')
    for (const p of Object.values(INSPECTION_DETAIL_BASE)) expect(p.startsWith(SOUNDOFF_PATH)).toBe(false)
  })
})

describe('activeSoundoffTab', () => {
  it.each([
    [SOUNDOFF_PATH, 'soundoff'],
    [INSPECTION_LIST_PATH.mcdo, 'mcdo'],
    [INSPECTION_LIST_PATH.planet_sports, 'planet_sports'],
    // the tabless detachment list keeps Planet Sports lit
    [INSPECTION_LIST_PATH.planet_sports_det, 'planet_sports'],
    [INSPECTION_LIST_PATH.other_det, 'other_det'],
  ] as const)('%s → %s', (p, key) => {
    expect(activeSoundoffTab(p)).toBe(key)
  })
  it.each([
    `${SOUNDOFF_PATH}/new`,
    `${SOUNDOFF_PATH}/0b6f0c1e-0000-4000-8000-000000000000`,
    `${SOUNDOFF_PATH}/inspection`,
    `${INSPECTION_LIST_PATH.mcdo}/extra`,
    `${INSPECTION_LIST_PATH.planet_sports}-x`,
    `${INSPECTION_DETAIL_BASE.mcdo}/abc`,
    `${INSPECTION_LIST_PATH.other_det}/new`,
    `${INSPECTION_LIST_PATH.other_det}/0b6f0c1e-0000-4000-8000-000000000000`,
    '/dashboard',
  ])('%s → null', (p) => {
    expect(activeSoundoffTab(p)).toBeNull()
  })
})

describe('canOpenSoundoffInspection', () => {
  it.each([
    [['sa'], true],
    [['admin'], true],
    [['super_admin'], true],
    [['department_manager'], true],
    [['sa', 'guard'], true],
    [['supervisor'], false],
    [['guard'], false],
    [[], false],
    [null, false],
    [undefined, false],
  ] as const)('%j → %s', (roles, ok) => {
    expect(canOpenSoundoffInspection(roles as readonly string[] | null | undefined)).toBe(ok)
  })
})
