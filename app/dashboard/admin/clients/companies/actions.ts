'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin, getAuthUser } from '@/lib/auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { accountState, noteAccountCheckUnavailable } from '@/lib/ai-grammar/active'
import type { HeadSaRow } from './head-sa-row'
import { loadClientHeadSas } from './load-head-sas'
import { upsertScreeningCriteriaFromForm } from '@/lib/screening/data'
import { sanitizeSectors } from '@/lib/showcase/sectors'
import { requireSectionEdit, requireSectionView } from '@/lib/admin-rbac/require'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { todayPHT } from '@/lib/datetime/pht'
import { lostRows, trailing12Months } from '@/lib/experience/flow'
import { monthEndDate } from '@/lib/experience/snapshot'
import { loadExperienceData } from '@/lib/experience/load'
import { resolveUnitFilter } from '@/lib/experience/unit-filter'
import { exitTimingSeries, exitTimingSummary } from '@/lib/experience/exit-timing'
import { earlyAwolByUnit, highChurnUnits } from '@/lib/experience/awol90'
import { EXIT_BACKFILL_DATE, EXIT_BACKFILL_SOURCE, TERMINAL_EXIT_REASONS } from '@/lib/experience/constants'
import type { ExitTimingPoint } from '@/lib/experience/types'
import {
  stockPanelSummary, type StockPanelSummary, type StockSeriesRow,
} from '@/lib/experience/stock-series'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { parseEmailList, invalidEmails } from '@/lib/detachments/remediation'
import { diffFields } from '@/lib/detachments/diff-fields'
import { parseEmailDayInput } from '@/lib/ddo/cadence'
import { matchClientByName } from '@/lib/website-leads/client-match'
import { isReservedSpClientName } from '@/lib/sa-inspections/visit-fields'
import {
  parseClientIdentityFields, isClientNumberTaken, clientNumberFromDetails, GROUP_GONE_ERROR, CLIENT_SAVED_CRITERIA_FAILED,
  type FieldChange,
} from '@/lib/clients/client-identity'

const PATH = '/dashboard/admin/clients/companies'

// Fields tracked in updateClient's per-field audit diff. Field NAMES only are
// ever logged (never the values) — client_email_cc/_bcc carry addresses that
// must not be duplicated into a second place (lib/audit-log.ts no-PII rule).
const AUDIT_TRACKED_KEYS = [
  'client_email_recipients', 'client_email_cc', 'client_email_bcc',
  'ddo_email_paused', 'ddo_auto_email_enabled', 'ddo_email_day',
  'client_number', 'client_group_id', 'uirs_required',
] as const

function identityPayload(f: { clientNumber: FieldChange<number>; clientGroupId: FieldChange<string> }) {
  const out: { client_number?: number | null; client_group_id?: string | null } = {}
  if (f.clientNumber.kind !== 'absent') out.client_number = f.clientNumber.kind === 'set' ? f.clientNumber.value : null
  if (f.clientGroupId.kind !== 'absent') out.client_group_id = f.clientGroupId.kind === 'set' ? f.clientGroupId.value : null
  return out
}

