// replay-ok: assertions run only against a disposable fixture with synthetic rows; this does not generate migrations.
//
// 20270421100000..100600: the conversion of saved photo and video links to /media/<bucket>/<key>, its way back, its report and the lists of
// unused files. Every call is made with the claims of the live call (service_role). Proved on top of the fixture chain of
// 20270401100100-orphan-scan-app-links.mjs (imported, never edited) plus the canonical, CCTV, writer check and normalize migrations, with
// the real triggers that compare or stamp the converted rows: store SA column guard, settled SA sound-off freeze, guard request filer
// guard, CCTV step dates, narrative revision, IDOF updated_at. Each arm names the failure it catches.
import fs from 'node:fs'
import orphan from './20270401100100-orphan-scan-app-links.mjs'
import { asService, asAuth, asPostgres, assert, id } from './lib/kit.mjs'

const read = (f) => fs.readFileSync(`supabase/migrations/${f}`, 'utf8')
const between = (src, head, tail) => {
  const a = src.indexOf(head)
  const b = src.indexOf(tail, a)
  if (a < 0 || b < 0) throw new Error(`fixture: text not found: ${head}`)
  return src.slice(a, b + tail.length)
}
const MIGS = [
  '20270421100000_media_link_conversion_tables.sql', '20270421100100_media_link_conversion_scope.sql',
  '20270421100200_media_link_cleanup_lists.sql', '20270421100300_media_links_convert_batch.sql',
  '20270421100400_media_links_restore_batch.sql', '20270421100500_media_links_conversion_report.sql',
  '20270421100600_media_link_conversion_switches.sql',
].map(read)
const PRED = [orphan.payload, ...['20270401100000_media_link_canonical.sql', '20270401100200_cctv_form_date_follows_file.sql',
  '20270401100300_reference_check_same_object.sql', '20270401100400_normalize_media_links.sql'].map(read)].join('\n')
// the chain leaves rows and files of its own behind: every arm counts from an empty world
const EMPTY = `TRUNCATE storage.objects, public.storage_retirements, public.guard_soundoff_audit, public.dtr_stub,
  public.${['guard_soundoffs', 'sa_soundoffs', 'deployment_soundoffs', 'sa_inspections_sp', 'sa_inspections_planet_sports_sp', 'sa_inspections_planet_sports_det', 'sa_inspections_det', 'sa_other_activities', 'sa_accessibility_reports', 'guard_uirs', 'employees', 'detachments', 'detachment_shift_change_requests', 'guard_movement_reports', 'leave_3rd_day_status', 'ias_records', 'guard_requests', 'sa_critical_incidents', 'idof_entries', 'inspection_answers', 'augmentation_reports', 'dar_entries'].join(', public.')} CASCADE;`
const withMigs = (migs) => `${PRED}\n${migs.join('\n')}\n${EMPTY}`
const NEW = withMigs(MIGS)
const mutate = (file, from, to, label) => {
  const parts = MIGS[file].split(from)
  if (parts.length !== 2) throw new Error(`control ${label}: expected exactly one occurrence, found ${parts.length - 1}`)
  return withMigs(MIGS.map((m, i) => (i === file ? parts.join(to) : m)))
}

// [table, column, array?, bucket] in conversion order
const PAIRS = [
  ['detachment_shift_change_requests', 'proof_url'], ['guard_requests', 'request_letter_url'], ['deployment_soundoffs', 'photo_url'],
  ['sa_inspections_planet_sports_det', 'photo_url'], ['detachments', 'photo_url'], ['sa_critical_incidents', 'cctv_form_url'],
  ['sa_critical_incidents', 'video_urls', true, 'videos'], ['sa_critical_incidents', 'photo_urls', true], ['idof_entries', 'photo_urls', true],
  ['sa_inspections_det', 'photo_url'], ['sa_inspections_planet_sports_sp', 'photo_url'], ['sa_other_activities', 'photo_url'],
  ['sa_soundoffs', 'photo_url'], ['sa_inspections_sp', 'photo_url'], ['guard_uirs', 'photo_urls', true], ['guard_soundoffs', 'photo_url'],
].map(([t, c, array = false, bucket = 'photos']) => ({ t, c, array, bucket }))
const TABLES = [...new Set(PAIRS.map((p) => p.t))]
const UUID_ALREADY = ['guard_soundoffs', 'sa_soundoffs', 'deployment_soundoffs']

