-- supabase/migrations/20270116100700_website_leads_scaffold_client_rpc.sql
-- Issue #2798. The one write path of "bulk create clients from won website leads" (bulkScaffoldClients, app/dashboard/admin/website-leads/actions.ts).
--
-- WHY. The action runs under the Website Leads EDIT right, but writes public.clients, whose INSERT policy (20270116100800) now needs the Clients EDIT right. A Website Leads
-- editor who only views Clients must still be able to scaffold a client for a won lead, and ONLY that: a name-only row, no other clients column. The first answer was a
-- service-role insert guarded by app checks; a service-role write skips RLS, so the right had to be re-checked in TypeScript before every insert and a window stayed between that
-- check and the write, and the "matched an existing client" branch stamped the inquiry with no fresh check at all. This function moves the whole step into ONE transaction:
--   1. READ COMMITTED is required (R8-B1), the stable advisory key K = hashtextextended('website_leads_edit_right', 0) is taken SHARED, the caller's own profile row is read
--      FOR SHARE, THEN the caller must be an active admin-tier user who may EDIT 'website-leads' (the SQL twin of canEditSection(access, 'website-leads') + the tier, same shape
--      as master_sheet_can_edit() / accessibility_form_can_edit()); otherwise 42501 and nothing is written. The lock, the locked read and the check are separate statements on
--      purpose: under READ COMMITTED each takes a fresh snapshot after the wait before it, so a revocation that commits while this call waits is seen (R6-B2). A write to
--      admin_section_restrictions takes K EXCLUSIVE first, whoever holds the classification at that moment (R7-B1; statement trigger below, same migration). A write to the
--      profile (roles / status / classification / delete) takes NO K: it holds the profile row lock, which the FOR SHARE waits on and then re-reads (R8-B2: a K on profile
--      writers deadlocked with writers that lock a profile row first, e.g. reclassify_employee);
--   2. the inquiry row is locked (FOR UPDATE) and must be won, not converted to a detachment, not yet scaffolded and carry a JSON-object meta; otherwise 'website_lead_not_open';
--   3. the name is bound to the locked inquiry's company (R6-B1): normalize_client_name(name) must equal normalize_client_name(company) and not be empty, else
--      'website_lead_name_mismatch'. p_client_id given: it must be an existing client whose normalized name is that company, and the inquiry is stamped with it (matched).
--      Otherwise the company is serialised by a transaction advisory lock on its normalized name (R6-B3), an existing client with that normalized name is linked instead of
--      inserting a second one, and only when none exists a client is inserted with ONLY name = btrim(the locked inquiry's company) (R7-B2: p_name only has to normalize to it, it is never stored), refusing the two names the SP inspection forms reserve
--      ('website_lead_reserved_name', same rule as trg_clients_reserved_sp_names / isReservedSpClientName);
--   4. meta.client_scaffold is stamped (same shape as markClientScaffolded in lib/website-leads/conversion.ts) and the client id is returned.
-- A definer function bypasses RLS, so step 1 as the first statement is the only gate. Errors are fixed codes (no payload text is echoed): 42501 not allowed;
-- website_lead_bad_args; website_lead_not_open; website_lead_client_missing; website_lead_name_mismatch; website_lead_reserved_name (all P0001).
--
-- LOCK ORDER (no cycle): K (RPC: shared; restriction writers: exclusive) -> caller's profile row (RPC: share) -> inquiry row -> advisory company key -> clients. A restriction
-- writer's trigger is a STATEMENT trigger, so K is taken before the statement locks any row. No profile writer takes K, the RPC takes no restrictions row lock, and no writer
-- takes an inquiry row, the company key or a clients row; a profile writer that already holds its row never waits on K, so it cannot close a cycle with the RPC.
--
-- normalize_client_name() is the SQL twin of normalizeClientName (lib/website-leads/client-match.ts): the parity list lib/website-leads/__fixtures__/client-name-parity.json
-- runs through both (client-match.test.ts, supabase/tests/rls_clients_edit_right.test.sql).
--
-- Applied BEFORE the merge on the owner's go: on its own it changes nothing (nothing calls it until the new code deploys), and the clients policies migration
-- (20270116100800, apply-after-deploy) depends on it only through the code that calls it.
--
-- ROLLBACK:
--   drop function if exists public.website_leads_scaffold_client(uuid, uuid, text);
--   drop trigger if exists trg_admin_section_restrictions_lock_edit_right on public.admin_section_restrictions;
--   drop function if exists public.website_leads_lock_edit_right();
--   drop function if exists public.normalize_client_name(text);

-- SQL twin of normalizeClientName: strip accents (NFD, drop U+0300..U+036F), lowercase, non [a-z0-9] runs -> space, drop whole-word legal-entity suffixes, collapse, trim.
-- The combining-mark class is built from chr() so the file holds no literal backslash-u escape.
CREATE OR REPLACE FUNCTION public.normalize_client_name(p_raw text)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = ''
AS $fn$
  SELECT btrim(regexp_replace(
    regexp_replace(
      regexp_replace(
        lower(regexp_replace(normalize(coalesce(p_raw, ''), NFD), '[' || chr(768) || '-' || chr(879) || ']', '', 'g')),
        '[^a-z0-9]+', ' ', 'g'),
      '\y(inc|incorporated|corp|corporation|co|company|ltd|limited|llc)\y', ' ', 'g'),
    '\s+', ' ', 'g'))
$fn$;
COMMENT ON FUNCTION public.normalize_client_name(text) IS
  'SQL twin of normalizeClientName (lib/website-leads/client-match.ts); parity list lib/website-leads/__fixtures__/client-name-parity.json.';
REVOKE ALL ON FUNCTION public.normalize_client_name(text) FROM PUBLIC, anon, authenticated;

-- A write that adds a Website Leads restriction takes the advisory key K = hashtextextended('website_leads_edit_right', 0) EXCLUSIVELY until its transaction ends; the
-- scaffold RPC holds it SHARED from before its check to its commit, so the two serialise either way round (R7-B1). K is independent of who holds a classification, so a profile
-- that is given a classification while a restriction write is pending cannot slip outside the lock. Profile writers take no K (R8-B2): the RPC waits on their row lock instead.
-- Statement trigger, so K is taken before the statement locks any row. A restriction DELETE only grants the right and takes nothing. SECURITY DEFINER with a pinned search_path
-- like the other lock helpers here.
CREATE OR REPLACE FUNCTION public.website_leads_lock_edit_right()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('website_leads_edit_right', 0));
  RETURN NULL;
