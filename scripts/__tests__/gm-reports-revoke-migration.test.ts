// #2900 PR 8: order of the cutover statements in 20270201110000_gm_reports_revoke_session_writes.sql.
// Catches (1) a LOCK TABLE with no lock_timeout before it: the cutover would queue every movement write behind a long writer
// instead of failing closed, and (2) the scan or the REVOKE moved outside the lock: a row inserted between the scan and the
// revoke would never be listed.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const sql = readFileSync(join(__dirname, '../../supabase/migrations/20270201110000_gm_reports_revoke_session_writes.sql'), 'utf8');
const at = (re: RegExp): number => {
  const m = re.exec(sql);
  expect(m, `${re} must appear in the migration`).not.toBeNull();
  return m!.index;
};

describe('gm_reports_revoke_session_writes cutover order', () => {
  it('sets lock_timeout before it takes the table lock, and locks before the scan and the revoke', () => {
    const timeout = at(/^SET LOCAL lock_timeout = '5s';/m);
    const lock = at(/^LOCK TABLE public\.guard_movement_reports IN SHARE ROW EXCLUSIVE MODE;/m);
    const scan = at(/v_n integer := public\._gm_cutover_untrusted_scan\(\)/);
    const revoke = at(/^REVOKE ALL ON TABLE public\.guard_movement_reports FROM PUBLIC, anon, authenticated;/m);
    expect(timeout).toBeLessThan(lock);
    expect(lock).toBeLessThan(scan);
    expect(scan).toBeLessThan(revoke);
  });
  // Catches (3) the file run statement by statement: the Supabase CLI wraps a migration in no transaction, so LOCK TABLE
  // fails with 25P01, SET LOCAL is a no-op, and a failed postcondition would leave the REVOKE applied (not fail closed).
  it('runs the whole file as one explicit transaction', () => {
    const statements = sql.replace(/^--.*$/gm, '').trim();
    expect(statements.startsWith('BEGIN;'), 'first statement must be BEGIN;').toBe(true);
    expect(statements.endsWith('COMMIT;'), 'last statement must be COMMIT;').toBe(true);
    expect(sql.match(/^BEGIN;$/gm)).toHaveLength(1);
    expect(sql.match(/^COMMIT;$/gm)).toHaveLength(1);
    expect(at(/^BEGIN;$/m)).toBeLessThan(at(/^SET LOCAL lock_timeout = '5s';/m));
  });
  it('starts as an after-deploy file', () => {
    expect(sql.split('\n')[0]).toBe('-- pipeline: apply-after-deploy');
  });
});
