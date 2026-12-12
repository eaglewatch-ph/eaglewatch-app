import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { canEditSection, type AdminAccess } from '@/lib/admin-rbac/access'

// Failure caught: the app gate (requireAdminSectionEdit('deployment') = active + admin tier + canEditSection) and the SQL gate inside
// save_accessibility_form_settings (accessibility_form_can_edit) drifting apart, e.g. the editor showing Save to someone the RPC then
// refuses, or the RPC admitting someone the page hides the editor from. The cases mirror the `_gate` matrix in the pgTAP file, and the
// expected outcome of each is READ FROM that file, so changing one side without the other fails here.

const restriction = (cls: string, action: string) => `${cls}:deployment:${action}`
// Same fixture as the pgTAP file: 'hr' is restricted from WRITING deployment, 'materials' is not.
const RESTRICTIONS = new Set([restriction('hr', 'write')])

const access = (over: Partial<AdminAccess>): AdminAccess => ({
  userId: 'u', roles: [], isSuperAdmin: false, isDepartmentManager: false, isAdmin: false, isActive: true,
  classifications: [], managerClassifications: [], restrictions: RESTRICTIONS, ...over,
})

// The TS gate of the save action: the profile is active, in the admin tier, and canEditSection('deployment').
const tsGate = (a: AdminAccess) => a.isActive && a.isAdmin && canEditSection(a, 'deployment')

const CASES: Record<string, AdminAccess> = {
  super: access({ roles: ['admin', 'super_admin'], isAdmin: true, isSuperAdmin: true }),
  deploy: access({ roles: ['admin'], isAdmin: true, classifications: ['materials'] as never }),
  viewer: access({ roles: ['admin'], isAdmin: true, classifications: ['hr'] as never }),
  nocls: access({ roles: ['admin'], isAdmin: true }),
  sup: access({ roles: ['supervisor'], classifications: ['materials'] as never }),
  guard: access({ roles: ['guard'] }),
  inactive: access({ roles: [], isActive: false }),
}

const pgtap = readFileSync('supabase/tests/accessibility_form_settings_rls.test.sql', 'utf8')
function sqlExpectation(who: string): boolean {
  const m = new RegExp(`select ok\\((not )?\\(select ok from _gate where who = '${who}'\\)`).exec(pgtap)
  if (!m) throw new Error(`pgTAP gate case ${who} not found`)
  return !m[1]
}

describe('save gate: TS rule equals the SQL rule on the shared matrix', () => {
  for (const [who, a] of Object.entries(CASES)) {
    it(`${who}: ${sqlExpectation(who) ? 'may edit' : 'may not edit'}`, () => {
      expect(tsGate(a)).toBe(sqlExpectation(who))
    })
  }
})
