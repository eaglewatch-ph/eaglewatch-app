-- 20261009140000_placeholder_keys.sql
-- PR F (placeholder-keys): (F1) keep the DMC placeholder name keys right when a placeholder is promoted, renamed or moved;
-- (F2) a renewal-sweep backlog count. ADDITIVE and safe with the code deployed from PR D.
-- Spec: docs/superpowers/specs/2026-10-08-error-text-and-inbox-design.md (PR F) · Plan: docs/superpowers/plans/2026-10-08-placeholder-keys.md
-- Applied to prod BEFORE the PR merges (owner OK). Rollback: DROP TRIGGER trg_employees_zz_placeholder_keys ON public.employees;

-- DROP/CREATE TRIGGER take ACCESS EXCLUSIVE on public.employees: give up after 5 s rather than queue every reader behind a long reseed chunk; retry off-peak.
SET LOCAL lock_timeout = '5s';

-- ── F2: renewal-sweep backlog ─────────────────────────────────────────────────────────────────
-- The shared predicate runs once per renewals/ object. doc201_renewal_submissions already has uq_drs_file_path
-- (20261006210000); employee_document_records had no file_path index, so every call would scan the whole table.
CREATE INDEX IF NOT EXISTS employee_document_records_file_path_idx ON public.employee_document_records (file_path);   -- @edr-index
-- ONE definition of "nothing references this renewals/ scan", shared by the sweeper and the backlog count so the
-- two can never drift. A submission references the path unless it is withdrawn AND last touched before the
-- cutoff (a withdraw no longer deletes its scan; the sweep does, once no live row can need it); an approved copy
-- in employee_document_records always references it. INVOKER on purpose: it reads two public tables only and is
-- called either from the DEFINER functions below (which run as the owner) or directly by service_role.
CREATE OR REPLACE FUNCTION public._renewal_scan_unreferenced(p_name text, p_withdrawn_cutoff timestamptz)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
  SELECT NOT EXISTS (SELECT 1 FROM public.doc201_renewal_submissions s
                      WHERE s.file_path = p_name
                        AND NOT (s.status = 'withdrawn' AND s.updated_at < p_withdrawn_cutoff))
     AND NOT EXISTS (SELECT 1 FROM public.employee_document_records r WHERE r.file_path = p_name);   -- @pred-records
$$;
REVOKE ALL ON FUNCTION public._renewal_scan_unreferenced(text, timestamptz) FROM PUBLIC, anon, authenticated;   -- @revoke-pred
GRANT  EXECUTE ON FUNCTION public._renewal_scan_unreferenced(text, timestamptz) TO service_role;
COMMENT ON FUNCTION public._renewal_scan_unreferenced(text, timestamptz) IS
  'True iff no submission (except one withdrawn before p_withdrawn_cutoff) and no employee_document_records row references the path. Shared by get_orphan_renewal_scans and renewal_sweep_backlog. Service-role only.';

-- The sweeper, refactored onto the shared predicate. Behaviour is unchanged (the 48h floor is enforced here, not
-- trusted from the caller); every SET is restated because CREATE OR REPLACE replaces the whole proconfig.
CREATE OR REPLACE FUNCTION public.get_orphan_renewal_scans(older_than_hours int DEFAULT 48, limit_n int DEFAULT 500)
RETURNS TABLE(name text, created_at timestamptz)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT o.name, o.created_at
    FROM storage.objects o
   WHERE o.bucket_id = 'employee-documents'
     AND o.name LIKE 'renewals/%'
     AND o.created_at < now() - make_interval(hours => greatest(coalesce(older_than_hours, 48), 48))
     -- referenced = any submission EXCEPT one withdrawn more than the threshold ago, or an approved copy
     AND public._renewal_scan_unreferenced(o.name, now() - make_interval(hours => greatest(coalesce(older_than_hours, 48), 48)))
   ORDER BY o.created_at, o.name
   LIMIT least(greatest(coalesce(limit_n, 500), 0), 1000);
$$;
REVOKE ALL ON FUNCTION public.get_orphan_renewal_scans(int, int) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.get_orphan_renewal_scans(int, int) TO service_role;
COMMENT ON FUNCTION public.get_orphan_renewal_scans(int, int) IS
  'Unreferenced renewal scans (employee-documents/renewals/) older than max(48h, arg). Service-role only; used by /api/cron/renewal-scan-sweep. Predicate: _renewal_scan_unreferenced.';

