// e2e/fixtures/employee-documents-license-seed.ts
//
// LOCAL ONLY. Service-role seed for e2e/employee-documents-license-sync.spec.ts: one synthetic guard (E2E-LS, no
// detachment, so no roster or headcount changes) whose licence expiry (employees.license_expiry_date) is already on file
// and who has NO Security License record yet. Labels are read back from document_types, not hard-coded.

import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { addDaysPHT, todayPHT } from '@/lib/datetime/pht'
import { isLocalSupabaseUrl } from './local-url.mjs'

export const LS_GUARD_NAME = 'E2E-LS Guard'
export const LS_GUARD_CODE = 'E2E-LS-0001'
export const LS_NUMBER = 'E2E-LS-LIC-1'
export const LS_NUMBER_EDITED = 'E2E-LS-LIC-2'

function db(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? ''
  if (!isLocalSupabaseUrl(url)) throw new Error(`employee-documents-license e2e refuses non-local Supabase: ${url}`)
  return createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY ?? '', { auth: { persistSession: false, autoRefreshToken: false } })
}

type Res = { error: { message: string } | null }

export async function seedEmployeeDocumentsLicense() {
  const s = db()

  // Deleting the guard cascades to its records and events; the audit table has no FK, so sweep it by employee id.
  async function purge() {
    const errs: string[] = []
    const ok = (what: string, r: Res) => { if (r.error) errs.push(`${what}: ${r.error.message}`) }
    const found = await s.from('employees').select('id').eq('guard_code', LS_GUARD_CODE)
    ok('find guard', found)
    for (const row of found.data ?? []) {
      ok('delete audit', await s.from('employee_document_records_audit').delete().eq('employee_id', row.id))
    }
    ok('delete guard', await s.from('employees').delete().eq('guard_code', LS_GUARD_CODE))
    if (errs.length) throw new Error(`employee-documents-license e2e cleanup failed: ${errs.join('; ')}`)
  }

  await purge()
  try {
    const t = await s.from('document_types').select('id, label, is_active').eq('key', 'security_license').maybeSingle()
    if (t.error || !t.data) throw new Error(`document_types: no security_license row (${t.error?.message ?? 'replay migrations'})`)
    if (!t.data.is_active) throw new Error('document_types: security_license is inactive, the Add dialog would not offer it')
    const lescLabel = t.data.label as string

    const today = todayPHT()
    const licenseOnFile = addDaysPHT(today, 400)
    const newExpiry = addDaysPHT(today, 900)

    const emp = await s.from('employees').insert({
      full_name: LS_GUARD_NAME, guard_code: LS_GUARD_CODE, employee_type: 'guard', status: 'on_duty',
      license_expiry_date: licenseOnFile,
    }).select('id').single()
    if (emp.error) throw new Error(`employee: ${emp.error.message}`)
    const employeeId = emp.data.id as string

    async function readLicense(): Promise<string | null> {
      const r = await s.from('employees').select('license_expiry_date').eq('id', employeeId).single()
      if (r.error) throw new Error(`read licence: ${r.error.message}`)
      return (r.data.license_expiry_date as string | null) ?? null
    }
    /** The Security License record's stored number and expiry (null = none yet). */
    async function readRecord() {
      const r = await s.from('employee_document_records')
        .select('id, document_number, expiry_date')
        .eq('employee_id', employeeId).eq('document_type_id', t.data!.id).maybeSingle()
      if (r.error) throw new Error(`read record: ${r.error.message}`)
      return r.data as { id: string; document_number: string | null; expiry_date: string | null } | null
    }

    return { employeeId, lescLabel, licenseOnFile, newExpiry, readLicense, readRecord, cleanup: purge }
  } catch (e) {
    try { await purge() } catch (c) { throw new Error(`${(e as Error).message}\n(and the cleanup also failed) ${(c as Error).message}`) }
    throw e
  }
}
