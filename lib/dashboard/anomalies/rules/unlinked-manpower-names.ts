import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { loadSlotPhones, loadTempOutPhones, withSlotPhones, withTempOutPhones } from '@/lib/manpower/guard-phones'
import { NO_NAME_LABEL } from '@/lib/manpower/guard-name'

const KEY = 'unlinked-manpower-names'
const LABEL = 'Typed manpower names with no employee link'
// Deep-link straight into the review panel (auto-expands) — no drill page.
const DRILL = '/dashboard/admin/master-lists/stores?panel=unlinked'
const CLASSIFICATION = 'operations' as const
const MAX_ITEMS = 100
const PHONES_FAILED_SUBTITLE = 'partial — phone numbers could not be read; rows with a number but no name may be missing'

// A branch_guard_slots / temp_out_guards row holding a typed guard_name with
// employee_id NULL is invisible to every employee-keyed page (GADC exams,
// rosters, profiles). Resolve via the Unlinked Slots panel on the stores
// masterlist — the rule self-clears as rows are linked or cleared.
export const unlinkedManpowerNamesRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute({ supabase }): Promise<AnomalyResult> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const supa = supabase as any
    try {
      const [slotsRes, tempRes] = await Promise.all([
        supa.from('branch_guard_slots')
          .select('detachment_id, slot_number, guard_name')
          .is('employee_id', null)
          .limit(1000),
        supa.from('temp_out_guards')
          .select('id, detachment_id, guard_name')
          .is('employee_id', null)
          .limit(1000),
      ])
      if (slotsRes.error || tempRes.error) throw slotsRes.error ?? tempRes.error
      // Phone columns are closed to the session client (migration F2): merge them from the gated RPCs. A failed read is
      // logged by the loader and leaves phones null, so a name-less number may drop out: the result is then marked `partial`.
      const [slotPhoneLoad, tempPhoneLoad] = await Promise.all([loadSlotPhones(supa), loadTempOutPhones(supa)])

      const hasText = (v: string | null) => !!v && v.trim() !== ''
      type SlotRow = { detachment_id: string; slot_number: number; guard_name: string | null; guard_phone: string | null }
      type TempRow = { id: string; detachment_id: string | null; guard_name: string | null; guard_phone: string | null }
      const slots = withSlotPhones((slotsRes.data ?? []) as Omit<SlotRow, 'guard_phone'>[], slotPhoneLoad.phones)
        .filter((s) => hasText(s.guard_name) || hasText(s.guard_phone))
      const temps = withTempOutPhones((tempRes.data ?? []) as Omit<TempRow, 'guard_phone'>[], tempPhoneLoad.phones)
        .filter((t) => hasText(t.guard_name) || hasText(t.guard_phone))

      const detIds = Array.from(new Set([
        ...slots.map((s) => s.detachment_id),
        ...temps.map((t) => t.detachment_id).filter((x): x is string => !!x),
      ]))
      const dets = await selectInChunks<{ id: string; name: string }>(detIds, (chunk) =>
        supa.from('detachments').select('id, name').in('id', chunk))
      const detName = new Map(dets.map((d) => [d.id, d.name]))

      const items: AnomalyItem[] = [
        ...slots.map((s): AnomalyItem => ({
          id: `${s.detachment_id}:${s.slot_number}`,
          name: s.guard_name || s.guard_phone || NO_NAME_LABEL,
          subText: `${detName.get(s.detachment_id) ?? 'Unknown store'} · slot ${s.slot_number}`,
          href: DRILL,
          severity: 'warn',
        })),
        ...temps.map((t): AnomalyItem => ({
          id: t.id,
          name: t.guard_name || t.guard_phone || NO_NAME_LABEL,
          subText: `${t.detachment_id ? (detName.get(t.detachment_id) ?? 'Unknown store') : 'No branch'} · temporary out`,
          href: DRILL,
          severity: 'warn',
        })),
      ].slice(0, MAX_ITEMS)

      // Count from the FULL filtered sets, not the display-capped items list —
      // capping the count froze the card at 100 while 105 rows existed live.
      const count = slots.length + temps.length
      const phonesFailed = slotPhoneLoad.failed || tempPhoneLoad.failed
      return {
        key: KEY, label: LABEL, classification: CLASSIFICATION,
        count,
        severity: count > 0 ? 'warn' : 'ok',
        items,
        drillHref: DRILL,
        ...(phonesFailed
          ? { partial: true, subtitle: PHONES_FAILED_SUBTITLE, subtitleTone: 'danger' as const }
          : { subtitle: count > 0 ? 'Link them on the stores masterlist review panel' : undefined }),
      }
    } catch {
      return {
        key: KEY, label: LABEL, classification: CLASSIFICATION,
        count: 0, severity: 'ok', items: [], drillHref: DRILL, unavailable: true,
      }
    }
  },
}