-- Backlog for Cron health. pending = every renewals/ object nothing references, with NO age floor and a withdrawn
-- row of ANY age not counting as a reference; due_now = what tonight's sweep would select (48h floors, uncapped);
-- oldest = the oldest pending object. Always exactly one row.
CREATE OR REPLACE FUNCTION public.renewal_sweep_backlog()
RETURNS TABLE(pending int, due_now int, oldest timestamptz)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT count(*)::int,
         (count(*) FILTER (WHERE o.created_at < now() - interval '48 hours'
                             AND public._renewal_scan_unreferenced(o.name, now() - interval '48 hours')))::int,
         min(o.created_at)
    FROM storage.objects o   -- @backlog-from
   WHERE o.bucket_id = 'employee-documents'
     AND o.name LIKE 'renewals/%'
     AND public._renewal_scan_unreferenced(o.name, 'infinity'::timestamptz);   -- @pending-cutoff
$$;
REVOKE ALL ON FUNCTION public.renewal_sweep_backlog() FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.renewal_sweep_backlog() TO service_role;
COMMENT ON FUNCTION public.renewal_sweep_backlog() IS
  'One row: pending (unreferenced renewals/ scans, no age floor), due_now (tonight''s sweep selection, 48h floors, uncapped), oldest (created_at of the oldest pending). Service-role only; read by lib/cron-health/read.ts.';

-- ── F1: keep the placeholder name keys right at the source ───────────────────────────────────
-- Only the claim RPC (dmc_claim_free_text_placeholder) writes placeholder_open_key / placeholder_name_key, and only
-- lazily. A promotion (guard_code / is_placeholder / employee_type / detachment cleared), a rename (HR edit, roster
-- reseed, name parts) or a detachment move must fix them AT THE SOURCE, using the claim RPC's own advisory lock (tried, never waited for: see the lock block below).
--   qualifies(r) = is_placeholder AND guard_code IS NULL AND employee_type = 'guard' AND detachment_id IS NOT NULL AND norm(full_name) <> ''
-- SECURITY DEFINER on purpose: the "does another row already hold this name?" lookup must see EVERY row whatever the
-- caller's RLS / column grants allow, or an HR save would set a key that is taken and fail on the unique index
-- (employees_placeholder_open_key_uniq). The function writes only NEW.
CREATE OR REPLACE FUNCTION public._employees_placeholder_keys()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER   -- @trg-definer
SET search_path = public, pg_temp
AS $$
DECLARE
  v_k     text;
  v_qual  boolean;
  v_taken boolean;
