// scripts/sql-arms/20261220110000-notification-center-uid-once.mjs
// v_notification_center reads the caller id ONCE: its three unwrapped auth.uid() become (SELECT auth.uid()) (an InitPlan, not a per-row JWT parse).
// The rewrite must change NOTHING a caller sees. World = the REAL previous view (20261029100200), RPC and anon-execute-revoke files replayed on a
// small fixture. Setup snapshots the OLD view's full ordered output for four callers (admin A, supervisor S, guard G, other admin X) and service_role;
// after the payload the NEW view must reproduce it row for row, column for column, and the four counts must still equal their lists.
// The fixture's table policies are deliberately WIDE (every authenticated user may SELECT every row of the three per-user tables), so the VIEW's own
// recipient / reader filters are the only thing that can hide another user's rows: a dropped filter turns an arm red instead of hiding behind RLS.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import { readFileSync } from 'node:fs'
import { slice, id, asAuth, asService, asPostgres, assert } from './lib/kit.mjs'

const MIG = slice('supabase/migrations/20261220110000_notification_center_uid_once.sql', "-- The notification bell's view reads", 'END $post$;')
// the view as it is on production today (3 unwrapped auth.uid()): replayed IN THE FIXTURE, whole file
const OLD_MIG = slice('supabase/migrations/20261029100200_notification_center_honours_optouts.sql', '-- M3 (SA payroll follow-ups)', 'END $post$;')
const VIEW_OLD = readFileSync('supabase/migrations/20260605110000_v_notification_center.sql', 'utf8')
const RPC_OLD = readFileSync('supabase/migrations/20260806150100_notification_center_counts_rpc.sql', 'utf8')
const ANON_CLOSE = readFileSync('supabase/migrations/20260916123000_revoke_application_anon_execute.sql', 'utf8')
const POST = /DO \$post\$[\s\S]*END \$post\$;/
const noPost = (src) => src.replace(POST, '')
const mut = (src, from, to, label) => { const out = src.split(from).join(to); if (out === src) throw new Error(`control ${label} did not change the payload`); return out }

const A = 1, S = 2, G = 3, X = 4
const OPT_ON = 'training.invite_sent', OPT_OFF = 'sa_payroll.period_digest', MANDATORY = 'dar.deadline_missed'
const aid = (k) => id(1000 + k)   // admin_notifications
const pid = (k) => id(2000 + k)   // notifications (personal)
const sid = (k) => id(3000 + k)   // supervisor_notifications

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
-- the old-view snapshot the arms compare against (written in setup, read in check)
CREATE TABLE public.uid_once_snap (who text NOT NULL, rn int NOT NULL, j jsonb NOT NULL);
GRANT SELECT, INSERT ON public.uid_once_snap TO authenticated, service_role;
-- the view is security_invoker: every table it reads needs a table privilege for the CALLER. service_role: BYPASSRLS skips row security, NOT privileges.
GRANT SELECT ON public.notification_registry TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.admin_notifications, public.admin_notification_reads, public.notifications, public.supervisor_notifications,
  public.user_notification_preferences TO authenticated;
GRANT SELECT ON public.notification_registry, public.admin_notifications, public.admin_notification_reads, public.notifications,
  public.supervisor_notifications, public.user_notification_preferences TO service_role;
-- admin rows: admins only (so S and G see no admin rows). The three per-user tables are WIDE OPEN to every authenticated reader on purpose (see the header).
ALTER TABLE public.admin_notifications ENABLE ROW LEVEL SECURITY;
CREATE POLICY an_admin ON public.admin_notifications FOR SELECT TO authenticated
  USING ((SELECT p.roles FROM public.profiles p WHERE p.id = (SELECT auth.uid())) && ARRAY['admin']);
ALTER TABLE public.admin_notification_reads ENABLE ROW LEVEL SECURITY;
CREATE POLICY anr_wide ON public.admin_notification_reads FOR SELECT TO authenticated USING (true);
ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;
CREATE POLICY n_wide ON public.notifications FOR SELECT TO authenticated USING (true);
ALTER TABLE public.supervisor_notifications ENABLE ROW LEVEL SECURITY;
CREATE POLICY sn_wide ON public.supervisor_notifications FOR SELECT TO authenticated USING (true);
ALTER TABLE public.user_notification_preferences ENABLE ROW LEVEL SECURITY;
CREATE POLICY up_own ON public.user_notification_preferences FOR ALL TO authenticated USING (user_id = (SELECT auth.uid())) WITH CHECK (user_id = (SELECT auth.uid()));

