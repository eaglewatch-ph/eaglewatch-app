// Pure CSV row builder for the critically-short (red) export. Filters to
// health==='red' so it works whether or not the caller pre-applied the
// critically_short preset (the bar passes the preset filter; the chip export
// does not). The Detachment Commander name/contact ride along from MapRow's
// existing embed — no extra query needed. NO server imports — unit-tested.
import type { MapRow } from './pin-record'

export const CRITICALLY_SHORT_CSV_HEADER = [
  'Site', 'Client', 'Area', 'City', 'Authorized', 'On-duty', 'Gap', 'Commander', 'Commander contact',
] as const

export function buildCriticallyShortRows(rows: MapRow[]): string[][] {
  const body: string[][] = []
  for (const r of rows) {
    if (r.health !== 'red') continue
    if (!r.name) continue
    const authorized = r.authorized ?? 0
    const onDuty = r.on_duty ?? 0
    const gap = Math.max(0, authorized - onDuty)
    body.push([
      r.name,
      r.client_name ?? '',
      r.area ?? '',
      r.city ?? '',
      String(authorized),
      String(onDuty),
      String(gap),
      r.dc_name ?? '',
      r.dc_contact ?? '',
    ])
  }
  return [[...CRITICALLY_SHORT_CSV_HEADER], ...body]
}
