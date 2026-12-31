// scripts/rls-admin-tier/realtime-smoke.mjs
//
// Local-only Realtime check for admin-tier PR 1: Realtime must still deliver rows whose SELECT policy
// goes through the re-pointed helpers.
//   supervisor_notifications "admin realtime read": (SELECT is_active_user()) AND (SELECT is_admin())
//   deployment_soundoffs "admin/supervisor read": (SELECT is_active_user()) AND (SELECT is_admin_or_supervisor())
// Subscribers: a tier user (super_admin + admin), a supervisor, a guard. The notification is addressed to
// a fourth, non-subscribed account, so only the admin policy can deliver it. Expected deliveries:
//   tier: both tables; supervisor: deployment_soundoffs only; guard: neither.
// Every wait is bounded (15 s per subscription), and users, rows and channels are cleaned up in finally.
//
// --case b1 (RLS admin-tier batch B1): the two Realtime-published B1 tables the supervisors-portal roster listens
// on (app/dashboard/supervisors-portal/roster/RosterRealtime.tsx), subscribed as postgres_changes INSERT exactly as
// that component does:
//   leave_3rd_day_status  "read own or higher": is_active_user() AND (submitter OR is_admin_tier() OR sa/supervisor)
//   back_to_duty_requests "read own or higher": same shape
// Subscribers: a tier user, a supervisor, a guard. The rows are submitted by a FOURTH account (a guard, not
// subscribed), so no subscriber gets them through the "own" arm. Expected deliveries:
//   tier: both tables; supervisor: both tables; guard: neither.
// Run it against main's migrations ("before") and the branch's ("after"): the delivery table must be identical.
//
// --case b2 (RLS admin-tier batch B2): the two Realtime-published B2 tables the dashboard listens on
// (lib/hooks/useDashboardRealtime.tsx), subscribed as postgres_changes INSERT and UPDATE exactly as that hook does:
//   guard_movement_reports "gmv: read scoped": is_active_user() AND (submitter OR is_admin_tier() OR supervisor linked to the detachment)
//   guard_requests        "scoped_read":      is_active_user() AND (is_admin_tier() OR filing supervisor OR detachment supervisor OR subject guard)
// Setup: one client, one detachment D, a supervisor account linked to D (employees.user_id + detachment_supervisors row).
// Subscribers: a tier user, the linked supervisor, an unlinked guard. A FOURTH account (a guard, not subscribed) is the
// submitter / filing supervisor of one row per table on D; each row is then updated once. Expected deliveries per
// subscriber: tier 4 (2 tables x INSERT+UPDATE); linked supervisor 4; unlinked guard 0.
// Run it before (main's migrations) and after (the branch's): the delivery table must be identical.
//
// --case b3a (RLS admin-tier batch B3a): ALL FOUR Realtime-published B3a tables, subscribed as postgres_changes INSERT and UPDATE
// (the DAR dashboard, app/dashboard/admin/manhour/dar/DarDashboardRealtime.tsx, and the sound-off lists):
//   sa_soundoffs            "sa_soundoffs: read own or admin": is_active_user() AND (submitter OR SA link OR is_admin_tier() OR supervisor)
//   dar_entries             dar_entries_select_scoped:         is_active_user() AND (is_admin_tier() OR detachment supervisor OR covering supervisor)
//   dar_supervisor_coverage dar_cov_read:                      is_active_user() AND (is_admin_tier() OR detachment supervisor OR the covering employee)
//   non_conforming_tags     (SELECT 'nct: authenticated read' names the admin tier; the WRITE policy nct: admin_insert too): the tier user
//                           INSERTS through its own authed client, so the WITH CHECK is exercised, and only the tier user receives it.
// Setup: one detachment D (no clients/detachments rows needed: the policies read only detachment_supervisors / dar_supervisor_coverage),
// a supervisor 'sup' linked to D (employees.user_id + detachment_supervisors), a covering supervisor 'cov' (a dar_supervisor_coverage row for D,
// not assigned to D), an SA linked by employees.user_id. A FOURTH account (a guard, not subscribed) submits the sound-off.
// Subscribers: tier, sup, guard, sa, cov. Expected deliveries (INSERT and UPDATE each):
//   sa_soundoffs: tier, sa (linked), sup and cov (the supervisor role arm), NOT guard
//   dar_entries and dar_supervisor_coverage: tier, sup, cov, NOT guard, NOT sa
//   non_conforming_tags INSERT: tier only (read rule: 20270406100000_staff_table_read_rules.sql)
// Run it against the pre-batch policies and the branch's: the delivery table must be identical for the other three tables. non_conforming_tags INSERT
// is expected as tier only from migration 20270406100000 onward, so a run on earlier policies reports a difference there. The first run is also the baseline for
// whether a supervisor-only subscriber receives a sound-off on main at all.
//
// Usage: node scripts/rls-admin-tier/realtime-smoke.mjs [--case pr1|b1|b2|b3a] --url http://127.0.0.1:<api port> --service-key <key> --anon-key <key> --container supabase_db_rls-admin-tier
// (all three from `supabase status --workdir ../rls-admin-tier.stack`). Never point it at production.
import { createClient } from '@supabase/supabase-js'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'

