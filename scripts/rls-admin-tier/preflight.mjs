// scripts/rls-admin-tier/preflight.mjs
//
// The deparse PREFLIGHT for one batch unit (plan F6): a dry-run script that is the unit's own file inside the forced-rollback
// wrapper (dry-run-wrap.mjs) plus, inside the same transaction and before the rollback, one SQL assertion per rewritten policy:
// its pg_policies text (whitespace-collapsed by the SQL expression regexp_replace(x, '\s+', ' ', 'g'), exactly the restore pins'
// collapse, NOT norm()) must equal the policy's text in docs/rls/batches/<id>.stage-b.json (the replay catalog after the units,
// collapsed the same way). A mismatch, or a policy that is absent, raises 'deparse mismatch: <table>.<policy>' and the script never
// reaches DRY-RUN-OK. Success is the error text DRY-RUN-OK, as for every dry run.
//
// Why it exists: the forward postconditions check policy sets, roles and the tier, not full-text equality, and the restore pins prove
// the PRE-batch text only. Prod's PG minor can deparse differently from the replay's; this is where that would show, in a rolled-back
// transaction, with nothing applied. One script per unit, so a hot table's unit never shares a transaction with another unit.
//
//   node scripts/rls-admin-tier/preflight.mjs b3a --unit=U3 > /tmp/preflight-U3.sql
// It is generated from the committed prod dump, the dump-time baseline and the stage-b dump (stage-a for an A unit), so it cannot drift from the unit files.
// Exit: 0 ok, 1 problems (plan refused / stage dump inconsistent), 2 usage.
import { existsSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { planBatch } from './generate-batch.mjs'
import { assertionSql, preflightSql } from './preflight-lib.mjs'

const readDump = (file) => { const d = JSON.parse(readFileSync(file, 'utf8')); return typeof d.dump === 'string' ? JSON.parse(d.dump) : d }
export { assertionSql, preflightSql }

// The expected rows of one unit, from the plan and the stage dump (stage-b; stage-a for an A unit).
export function unitRows(plan, stageB, label) {
  const u = plan.units.find((x) => x.label === label)
  if (!u) throw new Error(`no unit ${label}`)
  const at = new Map(stageB.policies.map((p) => [`${p.table}|${p.name}`, p]))
  return { unit: u, rows: u.ddl.map((d) => {
    const p = at.get(`${d.table}|${d.name}`)
    if (!p) throw new Error(`stage dump has no public.${d.table}.${d.name}`)
    return { table: d.table, name: d.name, using: p.using, check: p.check }
  }) }
}

export async function main(argv) {
  const id = argv[0]
  const unitArg = argv.find((a) => a.startsWith('--unit='))
  if (!id || id.startsWith('--') || !unitArg) { console.error('usage: preflight.mjs <batch> --unit=<label>'); return 2 }
  const dir = 'docs/rls/batches'
  for (const f of [`${dir}/${id}.prod.json`, `${dir}/${id}.baseline-before.json`, `${dir}/${id}.stage-b.json`]) {
    if (!existsSync(f)) { console.error(`preflight needs ${f} (missing)`); return 2 }
  }
  const { default: batch } = await import(`./batches/${id}.mjs`)
  const plan = planBatch(batch, readDump(`${dir}/${id}.prod.json`), JSON.parse(readFileSync(`${dir}/${id}.baseline-before.json`, 'utf8')))
  if (plan.problems.length) { for (const p of plan.problems) console.error(`✗ ${p}`); return 1 }
  const label = unitArg.slice('--unit='.length)
  // An A unit (active-user gates) is applied after the B units, so its expected text is the stage-a dump (after all units), not stage-b.
  const isA = !!plan.units.find((x) => x.label === label)?.activeGated.length
  const stageFile = `${dir}/${id}.${isA ? 'stage-a' : 'stage-b'}.json`
  if (!existsSync(stageFile)) { console.error(`preflight needs ${stageFile} (missing)`); return 2 }
  let got
  try { got = unitRows(plan, readDump(stageFile), label) } catch (e) { console.error(`✗ ${e.message}`); return 1 }
  if (!got.rows.length) { console.error(`✗ ${label} rewrites no policy: a preflight would assert nothing`); return 1 }
  process.stdout.write(preflightSql(readFileSync(got.unit.file, 'utf8'), got.rows, `${id} ${label}`))
  return 0
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main(process.argv.slice(2)).then((c) => process.exit(c))
