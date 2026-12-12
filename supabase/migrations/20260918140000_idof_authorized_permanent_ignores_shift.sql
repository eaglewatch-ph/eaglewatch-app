-- The approval gate stops reading the vestigial `idof_entries.shift` column.
--
-- `idof_authorized_permanent` calls itself "SQL twin of authorizedGdsForDate"
-- (20260915100100_post_proposal_rpcs.sql:202) and then does something that
-- function has never done: filters `AND shift = $2`. The TS reads only the
-- per-shift count columns (duty-utils.ts:67-99 — `i.shift` is never touched).
-- So the two disagree for any row whose `shift` label does not match which
-- count columns are populated.
--
-- `shift` is VESTIGIAL BY DESIGN, and has been since 2026-05-06:
--   * 20260506130000_idof_split_ds_ns_counts_and_remarks.sql:1-3 — the DS/NS
--     columns were added "so a single IDOF row can carry both shifts. Old
--     `shift` column + old `*_count` columns stay for backward compat".
--   * types/master-lists.ts:344-345 says the same.
--   * The WRITER settles it. app/dashboard/admin/clients/detachments/[id]/idofs/
--     actions.ts:63 stamps the column as a formality:
--         const legacyShift = nsTotal > 0 && dsTotal === 0 ? 'night' : 'day'
--     Every dual-shift IDOF the form has ever produced is therefore labelled
--     'day'. Those rows are CORRECT, not mislabelled — which is also why
--     cleaning the data is not an option: `updateIdof` re-runs parse(), so the
--     next edit stamps 'day' straight back.
--
-- What the divergence does today: the review panel shows the admin
-- "IDOF authorizes 3 / 2 · match", gate "ready", Approve enabled — and the
-- click raises "Mon NS: 2 permanent posts vs 0 authorized by IDOF". Exactly
-- the contradiction the delta gate's own comment forbids ("MUST stay identical
-- to ... or the review panel shows the admin a verdict this function then
-- contradicts", 20260915100100:68-71).
--
-- Measured on prod 2026-09-18 (568 idof_entries, 567 permanent):
--   * 16 permanent rows labelled 'day' carry night counts; 14 in force today,
--     spanning 12 sites. 0 rows have the mirror problem.
--   * ALL 12 of those sites have zero active detachment_posts — i.e. exactly
--     the population the supervisor post-setup feature exists to serve.
--   * After this change the night figure RISES at 8 of them (Accenture
--     Cybergate Two 9>10, Glorietta BPO 5 3>4, Lenjul 3>4, Majestic Light
--     Industry 4>6, McDo Shell NLEX T4 0>1, McDo SJDM Mulawin 0>1, Vertex One
--     8>9, Wukong 16>17) and FALLS at 4 (Aldea Grove Estates 4>2, Avida
--     Greendale Porac 5>4, McDo Robinsons Novaliches 1>0, Merck 4>3), because
--     5 of the 16 are `decrease` rows whose reductions the gate has been
--     ignoring on the night side. No DS cell changes anywhere.
--
-- Those four reductions are not a regression. Every figure above is what the
-- review panel, sound-off compliance, the DMC pivot, fill-rate and the anomaly
-- rules ALREADY show — this function held the only contradicting opinion, and
-- nobody could see it. It never blocked something the UI called allowed; it
-- silently approved NS overshoots the panel had flagged as blocking. Nothing
-- is being re-opened either: detachment_post_proposals is empty on prod and all
-- four sites have zero posts.
--
-- Not done here, deliberately: `authorizedGdsForDate` is NOT changed to match
-- this function instead. It has ~25 consumers including supervisor allowance
-- computation (lib/allowance/compute.ts:91-92, review.ts:174-175,
-- cross-detachment.ts:142-143) — i.e. money.
--
-- Body is 20260915100100's, with `AND shift = $2` removed. $2 stays in the
-- signature and still picks the DS/NS column family via v_col; it is simply no
-- longer used as a row filter. GREATEST(0, ...), post_type, the date window and
-- the increase/decrease arithmetic are untouched.

