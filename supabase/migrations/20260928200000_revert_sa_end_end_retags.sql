-- Revert five "Tag as Start + End" retags made on 2026-09-28 ~15:02 PHT.
--
-- Each tagged pair was two same-day SA *Ends*: the early-morning End closed
-- the previous night's duty, the evening End closed that day's. The tag turned
-- each morning End into a Start, leaving the overnight duty unclosed and (for
-- Aquino, 2026-05-16) a phantom Start 23 s before the real one. The affected
-- SA payroll periods (0926, 1026, 1126) were all still DRAFT when this was
-- written, so reverting before submission restores correct payroll.
-- tagAsStartEnd now refuses anything but two Starts (actions.ts).
--
-- Targets are identified by the audit rows the tag itself wrote (operation
-- tag_as_start_end, prior earlier type 'end', 07:02–07:03 UTC), and only if
-- the row is still an active 'start' — so a later manual fix is left alone.
-- Prod-keyed: a from-zero replay has no such audit rows and skips.

do $$
declare
  v_matched integer;
  v_updated integer;
begin
  select count(*) into v_matched
  from public.sa_soundoffs s
  where s.deleted_at is null
    and s.type = 'start'
    and s.id in (
      select (a.metadata->>'earlier_id')::uuid
      from public.audit_log a
      where a.action = 'soundoff_duplicate.resolve'
        and a.resource_type = 'sa_soundoffs'
        and a.metadata->>'operation' = 'tag_as_start_end'
        and a.metadata->'prior_types'->>'earlier' = 'end'
        and a.created_at >= '2026-09-28 07:02:00+00'
        and a.created_at <  '2026-09-28 07:03:00+00'
    );

  if v_matched = 0 then
    raise notice '20260928200000_revert_sa_end_end_retags: no target rows — not prod or already repaired, skipping';
    return;
  end if;
  if v_matched <> 5 then
    raise exception '20260928200000_revert_sa_end_end_retags: expected exactly 5 retagged rows, found %', v_matched;
  end if;

  update public.sa_soundoffs s
     set type = 'end', updated_at = now()
   where s.deleted_at is null
     and s.type = 'start'
     and s.id in (
       select (a.metadata->>'earlier_id')::uuid
       from public.audit_log a
       where a.action = 'soundoff_duplicate.resolve'
         and a.resource_type = 'sa_soundoffs'
         and a.metadata->>'operation' = 'tag_as_start_end'
         and a.metadata->'prior_types'->>'earlier' = 'end'
         and a.created_at >= '2026-09-28 07:02:00+00'
         and a.created_at <  '2026-09-28 07:03:00+00'
     );
  get diagnostics v_updated = row_count;
  if v_updated <> 5 then
    raise exception '20260928200000_revert_sa_end_end_retags: updated % rows, expected 5', v_updated;
  end if;
end
$$;
