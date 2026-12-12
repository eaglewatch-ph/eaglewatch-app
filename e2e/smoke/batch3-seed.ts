// Synthetic fixtures for e2e/smoke/batch3-screens.spec.ts: the screens PR #1606 ("batch 3") changed, seeded so they can be SEEN.
// Seeds ONLY the pipeline's dedicated Supabase (assertDedicatedStack, the same proof scripts/verify-e2e-seed.mjs makes before the
// shared fixtures go in), with fixed ids + upserts so a rerun is a no-op. Fake names only (Test Supervisor Alpha, @eaglewatch.test).
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { addDaysPHT, phtLocalToIso, todayPHT } from '@/lib/datetime/pht'
import { filterSaPeriods, preferSaBatch, SA_BATCH_NUMBER, type SaPeriod } from '@/lib/sa-payroll/periods'
import { saWindowOf } from '../fixtures/sa-seed-dates'

const PROJECT = 'eaglewatch' // = scripts/verify.mjs PROJECT (names the dedicated Supabase)

// One id space for every row below: e2eb3000-0000-4000-8000-<12 hex>.
const id = (n: number) => `e2eb3000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`

export const PLAIN_ADMIN_EMAIL = 'e2e-plain-admin@eaglewatch.test'
export const SUPERVISOR_NAME = 'Test Supervisor Alpha'
export const COMPLIANCE_DETACHMENT = { id: id(0x100), name: 'Test Compliance Site Alpha' }
export const DMC_DETACHMENT = { id: id(0x200), name: 'Test DMC Site Beta' }
export const DMC_PERIOD_CODE = 'B3DMC'
export const DMC_AUDIT_ACTIONS = ['dmc.generated', 'dmc.signed_uploaded', 'dmc.drift_checked'] as const

const PLAIN_ADMIN_ID = id(0xa1)
const DMC_DOC_ID = id(0x210)

