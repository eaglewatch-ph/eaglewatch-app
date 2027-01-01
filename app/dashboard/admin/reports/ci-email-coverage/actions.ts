'use server'

// CI Email Coverage — the ONE write this page owns: a narrow update of a
// client's three CI email lists. Site-level saves reuse patchDetachmentFields
// (data-completeness/actions.ts) — do not duplicate it here.
//
// Deliberately NOT updateClient: that is a whole-form write (name, DMC, logo,
// DDO…) and calling it with a partial FormData would wipe those fields.

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { parseEmailList, invalidEmails } from '@/lib/detachments/remediation'
import { diffFields } from '@/lib/detachments/diff-fields'

const EMAIL_KEYS = ['client_email_recipients', 'client_email_cc', 'client_email_bcc'] as const

export async function updateClientCiEmails(
  id: string,
  input: { recipients: string; cc: string; bcc: string },
): Promise<{ ok: true } | { error: string }> {
  await requireAdmin()
  // Same write gate as the company page (updateClient): the report lives under
  // Reports, but this row IS client data.
  const editGate = await requireSectionEdit('clients')
  if (!editGate.ok) return { error: editGate.error }
  if (!id) return { error: 'Missing client id' }

  const supabase = await createClient()
  // Rate-limit per user: this is an inline editor on a 91-row worklist where
  // the intended workflow is save-expand-save down the list, so a stuck key
  // or a scripted loop is a plausible write burst. Mirrors the per-user gate
  // on the sibling admin one-off in clients/idof/actions.ts.
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated.' }
  const limit = await gate('default_server_action', `user:${user.id}`, {
    userId: user.id, resourceType: 'client', resourceId: id,
  })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }

  const parse = (raw: string, label: string): { list: string[] } | { error: string } => {
    const list = parseEmailList(raw.trim())
    const bad = invalidEmails(list)
    if (bad.length > 0) return { error: `${bad.length} invalid ${label} address(es): ${bad.join(', ')}` }
    return { list }
  }
  const rec = parse(input.recipients, 'recipient')
  if ('error' in rec) return rec
  const cc = parse(input.cc, 'CC')
  if ('error' in cc) return cc
  const bcc = parse(input.bcc, 'BCC')
  if ('error' in bcc) return bcc

  // Pre-update snapshot for the per-field audit diff (field NAMES only are
  // ever logged — no-PII rule in lib/audit-log.ts).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  // The stored recipient lists are read by the server, after requireAdmin() above.
  const { data: before } = await (createAdminClient() as any)
    .from('clients').select(EMAIL_KEYS.join(', ')).eq('id', id).single()

  const payload = {
    client_email_recipients: rec.list,
    client_email_cc: cc.list,
    client_email_bcc: bcc.list,
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (supabase as any).from('clients').update(payload).eq('id', id)
  if (error) return { error: error.message }

  if (before) {
    const changes = diffFields(before as Record<string, unknown>, payload, [...EMAIL_KEYS])
    if (changes.length > 0) {
      await logAuditEvent({
        action: AUDIT_ACTIONS.client.update,
        resourceType: 'client',
        resourceId: id,
        metadata: { fields: changes.map((c) => c.field), source: 'ci_email_coverage' },
      })
    }
  }

  // no revalidatePath — ClientEmailEditor safe-refreshes (one render per click). /companies is
  // dynamic and the refresh clears the client router cache, so it is not stale either.
  return { ok: true }
}
