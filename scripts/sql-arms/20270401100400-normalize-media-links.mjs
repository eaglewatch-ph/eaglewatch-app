// replay-ok: assertions run only against a disposable fixture with synthetic rows; this does not generate migrations.
//
// 20270401100400_normalize_media_links: every write of a registry link column stores the app link, and a rewrite of the same object puts the
// old text back. Proved on the stub tables of 20261019121900-storage-retirements.mjs (imported, never edited) with the real checks that
// compare these rows: the store SA column guard, the settled SA sound-off freeze, the guard request filer guard and the employee history.
import fs from 'node:fs'
import base from './20261019121900-storage-retirements.mjs'
import { asService, asAuth, asPostgres, assert } from './lib/kit.mjs'

const read = (f) => fs.readFileSync(`supabase/migrations/${f}`, 'utf8')
const between = (src, head, tail, from = 0) => {
  const a = src.indexOf(head, from)
  const b = src.indexOf(tail, a)
  if (a < 0 || b < 0) throw new Error(`fixture: text not found: ${head}`)
  return src.slice(a, b + tail.length)
}
const BASE_MIG = read('20261019121900_storage_retirements.sql')
const CANDIDATES = `${between(read('20270314100000_media_link_cleanup.sql'), 'CREATE OR REPLACE FUNCTION public.storage_ref_candidates(', '$function$;')}`
const CANON = read('20270401100000_media_link_canonical.sql')
const CHECK = read('20270401100300_reference_check_same_object.sql')
const MIG = read('20270401100400_normalize_media_links.sql')
const PRED = `${BASE_MIG}\n${CANDIDATES}\n${CANON}\n${CHECK}`
const NEW = `${PRED}\n${MIG}`

const history = read('20270121103700_employee_edit_history.sql')
const HISTORY = history.slice(history.indexOf('CREATE TABLE'), history.lastIndexOf('EXECUTE FUNCTION public.employees_edit_history_log();')) + 'EXECUTE FUNCTION public.employees_edit_history_log();'
const FILER = between(read('20270122110300_guard_request_write_rules.sql'), '\nCREATE OR REPLACE FUNCTION public.guard_requests_filer_write_guard()', '$fn$;')
const FILER_STATUS = between(read('20270214100000_guard_request_status_rules.sql'), 'DO $replace_filer_guard_status_rules$', '$replace_filer_guard_status_rules$;')

const fixture = `${base.fixture}
ALTER TABLE public.employees DROP COLUMN id;
ALTER TABLE public.employees ADD COLUMN id uuid NOT NULL DEFAULT gen_random_uuid();
CREATE SCHEMA IF NOT EXISTS auth;
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $f$ SELECT NULL::uuid $f$;
GRANT USAGE ON SCHEMA auth TO authenticated, service_role;
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql AS $f$ SELECT true $f$;
CREATE FUNCTION public.is_admin() RETURNS boolean LANGUAGE sql AS $f$ SELECT false $f$;
CREATE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql AS $f$ SELECT false $f$;

-- store SA column guard
ALTER TABLE public.detachments ADD COLUMN duty_ds_start time;
${between(read('20261010090000_detachments_sa_column_guard.sql'), 'CREATE OR REPLACE FUNCTION public.detachments_guard_sa_columns()', '\n$$;')}
CREATE TRIGGER trg_detachments_guard_sa_columns BEFORE UPDATE ON public.detachments FOR EACH ROW EXECUTE FUNCTION public.detachments_guard_sa_columns();

-- settled SA sound-off freeze, every period settled
ALTER TABLE public.sa_soundoffs ADD COLUMN type text, ADD COLUMN status text, ADD COLUMN shift text, ADD COLUMN submitted_at timestamptz,
  ADD COLUMN sa_id uuid, ADD COLUMN deleted_at timestamptz;
CREATE FUNCTION public.sa_manila_period_settled(uuid, timestamptz) RETURNS text LANGUAGE sql AS $f$ SELECT 'B1' $f$;
${between(read('20261020100001_sa_soundoff_guards.sql'), 'CREATE OR REPLACE FUNCTION public.enforce_sa_soundoff_settled_freeze()', '\n$$;')}
CREATE TRIGGER a0_sa_soundoff_settled_freeze BEFORE UPDATE OR DELETE ON public.sa_soundoffs FOR EACH ROW EXECUTE FUNCTION public.enforce_sa_soundoff_settled_freeze();

-- guard request filer guard
ALTER TABLE public.guard_requests ADD COLUMN status text, ADD COLUMN request_type text, ADD COLUMN start_date date, ADD COLUMN end_date date,
  ADD COLUMN reason text, ADD COLUMN detachment_id uuid, ADD COLUMN subject_guard_id uuid, ADD COLUMN filing_supervisor_id uuid,
  ADD COLUMN flagged_at timestamptz, ADD COLUMN flagged_by uuid, ADD COLUMN cancelled_at timestamptz, ADD COLUMN cancelled_by uuid,
  ADD COLUMN cancelled_actor_role text, ADD COLUMN approved_at timestamptz, ADD COLUMN approved_by uuid,
  ADD COLUMN materialized_movement_id uuid, ADD COLUMN filed_at timestamptz, ADD COLUMN created_at timestamptz;
${FILER}
${FILER_STATUS}
CREATE TRIGGER guard_requests_filer_write_guard BEFORE INSERT OR UPDATE ON public.guard_requests FOR EACH ROW EXECUTE FUNCTION public.guard_requests_filer_write_guard();

-- employee edit history
${HISTORY}
`

