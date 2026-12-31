import type { SupabaseClient } from '@supabase/supabase-js'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import type { EmployeeQueryNarrowing } from '@/lib/employees/pii-lookup'
import { loadGuardPickerPhones } from '@/lib/manpower/guard-phones'

/**
 * The eligible set for the slot picker: every CURRENT guard — see the roster
 * query below for why it is "all except the terminal statuses" rather than a
 * whitelist.
 *
 * Applied to the roster read on the session client and, by slot-actions, to the one-guard number read an SA slot pick makes. The picker's
 * own number read (guard_picker_phones) states the same predicate in SQL.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const activeGuards: EmployeeQueryNarrowing = (q: any) =>
  q
    .eq('employee_type', 'guard')
    .not('status', 'in', `(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`)

export interface GuardOption {
  id: string
  full_name: string
  guard_code: string | null
  phone: string | null
  detachment_name: string | null
}

export interface GuardOptionsLoad {
  options: GuardOption[]
  /** The picker's number read failed: every option has phone null. Picks stay correct (the server resolves the number); only the owner hint is missing. */
  pickerPhonesFailed: boolean
  /** The guard list read failed: `options` is empty or cut short, so a guard missing from it may well exist. */
  rosterFailed: boolean
}

export async function loadGuardOptions(supabase: SupabaseClient): Promise<GuardOptionsLoad> {
  // PostgREST enforces a *server-side* `max-rows` ceiling (1000 on this
  // project) that an explicit `.limit()` cannot exceed — so the old
  // `.limit(10000)` silently capped the eligible set at the first 1000
  // guards by name, hiding every active guard whose name sorts past
  // ~row 1000 (active roster is ~1700 and growing: "[name removed]" #1019,
  // "[name removed]" #1333, "[name removed]" were all invisible in the slot picker).
  // Page through with `.range()` instead — each request stays under the
  // ceiling — and concatenate so the full active roster reaches the
  // client-side filter. We advance by the number of rows actually
  // returned (not by PAGE) and stop only on an empty page, so the loop is
  // correct even if the server ceiling is smaller than PAGE.
  type Row = {
    id: string
    full_name: string | null
    guard_code: string | null
    detachments: { name: string } | null
  }

  const PAGE = 1000
  const rows: Row[] = []
  let rosterFailed = false
  let from = 0
  // Hard stop well above any plausible roster size — a finite table makes
  // the empty-page break the real terminator; this just guards against a
  // pathological server config that never returns an empty page.
  while (from < 100_000) {
    // Show every CURRENT guard — exclude only the 5 truly-terminal statuses
    // (EMPLOYEE_INACTIVE_STATUSES, applied by `activeGuards` above). The old
    // whitelist ('on_duty','issued_assignment_order','floating','reserve')
    // silently hid ~157 current guards: everyone on leave, the AWOL states,
    // suspended/under_investigation, the pipeline (new_guard/for_ojt/
    // for_interview) AND even 'borrowed' (an actively-working status) — so they
    // were unsearchable in the Group Reliever slot picker. A reliever is chosen
    // manually here, so match the "active workforce = all except terminal" rule
    // and let the picker find any current guard.
    const { data, error } = await activeGuards(
      supabase
        .from('employees')
        .select('id, full_name, guard_code, detachments!detachment_id(name)'),
    )
      .order('full_name')
      .order('id') // deterministic tiebreaker so offset paging never skips/dupes a name collision
      .range(from, from + PAGE - 1)

    if (error) {
      console.error('[guard-options-loader] guard list read failed', { code: error.code, error })
      rosterFailed = true
      break
    }
    const page = (data ?? []) as unknown as Row[]
    rows.push(...page)
    if (page.length === 0) break
    from += page.length
  }

  // contact_number is closed to `authenticated` by the employees column grant, and an SA may see only the numbers of guards under a client
  // it may edit (#2448, owner decision E). guard_picker_phones decides that IN THE DATABASE, for the signed-in caller, in the same statement
  // that reads the number: the admin tier gets every current guard, an SA only the guards whose client it holds right now, anyone else
  // nothing. The page gate admits the caller to the picker; it does not hand this read a client list, so an assignment revoked (or a guard
  // transferred) while the page loads cannot leave a number behind. A failed read shows the guards without numbers, never hides the picker.
  const { phones, failed: pickerPhonesFailed } = await loadGuardPickerPhones(supabase)

  const options = rows.map((e) => ({
    id: e.id,
    full_name: e.full_name ?? 'Unnamed',
    guard_code: e.guard_code ?? null,
    phone: phones.get(e.id) ?? null,
    detachment_name: e.detachments?.name ?? null,
  }))
  return { options, pickerPhonesFailed, rosterFailed }
}