const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : undefined }
const CASE = arg('case') ?? 'pr1'
if (!['pr1', 'b1', 'b2', 'b3a'].includes(CASE)) { console.error(`unknown --case ${CASE}: expected pr1, b1, b2 or b3a`); process.exit(2) }
const API_URL = arg('url'); const SERVICE = arg('service-key'); const ANON = arg('anon-key'); const C = arg('container')
if (!API_URL || !SERVICE || !ANON || !C) { console.error('missing --url/--service-key/--anon-key/--container'); process.exit(2) }
// Local-only guard: parse the URL and look at its real hostname. A prefix regex is bypassable
// (`http://127.0.0.1:1@evil.example/` has the host evil.example). The shared e2e-ci stack is refused too.
let apiHost = null; let apiProto = null
try { const u = new globalThis.URL(API_URL); apiHost = u.hostname; apiProto = u.protocol } catch { /* refused below */ }
if (apiProto !== 'http:' || !['127.0.0.1', 'localhost'].includes(apiHost)) { console.error('realtime-smoke is local-only: --url must be http://127.0.0.1:<port> or http://localhost:<port>'); process.exit(2) }
if (/e2e-ci/.test(C)) { console.error('realtime-smoke refuses the shared e2e-ci stack: use the private stack container'); process.exit(2) }

const admin = createClient(API_URL, SERVICE, { auth: { persistSession: false } })
const psql = (sql) => execFileSync('docker', ['exec', '-i', C, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-qAt', '-f', '-'], { input: sql, encoding: 'utf8' })

const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`timed out after ${ms} ms: ${what}`)), ms))])
const made = []
const channels = []
let notifId
let soId
let leaveId
let btdId
let gmvId
let grId
let clientId
let detId
let supEmpId
let supLinkId
let saEmpId
let covEmpId
let covId
let darId
let sfId
let nctId
let nctEmpId
let nctLabelId
const probeIds = []

async function user(label, roles, { signIn = true } = {}) {
  const email = `rt-${label}-${Date.now()}@smoke.invalid`
  const password = `Smoke-${randomUUID()}`
  const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true })
  if (error) throw error
  made.push(data.user.id)
  psql(`UPDATE public.profiles SET roles = ARRAY[${roles.map((r) => `'${r}'`).join(',')}]::text[], status = 'active' WHERE id = '${data.user.id}';`)
  if (!signIn) return { label, id: data.user.id }
  const client = createClient(API_URL, ANON, { auth: { persistSession: false } })
  const { error: e2 } = await client.auth.signInWithPassword({ email, password })
  if (e2) throw e2
  return { label, client, id: data.user.id }
}