const filer = between(read('20270122110300_guard_request_write_rules.sql'), '\nCREATE OR REPLACE FUNCTION public.guard_requests_filer_write_guard()', '$fn$;')
const filerStatus = between(read('20270214100000_guard_request_status_rules.sql'), 'DO $replace_filer_guard_status_rules$', '$replace_filer_guard_status_rules$;')
const cctv = between(read('20260904100000_ci_case_hygiene.sql'), 'create or replace function public.ci_stamp_cctv_steps()', 'execute function public.ci_stamp_cctv_steps();')
const narrative = between(read('20260925120000_narrative_rev_and_text_history.sql'), 'create or replace function public.control_narrative_rev()', "'who_text', 'what_text', 'where_text', 'why_text', 'how_text', 'actions_taken');")

const fixture = `${orphan.fixture}
${TABLES.filter((t) => !UUID_ALREADY.includes(t)).map((t) => `ALTER TABLE public.${t} DROP COLUMN id; ALTER TABLE public.${t} ADD COLUMN id uuid PRIMARY KEY DEFAULT gen_random_uuid();`).join('\n')}
CREATE SCHEMA IF NOT EXISTS auth;
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $f$ SELECT NULL::uuid $f$;
GRANT USAGE ON SCHEMA auth TO authenticated, service_role;
CREATE OR REPLACE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql AS $f$ SELECT true $f$;
CREATE OR REPLACE FUNCTION public.is_admin() RETURNS boolean LANGUAGE sql AS $f$ SELECT false $f$;
CREATE OR REPLACE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql AS $f$ SELECT false $f$;

ALTER TABLE public.detachments ADD COLUMN duty_ds_start time;
${between(read('20261010090000_detachments_sa_column_guard.sql'), 'CREATE OR REPLACE FUNCTION public.detachments_guard_sa_columns()', '\n$$;')}
CREATE TRIGGER trg_detachments_guard_sa_columns BEFORE UPDATE ON public.detachments FOR EACH ROW EXECUTE FUNCTION public.detachments_guard_sa_columns();

ALTER TABLE public.sa_soundoffs ADD COLUMN type text, ADD COLUMN status text, ADD COLUMN shift text;
CREATE FUNCTION public.sa_manila_period_settled(uuid, timestamptz) RETURNS text LANGUAGE sql AS $f$ SELECT 'B1' $f$;
${between(read('20261020100001_sa_soundoff_guards.sql'), 'CREATE OR REPLACE FUNCTION public.enforce_sa_soundoff_settled_freeze()', '\n$$;')}
CREATE TRIGGER a0_sa_soundoff_settled_freeze BEFORE UPDATE OR DELETE ON public.sa_soundoffs FOR EACH ROW EXECUTE FUNCTION public.enforce_sa_soundoff_settled_freeze();

ALTER TABLE public.guard_requests ADD COLUMN status text, ADD COLUMN request_type text, ADD COLUMN start_date date, ADD COLUMN end_date date,
  ADD COLUMN reason text, ADD COLUMN detachment_id uuid, ADD COLUMN subject_guard_id uuid, ADD COLUMN filing_supervisor_id uuid,
  ADD COLUMN flagged_at timestamptz, ADD COLUMN flagged_by uuid, ADD COLUMN cancelled_at timestamptz, ADD COLUMN cancelled_by uuid,
  ADD COLUMN cancelled_actor_role text, ADD COLUMN approved_at timestamptz, ADD COLUMN approved_by uuid,
  ADD COLUMN materialized_movement_id uuid, ADD COLUMN filed_at timestamptz, ADD COLUMN created_at timestamptz;
${filer}
${filerStatus}
CREATE TRIGGER guard_requests_filer_write_guard BEFORE INSERT OR UPDATE ON public.guard_requests FOR EACH ROW EXECUTE FUNCTION public.guard_requests_filer_write_guard();

ALTER TABLE public.sa_critical_incidents ADD COLUMN cctv_requested boolean, ADD COLUMN cctv_requested_at timestamptz, ADD COLUMN cctv_form_uploaded_at timestamptz,
  ADD COLUMN cctv_given_to_police boolean, ADD COLUMN cctv_given_at timestamptz, ADD COLUMN narrative_rev integer NOT NULL DEFAULT 0;
ALTER TABLE public.guard_uirs ADD COLUMN narrative_rev integer NOT NULL DEFAULT 0;
${cctv}
${narrative}

CREATE FUNCTION public.idof_entries_touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN NEW.updated_at := now(); RETURN NEW; END $f$;
CREATE TRIGGER idof_entries_touch_updated_at_trg BEFORE UPDATE ON public.idof_entries FOR EACH ROW EXECUTE FUNCTION public.idof_entries_touch_updated_at();

CREATE TABLE public.snap_rows (tbl text, id uuid, row jsonb);
CREATE TABLE public.seen (k text PRIMARY KEY, v jsonb);
GRANT ALL ON public.snap_rows, public.seen TO authenticated, service_role;

-- the route's loop: every column in order, page by page; the sums of one pass
CREATE FUNCTION public.t_pass(p_restore boolean, p_limit integer) RETURNS jsonb LANGUAGE plpgsql AS $f$
DECLARE s record; r jsonb; v_after uuid; v_done int := 0; v_skipped int := 0; v_other int := 0;
BEGIN
  FOR s IN SELECT * FROM public.media_link_conversion_scope() ORDER BY ord LOOP
    v_after := NULL;
    LOOP
      IF p_restore THEN
        r := public.media_links_restore_batch(s.table_name, s.column_name, v_after, p_limit);
      ELSE
        r := public.media_links_convert_batch(s.table_name, s.column_name, v_after, p_limit, gen_random_uuid());
      END IF;
      v_done := v_done + (r ->> CASE WHEN p_restore THEN 'restored' ELSE 'converted' END)::int;
      v_skipped := v_skipped + (r ->> 'skipped_locked')::int;
      v_other := v_other + (r ->> CASE WHEN p_restore THEN 'edited_since' ELSE 'left_unreadable' END)::int;
      EXIT WHEN NOT (r ->> 'more')::boolean;
      v_after := (r ->> 'last_id')::uuid;
    END LOOP;
  END LOOP;
  RETURN jsonb_build_object('done', v_done, 'skipped', v_skipped, 'other', v_other);
END $f$;
GRANT EXECUTE ON FUNCTION public.t_pass(boolean, integer) TO service_role;
`