BEGIN
  -- Rule 1. Early exit: neither side is a placeholder, or OLD has no keys at all (a legacy keyless row: the claim RPC adopts those).
  IF NOT (coalesce(OLD.is_placeholder, false) OR coalesce(NEW.is_placeholder, false)) THEN RETURN NEW; END IF;
  IF OLD.placeholder_name_key IS NULL THEN RETURN NEW; END IF;

  v_k := lower(btrim(regexp_replace(coalesce(NEW.full_name, ''), '[ \t\n\r\f\v' || chr(160) || ']+', ' ', 'g')));   -- @norm
  v_qual := coalesce(NEW.is_placeholder AND NEW.guard_code IS NULL AND NEW.employee_type = 'guard'
                     AND NEW.detachment_id IS NOT NULL AND v_k <> '', false);

  -- Rule 2. No longer answers to a name (promoted, retyped, detached, blanked): give the open key back. The permanent name key stays.
  IF NOT v_qual THEN
    NEW.placeholder_open_key := NULL;   -- @promote
    RETURN NEW;
  END IF;

  -- Rule 4 (checked before rule 3, so an unchanged name and detachment never touches the lock): same normalized name in the same detachment, nothing to re-key.
  IF v_k = OLD.placeholder_name_key AND NEW.detachment_id = OLD.detachment_id THEN   -- @unchanged
    RETURN NEW;
  END IF;

  -- Rule 3. Renamed or moved: re-key under the claim RPC's exact lock for (the NEW detachment, the NEW name).
  --    NEVER WAIT for that lock. This function runs while the surrounding statement or transaction may already hold
  --    row locks (a bulk reseed, an HR edit), and the claim RPC takes the same advisory lock FIRST and then row-locks the
  --    name's holder: waiting here could complete a cycle (writer holds the holder row and waits for the advisory lock; the
  --    claim holds the advisory lock and waits for the row). So the lock is only TRIED. When somebody else holds it (a claim
  --    of this name in flight, or another transaction's uncommitted rename into it) this row gives up the OPEN key for now:
  --    the name key still moves, the UPDATE succeeds, there is never a second holder.
  --    The no-deadlock argument rests on one premise: the claim RPC is the only waiter on this key, it runs in its own transaction
  --    (called only through PostgREST rpc) and it takes the advisory lock before touching any row, so it holds no row lock while it waits.
  IF NOT pg_try_advisory_xact_lock(hashtextextended('dmc-placeholder:' || NEW.detachment_id::text || ':' || v_k, 0)) THEN   -- @lock
    NEW.placeholder_name_key := v_k;
    NEW.placeholder_open_key := NULL;
    RETURN NEW;
  END IF;
  v_taken := EXISTS (SELECT 1 FROM public.employees h WHERE h.detachment_id = NEW.detachment_id AND h.placeholder_open_key = v_k AND h.id <> NEW.id);   -- @holder-check
  NEW.placeholder_name_key := v_k;   -- @rename-name-key
  -- Only an OPEN row moves its open key; a RETIRED row (it has history) stays closed; a taken name leaves this row without the open key.
  IF OLD.placeholder_open_key IS NOT NULL AND NOT v_taken THEN   -- @retired-stays-closed
    NEW.placeholder_open_key := v_k;   -- @rename-open-key
  ELSE
    NEW.placeholder_open_key := NULL;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public._employees_placeholder_keys() FROM PUBLIC, anon, authenticated;   -- @revoke-trg

-- Name order = firing order: 'trg_employees_zz_…' sorts after trg_employees_sync_full_name, so it sees the FINAL full_name.
-- The key columns are deliberately NOT in the column list: the claim RPC's own key UPDATEs never fire this trigger.
DROP TRIGGER IF EXISTS trg_employees_zz_placeholder_keys ON public.employees;
CREATE TRIGGER trg_employees_zz_placeholder_keys
  BEFORE UPDATE OF full_name, first_name, middle_name, last_name, suffix, guard_code, is_placeholder, employee_type, detachment_id
  ON public.employees
  FOR EACH ROW EXECUTE FUNCTION public._employees_placeholder_keys();

-- ── postcondition (catalog only; accumulates, raises once) ───────────────────────────────────
DO $post$
DECLARE
  problems text[] := ARRAY[]::text[];
  r record;
  v_seen int := 0;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t
                  WHERE t.tgrelid = 'public.employees'::regclass AND t.tgname = 'trg_employees_zz_placeholder_keys'
                    AND NOT t.tgisinternal AND t.tgenabled = 'O'
                    AND (t.tgtype & 1) = 1 AND (t.tgtype & 2) = 2 AND (t.tgtype & 16) = 16
                    AND (t.tgtype & (4 | 8 | 32)) = 0) THEN
    problems := problems || format('trigger trg_employees_zz_placeholder_keys is missing, disabled, or not BEFORE UPDATE FOR EACH ROW only (INSERT, DELETE and TRUNCATE bits must be off)');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.employees'::regclass
                  AND t.tgname = 'trg_employees_sync_full_name' AND NOT t.tgisinternal) THEN
    problems := problems || format('trg_employees_sync_full_name is missing: the placeholder key trigger would read a stale full_name');
  END IF;
  FOR r IN
    SELECT p.proname, p.prosecdef, p.proconfig,
           coalesce((SELECT bool_or(a.grantee = 0) FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                      WHERE a.privilege_type = 'EXECUTE'), false) AS public_exec,
           has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec,
           has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec,
           has_function_privilege('service_role', p.oid, 'EXECUTE') AS svc_exec
      FROM pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace
       AND p.proname IN ('_employees_placeholder_keys', '_renewal_scan_unreferenced', 'renewal_sweep_backlog', 'get_orphan_renewal_scans')
  LOOP
    v_seen := v_seen + 1;
    IF r.public_exec OR r.anon_exec OR r.auth_exec THEN
      problems := problems || format('%s is executable by PUBLIC, anon or authenticated', r.proname);
    END IF;
    IF r.proname <> '_employees_placeholder_keys' AND NOT r.svc_exec THEN
      problems := problems || format('%s is not executable by service_role', r.proname);
    END IF;
    IF r.proname IN ('_employees_placeholder_keys', 'renewal_sweep_backlog', 'get_orphan_renewal_scans') AND NOT r.prosecdef THEN
      problems := problems || format('%s must be SECURITY DEFINER', r.proname);
    END IF;
    IF r.proconfig IS NULL OR NOT (r.proconfig::text[] @> ARRAY['search_path=public, pg_temp']) THEN
      problems := problems || format('%s does not pin search_path = public, pg_temp', r.proname);
    END IF;
  END LOOP;
  IF v_seen <> 4 THEN
    problems := problems || format('expected 4 functions in public, found %s', v_seen);
  END IF;
  -- Execution finds what CREATE does not (a sql/plpgsql body is resolved late): call every new function once.
  BEGIN
    PERFORM count(*) FROM public.renewal_sweep_backlog();
    PERFORM public._renewal_scan_unreferenced('renewals/__probe__', now());
    PERFORM count(*) FROM public.get_orphan_renewal_scans(48, 1);
  EXCEPTION WHEN OTHERS THEN
    problems := problems || format('a new function failed when called: %s', SQLERRM);
  END;
  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION E'placeholder_keys postcondition: % problem(s)\n  - %', cardinality(problems), array_to_string(problems, E'\n  - ');
  END IF;
END
$post$;
