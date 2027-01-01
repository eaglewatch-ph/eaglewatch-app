'use server'

import { retiredRefMessage } from '@/lib/storage/retired-ref-error'
import { isDuplicateClientSubmission } from '@/lib/supabase/idempotency'
import { safeExtension } from '@/lib/storage/safe-extension'
import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser, requireUser } from '@/lib/auth'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { phtLocalToIso } from '@/lib/datetime/pht'
import { parseFiledAt } from '@/lib/uir/late-filing'
import { gateGuardUirFiling, gateGuardUirResubmit } from '@/lib/reports/filing-gates'
import { recordFilingFromForm } from '@/lib/ai-grammar/record-filing'
import { UIR_NARRATIVE_FIELDS } from '@/lib/reports/narrative-fields'
import { buildNarrativePatch } from '@/lib/reports/narrative-patch'
import { UIR_NARRATIVE_SELECT, explainZeroRowUpdate, pickNarrative } from '@/lib/reports/narrative-save'
import type { NarrativeValues } from '@/lib/reports/narrative-fields'
import { isUuid } from '@/lib/uuid'
import { mediaPath } from '@/lib/storage/media-ref'

const GUARD_CONFLICT_MESSAGE =
  'Your supervisor updated this report while you were revising it. Reload to see their changes — your draft is kept.'

const FILING_CHECK_FAILED_MESSAGE = 'Could not confirm whether this report was already saved. Please try again.'

const LIST_PATH = '/dashboard/reports/guard/uir'

