// lib/pagasa/export.ts
// Pure CSV row builder for the typhoon layer's sites-under-signal list.
// *-export.ts naming keeps it outside the rate-limit-enforcement scan glob
// (consistent with lib/trouble/export.ts). Type-only import → client-safe.
import type { TyphoonSite } from './sites-under-signal'

// [OOS] clientNameById (optional) adds a "Client" column from the already-loaded
// showcase client list so the export is actionable for ops.
export function typhoonCsvRows(sites: TyphoonSite[], clientNameById?: Map<string, string>): string[][] {
  const header = ['Site', ...(clientNameById ? ['Client'] : []), 'Province', 'Signal No.', 'On duty', 'Authorized']
  const rows = sites
    .slice()
    .sort((a, b) => b.level - a.level || a.name.localeCompare(b.name))
    .map((s) => [
      s.name,
      ...(clientNameById ? [clientNameById.get(s.clientId ?? '') ?? ''] : []),
      s.province, String(s.level), String(s.onDuty), String(s.authorized),
    ])
  return [header, ...rows]
}
