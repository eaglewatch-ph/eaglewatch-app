// "Test send" for the McDo UIR Stats admin page (plan Task 13): classification + AI pre-send for the chosen rows, then the payload
// is posted to the EagleWatch TEST form only. No lease, no claim, no change to any delivery state: the only database writes are
// the two test-attempt RPCs (`mcdo_test_begin_attempt` before the POST, `mcdo_test_finish_attempt` after).
// Imported by actions.ts (a 'use server' module), so everything here is plain server code behind the admin gate.
// Logs: constant messages + ids only (h14), never UIR text or form addresses.
import 'server-only'

import { createAdminClient } from '@/lib/supabase/admin'
import { todayPHT } from '@/lib/datetime/pht'
import { isUuid } from '@/lib/uuid'
import { definitionFingerprint, resolveQuestions } from '@/lib/mcdo-form/definition'
import { fetchFormDefinition, submitResponse, type SubmitOutcome } from '@/lib/mcdo-form/forms-client'
import { incidentPht } from '@/lib/mcdo-form/incident-time'
import { createLoader } from '@/lib/mcdo-form/load'
import { resolveMcdoType } from '@/lib/mcdo-form/mapping'
import { buildAnswers } from '@/lib/mcdo-form/payload'
import { buildChainDecisions, classifyReceived } from '@/lib/mcdo-form/classify'
import { runAiPresend } from '@/lib/mcdo-form/ai-presend'
import { mcdoTargetConfig, validateTestFormUrl, type FormUrlError } from '@/lib/mcdo-form/targets'
import type { FormDefinition, McdoStatus } from '@/lib/mcdo-form/types'
import { TEST_SEND_NOTE, type McdoResult, type TestSendData, type TestSendRow } from './types'

export const MAX_TEST_ROWS = 20
/** The AI pre-send may use this long for the whole batch. */
const AI_BUDGET_MS = 100_000
/** No new POST after this long (the page allows five minutes). */
const RUN_BUDGET_MS = 240_000
const GAP_MS = 1_000

export const FORM_URL_MESSAGES: Record<FormUrlError, string> = {
  invalid_url: 'That is not a web address.',
  not_https: 'The test form address must start with https://.',
  host_not_allowed: 'The test form address must be a Microsoft Forms address (forms.office.com, forms.cloud.microsoft or forms.microsoft.com).',
  missing_id: 'The test form address has no form id (the id= part).',
  same_as_mcdo: "That is McDo's own form. Use an EagleWatch-owned test form.",
}