// `got` = ids of every delivered row; `events` = "<EVENT>:<id>" (b2 tells INSERT from UPDATE).
function listen(u, table, eventTypes = ['INSERT']) {
  const got = []
  const events = []
  let ch = u.client.channel(`smoke-${u.label}-${table}-${randomUUID()}`)
  for (const event of eventTypes) ch = ch.on('postgres_changes', { event, schema: 'public', table }, (p) => { got.push(p.new.id); events.push(`${event}:${p.new.id}`) })
  channels.push(ch)
  return withTimeout(new Promise((resolve, reject) => ch.subscribe((st, err) => {
    if (st === 'SUBSCRIBED') resolve({ got, events, ch })
    else if (st === 'CHANNEL_ERROR' || st === 'TIMED_OUT') reject(err ?? new Error(`${u.label}/${table}: ${st}`))
  })), 15000, `subscribe ${u.label}/${table}`)
}

let bad = 0
try {
  const tier = await user('tier', ['super_admin', 'admin'])
  const sup = await user('sup', ['guard', 'supervisor'])
  const guard = await user('guard', ['guard'])
  // pr1: the notification goes to a FOURTH account (FK to auth.users), so no subscriber receives it through the
  // "select own" policy: delivery to the tier user can only come from the admin policy (is_admin()).
  // b1: the same fourth account is the SUBMITTER of the two B1 rows, so the "own" arm cannot deliver either.
  // b2: the same fourth account is the submitter (gmv) and filing supervisor (guard_requests) of the two rows.
  const sa = CASE === 'b3a' ? await user('sa', ['sa']) : null
  const cov = CASE === 'b3a' ? await user('cov', ['guard', 'supervisor']) : null
  const recipient = await user(CASE === 'pr1' ? 'recipient' : 'submitter', ['guard'], { signIn: false })
  const subs = {}
  const tables = CASE === 'b1' ? ['leave_3rd_day_status', 'back_to_duty_requests']
    : CASE === 'b2' ? ['guard_movement_reports', 'guard_requests'] : CASE === 'b3a' ? ['sa_soundoffs', 'dar_entries', 'dar_supervisor_coverage', 'non_conforming_tags'] : ['supervisor_notifications', 'deployment_soundoffs']
  // b2 subscribes to INSERT and UPDATE on one channel per (user, table). The dashboard hook (lib/hooks/useDashboardRealtime.tsx)
  // instead shares ONE multiplexed channel for all its cards; each of its listeners is still a separate postgres_changes
  // subscription that Realtime authorises against that table's SELECT policy for the connected user, so the delivery rule under
  // test is the same. The smoke splits the channels on purpose: a refused or failed table is then attributed to that table and
  // cannot hide behind (or take down) another table's subscription, and INSERT and UPDATE share a channel per table.
  const subscribers = CASE === 'b3a' ? [tier, sup, guard, sa, cov] : [tier, sup, guard]
  for (const u of subscribers) for (const t of tables) subs[`${u.label}:${t}`] = await listen(u, t, CASE === 'b2' || CASE === 'b3a' ? ['INSERT', 'UPDATE'] : ['INSERT'])
  // The warm-up below watches the guard on supervisor_notifications; b1 and b2 do not otherwise subscribe to it.
  if (CASE !== 'pr1') subs['guard:supervisor_notifications'] = await listen(guard, 'supervisor_notifications')

  // Warm-up. Measured 2026-10-12: the FIRST run after a `supabase db reset` delivers nothing to anyone, because
  // Realtime's replication stream is not attached yet when the rows land. A probe addressed to the guard
  // (delivered by the "select own" policy, which does not go through the helpers under test) is re-sent every
  // 4 s until the guard sees it, so a cold stream is waited out and is never mistaken for a policy result.
  const guardSeen = subs['guard:supervisor_notifications'].got
  for (let i = 0; i < 10 && !probeIds.some((p) => guardSeen.includes(p)); i++) {
    const pid = randomUUID(); probeIds.push(pid)
    psql(`INSERT INTO public.supervisor_notifications (id, recipient_user_id, kind, title, body) VALUES ('${pid}', '${guard.id}', 'smoke', 'warm-up', 'warm-up');`)
    await new Promise((r) => setTimeout(r, 4000))
  }
  if (!probeIds.some((p) => guardSeen.includes(p))) throw new Error('Realtime delivered nothing, even to the guard, after 40 s: the stream is not live')

  let want; let rowOf
  // delivered(k): did subscription key k receive its expected row? b2 keys carry the event: "<user>:<table>:<EVENT>".
  let delivered = (k) => subs[k].got.includes(rowOf(k))
  if (CASE === 'b3a') {
    detId = randomUUID(); supEmpId = randomUUID(); supLinkId = randomUUID(); saEmpId = randomUUID(); covEmpId = randomUUID()
    covId = randomUUID(); darId = randomUUID(); sfId = randomUUID(); nctId = randomUUID(); nctEmpId = randomUUID(); nctLabelId = randomUUID()
    const sfx = randomUUID().slice(0, 8)
    // Setup and the insert path are not under test, delivery is: replica mode skips FKs and triggers; Realtime still sees the WAL change.
    psql(`SET session_replication_role = replica;
INSERT INTO public.employees (id, employee_type, user_id) VALUES ('${supEmpId}', 'supervisor', '${sup.id}'), ('${saEmpId}', 'sa', '${sa.id}'), ('${covEmpId}', 'supervisor', '${cov.id}'), ('${nctEmpId}', 'guard', NULL);
INSERT INTO public.detachment_supervisors (id, detachment_id, employee_id) VALUES ('${supLinkId}', '${detId}', '${supEmpId}');
INSERT INTO public.non_conforming_tag_labels (id, label) VALUES ('${nctLabelId}', 'rt-smoke-label-${sfx}');
SET session_replication_role = origin;`)
    const keys = (ev) => ['tier', 'sup', 'guard', 'sa', 'cov'].flatMap((u) => tables.filter((t) => t !== 'non_conforming_tags' || ev === 'INSERT').map((t) => `${u}:${t}:${ev}`))
    // Who must receive what (see the header). Everything else must NOT be delivered.
    const receivers = {
      sa_soundoffs: ['tier', 'sa', 'sup', 'cov'],
      dar_entries: ['tier', 'sup', 'cov'],
      dar_supervisor_coverage: ['tier', 'sup', 'cov'],
      non_conforming_tags: ['tier'],
    }
    const expectFor = (k) => { const [u, t] = k.split(':'); return receivers[t].includes(u) }
    const rowIds = { sa_soundoffs: sfId, dar_entries: darId, dar_supervisor_coverage: covId, non_conforming_tags: nctId }
    rowOf = (k) => rowIds[k.split(':')[1]]
    delivered = (k) => { const [u, t, ev] = k.split(':'); return subs[`${u}:${t}`].events.includes(`${ev}:${rowOf(k)}`) }
    const waitFor = async (ks) => { for (let waited = 0; waited < 15000 && !ks.every(delivered); waited += 500) await new Promise((r) => setTimeout(r, 500)) }
    const only = (ev, t) => keys(ev).filter((k) => k.split(':')[1] === t && expectFor(k))
    // The coverage row first: dar_entries delivery to the covering supervisor depends on it already being committed.
    psql(`SET session_replication_role = replica;
INSERT INTO public.dar_supervisor_coverage (id, detachment_id, covering_employee_id, covering_from, covering_until)
  VALUES ('${rowIds.dar_supervisor_coverage}', '${detId}', '${covEmpId}', current_date - 1, current_date + 1);
SET session_replication_role = origin;`)
    await waitFor(only('INSERT', 'dar_supervisor_coverage'))
    psql(`SET session_replication_role = replica;
INSERT INTO public.dar_entries (id, detachment_id, post_id, work_date, shift, status_code, draft_or_submitted)
  VALUES ('${darId}', '${detId}', '${randomUUID()}', current_date, 'DS', 'present', 'draft');
INSERT INTO public.sa_soundoffs (id, sa_id, submitted_by, status, shift, type)
  VALUES ('${sfId}', '${saEmpId}', '${recipient.id}', 'on_duty', 'DS', 'start');
SET session_replication_role = origin;`)
    await waitFor([...only('INSERT', 'dar_entries'), ...only('INSERT', 'sa_soundoffs')])
    // The tier user inserts a tag through its own authed client: nct: admin_insert (rewritten) must still admit it, and Realtime must deliver it.
    const { error: nctErr } = await tier.client.from('non_conforming_tags').insert({ id: nctId, employee_id: nctEmpId, label_id: nctLabelId, tagged_by: tier.id })
    if (nctErr) throw new Error(`tier insert into non_conforming_tags refused: ${nctErr.message}`)
    await waitFor(only('INSERT', 'non_conforming_tags'))
    psql(`SET session_replication_role = replica;
UPDATE public.dar_supervisor_coverage SET reason = 'smoke-update' WHERE id = '${rowIds.dar_supervisor_coverage}';
UPDATE public.dar_entries SET notes = 'smoke-update' WHERE id = '${darId}';
UPDATE public.sa_soundoffs SET latitude = 1 WHERE id = '${sfId}';
SET session_replication_role = origin;`)
    await waitFor(['dar_supervisor_coverage', 'dar_entries', 'sa_soundoffs'].flatMap((t) => only('UPDATE', t)))
    want = Object.fromEntries([...keys('INSERT'), ...keys('UPDATE')].map((k) => [k, expectFor(k)]))
  } else if (CASE === 'b2') {
    clientId = randomUUID(); detId = randomUUID(); supEmpId = randomUUID(); supLinkId = randomUUID()
    gmvId = randomUUID(); grId = randomUUID()
    const sfx = randomUUID().slice(0, 8)
    // Setup and the insert path are not under test, delivery is: replica mode skips FKs and triggers; Realtime still
    // sees the WAL change. D belongs to a throwaway client; the supervisor is linked to D the way the app links one
    // (employees.user_id + a detachment_supervisors row).
    psql(`SET session_replication_role = replica;
INSERT INTO public.clients (id, name) VALUES ('${clientId}', 'rt-smoke-client-${sfx}');
INSERT INTO public.detachments (id, name, area, city, client_id) VALUES ('${detId}', 'rt-smoke-det-${sfx}', 'NCR', 'Smoke', '${clientId}');
INSERT INTO public.employees (id, employee_type, user_id) VALUES ('${supEmpId}', 'supervisor', '${sup.id}');
INSERT INTO public.detachment_supervisors (id, detachment_id, employee_id) VALUES ('${supLinkId}', '${detId}', '${supEmpId}');
SET session_replication_role = origin;`)
    const sendRows = () => psql(`SET session_replication_role = replica;
INSERT INTO public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, effective_date)
  VALUES ('${gmvId}', '${recipient.id}', '${randomUUID()}', '${detId}', 'on_sick_leave', current_date);
INSERT INTO public.guard_requests (id, request_type, subject_guard_id, filing_supervisor_id, detachment_id, start_date, end_date, date_submitted)
  VALUES ('${grId}', 'vacation_leave', '${randomUUID()}', '${recipient.id}', '${detId}', current_date, current_date, current_date);
SET session_replication_role = origin;`)
    const updateRows = () => psql(`SET session_replication_role = replica;
UPDATE public.guard_movement_reports SET reviewer_notes = 'smoke-update' WHERE id = '${gmvId}';
UPDATE public.guard_requests SET admin_note = 'smoke-update' WHERE id = '${grId}';
SET session_replication_role = origin;`)
    const keys = (ev) => ['tier', 'sup', 'guard'].flatMap((u) => tables.map((t) => `${u}:${t}:${ev}`))
    const expectFor = (k) => !k.startsWith('guard:')
    rowOf = (k) => (k.split(':')[1] === 'guard_movement_reports' ? gmvId : grId)
    delivered = (k) => { const [u, t, ev] = k.split(':'); return subs[`${u}:${t}`].events.includes(`${ev}:${rowOf(k)}`) }
    const waitFor = async (ks) => { for (let waited = 0; waited < 15000 && !ks.every(delivered); waited += 500) await new Promise((r) => setTimeout(r, 500)) }
    sendRows()
    await waitFor(keys('INSERT').filter(expectFor))
    updateRows()
    await waitFor(keys('UPDATE').filter(expectFor))
    want = Object.fromEntries([...keys('INSERT'), ...keys('UPDATE')].map((k) => [k, expectFor(k)]))
  } else if (CASE === 'b1') {
    leaveId = randomUUID(); btdId = randomUUID()
    // Insert path is not under test, delivery is: replica mode skips the employees FK (guard_id) and triggers;
    // Realtime still sees the WAL change. submitted_by = the unsubscribed fourth account.
    psql(`SET session_replication_role = replica;
INSERT INTO public.leave_3rd_day_status (id, guard_id, submitted_by, leave_type, report_date)
  VALUES ('${leaveId}', '${randomUUID()}', '${recipient.id}', 'sick', current_date);
INSERT INTO public.back_to_duty_requests (id, guard_id, submitted_by, return_date)
  VALUES ('${btdId}', '${randomUUID()}', '${recipient.id}', current_date);
SET session_replication_role = origin;`)
    want = {
      'tier:leave_3rd_day_status': true, 'tier:back_to_duty_requests': true,
      'sup:leave_3rd_day_status': true, 'sup:back_to_duty_requests': true,
      'guard:leave_3rd_day_status': false, 'guard:back_to_duty_requests': false,
    }
    rowOf = (k) => (k.endsWith('leave_3rd_day_status') ? leaveId : btdId)
  } else {
    notifId = randomUUID(); soId = randomUUID()
    psql(`INSERT INTO public.supervisor_notifications (id, recipient_user_id, kind, title, body) VALUES ('${notifId}', '${recipient.id}', 'smoke', 'smoke', 'smoke');
SET session_replication_role = replica;
INSERT INTO public.deployment_soundoffs (id, movement_id, guard_id, recorded_by, recorded_by_role, method, sounded_off_at)
  VALUES ('${soId}', '${randomUUID()}', '${randomUUID()}', '${tier.id}', 'admin', 'verified', now());
SET session_replication_role = origin;`)
    want = {
      'tier:supervisor_notifications': true, 'tier:deployment_soundoffs': true,
      'sup:supervisor_notifications': false, 'sup:deployment_soundoffs': true,
      'guard:supervisor_notifications': false, 'guard:deployment_soundoffs': false,
    }
    rowOf = (k) => (k.endsWith('supervisor_notifications') ? notifId : soId)
  }
  // Bounded wait: up to 15 s for every expected delivery, then 5 s more so a wrongly-delivered row can show up.
  const positives = Object.entries(want).filter(([, e]) => e).map(([k]) => k)
  for (let waited = 0; waited < 15000 && !positives.every(delivered); waited += 500) await new Promise((r) => setTimeout(r, 500))
  await new Promise((r) => setTimeout(r, 5000))

  console.log(`case ${CASE}`)
  for (const [k, expected] of Object.entries(want)) {
    const got = delivered(k)
    console.log(`${got === expected ? 'ok  ' : 'FAIL'} ${k}: delivered=${got} expected=${expected}`)
    if (got !== expected) bad++
  }
} catch (e) {
  console.error(`realtime-smoke: aborted: ${e.message}`)
  bad++
} finally {
  // Every resource is removed in its own try, so one failed delete never skips the rest.
  // A failed delete leaves a smoke row behind, so it bumps `bad` like the user cleanup below: the exit turns non-zero.
  const step = (what, fn) => { try { fn() } catch (e) { console.error(`cleanup ${what}: ${e.message}`); bad++ } }
  for (const ch of channels) { try { await ch.unsubscribe() } catch { /* best effort */ } }
  step('supervisor_notifications', () => notifId && psql(`DELETE FROM public.supervisor_notifications WHERE id = '${notifId}';`))
  step('deployment_soundoffs', () => soId && psql(`DELETE FROM public.deployment_soundoffs WHERE id = '${soId}';`))
  step('leave_3rd_day_status', () => leaveId && psql(`DELETE FROM public.leave_3rd_day_status WHERE id = '${leaveId}';`))
  step('back_to_duty_requests', () => btdId && psql(`DELETE FROM public.back_to_duty_requests WHERE id = '${btdId}';`))
  step('warm-up probes', () => probeIds.length && psql(`DELETE FROM public.supervisor_notifications WHERE id IN (${probeIds.map((p) => `'${p}'`).join(',')});`))
  // b2 rows: replica mode so the audit/sync triggers stay out of the way; deleted child-first by hand (no FK cascade in replica mode).
  step('guard_movement_reports', () => gmvId && psql(`SET session_replication_role = replica; DELETE FROM public.guard_movement_reports WHERE id = '${gmvId}';`))
  step('guard_requests', () => grId && psql(`SET session_replication_role = replica; DELETE FROM public.guard_requests WHERE id = '${grId}';`))
  step('b3a rows', () => CASE === 'b3a' && detId && psql(`SET session_replication_role = replica;
DELETE FROM public.non_conforming_tags WHERE id = '${nctId ?? randomUUID()}';
DELETE FROM public.non_conforming_tag_audits WHERE changed_by IN ('${made.join("','")}');
DELETE FROM public.non_conforming_tag_labels WHERE id ='${nctLabelId ?? randomUUID()}';
DELETE FROM public.dar_entries WHERE id = '${darId ?? randomUUID()}';
DELETE FROM public.sa_soundoffs WHERE id = '${sfId ?? randomUUID()}';
DELETE FROM public.dar_supervisor_coverage WHERE detachment_id = '${detId ?? randomUUID()}';
DELETE FROM public.employees WHERE id IN ('${saEmpId ?? randomUUID()}', '${covEmpId ?? randomUUID()}', '${nctEmpId ?? randomUUID()}');`))
  step('detachment_supervisors', () => supLinkId && psql(`SET session_replication_role = replica; DELETE FROM public.detachment_supervisors WHERE id = '${supLinkId}';`))
  step('employees', () => supEmpId && psql(`SET session_replication_role = replica; DELETE FROM public.employees WHERE id = '${supEmpId}';`))
  step('detachments', () => detId && psql(`SET session_replication_role = replica; DELETE FROM public.detachments WHERE id = '${detId}';`))
  step('clients', () => clientId && psql(`SET session_replication_role = replica; DELETE FROM public.clients WHERE id = '${clientId}';`))
  // On a stack with no other super admin the super_admin floor trigger refuses to delete the tier user
  // (measured 2026-10-12: auth answers a bare 500 "unexpected_failure"). Triggers are off under
  // session_replication_role = replica, so demote the throwaway profiles first, then delete the auth users.
  // supabase-js RETURNS errors rather than throwing, so every result's .error is read.
  try {
    if (made.length) psql(`SET session_replication_role = replica;
UPDATE public.profiles SET roles = ARRAY['guard']::text[] WHERE id IN (${made.map((u) => `'${u}'`).join(',')});
SET session_replication_role = origin;`)
  } catch (e) { console.error(`cleanup demote: ${e.message}`); bad++ }
  for (const uid of made) {
    try {
      const { error } = await admin.auth.admin.deleteUser(uid)
      if (error) { console.error(`cleanup user ${uid}: ${error.message}`); bad++ }
    } catch (e) { console.error(`cleanup user ${uid}: ${e.message}`); bad++ }
  }
}
process.exit(bad ? 1 : 0)