const HOST = 'http://127.0.0.1:54321/storage/v1/object/public/photos/'
const q = (s) => (s === null ? 'NULL' : `'${String(s).replace(/'/g, "''")}'`)
const arr = (list) => `ARRAY[${list.map(q).join(', ')}]::text[]`
const pub = (k) => HOST + k
const app = (k) => `/media/photos/${k}`
const is = (expr, want, label) => assert(`(${expr}) IS NOT DISTINCT FROM ${want}`, label)
const refused = (sql, state, label) => `DO $x$ BEGIN ${sql} RAISE EXCEPTION 'not refused: ${label}'; EXCEPTION WHEN SQLSTATE '${state}' THEN NULL; END $x$;`

// insert, update and upsert on a scalar and on an array column; ids differ per caller
const writes = (as, id) => {
  const one = `SELECT photo_url FROM public.guard_uirs WHERE id = ${id}`
  const many = `SELECT photo_urls FROM public.dar_entries WHERE id = ${id}`
  const odd = ['https://example.test/x.jpg', null, 'data:image/png;base64,AAAA']
  return `
${as}
INSERT INTO public.guard_uirs (id, photo_url) VALUES (${id}, ${q(pub('n/a.jpg'))});
${is(one, q(app('n/a.jpg')), 'writes: an insert stores the app link')}
INSERT INTO public.dar_entries (id, photo_urls) VALUES (${id}, ${arr([pub('n/a.jpg'), ...odd, 'n/b.jpg'])});
${is(many, arr([app('n/a.jpg'), ...odd, app('n/b.jpg')]), 'writes: array order, NULLs and values it does not read are kept')}
UPDATE public.guard_uirs SET photo_url = ${q(pub('n/c.jpg'))} WHERE id = ${id};
${is(one, q(app('n/c.jpg')), 'writes: another file is stored as the app link')}
${asPostgres}
-- a legacy row, as it was before this trigger
SELECT set_config('eaglewatch.media_link_as_sent', '', false);
ALTER TABLE public.guard_uirs DISABLE TRIGGER a_media_link_normalize;
ALTER TABLE public.dar_entries DISABLE TRIGGER a_media_link_normalize;
UPDATE public.guard_uirs SET photo_url = ${q(pub('n/old.jpg'))} WHERE id = ${id};
UPDATE public.dar_entries SET photo_urls = ${arr([pub('n/old.jpg'), pub('n/two.jpg')])} WHERE id = ${id};
ALTER TABLE public.guard_uirs ENABLE TRIGGER a_media_link_normalize;
ALTER TABLE public.dar_entries ENABLE TRIGGER a_media_link_normalize;
${as}
UPDATE public.guard_uirs SET photo_url = ${q(app('n/old.jpg'))} WHERE id = ${id};
${is(one, q(pub('n/old.jpg')), 'writes: the same object written another way leaves the old text')}
INSERT INTO public.guard_uirs (id, photo_url) VALUES (${id}, ${q(pub('n/old.jpg'))}) ON CONFLICT (id) DO UPDATE SET photo_url = EXCLUDED.photo_url;
${is(one, q(pub('n/old.jpg')), 'writes: an upsert over a legacy row leaves the old text')}
UPDATE public.dar_entries SET photo_urls = ${arr([app('n/two.jpg'), pub('n/new.jpg'), app('n/old.jpg')])} WHERE id = ${id};
${is(many, arr([pub('n/two.jpg'), app('n/new.jpg'), pub('n/old.jpg')]), 'writes: each kept element gets its old text, a new one the app link')}
UPDATE public.dar_entries SET photo_urls = '{}' WHERE id = ${id};
${is(many, `'{}'::text[]`, 'writes: an emptied list stays empty')}
${asPostgres}
`
}
const writeChecks = `${writes(asAuth(1), 1001)}\n${writes(asService, 1002)}`