CREATE OR REPLACE FUNCTION public.idof_authorized_permanent(p_detachment_id uuid, p_date date, p_shift text)
RETURNS int LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $$
DECLARE v_col text; v_sql text; v_n int;
BEGIN
  v_col := lower(to_char(p_date, 'Dy')) || CASE p_shift WHEN 'day' THEN '_ds_count' ELSE '_ns_count' END;
  -- NB: no `shift = $2` predicate. p_shift selects the COLUMN FAMILY only —
  -- see the header. A row contributes to a shift when it carries counts for
  -- that shift, whatever its legacy label says.
  v_sql := format(
    'SELECT GREATEST(0, COALESCE(SUM(CASE request_type WHEN ''increase'' THEN 1 ELSE -1 END * COALESCE(%I, 0)), 0))::int
       FROM public.idof_entries
      WHERE detachment_id = $1 AND post_type = ''permanent''
        AND start_date <= $2 AND (end_date IS NULL OR $2 <= end_date)', v_col);
  EXECUTE v_sql INTO v_n USING p_detachment_id, p_date;
  RETURN COALESCE(v_n, 0);
END $$;

-- CREATE OR REPLACE preserves an existing ACL, but a replay from zero runs this
-- as a plain CREATE and this database still grants EXECUTE to anon and
-- authenticated on every NEW function. Restate the live grants so prod and a
-- from-zero rebuild agree (and so lint:definer-grants sees them in-file).
REVOKE EXECUTE ON FUNCTION public.idof_authorized_permanent(uuid, date, text) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.idof_authorized_permanent(uuid, date, text) TO authenticated, service_role;

COMMENT ON FUNCTION public.idof_authorized_permanent(uuid, date, text) IS
  'Permanent guards authorised for (detachment, date, shift) from the IDOF '
  'ledger. SQL twin of authorizedGdsForDate: reads the per-shift count columns '
  'and IGNORES idof_entries.shift, which is a vestigial label the IDOF form '
  'stamps ''day'' on every dual-shift row. Do not add a shift predicate.';

-- ── Hygiene: one row the IDOF form could not have produced ──────────────────
-- McDo SJDM Mulawin d18b63ad-f70c-41f2-b804-f71c0fa8452c: 0 DS counts, 7 NS
-- counts, labelled 'day'. parse() would have stamped 'night' (nsTotal > 0 AND
-- dsTotal = 0), so this arrived by some other path. Harmless to this function
-- now, but `shift` is still read in two other places — soundoff-page-data.ts
-- uses it to decide whether to fall back to the legacy detachments.ns_count,
-- and Mulawin's NS falls back today because of this row.
--
-- Targeted by SHAPE, not by id, so it is self-verifying: on any database
-- without the row it matches nothing and no-ops (replay-safe), and if prod has
-- drifted to more than one such row it stops rather than guessing.
DO $$
DECLARE v_matched int;
BEGIN
  SELECT count(*) INTO v_matched
  FROM public.idof_entries
  WHERE shift = 'day'
    AND (mon_ds_count+tue_ds_count+wed_ds_count+thu_ds_count+fri_ds_count+sat_ds_count+sun_ds_count) = 0
    AND (mon_ns_count+tue_ns_count+wed_ns_count+thu_ns_count+fri_ns_count+sat_ns_count+sun_ns_count) > 0;

  IF v_matched = 0 THEN
    RAISE NOTICE 'idof shift hygiene: no night-only rows labelled day — not the production database, skipping';
    RETURN;
  END IF;
  IF v_matched <> 1 THEN
    RAISE EXCEPTION 'idof shift hygiene: expected exactly 1 night-only row labelled day, found %', v_matched;
  END IF;

  UPDATE public.idof_entries
  SET shift = 'night'
  WHERE shift = 'day'
    AND (mon_ds_count+tue_ds_count+wed_ds_count+thu_ds_count+fri_ds_count+sat_ds_count+sun_ds_count) = 0
    AND (mon_ns_count+tue_ns_count+wed_ns_count+thu_ns_count+fri_ns_count+sat_ns_count+sun_ns_count) > 0;
END $$;
