'use server'

// The address text of a renewal proposal reaches a browser ONLY through this file, one row at a time, behind its own fresh gate (plan R10):
// the list payloads carry labels. Every export here is a remotely callable server action, so shared helpers live in address-shared.ts.
import { revalidatePath } from 'next/cache'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { withRateLimit } from '@/lib/rate-limit/wrap'
import { createAdminClient } from '@/lib/supabase/admin'
import {
  parseAddressDecision, isAddressDocType, ADDRESS_CHECK_UNAVAILABLE, ADDRESS_CHANGED, ADDRESS_NOT_DECIDABLE, ADDRESS_ALREADY_DECIDED,
  type AddressDecisionInput, type HomeAddress,
} from '@/lib/doc201/renewal-address'
import { isStaleClaim } from '@/lib/doc201/renewal'
import { addressSnapshot, loadAddressOnFile } from '@/lib/doc201/renewal-address-server'
import { checkOnFileUnchanged, finishAddress, readAddressRow, waitingAmong } from './address-shared'

const ADMIN_PATH = '/dashboard/admin/deployment/expiring-files'
const NOT_FOUND = 'Submission not found.'
const NOT_LISTED = 'That city is not in the managed city list — pick a listed city.'
const SAVE_FAILED = 'Could not save the address decision. Please retry.'

export type RenewalAddressDetail = {
  /** `proposal`: the uploader proposed a different address (the F4 decision). `check`: a pending address document with no proposal; the approver checks the
   *  document against the address on file (`proposed` is all null). `correction`: the approver typed a different address when approving it; it is decided
   *  here like a proposal (`proposed` is what the approver typed). */
  mode: 'proposal' | 'check' | 'correction'
  /** `pending`: the submission awaits approval (the choice rides on Approve). `waiting`: approved / import-closed, decided via Decide. */
  state: 'pending' | 'waiting'
  /** What the uploader proposed, or the approver typed (normalized as stored); all null in `check` mode. */
  proposed: HomeAddress
  /** The address on file (cleaned, as the database compares it): also the compare-and-swap baseline the decision must send back. */
  onFile: HomeAddress
  /** The on-file address differs from the one the uploader answered against. */
  changedSinceUpload: boolean
}

/** The proposed and on-file addresses of ONE submission, for the reviewer who can decide it: fresh deployment-edit gate, eligibility (pending, or waiting by
 *  the one rule) and a fresh read every time. A view-only admin, or a row that is not decidable, gets an error and no address. */
export const loadRenewalAddressDetail = withRateLimit(null, async (
  _user,
  input: { submissionId: string },
): Promise<{ ok: true; data: RenewalAddressDetail } | { error: string }> => {
  const gateRes = await requireAdminSectionEdit('deployment', 'review renewal addresses')
  if (!gateRes.ok) return { error: gateRes.error }
  const admin = createAdminClient()

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: sub, error: subErr } = await (admin as any)
    .from('doc201_renewal_submissions').select('id, status, claim_id, decided_at, employee_id, document_types!document_type_id(key)').eq('id', input.submissionId).maybeSingle()
  if (subErr) { console.error('[doc201] address detail submission read failed', { code: subErr.code }); return { error: ADDRESS_CHECK_UNAVAILABLE } }
  if (!sub) return { error: NOT_FOUND }
  const dt = Array.isArray(sub.document_types) ? sub.document_types[0] : sub.document_types
  const typeKey: string | null = typeof dt?.key === 'string' ? dt.key : null
  // A stale claim is shown (and approved) as pending in the queue: its attempt never applied, so no durable event exists for the waiting rule to name.
  const status: string = isStaleClaim({ status: sub.status, claim_id: sub.claim_id ?? null, decided_at: sub.decided_at ?? null }, Date.now()) ? 'pending' : sub.status

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: row, error: rowErr } = await (admin as any)
    .from('doc201_renewal_address')
    .select('address_check, address_decision, proposed_street, proposed_barangay, proposed_city, proposed_province, address_on_file_hash')
    .eq('submission_id', sub.id).maybeSingle()
  if (rowErr) { console.error('[doc201] address detail read failed', { code: rowErr.code }); return { error: ADDRESS_CHECK_UNAVAILABLE } }
  const proposal = !!row && row.address_check === 'different' && !row.address_decision
  const hasDecidedProposal = !!row && row.address_check === 'different'

  let mode: RenewalAddressDetail['mode']
  let state: 'pending' | 'waiting'
  let proposed: HomeAddress
  if (proposal) {
    mode = 'proposal'
    if (status === 'pending') state = 'pending'
    else {
      const waiting = await waitingAmong(admin, [sub.id])
      if (!waiting) return { error: ADDRESS_CHECK_UNAVAILABLE }
      if (!waiting.has(sub.id)) return { error: ADDRESS_NOT_DECIDABLE }
      state = 'waiting'
    }
    proposed = { street: row.proposed_street ?? null, barangay: row.proposed_barangay ?? null, city: row.proposed_city ?? null, province: row.proposed_province ?? null }
  } else if (hasDecidedProposal) {
    return { error: ADDRESS_NOT_DECIDABLE }
  } else if (status === 'pending') {
    // No proposal: an address document is checked by the approver against the address on file (nothing of the proposed side exists).
    if (!typeKey || !isAddressDocType(typeKey)) return { error: ADDRESS_NOT_DECIDABLE }
    mode = 'check'; state = 'pending'
    proposed = { street: null, barangay: null, city: null, province: null }
  } else {
    // A correction the approver typed: decidable only while the ONE waiting rule names it (published, owned, undecided). The typed address is read
    // here, for this row, behind this gate; no list payload ever carries it.
    const waiting = await waitingAmong(admin, [sub.id])
    if (!waiting) return { error: ADDRESS_CHECK_UNAVAILABLE }
    if (!waiting.has(sub.id)) return { error: ADDRESS_NOT_DECIDABLE }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: typed, error: typedErr } = await (admin as any)
      .from('doc201_renewal_address_approval').select('approver_check, new_street, new_barangay, new_city, new_province').eq('submission_id', sub.id).maybeSingle()
    if (typedErr) { console.error('[doc201] address detail correction read failed', { code: typedErr.code }); return { error: ADDRESS_CHECK_UNAVAILABLE } }
    if (!typed || typed.approver_check !== 'corrected') return { error: ADDRESS_NOT_DECIDABLE }
    mode = 'correction'; state = 'waiting'
    proposed = { street: typed.new_street ?? null, barangay: typed.new_barangay ?? null, city: typed.new_city ?? null, province: typed.new_province ?? null }
  }

  let onFile: HomeAddress | null
  try {
    onFile = await loadAddressOnFile(sub.employee_id, 'loadRenewalAddressDetail: requireAdminSectionEdit(deployment)')
  } catch {
    console.error('[doc201] address on file read failed')
    return { error: ADDRESS_CHECK_UNAVAILABLE }
  }
  if (!onFile) return { error: ADDRESS_CHECK_UNAVAILABLE }
  return {
    ok: true,
    data: {
      mode,
      state,
      proposed,
      onFile,
      // only a proposal carries the snapshot of the address the uploader answered against
      changedSinceUpload: mode === 'proposal' ? addressSnapshot(sub.employee_id, onFile) !== row.address_on_file_hash : false,
    },
  }
})

