// scripts/sql-arms/20261029100200-notification-center-optouts.mjs
// M3: v_notification_center's admin branch drops OPTIONAL kinds the reader switched off (user_notification_preferences.prefs -> kind = false);
// notification_center_counts() (unchanged, reads the view) therefore agrees with the list for ALL FOUR counts, across admin + personal + supervisor
// rows and read / acknowledged / dismissed / archived rows; mandatory kinds are never hidden; other readers are unaffected; personal and
// supervisor rows are not filtered. World = the REAL view, RPC and anon-execute-revoke files, replayed on a small fixture.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import { readFileSync } from 'node:fs'
import { slice, id, asAuth, asService, assert } from './lib/kit.mjs'

// first line to the closing $post$ line = the whole file but its final newline; going through kit's slice() is what lets the cache tracer see the kit read run at import
const MIG = slice('supabase/migrations/20261029100200_notification_center_honours_optouts.sql', '-- M3 (SA payroll follow-ups)', 'END $post$;')
const VIEW_OLD = readFileSync('supabase/migrations/20260605110000_v_notification_center.sql', 'utf8')
const RPC_OLD = readFileSync('supabase/migrations/20260806150100_notification_center_counts_rpc.sql', 'utf8')
// the LATER migration that closes PUBLIC/anon EXECUTE on notification_center_counts() (the RPC file above revokes anon only). It is one DO block
// that skips every signature the fixture does not have and re-checks authenticated/service_role EXECUTE on the ones it has.
const ANON_CLOSE = readFileSync('supabase/migrations/20260916123000_revoke_application_anon_execute.sql', 'utf8')
const POST = /DO \$post\$[\s\S]*END \$post\$;/
const noPost = (src) => src.replace(POST, '')
const mut = (src, from, to, label) => { const out = src.split(from).join(to); if (out === src) throw new Error(`control ${label} did not change the payload`); return out }

const ADMIN1 = 1, ADMIN2 = 2, ADMIN3 = 3, ADMIN4 = 4, ADMIN5 = 5, ADMIN6 = 6, SUP = 7, ADMIN7 = 8
const OPT_OFF = 'sa_payroll.period_digest', OPT_ON = 'training.invite_sent', MANDATORY = 'dar.deadline_missed'
// single-line fragments of the migration's view (each sits on ONE line, so indentation never matters to a control)
const PREF_SELECT = '(SELECT up.prefs FROM public.user_notification_preferences up'
const COALESCE_TAIL = "-> n.type = 'false'::jsonb, false)"
const MANDATORY_GUARD = 'AND COALESCE(r.mandatory, false) = false'
const VIEW_KINDS = 'ANY (public.optional_notification_kinds())'

