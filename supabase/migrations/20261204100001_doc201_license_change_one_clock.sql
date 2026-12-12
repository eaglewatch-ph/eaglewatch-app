-- doc201_license_changes: changed_at and recorded_at of a trigger row come from ONE clock read (#2134).
--
-- WHAT. Replaces public.employees_record_license_change() (the AFTER INSERT OR UPDATE OF license_expiry_date recorder of
-- 20261115100000) with the same body, except that it reads clock_timestamp() ONCE into a local variable and writes that value into both
-- changed_at and recorded_at. Nothing else changes: same RETURNS trigger, plpgsql, SECURITY DEFINER, SET search_path = public, the same
-- label logic and the same RETURN NULL paths.
--
-- WHY. Both columns default to clock_timestamp(), and the recorder inserted without naming either, so each row got two separate clock
-- reads that can differ by a microsecond. The column comment (20261115100000) promises changed_at = recorded_at for trigger rows, and
-- pgTAP doc201_license_changes.test.sql (W2) flaked in CI on exactly that. The table, its column defaults, the trigger definition and
-- every existing row are left alone (no backfill: rows already written keep the values they have; the copied ledger rows differ on
-- purpose).
--
-- SAFETY. A pure function replacement: no table, trigger, data or ACL change, safe to re-run. CREATE OR REPLACE keeps the owner, the
-- grants and the SET clauses only if restated, so the SET and the REVOKE are restated below (hard rule h28 / h33); the live body of the
-- function matched 20261115100000 byte for byte when this file was written (nothing else redefines it).
-- BACKOUT: CREATE OR REPLACE the function again from 20261115100000 (the two-clock body).
--
-- STAMP. Written as 20261204100000 and applied to production under that name on 2026-11-16 (owner go, PR #2191); renumbered to
-- 20261204100001 because 20261204100000_ai_grammar_key_slot_order.sql landed on main with the same version. The statements below are
-- unchanged, so the function COMMENT still names 20261204100000, exactly as it reads on production.

CREATE OR REPLACE FUNCTION public.employees_record_license_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_label text := current_setting('doc201.license_writer', true);
  v_now   timestamptz;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.license_expiry_date IS NULL THEN
      RETURN NULL;
    END IF;
  ELSIF NEW.license_expiry_date IS NOT DISTINCT FROM OLD.license_expiry_date THEN
    RETURN NULL;   -- the column list fired on an assignment that changed no date
  END IF;

  -- ONE clock read for the pair: the two column defaults are two reads that can straddle a microsecond (#2134).
  v_now := clock_timestamp();

  INSERT INTO public.doc201_license_changes (employee_id, old_expiry, new_expiry, old_generation, new_generation, writer, changed_at, recorded_at)
  VALUES (NEW.id,
          CASE WHEN TG_OP = 'UPDATE' THEN OLD.license_expiry_date END,
          NEW.license_expiry_date,
          CASE WHEN TG_OP = 'UPDATE' THEN OLD.license_generation END,
          NEW.license_generation,
          CASE WHEN v_label IN ('apply_renewal', 'manual_record_write', 'manual_license_write', 'import') THEN v_label ELSE 'other' END,
          v_now,
          v_now);
  RETURN NULL;
END;
$$;

COMMENT ON FUNCTION public.employees_record_license_change() IS
  'AFTER INSERT OR UPDATE OF license_expiry_date on employees (20261115100000, one clock read 20261204100000). Logs one doc201_license_changes row per licence date transition (INSERT with a date, or UPDATE that changes it, clearing included); changed_at and recorded_at carry the same clock_timestamp() value. writer = the label doc201.license_writer set by the four licence writers around their licence UPDATE, else other.';
REVOKE ALL ON FUNCTION public.employees_record_license_change() FROM PUBLIC, anon, authenticated;
