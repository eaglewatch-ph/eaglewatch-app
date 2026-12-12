// lib/website-leads/recipients.ts — funnel → recipient email list.
// Read from env only (set in Vercel without a deploy). There is deliberately NO built-in
// fallback address: an unset or empty variable throws LeadRecipientsConfigError, and each
// caller keeps the lead row and reports the failed notification (see the cron routes).
import 'server-only'

export type LeadFunnel = 'inquiry' | 'application'

const ENV_KEY: Record<LeadFunnel, string> = {
  inquiry: 'LEADS_INQUIRY_RECIPIENTS',
  application: 'LEADS_APPLICATION_RECIPIENTS',
}

export class LeadRecipientsConfigError extends Error {
  readonly funnel: LeadFunnel
  readonly envKey: string
  constructor(funnel: LeadFunnel) {
    const envKey = ENV_KEY[funnel]
    super(`${envKey} is not set or has no addresses: no lead notification recipients for the ${funnel} funnel`)
    this.name = 'LeadRecipientsConfigError'
    this.funnel = funnel
    this.envKey = envKey
  }
}

export function recipientsFor(funnel: LeadFunnel): string[] {
  const raw = process.env[ENV_KEY[funnel]] ?? ''
  const parsed = raw.split(',').map((s) => s.trim()).filter(Boolean)
  if (parsed.length === 0) throw new LeadRecipientsConfigError(funnel)
  return parsed
}