const fixture = `
ALTER ROLE service_role BYPASSRLS;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid $$;
GRANT USAGE ON SCHEMA auth TO authenticated, service_role, anon;
CREATE TABLE public.profiles (id uuid PRIMARY KEY, roles text[] NOT NULL DEFAULT '{}');
GRANT SELECT ON public.profiles TO authenticated;
CREATE TABLE public.notification_registry (source text, key text, severity text, topic text, action_required boolean, mandatory boolean NOT NULL DEFAULT true);
CREATE TABLE public.admin_notifications (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), type text NOT NULL, priority text NOT NULL DEFAULT 'low',
  detachment_id uuid, resource_type text, resource_id uuid, title text NOT NULL DEFAULT 't', body text NOT NULL DEFAULT 'b', payload jsonb,
  status text NOT NULL DEFAULT 'unread', created_at timestamptz NOT NULL DEFAULT now(), acknowledged_at timestamptz, acknowledged_by uuid);
CREATE TABLE public.admin_notification_reads (notification_id uuid, user_id uuid, read_at timestamptz DEFAULT now());
CREATE TABLE public.notifications (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), recipient_id uuid, kind text, payload jsonb, created_at timestamptz DEFAULT now(),
  read_at timestamptz, related_request_id uuid, related_movement_id uuid, related_guard_id uuid);
CREATE TABLE public.supervisor_notifications (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), recipient_user_id uuid, kind text, priority text, title text, body text,
  payload jsonb, created_at timestamptz DEFAULT now(), detachment_id uuid, read_at timestamptz, dismissed_at timestamptz);
CREATE TABLE public.user_notification_preferences (user_id uuid PRIMARY KEY, prefs jsonb NOT NULL DEFAULT '{}');
-- authenticated: the view is security_invoker, so every table it reads needs a table privilege for the CALLER (RLS below narrows the rows)
GRANT SELECT ON public.notification_registry TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.admin_notifications, public.admin_notification_reads, public.notifications, public.supervisor_notifications,
  public.user_notification_preferences TO authenticated;
-- service_role: BYPASSRLS skips row security, NOT table privileges. The invoker view reads every table below AS service_role, so it needs the
-- same SELECTs (prod gives service_role everything; the fixture must say so or the service_role arm fails on "permission denied for table").
GRANT SELECT ON public.notification_registry, public.admin_notifications, public.admin_notification_reads, public.notifications,
  public.supervisor_notifications, public.user_notification_preferences TO service_role;
ALTER TABLE public.admin_notifications ENABLE ROW LEVEL SECURITY;
CREATE POLICY an_admin ON public.admin_notifications FOR SELECT TO authenticated
  USING ((SELECT p.roles FROM public.profiles p WHERE p.id = (SELECT auth.uid())) && ARRAY['admin']);
ALTER TABLE public.admin_notification_reads ENABLE ROW LEVEL SECURITY;
CREATE POLICY anr_all ON public.admin_notification_reads FOR ALL TO authenticated USING (user_id = (SELECT auth.uid()));
ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;
CREATE POLICY n_own ON public.notifications FOR SELECT TO authenticated USING (recipient_id = (SELECT auth.uid()));
ALTER TABLE public.supervisor_notifications ENABLE ROW LEVEL SECURITY;
CREATE POLICY sn_own ON public.supervisor_notifications FOR SELECT TO authenticated USING (recipient_user_id = (SELECT auth.uid()));
ALTER TABLE public.user_notification_preferences ENABLE ROW LEVEL SECURITY;
CREATE POLICY up_own ON public.user_notification_preferences FOR ALL TO authenticated USING (user_id = (SELECT auth.uid())) WITH CHECK (user_id = (SELECT auth.uid()));
INSERT INTO public.profiles VALUES ${[ADMIN1, ADMIN2, ADMIN3, ADMIN4, ADMIN5, ADMIN6].map((n) => `('${id(n)}', ARRAY['admin'])`).join(', ')}, ('${id(SUP)}', ARRAY['supervisor']);
INSERT INTO public.admin_notifications (type) VALUES ('${OPT_OFF}'), ('${OPT_ON}'), ('${MANDATORY}');
INSERT INTO public.user_notification_preferences VALUES
  ('${id(ADMIN1)}', '{"${OPT_OFF}": false}'), ('${id(ADMIN3)}', '{}'), ('${id(ADMIN4)}', '{"${MANDATORY}": false}'),
  ('${id(ADMIN5)}', '{"${OPT_OFF}": true}'), ('${id(ADMIN6)}', '{"${OPT_OFF}": "false"}'), ('${id(SUP)}', '{"${OPT_ON}": false}');
-- ADMIN2 has no prefs row at all.
INSERT INTO public.notifications (recipient_id, kind) VALUES ('${id(SUP)}', '${OPT_ON}');
INSERT INTO public.supervisor_notifications (recipient_user_id, kind, priority, title, body) VALUES ('${id(SUP)}', '${OPT_ON}', 'low', 't', 'b');
${VIEW_OLD}
${RPC_OLD}
${ANON_CLOSE}
`