// an old tab saving the public link over a converted row, and the writer check seeing the final value
const RUN = '00000000-0000-0000-0000-00000000aaaa'
const retire = (name) => `INSERT INTO public.storage_retirements (bucket_id, name, purpose, state, run_id, removed_at) VALUES ('photos', ${q(name)}, 'orphan', 'removed', '${RUN}', now());`
const orderChecks = `
INSERT INTO public.guard_uirs (id, photo_url) VALUES (1010, ${q(app('o/kept.jpg'))});
${retire(app('o/alt.jpg'))}
${retire('o/gone.jpg')}
${asAuth(1)}
UPDATE public.guard_uirs SET photo_url = ${q(pub('o/kept.jpg'))} WHERE id = 1010;
${is('SELECT photo_url FROM public.guard_uirs WHERE id = 1010', q(app('o/kept.jpg')), 'old tab: the public link over a converted row changes nothing')}
INSERT INTO public.guard_uirs (photo_url) VALUES (${q(pub('o/alt.jpg'))});
${refused(`INSERT INTO public.guard_uirs (photo_url) VALUES (${q(pub('o/gone.jpg'))});`, 'EW410', 'a retired object')}
${asPostgres}
`

const asSent = `
BEGIN;
SELECT set_config('eaglewatch.media_link_as_sent', txid_current()::text, true);
INSERT INTO public.guard_uirs (id, photo_url) VALUES (1020, ${q(pub('s/a.jpg'))});
COMMIT;
${is('SELECT photo_url FROM public.guard_uirs WHERE id = 1020', q(pub('s/a.jpg')), 'as sent: this transaction setting must leave the value alone')}
BEGIN;
SELECT set_config('eaglewatch.media_link_as_sent', (txid_current() - 1)::text, true);
INSERT INTO public.guard_uirs (id, photo_url) VALUES (1021, ${q(pub('s/b.jpg'))});
COMMIT;
${is('SELECT photo_url FROM public.guard_uirs WHERE id = 1021', q(app('s/b.jpg')), 'as sent: a setting of another transaction must not count')}
`

const storeChecks = `
ALTER TABLE public.detachments DISABLE TRIGGER a_media_link_normalize;
INSERT INTO public.detachments (id, photo_url) VALUES (1030, ${q(pub('st/a.jpg'))});
ALTER TABLE public.detachments ENABLE TRIGGER a_media_link_normalize;
${asAuth(1)}
UPDATE public.detachments SET photo_url = ${q(app('st/a.jpg'))}, duty_ds_start = '07:00' WHERE id = 1030;
INSERT INTO public.detachments (id, photo_url) VALUES (1030, ${q(pub('st/a.jpg'))}) ON CONFLICT (id) DO UPDATE SET photo_url = EXCLUDED.photo_url;
${refused(`UPDATE public.detachments SET photo_url = ${q(app('st/b.jpg'))} WHERE id = 1030;`, '42501', 'an SA changing the store photo')}
${asPostgres}
${is('SELECT photo_url FROM public.detachments WHERE id = 1030', q(pub('st/a.jpg')), 'store: the legacy row keeps its text')}
`

const settledChecks = `
INSERT INTO public.sa_soundoffs (id, photo_url, status) VALUES (1040, ${q(app('sa/a.jpg'))}, 'on_time');
${asAuth(1)}
UPDATE public.sa_soundoffs SET photo_url = ${q(pub('sa/a.jpg'))} WHERE id = 1040;
${refused(`UPDATE public.sa_soundoffs SET photo_url = ${q(pub('sa/a.jpg'))}, status = 'late' WHERE id = 1040;`, 'P0001', 'a settled sound-off')}
${asPostgres}
`

const requestChecks = `
ALTER TABLE public.guard_requests DISABLE TRIGGER a_media_link_normalize;
INSERT INTO public.guard_requests (id, request_letter_url, proof_ticket_url, status, request_type, reason)
  VALUES (1050, ${q(pub('gr/a.jpg'))}, ${q(pub('gr/t.jpg'))}, 'pending', 'vacation_leave', 'r');
ALTER TABLE public.guard_requests ENABLE TRIGGER a_media_link_normalize;
${asAuth(1)}
UPDATE public.guard_requests SET request_letter_url = ${q(app('gr/a.jpg'))}, proof_ticket_url = ${q(app('gr/t.jpg'))}, reason = 'r2' WHERE id = 1050;
${refused(`UPDATE public.guard_requests SET request_letter_url = ${q(app('gr/b.jpg'))} WHERE id = 1050;`, '42501', 'a filer changing the letter')}
${asPostgres}
`