/** Friendly text for a Client ID collision or a vanished group; null = not one of ours (caller uses its generic text). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function identityWriteError(supabase: any, error: { code?: string; message?: string; details?: string }): Promise<string | null> {
  if (isClientNumberTaken(error)) {
    const n = clientNumberFromDetails(error.details)
    if (n == null) return 'That Client ID is already used by another company.'
    const { data: holder, error: holderError } = await supabase.from('clients').select('name').eq('client_number', n).maybeSingle()
    if (holderError) console.error('[client identity] holder lookup failed', { error: holderError })
    return holder?.name ? `Client ID ${n} is already used by ${holder.name}.` : `Client ID ${n} is already used by another company.`
  }
  if (error.code === '23503' && String(error.message ?? '').includes('client_group_id')) return GROUP_GONE_ERROR
  return null
}

const VALID_SIGNATURE_MODES = ['paper', 'digital', 'both'] as const
type SignatureMode = typeof VALID_SIGNATURE_MODES[number]

function parseDmcFields(formData: FormData) {
  const rawMode = (formData.get('signature_mode') as string | null) ?? 'paper'
  const signature_mode: SignatureMode = VALID_SIGNATURE_MODES.includes(rawMode as SignatureMode)
    ? (rawMode as SignatureMode)
    : 'paper'
  return {
    is_dmc_enabled: formData.get('is_dmc_enabled') === 'on',
    signature_mode,
    dmc_portal_email: (formData.get('dmc_portal_email') as string)?.trim() || null,
    dmc_portal_signatory_name: (formData.get('dmc_portal_signatory_name') as string)?.trim() || null,
  }
}

function parseLogoFields(formData: FormData) {
  const partnerRaw = ((formData.get('partner_since') as string | null) ?? '').trim()
  return {
    logo_public: formData.get('logo_public') === 'on',
    partner_since: /^\d{4}-\d{2}-\d{2}$/.test(partnerRaw) ? partnerRaw : null,
  }
}

function parseSectorsField(formData: FormData) {
  return { sectors: sanitizeSectors(formData.getAll('sectors') as string[]) }
}

export async function addClient(formData: FormData): Promise<{ ok: true } | { error: string }> {
  await requireAdmin()
  // Role gate + the clients classification axis: a read-only-clients admin
  // passes requireAdmin() but must not mutate.
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) return { error: gate.error }
  const name = (formData.get('name') as string)?.trim()
  if (!name) return { error: 'Client name is required' }
  // A second client under a reserved SP name is refused by the database (23514); say so up front instead of the retry copy.
  if (isReservedSpClientName(name)) return { error: SP_RESERVED_CLIENT_MSG }
  const identity = parseClientIdentityFields(formData)
  if ('error' in identity) return { error: identity.error }
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (supabase as any).from('clients').insert({
    name, ...parseDmcFields(formData), ...parseSectorsField(formData),
    client_number: identity.clientNumber.kind === 'set' ? identity.clientNumber.value : null,
    client_group_id: identity.clientGroupId.kind === 'set' ? identity.clientGroupId.value : null,
  })
  if (error) {
    console.error('[addClient] insert failed', { error })
    return { error: (await identityWriteError(supabase, error)) ?? 'Could not add this client. Reload and try again.' }
  }
  revalidatePath(PATH)
  return { ok: true }
}

/**
 * Name-only client create for the Company pickers' "Add “…” as a new client" row
 * (detachment + store forms). Find-or-create: an existing client whose name
 * normalizes equal ("Globe Telecom, Inc." = "globe telecom") is returned instead of
 * inserting a near-duplicate, flagged `existed` so the picker can say so. The rest
 * of the client's settings stay at their defaults and are edited on Companies.
 */
export async function quickAddClient(
  rawName: string,
): Promise<{ ok: true; id: string; name: string; existed: boolean } | { error: string }> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) return { error: gate.error }
  const name = (rawName ?? '').trim().replace(/\s+/g, ' ')
  if (!name) return { error: 'Client name is required' }
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: clients, error: readError } = await (supabase as any).from('clients').select('id, name')
  if (readError) {
    console.error('[quickAddClient] client read failed', { error: readError })
    return { error: 'Couldn’t add the client — try again.' }
  }
  const existing = matchClientByName((clients ?? []) as { id: string; name: string }[], name)
  if (existing) return { ok: true, id: existing.id, name: existing.name, existed: true }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: inserted, error } = await (supabase as any)
    .from('clients').insert({ name }).select('id, name').single()
  if (error || !inserted) {
    console.error('[quickAddClient] client insert failed', { error })
    return { error: 'Couldn’t add the client — try again.' }
  }
  // No revalidatePath: Companies is force-dynamic (always fresh), and a revalidate here
  // would make this action's response re-render the form page the user is standing on
  // (the detachment edit page is heavy). The picker adds the new client locally.
  return { ok: true, id: inserted.id as string, name: inserted.name as string, existed: false }
}

