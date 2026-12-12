-- 20261006210000_render_followups_constraints.sql
-- Render follow-ups (PR D) — PART 2, CONSTRAINTS. Applied to prod AFTER the PR merges AND the
-- Production deploy is live (owner OK). Run the pre-check below first; it must return 0 rows.
--
-- Pre-check (read-only, execute_sql immediately before apply):
--   SELECT file_path, count(*) FROM public.doc201_renewal_submissions GROUP BY 1 HAVING count(*) > 1;
--   (2026-10-06 baseline: 0 duplicates over 211 rows.)
-- If it returns rows: DO NOT APPLY and do not clean anything up — report the rows to the owner. Without
-- this index two rows CAN share a path (a same-path race, as today); since PR D's Task 7 a withdraw no
-- longer deletes a scan another row (or an approved document record) still points at, so a shared path
-- costs storage, not a lost scan. It is still a defect to resolve with the owner.

-- (b) Re-run the Part 1 backfill: the code deployed between Part 1 and this release inserted
-- placeholders without a key. Idempotent — only keys a name no row holds yet. A row that was EVER keyed
-- (placeholder_name_key set — e.g. a retired placeholder, whose open key is NULL on purpose) is never
-- given the open key back by a migration: same rule as the claim RPC's adoption step.
WITH ranked AS (
  SELECT id, detachment_id,
         lower(btrim(regexp_replace(full_name, '[ \t\n\r\f\v' || chr(160) || ']+', ' ', 'g'))) AS k,
         row_number() OVER (
           PARTITION BY detachment_id, lower(btrim(regexp_replace(full_name, '[ \t\n\r\f\v' || chr(160) || ']+', ' ', 'g')))
           ORDER BY created_at DESC, id ASC) AS rn
    FROM public.employees
   WHERE is_placeholder AND guard_code IS NULL AND employee_type = 'guard'
     AND detachment_id IS NOT NULL AND full_name IS NOT NULL
     AND placeholder_name_key IS NULL
)
UPDATE public.employees e
   SET placeholder_open_key = r.k
  FROM ranked r
 WHERE e.id = r.id AND r.rn = 1 AND r.k <> ''
   AND e.placeholder_open_key IS NULL
   AND NOT EXISTS (SELECT 1 FROM public.employees h
                    WHERE h.detachment_id = r.detachment_id AND h.placeholder_open_key = r.k);

-- Must stay AFTER the open-key UPDATE above (that one keys only rows whose name key is still NULL).
UPDATE public.employees
   SET placeholder_name_key = lower(btrim(regexp_replace(full_name, '[ \t\n\r\f\v' || chr(160) || ']+', ' ', 'g')))
 WHERE is_placeholder AND guard_code IS NULL AND employee_type = 'guard'
   AND full_name IS NOT NULL AND placeholder_name_key IS NULL;

-- (e) ALL statuses: one scan, one submission row. Without it a same-path race can leave two rows on
-- one path (the sweeper keeps the scan while any live row references it, so it costs storage, not a
-- lost scan); with it the race is refused and Task 7's 23505 handling keeps the scan.
CREATE UNIQUE INDEX IF NOT EXISTS uq_drs_file_path
  ON public.doc201_renewal_submissions (file_path);

-- (f) The old overload stays granted and callable (no rev check) until dropped.
DROP FUNCTION IF EXISTS public.replace_inspection_round_windows(uuid, text, jsonb);
