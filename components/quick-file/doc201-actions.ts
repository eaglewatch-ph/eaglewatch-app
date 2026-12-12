'use server'

// Filing-time 201 lookup for ONE guard, behind the shared quick-file modal.
//
// Scoped deliberately: a supervisor must not be able to probe arbitrary guard
// IDs for document status, so the guard's detachment is checked against the
// caller's accessible set before anything is returned. A guard outside the
// caller's scope and a guard that doesn't exist return the identical
// 'Guard not found.' error — the two cases must be indistinguishable, or a
// supervisor could enumerate valid guard IDs by watching which error comes
// back.

import { withRateLimit } from '@/lib/rate-limit/wrap'
import { requireSupervisorOrAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { todayPHT } from '@/lib/datetime/pht'
import { getDoc201TypeMap, getDoc201Records, getDoc201PendingSubmissions, doc201WindowStartIso } from '@/lib/doc201/read'
import { lescRecords } from '@/lib/doc201/portal-rows'
import { DOC201_LESC_KEY } from '@/lib/doc201/expiry'
import { buildGuardDoc201Summary, type GuardDoc201Summary } from '@/lib/doc201/guard-summary'

type Result = { ok: true; summary: GuardDoc201Summary } | { error: string }

const NOT_FOUND: Result = { error: 'Guard not found.' }

/**
 * withRateLimit passes (user, ...args) to the handler — user is the
 * resolved auth user; the actual action args follow.
 */
async function _getGuardDoc201Summary(
  _user: { id: string },
  input: { guardId: string },
): Promise<Result> {
  // Role + scope check.
  const access = await requireSupervisorOrAdmin()
  const supabase = await createClient()

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: emp, error } = await (supabase as any)
    .from('employees')
    .select('id, detachment_id, license_expiry_date')
    .eq('id', input.guardId)
    .maybeSingle()
  if (error) {
    console.error('[doc201] getGuardDoc201Summary employees read failed', { error })
    return { error: 'Could not load this guard.' }
  }
  if (!emp) return NOT_FOUND

  if (!access.isAdmin && !access.detachmentIds.includes(emp.detachment_id)) {
    return NOT_FOUND
  }

  const today = todayPHT()
  try {
    const typeMap = await getDoc201TypeMap(supabase)
    // LESC (employees.license_expiry_date) is a sixth pseudo-doc, sourced
    // outside employee_document_records — every other 201 surface folds it
    // in via lescRecords() (Documents tab, admin overview, supervisor
    // expiring-files page) and this callout must too, or a guard whose ONLY
    // lapse is their security licence gets no filing-time warning at all.
    //
    // LESC has no pending_renewal_id column to key a "renewal already
    // submitted" exclusion off (lescRecords() sets none) — that state lives
    // in doc201_renewal_submissions, keyed by document_types.key =
    // 'security_license', which getDoc201PendingSubmissions() already maps
    // to the 'lesc' grid key. So look it up separately and stamp it onto the
    // LESC record before merging, the same way getDoc201Records already
    // carries pending_renewal_id for the five record-backed types — without
    // this, a guard who already filed a licence renewal would get a false
    // "chase me" flag, exactly the false alarm this callout exists to avoid.
    //
    // Only fetch it when the guard actually has a licence date on file (LESC
    // backfill is still sparse — see portal-rows.ts's gridKeysForRows note)
    // so the common case (no license_expiry_date) stays a single extra
    // query, not a mandatory third round trip.
    const [records, pendingSubs] = await Promise.all([
      getDoc201Records(supabase, [input.guardId], typeMap),
      emp.license_expiry_date
        ? getDoc201PendingSubmissions(supabase, [input.guardId], doc201WindowStartIso(0))
        : Promise.resolve([]),
    ])
    // Only a LIVE pending submission suppresses the flag — a rejected one
    // must not hide the lapse (the guard still needs a fresh renewal), so
    // the sinceIsoForRejected window above is irrelevant here; we only ever
    // look at 'pending' rows.
    const pendingLescId =
      pendingSubs.find((s) => s.status === 'pending' && s.docKey === DOC201_LESC_KEY)?.id ?? null
    const lesc = lescRecords([{ id: emp.id, licenseExpiryDate: emp.license_expiry_date }])
      .map((r) => ({ ...r, pendingRenewalId: pendingLescId }))
    const guardRecords = [...records, ...lesc].map((r) => ({
      docKey: r.docKey,
      expiryDate: r.expiryDate,
      pendingRenewalId: r.pendingRenewalId,
    }))
    return { ok: true, summary: buildGuardDoc201Summary(guardRecords, today) }
  } catch (e) {
    // getDoc201TypeMap throws deliberately (read.ts: "a failure must be
    // loud") — but this callout is progressive enhancement, so it must never
    // block filing. Log so a genuine outage doesn't read identically to
    // "this guard has no lapsed docs" (matches getDoc201LastImport's
    // degrade-with-a-log pattern).
    console.error('[doc201] getGuardDoc201Summary read failed', { error: e })
    return { ok: true, summary: { expired: [], expiring: [] } }
  }
}

export const getGuardDoc201Summary = withRateLimit(null, _getGuardDoc201Summary)
