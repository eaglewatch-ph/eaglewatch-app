import type { DmcPdfProps } from './pdf/DmcPdf'

export const DMC_SNAPSHOT_VERSION = 1

/** Extra E9: the chart a DMC was generated with, stored on dmc_documents.render_props. */
export function toDmcSnapshot(props: DmcPdfProps): { v: 1; props: DmcPdfProps } {
  return { v: DMC_SNAPSHOT_VERSION, props }
}

export function fromDmcSnapshot(raw: unknown): DmcPdfProps | null {
  if (!raw || typeof raw !== 'object') return null
  const s = raw as { v?: unknown; props?: unknown }
  if (s.v !== DMC_SNAPSHOT_VERSION || !s.props || typeof s.props !== 'object') return null
  const p = s.props as Partial<DmcPdfProps>
  if (typeof p.title !== 'string' || (typeof p.storeGroup !== 'string' && typeof p.storeGroup !== 'number')
    || !Array.isArray(p.dates) || !Array.isArray(p.guards)
    // dailyTotals is a record (work_date -> hours), NOT an array: requiring an array made every real snapshot read back as
    // "unreadable" and sent signing and the bundle back to live DTR (caught by the store-groups e2e).
    || typeof p.dailyTotals !== 'object' || p.dailyTotals === null || Array.isArray(p.dailyTotals)) return null
  return p as DmcPdfProps
}

/** Decision D5: a stored snapshot pins the whole chart; NULL / unreadable rows render live. */
export async function propsForStoredDoc(
  raw: unknown,
  live: () => Promise<DmcPdfProps>,
): Promise<{ props: DmcPdfProps; source: 'snapshot' | 'live' }> {
  const snap = fromDmcSnapshot(raw)
  if (snap) return { props: snap, source: 'snapshot' }
  if (raw != null) console.error('[dmc] unreadable render_props snapshot; rendering live')
  return { props: await live(), source: 'live' }
}
