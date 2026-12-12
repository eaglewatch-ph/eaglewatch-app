import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { parseEmailList, isLikelyValidEmail } from '@/lib/reports/incident-recipients'

export const IDOF_ACCOUNTING_EXTRA_EMAILS_KEY = 'idof.accounting_extra_emails'

/** Read + parse + validate the optional non-app accounting email list. Never throws. */
export async function getIdofAccountingExtraEmails(supabase: SupabaseClient): Promise<string[]> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (supabase as any)
    .from('app_settings').select('value').eq('key', IDOF_ACCOUNTING_EXTRA_EMAILS_KEY).maybeSingle()
  const raw = (data?.value as string | undefined) ?? ''
  return parseEmailList(raw).filter((e) => isLikelyValidEmail(e))
}

/** Read the RAW (unparsed) app_setting value — for prefilling the settings editor. Never throws. */
export async function getIdofAccountingExtraEmailsRaw(supabase: SupabaseClient): Promise<string> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (supabase as any)
    .from('app_settings').select('value').eq('key', IDOF_ACCOUNTING_EXTRA_EMAILS_KEY).maybeSingle()
  return (data?.value as string | undefined) ?? ''
}

/**
 * Pure: split a free-text email list into valid / invalid entries, and
 * produce the normalized (deduped, comma-joined) string to save. Dedup is
 * case-insensitive; first-seen casing wins. No I/O.
 */
export function partitionAccountingEmails(raw: string): { valid: string[]; invalid: string[]; normalized: string } {
  const entries = parseEmailList(raw)
  const valid: string[] = []
  const invalid: string[] = []
  const seen = new Set<string>()
  for (const e of entries) {
    if (!isLikelyValidEmail(e)) {
      invalid.push(e)
      continue
    }
    const key = e.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    valid.push(e)
  }
  return { valid, invalid, normalized: valid.join(', ') }
}
