// scripts/sql-arms/20261012140000-audit-log-actor-role-department-manager.mjs
// Arms for 20261012140000_audit_log_actor_role_department_manager.sql: widen the audit_log.actor_role
// CHECK so lib/audit-log.ts can log a department manager as 'department_manager'.
//
// The fixture is the REAL audit_log table, sliced verbatim from 20260507174342_audit_log.sql (only
// auth.users is a stub), so the constraint the payload replaces is the auto-named inline CHECK prod
// carries (audit_log_actor_role_check).
//
// Proves: (1) every role in the new list inserts; (2) rows written under the old list survive the
// rewrite and the new constraint is validated; (3) a second run is a no-op. CONTROLS that must FAIL:
// no payload → a department_manager row is refused (the fixture is faithful); an unknown role is
// still refused after the widening; a payload whose ADD CONSTRAINT drops a role trips the
// postcondition.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import fs from 'node:fs'

const MIG = 'supabase/migrations/20261012140000_audit_log_actor_role_department_manager.sql'
const ORIG = 'supabase/migrations/20260507174342_audit_log.sql'

const payload = fs.readFileSync(MIG, 'utf8')
const lines = fs.readFileSync(ORIG, 'utf8').split('\n')
const a = lines.findIndex((l) => l.includes('CREATE TABLE public.audit_log ('))
const b = lines.findIndex((l, i) => i > a && l.trim() === ');')
if (a === -1 || b === -1) throw new Error(`anchors not found in ${ORIG}`)
const TABLE = lines.slice(a, b + 1).join('\n')
// The fixture must really carry the old list the migration widens.
if (!TABLE.includes("CHECK (actor_role IN ('super_admin','admin','supervisor','sa','guard','system','anonymous'))")) {
  throw new Error('fixture: the original actor_role CHECK is not in the sliced SQL')
}

const mutate = (sql, re, to, what) => {
  if (!re.test(sql)) throw new Error(`control: ${what} not found in the migration payload`)
  return sql.replace(re, to)
}
const droppedRole = mutate(payload, /'system', 'anonymous'\)\);/, "'system'));", 'the ADD CONSTRAINT role list')

const NEW_ROLES = ['super_admin', 'department_manager', 'admin', 'supervisor', 'sa', 'guard', 'system', 'anonymous']
const OLD_ROLES = NEW_ROLES.filter((r) => r !== 'department_manager')

const fixture = `
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
${TABLE}
`

const insert = (roles) =>
  `INSERT INTO public.audit_log (actor_role, action) VALUES ${roles.map((r) => `('${r}', 'test.${r}')`).join(', ')};`
const assert = (cond, msg) => `DO $t$ BEGIN IF NOT (${cond}) THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
const CHECK_NAME = 'audit_log_actor_role_check'
const checks = `(SELECT count(*) FROM pg_constraint WHERE conrelid = 'public.audit_log'::regclass AND contype = 'c')`
const validated = `(SELECT convalidated FROM pg_constraint WHERE conrelid = 'public.audit_log'::regclass AND conname = '${CHECK_NAME}')`

export default {
  fixture,
  payload,
  arms: [
    { name: 'every role in the new list inserts, department_manager included',
      check: `${insert(NEW_ROLES)}
        ${assert(`(SELECT count(*) FROM public.audit_log) = ${NEW_ROLES.length}`, 'all new-list rows must insert')}
        ${assert(`${checks} = 1`, 'exactly one CHECK constraint on audit_log')}`,
      expect: 'pass' },
    { name: 'rows written under the old list survive the rewrite; the new constraint is validated',
      setup: insert(OLD_ROLES),
      check: `${assert(`(SELECT count(*) FROM public.audit_log) = ${OLD_ROLES.length}`, 'old rows must survive')}
        ${assert(`${validated} IS TRUE`, 'the new constraint must be validated')}`,
      expect: 'pass' },
    { name: 'a second run is a no-op (idempotent)',
      inject: payload,
      check: `${insert(['department_manager'])}
        ${assert(`${checks} = 1`, 'a re-run must not add a second CHECK')}`,
      expect: 'pass' },
    { name: 'CONTROL — no payload: a department_manager row is refused (the fixture is faithful)',
      payload: 'SELECT 1;',
      check: insert(['department_manager']),
      expectError: CHECK_NAME },
    { name: 'CONTROL — an unknown role is still refused after the widening',
      check: insert(['bogus']),
      expectError: CHECK_NAME },
    { name: 'CONTROL — a payload whose ADD CONSTRAINT drops a role trips the postcondition',
      payload: droppedRole,
      expectError: 'after the rewrite, expected' },
  ],
}
