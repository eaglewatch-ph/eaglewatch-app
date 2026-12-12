import { createClient } from '@/lib/supabase/server'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { loadEmployeePii } from '@/lib/employees/pii-lookup'
import { addDaysPHT, diffDaysPHT } from '@/lib/datetime/pht'

export type Birthday = { id: string; name: string; date: string; daysUntil: number }

/** Pure: days until the next occurrence of birthDate's MM-DD from `today`, and whether
 *  that falls within `days` (e.g. this week). Returns null for empty/invalid input. */
export function birthdayWindow(
  birthDate: string | null,
  today: string,
  days = 7,
): { daysUntil: number; inWindow: boolean } | null {
  if (!birthDate || birthDate.length < 10) return null
  const mmdd = birthDate.slice(5, 10) // 'MM-DD'
  // diffDaysPHT is engine-stable: a Feb 29 in a non-leap year is Mar 1 on every engine (it is NaN on
  // JavaScriptCore with a raw `new Date('2026-02-29T12:00:00Z')`). NaN here = a genuinely invalid MM-DD.
  const year = Number(today.slice(0, 4))
  const ymd = (y: number) => `${String(y).padStart(4, '0')}-${mmdd}`
  let daysUntil = diffDaysPHT(today, ymd(year))
  if (Number.isNaN(daysUntil)) return null
  if (daysUntil < 0) daysUntil = diffDaysPHT(today, ymd(year + 1))
  if (Number.isNaN(daysUntil)) return null
  return { daysUntil, inWindow: daysUntil >= 0 && daysUntil < days }
}

const chunk = <T,>(a: T[], n = 50): T[][] =>
  Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n))

/** Guards in scope with a birthday in the next `days`. */
export async function getBirthdaysForDetachments(detIds: string[], days = 7): Promise<Birthday[]> {
  if (detIds.length === 0) return []
  const supabase = await createClient()
  const today = getRequestTodayPHT()
  const inactive = new Set<string>(EMPLOYEE_INACTIVE_STATUSES)
  const out: Birthday[] = []
  for (const ids of chunk(detIds)) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data } = await (supabase as any)
      .from('employees').select('id, full_name, status')
      .in('detachment_id', ids)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rows = ((data ?? []) as any[]).filter((r) => !inactive.has(r.status))
    if (!rows.length) continue

    // birth_date is closed to `authenticated` by the employees column grant
    // — read separately with the service-role client. This card is reached
    // via requireSupervisorOrAdminPage() in supervisors-portal/page.tsx.
    // Only the MM-DD is ever needed for the card, so the real birth YEAR
    // never leaves this function: `date` below is the next occurrence date
    // (this year or next), not the guard's actual date of birth.
    const piiByGuard = await loadEmployeePii(
      rows.map((r) => r.id as string),
      ['birth_date'],
      'requireSupervisorOrAdminPage() in supervisors-portal/page.tsx',
    )
    for (const r of rows) {
      const w = birthdayWindow(piiByGuard.get(r.id)?.birth_date ?? null, today, days)
      if (w?.inWindow) {
        const nextDate = addDaysPHT(today, w.daysUntil)
        out.push({ id: r.id, name: r.full_name ?? 'Guard', date: nextDate, daysUntil: w.daysUntil })
      }
    }
  }
  out.sort((a, b) => a.daysUntil - b.daysUntil)
  return out
}
