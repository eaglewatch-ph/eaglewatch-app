import { ON_SITE_COMMAND_POSITIONS, positionRank } from '@/lib/allowance/types'
import { createAdminClient } from '@/lib/supabase/admin'
import { loadEmployeePii } from '@/lib/employees/pii-lookup'
import { isPermanentOutStatus } from '@/lib/employee-statuses'

const GUARD_HOME_PII_GATE =
  "guard viewing their own home, or admin preview via ?as= — `if (!isGuard && !isAdminViewer) redirect('/dashboard')` in app/dashboard/reports/guard/page.tsx"

export type WhereToReport = {
  detachmentId: string | null
  detachmentName: string | null
  address: string | null
  mapHref: string | null
  shift: string | null
  supervisorName: string | null
  /** The picked contact's employee id; lets a caller tell whether the viewer is that contact. */
  supervisorEmployeeId: string | null
  supervisorPhone: string | null
  /** The contact's role (e.g. "Detachment Commander") — used as the card label. */
  supervisorRole: string | null
  detachmentPhone: string | null
}

function buildMapHref(lat: number | null, lng: number | null): string | null {
  if (lat == null || lng == null) return null
  return `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`
}

/** Reader: a guard's "where to report" logistics + supervisor contact.
 *  loadIdentity (training) only carries name+supervisor-name, so this is a
 *  richer dedicated reader. */
export async function getGuardWhereToReport(
  supabase: unknown,
  employeeId: string,
  /** Recorded on the supervisor's loadEmployeePii read: the check the CALLER passed. Defaults to the guard home page's. */
  piiGate: string = GUARD_HOME_PII_GATE,
  /** `strict`: a failed read (an error or a dead connection) throws instead of reading as an empty answer; a successful empty answer stays empty. */
  opts: { strict?: boolean } = {},
): Promise<WhereToReport> {
  const empty: WhereToReport = {
    detachmentId: null, detachmentName: null, address: null, mapHref: null,
    shift: null, supervisorName: null, supervisorEmployeeId: null, supervisorPhone: null, supervisorRole: null, detachmentPhone: null,
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = supabase as any
  const { data: emp, error: empError, status: empStatus } = await sb.from('employees')
    .select('shift, detachment_id, detachments!detachment_id(id, name, address_1, address_2, city, latitude, longitude)')
    .eq('id', employeeId).maybeSingle()
  if (opts.strict && (empError || empStatus === 0)) throw new Error('where-to-report read failed')
  if (!emp) return empty
  const det = emp.detachments
  if (!det) return { ...empty, shift: emp.shift ?? null }
  // The site phone is read by the server, for the one site the read above returned.
  const { data: site, error: siteError, status: siteStatus } = await createAdminClient().from('detachments')
    .select('contact_number').eq('id', det.id).maybeSingle()
  if (opts.strict && (siteError || siteStatus === 0)) throw new Error('where-to-report read failed')
  // Otherwise a failed read costs only the phone: the rest of the card still tells the guard where to go.
  if (siteError) console.error('[where-to-report] site phone read failed', { error: siteError })
  // address_1 / address_2 / city frequently overlap or repeat whole segments in
  // the data (e.g. address_2 is a prefix of address_1, or the city already
  // appears in address_1). Dedupe at the comma-segment level — case/space-
  // insensitive, order-preserving — so each piece shows once.
  const seenSeg = new Set<string>()
  const address = [det.address_1, det.address_2, det.city]
    .filter(Boolean)
    .join(', ')
    .split(',')
    .map((s: string) => s.trim())
    .filter((s: string) => {
      if (!s) return false
      const key = s.toLowerCase().replace(/\s+/g, ' ')
      if (seenSeg.has(key)) return false
      seenSeg.add(key)
      return true
    })
    .join(', ') || null
  // On-site command contact via detachment_supervisors → employees (full FK
  // constraint name as the embed hint). Prefer the highest-ranking role present:
  // Detachment Commander > Assistant Detachment Commander > Supervisor >
  // Supervisor Reliever (all carry contact numbers). The rank list is derived
  // from the canonical POSITION_ORDER so it can't drift — this list used to be
  // hand-rolled here and silently omitted 'Supervisor'.
  const { data: sups, error: supsError, status: supsStatus } = await sb.from('detachment_supervisors')
    .select('position, employees!detachment_supervisors_employee_id_fkey(id, full_name, status, is_placeholder)')
    .eq('detachment_id', det.id)
    .in('position', ON_SITE_COMMAND_POSITIONS)
  if (opts.strict && (supsError || supsStatus === 0)) throw new Error('where-to-report read failed')
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const picked = ((sups ?? []) as any[])
    // Never offer a separated or placeholder employee as the contact to call.
    .filter((s) => s.employees && !s.employees.is_placeholder && !isPermanentOutStatus(s.employees.status))
    .sort((a, b) => positionRank(a.position) - positionRank(b.position))[0] ?? null
  // contact_number is closed to `authenticated` by the employees column
  // grant — read separately with the service-role client. This is the one
  // place a plain guard reads another employee's PII: the whole point of
  // the card is handing them their own site supervisor's phone number, so
  // the read must keep working; only the client for it changes. Gate: guard
  // viewing their own home, or an admin previewing via ?as= (`if (!isGuard
  // && !isAdminViewer) redirect('/dashboard')` in
  // app/dashboard/reports/guard/page.tsx).
  const supervisorPhone = picked?.employees?.id
    ? (await loadEmployeePii(
        [picked.employees.id as string],
        ['contact_number'],
        piiGate,
      )).get(picked.employees.id)?.contact_number ?? null
    : null
  return {
    detachmentId: det.id,
    detachmentName: det.name ?? null,
    address,
    mapHref: buildMapHref(det.latitude ?? null, det.longitude ?? null),
    shift: emp.shift ?? null,
    supervisorName: picked?.employees?.full_name ?? null,
    supervisorEmployeeId: picked?.employees?.id ?? null,
    supervisorPhone,
    supervisorRole: picked?.position ?? null,
    detachmentPhone: site?.contact_number ?? null,
  }
}
