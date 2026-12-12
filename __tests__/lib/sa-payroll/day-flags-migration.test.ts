import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const SQL = readFileSync(join(process.cwd(), 'supabase/migrations/20261104150100_sa_payroll_day_flags.sql'), 'utf8')

describe('20261104150100_sa_payroll_day_flags.sql', () => {
  it('creates the table with an open-flag unique partial index and a note length check', () => {
    expect(SQL).toMatch(/CREATE TABLE IF NOT EXISTS public\.sa_payroll_day_flags/)
    expect(SQL).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS sa_payroll_day_flags_one_open ON public\.sa_payroll_day_flags \(dmc_id, work_date\) WHERE cleared_at IS NULL;/)
    expect(SQL).toMatch(/char_length\(note\) BETWEEN 1 AND 500/)
  })
  it('rejects an all-whitespace note (any whitespace, not only spaces)', () => {
    expect(SQL).toContain("note ~ '\\S'")
    expect(SQL).not.toContain('btrim(note)')
  })
  it('gates the read policy on the admin tier helper, never the literal role', () => {
    expect(SQL).toContain('(SELECT public.is_admin_tier())')
    expect(SQL).not.toMatch(/ARRAY\['admin'/)
  })
  it('revokes everything from the session roles and service_role, grants SELECT to sessions and the four verbs to service_role', () => {
    expect(SQL).toContain('REVOKE ALL ON public.sa_payroll_day_flags FROM PUBLIC, anon, authenticated, service_role;')
    expect(SQL).toContain('GRANT SELECT ON public.sa_payroll_day_flags TO authenticated;')
    expect(SQL).not.toMatch(/GRANT (INSERT|UPDATE|DELETE|ALL)[^;]*TO authenticated/)
    expect(SQL).toContain('GRANT SELECT, INSERT, UPDATE, DELETE ON public.sa_payroll_day_flags TO service_role;')
    expect(SQL).not.toMatch(/GRANT ALL/)
  })
  it('adds the new kind to the optional list and seeds a personal registry row', () => {
    expect(SQL).toMatch(/CREATE OR REPLACE FUNCTION public\.optional_notification_kinds\(\)/)
    expect(SQL).toContain("'sa_payroll.day_flagged'")
    expect(SQL).toMatch(/\('personal', 'sa_payroll.day_flagged'/)
  })
})