const q = (s) => (s === null ? 'NULL' : `'${String(s).replace(/'/g, "''")}'`)
const arr = (list) => `ARRAY[${list.map(q).join(', ')}]::text[]`
const HOST = 'https://demo.supabase.co'
const pub = (k, b = 'photos') => `${HOST}/storage/v1/object/public/${b}/${k}`
const app = (k, b = 'photos') => `/media/${b}/${k}`
const is = (expr, want, label) => assert(`(${expr}) IS NOT DISTINCT FROM ${want}`, label)
const J = (o) => `'${JSON.stringify(o).replace(/'/g, "''")}'::jsonb`
const pass = (restore, limit, want, label) => `${asService}
DO $p$ DECLARE r jsonb; BEGIN r := public.t_pass(${restore}, ${limit});
  IF r IS DISTINCT FROM ${J(want)} THEN RAISE EXCEPTION '${label}: got %', r; END IF; END $p$;
${asPostgres}`
const asSent = (sql) => `BEGIN;
SELECT set_config('eaglewatch.media_link_as_sent', txid_current()::text, true);
${sql}
COMMIT;`
const obj = (name, bucket = 'photos') => `(${q(bucket)}, ${q(name)}, '{"size": 1000}'::jsonb, now() - interval '30 days', now() - interval '30 days')`
const objects = (rows) => `INSERT INTO storage.objects (bucket_id, name, metadata, created_at, updated_at) VALUES ${rows.join(', ')};`

const SEED_TIME = "'2026-03-01 08:00+08'"
// one legacy row per table in scope (the incident row carries all three of its columns)
const key = (t, c, n = 'a') => `conv/${t}/${c}/${n}.jpg`
const oldValues = (p) => (p.array
  ? [pub(key(p.t, p.c), p.bucket), app(key(p.t, p.c, 'b'), p.bucket), null]
  : pub(key(p.t, p.c), p.bucket))
const newValues = (p) => (p.array
  ? [app(key(p.t, p.c), p.bucket), app(key(p.t, p.c, 'b'), p.bucket), null]
  : app(key(p.t, p.c), p.bucket))
