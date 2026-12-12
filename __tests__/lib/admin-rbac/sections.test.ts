import { describe, it, expect } from 'vitest'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  ADMIN_SECTIONS, ADMIN_CLASSIFICATIONS, ASSIGNABLE_DEPARTMENTS, sectionKeyForPath,
} from '@/lib/admin-rbac/sections'

describe('sections registry', () => {
  it('has 15 sections: 10 NavGroups (incl. materials, master-lists) + the manhour-dmc and manhour sub-sections + website-leads + training + post-inspections', () => {
    expect(ADMIN_SECTIONS).toHaveLength(15)
    const keys = ADMIN_SECTIONS.map((s) => s.key)
    expect(keys).toEqual([
      'human-resources',
      'clients',
      'master-lists',
      'website-leads',
      'deployment',
      'materials',
      'discipline',
      'manhour-dmc',
      'manhour',
      'reports-sa',
      'reports-guard',
      'reports-supervisor',
      'reports-admin',
      'post-inspections',
      'training',
    ])
  })

  it('has exactly 11 classifications in the full taxonomy (incl. hr, medical)', () => {
    expect(ADMIN_CLASSIFICATIONS).toHaveLength(11)
    expect(ADMIN_CLASSIFICATIONS).toContain('deployment')
    expect(ADMIN_CLASSIFICATIONS).toContain('discipline')
    expect(ADMIN_CLASSIFICATIONS).toContain('manhour')
    expect(ADMIN_CLASSIFICATIONS).toContain('accounting')
    expect(ADMIN_CLASSIFICATIONS).toContain('materials')
    expect(ADMIN_CLASSIFICATIONS).toContain('operations')
    expect(ADMIN_CLASSIFICATIONS).toContain('medical')
    expect(ADMIN_CLASSIFICATIONS).toContain('hr')
    // sa / supervisor / website-leads stay in the taxonomy because they TAG
    // dashboard cards/anomalies — but they are NOT assignable departments.
    expect(ADMIN_CLASSIFICATIONS).toContain('sa')
    expect(ADMIN_CLASSIFICATIONS).toContain('supervisor')
    expect(ADMIN_CLASSIFICATIONS).toContain('website-leads')
  })

  it('ASSIGNABLE_DEPARTMENTS is the curated 8-department picker set', () => {
    expect(ASSIGNABLE_DEPARTMENTS).toHaveLength(8)
    expect(ASSIGNABLE_DEPARTMENTS).toContain('hr')
    expect(ASSIGNABLE_DEPARTMENTS).toContain('medical')
    // roles / section excluded from the assignable departments
    expect(ASSIGNABLE_DEPARTMENTS).not.toContain('sa')
    expect(ASSIGNABLE_DEPARTMENTS).not.toContain('supervisor')
    expect(ASSIGNABLE_DEPARTMENTS).not.toContain('website-leads')
    // every assignable department is a valid classification
    for (const d of ASSIGNABLE_DEPARTMENTS) {
      expect(ADMIN_CLASSIFICATIONS).toContain(d)
    }
  })
})

