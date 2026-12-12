import { describe, it, expect } from 'vitest'
import {
  UIR_SECTIONS, NAMED_UIR_CLIENT_NAMES, uirScopeSubtitle, type UirSectionKey,
} from './sections'

describe('UIR_SECTIONS', () => {
  it('keys every section by its own key', () => {
    for (const [key, section] of Object.entries(UIR_SECTIONS)) {
      expect(section.key).toBe(key as UirSectionKey)
    }
  })

  it('gives every section a distinct base path', () => {
    const paths = Object.values(UIR_SECTIONS).map((s) => s.basePath)
    expect(new Set(paths).size).toBe(paths.length)
  })

  it("keeps McDonald's on the bare /uir path", () => {
    // Every existing UIR deep link (share links, emails, /uir/<id>) points here.
    expect(UIR_SECTIONS.mcdonalds.basePath).toBe('/dashboard/reports/securityassistant/uir')
  })

  it('has exactly one catch-all section', () => {
    const catchAlls = Object.values(UIR_SECTIONS).filter((s) => s.clientName === null)
    expect(catchAlls).toHaveLength(1)
    expect(catchAlls[0].key).toBe('other')
  })
})

describe('NAMED_UIR_CLIENT_NAMES', () => {
  it('lists every sectioned client and excludes the catch-all', () => {
    expect(NAMED_UIR_CLIENT_NAMES).toEqual(['McDonalds', 'Planet Sports'])
  })

  it('stays in step with UIR_SECTIONS', () => {
    // The catch-all scopes by EXCLUDING these names, so a new client section
    // that never reaches this list would show up in both places at once.
    const fromSections = Object.values(UIR_SECTIONS)
      .map((s) => s.clientName)
      .filter((n): n is string => n !== null)
    expect(NAMED_UIR_CLIENT_NAMES).toEqual(fromSections)
  })
})

describe('uirScopeSubtitle', () => {
  it('names the client for an admin on a single-client section', () => {
    expect(uirScopeSubtitle(UIR_SECTIONS.mcdonalds, true, 141))
      .toBe("All McDonald's stores.")
  })

  it('counts the assigned stores for an SA on a single-client section', () => {
    expect(uirScopeSubtitle(UIR_SECTIONS['planet-sports'], false, 3))
      .toBe('3 Planet Sports stores assigned to you.')
  })

  it('singularises one store', () => {
    expect(uirScopeSubtitle(UIR_SECTIONS['planet-sports'], false, 1))
      .toBe('1 Planet Sports store assigned to you.')
  })

  it('does not say "All Other Clients stores" for the catch-all', () => {
    const line = uirScopeSubtitle(UIR_SECTIONS.other, true, 7)
    expect(line).toBe('Every client without its own UIR section.')
    expect(line).not.toContain('Other Clients stores')
  })

  it('drops the label from the catch-all SA line', () => {
    expect(uirScopeSubtitle(UIR_SECTIONS.other, false, 2))
      .toBe('2 stores assigned to you, across clients with no UIR section.')
  })
})