const lit = (p, v) => (p.array ? arr(v) : q(v))
const EXTRA = {
  guard_requests: { status: "'pending'", request_type: "'vacation_leave'", reason: "'synthetic'" },
  detachments: { duty_ds_start: "'07:00'" },
  sa_soundoffs: { status: "'on_time'", type: "'in'" },
  sa_critical_incidents: { cctv_requested: 'true', cctv_requested_at: SEED_TIME, cctv_form_uploaded_at: SEED_TIME },
}
const seedRow = (t) => {
  const cols = PAIRS.filter((p) => p.t === t)
  const extra = { updated_at: SEED_TIME, ...EXTRA[t] }
  return `INSERT INTO public.${t} (${[...cols.map((p) => p.c), ...Object.keys(extra)].join(', ')}) VALUES (${[...cols.map((p) => lit(p, oldValues(p))), ...Object.values(extra)].join(', ')});`
}
const snapshotRows = TABLES.map((t) => `INSERT INTO public.snap_rows SELECT '${t}', x.id, to_jsonb(x) FROM public.${t} x;`).join('\n')
const seed = `
${objects(PAIRS.flatMap((p) => [obj(key(p.t, p.c), p.bucket), ...(p.array ? [obj(key(p.t, p.c, 'b'), p.bucket)] : [])]))}
${asSent(TABLES.map(seedRow).join('\n'))}
${snapshotRows}
TRUNCATE public.dtr_stub, public.guard_soundoff_audit;
`
const ROWS_SEEDED = PAIRS.length
// every row equals its snapshot once the named columns are set aside
const unchanged = (drop, label) => TABLES.map((t) => {
  const cols = [...drop(t), ...(t === 'idof_entries' ? ['updated_at'] : [])]
  const minus = cols.map((c) => ` - '${c}'`).join('')
  return assert(`NOT EXISTS (SELECT 1 FROM public.snap_rows s JOIN public.${t} x ON x.id = s.id WHERE s.tbl = '${t}' AND (to_jsonb(x)${minus})::text IS DISTINCT FROM (s.row${minus})::text)`, `${label}: ${t}`)
}).join('\n')
const holds = (values, label) => PAIRS.map((p) => is(`SELECT ${p.c} FROM public.${p.t}`, lit(p, values(p)), `${label}: ${p.t}.${p.c}`)).join('\n')
const linkCols = (t) => PAIRS.filter((p) => p.t === t).map((p) => p.c)
const count = (t) => `(SELECT count(*) FROM public.${t})`

const convertChecks = `
${seed}
${pass(false, 500, { done: ROWS_SEEDED, skipped: 0, other: 0 }, 'convert: one pass converts every column in scope')}
${holds(newValues, 'convert: not the app link')}
${unchanged(linkCols, 'convert: a column other than the link changed')}
${is("SELECT cctv_form_uploaded_at FROM public.sa_critical_incidents", `${SEED_TIME}::timestamptz`, 'convert: the CCTV form time moved')}
${is(count('dtr_stub') + ' + ' + count('guard_soundoff_audit'), '0', 'convert: a sound-off history row or DTR rebuild was made')}
${is(count('media_link_conversions'), String(ROWS_SEEDED), 'convert: one backup row per converted column')}
${PAIRS.map((p) => is(`SELECT c.old_value FROM public.media_link_conversions c WHERE c.table_name = '${p.t}' AND c.column_name = '${p.c}'`, p.array ? `to_jsonb(${arr(oldValues(p))})` : `to_jsonb(${q(oldValues(p))}::text)`, `convert: the backup lost the old value of ${p.t}.${p.c}`)).join('\n')}
${pass(false, 500, { done: 0, skipped: 0, other: 0 }, 'convert: a second pass converts nothing')}
${is(count('media_link_conversions'), String(ROWS_SEEDED), 'convert: a second pass wrote backup rows')}
`

const roundTrip = `
${seed}
${pass(false, 1, { done: ROWS_SEEDED, skipped: 0, other: 0 }, 'round trip: convert, one row a page')}
${pass(true, 1, { done: ROWS_SEEDED, skipped: 0, other: 0 }, 'round trip: restore, one row a page')}
${unchanged(() => [], 'round trip: restore did not give the original row back byte for byte')}
${is(count('media_link_conversions'), '0', 'round trip: restored rows kept their backup')}
${is("SELECT cctv_form_uploaded_at FROM public.sa_critical_incidents", `${SEED_TIME}::timestamptz`, 'round trip: the CCTV form time moved')}
${pass(false, 500, { done: ROWS_SEEDED, skipped: 0, other: 0 }, 'round trip: a conversion after a restore runs again')}
${holds(newValues, 'round trip: second conversion')}
`

// a file in the retirement ledger: the record is converted and restored without an error or a new marker
const LOST = key('guard_soundoffs', 'photo_url')
const ledger = `
${seed}
UPDATE public.guard_soundoffs SET photo_lost_at = ${SEED_TIME}, photo_lost_reason = 'retired_before_save';
INSERT INTO public.storage_retirements (bucket_id, name, purpose, state, run_id, removed_at) VALUES ('photos', ${q(LOST)}, 'orphan', 'removed', '${id(9)}', now());
DELETE FROM public.snap_rows;
${snapshotRows}
${pass(false, 500, { done: ROWS_SEEDED, skipped: 0, other: 0 }, 'ledger: a record whose file is in the ledger stopped the conversion')}
${unchanged(linkCols, 'ledger: a marker or another column changed')}
${is('SELECT photo_url FROM public.guard_soundoffs', q(app(LOST)), 'ledger: the link was not converted')}
${pass(true, 500, { done: ROWS_SEEDED, skipped: 0, other: 0 }, 'ledger: the way back was refused')}
${unchanged(() => [], 'ledger: restore')}
`

