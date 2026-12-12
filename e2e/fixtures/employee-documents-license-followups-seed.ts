// e2e/fixtures/employee-documents-license-followups-seed.ts
//
// LOCAL ONLY. Service-role seed for e2e/employee-documents-license-followups.spec.ts: three synthetic guards (E2E-LF-*, no
// detachment, so no roster or headcount changes), each with a licence expiry already on file (employees.license_expiry_date):
//   * sync   : a Security License record whose expiry DIFFERS from the licence (HR Documents tab "Sync licence" button),
//   * profile: no record; the licence is edited from the Supervisor Profile tab field,
//   * files  : a Security License record that differs from the licence, found on Deployment > Expiring Files > All Records.
// Labels are read back from document_types, not hard-coded.

import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { addDaysPHT, todayPHT } from '@/lib/datetime/pht'
import { isLocalSupabaseUrl } from './local-url.mjs'

export const LF_CODE_PREFIX = 'E2E-LF-'
export const LF_SYNC_NUMBER = 'E2E-LF-SYNC-1'
export const LF_FILES_NUMBER = 'E2E-LF-FILES-1'

type Res = { error: { message: string } | null }

function db(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? ''
  if (!isLocalSupabaseUrl(url)) throw new Error(`employee-documents-license-followups e2e refuses non-local Supabase: ${url}`)
  return createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY ?? '', { auth: { persistSession: false, autoRefreshToken: false } })
}

export type LfGuard = {
  employeeId: string
  name: string
  readLicense: () => Promise<string | null>
  /** The 'Edited by hand' (manual_edit) licence events, oldest first. */
  readHandEvents: () => Promise<Array<{ old_expiry: string | null; new_expiry: string | null }>>
}

export async function seedEmployeeDocumentsLicenseFollowups() {
  const s = db()

  // Deleting a guard cascades to its records and events; the audit table has no FK, so sweep it by employee id.
  async function purge() {
    const errs: string[] = []
    const ok = (what: string, r: Res) => { if (r.error) errs.push(`${what}: ${r.error.message}`) }
    const found = await s.from('employees').select('id').like('guard_code', `${LF_CODE_PREFIX}%`)
    ok('find guards', found)
    for (const row of found.data ?? []) {
      ok('delete audit', await s.from('employee_document_records_audit').delete().eq('employee_id', row.id))
    }
    ok('delete guards', await s.from('employees').delete().like('guard_code', `${LF_CODE_PREFIX}%`))
    if (errs.length) throw new Error(`employee-documents-license-followups e2e cleanup failed: ${errs.join('; ')}`)
  }

  await purge()
  try {
    const t = await s.from('document_types').select('id, label, is_active').eq('key', 'security_license').maybeSingle()
    if (t.error || !t.data) throw new Error(`document_types: no security_license row (${t.error?.message ?? 'replay migrations'})`)
    if (!t.data.is_active) throw new Error('document_types: security_license is inactive, the dialogs would not offer it')
    const lescTypeId = t.data.id as string
    const lescLabel = t.data.label as string

    const today = todayPHT()
    // Every date is far enough out to be unambiguous and distinct: licence on file < record expiry < later hand edits.
    const dates = {
      licenseOnFile: addDaysPHT(today, 400),
      recordExpiry: addDaysPHT(today, 900),
      editB: addDaysPHT(today, 600),
      editC: addDaysPHT(today, 700),
      filesLicense: addDaysPHT(today, 450),
      filesRecordExpiry: addDaysPHT(today, 60),
    }

    async function makeGuard(suffix: string, name: string, license: string): Promise<LfGuard> {
      const emp = await s.from('employees').insert({
        full_name: name, guard_code: `${LF_CODE_PREFIX}${suffix}`, employee_type: 'guard', status: 'on_duty',
        license_expiry_date: license,
      }).select('id').single()
      if (emp.error) throw new Error(`employee ${suffix}: ${emp.error.message}`)
      const employeeId = emp.data.id as string
      return {
        employeeId,
        name,
        async readLicense() {
          const r = await s.from('employees').select('license_expiry_date').eq('id', employeeId).single()
          if (r.error) throw new Error(`read licence: ${r.error.message}`)
          return (r.data.license_expiry_date as string | null) ?? null
        },
        async readHandEvents() {
          const r = await s.from('employee_document_events')
            .select('old_expiry, new_expiry')
            .eq('employee_id', employeeId).eq('document_type_id', lescTypeId).eq('kind', 'manual_edit')
            .order('created_at', { ascending: true })
          if (r.error) throw new Error(`read events: ${r.error.message}`)
          return (r.data ?? []) as Array<{ old_expiry: string | null; new_expiry: string | null }>
        },
      }
    }

    async function addRecord(employeeId: string, number: string, expiry: string) {
      const ins = await s.from('employee_document_records').insert({
        employee_id: employeeId, document_type_id: lescTypeId, document_number: number,
        issue_date: addDaysPHT(today, -30), expiry_date: expiry,
      })
      if (ins.error) throw new Error(`record ${number}: ${ins.error.message}`)
    }

    const sync = await makeGuard('SYNC', 'E2E-LF Sync Guard', dates.licenseOnFile)
    await addRecord(sync.employeeId, LF_SYNC_NUMBER, dates.recordExpiry)
    const profile = await makeGuard('PROFILE', 'E2E-LF Profile Guard', dates.licenseOnFile)
    const files = await makeGuard('FILES', 'E2E-LF Files Guard', dates.filesLicense)
    await addRecord(files.employeeId, LF_FILES_NUMBER, dates.filesRecordExpiry)

    return { lescLabel, dates, sync, profile, files, cleanup: purge }
  } catch (e) {
    try { await purge() } catch (c) { throw new Error(`${(e as Error).message}\n(and the cleanup also failed) ${(c as Error).message}`) }
    throw e
  }
}
