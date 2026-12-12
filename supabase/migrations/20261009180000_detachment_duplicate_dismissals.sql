-- 20261009180000_detachment_duplicate_dismissals.sql
-- "Not a duplicate" ledger for the Possible duplicate stores anomaly card
-- (docs/superpowers/specs/2026-10-08-dup-store-anomaly-design.md).
-- One row per reviewed same-client look-alike pair, ids in canonical order.
-- The app hides a pair only while BOTH current names equal name_a / name_b, so
-- a rename re-surfaces it. Additive and inert until the app ships.
--
-- Sessions may only READ (active admins). Every write goes through the
-- service role from the dismiss/undo server actions, AFTER their Clients-edit
-- gate: that restriction lives in TypeScript (lib/admin-rbac/access.ts) and
-- cannot be expressed here, and is_admin() checks only the role — a write
-- policy would let a Clients-restricted admin hide anomalies through PostgREST.

CREATE TABLE IF NOT EXISTS public.detachment_duplicate_dismissals (
  detachment_a_id uuid NOT NULL REFERENCES public.detachments(id) ON DELETE CASCADE,
  detachment_b_id uuid NOT NULL REFERENCES public.detachments(id) ON DELETE CASCADE,
  name_a          text NOT NULL,
  name_b          text NOT NULL,
  note            text,
  dismissed_by    uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  dismissed_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (detachment_a_id, detachment_b_id),
  CONSTRAINT detachment_duplicate_dismissals_ordered CHECK (detachment_a_id < detachment_b_id),
  CONSTRAINT detachment_duplicate_dismissals_note_len CHECK (note IS NULL OR char_length(note) <= 500)
);

-- The PK covers lookups/cascades on detachment_a_id; this one covers detachment_b_id.
CREATE INDEX IF NOT EXISTS detachment_duplicate_dismissals_b_idx
  ON public.detachment_duplicate_dismissals (detachment_b_id);

ALTER TABLE public.detachment_duplicate_dismissals ENABLE ROW LEVEL SECURITY;

-- BEGIN POLICIES
DROP POLICY IF EXISTS "dup_dismissals: admin read" ON public.detachment_duplicate_dismissals;
CREATE POLICY "dup_dismissals: admin read" ON public.detachment_duplicate_dismissals
  FOR SELECT TO authenticated
  USING ((SELECT is_active_user()) AND (SELECT is_admin()));
-- END POLICIES

GRANT SELECT ON public.detachment_duplicate_dismissals TO authenticated;
GRANT ALL ON public.detachment_duplicate_dismissals TO service_role;

-- Atomic dismiss. Locks both store rows (FOR SHARE: a concurrent rename or
-- terminate either finishes first and is seen, or waits for us), re-checks the
-- snapshot the caller validated (names, both active, same client) and refuses a
-- stale one with 'stale_snapshot' — so a request that read old names can never
-- overwrite a newer review. Then one upsert: a row that already matches the
-- current names is kept untouched (first review wins: its note and attribution
-- survive a concurrent second click); a stale-names row is refreshed. Returns
-- the row only when this call wrote it, so the caller audits only real writes.
-- (The name/geo matcher itself is not re-run here; the caller ran it on the
-- same names this function now pins.)
CREATE OR REPLACE FUNCTION public.dismiss_duplicate_pair(
  p_a uuid, p_b uuid, p_name_a text, p_name_b text, p_note text, p_by uuid)
RETURNS SETOF public.detachment_duplicate_dismissals
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $fn$
DECLARE
  v_matched int;
BEGIN
  PERFORM 1 FROM public.detachments WHERE id IN (p_a, p_b) ORDER BY id FOR SHARE;

  SELECT count(*) INTO v_matched
  FROM public.detachments
  WHERE ((id = p_a AND name = p_name_a) OR (id = p_b AND name = p_name_b))
    -- Active statuses: keep in step with DETACHMENT_ACTIVE_STATUSES (lib/detachment-statuses.ts).
    AND status IN ('operational', 'single_post')
    AND client_id IS NOT NULL
    AND client_id = (SELECT client_id FROM public.detachments WHERE id = p_a);
  IF v_matched <> 2 THEN
    RAISE EXCEPTION 'stale_snapshot: a store was renamed or changed since the page loaded';
  END IF;

  RETURN QUERY
  INSERT INTO public.detachment_duplicate_dismissals AS d
    (detachment_a_id, detachment_b_id, name_a, name_b, note, dismissed_by, dismissed_at)
  VALUES (p_a, p_b, p_name_a, p_name_b, p_note, p_by, now())
  ON CONFLICT (detachment_a_id, detachment_b_id) DO UPDATE
    SET name_a = excluded.name_a, name_b = excluded.name_b, note = excluded.note,
        dismissed_by = excluded.dismissed_by, dismissed_at = excluded.dismissed_at
    WHERE (d.name_a, d.name_b) IS DISTINCT FROM (excluded.name_a, excluded.name_b)
  RETURNING d.*;
END
$fn$;

REVOKE ALL ON FUNCTION public.dismiss_duplicate_pair(uuid, uuid, text, text, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dismiss_duplicate_pair(uuid, uuid, text, text, text, uuid) TO service_role;
