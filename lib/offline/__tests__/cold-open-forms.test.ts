import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import {
  COLD_OPEN_FORMS,
  COLD_OPEN_FORM_PATHS,
  SHELL_CACHE_NAME,
  visibleColdOpenForms,
} from '../cold-open-forms'
import { ADMIN_TIER_ROLES } from '@/lib/roles'
import type { UserRole } from '@/types/auth'
import { BEYOND_12_NEW_PATH } from '@/lib/beyond-12/paths'

const EXPECTED_PATHS = [
  '/dashboard/reports/guard/uir/new',
  '/dashboard/reports/guard/soundoff/new',
  '/dashboard/reports/securityassistant/inspection/det/new',
  '/dashboard/reports/securityassistant/planet-sports/inspection/det/new',
  '/dashboard/reports/securityassistant/inspection/other/new',
  '/dashboard/reports/securityassistant/critical-incident/new',
  '/dashboard/reports/securityassistant/soundoff/new',
  '/dashboard/reports/securityassistant/mcdonalds/inspection/new',
  '/dashboard/reports/securityassistant/planet-sports/inspection/new',
  '/dashboard/supervisors-portal/daily-reports/augmentation/new',
  BEYOND_12_NEW_PATH,
]

describe('cold-open allowlist (never-stale guard)', () => {
  it('contains exactly the audited path set (rows 1–11)', () => {
    expect(COLD_OPEN_FORM_PATHS).toEqual(EXPECTED_PATHS)
  })

  it('never includes arrival (renders live obligations — must stay NetworkOnly)', () => {
    expect(COLD_OPEN_FORM_PATHS).not.toContain('/dashboard/reports/guard/arrival')
  })

  it('includes the 2 parameterized supervisor forms, flagged parameterized, no query in path', () => {
    const params = COLD_OPEN_FORMS.filter((f) => f.parameterized)
    expect(params.map((f) => f.path).sort()).toEqual([
      '/dashboard/supervisors-portal/daily-reports/augmentation/new',
      BEYOND_12_NEW_PATH,
    ].sort())
    for (const f of params) {
      expect(f.parameterized).toBe(true)
      expect(f.portal).toBe('supervisor')
      expect(f.path).not.toContain('?')
    }
  })

  it('flags ONLY the 2 supervisor daily-report forms as parameterized', () => {
    const nonParam = COLD_OPEN_FORMS.filter((f) => !f.parameterized)
    expect(nonParam).toHaveLength(9)
    expect(nonParam.every((f) => f.parameterized !== true)).toBe(true)
  })

  it('every path is an absolute /dashboard route with no query', () => {
    for (const p of COLD_OPEN_FORM_PATHS) {
      expect(p.startsWith('/dashboard/')).toBe(true)
      expect(p).not.toContain('?')
    }
  })

  it('paths and metadata stay in sync', () => {
    expect(COLD_OPEN_FORM_PATHS).toEqual(COLD_OPEN_FORMS.map((f) => f.path))
  })

  it('no path points at a known operational/list route', () => {
    for (const p of COLD_OPEN_FORM_PATHS) {
      expect(p.endsWith('/new')).toBe(true)
    }
  })
})

describe('Beyond 12 hours (supervisor-filed)', () => {
  it('the guard self-filing page is no longer cold-openable', () => {
    expect(COLD_OPEN_FORM_PATHS).not.toContain('/dashboard/reports/beyond-12-hours/new')
  })

  it('has a supervisor parameterized entry for the portal form', () => {
    expect(COLD_OPEN_FORMS.find((f) => f.path === BEYOND_12_NEW_PATH)).toEqual({
      path: BEYOND_12_NEW_PATH,
      label: 'Beyond 12 hours report',
      portal: 'supervisor',
      roles: ['supervisor'],
      parameterized: true,
      degradesOffline: expect.any(String),
    })
  })

  it('is hidden from a guard and shown to a supervisor and the admin tier', () => {
    const paths = (roles: string[]) => visibleColdOpenForms(COLD_OPEN_FORMS, roles).map((f) => f.path)
    expect(paths(['guard'])).not.toContain(BEYOND_12_NEW_PATH)
    expect(paths(['supervisor'])).toContain(BEYOND_12_NEW_PATH)
    expect(paths(['admin'])).toContain(BEYOND_12_NEW_PATH)
  })
})