// authz-ok: self-scoped — guard row resolved via gateGuardUirFiling (aliasMatchOr(user.id)).
export async function submitGuardUIR(
  _prevState: { error?: string },
  formData: FormData
): Promise<{ error?: string; message?: string; retryAfter?: number }> {
  const supabase = await createClient()
  // Local JWT verification (requireUser) instead of a supabase.auth.getUser()
  // network round-trip — a self-scoped field submission, exactly the class
  // lib/auth.ts documents as safe for local verification (only account edits /
  // impersonation keep the full check).
  // No signed-in user: throw the signed-out Error, never redirect (Next would navigate the tab away and unmount the form, #2034).
  const user = await requireUser({ signedOut: 'throw' })

  const clientSubmissionId = (formData.get('client_submission_id') as string) || null

  // Idempotency probe (PWA PR3b) + guard lookup are independent reads — one
  // parallel round-trip instead of two sequential ones (guards submit from
  // field phones; every serial ~40ms Supabase hop is felt). If we've already
  // filed this exact queued/replayed submission, return the original success
  // NOW — before the rate-limit gate — so a replay is a free no-op.
  // The guard lookup is gateGuardUirFiling (lib/reports/filing-gates.ts — the
  // old inline employees query + "No Guard record" check moved there with the
  // same result and message; the one checkFilingGrammar consults). It re-calls
  // createClient/requireUser (local claims, cheap). Both reads still start
  // together and the probe RESULT is checked first, so a replay wins over a
  // gate denial (P2-8), and an unreadable probe is retryable before any gate
  // denial or write. Order is unchanged: replay -> guard lookup -> rate limit.
  const [existing, g] = await Promise.all([
    clientSubmissionId
      ? supabase
          .from('guard_uirs').select('id').eq('client_submission_id', clientSubmissionId).eq('submitted_by', user.id).maybeSingle()
          .then((r) => ({ data: r.data, failed: Boolean(r.error) }))
      : Promise.resolve({ data: null, failed: false }),
    gateGuardUirFiling(),
  ])
  // A failed probe never falls through to the gate: a permanent denial there could fail a report that is already saved.
  if (existing.failed) return { error: FILING_CHECK_FAILED_MESSAGE, retryAfter: 30 }
  if (existing.data) {
    revalidatePath(LIST_PATH)
    redirect(`${LIST_PATH}?flash=uir_submitted`)
  }
  // A failed guard read is retryable: hand retryAfter back (AFTER the replay short-circuit, so a landed report stays a success)
  // so the offline replay handler keeps the queued UIR instead of failing it for good (#2096).
  if (!g.ok && g.reason === 'unverified') return { error: g.error, retryAfter: g.retryAfter }
  if (!g.ok) return { error: g.error }
  const guard = { id: g.employeeId }

  // Rate limit: 30/hr per guard. Gate stays AFTER the idempotency
  // short-circuit above (replay = free no-op) and before the photo upload.
  const limit = await gate('uir_submit', `user:${user.id}`, { userId: user.id })
  if (!limit.allowed) return rateLimitError(limit, 'uir_submit')

  // Risk code + incident type are mandatory — they drive every downstream
  // dashboard (risk distribution, monthly trend, classification reports).
  // Hidden inputs don't get HTML5 `required` enforcement, so the front-end
  // can land an empty value here; reject it before insert.
  const riskCategory  = (formData.get('risk_category') as string) || ''
  const incidentType  = (formData.get('incident_type') as string) || ''
  if (!riskCategory) return { error: 'Please pick a risk code.' }
  if (!incidentType) return { error: 'Please pick an incident type.' }
  // The post decides the client (trg_guard_uirs_client_id, #2666): no post, no client. The form's hidden input is not enforced by browsers.
  const detachmentId = formData.get('detachment_id')
  if (!isUuid(detachmentId)) return { error: 'Please pick your post.' }

  // Photos: prefer browser-direct URLs (`photo_urls` JSON array). Fall back
  // to legacy server-side multipart upload if the form still ships files.
  let photoPaths: string[] = []
  const photoUrlsJson = formData.get('photo_urls') as string | null
  if (photoUrlsJson) {
    try { const arr = JSON.parse(photoUrlsJson); if (Array.isArray(arr)) photoPaths = arr.filter((s) => typeof s === 'string') } catch { /* fall through */ }
  }
  if (photoPaths.length === 0) {
    const photoFiles = formData.getAll('photos') as File[]
    for (const photo of photoFiles) {
      if (!photo || photo.size === 0) continue
      const ext = safeExtension(photo, 'jpg')
      const path = `uir/${user.id}/${Date.now()}-${Math.random().toString(36).slice(2)}.${ext}`
      const { error: uploadErr } = await supabase.storage
        .from('photos')
        .upload(path, photo, { contentType: photo.type })
      if (uploadErr) return { error: `Photo upload failed: ${uploadErr.message}` }
      photoPaths.push(mediaPath({ bucket: 'photos', key: path }))
    }
  }

  // The form posts a PHT wall-clock ("YYYY-MM-DDTHH:mm"). Anchor it to +08:00
  // here — an unlabelled value lands in the timestamptz column as UTC, i.e. 8h
  // late. Idempotent, so a value that already names its zone passes through.
  const incidentDate = phtLocalToIso(formData.get('incident_date') as string)
  if (!incidentDate) return { error: 'Please give the incident date and time.' }

  // When the guard tapped Submit (kept through an offline replay). Invalid ⇒ omitted; the insert trigger then stamps now() and
  // clamps anything future or older than the offline queue window, so a hand-crafted value gains nothing.
  const filedAt = parseFiledAt(formData.get('filed_at'))

  const insertRow = {
    guard_id: guard.id,
    submitted_by: user.id,
    client_submission_id: clientSubmissionId,
    // store_id is not sent: the post (detachment_id) decides the client via trg_guard_uirs_client_id (#2666).
    detachment_id: detachmentId as string,
    // McDo roving post: the store the guard picked. Never validated against the post's list here (a stale pick from an offline queue must not
    // refuse the report): the BEFORE INSERT trigger drops a pick that is not on the list. A malformed value is dropped so it cannot fail the insert.
    mcdo_store_id: isUuid(formData.get('mcdo_store_id')) ? (formData.get('mcdo_store_id') as string) : null,
    incident_date: incidentDate,
    incident_type: incidentType,
    risk_category: riskCategory,
    who_text: (formData.get('who_text') as string) || null,
    what_text: (formData.get('what_text') as string) || null,
    when_text: (formData.get('when_text') as string) || null,
    where_text: (formData.get('where_text') as string) || null,
    why_text: (formData.get('why_text') as string) || null,
    how_text: (formData.get('how_text') as string) || null,
    actions_taken: (formData.get('actions_taken') as string) || null,
    agency_notified: formData.get('agency_notified') === 'on',
    guard_controllable: formData.get('guard_controllable') === 'on',
    photo_urls: photoPaths,
    email_recipients: (formData.get('email_recipients') as string) || null,
    latitude: formData.get('latitude') ? Number(formData.get('latitude')) : null,
    longitude: formData.get('longitude') ? Number(formData.get('longitude')) : null,
    ...(filedAt ? { filed_at: filedAt } : {}),
  }

  // The new row's id is only needed to record a filing-time grammar check, so
  // RETURNING is requested only when the grammar token is present — requests
  // without it make the exact same single INSERT as before. (The guard's own
  // SELECT policy "guard_uirs: read scoped" admits the row: submitted_by = uid.)
  const wantsId = Boolean(formData.get('__grammar_token'))
  const insertQuery = supabase.from('guard_uirs').insert(insertRow as never)
  const { data: inserted, error: insertErr } = wantsId
    ? await insertQuery.select('id').single()
    : await insertQuery

  if (insertErr) {
    // A racing replay (same id) lost the unique index → the report exists; treat as success. Success ONLY if the row holding this
    // client id is this caller's own (the SELECT policy also admits rows this account did not file, so visible is not proof THIS filing
    // saved). An unreadable answer is retryable; no own row is a permanent refusal (no retryAfter: the replay keeps the draft).
    if (isDuplicateClientSubmission(insertErr)) {
      const usedByAnother = { error: 'This report could not be saved because its form ID is already used by another filing. Open a new report form and file it again.' }
      if (!clientSubmissionId) return usedByAnother
      const { data: own, error: ownReadError } = await supabase
        .from('guard_uirs').select('id').eq('client_submission_id', clientSubmissionId).eq('submitted_by', user.id).maybeSingle()
      if (ownReadError) return { error: FILING_CHECK_FAILED_MESSAGE, retryAfter: 30 }
      if (own) {
        revalidatePath(LIST_PATH)
        redirect(`${LIST_PATH}?flash=uir_submitted`)
      }
      return usedByAnother
    }
    // Any other unique index (a colliding uir_ref, #723) means nothing was saved.
    if ((insertErr as { code?: string }).code === '23505') return { error: 'Your report was not saved. Please try again.' }
    return { error: retiredRefMessage(insertErr) ?? insertErr.message }
  }

  // Filing-time AI grammar provenance (spec §17.5.3): a complete no-op when
  // the hidden grammar fields are absent (build never runs). Best-effort,
  // never throws, never changes the redirect. A create's narrative_rev is
  // always 0. `saved` is read from the payload this action just wrote.
  await recordFilingFromForm(formData, {
    kind: 'uir', surface: 'uir-submit', actor: user.id,
    build: () => {
      const saved: Record<string, string | null> = {}
      for (const field of UIR_NARRATIVE_FIELDS) saved[field] = (insertRow as Record<string, unknown>)[field] as string | null
      return { target: { reportId: (inserted as { id: string }).id, narrativeRev: 0 }, saved }
    },
  })

  revalidatePath(LIST_PATH)
  redirect(`${LIST_PATH}?flash=uir_submitted`)
}

