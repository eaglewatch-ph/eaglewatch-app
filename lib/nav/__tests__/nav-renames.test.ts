import { describe, expect, it } from 'vitest'
import { NAV_SECTIONS, isGroup, allNavLinks } from '../admin-nav'
import { ADMIN_PAGES } from '@/lib/cmdk/pages'
import { pageMatches } from '@/lib/cmdk/match'
import { sanitizeNavOpenGroups } from '@/lib/settings/nav-open-groups'

const groups = NAV_SECTIONS.flatMap((s) => s.entries).filter(isGroup)

describe('sidebar renames', () => {
  it('"Expiring Files" is now "201 Files Audit" (same URL), still found by the old words in Cmd-K', () => {
    const link = allNavLinks().find((l) => l.href === '/dashboard/admin/deployment/expiring-files')
    expect(link?.label).toBe('201 Files Audit')
    expect(allNavLinks().some((l) => l.label === 'Expiring Files')).toBe(false)
    expect(link?.palette && (link.palette as { keywords?: string[] }).keywords).toContain('expiring files')
    const page = ADMIN_PAGES.find((p) => p.href === '/dashboard/admin/deployment/expiring-files')
    expect(page?.label).toBe('201 Files Audit')
    expect(page?.keywords).toContain('expiring files')
  })

  it('"WIFI QR" is now "Wi-Fi QR code", still found in Cmd-K with and without the hyphen', () => {
    const page = ADMIN_PAGES.find((p) => p.href === '/dashboard/admin/human-resources/wifi-qr')
    expect(page?.label).toBe('Wi-Fi QR code')
    for (const typed of ['wifi', 'WIFI QR', 'wi-fi']) expect(page && pageMatches(page, typed), typed).toBe(true)
  })

  it('a saved open "Maps" group still opens as "Map Tools"', () => {
    expect(sanitizeNavOpenGroups(['Maps'])).toEqual(['Map Tools'])
    expect(sanitizeNavOpenGroups(['Map Tools'])).toEqual(['Map Tools'])
  })

  it('the "Maps" group is now "Map Tools"', () => {
    expect(groups.some((g) => g.label === 'Maps')).toBe(false)
    expect(groups.some((g) => g.label === 'Map Tools')).toBe(true)
  })
})
