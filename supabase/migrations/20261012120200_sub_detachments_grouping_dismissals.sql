-- 20261012120200_sub_detachments_grouping_dismissals.sql
-- "Not a pair" ledger for the Suggested main / sub groupings card on the Detachments list
-- (docs/superpowers/specs/2026-10-09-sub-detachments-design.md section 7 item 3, D8).
-- One row per reviewed (main, sub) suggestion. Unlike the duplicate-stores ledger the pair is DIRECTED
-- (main_id is the base store, sub_id the ADHOC / augmentation twin), so there is no main_id < sub_id ordering CHECK.
-- The app hides a suggestion only while BOTH current names equal main_name / sub_name, so a rename re-surfaces it.
-- Additive and inert until the app ships.
--
-- Sessions may only READ (active admins). Every write goes through the service role from the dismiss / undo server
-- actions, AFTER their Clients-edit gate: that restriction lives in TypeScript (lib/admin-rbac/access.ts) and cannot
-- be expressed here, and is_admin() checks only the role — a write policy would let a Clients-restricted admin hide
-- suggestions through PostgREST. (Same design as 20261009180000_detachment_duplicate_dismissals.sql.)
--
-- No top-level DROP anywhere (the Supabase MCP apply refuses it): the table and function are new, and the policy is
-- created inside a DO block so a re-run stays idempotent.

CREATE TABLE IF NOT EXISTS public.detachment_grouping_dismissals (
  main_id      uuid NOT NULL REFERENCES public.detachments(id) ON DELETE CASCADE,
  sub_id       uuid NOT NULL REFERENCES public.detachments(id) ON DELETE CASCADE,
  main_name    text NOT NULL,
  sub_name     text NOT NULL,
  note         text,
  dismissed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  dismissed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (main_id, sub_id),
  CONSTRAINT detachment_grouping_dismissals_distinct CHECK (main_id <> sub_id),
  CONSTRAINT detachment_grouping_dismissals_note_len CHECK (note IS NULL OR char_length(note) <= 500)
);

-- The PK covers lookups/cascades on main_id; this one covers sub_id.
CREATE INDEX IF NOT EXISTS detachment_grouping_dismissals_sub_idx
  ON public.detachment_grouping_dismissals (sub_id);

ALTER TABLE public.detachment_grouping_dismissals ENABLE ROW LEVEL SECURITY;

-- BEGIN POLICIES
DO $pol$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'detachment_grouping_dismissals'
      AND policyname = 'grouping_dismissals: admin read'
  ) THEN
    CREATE POLICY "grouping_dismissals: admin read" ON public.detachment_grouping_dismissals
      FOR SELECT TO authenticated
      USING ((SELECT is_active_user()) AND (SELECT is_admin()));
  END IF;
END
$pol$;
-- END POLICIES

GRANT SELECT ON public.detachment_grouping_dismissals TO authenticated;
GRANT ALL ON public.detachment_grouping_dismissals TO service_role;

-- Atomic dismiss. Locks both rows (FOR SHARE: a concurrent rename or terminate either finishes first and is seen, or
-- waits for us), re-checks the snapshot the caller validated (names, both live, same company and area, the sub still
-- unlinked and the main still a root) and refuses a stale one with 'stale_snapshot' — so a request that read old names can never overwrite a newer review. Then one
-- upsert: a row that already matches the current names is kept untouched (first review wins: its note and attribution
-- survive a concurrent second click); a stale-names row is refreshed. Returns the row only when this call wrote it, so
-- the caller audits only real writes. (The name matcher itself is not re-run here; the caller ran it on the same
-- names this function now pins.)
CREATE OR REPLACE FUNCTION public.dismiss_grouping_pair(
  p_main uuid, p_sub uuid, p_main_name text, p_sub_name text, p_note text, p_by uuid)
RETURNS SETOF public.detachment_grouping_dismissals
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $fn$
DECLARE
  v_matched int;
BEGIN
  PERFORM 1 FROM public.detachments WHERE id IN (p_main, p_sub) ORDER BY id FOR SHARE;

  SELECT count(*) INTO v_matched
  FROM public.detachments d
  WHERE ((d.id = p_main AND d.name = p_main_name) OR (d.id = p_sub AND d.name = p_sub_name))
    -- Live statuses: keep in step with DETACHMENT_ACTIVE_STATUSES (lib/detachment-statuses.ts).
    AND d.status IN ('operational', 'single_post')
    AND d.client_id IS NOT NULL
    AND d.client_id = (SELECT m.client_id FROM public.detachments m WHERE m.id = p_main)
    AND d.area IS NOT DISTINCT FROM (SELECT m.area FROM public.detachments m WHERE m.id = p_main)
    -- A suggestion needs an unlinked sub and a root main (one level only): a link made since the page loaded makes it stale.
    AND d.parent_detachment_id IS NULL;
  IF p_main = p_sub OR v_matched <> 2 THEN
    RAISE EXCEPTION 'stale_snapshot: a detachment was renamed or changed since the page loaded';
  END IF;

  RETURN QUERY
  INSERT INTO public.detachment_grouping_dismissals AS g
    (main_id, sub_id, main_name, sub_name, note, dismissed_by, dismissed_at)
  VALUES (p_main, p_sub, p_main_name, p_sub_name, p_note, p_by, now())
  ON CONFLICT (main_id, sub_id) DO UPDATE
    SET main_name = excluded.main_name, sub_name = excluded.sub_name, note = excluded.note,
        dismissed_by = excluded.dismissed_by, dismissed_at = excluded.dismissed_at
    WHERE (g.main_name, g.sub_name) IS DISTINCT FROM (excluded.main_name, excluded.sub_name)
  RETURNING g.*;
END
$fn$;

REVOKE ALL ON FUNCTION public.dismiss_grouping_pair(uuid, uuid, text, text, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dismiss_grouping_pair(uuid, uuid, text, text, text, uuid) TO service_role;