// ---- the "mixed" world (setup of the mixed arms only, so the simple arms above keep their small numbers) ------------------------------------
// ADMIN7 switched OPT_OFF off and owns rows in all three sources. Registry: MANDATORY (admin) and 'vote_needed' (personal) are action-required.
//   admin broadcast (global; ADMIN7 sees the 3 base rows + X1..X4 minus the switched-off ones):
//     base OPT_OFF unread           hidden for ADMIN7 (switch off)
//     base OPT_ON  unread           visible; pending, not read, not archived, not action
//     base MANDATORY unread         visible; pending, READ by ADMIN7 (admin_notification_reads), action
//     X1 MANDATORY acknowledged now visible; NOT pending, not archived
//     X2 OPT_ON unread, 100 days old (not action)        visible; pending, ARCHIVED
//     X3 OPT_OFF unread now         hidden for ADMIN7
//     X4 OPT_OFF acknowledged 100d ago                   hidden for ADMIN7 (and archived)
//   personal (ADMIN7's own): P1 unread; P2 READ now; P3 unread 100 days old (archived); P4 'vote_needed' unread (action)
//   supervisor (ADMIN7's own): S1 unread; S2 READ now; S3 DISMISSED (archived, still pending)
// R1-B1: the registry (not the static list alone) is the source of truth for "mandatory". OPT_OFF is on the optional list AND the reader (ADMIN1) switched it
// off, but the registry marks it mandatory => it must stay visible. The control row (mandatory = false) keeps hiding. Same default as the dispatchers
// (supervisor-notify): the row decides; no registry row at all (the base world) = the static list + the reader's switch decide.
const REG_MANDATORY = `INSERT INTO public.notification_registry (source, key, severity, topic, action_required, mandatory) VALUES ('admin', '${OPT_OFF}', 'low', 'SA payroll', false, true);`
const REG_OPTIONAL = `INSERT INTO public.notification_registry (source, key, severity, topic, action_required, mandatory) VALUES ('admin', '${OPT_OFF}', 'low', 'SA payroll', false, false);`
const MIXED = `
INSERT INTO public.profiles VALUES ('${id(ADMIN7)}', ARRAY['admin']);
INSERT INTO public.user_notification_preferences VALUES ('${id(ADMIN7)}', '{"${OPT_OFF}": false}');
INSERT INTO public.notification_registry (source, key, severity, topic, action_required, mandatory) VALUES
  ('admin', '${MANDATORY}', 'high', 'DAR', true, true), ('admin', '${OPT_OFF}', 'low', 'SA payroll', true, false), ('personal', 'vote_needed', 'medium', 'Votes', true, true);
INSERT INTO public.admin_notifications (type, status, acknowledged_at, created_at) VALUES
  ('${MANDATORY}', 'acknowledged', now(), now()),
  ('${OPT_ON}', 'unread', NULL, now() - interval '100 days'),
  ('${OPT_OFF}', 'unread', NULL, now()),
  ('${OPT_OFF}', 'acknowledged', now() - interval '100 days', now() - interval '101 days');
INSERT INTO public.admin_notification_reads (notification_id, user_id)
  SELECT id, '${id(ADMIN7)}' FROM public.admin_notifications WHERE type = '${MANDATORY}' AND status = 'unread';
INSERT INTO public.notifications (recipient_id, kind, created_at, read_at) VALUES
  ('${id(ADMIN7)}', '${OPT_ON}', now(), NULL), ('${id(ADMIN7)}', '${OPT_ON}', now(), now()),
  ('${id(ADMIN7)}', '${OPT_ON}', now() - interval '100 days', NULL), ('${id(ADMIN7)}', 'vote_needed', now(), NULL);
INSERT INTO public.supervisor_notifications (recipient_user_id, kind, priority, title, body, created_at, read_at, dismissed_at) VALUES
  ('${id(ADMIN7)}', '${OPT_ON}', 'low', 't', 'b', now(), NULL, NULL),
  ('${id(ADMIN7)}', '${OPT_ON}', 'low', 't', 'b', now(), now(), NULL),
  ('${id(ADMIN7)}', '${OPT_ON}', 'low', 't', 'b', now(), NULL, now());
`

const adminSeen = (n, label) => assert(`(SELECT count(*) FROM public.v_notification_center WHERE source = 'admin') = ${n}`, `${label}: admin rows expected ${n}`)
// count == list, for all four counts. The "list" side is the view filtered with exactly the tab predicates the pages apply
// (app/dashboard/admin/notifications/page.tsx:92-94 for action / all / archived; lib/notifications/bell-data.ts:18-20 for the bell's unread).
const TAB = {
  action: 'action_required AND pending AND NOT archived',
  all: 'NOT archived',
  archived: 'archived',
  unread: 'NOT read_by_me AND pending AND NOT archived',
}
const countsMatchLists = (label) => Object.entries(TAB).map(([k, pred]) =>
  assert(`(SELECT ${k}_count FROM public.notification_center_counts()) = (SELECT count(*) FROM public.v_notification_center WHERE ${pred})`, `${label}: ${k}_count != its list`)).join('')
// absolute numbers (hand-computed from the world above), so a view bug that moves BOTH sides together still fails
const countsAre = (action, all, archived, unread, label) =>
  assert(`(SELECT (action_count, all_count, archived_count, unread_count) = (${action}, ${all}, ${archived}, ${unread}) FROM public.notification_center_counts())`,
         `${label}: counts expected action=${action} all=${all} archived=${archived} unread=${unread}`)