// authz-ok: self-scoped — selects with .eq('submitted_by', user.id), so a
// foreign id returns "not yours" before any UPDATE.
export async function resubmitGuardUIR(
  id: string,
  _prevState: { error?: string; success?: boolean },
  formData: FormData
): Promise<{ error?: string; success?: boolean; message?: string; retryAfter?: number; narrativeRev?: number; narrative?: NarrativeValues }> {
  const supabase = await createClient()
  // Local JWT verification — same rationale as submitGuardUIR above.
  const user = await getAuthUser()
  if (!user) return { error: 'Not authenticated.' }

  // Rate limit: shares uir_submit bucket (30/hr per guard) — resubmissions
  // count against the same quota as fresh submissions.
  const limit = await gate('uir_submit', `user:${user.id}`, {
    userId: user.id,
    resourceType: 'guard_uir',
    resourceId: id,
  })
  if (!limit.allowed) return rateLimitError(limit, 'uir_submit')

  // Verify the UIR belongs to this guard and is currently for_revision —
  // gateGuardUirResubmit (the old inline query + checks, same messages). It
  // re-calls getAuthUser (cheap local claims); the rate limit above stays
  // BEFORE it, so the denial order (rate limit, THEN ownership/status) is as before.
  const g = await gateGuardUirResubmit(id)
  if (!g.ok) return { error: g.error }
  const existing = g.row

  // Risk + incident type are required (see submitGuardUIR for rationale).
  const riskCategory  = (formData.get('risk_category') as string) || ''
  const incidentType  = (formData.get('incident_type') as string) || ''
  if (!riskCategory) return { error: 'Please pick a risk code.' }
  if (!incidentType) return { error: 'Please pick an incident type.' }

  const np = buildNarrativePatch(formData, UIR_NARRATIVE_FIELDS)
  if (!np.ok) return { error: np.error }

  // Update the UIR content + flip status to pending
  const patch: Record<string, unknown> = {
    review_status: 'pending',
    revision_count: (existing.revision_count ?? 0) + 1,
    revised_at: new Date().toISOString(),
    // PHT wall-clock → instant (see submitGuardUIR). `?? undefined` keeps the
    // existing "blank field leaves the column untouched" behaviour below.
    incident_date: phtLocalToIso(formData.get('incident_date') as string) ?? undefined,
    incident_type: incidentType,
    risk_category: riskCategory,
    when_text: (formData.get('when_text') as string) || null,
    ...np.changed,
    agency_notified: formData.get('agency_notified') === 'on',
    guard_controllable: formData.get('guard_controllable') === 'on',
  }
  // Remove undefined values
  Object.keys(patch).forEach((k) => patch[k] === undefined && delete patch[k])

  let q = (supabase as any).from('guard_uirs').update(patch as never).eq('id', id).is('deleted_at', null)
  if (np.expectedRev !== null) q = q.eq('narrative_rev', np.expectedRev)
  const { data: updated, error } = await q.select(UIR_NARRATIVE_SELECT)
  if (error) return { error: error.message }
  const row = (updated as Record<string, unknown>[] | null)?.[0]
  if (!row) {
    return { error: await explainZeroRowUpdate(supabase, 'guard_uirs', id, np.expectedRev, GUARD_CONFLICT_MESSAGE) }
  }

  // `saved` comes from `row` — the UPDATE ... RETURNING result already in
  // scope (the persisted state), never from formData. No extra read.
  await recordFilingFromForm(formData, {
    kind: 'uir', surface: 'uir-resubmit', actor: user.id,
    build: () => ({
      target: { reportId: id, narrativeRev: Number(row.narrative_rev) },
      saved: pickNarrative(row, UIR_NARRATIVE_FIELDS),
    }),
  })

  revalidatePath('/dashboard/reports/guard/uir')
  revalidatePath(`/dashboard/reports/guard/uir/${id}`)
  return { success: true, narrativeRev: Number(row.narrative_rev), narrative: pickNarrative(row, UIR_NARRATIVE_FIELDS) }
}