const SP_RESERVED_CLIENT_MSG = "This company's name is used by the McDonald's and Planet Sports inspection forms and can't be changed here. Ask the developers."

export async function updateClient(id: string, formData: FormData): Promise<{ ok: true } | { error: string }> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) return { error: gate.error }

  const name = (formData.get('name') as string)?.trim()
  if (!name) return { error: 'Client name is required' }
  const identity = parseClientIdentityFields(formData)
  if ('error' in identity) return { error: identity.error }

  const parseAndValidate = (field: string, label: string): { list: string[] } | { error: string } => {
    const list = parseEmailList(((formData.get(field) as string) ?? '').trim())
    const bad = invalidEmails(list)
    if (bad.length > 0) return { error: `${bad.length} invalid ${label} address(es): ${bad.join(', ')}` }
    return { list }
  }
  const emailRes = parseAndValidate('client_email_recipients', 'recipient')
  if ('error' in emailRes) return emailRes
  const ccRes = parseAndValidate('client_email_cc', 'CC')
  if ('error' in ccRes) return ccRes
  const bccRes = parseAndValidate('client_email_bcc', 'BCC')
  if ('error' in bccRes) return bccRes
  const emailList = emailRes.list
  const ccList = ccRes.list
  const bccList = bccRes.list

  const supabase = await createClient()

  // Pre-update snapshot for the per-field audit diff (fetch before writing). It holds the recipient lists, which are read
  // by the server, after requireAdmin() and the section-edit gate above.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: beforeRow, error: beforeError } = await (createAdminClient() as any)
    .from('clients')
    .select(['name', ...AUDIT_TRACKED_KEYS].join(', '))
    .eq('id', id)
    .single()

  // The McDonald's and Planet Sports SP inspection forms file under the EARLIEST client row of those exact names (the store trigger
  // 20270102100100 resolves it the same way). Renaming such a client away would stop every filing; renaming another client ONTO the name
  // could flip which row is earliest. Refuse both before anything is written; an edit that keeps the name still saves. A failed snapshot
  // read cannot prove the name is unchanged, so it refuses too (a missing row also errors, since .single() fails on zero rows).
  if (beforeError) {
    console.error('[updateClient] snapshot read failed', { error: beforeError, client_id: id })
    return { error: 'Could not save this client. Reload and try again.' }
  }
  const currentName = (beforeRow as { name?: string | null } | null)?.name ?? null
  if (name !== currentName && (isReservedSpClientName(name) || isReservedSpClientName(currentName))) {
    return { error: SP_RESERVED_CLIENT_MSG }
  }

  // Stale-form guard (spec §3.1, Fable F1; made atomic per Codex plan review P1-1): the form sends the identifiers it
  // OPENED with. The early compare below is only the friendly fast path; the real guard is the expected-value
  // predicates on the UPDATE itself, so an import that commits between this read and the write still cannot be
  // overwritten. Absent seeds (any caller other than the edit form) skip both. With seeds, a failed read fails closed.
  const seeded = formData.has('client_number_seed') || formData.has('client_group_id_seed')
  const seedNumberRaw = String(formData.get('client_number_seed') ?? '').trim()
  const seedNumber = seedNumberRaw === '' ? null : Number(seedNumberRaw)
  const seedGroup = String(formData.get('client_group_id_seed') ?? '').trim() || null
  if (seeded) {
    if (beforeError || !beforeRow) {
      console.error('[updateClient] snapshot read failed', { error: beforeError, client_id: id })
      return { error: 'Could not save this client. Reload and try again.' }
    }
    if (!Number.isInteger(seedNumber ?? 0) || (beforeRow.client_number ?? null) !== seedNumber || (beforeRow.client_group_id ?? null) !== seedGroup) {
      return { error: 'This company changed since you opened it. Reload.' }
    }
  }

  // "UIRs required" switch (seed-gated, Fable P1-1): only the edit form sends the value it OPENED with. A post without the
  // seed (any other caller, a dialog opened before the deploy) never carries the flag, so it cannot switch a client OFF by
  // omission. `uirs_required_since` is never sent: the database sets it from the flag change.
  const uirsSeedRaw = formData.get('uirs_required_seed')
  const uirsSeeded = formData.has('uirs_required_seed')
  const uirsSeed = uirsSeedRaw === 'true' ? true : uirsSeedRaw === 'false' ? false : null
  if (uirsSeeded && (uirsSeed === null || (beforeRow?.uirs_required ?? false) !== uirsSeed)) {
    return { error: 'This company changed since you opened it. Reload.' }
  }

  const payload = {
    name,
    ...parseDmcFields(formData),
    ...parseLogoFields(formData),
    ...parseSectorsField(formData),
    client_email_recipients: emailList,
    client_email_cc: ccList,
    client_email_bcc: bccList,
    ddo_email_paused: formData.get('ddo_email_paused') === 'on',
    ddo_auto_email_enabled: formData.get('ddo_auto_email_enabled') === 'on',
    ddo_email_day: parseEmailDayInput(formData.get('ddo_email_day') as string | null),
    ...identityPayload(identity),
    ...(uirsSeeded ? { uirs_required: formData.get('uirs_required') === 'on' } : {}),
  }

  // The write carries the expected identifiers when seeded and reports what it touched.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let write = (supabase as any).from('clients').update(payload).eq('id', id)
  if (seeded) {
    write = seedNumber == null ? write.is('client_number', null) : write.eq('client_number', seedNumber)
    write = seedGroup == null ? write.is('client_group_id', null) : write.eq('client_group_id', seedGroup)
  }
  if (uirsSeeded) write = write.eq('uirs_required', uirsSeed)
  const { data: written, error } = await write.select('id')
  // Returned (not thrown) errors are NOT redacted by Next in production: keep raw DB text out of them.
  if (error) {
    console.error('[updateClient] update failed', { error })
    return { error: (await identityWriteError(supabase, error)) ?? 'Could not save this client. Reload and try again.' }
  }
  if ((seeded || uirsSeeded) && (written ?? []).length === 0) {
    // Nothing matched: the identifiers moved between our read and our write (an import committed), or RLS filtered
    // the write. Re-read to tell the two apart, so a permissions problem is not reported as a concurrent edit.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: now } = await (supabase as any).from('clients').select('client_number, client_group_id, uirs_required').eq('id', id).maybeSingle()
    const moved = !now
      || (seeded && ((now.client_number ?? null) !== seedNumber || (now.client_group_id ?? null) !== seedGroup))
      || (uirsSeeded && (now.uirs_required ?? false) !== uirsSeed)
    return { error: moved ? 'This company changed since you opened it. Reload.' : 'Could not save this client. Reload and try again.' }
  }

  if (beforeRow) {
    const present = AUDIT_TRACKED_KEYS.filter((k) => k in payload)
    const changes = diffFields(beforeRow as Record<string, unknown>, payload as Record<string, unknown>, present)
    if (changes.length > 0) {
      await logAuditEvent({
        action: AUDIT_ACTIONS.client.update,
        resourceType: 'client',
        resourceId: id,
        // Field NAMES only — never the addresses (no-PII rule in lib/audit-log.ts).
        metadata: { fields: changes.map((c) => c.field) },
      })
    }
  }

  try {
    await upsertScreeningCriteriaFromForm(formData, { clientId: id })
  } catch (err) {
    console.error('[updateClient] screening criteria save failed', { error: err })
    revalidatePath(PATH)
    return { error: CLIENT_SAVED_CRITERIA_FAILED }
  }
  revalidatePath(PATH)
  return { ok: true }
}