export type TestSendDeps = {
  fetchImpl?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>

const FINISH: Record<SubmitOutcome['kind'], { outcome: 'sent' | 'rejected' | 'throttled' | 'uncertain'; status: TestSendRow['status'] }> = {
  sent: { outcome: 'sent', status: 'sent' },
  rejected: { outcome: 'rejected', status: 'rejected' },
  form_closed: { outcome: 'rejected', status: 'form_closed' },
  throttled: { outcome: 'throttled', status: 'throttled' },
  network_presend: { outcome: 'throttled', status: 'network' },
  uncertain: { outcome: 'uncertain', status: 'uncertain' },
}

function httpStatusOf(o: SubmitOutcome): number | null {
  if (o.kind === 'sent') return 200
  if (o.kind === 'form_closed') return 403
  if (o.kind === 'network_presend') return null
  return o.httpStatus
}

/** The next `n` rows the sender would pick: new lane first, then backlog (oldest incident day, filed time, id). */
async function pickNext(admin: Row, n: number): Promise<string[]> {
  const out: string[] = []
  for (const lane of ['new', 'backlog'] as const) {
    if (out.length >= n) break
    const { data, error } = await admin
      .from('uir_mcdo_sends')
      .select('uir_id')
      .eq('lane', lane)
      .in('state', ['queued', 'awaiting_ai', 'received'])
      .order('incident_day', { ascending: true })
      .order('filed_at', { ascending: true })
      .order('uir_id', { ascending: true })
      .limit(n - out.length)
    if (error) throw new Error('mcdo-uir-stats: next rows read failed')
    out.push(...((data ?? []) as Array<{ uir_id: string }>).map((r) => r.uir_id))
  }
  return out
}

export async function runTestSend(
  args: { actorId: string; uirIds?: string[]; nextN?: number },
  deps: TestSendDeps = {},
): Promise<McdoResult<TestSendData>> {
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const started = now()

  // ---- input
  const requested = args.uirIds
  if (requested && requested.length > 0) {
    if (requested.length > MAX_TEST_ROWS) return { error: `Test at most ${MAX_TEST_ROWS} reports at a time.` }
    if (!requested.every(isUuid) || new Set(requested).size !== requested.length) return { error: 'One of the chosen reports is not valid.' }
  } else if (args.nextN !== undefined) {
    if (!Number.isInteger(args.nextN) || args.nextN < 1 || args.nextN > MAX_TEST_ROWS) {
      return { error: `Choose between 1 and ${MAX_TEST_ROWS} reports.` }
    }
  } else {
    return { error: 'Choose which reports to test, or how many of the next ones.' }
  }

  const admin = createAdminClient() as Row

  // ---- the test target, re-checked now (also checked when it was saved)
  const { data: targets, error: targetsError } = await admin.from('mcdo_form_targets').select('target, form_url, form_id, approved_hash')
  if (targetsError) return { error: 'Could not read the form settings. Reload and try again.' }
  const testRow = (targets as Row[] | null)?.find((t) => t.target === 'test')
  const mcdoRow = (targets as Row[] | null)?.find((t) => t.target === 'mcdo')
  if (!testRow?.form_url) return { error: 'Save a test form address first (Form definition card).' }
  const mcdoFormId = mcdoTargetConfig()?.formId ?? (typeof mcdoRow?.form_id === 'string' ? mcdoRow.form_id : null)
  const checked = validateTestFormUrl(testRow.form_url, mcdoFormId)
  if (!checked.ok) return { error: FORM_URL_MESSAGES[checked.error] }
  const cfg = checked.cfg

  // ---- the test form's live definition must be the approved one
  const fetched = await fetchFormDefinition(cfg, deps.fetchImpl)
  if (!fetched.ok) return { error: 'Could not read the test form. Check its address and try again.' }
  const def: FormDefinition = fetched.def
  const fingerprint = definitionFingerprint(def)
  if (!testRow.approved_hash || testRow.approved_hash !== fingerprint) {
    return { error: "Approve the test form's current definition first (Form definition card: refresh, review the changes, approve)." }
  }
  const resolved = resolveQuestions(def)
  if (!resolved.ok) return { error: 'The test form is missing questions the sender needs. Use a copy of the McDo form.' }
  const q = resolved.q

  // ---- which rows
  let ids: string[]
  try {
    ids = requested && requested.length > 0 ? requested : await pickNext(admin, args.nextN as number)
  } catch (error) {
    console.error('[mcdo-uir-stats] test send could not list rows', { error })
    return { error: 'Could not list the next reports. Reload and try again.' }
  }
  if (ids.length === 0) return { error: 'No reports are waiting to be sent.' }

  // ---- classification + AI pre-send for those rows (the same steps the sender runs first)
  const prepNotes: string[] = []
  try {
    await classifyReceived({ limit: ids.length, uirIds: ids, nowIso: new Date(now()).toISOString() })
  } catch (error) {
    console.error('[mcdo-uir-stats] test send classify failed', { error })
    prepNotes.push('The classifier could not run; the reports were tested as they are.')
  }
  try {
    const report = await runAiPresend({ uirIds: ids, maxCalls: ids.length, deadline: now() + AI_BUDGET_MS })
    if (report.applied > 0) prepNotes.push(`The AI tidied ${report.applied} report${report.applied === 1 ? '' : 's'}; the fix is applied to the real UIR text.`)
    if (report.paused) prepNotes.push('The AI tidy-up paused (see the Overview tab); nothing was sent untidied.')
  } catch (error) {
    console.error('[mcdo-uir-stats] test send AI pre-send failed', { error })
    prepNotes.push('The AI tidy-up could not run; the reports were tested as they are.')
  }

  // ---- build and post, one at a time
  const loader = createLoader(admin)
  const mappings = await loader.mappings()
  const todayPht = todayPHT()
  const results: TestSendRow[] = []
  let stopped = false
  let lastPostAt: number | null = null

  for (const uirId of ids) {
    if (stopped || now() - started > RUN_BUDGET_MS) {
      results.push({ uirId, status: 'not_run' })
      continue
    }
    const { data: sendRows } = await admin
      .from('uir_mcdo_sends')
      .select('uir_id, state, input_rev, chain_group, status_source, mcdo_status, override_mcdo_type, is_update')
      .eq('uir_id', uirId)
    const send = (sendRows as Row[] | null)?.[0]
    const facts = (await loader.uirFacts([uirId])).get(uirId)
    if (!send || !facts) {
      results.push({ uirId, status: 'not_found' })
      continue
    }
    // The current post decides, so a stale persisted state cannot hide a franchise post.
    if (facts.franchise || send.state === 'skipped_franchise') {
      results.push({ uirId, status: 'skipped_franchise' })
      continue
    }
    if (send.state === 'not_eligible') {
      results.push({ uirId, status: 'not_eligible' })
      continue
    }

    const type = resolveMcdoType({ ourColour: facts.riskCategory, ourType: facts.incidentType, overrideMcdoType: send.override_mcdo_type ?? null }, mappings, q)
    if (!type.ok) {
      results.push({ uirId, status: 'held', holds: [type.hold] })
      continue
    }

    let isUpdate = Boolean(send.is_update)
    let chainOpenUntil: string | null = null
    if (send.chain_group) {
      const d = buildChainDecisions(await loader.chainMembers(send.chain_group)).computed.get(uirId)
      if (d?.decision === 'repeat') {
        results.push({ uirId, status: 'skipped_repeat' })
        continue
      }
      if (d) {
        isUpdate = d.isUpdate
        chainOpenUntil = d.chainOpenUntil
      }
    }

    const built = buildAnswers(
      {
        filedAtIso: facts.filedAtIso,
        incident: incidentPht(facts.incidentDateIso, facts.whenText, facts.filedAtIso),
        todayPht,
        store: facts.store,
        noStoreHold: facts.roving ? 'no_roving_pick' : 'no_store_link',
        mcdoColour: type.mcdoColour,
        mcdoType: type.mcdoType,
        texts: facts.texts,
        guardFullName: facts.guardFullName,
        status:
          send.status_source === 'sa' && send.mcdo_status
            ? { source: 'sa', value: send.mcdo_status as McdoStatus }
            : { source: 'rule', ongoing: type.ongoing, caseClosed: type.caseClosed, isUpdate, chainOpenUntil },
      },
      q,
    )
    if (!built.ok) {
      results.push({ uirId, status: 'held', holds: built.holds })
      continue
    }
    const payload = Object.entries(built.snapshot).map(([question, answer]) => ({ question, answer }))

    // The immutable record BEFORE the POST; the database refuses unless the test form id differs from McDo's.
    const begun = await admin.rpc('mcdo_test_begin_attempt', {
      p_uir: uirId,
      p_actor: args.actorId,
      p_payload: built.snapshot,
      p_payload_hash: built.hash,
      p_definition_hash: fingerprint,
      p_mcdo_form_id: mcdoFormId,
    })
    const attemptId = begun?.error ? null : begun?.data
    if (typeof attemptId !== 'string' || !attemptId) {
      results.push({ uirId, status: 'refused', payload })
      continue
    }

    if (lastPostAt !== null) {
      const wait = GAP_MS - (now() - lastPostAt)
      if (wait > 0) await sleep(wait)
    }
    const startedAtIso = new Date(now()).toISOString()
    let outcome: SubmitOutcome
    try {
      outcome = await submitResponse(cfg, def, built.answers, { startedAtIso, submittedAtIso: new Date(now()).toISOString() }, deps.fetchImpl)
    } catch (error) {
      console.error('[mcdo-uir-stats] test submit failed unexpectedly', { uirId, error })
      outcome = { kind: 'uncertain', reason: 'reset', httpStatus: null }
    }
    lastPostAt = now()

    const fin = FINISH[outcome.kind]
    const finished = await admin.rpc('mcdo_test_finish_attempt', {
      p_attempt: attemptId,
      p_outcome: fin.outcome,
      p_http_status: httpStatusOf(outcome),
      p_response_id: outcome.kind === 'sent' ? outcome.responseId : null,
    })
    if (finished?.error) console.error('[mcdo-uir-stats] test attempt finish failed', { uirId, code: finished.error.code })

    results.push({ uirId, status: fin.status, payload, ...(outcome.kind === 'sent' ? { receiptId: outcome.responseId } : {}) })
    // Microsoft: every unusable reply ends the run.
    if (outcome.kind !== 'sent') stopped = true
  }

  return { ok: true, data: { results, note: TEST_SEND_NOTE, prepNotes } }
}
