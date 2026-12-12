// Backlog progress and stats for the UIR -> McDo auto-send (spec D14 / section 6.5; plan Task 12).
//
// loadMcdoProgress() is the page's only data source. It resolves the viewer's UIR scope in the app
// (fail CLOSED: a failed lookup throws, nothing is read), calls the service-role RPC
// `uir_mcdo_progress` with that scope, and PROJECTS the answer into a fixed view (hard rule h23):
// every field below is copied by name, so nothing the RPC or the settings rows carry beyond it
// (pause-reason text, form addresses, store ids, hand-over times) can reach the browser.
//
// The pace and the finish estimate come from the RPC's GLOBAL block only, never from the viewer's
// scoped counts, so an SA and an admin see the same estimate. "Now" is read once on the server
// (getRequestNow) and travels to the page as data (invariant 5).
import 'server-only'
import { requireSaOrAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { resolveClientUirScopeChecked } from '@/lib/uir/scope'
import { UIR_SECTIONS } from '@/lib/uir/sections'
import { getBudgetState } from '@/lib/ai-grammar/settings'
import { getKeyPoolView } from '@/lib/ai-grammar/key-pool'
import { getRequestNow } from '@/lib/datetime/request-now'
import { backlogAllowance, backlogDayNumber, estimateFinish, stalledLanes, type PaceSettings } from './pace'
import { mcdoTargetConfig } from './targets'
import { HOLD_REASONS, type HoldReason } from './types'

/** What the viewer's access has to carry (a subset of `SaAccess`). */
export type McdoAccess = { isAdmin: boolean; storeIds: string[]; detachmentIds: string[] }

export type McdoBanner = { id: string; severity: 'info' | 'warn' | 'error'; text: string }

export type McdoEstimate = { finishDatePht: string | null; daysLeft: number | null; blockedBy: string | null }

export type McdoAiAccount = { label: string; capUsd: number; spendUsd: number; pct: number; status: string }

export type McdoAiSpend = {
  unavailable: boolean
  capUsd: number
  spendUsd: number
  pct: number
  level: 'ok' | 'warn' | 'full'
  /** Per API account (pool on); empty when the key pool cannot be read. */
  accounts: McdoAiAccount[]
}

export type McdoProgressView = {
  /** Server time of this render (ISO) and its PHT day. */
  generatedAt: string
  todayPht: string
  isAdmin: boolean
  production: boolean
  banners: McdoBanner[]
  backlog: {
    total: number; sent: number; duplicate: number; repeat: number; held: number; queued: number
    awaitingAi: number; uncertain: number; failed: number; notEligibleAfterApproval: number
    /** sent + duplicate + repeat. */
    done: number
    percentDone: number
    percentHeld: number
  }
  pace: {
    /** Whole-sender numbers (global block). */
    sentToday: number
    dailyLimit: number
    dayNumber: number
    windowStart: string
    windowEnd: string
    estimate: McdoEstimate
    /** Backlog rows sent per day over the last 7 days in the viewer's scope. */
    avg7: number
    /** Last send of the whole sender (ISO) or null. */
    lastSentAt: string | null
  }
  doneUpTo: string | null
  daily: Array<{ day: string; backlog: number; new: number; failed: number }>
  heldByReason: Array<{ reason: HoldReason | null; label: string; count: number }>
  byMonth: Array<{ month: string; sent: number; remaining: number }>
  byColour: Array<{ colour: string; total: number; sent: number; remaining: number }>
  topStores: Array<{ name: string; remaining: number }>
  newLane: { sentToday: number; sent7d: number; avgMinutesApproveToSent: number | null; capDay: number; sentTodayAll: number }
  ai: { tidied: number; noFixes: number; awaitingAi: number; aiFailed: number; paused: boolean; spend: McdoAiSpend | null }
}

export const HOLD_REASON_LABELS: Record<HoldReason, string> = {
  held_type: 'Type on hold',
  no_classification: 'No McDo type chosen',
  no_store_link: 'Store not linked',
  no_roving_pick: 'Store not picked (roving)',
  store_incomplete: 'Store details missing',
  store_closed: 'Store closed',
  pc_not_in_form: 'PC not on the form',
  form_changed: 'Form changed',
  too_long: 'Text too long',
  incident_time_suspect: 'Incident time looks wrong',
  ai_failed: 'AI tidy-up failed',
  incomplete_answers: 'Answers incomplete',
}

const AI_WARN_PCT = 80

/** The backlog's planned send count for a given ramp day number (same table as the sender's pace.ts). */
export function todayBacklogLimit(ramp: PaceSettings['ramp'], dayNumber: number): number {
  if (dayNumber <= 1) return ramp.day1
  if (dayNumber <= 4) return ramp.days2to4
  return ramp.after
}

// ---- payload projection -------------------------------------------------------------------------------------------

type Rec = Record<string, unknown>
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v)
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : 0)
const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)
const arr = (v: unknown): Rec[] => (Array.isArray(v) ? v.filter(isRec) : [])
const isHoldReason = (v: string): v is HoldReason => (HOLD_REASONS as readonly string[]).includes(v)