export async function deleteClient(id: string): Promise<{ ok: true } | { error: string }> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) return { error: gate.error }
  const supabase = await createClient()
  // Deleting a reserved SP client would stop every SP filing (its stores' client_id goes NULL), the same as renaming it away. A failed
  // read cannot prove the row is not one of them, so it refuses too.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: row, error: readError } = await (supabase as any).from('clients').select('name').eq('id', id).single()
  if (readError) {
    console.error('[deleteClient] name read failed', { error: readError, client_id: id })
    return { error: 'Could not delete this client. Reload and try again.' }
  }
  if (isReservedSpClientName((row as { name?: string | null } | null)?.name)) return { error: SP_RESERVED_CLIENT_MSG }
  const { error } = await supabase.from('clients').delete().eq('id', id)
  if (error) {
    console.error('[deleteClient] delete failed', { error })
    // The delete guard (20270330100050): active detachments would silently lose the requirements they inherit.
    if (error.message?.includes('client_has_requirements')) {
      return { error: 'This company still has active detachments that use its requirements. Move them to another company first.' }
    }
    // 23503: DMC documents / sign tokens / incident reports reference the client without a cascade.
    if (error.code === '23503') {
      return { error: 'This client still has linked records (such as DMC documents or incident reports), so it cannot be deleted.' }
    }
    return { error: 'Could not delete this client. Reload and try again.' }
  }
  revalidatePath(PATH)
  return { ok: true }
}

