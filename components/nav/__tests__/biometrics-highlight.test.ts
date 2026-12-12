import { describe, it, expect } from 'vitest'
import { NAV_SECTIONS, allNavLinks, isGroup } from '@/lib/nav/admin-nav'

// Crosscheck Trends is the Trends tab of Biometrics Audit, so every sidebar row
// that opens Biometrics Audit (the Manhour item; the Discipline group no longer repeats it)
// must stay lit on it — NavItem reads matchPrefixes for that.
describe('Biometrics Audit sidebar rows', () => {
  const rows = allNavLinks().filter((l) => l.href === '/dashboard/admin/manhour/biometrics' && !l.paletteOnly)

  it('is listed once, in the Manhour group (not duplicated under Discipline)', () => {
    expect(rows.length).toBe(1)
    const discipline = NAV_SECTIONS.flatMap((s) => s.entries).find((e) => isGroup(e) && e.label === 'Discipline')
    expect(discipline && isGroup(discipline) && discipline.items.some((i) => i.href === '/dashboard/admin/manhour/biometrics')).toBe(false)
    expect(rows[0].palette).not.toBe(false)
  })

  it('every row highlights on the Trends tab', () => {
    for (const row of rows) {
      expect(row.matchPrefixes).toContain('/dashboard/admin/manhour/crosscheck-trends')
    }
  })
})