function unavailable(): never {
  throw new Error('McDo progress unavailable')
}

export type McdoProgressDeps = {
  /** The viewer's access. Default: requireSaOrAdmin(). */
  access?: McdoAccess
  /** Epoch ms of "now". Default: getRequestNow(). */
  nowMs?: number
}

/** The viewer's UIR scope as the RPC's `p` argument. Fail CLOSED: a failed lookup throws and nothing is read. */
async function scopeArg(access: McdoAccess): Promise<{ detachment_ids: string[]; store_ids: string[] }> {
  const scopeRes = await resolveClientUirScopeChecked(await createClient(), access, UIR_SECTIONS.mcdonalds.clientName)
  if (!scopeRes.ok) throw new Error('McDo progress: UIR scope unavailable')
  // Detachments AND stores together: they are OR arms in the RPC; an empty array on its own matches nothing.
  return { detachment_ids: scopeRes.scope.detachmentIds, store_ids: scopeRes.scope.storeIds }
}

type Backlog = McdoProgressView['backlog']

/** The scoped backlog counts, projected by name. Shared by the progress page and the queue card so their numbers cannot differ. */
function projectBacklog(b: Rec): Backlog {
  const total = num(b.total)
  const sent = num(b.sent)
  const duplicate = num(b.duplicate)
  const repeat = num(b.repeat)
  const held = num(b.held)
  const done = sent + duplicate + repeat
  const pct = (n: number) => (total > 0 ? Math.min(100, Math.floor((n / total) * 100)) : 0)
  return {
    total, sent, duplicate, repeat, held,
    queued: num(b.queued), awaitingAi: num(b.awaitingAi), uncertain: num(b.uncertain), failed: num(b.failed),
    notEligibleAfterApproval: num(b.notEligibleAfterApproval),
    done, percentDone: pct(done), percentHeld: pct(held),
  }
}

/**
 * Only the viewer's scoped backlog counts (the "Sent to McDo" card on the UIR queue): same scope lookup, same RPC and same
 * projection as loadMcdoProgress, but no AI budget, key pool, pace or banners. Throws when the scope or the numbers cannot be read.
 */
export async function loadMcdoBacklog(deps: { access: McdoAccess }): Promise<{ backlog: Backlog; newQueue: Backlog }> {
  const p = await scopeArg(deps.access)
  const rpcRes = (await (createAdminClient() as any).rpc('uir_mcdo_progress', { p })) as { data: unknown; error: unknown }
  if (rpcRes.error) {
    console.error('[mcdo-progress] rpc failed', { error: rpcRes.error })
    unavailable()
  }
  const raw = rpcRes.data
  if (!isRec(raw) || !isRec(raw.scoped) || !isRec(raw.scoped.backlog)) unavailable()
  // newQueue = the same counts over the new lane (absent from an older function = zeros)
  return { backlog: projectBacklog(raw.scoped.backlog as Rec), newQueue: projectBacklog(isRec(raw.scoped.newQueue) ? raw.scoped.newQueue : {}) }
}

