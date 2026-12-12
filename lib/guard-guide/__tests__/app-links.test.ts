import { describe, expect, it } from 'vitest'
import { appLinkFallback, appLinkTag, canSeeAppLink, type GuideViewer } from '../app-links'

const v = (roles: string[], previewGuard = false): GuideViewer => ({ roles, previewGuard })

describe('canSeeAppLink: a link shows only when its destination opens', () => {
  it('guard links: guards and the admin tier, nobody else', () => {
    expect(canSeeAppLink('guard', v(['guard']))).toBe(true)
    expect(canSeeAppLink('guard', v(['admin']))).toBe(true)
    expect(canSeeAppLink('guard', v(['super_admin']))).toBe(true)
    expect(canSeeAppLink('guard', v(['supervisor']))).toBe(false)
    expect(canSeeAppLink('guard', v([]))).toBe(false)
  })

  it('supervisor links: supervisors, SAs (who hold supervisor) and the admin tier', () => {
    expect(canSeeAppLink('supervisor', v(['guard', 'supervisor']))).toBe(true)
    expect(canSeeAppLink('supervisor', v(['guard', 'supervisor', 'sa']))).toBe(true)
    expect(canSeeAppLink('supervisor', v(['admin']))).toBe(true)
  })

  it('supervisor links are hidden from a plain guard', () => {
    expect(canSeeAppLink('supervisor', v(['guard']))).toBe(false)
    expect(canSeeAppLink('supervisor', v([]))).toBe(false)
  })

  it('an admin previewing as a guard sees what a guard sees: guard links yes, supervisor links no', () => {
    expect(canSeeAppLink('supervisor', v(['admin'], true))).toBe(false)
    expect(canSeeAppLink('guard', v(['admin'], true))).toBe(true)
  })

  it('no viewer fails closed', () => {
    expect(canSeeAppLink('guard', undefined)).toBe(false)
    expect(canSeeAppLink('supervisor', undefined)).toBe(false)
  })
})

describe('appLinkTag: who the link is for', () => {
  it('supervisor links always say Supervisors', () => {
    expect(appLinkTag('supervisor', v(['supervisor']))).toBe('Supervisors')
    expect(appLinkTag('supervisor', v(['admin']))).toBe('Supervisors')
  })

  it('guard links say Guards only to a viewer who is not a guard (the admin tier)', () => {
    expect(appLinkTag('guard', v(['guard']))).toBeNull()
    expect(appLinkTag('guard', v(['guard', 'supervisor']))).toBeNull()
    expect(appLinkTag('guard', v(['admin']))).toBe('Guards')
    expect(appLinkTag('guard', v(['admin'], true))).toBe('Guards')
    expect(appLinkTag('guard', undefined)).toBe('Guards')
  })
})

describe('appLinkFallback: a hint in place of a hidden supervisor link, for a guard-role SIC only', () => {
  const sic = (extra: Partial<GuideViewer> = {}): GuideViewer => ({ roles: ['guard'], previewGuard: false, supervisorPosition: true, ...extra })

  it('a guard-role viewer with a supervisor position gets the hint', () => {
    expect(appLinkFallback('supervisor', sic())).toBe(true)
  })

  it('nobody else does: plain guard, supervisor, admin, admin previewing as a guard, no viewer', () => {
    expect(appLinkFallback('supervisor', v(['guard']))).toBe(false)
    expect(appLinkFallback('supervisor', sic({ supervisorPosition: false }))).toBe(false)
    expect(appLinkFallback('supervisor', sic({ roles: ['guard', 'supervisor'] }))).toBe(false)
    expect(appLinkFallback('supervisor', sic({ roles: ['admin'] }))).toBe(false)
    expect(appLinkFallback('supervisor', sic({ roles: ['admin'], previewGuard: true }))).toBe(false)
    expect(appLinkFallback('supervisor', undefined)).toBe(false)
  })

  it('guard links never get a hint', () => {
    expect(appLinkFallback('guard', sic({ roles: [] }))).toBe(false)
    expect(appLinkFallback('guard', undefined)).toBe(false)
  })
})
