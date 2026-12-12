// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import fs from 'node:fs'
const migration = fs.readFileSync('supabase/migrations/20260918160000_restore_pre_restore_revoke_intent.sql', 'utf8')
const signatures = [...migration.matchAll(/'(public\.[a-z_]+\(\))'/g)].map(m => m[1])
const views = ['v_overdue_movements', 'v_employee_effective_status']
const payload = migration.slice(migration.indexOf('REVOKE ALL'), migration.indexOf('DO $verify$'))
const check = migration.slice(migration.indexOf('DO $verify$'), migration.lastIndexOf('COMMIT;'))
const fixture = `
CREATE TABLE source_rows (id integer, marker integer DEFAULT 0);
INSERT INTO source_rows VALUES (1,0);
GRANT SELECT,INSERT ON source_rows TO authenticated;
${views.map(v => `CREATE VIEW ${v} WITH (security_invoker=true) AS SELECT * FROM source_rows;
GRANT SELECT ON ${v} TO authenticated,service_role;`).join('\n')}
${signatures.map((s,i) => `CREATE FUNCTION ${s} RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.marker:=NEW.marker+1; RETURN NEW; END $$;
REVOKE ALL ON FUNCTION ${s} FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ${s} TO service_role;
CREATE TRIGGER test_${i} BEFORE INSERT ON source_rows FOR EACH ROW EXECUTE FUNCTION ${s};`).join('\n')}`
const drift = views.map(v => `GRANT ALL ON ${v} TO authenticated;`).join('\n') + signatures.map(s=>`GRANT EXECUTE ON FUNCTION ${s} TO authenticated;`).join('\n')
const dmlProof = `
SET ROLE authenticated;
INSERT INTO source_rows(id) VALUES(2);
DO $$ BEGIN
  IF (SELECT marker FROM source_rows WHERE id=2) <> ${signatures.length} THEN
    RAISE EXCEPTION 'Existing triggers stopped firing';
  END IF;
  IF (SELECT count(*) FROM v_overdue_movements) <> 2 THEN RAISE EXCEPTION 'View read broke'; END IF;
END $$;
RESET ROLE;`
export default {
  fixture, payload, check,
  arms: [
    { name: 'from-zero ACLs and existing triggers survive', check:check+dmlProof, expect:'pass' },
    { name: 'production drift removed; underlying DML still fires all 24 triggers', setup:drift, check:check+dmlProof, expect:'pass' },
    { name: 'idempotent on already-correct ACLs', payload:payload+payload, expect:'pass' },
    { name: 'missing historical trigger is harmless', setup:`DROP TRIGGER test_0 ON source_rows; DROP FUNCTION ${signatures[0]};`, expect:'pass' },
    { name: 'CONTROL missing service EXECUTE fails', setup:`REVOKE EXECUTE ON FUNCTION ${signatures[0]} FROM service_role;`, expectError:'Trigger ACL postcondition failed' },
    { name: 'CONTROL surviving view write grant fails', inject:'GRANT UPDATE ON v_overdue_movements TO authenticated;', expectError:'Unexpected effective UPDATE grant' },
    { name: 'CONTROL PUBLIC write grant fails', inject:'GRANT INSERT ON v_employee_effective_status TO PUBLIC;', expectError:'Unexpected effective INSERT grant' },
    { name: 'CONTROL column write grant fails', inject:'GRANT UPDATE(marker) ON v_employee_effective_status TO authenticated;', expectError:'Unexpected column UPDATE grant' },
    { name: 'CONTROL lost read grant fails', inject:'REVOKE SELECT ON v_overdue_movements FROM authenticated;', expectError:'Required SELECT missing' },
    { name: 'CONTROL lost invoker flag fails', inject:'ALTER VIEW v_overdue_movements SET (security_invoker=false);', expectError:'Missing invoker view' },
    { name: 'CONTROL omitted trigger revoke fails', setup:drift, payload:payload.replace('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated','REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon'), expectError:'Trigger ACL postcondition failed' },
  ],
}