/**
 * Everything the McDo UIR Stats page shows. Throws (reaching the reports error boundary) when the viewer's scope or the
 * numbers cannot be read: a page that guesses a scope or shows partial numbers is worse than an error.
 */
export async function loadMcdoProgress(deps: McdoProgressDeps = {}): Promise<McdoProgressView> {
  const access = deps.access ?? (await requireSaOrAdmin())
  const nowMs = deps.nowMs ?? getRequestNow()

  const p = await scopeArg(access)

  const [rpcRes, budget, pool] = await Promise.all([
    (createAdminClient() as any).rpc('uir_mcdo_progress', { p }) as Promise<{ data: unknown; error: unknown }>,
    getBudgetState().catch(() => null),
    access.isAdmin ? getKeyPoolView().catch(() => null) : Promise.resolve(null),
  ])
  if (rpcRes.error) {
    console.error('[mcdo-progress] rpc failed', { error: rpcRes.error })
    unavailable()
  }
  const raw = rpcRes.data
  if (!isRec(raw) || !isRec(raw.scoped) || !isRec(raw.global) || !isRec(raw.scoped.backlog) || typeof raw.global.todayPht !== 'string') unavailable()
  const s = raw.scoped as Rec
  const g = raw.global as Rec

  // ---- backlog ------------------------------------------------------------------------------------------------------
  const b = s.backlog as Rec
  const backlog = projectBacklog(b)

  // ---- pace (GLOBAL block only) -------------------------------------------------------------------------------------
  const ramp = isRec(g.ramp) ? g.ramp : {}
  const paceSettings: PaceSettings = {
    backlogEnabled: g.backlogEnabled === true,
    backlogPaused: g.backlogPaused === true,
    aiPaused: g.aiPaused === true,
    sendPaused: g.sendPaused === true,
    continueAt: strOrNull(g.continueAt),
    ramp: { day1: num(ramp.day1), days2to4: num(ramp.days2to4), after: num(ramp.after) },
    windowStart: str(g.windowStart),
    windowEnd: str(g.windowEnd),
  }
  const todayPht = g.todayPht as string
  const sendDaysPht = (Array.isArray(g.sendDaysPht) ? g.sendDaysPht : []).filter((d): d is string => typeof d === 'string')
  const sentTodayBacklog = num(g.sentTodayBacklog)
  const dayNumber = backlogDayNumber(sendDaysPht, todayPht)
  const estimate = estimateFinish({ remaining: num(g.backlogRemainingToSend), s: paceSettings, sendDaysPht, sentTodayBacklog, todayPht })

  // ---- scoped series ------------------------------------------------------------------------------------------------
  const daily = arr(s.daily).map((d) => ({ day: str(d.day), backlog: num(d.backlog), new: num(d.new), failed: num(d.failed) }))
  const last7 = daily.slice(-7)
  const avg7 = last7.length ? last7.reduce((a, d) => a + d.backlog, 0) / 7 : 0

  const heldByReason = arr(s.heldByReason).map((r) => {
    const code = str(r.reason)
    return isHoldReason(code)
      ? { reason: code as HoldReason | null, label: HOLD_REASON_LABELS[code], count: num(r.count) }
      : { reason: null as HoldReason | null, label: 'Other reasons', count: num(r.count) }
  })

  // ---- AI -----------------------------------------------------------------------------------------------------------
  const a = isRec(s.ai) ? s.ai : {}
  const spend = buildSpend(budget, pool, access.isAdmin)
  const nl = isRec(s.newLane) ? s.newLane : {}
  const avgMin = nl.avgMinutesApproveToSent
  const newLane = {
    sentToday: num(nl.sentToday),
    sent7d: num(nl.sent7d),
    avgMinutesApproveToSent: avgMin === null || avgMin === undefined ? null : num(avgMin),
    capDay: num(g.newCapDay),
    sentTodayAll: num(g.sentTodayNew),
  }

  const view: McdoProgressView = {
    generatedAt: new Date(nowMs).toISOString(),
    todayPht,
    isAdmin: access.isAdmin,
    production: mcdoTargetConfig() !== null,
    banners: [],
    backlog,
    pace: {
      sentToday: sentTodayBacklog,
      dailyLimit: todayBacklogLimit(paceSettings.ramp, dayNumber),
      dayNumber,
      windowStart: paceSettings.windowStart,
      windowEnd: paceSettings.windowEnd,
      estimate,
      avg7,
      lastSentAt: strOrNull(g.lastSentAt),
    },
    doneUpTo: strOrNull(s.doneUpTo),
    daily,
    heldByReason,
    byMonth: arr(s.byMonth).map((m) => ({ month: str(m.month), sent: num(m.sent), remaining: num(m.remaining) })),
    byColour: arr(s.byColour).map((c) => ({ colour: str(c.colour) || 'unknown', total: num(c.total), sent: num(c.sent), remaining: num(c.remaining) })),
    topStores: arr(s.topStoresRemaining).map((t) => ({ name: str(t.name) || 'Unnamed store', remaining: num(t.remaining) })),
    newLane,
    ai: { tidied: num(a.tidied), noFixes: num(a.noFixes), awaitingAi: num(a.awaitingAi), aiFailed: num(a.aiFailed), paused: g.aiPaused === true, spend },
  }
  view.banners = buildBanners({ view, g, paceSettings, sendDaysPht, nowMs, budgetUnavailable: budget === null || budget.unavailable, spend: budgetLevel(budget) })
  return view
}