const MIXED = [pub('mix/a.jpg'), 'https://example.test/x.jpg', null, '', `${HOST}/storage/v1/object/public/photos/mix/b.jpg`, 'data:image/png;base64,AAAA']
const MIXED_NEW = [app('mix/a.jpg'), 'https://example.test/x.jpg', null, '', app('mix/b.jpg'), 'data:image/png;base64,AAAA']
const batch = (t, c, after = 'NULL', limit = 500) => `public.media_links_convert_batch('${t}', '${c}', ${after}, ${limit}, '${id(7)}')`
const mixed = `
${asSent(`INSERT INTO public.guard_uirs (id, photo_urls) VALUES ('${id(1)}', ${arr(['https://example.test/y.jpg'])}), ('${id(2)}', ${arr(['data:image/png;base64,BBBB'])}),
('${id(3)}', ${arr(MIXED)}), ('${id(4)}', ${arr([pub('mix/c.jpg')])}), ('${id(5)}', ${arr([pub('mix/d.jpg')])});`)}
${asService}
INSERT INTO public.seen SELECT 'p1', ${batch('guard_uirs', 'photo_urls', 'NULL', 2)};
INSERT INTO public.seen SELECT 'p2', ${batch('guard_uirs', 'photo_urls', `'${id(4)}'`, 2)};
INSERT INTO public.seen SELECT 'again', ${batch('guard_uirs', 'photo_urls')};
${asPostgres}
${is("SELECT v FROM public.seen WHERE k = 'p1'", J({ converted: 2, skipped_locked: 0, left_unreadable: 2, last_id: id(4), more: true }), 'mixed: records with nothing readable must not use up the first page')}
${is("SELECT v FROM public.seen WHERE k = 'p2'", J({ converted: 1, skipped_locked: 0, left_unreadable: 0, last_id: id(5), more: false }), 'mixed: second page')}
${is("SELECT v FROM public.seen WHERE k = 'again'", J({ converted: 0, skipped_locked: 0, left_unreadable: 0, last_id: null, more: false }), 'mixed: a record left with only unreadable values must not be chosen again')}
${is(`SELECT photo_urls FROM public.guard_uirs WHERE id = '${id(3)}'`, arr(MIXED_NEW), 'mixed: order, NULL, empty and unreadable values must stay')}
`

// restore leaves a record edited or deleted since; the lists can be cleared only when nothing is left to restore
const clearRefused = `DO $x$ BEGIN PERFORM public.media_link_cleanup_lists_clear(); RAISE EXCEPTION 'clear: accepted with a restore unfinished';
EXCEPTION WHEN raise_exception THEN IF SQLERRM NOT LIKE '%not restored yet%' THEN RAISE; END IF; END $x$;`
const edited = `
${seed}
${pass(false, 500, { done: ROWS_SEEDED, skipped: 0, other: 0 }, 'edited: convert')}
${asService}
SELECT public.media_link_cleanup_snapshot('before');
${clearRefused}
UPDATE public.guard_soundoffs SET photo_url = ${q(app('conv/edited.jpg'))};
UPDATE public.guard_uirs SET photo_urls = photo_urls || ${arr([app('conv/added.jpg')])};
DELETE FROM public.sa_other_activities;
${asPostgres}
${pass(true, 500, { done: ROWS_SEEDED - 3, skipped: 0, other: 3 }, 'edited: an edited or deleted record must be counted, never restored or called locked')}
${is('SELECT photo_url FROM public.guard_soundoffs', q(app('conv/edited.jpg')), 'edited: restore overwrote a newer photo')}
${is('SELECT cardinality(photo_urls) FROM public.guard_uirs', '4', 'edited: restore dropped an added photo')}
${is(count('media_link_conversions'), '3', 'edited: the backup row of an edited record must be kept')}
${pass(true, 500, { done: 0, skipped: 0, other: 3 }, 'edited: a second restore pass')}
${asService}
${is('public.media_link_cleanup_lists_clear()', '1', 'clear: edited records must not block it')}
${asPostgres}
${is(count('media_link_cleanup_lists') + ' + ' + count('media_link_cleanup_candidates'), '0', 'clear: the lists are not empty')}
`

