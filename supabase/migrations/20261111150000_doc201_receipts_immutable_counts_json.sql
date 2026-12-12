-- 201 hard / soft copy follow-ups: (b) the receipts ledger becomes append-only IN THE DATABASE (issue #1764), and (c) a one-execution JSON
-- form of the per-detachment counts for the Overview card (issue #1765). New objects only; nothing existing is redefined.
--
-- (b) WHY. public.doc201_hard_copy_receipts (20261109150000, section 2) is an insert-only ledger of paper-copy facts, but only by convention:
-- service_role held GRANT ALL and the owner can UPDATE / DELETE / TRUNCATE freely, so a stray admin-client call or a hand-run statement could
-- rewrite a receipt that a guard's record, the promise outbox and the chase lists all trust. Two layers, either enough on its own:
--   1. Privileges: service_role keeps SELECT and INSERT ONLY (UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER and, where it exists, MAINTAIN are
--      revoked: REVOKE ALL then re-grant, so the statement runs on PG15 and PG17 alike). Session roles already held SELECT only (h32).
--   2. A BEFORE UPDATE OR DELETE row trigger and a BEFORE TRUNCATE statement trigger that refuse with 42501 'doc201_hard_copy_receipts is
--      append-only'. This one also binds the owner (postgres), which privileges cannot.
-- Writer proof: every writer in 20261109150100 only INSERTs (the two ON CONFLICT clauses on this table are DO NOTHING, which needs INSERT
-- alone), and the app reads the table through select() only (lib/doc201/promise-actions.ts, copy-history.ts, promise-mismatch.ts).
-- The only DELETEs of this table in the repo are test cleanups (supabase/tests/doc201_promises.test.sql, scripts/test_doc201_digest_race.sh);
-- they now disable trg_hcr_append_only_row explicitly first, which is exactly the route owner-run maintenance must take too:
--     ALTER TABLE public.doc201_hard_copy_receipts DISABLE TRIGGER trg_hcr_append_only_row;   -- ... repair ... then ENABLE TRIGGER again
--   (do all of it inside one transaction: BEGIN; DISABLE; repair; ENABLE; COMMIT; so a failed repair rolls the disable back)
-- (TRUNCATE likewise needs trg_hcr_append_only_truncate disabled, and the owner's own privileges, which this migration does not touch.)
--
-- (c) WHY. doc201_hard_copy_counts_by_detachment(p_today) returns one row per detachment x doc key x lane: 1,680 rows / 256 detachments on
-- prod, ~260 ms per execution. fetchAllRows pages it with LIMIT / OFFSET, so the whole projection re-ran once per 1,000 rows (2 executions per
-- render, each on its own snapshot). The JSON form below aggregates the same rows into ONE jsonb array in ONE execution on ONE snapshot; a
-- single jsonb value is not subject to the 1,000-row API cap. SECURITY INVOKER like its sibling (RLS applies to the caller); it carries the
-- sibling's SET options (h33) and grants.
--
-- DEPLOY. Owner go, then apply (dry run first). The app falls back to the paged table function when the JSON one is missing (PGRST202 /
-- 42883), so code may deploy before this migration. Apply is additive and instant (no table rewrite; the trigger takes a brief lock).
-- ROLLBACK: DROP TRIGGER trg_hcr_append_only_row / trg_hcr_append_only_truncate ON public.doc201_hard_copy_receipts; DROP FUNCTION
-- public.doc201_hcr_append_only(); GRANT UPDATE, DELETE, TRUNCATE ON public.doc201_hard_copy_receipts TO service_role;
-- DROP FUNCTION public.doc201_hard_copy_counts_by_detachment_json(date).

-- ---------------------------------------------------------------------------
-- (b) append-only guard
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_hcr_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  RAISE EXCEPTION 'doc201_hard_copy_receipts is append-only' USING ERRCODE = '42501';
END;
$$;

COMMENT ON FUNCTION public.doc201_hcr_append_only() IS
  'BEFORE UPDATE / DELETE (row) and BEFORE TRUNCATE (statement) trigger function of doc201_hard_copy_receipts (20261111150000, issue #1764): the ledger is append-only, a correction is a new row (cleared / re-received). Always raises 42501. Writes nothing (SECURITY INVOKER is fine). Owner maintenance disables the trigger explicitly.';
REVOKE ALL ON FUNCTION public.doc201_hcr_append_only() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_hcr_append_only_row ON public.doc201_hard_copy_receipts;
CREATE TRIGGER trg_hcr_append_only_row
  BEFORE UPDATE OR DELETE ON public.doc201_hard_copy_receipts
  FOR EACH ROW EXECUTE FUNCTION public.doc201_hcr_append_only();

DROP TRIGGER IF EXISTS trg_hcr_append_only_truncate ON public.doc201_hard_copy_receipts;
CREATE TRIGGER trg_hcr_append_only_truncate
  BEFORE TRUNCATE ON public.doc201_hard_copy_receipts
  FOR EACH STATEMENT EXECUTE FUNCTION public.doc201_hcr_append_only();

-- service_role: SELECT + INSERT only (was ALL). authenticated keeps its SELECT.
REVOKE ALL ON public.doc201_hard_copy_receipts FROM service_role;
GRANT SELECT, INSERT ON public.doc201_hard_copy_receipts TO service_role;

-- ---------------------------------------------------------------------------
-- (c) one-execution counts
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doc201_hard_copy_counts_by_detachment_json(p_today date)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT COALESCE(jsonb_agg(to_jsonb(t) ORDER BY t.detachment_id, t.doc_key, t.lane), '[]'::jsonb)
    FROM public.doc201_hard_copy_counts_by_detachment(p_today) t
$$;

COMMENT ON FUNCTION public.doc201_hard_copy_counts_by_detachment_json(date) IS
  'doc201_hard_copy_counts_by_detachment(p_today) as ONE jsonb array (detachment_id, doc_key, lane, hard_missing, promised, overdue, with_supervisor), ordered by (detachment_id, doc_key, lane): one execution on one snapshot, not subject to the 1,000-row API cap (20261111150000, issue #1765). SECURITY INVOKER: RLS applies to the caller, exactly as for the table function.';
REVOKE ALL ON FUNCTION public.doc201_hard_copy_counts_by_detachment_json(date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc201_hard_copy_counts_by_detachment_json(date) TO authenticated, service_role;