export async function getClientCadenceRollup(clientId: string): Promise<
  { ok: true; data: { curriculumId: string; name: string; active: boolean; isDefault: boolean; cadence: { mode: 'interval' | 'never'; value: number | null; unit: 'months' | 'days' | null } | null; hasDetachmentOverrides: boolean; hasModuleOverrides: boolean }[] }
  | { ok: false; error: string }
> {
  await requireAdmin()
  const view = await requireSectionView('clients')
  if (!view.ok) return { ok: false, error: view.error }
  if (!clientId) return { ok: false, error: 'Missing client.' }
  try {
    const { createAdminClient } = await import('@/lib/supabase/admin')
    const { getTracksForClient } = await import('@/lib/training/assignment')
    const admin: any = createAdminClient()
    const data = await getTracksForClient(admin, clientId)
    return { ok: true, data }
  } catch {
    return { ok: false, error: 'Could not load training cadences.' }
  }
}

/**
 * This client's "Total experience" card — the combined Eagle Watch service of
 * every guard posted across its sites, month by month for the last 12.
 *
 * The detachment profile carries the same card as a Suspense-streamed SERVER
 * component (DetachmentExperienceStockPanel), because a detachment profile is
 * a route with the id in its path. A client "profile" is not: it is the edit
 * form on this masterlist, opened from client state, and its `?client=` is
 * mirrored with `history.replaceState` rather than a navigation — so a
 * server-rendered slot keyed off searchParams would be right on first load and
 * stale the moment the admin opens a different client. Hence an action, called
 * from the panel the way ClientCadenceRollup above calls its own.
 *
 * Parity contract: this must read EXACTLY what the Experience page's Total
 * experience tile reads under `?client=<id>` — the SAME RPC with the SAME unit
 * argument (`p_client_id`, which is also what `resolveUnitIds` hands that
 * page), the same trailing-12-month as-of dates, and the same
 * `stockPanelSummary` reduction the detachment card uses.
 */
export async function getClientExperienceStock(clientId: string): Promise<
  { ok: true; data: StockPanelSummary | null } | { ok: false; error: string }
> {
  await requireAdmin()
  // Guard tenure is HR data on a clients-gated page. Same pairing the sibling
  // panel on the detachment profile uses (PR #939) — a clients-only viewer
  // sees the page but not this card, and the gate lives HERE rather than only
  // on the page, because a server action is its own POST endpoint.
  const access = await getAdminAccess()
  if (!canViewSection(access, 'deployment') && !canViewSection(access, 'human-resources')) {
    return { ok: false, error: 'Not permitted.' }
  }
  if (!clientId) return { ok: false, error: 'Missing client.' }
  try {
    const { createAdminClient } = await import('@/lib/supabase/admin')
    const admin: any = createAdminClient()
    const today = todayPHT()
    const months = trailing12Months(today)
    const { data, error } = await admin.rpc('get_experience_stock_series', {
      p_months: months.map(m => monthEndDate(m, today)),
      p_detachment_id: null,
      p_client_id: clientId,
    })
    if (error) {
      console.error('[client experience-stock] stock-series RPC failed', error)
      return { ok: false, error: 'Could not load this client’s experience history.' }
    }
    return { ok: true, data: stockPanelSummary((data ?? []) as StockSeriesRow[], months) }
  } catch {
    return { ok: false, error: 'Could not load this client’s experience history.' }
  }
}