// a record somebody is saving: passed over and counted, converted by the next pass
const waitFor4242 = `DO $g$ BEGIN FOR i IN 1..100 LOOP PERFORM pg_stat_clear_snapshot();
  IF EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objid = 4242 AND granted) THEN RETURN; END IF;
  PERFORM pg_sleep(0.1); END LOOP; RAISE EXCEPTION 'race setup: s1 never held the row'; END $g$;`
const locked = {
  inject: asSent(`INSERT INTO public.guard_uirs (id, photo_urls) VALUES ('${id(1)}', ${arr([pub('lock/a.jpg')])}), ('${id(2)}', ${arr([pub('lock/b.jpg')])});`),
  race: {
    s1: `BEGIN; SELECT 1 FROM public.guard_uirs WHERE id = '${id(1)}' FOR NO KEY UPDATE; SELECT pg_advisory_xact_lock(4242); SELECT pg_sleep(4); COMMIT;`,
    s2: `${waitFor4242} ${asService} INSERT INTO public.seen SELECT 'held', ${batch('guard_uirs', 'photo_urls')}; ${asPostgres}`,
  },
  check: `${is("SELECT v FROM public.seen WHERE k = 'held'", J({ converted: 1, skipped_locked: 1, left_unreadable: 0, last_id: id(2), more: false }), 'locked: the held record must be passed over and counted, not waited for')}
${asService}
${is(`(${batch('guard_uirs', 'photo_urls')}) ->> 'converted'`, "'1'", 'locked: the next pass must convert it')}
${asPostgres}`,
}

// a value whose app link would name fewer files: the batch raises and nothing of it is kept
const bareVideo = `
${asSent(`INSERT INTO public.sa_critical_incidents (id, video_urls) VALUES ('${id(1)}', ${arr([pub('v/a.mp4', 'videos')])}), ('${id(2)}', ${arr(['v/bare.mp4'])});`)}
${asService}
DO $x$ BEGIN
  PERFORM ${batch('sa_critical_incidents', 'video_urls')};
  RAISE EXCEPTION 'bare video: the batch was not refused';
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM NOT LIKE 'media_link_conversion_check%' THEN RAISE; END IF;
END $x$;
${asPostgres}
${is(`SELECT string_agg(video_urls[1], ' ' ORDER BY id) FROM public.sa_critical_incidents`, q(`${pub('v/a.mp4', 'videos')} v/bare.mp4`), 'bare video: part of the refused batch stayed')}
${is(count('media_link_conversions'), '0', 'bare video: a backup row stayed')}
`

// the lists of unused files: the conversion must not make a used file look unused; the report
const listed = (label) => `(SELECT string_agg(bucket || ':' || name, ' ' ORDER BY bucket, name) FROM public.media_link_cleanup_candidates WHERE label = '${label}' AND name LIKE 'conv/%')`
const UNUSED = 'photos:conv/unused.jpg videos:conv/unused.mp4'
const takenAgain = `DO $x$ BEGIN PERFORM public.media_link_cleanup_snapshot('before'); RAISE EXCEPTION 'snapshot: a label was taken twice';
EXCEPTION WHEN raise_exception THEN IF SQLERRM NOT LIKE '%already taken%' THEN RAISE; END IF; END $x$;`
const report = "public.media_links_conversion_report()"
const col = (t, c, k) => `(SELECT e ->> '${k}' FROM jsonb_array_elements(${report} -> 'columns') e WHERE e ->> 'table' = '${t}' AND e ->> 'column' = '${c}')`
const lists = `
${seed}
${objects([obj('conv/unused.jpg'), obj('conv/unused.mp4', 'videos')])}
${asSent(`INSERT INTO public.dar_entries (photo_urls) VALUES (${arr([pub('conv/dar.jpg'), app('conv/missing.jpg')])});`)}
${asService}
${is(`${report} -> 'lists'`, J({ before: null, after: null }), 'report: a list not taken must be null')}
${is(`jsonb_array_length(${report} -> 'columns')`, '24', 'report: all 24 columns written in the app form')}
${is(col('guard_soundoffs', 'photo_url', 'old_form'), "'1'", 'report: an old link was not counted')}
${is(col('guard_soundoffs', 'photo_url', 'hosts'), `'{"demo.supabase.co": 1}'`, 'report: hosts')}
${is(col('dar_entries', 'photo_urls', 'in_scope'), "'false'", 'report: dar_entries is not in scope')}
${is(col('dar_entries', 'photo_urls', 'no_file'), "'2'", 'report: a link without a file')}
${is(`${report} ->> 'out_of_scope_old_form'`, "'1'", 'report: an old link outside the scope must stop the run')}
${is(`${report} -> 'totals' ->> 'old_form'`, `'${ROWS_SEEDED + 1}'`, 'report: totals')}
SELECT public.media_link_cleanup_snapshot('before');
${takenAgain}
SELECT public.t_pass(false, 500);
SELECT public.media_link_cleanup_snapshot('after');
${is(listed('before'), q(UNUSED), 'snapshot: before must list the unused files of both buckets and no used one')}
${is(listed('after'), q(UNUSED), 'snapshot: after the conversion a used file looks unused')}
${is(`${report} -> 'lists'`, J({ before: 2, after: 2 }), 'report: list sizes')}
${is(`${report} ->> 'backup_rows'`, `'${ROWS_SEEDED}'`, 'report: backup rows')}
${is(`${report} -> 'totals' ->> 'old_form'`, "'1'", 'report: only the link outside the scope is left')}
${asPostgres}
DELETE FROM public.media_link_cleanup_candidates; DELETE FROM public.media_link_cleanup_lists; DELETE FROM storage.objects WHERE name LIKE 'conv/unused%';
${asService}
${is("public.media_link_cleanup_snapshot('before')", '0', 'snapshot: an empty list')}
${is(`${report} -> 'lists' ->> 'before'`, "'0'", 'snapshot: a list of 0 names must count as taken')}
${takenAgain}
${asPostgres}
`

