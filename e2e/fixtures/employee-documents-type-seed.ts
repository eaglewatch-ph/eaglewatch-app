// e2e/fixtures/employee-documents-type-seed.ts
//
// LOCAL ONLY. Service-role seed for e2e/employee-documents-type-change.spec.ts: one synthetic guard (E2E-DT, no
// detachment, so no roster or headcount changes) holding two 201 records, type A and type B, plus a third document type C the
// guard has no record for. The labels are read back from document_types, not hard-coded, so a relabelled type cannot break
// the spec. None of the three is the Security License (its expiry lives on the employee row and is refused a type change).

import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { addDaysPHT, todayPHT } from '@/lib/datetime/pht'
import { isLocalSupabaseUrl } from './local-url.mjs'

export const DT_GUARD_NAME = 'E2E-DT Guard'
export const DT_GUARD_CODE = 'E2E-DT-0001'
export const DT_NUMBER_A = 'E2E-DT-NO-A'
export const DT_NUMBER_B = 'E2E-DT-NO-B'
const TYPE_KEYS = { a: 'nbi_clearance', b: 'police_clearance', c: 'drug_test' } as const

export type DtType = { id: string; key: string; label: string }

function db(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? ''
  if (!isLocalSupabaseUrl(url)) throw new Error(`employee-documents-type e2e refuses non-local Supabase: ${url}`)
  return createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY ?? '', { auth: { persistSession: false, autoRefreshToken: false } })
}

type Res = { error: { message: string } | null }

export async function seedEmployeeDocumentsType() {
  const s = db()

  // Deleting the guard cascades to its records and events; the audit table has no FK, so sweep it by employee id.
  async function purge() {
    const errs: string[] = []
    const ok = (what: string, r: Res) => { if (r.error) errs.push(`${what}: ${r.error.message}`) }
    const found = await s.from('employees').select('id').eq('guard_code', DT_GUARD_CODE)
    ok('find guard', found)
    for (const row of found.data ?? []) {
      ok('delete audit', await s.from('employee_document_records_audit').delete().eq('employee_id', row.id))
    }
    ok('delete guard', await s.from('employees').delete().eq('guard_code', DT_GUARD_CODE))
    if (errs.length) throw new Error(`employee-documents-type e2e cleanup failed: ${errs.join('; ')}`)
  }

  await purge()
  try {
    const types = await s.from('document_types').select('id, key, label, is_active').in('key', Object.values(TYPE_KEYS))
    if (types.error) throw new Error(`document_types: ${types.error.message}`)
    const byKey = new Map((types.data ?? []).map((t) => [t.key as string, t]))
    const pick = (key: string): DtType => {
      const t = byKey.get(key)
      if (!t) throw new Error(`document_types: no row for key ${key} (replay migrations)`)
      if (!t.is_active) throw new Error(`document_types: ${key} is inactive, the Edit dialog would not offer it`)
      return { id: t.id as string, key, label: t.label as string }
    }
    const a = pick(TYPE_KEYS.a), b = pick(TYPE_KEYS.b), c = pick(TYPE_KEYS.c)

    const emp = await s.from('employees').insert({
      full_name: DT_GUARD_NAME, guard_code: DT_GUARD_CODE, employee_type: 'guard', status: 'on_duty',
    }).select('id').single()
    if (emp.error) throw new Error(`employee: ${emp.error.message}`)
    const employeeId = emp.data.id as string

    const today = todayPHT()
    const rec = (typeId: string, number: string, expiryDays: number) => ({
      employee_id: employeeId, document_type_id: typeId, document_number: number,
      issue_date: addDaysPHT(today, -30), expiry_date: addDaysPHT(today, expiryDays),
    })
    const ins = await s.from('employee_document_records')
      .insert([rec(a.id, DT_NUMBER_A, 200), rec(b.id, DT_NUMBER_B, 300)])
      .select('id, document_number')
    if (ins.error) throw new Error(`records: ${ins.error.message}`)
    const recId = new Map((ins.data ?? []).map((r) => [r.document_number as string, r.id as string]))

    /** The stored record with this document number (service role), for "unchanged after reload" / "now type C". */
    async function readRecord(number: string) {
      const r = await s.from('employee_document_records')
        .select('id, document_type_id, document_number, expiry_date')
        .eq('employee_id', employeeId).eq('document_number', number).maybeSingle()
      if (r.error) throw new Error(`read record ${number}: ${r.error.message}`)
      return r.data as { id: string; document_type_id: string; document_number: string; expiry_date: string | null } | null
    }

    return {
      employeeId, a, b, c,
      recordAId: recId.get(DT_NUMBER_A)!, recordBId: recId.get(DT_NUMBER_B)!,
      readRecord,
      cleanup: purge,
    }
  } catch (e) {
    try { await purge() } catch (c) { throw new Error(`${(e as Error).message}\n(and the cleanup also failed) ${(c as Error).message}`) }
    throw e
  }
}
