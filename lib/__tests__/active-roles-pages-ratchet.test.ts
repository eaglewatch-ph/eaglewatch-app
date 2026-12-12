import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

// Part of #2093 (the rest of its ~100 direct `profiles.roles` reads stay open). A deactivated / pending account keeps its stored roles
// and middleware skips its status check while the profile cookie is warm, so these role-gated pages read roles through
// getMyActiveRoles() (activeRoles in lib/auth.ts), never straight from `profiles`. The main ratchet (profile-roles-ratchet.test.ts)
// deliberately does not cover a direct `from('profiles').select('roles')`; this one pins the pages already moved.
const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..')
const PAGES = [
  'app/dashboard/employees/[id]/consecutive-duty/page.tsx',
  'app/dashboard/employees/[id]/deviations/page.tsx',
  'app/dashboard/reports/guard/soundoff/[id]/page.tsx',
  'app/dashboard/reports/securityassistant/mcdonalds/soundoff/page.tsx',
  'app/dashboard/reports/securityassistant/planet-sports/soundoff/page.tsx',
  'app/dashboard/reports/securityassistant/mcdonalds/manhour-deviation/page.tsx',
  'app/dashboard/reports/securityassistant/planet-sports/manhour-deviation/page.tsx',
  'app/dashboard/reports/securityassistant/mcdonalds/exam-summary/page.tsx',
  'app/dashboard/reports/securityassistant/mcdonalds/exam-summary/export/route.ts',
]

describe('role-gated pages read ACTIVE roles only', () => {
  it.each(PAGES)('%s', (rel) => {
    const src = readFileSync(join(ROOT, rel), 'utf8')
    expect(src).toMatch(/getMyActiveRoles\(\)/)
    expect(src).not.toMatch(/from\('profiles'\)\s*\.select\('roles/)
  })
})