describe('sectionKeyForPath', () => {
  it('returns the key for an exact prefix match', () => {
    expect(sectionKeyForPath('/dashboard/admin/deployment')).toBe('deployment')
    expect(sectionKeyForPath('/dashboard/admin/clients')).toBe('clients')
    expect(sectionKeyForPath('/dashboard/admin/manhour')).toBe('manhour')
    expect(sectionKeyForPath('/dashboard/admin/training')).toBe('training')
    expect(sectionKeyForPath('/dashboard/admin/materials')).toBe('materials')
  })

  it('gates the DDO command center under the materials section', () => {
    expect(sectionKeyForPath('/dashboard/admin/materials/duty-detail-order')).toBe('materials')
    expect(sectionKeyForPath('/dashboard/admin/materials/duty-detail-order/print')).toBe('materials')
  })

  it('gates Discipline Cases under its own discipline section (relocated out of /deployment/)', () => {
    expect(sectionKeyForPath('/dashboard/admin/discipline-cases')).toBe('discipline')
    expect(sectionKeyForPath('/dashboard/admin/discipline-cases/export-pdf')).toBe('discipline')
  })

  it('returns the key for a nested path', () => {
    expect(sectionKeyForPath('/dashboard/admin/deployment/guard-movement')).toBe('deployment')
    expect(sectionKeyForPath('/dashboard/admin/human-resources/employees/abc-123')).toBe('human-resources')
    expect(sectionKeyForPath('/dashboard/admin/training/some-module-id')).toBe('training')
    // The relocated biometrics + manpower-deviation pages gate under manhour now.
    expect(sectionKeyForPath('/dashboard/admin/manhour/biometrics')).toBe('manhour')
    expect(sectionKeyForPath('/dashboard/admin/manhour/manpower-deviation')).toBe('manhour')
    // The relocated DMC surface gates under manhour-dmc (separate key for fine-grained RBAC).
    expect(sectionKeyForPath('/dashboard/admin/manhour/dmc')).toBe('manhour-dmc')
    expect(sectionKeyForPath('/dashboard/admin/manhour/dmc/abc/2026-B1A')).toBe('manhour-dmc')
  })

  it('maps non-conforming-tags to human-resources', () => {
    expect(sectionKeyForPath('/dashboard/admin/non-conforming-tags')).toBe('human-resources')
    expect(sectionKeyForPath('/dashboard/admin/non-conforming-tags/new')).toBe('human-resources')
  })

  it('maps the master-lists subtree to master-lists', () => {
    // Flipped deliberately from .toBeNull() — the old "no key" behaviour was
    // pinned as intended before the master-lists section existed.
    expect(sectionKeyForPath('/dashboard/admin/master-lists/stores')).toBe('master-lists')
    expect(sectionKeyForPath('/dashboard/admin/master-lists')).toBe('master-lists')
    expect(sectionKeyForPath('/dashboard/admin/master-lists/stores/1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed')).toBe('master-lists')
    expect(sectionKeyForPath('/dashboard/admin/master-lists/store-types')).toBe('master-lists')
    // No partial match on the section name.
    expect(sectionKeyForPath('/dashboard/admin/master-lists-archive')).toBeNull()
  })

  it('maps reports-admin sub-paths', () => {
    expect(sectionKeyForPath('/dashboard/admin/clients/idof/augmentation')).toBe('reports-admin')
    expect(sectionKeyForPath('/dashboard/admin/soundoff-duplicates')).toBe('reports-admin')
    expect(sectionKeyForPath('/dashboard/admin/reports/allowance-review')).toBe('reports-admin')
    expect(sectionKeyForPath('/dashboard/reports/admin/sa-payroll')).toBe('reports-admin')
  })

  it.each([
    ['/dashboard/admin/clients/idof/augmentation', 'reports-admin'],
    ['/dashboard/admin/clients/idof/augmentation/abc', 'reports-admin'],
    ['/dashboard/admin/clients/idof/post-proposals', 'clients'],
    ['/dashboard/admin/clients/idof/posts-vs-idof', 'clients'],
    ['/dashboard/admin/clients/idof/yearly', 'clients'],
    ['/dashboard/admin/clients/idof', 'clients'],
  ])('sectionKeyForPath(%s) → %s', (p, key) => { expect(sectionKeyForPath(p)).toBe(key) })

  it('maps SA / Guard / Supervisor reports', () => {
    expect(sectionKeyForPath('/dashboard/reports/securityassistant/soundoff')).toBe('reports-sa')
    expect(sectionKeyForPath('/dashboard/reports/securityassistant/soundoff/inspection/mcdonalds')).toBe('reports-sa')
    expect(sectionKeyForPath('/dashboard/reports/securityassistant/soundoff/inspection/planet-sports/detachments')).toBe('reports-sa')
    expect(sectionKeyForPath('/dashboard/reports/guard/soundoff')).toBe('reports-guard')
    expect(sectionKeyForPath('/dashboard/supervisors-portal/roster')).toBe('reports-supervisor')
  })

  it('post-inspections beats reports-admin (longest prefix wins)', () => {
    expect(sectionKeyForPath('/dashboard/admin/reports/post-inspections')).toBe('post-inspections')
    expect(sectionKeyForPath('/dashboard/admin/reports/post-inspections/abc-123')).toBe('post-inspections')
    // Sibling reports pages keep resolving to reports-admin
    expect(sectionKeyForPath('/dashboard/admin/reports/allowance-review')).toBe('reports-admin')
  })

  it('uses longest-prefix-wins for ambiguous URLs', () => {
    // /uir/approved is in BOTH reports-sa (via /reports/securityassistant) and
    // reports-admin (via /reports/securityassistant/uir/approved). The longer
    // prefix wins → reports-admin.
    expect(sectionKeyForPath('/dashboard/reports/securityassistant/uir/approved')).toBe('reports-admin')
    expect(sectionKeyForPath('/dashboard/reports/securityassistant/uir/compliance')).toBe('reports-admin')
    // But a sibling UIR path that's NOT compliance/approved stays in reports-sa.
    expect(sectionKeyForPath('/dashboard/reports/securityassistant/uir/other')).toBe('reports-sa')
  })

  it('returns null for standalone admin NavItems (no classification gating)', () => {
    expect(sectionKeyForPath('/dashboard/admin/audit-log')).toBeNull()
    expect(sectionKeyForPath('/dashboard/admin/cron-health')).toBeNull()
    expect(sectionKeyForPath('/dashboard/admin/users')).toBeNull()
    expect(sectionKeyForPath('/dashboard/admin/settings')).toBeNull()
    expect(sectionKeyForPath('/dashboard/admin/notifications')).toBeNull()
  })

  it('returns null for non-admin paths', () => {
    expect(sectionKeyForPath('/dashboard/overview')).toBeNull()
    expect(sectionKeyForPath('/login')).toBeNull()
    expect(sectionKeyForPath('/')).toBeNull()
    expect(sectionKeyForPath('/dashboard/admin')).toBeNull()
    expect(sectionKeyForPath('/dashboard/admin/')).toBeNull()
  })

  it('does not match partial section names', () => {
    expect(sectionKeyForPath('/dashboard/admin/deployment-foo')).toBeNull()
    expect(sectionKeyForPath('/dashboard/admin/clients-archive')).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// The registry vs the routes that actually exist on disk.
//
// Both directions of the same decay, and the same ratchet as
// app/api/export/__tests__/route-gate-matrix.test.ts — whose readdirSync
// assertion immediately found four export routes a hand-counted inventory had
// never included. Here the hand-counted number was "the four unclassified
// standalone admin NavItems"; there are ELEVEN.
//
// The tests above pin the registry against itself. Nothing pinned it against
// the tree, and this skill's own hard rule says a route relocation is "the
// easiest thing to drop" — a moved page leaves its urlPrefix pointing at
// nothing, sectionKeyForPath silently returns a different key (or null), and
// GatedNavItem stops hiding the item. No test went red for either.
// ---------------------------------------------------------------------------

describe('the registry describes routes that exist', () => {
  const APP = join(process.cwd(), 'app')

  /** Every routable URL segment, with route groups — `(auth)`, `(kiosk)`,
   *  `(showcase)` — flattened out the way Next flattens them.
   *
   *  DIRECTORIES, not pages. `/dashboard/reports/admin` is a real,
   *  load-bearing prefix whose root holds no page.tsx of its own — its pages
   *  live one level down. An earlier draft asserted "has a page or a layout"
   *  and reported it as dangling: a FALSE RED, which is the worse kind, because the fix it
   *  invites is restructuring working routes to satisfy the test.
   *
   *  A leading underscore is a Next private folder and is never routed. */
  const routeUrls = (() => {
    const out = new Set<string>()
    ;(function walk(dir: string, url: string) {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (!e.isDirectory() || e.name === '__tests__' || e.name.startsWith('_')) continue
        const full = join(dir, e.name)
        const isGroup = e.name.startsWith('(') && e.name.endsWith(')')
        const next = isGroup ? url : `${url}/${e.name}`
        out.add(next)
        walk(full, next)
      }
    })(APP, '')
    return out
  })()

  it('every urlPrefix in the registry resolves to a real route', () => {
    // A prefix pointing at nothing is a section key that can never be matched:
    // the gate silently stops applying to the page that moved.
    const dangling = ADMIN_SECTIONS.flatMap((s) =>
      s.urlPrefixes.filter((p) => !routeUrls.has(p)).map((p) => `${s.key} -> ${p}`),
    )
    expect(dangling).toEqual([])
  })

  /**
   * Admin route roots that deliberately carry NO section key. Every one is
   * still admin-gated — `app/dashboard/admin/layout.tsx` calls `requireAdmin()`
   * over the whole subtree — so none of these is publicly reachable. What they
   * lack is the CLASSIFICATION axis: any admin, of any classification, can open
   * them. That is a defensible answer for most and a question worth asking for
   * a few, which is exactly why the decision belongs here rather than in
   * whoever-remembers.
   */
  const KEYLESS_ADMIN_ROOTS: Record<string, string> = {
    '/dashboard/admin/activity': 'cross-cutting awareness feed; rows self-filter via canSeeClassification',
    '/dashboard/admin/anomalies': 'cross-cutting awareness feed; rules self-filter via canSeeClassification',
    '/dashboard/admin/address-flags': 'HR address flags: reachable by ANY active admin whatever their classification (owner 2026-12-05, HR = any admin), so it must not carry the Deployment key',
    '/dashboard/admin/audit-log': 'read-only audit trail, spans every section by design',
    '/dashboard/admin/ewds-preview': 'dev-only design-system preview; 404s in production, not a business section',
    '/dashboard/admin/cron-health': 'platform health, not a business section',
    '/dashboard/admin/health': 'platform health, not a business section',
    '/dashboard/admin/notifications': "the reader's own inbox + settings",
    '/dashboard/admin/ops': 'cross-cutting ops console',
    '/dashboard/admin/owner-announcements': 'owner broadcast surface',
    '/dashboard/admin/security': 'platform security surface',
    '/dashboard/admin/settings': 'gated on the settings axis (requireSettingsEdit), not a section key',
    '/dashboard/admin/users': 'gated on requireUserEditPermission / super-admin, not a section key',
  }

  it('every admin route root is either keyed or explicitly keyless', () => {
    // The ratchet. A new admin section that ships without a section_key cannot
    // be hidden by GatedNavItem and cannot be restricted by the matrix — it is
    // visible to every admin, forever, and silently. This makes the twelfth one
    // fail until somebody decides which it is.
    const roots = [...routeUrls]
      .filter((u) => u.startsWith('/dashboard/admin/'))
      .map((u) => u.split('/').slice(0, 4).join('/'))
    const unaccounted = [...new Set(roots)]
      .filter((u) => !sectionKeyForPath(u) && !(u in KEYLESS_ADMIN_ROOTS))
      .sort()

    expect(unaccounted).toEqual([])
  })

  it('CONTROL — the keyless list names only roots that really have no key', () => {
    // Without this, a root could be pinned as "keyless" while actually being
    // keyed, and the ratchet above would pass while describing the tree wrongly.
    const wronglyListed = Object.keys(KEYLESS_ADMIN_ROOTS).filter((u) => sectionKeyForPath(u) !== null)
    expect(wronglyListed).toEqual([])
  })
})
