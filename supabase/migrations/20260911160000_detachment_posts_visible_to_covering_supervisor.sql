-- A covering supervisor could not see a single post, so their DAR page rendered
-- "No posts active for this date" and they could not file at all.
--
-- Found on 2026-09-11 while verifying the DAR §0 time-handling fix: the
-- application gate and the database policy disagreed about who a supervisor is.
--   * `requireSupervisorCoverageOrAdmin(det, workDate)` admits an admin, a
--     PRIMARY supervisor (`detachment_supervisors`), or a COVERING one holding
--     an unrevoked `dar_supervisor_coverage` window over the work date.
--   * `detachment_posts_select_scoped` admitted admins and primary supervisors
--     ONLY. No coverage leg.
-- So a covering supervisor passed the gate, reached the page, and read an empty
-- roster — with no error anywhere, because RLS filtering rows is not an error.
-- `buildRoster` gets zero posts, returns `emptyPool`, and the page says the day
-- has no posts. Every other table the page reads was done properly:
-- `dar_entries` carries the coverage leg on SELECT, INSERT *and* UPDATE, and
-- `dar_handover_notes` on SELECT. This one table was missed.
--
-- It is latent rather than live today — one coverage row has ever existed and it
-- expired 2026-05-31 — but it is the only mechanism by which anyone can stand in
-- for a site's supervisor, and exactly one person in the whole system can
-- currently file a DAR (the other four with logins are held at the accessibility
-- gate). The backup path should work before it is needed.
--
-- WHY `is_inspection_supervisor` AND NOT A FOURTH HAND-WRITTEN EXISTS
-- That helper (SECURITY DEFINER, STABLE, pinned search_path) already answers
-- exactly "primary supervisor of this detachment, OR holding an active coverage
-- window over it", including the deliberate 12-hour tail that keeps the morning
-- end of a night shift working when the operational day is still yesterday. Its
-- name is historical — it is used by `inspection_assignments_select` and
-- `inspection_quadrants_select`, which supply the Detachment Areas grouping ON
-- THIS SAME PAGE. Reusing it keeps the three reads that render one screen
-- agreeing about who may see it; a hand-rolled copy would be a fourth variant
-- with a fourth chance of drifting, and could leave the page in the half-state
-- where the roster renders but its area headers silently do not.
--
-- Note the deliberate asymmetry with `dar_entries`, whose coverage leg is scoped
-- to the ROW's `work_date`. `detachment_posts` has no date column — a post is
-- standing configuration — so the helper's "is covering right now" is both the
-- only expressible rule and the tighter one. A supervisor whose window has closed
-- loses the roster again, while the attendance rows they wrote stay readable to
-- them for the dates they covered.
--
-- A RESIDUAL THIS DOES NOT CLOSE, ON PURPOSE
-- The application gate asks "were you covering on the WORK DATE"; the helper asks
-- "are you covering NOW" (plus its 12-hour tail). Those agree for the ordinary
-- case — a stand-in covering one day files that evening, or the next morning
-- before noon — but they part company when someone files or amends more than
-- about a day after their window closed: the gate lets them open the date, and
-- the roster is empty again. The same is already true of the area headers on that
-- page, because `inspection_assignments` and `inspection_quadrants` gate on this
-- same helper. Closing it properly means making `is_inspection_supervisor` take
-- the work date, which changes three policies across two subsystems and wants its
-- own PR; going bespoke here instead would fix the roster while leaving the area
-- headers dark, which is a worse screen than either end state. Their `dar_entries`
-- rows stay readable and updatable throughout — that leg IS work_date-scoped — so
-- the record is never stranded, only the encoding form.
--
-- The existing admin and primary-supervisor legs are kept verbatim rather than
-- folded into the helper: this migration is about ADDING access, and a rewrite of
-- the two working legs would put access that thousands of page loads depend on at
-- risk for a cosmetic saving. The overlap between the primary leg and the
-- helper's first arm is intentional redundancy.

drop policy if exists detachment_posts_select_scoped on public.detachment_posts;

create policy detachment_posts_select_scoped
  on public.detachment_posts
  for select
  to authenticated
  using (
    (select public.is_active_user())
    and (
      (select profiles.roles from public.profiles where profiles.id = (select auth.uid()))
        @> array['admin'::text]
      or exists (
        select 1
        from public.detachment_supervisors ds
        join public.employees e on ds.employee_id = e.id
        where ds.detachment_id = detachment_posts.detachment_id
          and (e.user_id = (select auth.uid()) or (select auth.uid()) = any (e.linked_user_ids))
      )
      -- The added leg. Primary supervisors are already covered above; this
      -- admits the stand-in holding an active dar_supervisor_coverage window.
      or public.is_inspection_supervisor(detachment_posts.detachment_id)
    )
  );

-- Postcondition. Catalog-only, so it is equally true on prod and on a
-- replay-from-zero, and it accumulates rather than raising on the first arm so a
-- red log is a complete worklist.
do $$
declare
  problems text[] := '{}';
  v_using  text;
begin
  select pg_get_expr(p.polqual, p.polrelid)
    into v_using
    from pg_policy p
    join pg_class c on c.oid = p.polrelid
   where c.relname = 'detachment_posts'
     and p.polname = 'detachment_posts_select_scoped';

  if v_using is null then
    problems := problems || format('detachment_posts_select_scoped does not exist after this migration');
  else
    if v_using not like '%is_inspection_supervisor%' then
      problems := problems || format('detachment_posts_select_scoped has no coverage leg: %s', v_using);
    end if;
    if v_using not like '%detachment_supervisors%' then
      problems := problems || format('detachment_posts_select_scoped LOST its primary-supervisor leg: %s', v_using);
    end if;
    if v_using not like '%admin%' then
      problems := problems || format('detachment_posts_select_scoped LOST its admin leg: %s', v_using);
    end if;
  end if;

  if array_length(problems, 1) > 0 then
    -- RAISE takes `%` only; a `%s` here would print a literal "s".
    raise exception '20260911160000: % postcondition(s) failed:%',
      array_length(problems, 1),
      E'\n  - ' || array_to_string(problems, E'\n  - ');
  end if;
end $$;

comment on policy detachment_posts_select_scoped on public.detachment_posts is
  'Admin, primary supervisor (detachment_supervisors), or a stand-in holding an '
  'active dar_supervisor_coverage window (via is_inspection_supervisor, which '
  'inspection_assignments and inspection_quadrants use for the same page). '
  'The coverage leg was missing until 20260911160000, which made a covering '
  'supervisor read an EMPTY roster with no error.';