describe('visibleColdOpenForms', () => {
  const guardForm = COLD_OPEN_FORMS.find((f) => f.path === '/dashboard/reports/guard/uir/new')!
  const saForm = COLD_OPEN_FORMS.find(
    (f) => f.path === '/dashboard/reports/securityassistant/critical-incident/new',
  )!
  const supForm = COLD_OPEN_FORMS.find(
    (f) => f.path === '/dashboard/supervisors-portal/daily-reports/augmentation/new',
  )!

  it('shows only guard-portal forms when identity/roles are not yet cached', () => {
    const out = visibleColdOpenForms(COLD_OPEN_FORMS, null)
    expect(out).toContainEqual(guardForm)
    expect(out).not.toContainEqual(saForm)
    expect(out.every((f) => f.portal === 'guard')).toBe(true)
  })

  it('shows a form when the cached roles intersect its roles', () => {
    expect(visibleColdOpenForms(COLD_OPEN_FORMS, ['sa'])).toContainEqual(saForm)
    expect(visibleColdOpenForms(COLD_OPEN_FORMS, ['sa'])).not.toContainEqual(guardForm)
  })

  it('shows supervisor forms for a supervisor role', () => {
    expect(visibleColdOpenForms(COLD_OPEN_FORMS, ['supervisor'])).toContainEqual(supForm)
  })

  it('shows the parameterized supervisor form for a supervisor role', () => {
    const out = visibleColdOpenForms(COLD_OPEN_FORMS, ['supervisor'])
    expect(out.map((f) => f.path)).toContain(
      '/dashboard/supervisors-portal/daily-reports/augmentation/new',
    )
  })

  it('shows EVERY form for an admin (admins access all portals)', () => {
    expect(visibleColdOpenForms(COLD_OPEN_FORMS, ['admin'])).toEqual(COLD_OPEN_FORMS)
  })

  // The admin tier follows isAdminRole, not just the injected 'admin' role
  // (CLAUDE.md invariant #18): a super_admin / department_manager whose cached
  // roles lack 'admin' still sees every form.
  it.each(['super_admin', 'department_manager'])(
    'shows EVERY form for a %s carrying no admin role',
    (role) => {
      expect(visibleColdOpenForms(COLD_OPEN_FORMS, [role])).toEqual(COLD_OPEN_FORMS)
    },
  )

  it('does not widen sa / guard / supervisor to every form', () => {
    for (const role of ['sa', 'guard', 'supervisor']) {
      expect(visibleColdOpenForms(COLD_OPEN_FORMS, [role]).length).toBeLessThan(COLD_OPEN_FORMS.length)
    }
  })

  // Exact mirror, both directions: across EVERY UserRole (the Record makes tsc
  // fail if a role is added without being listed here), exactly the
  // ADMIN_TIER_ROLES see all forms. A role missing from, or extra in, the
  // file-local mirror reds this.
  it('mirrors ADMIN_TIER_ROLES exactly: only tier roles see all forms', () => {
    const everyRole: Record<UserRole, true> = {
      admin: true, super_admin: true, department_manager: true,
      supervisor: true, sa: true, guard: true, discipline_officer: true,
    }
    const seesAll = (Object.keys(everyRole) as UserRole[])
      .filter((role) => visibleColdOpenForms(COLD_OPEN_FORMS, [role]).length === COLD_OPEN_FORMS.length)
    expect([...seesAll].sort()).toEqual([...ADMIN_TIER_ROLES].sort())
  })
})

describe('shell cache generation (Task 15)', () => {
  it('SHELL_CACHE_NAME is the v2 name', () => {
    expect(SHELL_CACHE_NAME).toBe('offline-form-shells-v2')
  })

  it("no source file other than the SW's cleanup references the literal 'offline-form-shells'", () => {
    const root = path.resolve(__dirname, '..', '..', '..')
    const hits: string[] = []
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (name === 'node_modules' || name === '.next' || name === '__tests__' || name.startsWith('.')) continue
        const full = path.join(dir, name)
        if (statSync(full).isDirectory()) walk(full)
        else if (/\.(ts|tsx|mjs|js)$/.test(name) && /['"`]offline-form-shells['"`]/.test(readFileSync(full, 'utf8'))) {
          hits.push(path.relative(root, full))
        }
      }
    }
    for (const dir of ['app', 'lib', 'components', 'scripts']) walk(path.join(root, dir))
    expect(hits).toEqual(['app/sw.ts'])
  })
})
