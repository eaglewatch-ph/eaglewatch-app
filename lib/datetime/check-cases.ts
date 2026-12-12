// Cases for the admin real-device check page (/dashboard/admin/health/datetime, spec §6.4).
// A fixed subset of the frozen fixture's matrix (same ids), so server, phone and CI compare
// the same cases. No clock read: fixed instants only.
import { formatPhtDateTime, PHT_DATETIME_PRESETS, type PhtDateTimePreset, type PhtDateTimeOptions } from './pht-datetime'

const INSTANTS = [
  { label: 'i00-pht-2005-sun', iso: '2026-10-04T12:05:09Z' },
  { label: 'i01-pht-midnight', iso: '2026-10-03T16:00:00Z' },
  { label: 'i07-2digit-day-1digit-hour', iso: '2026-10-14T01:07:00Z' },
] as const
export const CHECK_INSTANT_ISO = INSTANTS[0].iso
const VARIANTS: { opts: PhtDateTimeOptions; tag: string }[] = [
  { opts: {}, tag: 'h12=unset|tz=unset' },
  { opts: { hour12: false }, tag: 'h12=false|tz=unset' },
]

export const CHECK_CASES = (Object.keys(PHT_DATETIME_PRESETS) as PhtDateTimePreset[]).flatMap((preset) =>
  INSTANTS.flatMap((inst) => VARIANTS.map((v) => ({ id: `${preset}|${v.tag}|${inst.label}|string`, preset, opts: v.opts, iso: inst.iso, label: `${preset} · ${v.opts.hour12 === false ? '24h' : '12h'} · ${inst.label.slice(4)}` }))),
)

export function serverRows() {
  return CHECK_CASES.map((c) => ({ id: c.id, label: c.label, server: formatPhtDateTime(c.iso, c.preset, c.opts) }))
}

export function compareCases(server: { id: string; server: string }[], browser: Record<string, string>) {
  return server.map((s) => {
    const b = Object.prototype.hasOwnProperty.call(browser, s.id) ? browser[s.id] : null
    return { id: s.id, ok: b !== null && b === s.server, server: s.server, browser: b }
  })
}

const PATH = '/dashboard/admin/health/datetime'
const HOST_RE = /^[a-z0-9.-]+(?::\d+)?$/i
export function checkPageUrl(h: { get(name: string): string | null }): string {
  const host = (h.get('x-forwarded-host') ?? h.get('host') ?? '').split(',')[0].trim()
  if (!HOST_RE.test(host)) return PATH
  const proto = (h.get('x-forwarded-proto') ?? '').split(',')[0].trim() || (/^(localhost|127\.)/.test(host) ? 'http' : 'https')
  return `${proto === 'http' ? 'http' : 'https'}://${host}${PATH}`
}