INSERT INTO public.profiles VALUES ('${id(A)}', ARRAY['admin']), ('${id(S)}', ARRAY['supervisor']), ('${id(G)}', ARRAY['guard']), ('${id(X)}', ARRAY['admin']);
-- A switched the optional OPT_OFF kind off; X has no prefs row
INSERT INTO public.user_notification_preferences VALUES ('${id(A)}', '{"${OPT_OFF}": false}');
INSERT INTO public.notification_registry (source, key, severity, topic, action_required, mandatory) VALUES
  ('admin', '${MANDATORY}', 'high', 'DAR', true, true), ('admin', '${OPT_OFF}', 'low', 'SA payroll', false, false);
-- admin broadcast: a1 OPT_ON unread; a2 MANDATORY unread (action); a3 MANDATORY acknowledged; a4 OPT_OFF unread (hidden for A); a5 OPT_ON unread 100 days old (archived)
INSERT INTO public.admin_notifications (id, type, status, acknowledged_at, created_at, priority, payload) VALUES
  ('${aid(1)}', '${OPT_ON}', 'unread', NULL, now(), 'low', '{"n":1}'),
  ('${aid(2)}', '${MANDATORY}', 'unread', NULL, now(), 'high', '{"n":2}'),
  ('${aid(3)}', '${MANDATORY}', 'acknowledged', now(), now(), 'high', '{"n":3}'),
  ('${aid(4)}', '${OPT_OFF}', 'unread', NULL, now(), 'low', '{"n":4}'),
  ('${aid(5)}', '${OPT_ON}', 'unread', NULL, now() - interval '100 days', 'low', '{"n":5}');
-- reads: A read a2 and a3; X read a1, a2 and a4. (X's read of a1 must NOT show as read for A; A's read of a3 must NOT show as read for X.)
INSERT INTO public.admin_notification_reads (notification_id, user_id) VALUES
  ('${aid(2)}', '${id(A)}'), ('${aid(3)}', '${id(A)}'), ('${aid(1)}', '${id(X)}'), ('${aid(2)}', '${id(X)}'), ('${aid(4)}', '${id(X)}');
-- personal: A p1 unread, p2 read, p3 unread 100 days old (archived); S p4 unread; G p5 unread, p6 read; X p7, p8 unread
INSERT INTO public.notifications (id, recipient_id, kind, payload, created_at, read_at) VALUES
  ('${pid(1)}', '${id(A)}', '${OPT_ON}', '{"p":1}', now(), NULL),
  ('${pid(2)}', '${id(A)}', '${OPT_ON}', '{"p":2}', now(), now()),
  ('${pid(3)}', '${id(A)}', '${OPT_ON}', '{"p":3}', now() - interval '100 days', NULL),
  ('${pid(4)}', '${id(S)}', '${OPT_ON}', '{"p":4}', now(), NULL),
  ('${pid(5)}', '${id(G)}', '${OPT_ON}', '{"p":5}', now(), NULL),
  ('${pid(6)}', '${id(G)}', '${OPT_ON}', '{"p":6}', now(), now()),
  ('${pid(7)}', '${id(X)}', '${OPT_ON}', '{"p":7}', now(), NULL),
  ('${pid(8)}', '${id(X)}', '${OPT_ON}', '{"p":8}', now(), NULL);
-- supervisor: A s1 unread; S s2 unread (high), s3 read, s4 dismissed (archived); X s5 unread, s6 read
INSERT INTO public.supervisor_notifications (id, recipient_user_id, kind, priority, title, body, payload, created_at, read_at, dismissed_at) VALUES
  ('${sid(1)}', '${id(A)}', '${OPT_ON}', 'low', 't1', 'b', '{"s":1}', now(), NULL, NULL),
  ('${sid(2)}', '${id(S)}', '${OPT_ON}', 'high', 't2', 'b', '{"s":2}', now(), NULL, NULL),
  ('${sid(3)}', '${id(S)}', '${OPT_ON}', 'low', 't3', 'b', '{"s":3}', now(), now(), NULL),
  ('${sid(4)}', '${id(S)}', '${OPT_ON}', 'low', 't4', 'b', '{"s":4}', now(), NULL, now()),
  ('${sid(5)}', '${id(X)}', '${OPT_ON}', 'low', 't5', 'b', '{"s":5}', now(), NULL, NULL),
  ('${sid(6)}', '${id(X)}', '${OPT_ON}', 'low', 't6', 'b', '{"s":6}', now(), now(), NULL);