/** Throws unless NEXT_PUBLIC_SUPABASE_URL is loopback on exactly the dedicated stack's API port (config.toml port + the project offset). */
export function assertDedicatedStack(rawUrl: string | undefined): void {
  let url: URL
  try { url = new URL(rawUrl ?? '') } catch { throw new Error(`[batch3 seed] NEXT_PUBLIC_SUPABASE_URL is not a URL: ${JSON.stringify(rawUrl)}`) }
  const config = readFileSync(path.resolve(__dirname, '..', '..', 'supabase', 'config.toml'), 'utf8')
  const section = /^\[api\]\s*$([\s\S]*?)(?=^\[)/m.exec(config)
  const basePort = section && Number(/^\s*port\s*=\s*(\d+)/m.exec(section[1])?.[1])
  if (!basePort) throw new Error('[batch3 seed] could not read the [api] port from supabase/config.toml')
  // portOffsetFor lives in an ES-module script that Playwright's CommonJS loader cannot import, so ask a node child (one source of truth for the hash).
  const offset = Number(execFileSync(process.execPath, ['--input-type=module', '-e', `import { portOffsetFor } from './scripts/pipeline/supabase-local.mjs'; process.stdout.write(String(portOffsetFor(${JSON.stringify(PROJECT)})))`], { cwd: path.resolve(__dirname, '..', '..'), encoding: 'utf8' }))
  const dedicated = basePort + offset
  if (!['127.0.0.1', 'localhost'].includes(url.hostname)) throw new Error(`[batch3 seed] ${url.origin} is not loopback`)
  if (Number(url.port) !== dedicated) throw new Error(`[batch3 seed] ${url.origin} is not the dedicated ${PROJECT}-pipeline stack (expected port ${dedicated})`)
}

function need(name: string): string {
  const v = process.env[name]
  if (!v) throw new Error(`[batch3 seed] missing env ${name} (run through scripts/verify.mjs, which provides it)`)
  return v
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = SupabaseClient<any, 'public', any>

function must<T extends { error: { message: string } | null }>(what: string, res: T): T {
  if (res.error) throw new Error(`[batch3 seed] ${what}: ${res.error.message}`)
  return res
}

export type Batch3Fixture = {
  /** SA payroll period id the compliance page must be opened with (?period=). */
  periodId: string
  /** The bi-monthly window holding both seeded days. */
  window: { start: string; end: string }
  /** The two past days the supervisor's due cells sit on: 6 filed vs 4 required, and 2 filed vs 4 required. */
  overFiledDay: string
  underFiledDay: string
  dmcDocumentId: string
}

async function ensureAuthUser(db: Db, userId: string, email: string, password: string) {
  const made = await db.auth.admin.createUser({ id: userId, email, password, email_confirm: true })
  if (!made.error) return
  const upd = await db.auth.admin.updateUserById(userId, { password, email_confirm: true })
  if (upd.error) throw new Error(`[batch3 seed] auth user ${email}: ${made.error.message} / ${upd.error.message}`)
}

/** A payroll batch by number: the migrations seed 1 and 2 on a real DB; a bare replay may lack them. */
async function ensureBatch(db: Db, batchNumber: number): Promise<string> {
  const found = must('batch lookup', await db.from('payroll_batches').select('id').eq('batch_number', batchNumber).maybeSingle())
  if (found.data) return (found.data as { id: string }).id
  const ins = must('batch insert', await db.from('payroll_batches')
    .insert({ batch_number: batchNumber, start_day: 2, end_day: 16, receive_hours_day: 17, release_pay_day: 20, active: true }).select('id').single())
  return (ins.data as { id: string }).id
}

export async function seedBatch3(): Promise<Batch3Fixture> {
  const url = need('NEXT_PUBLIC_SUPABASE_URL')
  assertDedicatedStack(url)
  const db: Db = createClient(url, need('SUPABASE_SERVICE_ROLE_KEY'), { auth: { persistSession: false, autoRefreshToken: false } })
  const password = need('E2E_TEST_PASSWORD')
  const adminUserId = need('E2E_TEST_ADMIN_USER_ID')
  const up = async (table: string, rows: object | object[], onConflict: string) =>
    must(`upsert ${table}`, await db.from(table).upsert(rows, { onConflict }))

  // ── Dates. Both days are PAST (a DS cell is due once its day is before today) and inside ONE bi-monthly window. ──
  const anchor = addDaysPHT(todayPHT(), -2)
  const window = saWindowOf(anchor)
  const overFiledDay = anchor
  // On a window's first day the neighbour BEFORE it belongs to the previous window; yesterday is then in this one (windows are >= 15 days).
  const underFiledDay = anchor > window.start ? addDaysPHT(anchor, -1) : addDaysPHT(anchor, 1)

  // ── Payroll periods: our own SA window (batch 2) for the compliance page, and a DMC period (batch 1, not a 01/16 start so
  // it never shows in SA lists). Reads dedupe twin windows through preferSaBatch, so the survivor's id is what ?period= takes.
  const saBatchId = await ensureBatch(db, SA_BATCH_NUMBER)
  await up('payroll_periods', { period_code: `E2E-B3-${window.start}`, start_date: window.start, end_date: window.end, batch_id: saBatchId, status: 'open' }, 'batch_id,period_code')
  const rows = must('periods read', await db.from('payroll_periods')
    .select('id, period_code, start_date, end_date, payroll_batches(batch_number)').eq('start_date', window.start).eq('end_date', window.end))
  const periods: SaPeriod[] = (rows.data ?? []).map((r: Record<string, unknown>) => ({
    id: r.id as string, period_code: r.period_code as string, start_date: r.start_date as string, end_date: r.end_date as string,
    batch_number: (r.payroll_batches as { batch_number: number | null } | null)?.batch_number ?? null,
  }))
  const survivor = filterSaPeriods(preferSaBatch(periods))[0]
  if (!survivor) throw new Error('[batch3 seed] no SA period survived the dedupe')

  // ── 1. Compliance: one supervisor, one DS area, 6 filed + 2 filed against 4 required on two past days. ──
  const det = COMPLIANCE_DETACHMENT.id
  const supervisorId = id(0x110), clientId = id(0x101)
  const supPost = id(0x120), postA = id(0x121), postB = id(0x122)
  const quadrant = id(0x130), assignment = id(0x140), template = id(0x150), version = id(0x151)
  await up('clients', { id: clientId, name: 'Test Client Alpha' }, 'id')
  await up('detachments', { id: det, name: COMPLIANCE_DETACHMENT.name, area: 'NCR', city: 'Makati', status: 'operational', allows_consecutive_do: false, client_id: clientId }, 'id')
  await up('detachment_posts', [
    { id: supPost, detachment_id: det, post_code: 'SUP', post_name: 'Test Supervision Post', display_order: 10, shift_filter: 'BOTH', is_active: true },
    { id: postA, detachment_id: det, post_code: 'P1', post_name: 'Test Lobby', display_order: 20, shift_filter: 'BOTH', is_active: true },
    { id: postB, detachment_id: det, post_code: 'P2', post_name: 'Test Gate', display_order: 30, shift_filter: 'BOTH', is_active: true },
  ], 'id')
  await up('inspection_configs', { detachment_id: det, enabled: true, target_pct: 90 }, 'detachment_id')
  await up('inspection_quadrants', { id: quadrant, detachment_id: det, name: 'Test Quadrant', sort_order: 0 }, 'id')
  await up('inspection_quadrant_posts', [{ quadrant_id: quadrant, post_id: postA }, { quadrant_id: quadrant, post_id: postB }], 'quadrant_id,post_id')
  await up('inspection_assignments', {
    id: assignment, detachment_id: det, supervisory_post_id: supPost, shift: 'DS', covers_all: false, quadrant_ids: [quadrant],
    rounds_per_shift: 4, required_checks_per_shift: 4, is_active: true,
  }, 'id')
  await up('inspection_templates', { id: template, detachment_id: det }, 'id')
  await up('inspection_template_versions', { id: version, template_id: template, version_no: 1, published_at: new Date().toISOString() }, 'id')
  must('template current version', await db.from('inspection_templates').update({ current_version_id: version }).eq('id', template))
  await up('employees', { id: supervisorId, full_name: SUPERVISOR_NAME, employee_type: 'supervisor', status: 'on_duty', guard_code: 'B3-S-0001', detachment_id: det }, 'id')

  // The supervisory post is manned (submitted DAR) on both days, so the cells are attributed to the supervisor.
  await up('dar_entries', [overFiledDay, underFiledDay].map((day, i) => ({
    id: id(0x160 + i), detachment_id: det, post_id: supPost, work_date: day, shift: 'DS', guard_id: supervisorId,
    time_in: phtLocalToIso(`${day}T08:00`), time_out: phtLocalToIso(`${day}T20:00`), status_code: 'present',
    draft_or_submitted: 'submitted', post_name_at_submit: 'Test Supervision Post',
  })), 'id')

  // 6 checks on the first day, 2 on the second. filed_at is stamped to now() by a BEFORE INSERT trigger, so it is set by a
  // follow-up UPDATE (the trigger is insert-only); each lands on its own PHT morning/afternoon hour of the cell's day.
  const submissions = [
    ...Array.from({ length: 6 }, (_, i) => ({ n: i, day: overFiledDay })),
    ...Array.from({ length: 2 }, (_, i) => ({ n: 6 + i, day: underFiledDay })),
  ]
  await up('inspection_submissions', submissions.map(({ n, day }) => ({
    id: id(0x300 + n), detachment_id: det, post_id: n % 2 === 0 ? postA : postB, post_name_snapshot: n % 2 === 0 ? 'Test Lobby' : 'Test Gate',
    shift: 'DS', inspection_date: day, template_version_id: version, submitted_by: adminUserId,
  })), 'id')
  for (const { n, day } of submissions) {
    must(`submission ${n} filed_at`, await db.from('inspection_submissions').update({ filed_at: phtLocalToIso(`${day}T${String(8 + n % 6).padStart(2, '0')}:30`) }).eq('id', id(0x300 + n)))
  }

  // ── 2. DMC audit drawer: a document, three audit rows, and a PLAIN admin (roles ['admin'], classification `manhour`; not super_admin). ──
  const dmcClient = id(0x201)
  const batch1 = await ensureBatch(db, 1)
  await up('clients', { id: dmcClient, name: 'Test Client Beta' }, 'id')
  await up('detachments', { id: DMC_DETACHMENT.id, name: DMC_DETACHMENT.name, area: 'NCR', city: 'Pasig', status: 'operational', allows_consecutive_do: false, client_id: dmcClient, batch_id: batch1 }, 'id')
  await up('payroll_periods', { period_code: DMC_PERIOD_CODE, start_date: '2026-02-03', end_date: '2026-02-17', batch_id: batch1, status: 'open' }, 'batch_id,period_code')
  await up('dmc_documents', { id: DMC_DOC_ID, detachment_id: DMC_DETACHMENT.id, client_id: dmcClient, period_code: DMC_PERIOD_CODE, period_type: 'payroll', period_start: '2026-02-03', period_end: '2026-02-17' }, 'id')
  const now = Date.now()
  await up('audit_log', DMC_AUDIT_ACTIONS.map((action, i) => ({
    id: id(0x220 + i), created_at: new Date(now - (i + 1) * 3_600_000).toISOString(), actor_email: 'test-dmc-actor@eaglewatch.test', actor_role: 'admin',
    action, resource_type: 'dmc_documents', resource_id: DMC_DOC_ID, metadata: { note: `synthetic audit entry ${i + 1}` },
  })), 'id')
  await ensureAuthUser(db, PLAIN_ADMIN_ID, PLAIN_ADMIN_EMAIL, password)
  await up('profiles', { id: PLAIN_ADMIN_ID, email: PLAIN_ADMIN_EMAIL, full_name: 'Test Plain Admin', roles: ['admin'], admin_classifications: ['manhour'], status: 'active' }, 'id')

  return { periodId: survivor.id, window, overFiledDay, underFiledDay, dmcDocumentId: DMC_DOC_ID }
}
