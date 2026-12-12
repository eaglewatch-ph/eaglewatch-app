// Pure — soft parse-time warnings for store contact emails whose format or
// domain looks wrong. Never blocks an import; surfaced in the preview's
// existing "Parse warnings" section.
import { isValidEmail, emailHasDomain, RGM_EMAIL_DOMAIN, OM_OC_EMAIL_DOMAIN } from '@/lib/mcdo-stores/validation'
import type { NormalizedStoreRow, ParseWarning } from './types'

type Check = { field: keyof NormalizedStoreRow; label: string; domain: string }
const CHECKS: Check[] = [
  { field: 'rgm_email', label: 'RGM', domain: RGM_EMAIL_DOMAIN },
  { field: 'om_email', label: 'OM', domain: OM_OC_EMAIL_DOMAIN },
  { field: 'oc_email', label: 'OC', domain: OM_OC_EMAIL_DOMAIN },
]

export function emailDomainWarnings(rows: NormalizedStoreRow[]): ParseWarning[] {
  const out: ParseWarning[] = []
  for (const r of rows) {
    for (const { field, label, domain } of CHECKS) {
      const value = (r[field] ?? '') as string
      if (!value.trim()) continue // blank is fine (OM/OC are often empty)
      const rowRef = `${r.store_code} ${r.store_name}`.trim()
      if (!isValidEmail(value)) {
        out.push({ sheet: null, rowRef, reason: `${label} email looks malformed`, raw: value, rescuable: false })
      } else if (!emailHasDomain(value, domain)) {
        out.push({ sheet: null, rowRef, reason: `${label} email domain looks unexpected (expected @${domain})`, raw: value, rescuable: false })
      }
    }
  }
  return out
}