/** Panel payload for the client profile's "Exit timing" card. */
export type ClientExitTiming = {
  /** Trailing-12-month median tenure at exit, per month. */
  rows: ExitTimingPoint[]
  exits: number
  medianYears: number | null
  /** Exits bulk-closed on the placeholder date, which can never reach a month
   *  bucket — 0 hides the caption. */
  placeholderCount: number
  /**
   * How many of this client's SITES are at or past the ≥3 early-AWOL
   * threshold, and the worst of them. Null below one site.
   *
   * Deliberately not "this client had ≥3 early AWOLs": that threshold is
   * per-SITE (it is what puts a site on the 90-day retention worklist), and
   * applied to a 224-site account it would fire for almost every client while
   * meaning nothing. The client-level question is how much of the account is
   * affected.
   */
  highChurn: { sites: number; topId: string; topName: string; topEarly: number } | null
  /** First day of the oldest chart bucket — drill links pin the Experience
   *  page's window to it so its Lost table matches this chart's totals. */
  windowStart: string
  today: string
}

/**
 * This client's exit timing — the Experience page's "Exit timing" chart scoped
 * to one company, the churn half of the pair whose stock half is above.
 *
 * Read together they answer what neither answers alone: an account can post a
 * healthy median tenure at exit while its accumulated service drains, because
 * few exits is not the same as experienced arrivals.
 *
 * Parity contract (same as the detachment twin, PR #939/#806): reuses the
 * page's pipeline verbatim — loadExperienceData → resolveUnitFilter (same
 * `episode det ?? guard's current det` attribution) → lostRows (same per-guard
 * dedupe) → exitTimingSeries — rather than a bespoke per-client query, which
 * would silently diverge on episodes carrying no detachment_id.
 */
export async function getClientExitTiming(clientId: string): Promise<
  { ok: true; data: ClientExitTiming } | { ok: false; error: string }
> {
  await requireAdmin()
  const access = await getAdminAccess()
  if (!canViewSection(access, 'deployment') && !canViewSection(access, 'human-resources')) {
    return { ok: false, error: 'Not permitted.' }
  }
  if (!clientId) return { ok: false, error: 'Missing client.' }
  try {
    const { createAdminClient } = await import('@/lib/supabase/admin')
    const admin: any = createAdminClient()
    const [data, placeholderRes] = await Promise.all([
      loadExperienceData(admin, { skipGained: true, skipGuardMeta: true }),
      // Filtered through an INNER EMBED on detachments rather than by an id
      // list: McDonalds alone is 224 sites, and a 224-UUID `.in()` is the
      // truncation trap `npm run lint:wide-scope` exists to stop. Head-only,
      // so no rows cross the wire.
      admin
        .from('employee_employment_episodes')
        .select('employee_id, detachments!inner(client_id)', { count: 'exact', head: true })
        .eq('detachments.client_id', clientId)
        .in('exit_reason', TERMINAL_EXIT_REASONS as string[])
        .eq('end_date', EXIT_BACKFILL_DATE)
        .eq('source', EXIT_BACKFILL_SOURCE),
    ])

    const { inUnit } = resolveUnitFilter({ client: clientId }, data.detToClient)
    const lostEps = data.lostEpisodes.filter(
      (e: { detachment_id: string | null; employee_id: string }) =>
        inUnit(e.detachment_id ?? data.factsById.get(e.employee_id)?.det ?? null),
    )
    // Full trailing-12-month window, like the page's own chart. Label
    // resolvers are noops except the detachment one: exitTimingSeries reads
    // only exitDate + tenureAtExitYears, but the high-churn roll-up below
    // names the worst site.
    const lost12 = lostRows(
      lostEps, data.factsById, { start: '0001-01-01', end: data.today }, 'ew',
      () => '', () => null, (detId: string | null) => (detId ? data.detNames.get(detId) ?? '' : ''),
    )

    const windowStart = `${trailing12Months(data.today)[0]}-01`
    const { rows: unitRows } = earlyAwolByUnit(
      lost12, [],
      (detId: string | null) =>
        detId ? { id: detId, label: data.detNames.get(detId) ?? 'Unnamed site' } : null,
    )
    const hot = highChurnUnits(unitRows)

    if (placeholderRes?.error) {
      console.error('[client exit-timing] placeholder-exit count failed', placeholderRes.error)
    }
    const summary = exitTimingSummary(lost12)
    return {
      ok: true,
      data: {
        rows: exitTimingSeries(lost12, data.today),
        exits: summary.exits,
        medianYears: summary.medianYears,
        // Degrades to 0 (no caption) on error, matching the loader's own
        // undated-count posture; hidden once the placeholder date ages out.
        placeholderCount:
          placeholderRes?.error || EXIT_BACKFILL_DATE < windowStart ? 0 : placeholderRes?.count ?? 0,
        // `earlyAwolByUnit` sorts by early count desc, so hot[0] is the worst.
        highChurn: hot.length
          ? { sites: hot.length, topId: hot[0].id, topName: hot[0].label, topEarly: hot[0].earlyAwol }
          : null,
        windowStart,
        today: data.today,
      },
    }
  } catch {
    return { ok: false, error: 'Could not load this client’s exit timing.' }
  }
}

