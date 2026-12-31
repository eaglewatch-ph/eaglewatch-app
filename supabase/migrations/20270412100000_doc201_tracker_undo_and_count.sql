-- 201 files: a light count for the To check tab label (#667), and an undone receipt stays undone when the tracker sheet's date
-- moves the paper to a new version (#749).
--
-- WHAT. (1) doc201_sheet_checks_open_count: how many open lines the To check list shows, without loading it. (2)
-- doc201_sheet_date_apply and doc201_sheet_check_accept, replaced: besides a current 'received' receipt, a current 'cleared'
-- one (a receipt that was undone) is carried to the new record version, so the next upload does not mark the paper again.
--
-- ROLLOUT. Needs 20270409100000 live first. Safe on either side of the code: until it is live the tab label shows no number.
--
-- PRE-CHECK (read-only). to_regprocedure of public.doc201_sheet_checks_open_count(text[]) is null; to_regprocedure of
--   public.doc201_sheet_date_apply(uuid,text,uuid,date,date,integer[],uuid,uuid,bigint) and of
--   public.doc201_sheet_check_accept(bigint,uuid,date,uuid) is not null.
-- EFFECT (read-only). The three functions are SECURITY DEFINER, search_path=public, EXECUTE for service_role only;
--   pg_get_functiondef of the two replaced ones reads v_receipt.action IN ('received', 'cleared').
-- BACKOUT (roll the code back first). DROP FUNCTION public.doc201_sheet_checks_open_count(text[]); run again the CREATE OR
--   REPLACE of doc201_sheet_date_apply from 20270409100000 and of doc201_sheet_check_accept from 20270326100000. Carried
--   'cleared' rows stay (the ledger is append-only).

-- The open lines loadSheetChecks lists, by the same rules. p_left_statuses = EMPLOYEE_INACTIVE_STATUSES. The listed reasons
-- are exactly the CHECK on the table's reason, so none is filtered here.
CREATE OR REPLACE FUNCTION public.doc201_sheet_checks_open_count(p_left_statuses text[])
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT count(*)::integer
    FROM public.doc201_sheet_checks c
    JOIN public.employees e ON e.id = c.employee_id
    LEFT JOIN public.employee_document_records r ON r.employee_id = c.employee_id AND r.document_type_id = c.document_type_id
   WHERE c.closed_at IS NULL
     AND (e.status = ANY (p_left_statuses)) IS NOT TRUE
     -- settled (isSettled): the app now holds the sheet's date
     AND (c.reason = 'expiry_differs' AND c.sheet_expiry = r.expiry_date) IS NOT TRUE
$$;

REVOKE ALL ON FUNCTION public.doc201_sheet_checks_open_count(text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc201_sheet_checks_open_count(text[]) TO service_role;

COMMENT ON FUNCTION public.doc201_sheet_checks_open_count(text[]) IS
  'The number on the To check tab (#667): open lines of doc201_sheet_checks whose guard exists and has none of p_left_statuses, less the expiry_differs ones the app now agrees with. Service role only.';