const historyChecks = `
ALTER TABLE public.employees DISABLE TRIGGER a_media_link_normalize;
INSERT INTO public.employees (id, photo_url) VALUES ('00000000-0000-0000-0000-000000000e01', ${q(pub('e/a.jpg'))});
ALTER TABLE public.employees ENABLE TRIGGER a_media_link_normalize;
DELETE FROM public.employee_edit_history;
${asService}
UPDATE public.employees SET photo_url = ${q(app('e/a.jpg'))} WHERE id = '00000000-0000-0000-0000-000000000e01';
${asPostgres}
${is('SELECT count(*) FROM public.employee_edit_history', '0', 'history: the same object written another way is not an edit')}
${asService}
UPDATE public.employees SET photo_url = ${q(app('e/b.jpg'))} WHERE id = '00000000-0000-0000-0000-000000000e01';
${asPostgres}
${is('SELECT count(*) FROM public.employee_edit_history', '1', 'history: another file is one edit')}
`

const grantChecks = `
${is(`SELECT has_function_privilege('authenticated', 'public.normalize_media_link()', 'EXECUTE') OR has_function_privilege('anon', 'public.normalize_media_link()', 'EXECUTE')`, 'false', 'grants: no session role may execute it')}
${asAuth(1)}
INSERT INTO public.guard_uirs (id, photo_url) VALUES (1060, ${q(pub('g/a.jpg'))});
${is('SELECT photo_url FROM public.guard_uirs WHERE id = 1060', q(app('g/a.jpg')), 'grants: the trigger still runs for a signed-in writer')}
${asPostgres}
`

const noPost = MIG.slice(0, MIG.indexOf('-- ---- 3. postcondition'))
const mutate = (from, to, label) => {
  const parts = noPost.split(from)
  if (parts.length !== 2) throw new Error(`control ${label}: expected exactly one occurrence of: ${from.slice(0, 80)}, found ${parts.length - 1}`)
  return `${PRED}\n${parts.join(to)}`
}
const noPutBack = mutate("ELSE coalesce(\n                    (SELECT o.v FROM jsonb_array_elements(v_olds) WITH ORDINALITY AS o(v, n)\n                      WHERE public.media_link_canonical(o.v #>> '{}', v_bkt) = m.link", "ELSE coalesce(\n                    (SELECT o.v FROM jsonb_array_elements(v_olds) WITH ORDINALITY AS o(v, n)\n                      WHERE false", 'put-back')

export default {
  fixture,
  payload: NEW,
  arms: [
    { name: 'writes: insert, update and upsert on a scalar and an array column (authenticated, service_role)', check: writeChecks, expect: 'pass' },
    { name: 'order: an old tab changes nothing; the writer check sees the final value', check: orderChecks, expect: 'pass' },
    { name: 'as sent: only the setting of the running transaction leaves a value alone', check: asSent, expect: 'pass' },
    { name: 'store: an SA full-row save and a conflict replay pass on a legacy row, another photo is still refused', check: storeChecks, expect: 'pass' },
    { name: 'settled SA sound-off: a change is still refused', check: settledChecks, expect: 'pass' },
    { name: 'guard request: the filer guard stays quiet for the same object, refuses another', check: requestChecks, expect: 'pass' },
    { name: 'employee history: the same object writes no history row, another file writes one', check: historyChecks, expect: 'pass' },
    { name: 'grants: no session role executes the function, the trigger still runs', check: grantChecks, expect: 'pass' },
    { name: 're-apply is a no-op: the guard accepts this file own body', payload: `${NEW}\n${MIG}`, check: writeChecks, expect: 'pass' },
    { name: 'predecessor guard: a foreign normalize_media_link makes the migration raise and change nothing', payload: `${PRED}\nCREATE FUNCTION public.normalize_media_link() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RETURN NEW; END $f$;\n${MIG}`, check: '', expectError: 'guard_normalize_media_link: another normalize_media_link exists' },
    { name: 'CONTROL without the old text put back, the filer guard refuses a re-sent form', payload: noPutBack, check: requestChecks, expectError: 'guard request: this change is reserved' },
    { name: 'CONTROL one more table skipped: the postcondition names the missing column', payload: `${PRED}\n${MIG.split("'leave_3rd_day_status', 'ias_records'];").join("'leave_3rd_day_status', 'ias_records', 'dar_entries'];")}`, check: '', expectError: 'the triggers cover' },
  ],
}
