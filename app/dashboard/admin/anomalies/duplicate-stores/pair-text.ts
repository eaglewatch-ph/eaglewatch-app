// Pure formatting for the Possible-duplicate-stores drill. Everything returned
// is plain data (it crosses the server -> client boundary); timestamps render as
// PHT days via phtDateOf / formatTimestampDatePHT, never a UTC slice.
import { phtDateOf, formatTimestampDatePHT } from '@/lib/datetime/pht'
import type { PairView, DismissedPairView, StoreActivity } from '@/lib/dashboard/duplicate-stores'
import { ACTIVITY_WINDOW_DAYS } from '@/lib/dashboard/duplicate-stores'
import { formatDistance } from '@/lib/detachments/similar-names'

export type PairRow = { id: string; aId: string; bId: string; aName: string; bName: string; name: string; href: string; bHref: string; subText: string }
export type DismissedRow = PairRow & { dismissedBy: string; dismissedOn: string; dismissedAt: string; note: string | null }

const storeHref = (id: string) => `/dashboard/admin/clients/detachments/${id}`
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

export function storeLine(
  label: 'A' | 'B',
  s: { name: string; status: string; created_at: string | null },
  act: StoreActivity | undefined,
): string {
  const a = act ?? { onDuty: 0, soundoffs60d: 0, lastSoundoff: null, posts: 0 }
  const created = s.created_at ? phtDateOf(s.created_at) : '—'
  const windowText = `${plural(a.soundoffs60d, 'sound-off')} (${ACTIVITY_WINDOW_DAYS} d)`
  const soundoffs = a.soundoffs60d === 0
    ? `no sound-offs in ${ACTIVITY_WINDOW_DAYS} d`
    : a.lastSoundoff
      ? `${windowText}, last ${formatTimestampDatePHT(a.lastSoundoff, { month: 'short' })}`
      : windowText
  return `${label}: ${s.status.replace('_', ' ')} · created ${created} · ${a.onDuty} on duty · ${soundoffs} · ${plural(a.posts, 'post')}`
}

/** Spec §5 evidence: the distance on its own (the reason only carries it for some matches), or "no pin". */
export function distanceText(km: number | null): string {
  return km === null ? 'no pin' : `${formatDistance(km)} apart`
}

export function pairRow(p: PairView, activity: Map<string, StoreActivity>): PairRow {
  return {
    id: p.key, aId: p.a.id, bId: p.b.id, aName: p.a.name, bName: p.b.name,
    name: `${p.a.name} ↔ ${p.b.name}`,
    href: storeHref(p.a.id),
    bHref: storeHref(p.b.id),
    subText: [p.pair.reason, distanceText(p.pair.distanceKm), storeLine('A', p.a, activity.get(p.a.id)), storeLine('B', p.b, activity.get(p.b.id))].join(' · '),
  }
}

export function dismissedRow(p: DismissedPairView, activity: Map<string, StoreActivity>): DismissedRow {
  return {
    ...pairRow(p, activity),
    dismissedBy: p.dismissedByName ?? 'an admin',
    dismissedOn: formatTimestampDatePHT(p.dismissal.dismissed_at, { month: 'short' }),
    dismissedAt: p.dismissal.dismissed_at, // raw ISO: pins the exact revision for Undo
    note: p.dismissal.note,
  }
}
