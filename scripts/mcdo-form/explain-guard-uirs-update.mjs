#!/usr/bin/env node
// replay-ok: Disposable SQL measurement with synthetic rows (rolled back), not a migration generator.
// scripts/mcdo-form/explain-guard-uirs-update.mjs — before/after cost of a single-row guard_uirs UPDATE (plan docs/superpowers/plans/2026-11-15-mcdo-lock-order.md
// section 7 / task 9: the statement-level sync trigger adds a transition-table scan to every guard_uirs UPDATE statement).
//
//   node scripts/mcdo-form/explain-guard-uirs-update.mjs [label]     run on the dedicated pipeline DB, once before and once after the migration
//
// Three single-row UPDATE shapes, each `explain (analyze, buffers)`ed 15 times in one session (so the plan-cache effects of a pooled connection
// are included) inside a transaction that is rolled back: (a) an UNWATCHED column (reviewer_notes: the common case, the trigger returns at once),
// (b) a watched text column on a McDo UIR (the rules run), (c) a UIR of another client (a watched change the rules ignore). Prints the median
// and max "Execution Time" per shape plus one full plan. Synthetic UUIDs only; takes the machine lock db-eaglewatch like verify.
import { randomUUID } from 'node:crypto'
import { withLock } from '../pipeline/lib/locks.mjs'
import { CONTAINER, assertPipelineContainer, run } from './lib/psql-sessions.mjs'

assertPipelineContainer()
const label = process.argv[2] ?? 'run'
const u = () => randomUUID()
const W = { client: u(), other: u(), det: u(), store: u(), saUser: u(), guardUser: u(), guardEmp: u(), uMcdo: u(), uOther: u() }
const N = 15

const fixture = `
  insert into auth.users (id, email, aud, role) values ('${W.guardUser}', 'ex-${W.client.slice(0, 8)}@explain.invalid', 'authenticated', 'authenticated');
  update public.profiles set roles = array['guard'], status = 'active' where id = '${W.guardUser}';
  insert into public.clients (id, name) values ('${W.client}', 'ex-${W.client.slice(0, 8)}-mcdo'), ('${W.other}', 'ex-${W.client.slice(0, 8)}-other');
  insert into public.detachments (id, name, area, city, client_id, start_date) values ('${W.det}', 'ex ${W.client.slice(0, 8)}', 'NCR', 'Explain City', '${W.client}', '2025-01-01');
  insert into public.stores (id, name, area, client_id, detachment_id) values ('${W.store}', 'ex ${W.client.slice(0, 8)}', 'NCR', '${W.client}', '${W.det}');
  insert into public.employees (id, employee_type, user_id) values ('${W.guardEmp}', 'guard', '${W.guardUser}');
  update public.mcdo_form_settings set mcdo_client_id = '${W.client}';
  insert into public.guard_uirs (id, guard_id, submitted_by, store_id, detachment_id, review_status, incident_date, incident_type, risk_category, what_text) values
    ('${W.uMcdo}', '${W.guardEmp}', '${W.guardUser}', '${W.store}', '${W.det}', 'approved', '2026-11-01 02:00+00', 'plain', 'blue', 'synthetic a'),
    ('${W.uOther}', '${W.guardEmp}', '${W.guardUser}', null, null, 'approved', '2026-11-01 02:00+00', 'plain', 'blue', 'synthetic b');
  update public.guard_uirs set client_id = '${W.other}' where id = '${W.uOther}';
`
const shapes = {
  'a unwatched column (reviewer_notes)': `update public.guard_uirs set reviewer_notes = 'n' || random()::text where id = '${W.uMcdo}'`,
  'b watched column, McDo UIR (rules run)': `update public.guard_uirs set what_text = 'synthetic ' || random()::text where id = '${W.uMcdo}'`,
  'c watched column, other client (rules ignore it)': `update public.guard_uirs set what_text = 'synthetic ' || random()::text where id = '${W.uOther}'`,
}
let sql = `begin;\n${fixture}\n`
for (const [name, stmt] of Object.entries(shapes)) {
  for (let i = 0; i < N; i++) sql += `select 'SHAPE|${name}';\nexplain (analyze, buffers) ${stmt};\n`
}
sql += 'rollback;\n'

await withLock('db-eaglewatch', async () => {
  const r = run(sql)
  if (r.code !== 0) { console.error(r.err); process.exit(1) }
  const lines = r.out.split('\n')
  let cur = ''
  const times = {}
  const plans = {}
  for (const l of lines) {
    if (l.startsWith('SHAPE|')) { cur = l.slice(6); times[cur] ??= []; continue }
    const m = l.match(/^Execution Time: ([\d.]+) ms/)
    if (m) times[cur].push(Number(m[1]))
    if (cur && !(cur in plans)) plans[cur] = []
    if (cur && plans[cur] && times[cur].length === 0) plans[cur].push(l)
  }
  console.log(`explain-guard-uirs-update [${label}] on ${CONTAINER}, ${N} runs per shape, each in one rolled-back transaction`)
  const med = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]
  for (const [name, xs] of Object.entries(times)) {
    console.log(`  ${name}: median ${med(xs).toFixed(3)} ms, min ${Math.min(...xs).toFixed(3)} ms, max ${Math.max(...xs).toFixed(3)} ms`)
  }
  const first = Object.keys(plans)[1]
  console.log(`\nfull plan of the first run of "${first}":\n${(plans[first] ?? []).join('\n')}`)
}, { waitMs: 30 * 60_000, pollMs: 1000 })