// ---- AI spend ---------------------------------------------------------------------------------------------------------

type Budget = Awaited<ReturnType<typeof getBudgetState>> | null
type Pool = Awaited<ReturnType<typeof getKeyPoolView>>

const pctOf = (spend: number, cap: number) => (cap > 0 ? (spend / cap) * 100 : 0)
const levelOf = (pct: number, cap: number): 'ok' | 'warn' | 'full' => (cap > 0 && pct >= 100 ? 'full' : pct >= AI_WARN_PCT ? 'warn' : 'ok')

function budgetLevel(budget: Budget): { pct: number; level: 'ok' | 'warn' | 'full' } {
  if (!budget || budget.unavailable) return { pct: 0, level: 'ok' }
  const pct = pctOf(budget.spendUsd, budget.capUsd)
  return { pct, level: levelOf(pct, budget.capUsd) }
}

/** Dollar figures are admin-only (the AI settings tab is too); everyone gets the percentage through a banner. */
function buildSpend(budget: Budget, pool: Pool, isAdmin: boolean): McdoAiSpend | null {
  if (!isAdmin) return null
  if (!budget || budget.unavailable) return { unavailable: true, capUsd: 0, spendUsd: 0, pct: 0, level: 'ok', accounts: [] }
  const { pct, level } = budgetLevel(budget)
  const accounts: McdoAiAccount[] = (pool?.slots ?? [])
    .filter((x) => x.configured)
    .map((x) => ({ label: x.label, capUsd: x.capUsd, spendUsd: x.spendUsd, pct: pctOf(x.spendUsd, x.capUsd), status: x.status }))
  return { unavailable: false, capUsd: budget.capUsd, spendUsd: budget.spendUsd, pct, level, accounts }
}

// ---- banners ----------------------------------------------------------------------------------------------------------

