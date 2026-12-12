// scripts/rls-admin-tier/preflight-lib.mjs
//
// The pure half of the deparse preflight (plan F6; the CLI and its plan wiring are in preflight.mjs, which the SQL arms must not import:
// it reads files and imports the generator). One preflight script = a unit file inside the forced-rollback dry-run wrapper plus, in the
// same transaction and before the rollback, one SQL assertion per rewritten policy: its pg_policies text, whitespace-collapsed by the SQL
// expression regexp_replace(x, '\s+', ' ', 'g') (exactly the restore pins' collapse, NOT norm()), must equal the policy's text in
// docs/rls/batches/<id>.stage-b.json collapsed the same way. A mismatch, or a policy that is absent, raises 'deparse mismatch:
// <table>.<policy>' and the script never reaches DRY-RUN-OK.
import { collapseWsLikeSql, norm } from './batch-lib.mjs'
import { wrapForDryRun } from './dry-run-wrap.mjs'

const lit = (s) => `'${s.replace(/'/g, "''")}'`

// One assertion per policy: rows = [{ table, name, using, check }] with the expected (stage-b) text.
export function assertionSql(rows) {
  const blocks = rows.map((p) => `  IF (SELECT regexp_replace(coalesce(qual, ''), '\\s+', ' ', 'g') || ' | ' || regexp_replace(coalesce(with_check, ''), '\\s+', ' ', 'g')
        FROM pg_policies WHERE schemaname = 'public' AND tablename = ${lit(p.table)} AND policyname = ${lit(p.name)})
     IS DISTINCT FROM ${lit(`${collapseWsLikeSql(p.using) ?? ''} | ${collapseWsLikeSql(p.check) ?? ''}`)} THEN
    RAISE EXCEPTION ${lit(`deparse mismatch: ${p.table}.${p.name}`)};
  END IF;`)
  return `DO $pf$
BEGIN
${blocks.join('\n')}
END $pf$;
`
}

// The preflight script for a unit file's text and the expected rows of the policies it rewrites.
export function preflightSql(unitText, rows, label) {
  return wrapForDryRun(`${unitText}\n${assertionSql(rows)}`, `preflight ${label}`)
}

// The policies on `tables` whose text differs between the prod dump and the stage-b dump (= the ones a unit rewrites), with stage-b's text.
export function changedRows(prod, stageB, tables) {
  const at = (d) => new Map(d.policies.filter((p) => tables.includes(p.table)).map((p) => [`${p.table}|${p.name}`, p]))
  const before = at(prod)
  return [...at(stageB)].filter(([k, p]) => !before.has(k) || norm(before.get(k).using) !== norm(p.using) || norm(before.get(k).check) !== norm(p.check))
    .map(([, p]) => ({ table: p.table, name: p.name, using: p.using, check: p.check }))
}
