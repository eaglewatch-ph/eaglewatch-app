-- Widen the dtr_filing_start_date seed to see sound-offs, not just DTR rows.
--
-- THE BUG. 20260818140000 proposed each site's filing start from
--   min(dtr_entries.work_date) GROUP BY dtr_entries.detachment_id
-- which reads like "the first day this site filed". It is not, because
-- dtr_entries carries
--   UNIQUE (guard_id, work_date)
-- — ONE row per guard per calendar day, NOT one per detachment — and the
-- detachment on that row is whichever sound-off was applied last that day
-- (apply_soundoff_to_dtr does
--    detachment_id = COALESCE(EXCLUDED.detachment_id, dtr_entries.detachment_id)
--  on the conflict branch, i.e. last write wins).
--
-- So a site that was genuinely filed against never appears in that GROUP BY if
-- the filing guard's row got attributed elsewhere for that day. The site then
-- reads as "has never filed", which is exactly the state this column exists to
-- distinguish from "missed a filing".
--
-- Measured on live data 2026-08-18: 1,397 of 32,670 sound-off/DTR pairs (4.3%)
-- disagree on detachment. Two active sites are misread because of it —
--   Wukong                     — 1 live sound-off 2026-06-19, DTR row landed on
--                                Foot Locker Glorietta Makati (the guard's home)
--   Eton Centris Augmentation  — 1 live sound-off 2026-06-04, DTR row landed on
--                                Eton Centris
-- Both are augmentation/borrowed-guard duty, which is precisely the shape the
-- dtr_entries GROUP BY cannot see. Small in count today; the rule is wrong in
-- general, and it gets wronger as borrowed duty grows.
--
-- THE FIX. guard_soundoffs is the source of truth (CLAUDE.md invariant #2) and
-- it keeps its OWN detachment_id per row, un-collapsed. Propose from the
-- earlier of the two sources.
--
-- Work-date derivation goes through soundoff_work_date(guard, type, submitted_at)
-- rather than a raw PHT cast, so the proposed day is the same day the DTR row
-- would have carried — an overnight 'end' sound-off anchors back to its 'start'
-- date instead of counting as the next morning.
--
-- Deleted sound-offs are excluded (deleted_at IS NOT NULL): the rederive trigger
-- actively removes the dtr_entries row when one is trashed, so a soft-deleted
-- row is not evidence that a site ever filed. Three of the four active sites
-- holding sound-offs but no DTR rows are in exactly that state and must stay
-- unseeded.
--
-- Only ever fills a NULL — a human's 'confirmed' correction cannot be clobbered,
-- and re-running is a no-op. Plain UPDATE with no assertion: on a replay from
-- zero there are no sound-offs and this touches 0 rows, which is correct rather
-- than exceptional (same reasoning as 20260818140000 step 2).

UPDATE public.detachments d
   SET dtr_filing_start_date   = f.first_day,
       dtr_filing_start_source = 'inferred'
  FROM (
    SELECT detachment_id, min(first_day) AS first_day
      FROM (
        -- (a) the original source: derived attendance rows
        SELECT detachment_id, min(work_date) AS first_day
          FROM public.dtr_entries
         WHERE detachment_id IS NOT NULL
         GROUP BY detachment_id

        UNION ALL

        -- (b) the source it could not see: live sound-offs, per their OWN
        --     detachment, before the one-row-per-guard-per-day collapse
        SELECT s.detachment_id,
               min(public.soundoff_work_date(s.guard_id, s.type, s.submitted_at)) AS first_day
          FROM public.guard_soundoffs s
         WHERE s.detachment_id IS NOT NULL
           AND s.deleted_at IS NULL
         GROUP BY s.detachment_id
      ) both_sources
     GROUP BY detachment_id
  ) f
 WHERE f.detachment_id = d.id
   AND d.dtr_filing_start_date IS NULL;

-- Keep the column comment honest about what NULL now means: after this
-- migration a NULL really does mean "no attendance evidence of any kind exists
-- for this site", not merely "no dtr_entries row happens to point here".
COMMENT ON COLUMN public.detachments.dtr_filing_start_date IS
  'The first day this site filed guard attendance (DTR/sound-off) in the app. Proposed from the EARLIER of the first dtr_entries row and the first live guard_soundoffs row for this detachment — the latter matters because dtr_entries is UNIQUE(guard_id, work_date) and attributes the day to a single last-write-wins detachment, so a site reached only by borrowed guards is invisible in it. Lets streak logic tell "no record because the site was not live yet" (unknowable) apart from "no record because a filing was missed" (a real gap worth flagging). NULL = no attendance evidence of any kind; every blank day at this site then reads as unknowable. DISTINCT from start_date (client contract start) and from dar_enabled_at (DAR rollout).';
