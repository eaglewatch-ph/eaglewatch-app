// Execute the LIVE captured policy and RPC definitions on synthetic local data.
// This is deliberately not labelled a production role-impersonation test.
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
import fs from 'node:fs'
const live = JSON.parse(fs.readFileSync('docs/audits/2026-09-16-grant-drift/ci-catalog.json','utf8'))
const id = n => `00000000-0000-0000-0000-${String(n).padStart(12,'0')}`
const sqlIds = ns => ns.map(n=>`'${id(n)}'::uuid`).join(',')
const definition = name => live.functions.find(f=>f.name===name).definition + ';'
const policy = live.policies.find(p=>p.cmd==='SELECT').qual
const incident = (n,site,submitter=4,owner=4,shared=null,deleted=false,status='unresolved') =>
  `('${id(n+300)}','CASE-${n}','${id(site)}','${id(submitter)}','${id(owner)}',${shared ? `'${shared}'` : 'null'},${deleted ? 'now()' : 'null'},'${status}')`
const fixture = `
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub' $$;
`
// auth.uid must return UUID, not rely on an implicit text cast.
.replace("SELECT nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub'", "SELECT (nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub')::uuid") + `
GRANT USAGE ON SCHEMA auth TO authenticated;
CREATE TABLE profiles(id uuid PRIMARY KEY, roles text[], status text, full_name text);
INSERT INTO profiles VALUES
('${id(1)}',ARRAY['supervisor'],'active','Supervisor'),
('${id(2)}',ARRAY['sa'],'active','SA'),
('${id(3)}',ARRAY['guard'],'active','Guard'),
('${id(4)}',ARRAY['admin'],'active','Admin'),
('${id(5)}',ARRAY['supervisor'],'inactive','Inactive supervisor'),
('${id(6)}',ARRAY['supervisor'],'active','Alias supervisor');
CREATE TABLE employees(id uuid PRIMARY KEY,user_id uuid,linked_user_ids uuid[],full_name text);
INSERT INTO employees VALUES
('${id(101)}','${id(1)}',ARRAY['${id(6)}'::uuid],'Primary'),
('${id(102)}',NULL,ARRAY[${sqlIds([1,6])}],'Linked'),
('${id(103)}','${id(2)}',ARRAY[]::uuid[],'SA');
CREATE TABLE detachment_supervisors(employee_id uuid,detachment_id uuid);
INSERT INTO detachment_supervisors VALUES ('${id(101)}','${id(201)}'),('${id(102)}','${id(202)}'),('${id(103)}','${id(201)}');
CREATE TABLE detachments(id uuid PRIMARY KEY,client_id uuid,area text,city text,name text);
INSERT INTO detachments(id,name) VALUES('${id(201)}','Site A'),('${id(202)}','Site B'),('${id(203)}','Other site');
CREATE TABLE clients(id uuid PRIMARY KEY,name text);
CREATE TABLE mcdo_stores(detachment_id uuid,region text,pc text);
CREATE TABLE sa_critical_incidents (
 id uuid PRIMARY KEY, incident_ref text, status text, review_status text, risk_category text,
 incident_type text,criticality_rating integer,agency_rating integer,guard_rating integer,
 incident_date timestamptz DEFAULT now(),created_at timestamptz DEFAULT now()-interval '20 days',
 resolved_at timestamptz DEFAULT now()-interval '3 days',reviewed_at timestamptz,last_emailed_at timestamptz,
 cctv_requested_at timestamptz,cctv_form_uploaded_at timestamptz,cctv_given_at timestamptz,
 cctv_requested boolean DEFAULT false,cctv_form_url text,cctv_given_to_police boolean DEFAULT false,
 photo_urls text[],video_urls text[],latitude numeric,time_spent_mins integer,
 sa_id uuid,submitted_by uuid,assigned_to uuid,resolved_by uuid,detachment_id uuid,
 last_email_recipients jsonb,deleted_at timestamptz,shared_audience text
);
INSERT INTO sa_critical_incidents(id,incident_ref,detachment_id,submitted_by,assigned_to,shared_audience,deleted_at,status) VALUES
${[
  incident(1,203,1), incident(2,203,4,1), incident(3,201), incident(4,202),
  incident(5,203,4,4,'admins_sa_supervisors'),incident(6,203,4,4,'admins_sa'),
  incident(7,203),incident(8,201,4,4,null,true),incident(9,203,4,4,'admins_sa_supervisors',true),
  incident(10,203,1,4,null,true),incident(11,201,4,4,null,false,'resolved'),incident(12,201,4,4,null,false,'email_sent'),
].join(',\n')};
${definition('is_active_user')}
${definition('ci_viewer_detachment_ids')}
ALTER TABLE sa_critical_incidents ENABLE ROW LEVEL SECURITY;
CREATE POLICY captured_production_select ON sa_critical_incidents FOR SELECT TO authenticated USING (${policy});
GRANT SELECT ON ALL TABLES IN SCHEMA public TO authenticated;
-- Dependencies outside this board's classification question: isolated stubs.
-- Board outputs contain neither function's result; delivery events stay redacted.
CREATE FUNCTION ci_delivery_visible() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false $$;
CREATE FUNCTION ci_delivery_status(text) RETURNS text LANGUAGE sql STABLE AS $$ SELECT 'redacted'::text $$;
${definition('ci_stats_base')}
${definition('ci_stats_now')}
`
function verify(user,visible,cases,awaiting,params={}) {
  return `SET ROLE authenticated;
SELECT set_config('request.jwt.claims','{"sub":"${id(user)}","role":"authenticated"}',false);
DO $test$ DECLARE actual uuid[]; board jsonb; BEGIN
 IF NOT row_security_active('sa_critical_incidents') THEN RAISE EXCEPTION 'RLS not active'; END IF;
 SELECT coalesce(array_agg(id ORDER BY id),ARRAY[]::uuid[]) INTO actual FROM sa_critical_incidents;
 IF actual <> ARRAY[${sqlIds(visible.map(n=>n+300))}]::uuid[] THEN RAISE EXCEPTION 'Wrong raw RLS set: %',actual; END IF;
 board:=ci_stats_now('${JSON.stringify(params)}'::jsonb);
 SELECT coalesce(array_agg((c->>'id')::uuid ORDER BY c->>'id'),ARRAY[]::uuid[]) INTO actual FROM jsonb_array_elements(board->'cases') c;
 IF actual <> ARRAY[${sqlIds(cases.map(n=>n+300))}]::uuid[] THEN RAISE EXCEPTION 'Wrong board cases: %',actual; END IF;
 SELECT coalesce(array_agg((c->>'id')::uuid ORDER BY c->>'id'),ARRAY[]::uuid[]) INTO actual FROM jsonb_array_elements(board->'awaiting') c;
 IF actual <> ARRAY[${sqlIds(awaiting.map(n=>n+300))}]::uuid[] THEN RAISE EXCEPTION 'Wrong awaiting set: %',actual; END IF;
 IF (board->'tiles'->>'open')::int <> ${cases.length}
 OR (board->'tiles'->>'awaiting_email')::int <> ${awaiting.length}
 OR (SELECT coalesce(sum((o->>'open')::int),0) FROM jsonb_array_elements(board->'owners') o) <> ${cases.length}
 THEN RAISE EXCEPTION 'Owner/board aggregate escaped visible cohort'; END IF;
 IF EXISTS (SELECT FROM jsonb_array_elements(board->'owners') o WHERE (o->>'open')::int <>
   (SELECT count(*) FROM jsonb_array_elements(board->'cases') c WHERE c->>'owner_id' IS NOT DISTINCT FROM o->>'user_id'))
 THEN RAISE EXCEPTION 'Per-owner workload escaped visible cases'; END IF;
END $test$;
RESET ROLE;`
}
export default { fixture, payload:'', arms:[
  {name:'supervisor: own, assigned, primary/alias sites, shared; denies unrelated, SA-only and trashed',check:verify(1,[1,2,3,4,5,10,11,12],[1,2,3,4,5],[11]),expect:'pass'},
  {name:'alias login: both linked site assignments honored',check:verify(6,[3,4,5,11,12],[3,4,5],[11]),expect:'pass'},
  {name:'SA-only: both sharing tiers plus own detachment',check:verify(2,[3,5,6,11,12],[3,5,6],[11]),expect:'pass'},
  {name:'guard denied',check:verify(3,[],[],[]),expect:'pass'},
  {name:'inactive supervisor denied',check:verify(5,[],[],[]),expect:'pass'},
  {name:'admin positive control: every incident; board excludes trash and emailed',check:verify(4,[1,2,3,4,5,6,7,8,9,10,11,12],[1,2,3,4,5,6,7],[11]),expect:'pass'},
  {name:'foreign detachment parameter never widens RLS',check:verify(1,[1,2,3,4,5,10,11,12],[1,2,5],[],{det:id(203)}),expect:'pass'},
  {name:'CONTROL making board definer reveals unrelated cases',setup:'ALTER FUNCTION ci_stats_now(jsonb) SECURITY DEFINER;',check:verify(1,[1,2,3,4,5,10,11,12],[1,2,3,4,5],[11]),expectError:'Wrong board cases'},
] }
