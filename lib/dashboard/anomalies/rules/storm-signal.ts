// lib/dashboard/anomalies/rules/storm-signal.ts
import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import { fetchPagasaStatus } from '@/lib/pagasa/fetch'
import { resolveProvince } from '@/lib/pagasa/provinces'
import { buildSignalsByProvince } from '@/lib/pagasa/signals'
import { selectStormAffected, canonicalProvinceName, type DetachmentPoint } from './storm-signal-pure'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'

const KEY = 'storm-signal'
const LABEL = 'Detachments under a storm signal'
const DRILL = '/dashboard/admin/anomalies/storm-signal'
const CLASSIFICATION = 'deployment' as const

export const stormSignalRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute({ supabase }): Promise<AnomalyResult> {
    const base = {
      key: KEY,
      label: LABEL,
      classification: CLASSIFICATION,
      drillHref: DRILL,
    }

    // fetchPagasaStatus never throws — on any upstream failure it returns a quiet
    // status (active:false), which the guard below treats as "no active storm".
    const status = await fetchPagasaStatus()
    if (!status.active || status.signals.length === 0) {
      return { ...base, count: 0, severity: 'ok', items: [] }
    }

    // Fetch active geocoded detachments
    const { data, error } = await (supabase as any)
      .from('detachments')
      .select('id, name, latitude, longitude')
      .in('status', [...DETACHMENT_ACTIVE_STATUSES])
      .not('latitude', 'is', null)
      .not('longitude', 'is', null)

    if (error) {
      return { ...base, count: 0, severity: 'ok', items: [], unavailable: true }
    }

    const dets: DetachmentPoint[] = (data ?? []).map((d: any) => ({
      id: d.id,
      name: d.name,
      lat: d.latitude,
      lng: d.longitude,
    }))

    const signalsByProvince = buildSignalsByProvince(status.signals)

    // Returns a display-case canonical province (e.g. "Metro Manila"); selectStormAffected
    // re-normalizes it to match the signalsByProvince keys built the same way above.
    const provinceFor = (lat: number, lng: number): string | null => {
      const p = resolveProvince(lat, lng)
      return p ? canonicalProvinceName(p) : null
    }

    const affected = selectStormAffected(dets, signalsByProvince, provinceFor)

    const items: AnomalyItem[] = affected
      .sort((a, b) => b.level - a.level || a.name.localeCompare(b.name))
      .map((a) => ({
        id: a.id,
        name: a.name,
        subText: `${a.province} · Signal No. ${a.level}${status.cyclone ? ` (${status.cyclone.name})` : ''}`,
        // ?focus= is not yet wired in the detachments page; kept here so D4
        // drill can link to the row — harmless today, wirable later.
        href: `/dashboard/admin/clients/detachments?focus=${a.id}`,
        severity: a.level >= 3 ? ('danger' as const) : ('warn' as const),
      }))

    const count = items.length
    const severity = items.some((i) => i.severity === 'danger') ? 'danger' : count > 0 ? 'warn' : 'ok'
    return { ...base, count, severity, items }
  },
}
