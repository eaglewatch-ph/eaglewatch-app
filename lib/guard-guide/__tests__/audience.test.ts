import { describe, expect, it } from 'vitest'
import { canReachGuide, guideAudience, guideTitle, previewQuery, resolveGuideAudience } from '../audience'
import { getSections, SECTIONS } from '../guard-guide'

describe('guideAudience', () => {
  it.each([
    [['guard'], 'guard'],
    [['guard', 'supervisor'], 'supervisor'],
    [['supervisor'], 'supervisor'],
    [['sa'], 'supervisor'],
    [['admin'], 'supervisor'],
    [['super_admin'], 'supervisor'],
    [['department_manager'], 'supervisor'],
    [[], 'guard'],
  ] as const)('%j -> %s', (roles, expected) => {
    expect(guideAudience(roles)).toBe(expected)
  })
  it('treats missing roles as a guard', () => {
    expect(guideAudience(null)).toBe('guard')
    expect(guideAudience(undefined)).toBe('guard')
  })
})

describe('guideAudience with a supervisor position (an SIC signed in with only the guard role)', () => {
  it('widens a guard-role viewer to the supervisor view', () => {
    expect(guideAudience(['guard'], true)).toBe('supervisor')
    expect(guideAudience([], true)).toBe('supervisor')
    expect(guideAudience(null, true)).toBe('supervisor')
  })
  it('leaves a guard-role viewer without a supervisor position on the guard view', () => {
    expect(guideAudience(['guard'], false)).toBe('guard')
    expect(guideAudience(['guard'])).toBe('guard')
  })
  it('does not change anyone the roles already make a supervisor', () => {
    expect(guideAudience(['supervisor'], false)).toBe('supervisor')
    expect(guideAudience(['admin'], false)).toBe('supervisor')
  })
})

describe('canReachGuide', () => {
  it.each([
    [['guard'], true, true],
    [['guard'], false, false],
    [['guard', 'supervisor'], true, true],
    [['guard', 'supervisor'], false, false],
    [['sa'], true, true],
    [['sa'], false, false],
    [['admin'], false, true],
    [['super_admin'], true, true],
    [['department_manager'], false, true],
    [[], true, false],
    [[], false, false],
    [['discipline_officer'], true, false],
  ] as const)('%j enabled=%s -> %s', (roles, enabled, expected) => {
    expect(canReachGuide(roles, enabled)).toBe(expected)
  })
  it('refuses missing roles', () => {
    expect(canReachGuide(null, true)).toBe(false)
  })
})

describe('getSections', () => {
  it('guard audience gets no supervisor section', () => {
    const s = getSections('guard')
    expect(s.length).toBeGreaterThan(0)
    expect(s.every((x) => x.audience === 'guard')).toBe(true)
  })
  it('supervisor audience gets every section', () => {
    expect(getSections('supervisor')).toHaveLength(SECTIONS.length)
  })
})

describe('resolveGuideAudience', () => {
  it.each([[['admin']], [['super_admin']], [['department_manager']], [['admin', 'sa', 'supervisor', 'guard']]])(
    'narrows %j to the guard sections on ?audience=guard',
    (roles) => {
      expect(resolveGuideAudience(roles, 'guard')).toEqual({ audience: 'guard', previewGuard: true })
    },
  )
  it('leaves an admin on every section without the param, or with any other value', () => {
    for (const v of [undefined, '', 'supervisor', 'GUARD', ['guard', 'guard']]) {
      expect(resolveGuideAudience(['admin'], v)).toEqual({ audience: 'supervisor', previewGuard: false })
    }
  })
  it.each([[['guard']], [['supervisor', 'guard']], [['sa', 'supervisor', 'guard']], [null]])(
    'ignores the param entirely for non-admin %j',
    (roles) => {
      for (const v of [undefined, 'guard', 'supervisor']) {
        expect(resolveGuideAudience(roles, v)).toEqual({ audience: guideAudience(roles), previewGuard: false })
      }
    },
  )
  it('previewQuery appends only while previewing', () => {
    expect(previewQuery(true)).toBe('?audience=guard')
    expect(previewQuery(false)).toBe('')
  })
})

describe('resolveGuideAudience with a supervisor position', () => {
  it('gives the SIC the supervisor view, and the guard param does nothing for them', () => {
    expect(resolveGuideAudience(['guard'], undefined, true)).toEqual({ audience: 'supervisor', previewGuard: false })
    expect(resolveGuideAudience(['guard'], 'guard', true)).toEqual({ audience: 'supervisor', previewGuard: false })
  })
  it('keeps a plain guard on the guard view, however the param is set', () => {
    expect(resolveGuideAudience(['guard'], undefined, false)).toEqual({ audience: 'guard', previewGuard: false })
    expect(resolveGuideAudience(['guard'], 'supervisor', false)).toEqual({ audience: 'guard', previewGuard: false })
  })
  it('lets an admin still preview as a guard (it only narrows), even with a supervisor position', () => {
    expect(resolveGuideAudience(['admin'], 'guard', true)).toEqual({ audience: 'guard', previewGuard: true })
    expect(resolveGuideAudience(['admin'], undefined, true)).toEqual({ audience: 'supervisor', previewGuard: false })
  })
})

describe('guideTitle', () => {
  it('names the supervisor view "Supervisor & SA Guide" and the guard view "Guard Guide"', () => {
    expect(guideTitle('supervisor')).toBe('Supervisor & SA Guide')
    expect(guideTitle('guard')).toBe('Guard Guide')
  })
  it('follows the resolved audience: admins and supervisors, an SIC by position, but a guard and the admin guard preview get Guard Guide', () => {
    const titleFor = (roles: string[], requested?: string, position = false) => guideTitle(resolveGuideAudience(roles, requested, position).audience)
    expect(titleFor(['admin'])).toBe('Supervisor & SA Guide')
    expect(titleFor(['supervisor'])).toBe('Supervisor & SA Guide')
    expect(titleFor(['sa'])).toBe('Supervisor & SA Guide')
    expect(titleFor(['guard'], undefined, true)).toBe('Supervisor & SA Guide')
    expect(titleFor(['guard'])).toBe('Guard Guide')
    expect(titleFor(['admin'], 'guard')).toBe('Guard Guide')
    expect(titleFor(['guard'], 'supervisor')).toBe('Guard Guide')
  })
})
