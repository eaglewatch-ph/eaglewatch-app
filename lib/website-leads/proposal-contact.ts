// lib/website-leads/proposal-contact.ts — reply-to inbox(es) and business mobile for the client proposal.
// Read from env only (like recipients.ts): the addresses and the number are not kept in the code. There is
// deliberately NO built-in fallback: an unset or empty variable throws ProposalContactConfigError, and the
// callers report the failure (emailProposal returns it as an error; the PDF route turns it into its error page).
import 'server-only'

export class ProposalContactConfigError extends Error {
  readonly envKey: string
  constructor(envKey: string, what: string) {
    super(`${envKey} is not set or is empty: no ${what} for the client proposal`)
    this.name = 'ProposalContactConfigError'
    this.envKey = envKey
  }
}

/** Reply-to inbox(es) for the proposal cover email, from PROPOSAL_REPLY_TO (comma-separated). The first one is the primary. */
export function proposalReplyTo(): string[] {
  const parsed = (process.env.PROPOSAL_REPLY_TO ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  if (parsed.length === 0) throw new ProposalContactConfigError('PROPOSAL_REPLY_TO', 'reply-to address')
  return parsed
}

/** Business mobile printed on the cover email and the letter, from PROPOSAL_CONTACT_MOBILE. */
export function proposalContactMobile(): string {
  const mobile = (process.env.PROPOSAL_CONTACT_MOBILE ?? '').trim()
  if (mobile === '') throw new ProposalContactConfigError('PROPOSAL_CONTACT_MOBILE', 'contact mobile number')
  return mobile
}
