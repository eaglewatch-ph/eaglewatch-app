// lib/website-leads/proposal-signatory-server.ts
// Reads the proposal signature block (name + title) from the settings table.
//
// SERVER-ONLY. The name lives in the database, never in the repo. The service-role
// client is used on purpose: the proposal PDF route and the emailProposal action
// both run server-side, and a settings read must not depend on the caller's
// session (a cron or public form could reach this path too).

import 'server-only'

import { createAdminClient } from '@/lib/supabase/admin'
import {
  PROPOSAL_SIGNATORY_DEFAULT_TITLE,
  PROPOSAL_SIGNATORY_FALLBACK_NAME_KEY,
  PROPOSAL_SIGNATORY_NAME_KEY,
  PROPOSAL_SIGNATORY_TITLE_KEY,
  resolveProposalSignatory,
  type ProposalSignatory,
} from '@/lib/website-leads/proposal-signatory'

const KEYS = [
  PROPOSAL_SIGNATORY_NAME_KEY,
  PROPOSAL_SIGNATORY_TITLE_KEY,
  PROPOSAL_SIGNATORY_FALLBACK_NAME_KEY,
]

/**
 * The signature block for the outbound proposal letter + cover email.
 * name: setting proposal_signatory_name, else ddo_ops_manager_name minus its
 * honorific, else '' (the block then renders without a name).
 * title: setting proposal_signatory_title, else the default title.
 * A settings read failure degrades to the same blank-name block instead of
 * blocking the send.
 */
export async function getProposalSignatory(): Promise<ProposalSignatory> {
  try {
    const sb = createAdminClient()
    const { data, error } = await sb.from('app_settings').select('key, value').in('key', KEYS)
    if (error) throw error
    const settings: Record<string, string | null> = {}
    for (const row of (data ?? []) as Array<{ key: string; value: string | null }>) {
      settings[row.key] = row.value
    }
    return resolveProposalSignatory(settings)
  } catch (err) {
    console.error('[website-leads/proposal-signatory] settings read failed', { error: err })
    return { name: '', title: PROPOSAL_SIGNATORY_DEFAULT_TITLE }
  }
}