${VIEW_OLD}
${RPC_OLD}
${ANON_CLOSE}
${OLD_MIG}
`

// ---- setup: the OLD view's full ordered output per caller, captured as that caller -------------------------------------------------------------
const snap = (who, asRole) => `${asRole}
INSERT INTO public.uid_once_snap SELECT '${who}', row_number() OVER (ORDER BY v.source, v.id), to_jsonb(v) FROM public.v_notification_center v;`
const SNAP = [snap('A', asAuth(A)), snap('S', asAuth(S)), snap('G', asAuth(G)), snap('X', asAuth(X)), snap('SVC', asService), asPostgres].join('\n')

// the NEW view's output equals the snapshot for one caller, row by row in order, and the snapshot is not vacuous (n rows)
const sameAsOld = (who, n) => assert(`(SELECT count(*) FROM public.uid_once_snap WHERE who = '${who}') = ${n}`, `${who}: snapshot should hold ${n} rows`)
  + assert(`(SELECT count(*) FROM (SELECT row_number() OVER (ORDER BY v.source, v.id) AS rn, to_jsonb(v) AS j FROM public.v_notification_center v) nw
              FULL JOIN (SELECT rn, j FROM public.uid_once_snap WHERE who = '${who}') o ON o.rn = nw.rn AND o.j = nw.j
              WHERE nw.rn IS NULL OR o.rn IS NULL) = 0`, `${who}: the new view output differs from the old view output`)

const countsMatchLists = (label) => Object.entries({
  action: 'action_required AND pending AND NOT archived', all: 'NOT archived', archived: 'archived', unread: 'NOT read_by_me AND pending AND NOT archived',
}).map(([k, pred]) => assert(`(SELECT ${k}_count FROM public.notification_center_counts()) = (SELECT count(*) FROM public.v_notification_center WHERE ${pred})`, `${label}: ${k}_count != its list`)).join('')
const countsAre = (action, all, archived, unread, label) =>
  assert(`(SELECT (action_count, all_count, archived_count, unread_count) = (${action}, ${all}, ${archived}, ${unread}) FROM public.notification_center_counts())`,
         `${label}: counts expected action=${action} all=${all} archived=${archived} unread=${unread}`)
const seen = (cond, msg) => assert(cond, msg)
const V = 'public.v_notification_center'
const noUnwrapped = assert(`pg_get_viewdef('${V}'::regclass, true) !~ '(?<!SELECT )auth\\.uid\\(\\)'`, 'e: unwrapped auth.uid() in the view')

// text fragments of the new migration (each on ONE line)
const READS_FILTER = ' AND rd.user_id=(SELECT auth.uid())'
const PERSONAL_WHERE = 'WHERE n.recipient_id = (SELECT auth.uid())'
const SUPERVISOR_WHERE = 'WHERE n.recipient_user_id = (SELECT auth.uid());'


export default {
  fixture,
  payload: MIG,
  arms: [
    { name: 'pre-fix: the old view really calls auth.uid() unwrapped (fixture faithful)', setup: SNAP, payload: 'SELECT 1;', check: asAuth(A) + noUnwrapped, expectError: 'e: unwrapped auth.uid() in the view' },
    // (a) the rewrite changes nothing any caller sees: the FULL ordered output, every column
    { name: '(a) admin A: identical rows and columns to the old view', setup: SNAP, check: asAuth(A) + sameAsOld('A', 8), expect: 'pass' },
    { name: '(a) supervisor S: identical rows and columns to the old view', setup: SNAP, check: asAuth(S) + sameAsOld('S', 4), expect: 'pass' },
    { name: '(a) guard G: identical rows and columns to the old view', setup: SNAP, check: asAuth(G) + sameAsOld('G', 2), expect: 'pass' },
    { name: '(a) other admin X: identical rows and columns to the old view', setup: SNAP, check: asAuth(X) + sameAsOld('X', 9), expect: 'pass' },
    { name: '(a) service_role (no auth.uid): identical to the old view', setup: SNAP, check: asService + sameAsOld('SVC', 5), expect: 'pass' },
    // (b) deny: another user's rows and another user's reads never reach the caller
    { name: '(b) A sees only own personal / supervisor rows, never X, S or G rows; X reads do not leak', setup: SNAP,
      check: asAuth(A)
        + seen(`(SELECT count(*) FROM ${V} WHERE source = 'personal') = 3 AND (SELECT count(*) FROM ${V} WHERE source = 'supervisor') = 1`, 'b: A row counts')
        + seen(`NOT EXISTS (SELECT 1 FROM ${V} WHERE id IN ('${pid(4)}','${pid(5)}','${pid(6)}','${pid(7)}','${pid(8)}','${sid(2)}','${sid(3)}','${sid(4)}','${sid(5)}','${sid(6)}'))`, 'b: another user row leaked to A')
        + seen(`(SELECT read_by_me FROM ${V} WHERE id = '${aid(1)}') = false`, 'b: X read of a1 shows as read for A')
        + seen(`(SELECT read_by_me FROM ${V} WHERE id = '${aid(2)}') AND (SELECT read_by_me FROM ${V} WHERE id = '${aid(3)}')`, 'b: A own reads lost')
        + seen(`NOT EXISTS (SELECT 1 FROM ${V} WHERE id = '${aid(4)}')`, 'b: the switched-off optional row is visible to A'), expect: 'pass' },
    { name: '(b) X: A\'s read of a3 does not show for X; X reads show; X sees the optional row A switched off', setup: SNAP,
      check: asAuth(X)
        + seen(`(SELECT read_by_me FROM ${V} WHERE id = '${aid(3)}') = false AND (SELECT read_by_me FROM ${V} WHERE id = '${aid(1)}') AND (SELECT read_by_me FROM ${V} WHERE id = '${aid(4)}')`, 'b: X read flags wrong')
        + seen(`NOT EXISTS (SELECT 1 FROM ${V} WHERE id IN ('${pid(1)}','${pid(4)}','${pid(5)}','${sid(1)}','${sid(2)}'))`, 'b: another user row leaked to X'), expect: 'pass' },
    { name: '(b) G (guard): no admin rows, no one else\'s personal or supervisor rows', setup: SNAP,
      check: asAuth(G) + seen(`(SELECT count(*) FROM ${V}) = 2 AND NOT EXISTS (SELECT 1 FROM ${V} WHERE source <> 'personal')`, 'b: G sees something besides its 2 personal rows'), expect: 'pass' },
    { name: '(b) service_role has no caller id: no personal / supervisor rows and no read flag for anyone', setup: SNAP,
      check: asService + seen(`NOT EXISTS (SELECT 1 FROM ${V} WHERE source <> 'admin' OR read_by_me)`, 'b: service_role sees user rows or reads'), expect: 'pass' },
    // (c) counts == lists, plus hand-computed numbers
    { name: '(c) admin A: the four counts equal their lists and the hand-computed numbers', setup: SNAP, check: asAuth(A) + countsMatchLists('A') + countsAre(1, 6, 2, 3, 'A'), expect: 'pass' },
    { name: '(c) supervisor S: counts equal lists and numbers', setup: SNAP, check: asAuth(S) + countsMatchLists('S') + countsAre(0, 3, 1, 2, 'S'), expect: 'pass' },
    { name: '(c) guard G: counts equal lists and numbers', setup: SNAP, check: asAuth(G) + countsMatchLists('G') + countsAre(0, 2, 0, 1, 'G'), expect: 'pass' },
    { name: '(c) other admin X: counts equal lists and numbers', setup: SNAP, check: asAuth(X) + countsMatchLists('X') + countsAre(1, 8, 1, 3, 'X'), expect: 'pass' },
    // (d) grants / attributes
    { name: '(d) anon cannot read the view', setup: SNAP, check: `RESET ROLE; SET ROLE anon; SELECT set_config('request.jwt.claims','{"role":"anon"}', false); SELECT 1 FROM ${V};`, expectError: 'permission denied' },
    { name: '(d) authenticated and service_role can SELECT; no writes; security_invoker kept', setup: SNAP,
      check: assert(`(SELECT reloptions::text FROM pg_class WHERE oid = '${V}'::regclass) LIKE '%security_invoker=true%'
        AND has_table_privilege('authenticated','${V}','SELECT') AND has_table_privilege('service_role','${V}','SELECT')
        AND NOT has_table_privilege('authenticated','${V}','INSERT') AND NOT has_table_privilege('authenticated','${V}','UPDATE') AND NOT has_table_privilege('authenticated','${V}','DELETE')
        AND NOT has_table_privilege('anon','${V}','SELECT')`, 'd: view options/grants wrong'), expect: 'pass' },
    { name: '(d) the view has the 23 columns in the same order', setup: SNAP, check: assert(`(SELECT array_agg(attname::text ORDER BY attnum) FROM pg_attribute WHERE attrelid = '${V}'::regclass AND attnum > 0 AND NOT attisdropped) = ARRAY['source','id','key','severity','topic','action_required','title','body','payload','created_at','detachment_id','related_request_id','related_movement_id','related_guard_id','status','acknowledged_at','acknowledged_by','read_by_me','pending','archived','priority','resource_type','resource_id']`, 'd: view columns wrong'), expect: 'pass' },
    { name: '(d) the RPC is untouched: still INVOKER with its pinned search_path, closed to anon', setup: SNAP, check: assert(`(SELECT NOT prosecdef AND proconfig::text LIKE '%search_path=public, pg_temp%' FROM pg_proc WHERE oid = 'public.notification_center_counts()'::regprocedure) AND NOT has_function_privilege('anon','public.notification_center_counts()','EXECUTE') AND has_function_privilege('authenticated','public.notification_center_counts()','EXECUTE')`, 'd: rpc changed'), expect: 'pass' },
    // (e) no unwrapped auth.uid() in the stored view
    { name: '(e) every auth.uid() in the new view is the (SELECT auth.uid()) form', setup: SNAP, check: noUnwrapped, expect: 'pass' },

    // MUTATION controls (postcondition stripped, so only the arms can fail): each must FAIL
    { name: 'control: dropping the supervisor recipient filter turns (a)/(b) red', setup: SNAP, payload: mut(noPost(MIG), SUPERVISOR_WHERE, 'WHERE true;', 'noSupWhere'), check: asAuth(A) + sameAsOld('A', 8), expectError: 'A: the new view output differs from the old view output' },
    { name: 'control: dropping the personal recipient filter turns (a) red', setup: SNAP, payload: mut(noPost(MIG), PERSONAL_WHERE, 'WHERE true', 'noPersWhere'), check: asAuth(A) + sameAsOld('A', 8), expectError: 'A: the new view output differs from the old view output' },
    { name: 'control: a reads join without the user filter leaks X\'s reads (read_by_me wrong, rows duplicated)', setup: SNAP, payload: mut(noPost(MIG), READS_FILTER, '', 'noReadsFilter'), check: asAuth(A) + sameAsOld('A', 8), expectError: 'A: the new view output differs from the old view output' },
    { name: 'control: one site reverted to unwrapped auth.uid() keeps every row the same and fails ONLY (e)', setup: SNAP, payload: mut(noPost(MIG), PERSONAL_WHERE, 'WHERE n.recipient_id = auth.uid()', 'unwrapOne'),
      check: asAuth(A) + sameAsOld('A', 8) + countsMatchLists('A') + noUnwrapped, expectError: 'e: unwrapped auth.uid() in the view' },
    // the migration's own guard
    { name: "the migration's own postcondition raises when one site is unwrapped", payload: mut(MIG, SUPERVISOR_WHERE, 'WHERE n.recipient_user_id = auth.uid();', 'postBite'), expectError: '20261220110000: v_notification_center still calls auth.uid() unwrapped' },
    { name: 'idempotent: applying twice keeps every caller identical', setup: SNAP, payload: MIG + '\n' + MIG, check: asAuth(A) + sameAsOld('A', 8) + noUnwrapped, expect: 'pass' },
  ],
}
