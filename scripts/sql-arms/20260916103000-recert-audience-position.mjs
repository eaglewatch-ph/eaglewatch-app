// Exercise the actual pending migration against the old UUID-keyed schema.
// Synthetic verification only; live schema verification is required at deploy.
// replay-ok: assertions run only against this disposable test fixture, not as a migration generator.
import fs from 'node:fs'

const payload = fs.readFileSync('supabase/migrations/20260916103000_recert_snapshots_audience_dimension.sql', 'utf8')
const fixture = `
CREATE TABLE public.training_recert_compliance_snapshots (
  day date NOT NULL,
  scope text NOT NULL CHECK (scope IN ('global','client','curriculum')),
  scope_id uuid,
  compliant int NOT NULL, due_soon int NOT NULL, overdue int NOT NULL, total int NOT NULL
);
CREATE UNIQUE INDEX training_recert_compliance_snapshots_uidx
  ON public.training_recert_compliance_snapshots(day,scope,scope_id) NULLS NOT DISTINCT;
CREATE INDEX training_recert_compliance_snapshots_read_idx
  ON public.training_recert_compliance_snapshots(scope,scope_id,day);
INSERT INTO public.training_recert_compliance_snapshots VALUES
  ('2026-09-16','global',NULL,2,0,1,3),
  ('2026-09-16','client','11111111-1111-1111-1111-111111111111',2,0,1,3);
`
const check = `
-- Same global key, distinct audiences; repeat upserts must deduplicate NULL.
INSERT INTO public.training_recert_compliance_snapshots
  (day,scope,scope_id,audience,compliant,due_soon,overdue,total) VALUES
  ('2026-09-16','global',NULL,'office',1,0,0,1),
  ('2026-09-16','global',NULL,'guards',2,0,1,3),
  ('2026-09-16','position','Department Manager','office',1,0,0,1)
ON CONFLICT (day,scope,scope_id,audience) DO UPDATE SET total = excluded.total;
DO $check$
DECLARE problems text[] := ARRAY[]::text[];
BEGIN
  IF (SELECT count(*) FROM public.training_recert_compliance_snapshots) <> 4 THEN
    problems := problems || 'snapshot uniqueness or audience separation failed'::text;
  END IF;
  IF NOT EXISTS (SELECT FROM public.training_recert_compliance_snapshots
    WHERE scope='client' AND scope_id='11111111-1111-1111-1111-111111111111' AND audience='guards' AND total=3) THEN
    problems := problems || 'existing guard client history changed'::text;
  END IF;
  IF cardinality(problems) > 0 THEN RAISE EXCEPTION '%', array_to_string(problems, '; '); END IF;
END $check$;
`
export default {
  fixture, payload, check,
  arms: [
    { name: 'preserves-history-and-upserts-office-positions', expect: 'pass' },
    { name: 'idempotent-reapply', payload: payload + '\n' + payload, expect: 'pass' },
    { name: 'old-writer-ordering-hazard', check: `INSERT INTO public.training_recert_compliance_snapshots (day,scope,scope_id,compliant,due_soon,overdue,total) VALUES ('2026-09-16','global',NULL,0,0,0,0) ON CONFLICT (day,scope,scope_id) DO UPDATE SET total=excluded.total;`, expectError: 'there is no unique or exclusion constraint matching the ON CONFLICT specification' },
    { name: 'rejects-unknown-scope', check: `INSERT INTO public.training_recert_compliance_snapshots VALUES ('2026-09-16','unknown',NULL,0,0,0,0,'office');`, expectError: 'training_recert_compliance_snapshots_scope_check' },
  ],
}