export default {
  fixture,
  payload: MIG,
  arms: [
    { name: 'pre-fix: a switched-off optional kind still shows (fixture faithful)', payload: 'SELECT 1;', check: asAuth(ADMIN1) + adminSeen(2, 'pre'), expectError: 'pre: admin rows expected 2' },
    { name: 'the reader who switched the kind off no longer sees it, and the four counts == the lists', check: asAuth(ADMIN1) + adminSeen(2, 'admin1') + countsMatchLists('admin1') + countsAre(0, 2, 0, 2, 'admin1'), expect: 'pass' },
    { name: 'the filtered rows are exactly the switched-off optional one', check: asAuth(ADMIN1) + assert(`NOT EXISTS (SELECT 1 FROM public.v_notification_center WHERE key = '${OPT_OFF}') AND EXISTS (SELECT 1 FROM public.v_notification_center WHERE key = '${OPT_ON}') AND EXISTS (SELECT 1 FROM public.v_notification_center WHERE key = '${MANDATORY}')`, 'wrong rows hidden'), expect: 'pass' },
    { name: 'other readers are unaffected: no prefs row', check: asAuth(ADMIN2) + adminSeen(3, 'admin2') + countsMatchLists('admin2') + countsAre(0, 3, 0, 3, 'admin2'), expect: 'pass' },
    { name: 'other readers are unaffected: empty prefs', check: asAuth(ADMIN3) + adminSeen(3, 'admin3'), expect: 'pass' },
    { name: 'a MANDATORY kind is never hidden, even with its pref false', check: asAuth(ADMIN4) + adminSeen(3, 'admin4'), expect: 'pass' },
    { name: 'pref true shows the kind', check: asAuth(ADMIN5) + adminSeen(3, 'admin5'), expect: 'pass' },
    { name: 'only JSON false counts: the string "false" does not hide (same as TypeScript === false)', check: asAuth(ADMIN6) + adminSeen(3, 'admin6'), expect: 'pass' },
    { name: 'service_role (no auth.uid) sees all admin rows (fixture grants the underlying tables: BYPASSRLS is not a privilege)', check: asService + adminSeen(3, 'service'), expect: 'pass' },
    { name: 'personal and supervisor rows are NOT filtered (written per recipient, filtered at write time)', check: asAuth(SUP) + assert(`(SELECT count(*) FROM public.v_notification_center WHERE source IN ('personal','supervisor')) = 2`, 'personal/supervisor rows hidden'), expect: 'pass' },

    // count == list, generally: admin + personal + supervisor rows; read, acknowledged, dismissed and archived rows; one action-required row per source
    { name: 'mixed sources: the four counts equal their lists AND the hand-computed numbers for a reader with the switch off', setup: MIXED, check: asAuth(ADMIN7) + countsMatchLists('mixed') + countsAre(2, 8, 3, 4, 'mixed'), expect: 'pass' },
    { name: 'mixed sources: the same rows for a reader with NO switches show the hidden admin rows (counts == lists, different numbers)', setup: MIXED, check: asAuth(ADMIN2) + countsMatchLists('mixed admin2') + countsAre(3, 5, 2, 4, 'mixed admin2'), expect: 'pass' },
    { name: 'mixed sources: the hidden admin rows are exactly X3 and X4 (+ the base OPT_OFF row) and nothing else',
      setup: MIXED, check: asAuth(ADMIN7) + assert(`(SELECT count(*) FROM public.v_notification_center WHERE source = 'admin') = 4 AND NOT EXISTS (SELECT 1 FROM public.v_notification_center WHERE key = '${OPT_OFF}')`, 'mixed: wrong admin rows hidden'), expect: 'pass' },

    // R1-B1: a registry-MANDATORY kind is never hidden by a personal opt-out
    { name: 'a kind the registry marks mandatory stays visible to a reader whose switch is off (and the counts == lists)', setup: REG_MANDATORY, check: asAuth(ADMIN1) + adminSeen(3, 'regMandatory') + countsMatchLists('regMandatory') + countsAre(0, 3, 0, 3, 'regMandatory') + assert(`EXISTS (SELECT 1 FROM public.v_notification_center WHERE key = '${OPT_OFF}')`, 'regMandatory: row hidden'), expect: 'pass' },
    { name: 'control: a registry row with mandatory = false still hides the switched-off kind', setup: REG_OPTIONAL, check: asAuth(ADMIN1) + adminSeen(2, 'regOptional') + countsMatchLists('regOptional'), expect: 'pass' },

    // grants / attributes
    { name: 'anon cannot read the view', check: `RESET ROLE; SET ROLE anon; SELECT set_config('request.jwt.claims','{"role":"anon"}', false); SELECT 1 FROM public.v_notification_center;`, expectError: 'permission denied' },
    { name: 'the view stays security_invoker and SELECT-only for authenticated', check: assert(`(SELECT reloptions::text FROM pg_class WHERE oid = 'public.v_notification_center'::regclass) LIKE '%security_invoker=true%' AND has_table_privilege('authenticated','public.v_notification_center','SELECT') AND NOT has_table_privilege('authenticated','public.v_notification_center','INSERT') AND NOT has_table_privilege('anon','public.v_notification_center','SELECT')`, 'view options/grants wrong'), expect: 'pass' },
    { name: 'the RPC is untouched: still SECURITY INVOKER with its pinned search_path, and anon/PUBLIC cannot execute it (after the REAL 20260916123000 revoke the fixture replays)', check: assert(`(SELECT NOT prosecdef AND proconfig::text LIKE '%search_path=public, pg_temp%' FROM pg_proc WHERE oid = 'public.notification_center_counts()'::regprocedure) AND NOT has_function_privilege('anon','public.notification_center_counts()','EXECUTE') AND has_function_privilege('authenticated','public.notification_center_counts()','EXECUTE')`, 'rpc changed'), expect: 'pass' },
    { name: 'optional_notification_kinds is IMMUTABLE with a pinned search_path and closed to anon/PUBLIC', check: assert(`(SELECT provolatile = 'i' AND proconfig::text LIKE '%search_path%' FROM pg_proc WHERE oid = 'public.optional_notification_kinds()'::regprocedure) AND has_function_privilege('authenticated','public.optional_notification_kinds()','EXECUTE') AND has_function_privilege('service_role','public.optional_notification_kinds()','EXECUTE') AND NOT has_function_privilege('anon','public.optional_notification_kinds()','EXECUTE')`, 'function attributes/grants wrong'), expect: 'pass' },
    { name: 'the view has 23 columns: the original 20 in order, then priority, resource_type, resource_id', check: assert(`(SELECT array_agg(attname::text ORDER BY attnum) FROM pg_attribute WHERE attrelid = 'public.v_notification_center'::regclass AND attnum > 0 AND NOT attisdropped) = ARRAY['source','id','key','severity','topic','action_required','title','body','payload','created_at','detachment_id','related_request_id','related_movement_id','related_guard_id','status','acknowledged_at','acknowledged_by','read_by_me','pending','archived','priority','resource_type','resource_id']`, 'view columns wrong'), expect: 'pass' },

    // BEHAVIOUR controls (postcondition stripped, so only the semantics can fail)
    { name: 'control: ignoring the stored prefs turns the filter arm red', payload: mut(noPost(MIG), PREF_SELECT, "(SELECT '{}'::jsonb FROM public.user_notification_preferences up", 'noPrefs'), check: asAuth(ADMIN1) + adminSeen(2, 'admin1'), expectError: 'admin1: admin rows expected 2' },
    { name: 'control: without COALESCE a reader with no prefs row loses every optional row', payload: mut(noPost(MIG), COALESCE_TAIL, "-> n.type = 'false'::jsonb)", 'noCoalesce'), check: asAuth(ADMIN2) + adminSeen(3, 'admin2'), expectError: 'admin2: admin rows expected 3' },
    { name: 'control: ignoring the stored prefs turns the MIXED count arm red', payload: mut(noPost(MIG), PREF_SELECT, "(SELECT '{}'::jsonb FROM public.user_notification_preferences up", 'noPrefsMixed'), setup: MIXED, check: asAuth(ADMIN7) + countsAre(2, 8, 3, 4, 'mixed'), expectError: 'mixed: counts expected action=2' },
    // POSTCONDITION control: the file's own DO $post$ must raise, and it must be THIS check (the view no longer mentions the kinds function)
    { name: 'the migration\'s own postcondition bites when the filter is missing from the view', payload: mut(MIG, VIEW_KINDS, 'ANY (ARRAY[]::text[])', 'postBite'), expectError: '20261029100200: v_notification_center does not filter switched-off optional kinds' },
    { name: 'control: without the registry-mandatory guard the mandatory arm turns red', payload: mut(noPost(MIG), MANDATORY_GUARD, 'AND TRUE', 'noMandatoryGuard'), setup: REG_MANDATORY, check: asAuth(ADMIN1) + adminSeen(3, 'regMandatory'), expectError: 'regMandatory: admin rows expected 3' },
    { name: 'idempotent', payload: MIG + '\n' + MIG, check: asAuth(ADMIN1) + adminSeen(2, 'twice'), expect: 'pass' },
  ],
}