/** The address decision for a WAITING row (approved, or closed by an import, with a different address no one decided). Pending rows are decided on
 *  Approve, never here; the database function refuses anything outside doc201_renewal_address_waiting() as well. */
export const decideRenewalAddress = withRateLimit(null, async (
  user,
  input: { submissionId: string } & AddressDecisionInput,
): Promise<{ ok: true; address: 'applied' | 'kept_old' } | { error: string }> => {
  const gateRes = await requireAdminSectionEdit('deployment', 'decide renewal addresses')
  if (!gateRes.ok) return { error: gateRes.error }
  const parsed = parseAddressDecision(input)
  if ('error' in parsed) return { error: parsed.error }
  const admin = createAdminClient()

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: sub, error: subErr } = await (admin as any)
    .from('doc201_renewal_submissions').select('id, employee_id').eq('id', input.submissionId).maybeSingle()
  if (subErr) { console.error('[doc201] decide address submission read failed', { code: subErr.code }); return { error: ADDRESS_CHECK_UNAVAILABLE } }
  if (!sub) return { error: NOT_FOUND }

  const row = await readAddressRow(admin, sub.id)
  if (!row.ok) return { error: ADDRESS_CHECK_UNAVAILABLE }
  // The decision on a proposal (an undecided `different` row), else on an approver's correction (a legacy row or a `same` row can carry one). The database
  // refuses what is not waiting, and answers no_approval_row for a submission with no check row (finishAddress reports it as not decidable).
  if (row.row?.address_check === 'different' && row.row.address_decision) return { error: ADDRESS_NOT_DECIDABLE }
  const decideSource: 'proposal' | 'correction' = row.row?.address_check === 'different' ? 'proposal' : 'correction'
  const waiting = await waitingAmong(admin, [sub.id])
  if (!waiting) return { error: ADDRESS_CHECK_UNAVAILABLE }
  if (!waiting.has(sub.id)) return { error: ADDRESS_NOT_DECIDABLE }

  if (parsed.value.decision === 'applied') {
    const fresh = await checkOnFileUnchanged(sub.employee_id, parsed.value.expected, 'decideRenewalAddress: requireAdminSectionEdit(deployment)')
    if (fresh === 'changed') return { error: ADDRESS_CHANGED }
    if (fresh === 'unavailable') return { error: ADDRESS_CHECK_UNAVAILABLE }
  }
  const outcome = await finishAddress(admin, { submissionId: sub.id, employeeId: sub.employee_id, userId: user.id, plan: parsed.value, source: decideSource })
  revalidatePath(ADMIN_PATH)
  if (outcome === 'applied' || outcome === 'kept_old') return { ok: true, address: outcome }
  if (outcome === 'changed') return { error: ADDRESS_CHANGED }
  if (outcome === 'city_not_listed') return { error: NOT_LISTED }
  if (outcome === 'not_decidable') return { error: ADDRESS_NOT_DECIDABLE }
  if (outcome === 'already_decided') return { error: ADDRESS_ALREADY_DECIDED }
  return { error: SAVE_FAILED }
})