/**
 * Replace a client's head-SA set. A head SA acts as SA for every store of the client.
 *
 * Gate pair mirrors updateClient (role gate + the clients classification axis). The
 * RPC is service-role only and re-checks the actor itself; the audit row carries the
 * before/after the RPC captured under its per-client lock (no separate pre-read).
 */
export async function setClientHeadSas(
  clientId: string,
  employeeIds: string[],
): Promise<{ ok: true; data: HeadSaRow[] } | { error: string }> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) return { error: gate.error }
  const user = await getAuthUser()
  if (!user) return { error: 'Not authenticated.' }
  // Fresh, fail-closed activity check BEFORE touching the service role (requireAdmin checks
  // roles only and the middleware may serve a cached profile). The RPC re-checks the actor.
  // Fails closed: a failed check reads as "try again", not "not active" (same shape as lib/dmc-add-guard.ts).
  const account = await accountState(await createClient())
  if (account === 'unknown') return { error: noteAccountCheckUnavailable() }
  if (account !== 'active') return { error: 'Your account is not active.' } // explicit: only 'active' proceeds
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const svc = createAdminClient() as any
  const { data, error } = await svc.rpc('set_client_head_sas', {
    p_client_id: clientId, p_employee_ids: employeeIds, p_actor: user.id,
  })
  if (error) {
    const known = ['Only SAs can be head SA', 'Client not found']
    if (!known.includes(error.message)) console.error('[head-sa] set_client_head_sas failed', { code: error.code, error })
    // raw-db-error-ok: only the two business-rule sentences set_client_head_sas raises on purpose pass (whitelist above); everything else is the fixed sentence
    return { error: known.includes(error.message) ? error.message : 'Could not save the head SA list — try again.' }
  }
  const before = (data?.before ?? []) as string[]
  const after = (data?.after ?? []) as string[]
  await logAuditEvent({
    action: AUDIT_ACTIONS.client.head_sas_set,
    resourceType: 'client',
    resourceId: clientId,
    metadata: { before, after },
  })
  revalidatePath(PATH)
  // Hand back the rows with their login warnings recomputed from the saved state, so the editor never
  // shows a stale or invented "clean" chip. If that read fails the save still succeeded: fall back to
  // rows built from the saved ids with NO verdict (unverified) rather than guessing flags.
  const rows = await loadClientHeadSas(await createClient(), clientId)
  return {
    ok: true,
    data: rows ?? after.map((employeeId): HeadSaRow => ({
      employeeId, fullName: '(name unavailable)', employeeType: null, status: null,
      hasSupervisorRole: null, linked: false, hasUsableLogin: false, unverified: 'unavailable',
    })),
  }
}