// the shortcuts of the report against the functions they stand for, on every value of the shared fixture
const VALUES = [...JSON.parse(fs.readFileSync('lib/storage/media-ref.fixture.json', 'utf8')).map((r) => r.value),
  'a/b.jpg', 'v/bare.mp4', '/media/photos/a/b.jpg', '/media/videos/a/../b.mp4', `/media/photos/a/${'x'.repeat(199)}`, `/media/photos/a/${'x'.repeat(198)}`, `${HOST}/media/photos/a/b.jpg`]
  .filter((v) => v && !v.includes('\u0000'))
const parity = (t, c, bucket) => `
${is(`SELECT jsonb_build_array(${['app_form', 'old_form', 'unreadable', 'drops_name'].map((k) => `${col(t, c, k)}::int`).join(', ')})`,
    `(SELECT jsonb_build_array(count(*) FILTER (WHERE m.link = v), count(*) FILTER (WHERE m.link <> v), count(*) FILTER (WHERE m.link IS NULL),
        count(*) FILTER (WHERE m.link <> v AND EXISTS ((SELECT a.bucket_id, a.name FROM public.storage_ref_candidates(v, '${bucket}') a)
          EXCEPT (SELECT b.bucket_id, b.name FROM public.storage_ref_candidates(m.link, '${bucket}') b))))
       FROM public.${t}, unnest(${c}) v, LATERAL (SELECT public.media_link_canonical(v, '${bucket}') AS link) m)`,
    `parity: the report of ${t}.${c} differs from media_link_canonical / storage_ref_candidates`)}`
const parityChecks = `
${asSent(`INSERT INTO public.guard_uirs (photo_urls) VALUES (${arr(VALUES)});
INSERT INTO public.sa_critical_incidents (video_urls) VALUES (${arr(VALUES)});`)}
${parity('guard_uirs', 'photo_urls', 'photos')}
${parity('sa_critical_incidents', 'video_urls', 'videos')}
`

const FUNCTIONS = ['media_link_conversion_scope()', "media_link_cleanup_snapshot('before')", 'media_link_cleanup_lists_clear()',
  "media_links_convert_batch('guard_uirs', 'photo_urls', NULL, 1, gen_random_uuid())", "media_links_restore_batch('guard_uirs', 'photo_urls', NULL, 1)",
  'media_links_conversion_report()']
const TABLES_NEW = ['media_link_conversions', 'media_link_cleanup_lists', 'media_link_cleanup_candidates']
const denied = (sql, label) => `DO $x$ BEGIN ${sql}; RAISE EXCEPTION 'grants: ${label}'; EXCEPTION WHEN insufficient_privilege THEN NULL; END $x$;`
const anon = `RESET ROLE; SET ROLE anon; SELECT set_config('request.jwt.claims', '{"role":"anon"}', false);`
const grants = `
${[asAuth(1), anon].map((as) => `${as}
${FUNCTIONS.map((f) => denied(`PERFORM public.${f}`, `a session role called ${f.split('(')[0]}`)).join('\n')}
${TABLES_NEW.map((t) => denied(`PERFORM 1 FROM public.${t}`, `a session role read ${t}`)).join('\n')}`).join('\n')}
${asService}
${FUNCTIONS.map((f) => `SELECT public.${f};`).join('\n')}
${TABLES_NEW.map((t) => `SELECT count(*) FROM public.${t};`).join('\n')}
DO $x$ BEGIN PERFORM ${batch('employees', 'photo_url')}; RAISE EXCEPTION 'scope: a column outside the scope was converted';
EXCEPTION WHEN invalid_parameter_value THEN NULL; END $x$;
DO $x$ BEGIN PERFORM public.media_links_restore_batch('storage.objects', 'name', NULL, 1); RAISE EXCEPTION 'scope: restore took another table';
EXCEPTION WHEN invalid_parameter_value THEN NULL; END $x$;
${asPostgres}
`