function buildBanners(a: {
  view: McdoProgressView
  g: Rec
  paceSettings: PaceSettings
  sendDaysPht: string[]
  nowMs: number
  budgetUnavailable: boolean
  spend: { pct: number; level: 'ok' | 'warn' | 'full' }
}): McdoBanner[] {
  const { view, g, paceSettings: s, nowMs } = a
  const out: McdoBanner[] = []
  const add = (id: string, severity: McdoBanner['severity'], text: string) => out.push({ id, severity, text })

  if (!view.production) add('not_production', 'info', 'This is not the live site, so nothing is sent to McDo from here. The numbers below are for checking only.')
  if (s.sendPaused) add('send_paused', 'error', 'Sending is stopped after repeated problems with the McDo form. An admin has to resume it.')
  if (s.aiPaused) add('ai_paused', 'error', 'Sending is paused because the AI tidy-up is unavailable. It resumes once an admin clears the pause.')
  if (g.formChanged === true) add('form_changed', 'error', 'McDo changed their form. Sending stays stopped until an admin checks and approves the new version.')
  if (s.backlogEnabled && s.backlogPaused) add('backlog_paused', 'warn', 'The backlog is paused by an admin. New UIRs are not affected.')
  if (s.backlogEnabled && !s.backlogPaused && !s.aiPaused && !s.sendPaused && view.pace.dayNumber >= 2 && s.continueAt === null) {
    add('awaiting_continue', 'warn', `Backlog day ${view.pace.dayNumber} is waiting for an admin to press "continue".`)
  }
  if (!s.backlogEnabled) add('backlog_off', 'info', 'Backlog sending is switched off.')
  const capDay = view.newLane.capDay
  if (g.newEnabled === true && capDay > 0 && view.newLane.sentTodayAll >= capDay) {
    add('new_cap', 'warn', `New UIRs reached today's safety limit of ${capDay}. The rest wait until tomorrow.`)
  }
  if (typeof g.backoffUntil === 'string' && Date.parse(g.backoffUntil) > nowMs) {
    add('backoff', 'info', 'McDo’s form asked us to slow down. Sending is backing off for a short while.')
  }
  // Same pure check as the sender watchdog (pace.ts stalledLanes): the new lane by wall clock, the backlog in window time.
  const nowIso = new Date(nowMs).toISOString()
  const backlogBlockedBy = s.backlogEnabled
    ? backlogAllowance({ nowIso, s, sendDaysPht: a.sendDaysPht, sentTodayBacklog: view.pace.sentToday }).blockedBy
    : 'switch_off'
  const stalled = stalledLanes({
    nowMs,
    s,
    newEnabled: g.newEnabled === true,
    oldestNewReadyAt: strOrNull(g.oldestNewReadyAt),
    oldestBacklogTouchedAt: strOrNull(g.oldestBacklogTouchedAt),
    lastBacklogSentAt: strOrNull(g.lastBacklogSentAt),
    backlogBlockedBy,
  })
  if (stalled.includes('new')) {
    add('stalled_new', 'error', 'The new-UIR lane looks stalled: an approved UIR has been waiting to be sent for over 30 minutes and no pause is set. Check the McDo UIR Stats page in Admin.')
  }
  if (stalled.includes('backlog')) {
    add('stalled_backlog', 'error', 'The backlog lane looks stalled: no backlog UIR has moved for a full sending day (counting only the sending window) and no pause is set. Check the McDo UIR Stats page in Admin.')
  }
  if (a.budgetUnavailable) add('ai_spend_unavailable', 'warn', 'The AI budget could not be read, so the AI tidy-up is treated as paused.')
  else if (a.spend.level !== 'ok') {
    const pctText = Math.floor(a.spend.pct)
    add('ai_spend', a.spend.level === 'full' ? 'error' : 'warn',
      a.spend.level === 'full' ? 'The monthly AI budget is used up, so the AI tidy-up is paused.' : `The monthly AI budget is ${pctText}% used.`)
  }
  return out
}

