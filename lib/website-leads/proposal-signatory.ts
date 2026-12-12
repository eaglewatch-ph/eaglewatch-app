// Owner-editable constants for the outbound client proposal (letter + cover email).

// Signature block on the proposal letter + cover email. Only the job title has a
// default in code (a title is not personal); the NAME is never kept in the repo.
// It is read from the settings table at send time — see
// lib/website-leads/proposal-signatory-server.ts.
export const PROPOSAL_SIGNATORY_DEFAULT_TITLE = 'Senior Operations Manager'

export type ProposalSignatory = { name: string; title: string }

// Settings keys behind the signature block. The proposal-specific pair wins;
// the Duty Detail Order operations-manager name is the fallback for the name.
export const PROPOSAL_SIGNATORY_NAME_KEY = 'proposal_signatory_name'
export const PROPOSAL_SIGNATORY_TITLE_KEY = 'proposal_signatory_title'
export const PROPOSAL_SIGNATORY_FALLBACK_NAME_KEY = 'ddo_ops_manager_name'

/** Strip a leading "Mr. " / "Ms. " / "Mrs. " — the DDO setting carries the honorific, a letter signature does not. */
export function stripHonorific(name: string): string {
  return name.replace(/^\s*(?:mrs?|ms)\.?\s+/i, '').trim()
}

/**
 * Pure resolver for the signature block from raw settings values.
 * name: proposal_signatory_name if non-blank, else ddo_ops_manager_name with its
 * honorific stripped, else '' (callers render the block without a name).
 * title: proposal_signatory_title if non-blank, else the default title.
 */
export function resolveProposalSignatory(
  settings: Partial<Record<string, string | null>>,
): ProposalSignatory {
  const own = settings[PROPOSAL_SIGNATORY_NAME_KEY]?.trim() ?? ''
  const fallback = stripHonorific(settings[PROPOSAL_SIGNATORY_FALLBACK_NAME_KEY] ?? '')
  const title = settings[PROPOSAL_SIGNATORY_TITLE_KEY]?.trim() ?? ''
  return {
    name: own !== '' ? own : fallback,
    title: title !== '' ? title : PROPOSAL_SIGNATORY_DEFAULT_TITLE,
  }
}

// The reply-to inbox(es) and the business mobile are private env, not constants: see
// lib/website-leads/proposal-contact.ts (PROPOSAL_REPLY_TO, PROPOSAL_CONTACT_MOBILE).

// Logo shown in the cover-email header. Served from the public marketing site
// (the customer-facing brand home) rather than the internal app domain.
export const PROPOSAL_LOGO_URL = 'https://eaglewatch.ph/logo.png'
