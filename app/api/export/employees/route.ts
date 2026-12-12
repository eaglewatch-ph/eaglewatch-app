import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { requireAdminExportAccess } from '@/lib/export-auth'
import { STATUS_LABELS, EMPLOYEE_TYPE_LABELS } from '@/lib/employees'
import { EMPLOYEE_TRAINING_ONLY_STATUS_IN_LIST } from '@/lib/employee-statuses'
import { toCsv, csvResponse, type CsvColumn } from '@/lib/csv'
import type { Employee, EmployeeStatus, EmployeeType } from '@/types/master-lists'
import { todayPHT } from '@/lib/datetime/pht'

// Every public.employees column this export emits, derived from the CsvColumn
// accessor list below. Replaces a `select('*')`.
//
// The `!detachment_id` FK disambiguation is required (24+ junction tables join
// employees to detachments, so a bare `detachments(name)` raises PGRST201).
const EMPLOYEE_EXPORT_COLUMNS =
  'employee_type, guard_code, is_non_confirming, first_name, middle_name, last_name, ' +
  'suffix, full_name, gender, birth_date, civil_status, religion, ' +
  'educational_attainment, employment_type, contact_number, street, barangay, city, ' +
  'province, postal_code, position, shift, gss_number, status, ' +
  'created_at, ' +
  'stores(name), detachments!detachment_id(name)'

export async function GET() {
  // The gate runs FIRST, before the RLS-bypassing client exists — an
  // unauthenticated request must never reach a service-role client.
  // (app/api/export/__tests__/employees-route-gate.test.ts is the control.)
  const denied = await requireAdminExportAccess('human-resources')
  if (denied) return denied

  // Reads as service_role, NOT as the caller: this export emits birth date,
  // contact number and the full home address, and `authenticated` is ONE role
  // shared by all 697 guard logins — it cannot be granted those columns for an
  // export-gated caller alone.
  const admin = createAdminClient()
  type Row = Employee & {
    stores: { name: string } | null
    detachments: { name: string } | null
  }
  // Paged: the hosted API caps one request at 1,000 rows. full_name is not unique, so fetchAllRows appends the id
  // tiebreak; a failed page must fail the export, never yield a short CSV.
  let rows: Row[]
  try {
    // pii-read: service-role — gated by requireAdminExportAccess() above
    rows = await fetchAllRows<Row>(() => (admin as any).from('employees')
      .select(EMPLOYEE_EXPORT_COLUMNS)
      // Training-only office/admin identities are not workforce — keep them out of exports.
      .not('status', 'in', EMPLOYEE_TRAINING_ONLY_STATUS_IN_LIST)
      .order('full_name'))
  } catch (error) {
    console.error('[export/employees] DB error', { error })
    return Response.json({ error: 'Export failed' }, { status: 500 })
  }

  const columns: CsvColumn<Row>[] = [
    { header: 'Guard Code',    accessor: (r) => r.guard_code },
    { header: 'Full Name',     accessor: (r) => r.full_name },
    { header: 'First Name',    accessor: (r) => r.first_name },
    { header: 'Middle Name',   accessor: (r) => r.middle_name },
    { header: 'Last Name',     accessor: (r) => r.last_name },
    { header: 'Suffix',        accessor: (r) => r.suffix },
    { header: 'Type',          accessor: (r) => EMPLOYEE_TYPE_LABELS[r.employee_type as EmployeeType] },
    { header: 'Status',        accessor: (r) => STATUS_LABELS[r.status as EmployeeStatus] },
    { header: 'Non-Confirming', accessor: (r) => r.is_non_confirming ? 'Yes' : 'No' },
    { header: 'GSS #',         accessor: (r) => r.gss_number },
    { header: 'Gender',        accessor: (r) => r.gender },
    { header: 'Birth Date',    accessor: (r) => r.birth_date },
    { header: 'Civil Status',  accessor: (r) => r.civil_status },
    { header: 'Religion',      accessor: (r) => r.religion },
    { header: 'Education',     accessor: (r) => r.educational_attainment },
    { header: 'Employment',    accessor: (r) => r.employment_type },
    { header: 'Position',      accessor: (r) => r.position },
    { header: 'Shift',         accessor: (r) => r.shift },
    { header: 'Contact',       accessor: (r) => r.contact_number },
    { header: 'Store',         accessor: (r) => r.stores?.name },
    { header: 'Detachment',    accessor: (r) => r.detachments?.name },
    { header: 'Street',        accessor: (r) => r.street },
    { header: 'Barangay',      accessor: (r) => r.barangay },
    { header: 'City',          accessor: (r) => r.city },
    { header: 'Province',      accessor: (r) => r.province },
    { header: 'Postal Code',   accessor: (r) => r.postal_code },
    { header: 'Created',       accessor: (r) => r.created_at },
  ]

  const csv = toCsv(columns, rows)
  const date = todayPHT()
  return csvResponse(`employees-${date}.csv`, csv)
}
