-- Migration C (store-group extras, PR 3). Additive and inert: nothing reads the new
-- columns or function until the PR 3 code ships.
--
-- DMC snapshot (extras E8 + E9, decision D5). A DMC is frozen at generation:
--   render_props — the exact chart data the PDF was rendered from ({v:1, props}).
--     Signing and the client bundle render from it instead of re-reading live DTR.
--   group_label  — the "Group No." value printed, e.g. '22 (Iloilo)'; '' = ungrouped.
-- NULL on rows generated before this migration: those keep rendering live.
-- Table-level grants already cover new columns (see 20260828100000_dmc_drift_columns.sql);
-- both columns sit under the same RLS as the row (admin all; active admin/supervisor select),
-- the same audience that already reads the identical data in dmc_line_items.
ALTER TABLE public.dmc_documents ADD COLUMN IF NOT EXISTS group_label  text;
ALTER TABLE public.dmc_documents ADD COLUMN IF NOT EXISTS render_props jsonb;
COMMENT ON COLUMN public.dmc_documents.group_label IS
  'Group No. value printed at generation (store groups D5). NULL = legacy row → render the live label. On beyond_12h rows: the parent''s label, metadata only.';
COMMENT ON COLUMN public.dmc_documents.render_props IS
  'Chart data the PDF was rendered from ({v, props}); signing + bundle render from it (store groups E9). NULL = legacy row → live render.';

-- ── SA keys per detachment (extra E6, decision D6) ───────────────────
-- Canonical SA key per detachment, for any set of detachments. Unlike load_store_groups it is
-- keyed by detachment, not client, so stores with no client keep their SA. SECURITY INVOKER:
-- RLS applies, so a caller gets keys only for detachments it can already read.
CREATE OR REPLACE FUNCTION public.store_group_sa_keys(p_detachment_ids uuid[])
RETURNS TABLE (detachment_id uuid, sa_key text, sa_name_raw text)
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  SELECT d.id, public.store_group_sa_key(d.id), d.sa_name_raw
  FROM public.detachments d
  WHERE d.id = ANY (p_detachment_ids)
  ORDER BY d.id
$$;
REVOKE ALL ON FUNCTION public.store_group_sa_keys(uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.store_group_sa_keys(uuid[]) TO authenticated, service_role;