// API sessions load safeupdate, which refuses an UPDATE or DELETE without a WHERE (21000) inside a function too; this server does not load it
const whereless = `
${is(`SELECT string_agg(p.proname || ': ' || m.s[1], '; ') FROM pg_proc p CROSS JOIN LATERAL regexp_matches(p.prosrc, '((?:DELETE FROM|UPDATE) public[^;]*;)', 'g') AS m(s)
  WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'media\\_link%' AND m.s[1] !~ '\\mWHERE\\M'`, 'NULL', 'safeupdate: a write without a WHERE is refused on every API call')}
`

const switches = (want) => is("SELECT string_agg(key || '=' || enabled::text, ' ' ORDER BY key) FROM public.notification_registry WHERE key LIKE 'storage.media_link%'",
  q(want), 'switches: seeded off, and a re-run keeps a switch somebody set')

export default {
  fixture,
  payload: NEW,
  arms: [
    { name: 'convert: every column in scope, only the link changes (IDOF updated_at aside), CCTV time kept, second pass converts 0', check: convertChecks, expect: 'pass' },
    { name: 'restore gives the original rows byte for byte, and a conversion can run again', check: roundTrip, expect: 'pass' },
    { name: 'a record whose file is in the ledger converts and restores, marker unchanged', check: ledger, expect: 'pass' },
    { name: 'a list with unreadable values converts the readable ones; records with nothing readable use up no page; paging', check: mixed, expect: 'pass' },
    { name: 'restore leaves edited and deleted records; the lists clear only when nothing is left to restore', check: edited, expect: 'pass' },
    { name: 'a locked record is skipped and converted next pass', ...locked, expect: 'pass' },
    { name: 'a value that would name fewer files raises and the batch rolls back', check: bareVideo, expect: 'pass' },
    { name: 'lists and report: no used file becomes a candidate, a label is taken once, counts', check: lists, expect: 'pass' },
    { name: 'report shortcuts agree with media_link_canonical and storage_ref_candidates on the shared fixture', check: parityChecks, expect: 'pass' },
    { name: 'grants: anon and authenticated reach nothing, service_role does, only pairs in scope', check: grants, expect: 'pass' },
    { name: 'every UPDATE and DELETE has a WHERE (API sessions refuse one without)', check: whereless, expect: 'pass' },
    { name: 'CONTROL a list cleared without a WHERE is caught', payload: mutate(2, "media_link_cleanup_lists WHERE label IN ('before', 'after');", 'media_link_cleanup_lists;', 'where'), check: whereless, expectError: 'safeupdate: a write without a WHERE' },
    { name: 'switches are seeded off', check: switches('storage.media_link_conversion=false storage.media_link_restore=false'), expect: 'pass' },
    { name: 're-apply keeps a switch turned on',
      payload: `${NEW}\nUPDATE public.notification_registry SET enabled = true WHERE key = 'storage.media_link_conversion';\n${MIGS.join('\n')}`,
      check: switches('storage.media_link_conversion=true storage.media_link_restore=false'), expect: 'pass' },
    { name: 'CONTROL without the name check the bare video is converted', payload: mutate(3, "OR EXISTS ((SELECT c.bucket_id", "OR false AND EXISTS ((SELECT c.bucket_id", 'names'), check: bareVideo, expectError: 'bare video: the batch was not refused' },
    { name: 'CONTROL without the as-sent setting the way back is undone by the normalize trigger', payload: mutate(4, "PERFORM set_config('eaglewatch.media_link_as_sent', txid_current()::text, true);", '', 'as-sent'), check: roundTrip, expectError: 'media_link_restore_check' },
    { name: 'CONTROL without SKIP LOCKED the batch waits behind a save', payload: mutate(3, 't.id FOR NO KEY UPDATE SKIP LOCKED', 't.id FOR NO KEY UPDATE', 'skip-locked'), ...locked, expectError: 'locked: the held record must be passed over' },
  ],
}