END
$fn$;
REVOKE ALL ON FUNCTION public.website_leads_lock_edit_right() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_admin_section_restrictions_lock_edit_right ON public.admin_section_restrictions;
CREATE TRIGGER trg_admin_section_restrictions_lock_edit_right
  BEFORE INSERT OR UPDATE ON public.admin_section_restrictions
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.website_leads_lock_edit_right();

-- admin-tier-ok: website_leads_scaffold_client — the admin tier is checked through has_admin_tier_role(); the super_admin / department_manager literals mirror canEditSection's classification bypass, they are not the tier test.
CREATE OR REPLACE FUNCTION public.website_leads_scaffold_client(
  p_inquiry_id uuid,
  p_client_id  uuid DEFAULT NULL,
  p_name       text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_uid     uuid := (SELECT auth.uid());
  v_ok      boolean;
  v_pactive boolean;
  v_proles  text[];
  v_pcls    text[];
  v_status  text;
  v_meta    jsonb;
  v_client  uuid;
  v_name    text := nullif(btrim(p_name), '');
  v_company text;
  v_norm    text;
  v_linked  boolean := p_client_id IS NOT NULL;
  v_found   text;
BEGIN
  -- R8-B1: the waits below only refresh the snapshot under READ COMMITTED (same fail-closed guard as enforce_super_admin_floor); PostgREST and the app run READ COMMITTED.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'website_leads_scaffold_client must run under READ COMMITTED'
      USING ERRCODE = 'check_violation',
      DETAIL = 'The edit-right check waits on a lock and needs a fresh snapshot after it, which REPEATABLE READ and SERIALIZABLE do not give.';
  END IF;
  -- R6-B2 / R7-B1: take the edit-right key first (a restriction writer holds it exclusively); each statement below reads what a waited-for revocation committed.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('website_leads_edit_right', 0));
  -- R8-B2: the caller's own profile row, FOR SHARE: a concurrent roles / status / classification write holds the row, this waits for it and re-reads the committed row.
  SELECT p.status = 'active', p.roles, p.admin_classifications INTO v_pactive, v_proles, v_pcls
    FROM public.profiles p
   WHERE p.id = v_uid
     FOR SHARE;
  SELECT coalesce(
    v_pactive
    AND public.has_admin_tier_role(v_proles)
    AND (
      v_proles && ARRAY['super_admin', 'department_manager']::text[]
      OR EXISTS (
        SELECT 1 FROM unnest(v_pcls) AS cls(c)
         WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                            WHERE r.classification = cls.c AND r.section_key = 'website-leads' AND r.restricted_action IN ('all', 'write'))
      )
    ), false) INTO v_ok;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;

  -- exactly one of: an existing client to link, or a name to create
  IF p_inquiry_id IS NULL OR (p_client_id IS NULL) = (v_name IS NULL) THEN
    RAISE EXCEPTION 'website_lead_bad_args' USING ERRCODE = 'P0001';
  END IF;

  SELECT i.status, i.meta, i.company INTO v_status, v_meta, v_company
    FROM public.website_inquiries i
   WHERE i.id = p_inquiry_id
     FOR UPDATE;
  -- isInquiryConverted: the 'converted' key is present and not JSON null; isClientScaffolded: client_scaffold.client_id is a non-empty string
  -- R6-B4: a non-object meta (e.g. []) cannot hold the stamp, so a "successful" scaffold would stay repeatable
  IF NOT FOUND
     OR v_status IS DISTINCT FROM 'won'
     OR jsonb_typeof(v_meta) IS DISTINCT FROM 'object'
     OR coalesce(jsonb_typeof(v_meta -> 'converted'), 'null') <> 'null'
     OR (jsonb_typeof(v_meta #> '{client_scaffold,client_id}') = 'string' AND (v_meta #>> '{client_scaffold,client_id}') <> '') THEN
    RAISE EXCEPTION 'website_lead_not_open' USING ERRCODE = 'P0001';
  END IF;

  -- R6-B1: the locked inquiry's own company decides which client this lead may create or link
  v_norm := public.normalize_client_name(v_company);

  IF p_client_id IS NOT NULL THEN
    SELECT c.id, c.name INTO v_client, v_name
      FROM public.clients c
     WHERE c.id = p_client_id
       FOR KEY SHARE;
    IF v_client IS NULL THEN
      RAISE EXCEPTION 'website_lead_client_missing' USING ERRCODE = 'P0001';
    END IF;
    IF v_norm = '' OR public.normalize_client_name(v_name) <> v_norm THEN
      RAISE EXCEPTION 'website_lead_name_mismatch' USING ERRCODE = 'P0001';
    END IF;
  ELSE
    IF v_norm = '' OR public.normalize_client_name(v_name) <> v_norm THEN
      RAISE EXCEPTION 'website_lead_name_mismatch' USING ERRCODE = 'P0001';
    END IF;
    -- R7-B2: normalizing equal is only the match test; what a new client is called is the locked inquiry's own company, never the caller's text.
    v_name := btrim(v_company);
    -- R6-B3: two leads of one company serialise here; the second finds the first one's committed client and links it instead of inserting a twin.
    PERFORM pg_advisory_xact_lock(hashtextextended('website_leads_scaffold_client:' || v_norm, 0));
    SELECT c.id, c.name INTO v_client, v_found
      FROM public.clients c
     WHERE public.normalize_client_name(c.name) = v_norm
     ORDER BY c.id
     LIMIT 1
       FOR KEY SHARE;
    IF v_client IS NOT NULL THEN
      v_linked := true;
      v_name := v_found;
    ELSE
      IF v_name IN ('McDonalds', 'Planet Sports') THEN
        RAISE EXCEPTION 'website_lead_reserved_name' USING ERRCODE = 'P0001';
      END IF;
      INSERT INTO public.clients (name) VALUES (v_name) RETURNING id INTO v_client;
    END IF;
  END IF;

  UPDATE public.website_inquiries i
     SET meta = v_meta || jsonb_build_object('client_scaffold', jsonb_build_object(
           'client_id', v_client,
           'client_name', v_name,
           'matched', v_linked,
           'at', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
           'by', v_uid))
   WHERE i.id = p_inquiry_id;

  RETURN v_client;
END
$fn$;
COMMENT ON FUNCTION public.website_leads_scaffold_client(uuid, uuid, text) IS
  'Client scaffold for a won website lead: Website Leads edit right (gate, serialised with revocations through one advisory key), inquiry lock + won/unscaffolded/object-meta check, name bound to the inquiry company, link an existing client (or the one with the same normalized name, under a per-company advisory lock) or insert a name-only one named exactly the trimmed company, stamp meta.client_scaffold, return the client id. One transaction; the only way a Website Leads editor without the Clients edit right creates a client.';

REVOKE ALL ON FUNCTION public.website_leads_scaffold_client(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.website_leads_scaffold_client(uuid, uuid, text) TO authenticated;

DO $post$
DECLARE
  v_problems text[] := '{}';
  v_oid regprocedure := to_regprocedure('public.website_leads_scaffold_client(uuid,uuid,text)');
BEGIN
  IF v_oid IS NULL THEN
    RAISE EXCEPTION 'website_leads_scaffold_client postcondition failed: the function is missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_oid AND p.prosecdef AND p.proconfig @> ARRAY['search_path=""']) THEN
    v_problems := v_problems || 'not SECURITY DEFINER with search_path pinned to empty'::text;
  END IF;
  IF has_function_privilege('anon', v_oid, 'EXECUTE') THEN v_problems := v_problems || 'anon can execute it'::text; END IF;
  IF NOT has_function_privilege('authenticated', v_oid, 'EXECUTE') THEN v_problems := v_problems || 'authenticated cannot execute it'::text; END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid = v_oid AND a.grantee = 0) THEN
    v_problems := v_problems || 'PUBLIC can execute it'::text;
  END IF;
  IF to_regprocedure('public.normalize_client_name(text)') IS NULL THEN
    v_problems := v_problems || 'normalize_client_name is missing'::text;
  ELSE
    IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'public.normalize_client_name(text)'::regprocedure AND p.provolatile = 'i') THEN
      v_problems := v_problems || 'normalize_client_name is not IMMUTABLE'::text;
    END IF;
    IF has_function_privilege('anon', 'public.normalize_client_name(text)'::regprocedure, 'EXECUTE')
       OR has_function_privilege('authenticated', 'public.normalize_client_name(text)'::regprocedure, 'EXECUTE') THEN
      v_problems := v_problems || 'a session role can execute normalize_client_name'::text;
    END IF;
  END IF;
  IF to_regprocedure('public.website_leads_lock_edit_right()') IS NULL THEN
    v_problems := v_problems || 'the edit-right lock function is missing'::text;
  ELSE
    IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'public.website_leads_lock_edit_right()'::regprocedure AND p.prosecdef AND p.proconfig @> ARRAY['search_path=""']) THEN
      v_problems := v_problems || 'the edit-right lock function is not SECURITY DEFINER with search_path pinned to empty'::text;
    END IF;
    IF has_function_privilege('anon', 'public.website_leads_lock_edit_right()'::regprocedure, 'EXECUTE')
       OR has_function_privilege('authenticated', 'public.website_leads_lock_edit_right()'::regprocedure, 'EXECUTE') THEN
      v_problems := v_problems || 'a session role can execute the edit-right lock function'::text;
    END IF;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.admin_section_restrictions'::regclass
                    AND t.tgname = 'trg_admin_section_restrictions_lock_edit_right' AND NOT t.tgisinternal AND t.tgenabled = 'O') THEN
    v_problems := v_problems || 'the restriction edit-right lock trigger is missing or disabled'::text;
  END IF;
  -- R8-B2: profile writers must NOT take K (a K there deadlocks with writers that lock a profile row first)
  IF EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.profiles'::regclass
                AND t.tgname = 'trg_profiles_lock_edit_right' AND NOT t.tgisinternal) THEN
    v_problems := v_problems || 'a profiles edit-right lock trigger exists (profile writers must not take the edit-right key)'::text;
  END IF;
  IF cardinality(v_problems) > 0 THEN
    RAISE EXCEPTION 'website_leads_scaffold_client postcondition failed: %', array_to_string(v_problems, '; ');
  END IF;
END
$post$;
