-- EW #2924 PR 1 (safety + history): pgTAP for supabase/migrations/20270119100100_merge_detachment_keeps_history.sql.
-- Each assertion names the production failure it catches. Synthetic data only (fixed UUIDs, .invalid addresses); everything rolls back.
-- Fixtures are written under session_replication_role = replica (no triggers, no foreign keys); the merge itself always runs with triggers on.
-- The cross-session proofs (isolation level, lock waits, arrival of a new filing) are scripts/sql-arms/20270119100200-merge-detachment-locks.mjs.
begin;
create extension if not exists pgtap with schema extensions;
select * from no_plan();

create function pg_temp.u(n int) returns uuid language sql immutable as $$ select ('29240000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
create function pg_temp.merr(a uuid, b uuid) returns text language plpgsql as $$ begin perform public.merge_detachment(a, b); return 'ok'; exception when others then return sqlerrm; end $$;
create function pg_temp.pst(p uuid) returns text language sql as $$ select status || '|' || coalesce(reject_reason, '') from public.detachment_post_proposals where id = p $$;
create function pg_temp.sqlstate_of(p_sql text) returns text language plpgsql as $$ begin execute p_sql; return 'no error'; exception when others then return sqlstate; end $$;

-- ===== the catalog: every foreign key column naming a detachment has a planned outcome ============================================================================
-- supervisor_exit_snapshots (custom): merge_detachment does not touch it. Its key is ON DELETE SET NULL and the row carries the store name it was saved under.
-- timesheet_* (custom): moved by the trigger timesheet_follow_merge at the old store's delete, not by merge_detachment.
create temp table cat (tbl text, col text, tag text);
insert into cat
select split_part(x, '.', 1), coalesce(nullif(split_part(x, '.', 2), ''), 'detachment_id'), t
  from (values
    ('move', 'augmentation_reports beyond_12_hours client_exam_scores dar_supervisor_coverage detachment_ddos detachment_shift_change_requests deviation_actions doc201_renewal_submissions dtr_conflict_resolutions dtr_entries dtr_source_conflicts duty_extensions employee_classification_changes employee_employment_episodes employees guard_fatigue_alerts guard_movement_reports guard_movement_reports.prior_detachment_id guard_slot_history guard_soundoffs guard_uirs idof_entries idof_import_aliases inspection_assignments inspection_findings inspection_submissions notifications.related_detachment_id roster_drafts sa_critical_incidents sa_other_activities store_group_relievers stores supervisor_notifications temp_out_guards undertime_reports guard_requests guard_requests.admin_assigned_detachment_id'),
    ('keep_dst', 'admin_notifications dar_escalations ddo_regen_requests demand_snapshots detachment_roster_snapshots dmc_added_guards doc201_detachment_targets inspection_configs inspection_round_windows master_sheet_auto_pair_blocks screening_criteria training_cadence_overrides training_curriculum_assignments training_retro_exemptions'),
    ('custom', 'branch_guard_slots dar_entries dar_handover_notes dar_templates detachment_coverage_health detachment_dar_hours_history detachment_duplicate_dismissals.detachment_a_id detachment_duplicate_dismissals.detachment_b_id detachment_grouping_dismissals.main_id detachment_grouping_dismissals.sub_id detachment_post_proposals detachment_posts detachment_supervisor_allowance detachment_supervisors dq_notify_claims inspection_quadrants inspection_templates manhour_period_totals master_sheet_differences mcdo_detachment_recon mcdo_roving_stores sa_inspections_det sa_inspections_planet_sports_det sa_inspections_planet_sports_sp.store_id sa_inspections_sp.store_id sa_territory_proposal_rows supervisor_exit_snapshots unmanned_post_reviews timesheet_compare_stores timesheet_days timesheet_empty_posts timesheet_guards timesheet_periods timesheet_requests timesheet_requests.other_detachment_id'),
    ('move', 'arrival_discipline_escalations awol_cases biometric_import_batches biometric_scan_events biometric_scans biometric_violations dar_relief_coverage.source_detachment_id deployment_soundoffs detachments.parent_detachment_id dmc_documents employee_offenses guard_movement_reports.borrowed_to_detachment_id ias_records manhour_documents master_sheet_links mcdo_stores single_post_recon_escalations supervisor_position_history promotion_order_sites promotion_order_waivers')
  ) v(t, l), unnest(string_to_array(v.l, ' ')) x;

-- catches: a new table with a foreign key to detachments (or a dropped one) that nobody planned for: it would be silently CASCADEd away (history lost) or block the merge
select set_eq($$select c.conrelid::regclass::text, a.attname::text from pg_constraint c join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any (c.conkey)
                 where c.contype = 'f' and c.confrelid = 'public.detachments'::regclass$$,
              $$select tbl, col from cat$$, 'every foreign key column that names a detachment has a planned outcome in this test');
-- catches: a column tagged "move" whose UPDATE is missing or hits another column (the row would be deleted or cascaded with the source site)
select is((select count(*)::int from cat, (select prosrc from pg_proc where oid = 'public.merge_detachment(uuid,uuid)'::regprocedure) f
            where cat.tag = 'move' and f.prosrc !~ ('UPDATE\s+' || cat.tbl || '\s+SET\s+' || cat.col || '\s*=\s*dst\s+WHERE\s+' || cat.col || '\s*=\s*src')), 0,
          'every column tagged move has its own UPDATE <t> SET <col> = dst WHERE <col> = src');
select is((select count(*)::int from cat, (select prosrc from pg_proc where oid = 'public.merge_detachment(uuid,uuid)'::regprocedure) f
            where cat.tag = 'keep_dst' and f.prosrc !~ ('UPDATE\s+' || cat.tbl || '\s+SET\s+' || cat.col || '\s*=\s*dst\s+WHERE\s+' || cat.col || '\s*=\s*src')), 0,
          'every keep_dst column also moves its non-clashing rows');
select ok((select p.prosrc like '%detachment_merge_rows%' and p.prosecdef and has_function_privilege('service_role', p.oid, 'EXECUTE')
                  and not has_function_privilege('authenticated', p.oid, 'EXECUTE') and not has_function_privilege('anon', p.oid, 'EXECUTE')
             from pg_proc p where p.oid = 'public.merge_detachment(uuid,uuid)'::regprocedure), 'merge_detachment keeps SECURITY DEFINER and the service_role-only grant');

-- ===== fixtures =====================================================================================================================================================
-- profiles for the access tests
insert into auth.users (id, email, aud, role) select pg_temp.u(n), 'pgtap-mg-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1, 3) n;
alter table public.profiles drop constraint if exists profiles_elevated_implies_admin;
update public.profiles set roles = array['admin'], status = 'active' where id = pg_temp.u(1);
update public.profiles set roles = array['guard'], status = 'active' where id = pg_temp.u(2);
-- PR 2: u1351 / u1352 are voters (u1351 transfers away before the merge), u1353 / u1354 / u1355 are notice recipients (supervisors), u1356 the recipient of the re-enqueue case
insert into auth.users (id, email, aud, role) select pg_temp.u(n), 'pgtap-mg-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(1351, 1356) n;
update public.profiles set roles = array['guard'], status = 'active' where id in (select pg_temp.u(n) from generate_series(1351, 1356) n);
set local session_replication_role = replica;
insert into public.clients (id, name) values (pg_temp.u(901), 'pgTAP client A'), (pg_temp.u(902), 'pgTAP client B');
insert into public.detachments (id, name, area, city, client_id)
select pg_temp.u(n), 'pgTAP merge site ' || n, 'NCR', 'Pgtap City', case n when 3 then pg_temp.u(901) when 4 then pg_temp.u(902) end
  from unnest(array[1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 21, 22, 23, 24, 25, 26, 27, 28, 40, 41, 42, 43, 44, 45, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90, 91, 92, 93, 94, 95]) n;
update public.detachments set name = 'Src Site' where id = pg_temp.u(1);

insert into public.employees (id, employee_type, full_name, guard_code, detachment_id) values
  (pg_temp.u(101), 'guard', 'MG Guard 1', 'MG-1', pg_temp.u(1)), (pg_temp.u(102), 'guard', 'MG Guard 2', 'MG-2', pg_temp.u(1)),
  (pg_temp.u(111), 'sa', 'MG SA at src', 'MG-111', null), (pg_temp.u(112), 'sa', 'MG SA at dst', 'MG-112', null),
  (pg_temp.u(113), 'guard', 'MG supervisor 3', 'MG-113', null), (pg_temp.u(114), 'guard', 'MG supervisor 4', 'MG-114', null),
  (pg_temp.u(121), 'guard', 'MG C10 guard (licence)', 'MG-121', pg_temp.u(16)), (pg_temp.u(122), 'guard', 'MG filer', 'MG-122', null),
  (pg_temp.u(115), 'sa', 'MG SA by type at src', 'MG-115', null), (pg_temp.u(116), 'guard', 'MG SA by position at dst', 'MG-116', null),
  (pg_temp.u(117), 'guard', 'MG SA by position at src', 'MG-117', null), (pg_temp.u(118), 'sa', 'MG SA by type at dst', 'MG-118', null),
  (pg_temp.u(123), 'guard', 'MG moved guard (prior site)', 'MG-123', pg_temp.u(61)), (pg_temp.u(124), 'guard', 'MG moved guard (applied site)', 'MG-124', pg_temp.u(61)),
  (pg_temp.u(125), 'guard', 'MG plain transfer (audit deny, no ledger row)', 'MG-125', pg_temp.u(61));
insert into public.detachment_supervisors (detachment_id, employee_id) values
  (pg_temp.u(1), pg_temp.u(111)), (pg_temp.u(2), pg_temp.u(112)), (pg_temp.u(1), pg_temp.u(113)), (pg_temp.u(1), pg_temp.u(114)), (pg_temp.u(2), pg_temp.u(114));
-- Security Assistant by type vs by position (R1-B1): an 'sa' employee at src and a position-only SA at dst, and the other way round
insert into public.detachment_supervisors (detachment_id, employee_id, position) values
  (pg_temp.u(53), pg_temp.u(115), null), (pg_temp.u(54), pg_temp.u(116), 'Security Assistant'),
  (pg_temp.u(55), pg_temp.u(117), 'Security Assistant'), (pg_temp.u(56), pg_temp.u(118), null);

-- history tables
insert into public.detachment_roster_snapshots (detachment_id, snapshot_date, regular_count, reliever_count, equitable_n) values
  (pg_temp.u(1), '2026-11-01', 7, 1, 8), (pg_temp.u(1), '2026-11-02', 6, 0, 6), (pg_temp.u(2), '2026-11-01', 9, 2, 11);
insert into public.demand_snapshots (detachment_id, snapshot_date) values (pg_temp.u(1), '2026-11-01'), (pg_temp.u(2), '2026-11-01');
-- a date only the source has, stamped as its own pool main (R1-B7): after the move it must still read as a main row, not as a sub-site
insert into public.demand_snapshots (detachment_id, snapshot_date, pool_detachment_id, pool_reg_ds) values (pg_temp.u(1), '2026-11-02', pg_temp.u(1), 4);
-- the other member of the source's pool, on a date the source's own row moves (11-02) and on one it is dropped for the kept site's (11-01) (R2-B4)
insert into public.demand_snapshots (detachment_id, snapshot_date, pool_detachment_id) values (pg_temp.u(41), '2026-11-01', pg_temp.u(1)), (pg_temp.u(41), '2026-11-02', pg_temp.u(1));
insert into public.manhour_period_totals (detachment_id, period_start, period_end, billed_hours, actual_hours, temporary_hours) values
  (pg_temp.u(1), '2026-11-01', '2026-11-15', 10, 8, null), (pg_temp.u(2), '2026-11-01', '2026-11-15', 5, 4, 2), (pg_temp.u(1), '2026-11-16', '2026-11-30', 3, 3, 0),
  (pg_temp.u(2), '2026-11-16', '2026-11-30', 4, 4, 1);
insert into public.unmanned_post_reviews (detachment_id, work_date, shift, review_status) values
  (pg_temp.u(1), '2026-11-01', 'DS', 'approved'), (pg_temp.u(2), '2026-11-01', 'DS', 'pending'), (pg_temp.u(1), '2026-11-02', 'DS', 'pending'), (pg_temp.u(2), '2026-11-02', 'DS', 'approved');
insert into public.detachment_supervisor_allowance (detachment_id, employee_id, effective_from, effective_to) values
  (pg_temp.u(1), pg_temp.u(113), '2026-09-01', null), (pg_temp.u(2), pg_temp.u(113), '2026-10-01', null),   -- src open since 1 Sep, dst open since 1 Oct: src piece 1-30 Sep moves
  (pg_temp.u(1), pg_temp.u(114), '2026-11-01', null), (pg_temp.u(2), pg_temp.u(114), '2026-10-01', null);   -- src open since 1 Nov, dst open since 1 Oct: fully covered, not moved
insert into public.detachment_posts (detachment_id, post_code, post_name, display_order, command_role, post_type, shift_filter) values
  (pg_temp.u(1), 'DS-01', 'Src main gate', 0, 'dc', 'permanent', 'DS'), (pg_temp.u(2), 'DS-01', 'Dst main gate', 50, 'dc', 'permanent', 'DS');
insert into public.dar_templates (detachment_id, name) values
  (pg_temp.u(1), 'Std'), (pg_temp.u(2), 'Std'), (pg_temp.u(2), 'Std (from Src Site)');
insert into public.detachment_duplicate_dismissals (detachment_a_id, detachment_b_id, name_a, name_b) values
  (pg_temp.u(1), pg_temp.u(2), 'a', 'b'), (pg_temp.u(1), pg_temp.u(40), 'a', 'x'), (pg_temp.u(2), pg_temp.u(40), 'b', 'x'), (pg_temp.u(1), pg_temp.u(41), 'a', 'y');
insert into public.detachment_duplicate_dismissals (detachment_a_id, detachment_b_id, name_a, name_b) values (pg_temp.u(64), pg_temp.u(65), 'name of 64', 'name of 65');   -- 64 < 65 < 66: merging 64 into 66 flips the pair
insert into public.detachment_grouping_dismissals (main_id, sub_id, main_name, sub_name) values (pg_temp.u(1), pg_temp.u(2), 'a', 'b'), (pg_temp.u(1), pg_temp.u(40), 'a', 'x');
insert into public.branch_guard_slots (detachment_id, slot_number) values (pg_temp.u(1), 1), (pg_temp.u(2), 1), (pg_temp.u(1), 2);
insert into public.dq_notify_claims (detachment_id, shift, claimed_at) values (pg_temp.u(1), 'day', '2026-11-02 10:00+00'), (pg_temp.u(2), 'day', '2026-11-01 10:00+00');
insert into public.detachment_dar_hours_history (detachment_id, owned_from, owned_until) values (pg_temp.u(1), '2026-10-01', '2026-10-31');
-- the source also owns hours from 2026-11-10 (open period); the kept site never did. No DAR lines at the source (C3), only the ownership
update public.detachments set is_dar_enabled = true, dar_owns_hours_from = '2026-11-10' where id = pg_temp.u(1);
-- one sound-off at the source on a date in its closed period (10-15) and one in its open period (11-20); the merge moves them
insert into public.guard_soundoffs (id, guard_id, submitted_by, detachment_id, shift, type, submitted_at, hours_rendered) values
  (pg_temp.u(931), pg_temp.u(102), pg_temp.u(3), pg_temp.u(1), 'DS', 'end', '2026-10-15 17:00+08', 8),
  (pg_temp.u(932), pg_temp.u(102), pg_temp.u(3), pg_temp.u(1), 'DS', 'end', '2026-11-20 17:00+08', 6),
  (pg_temp.u(933), pg_temp.u(102), pg_temp.u(3), pg_temp.u(1), 'DS', 'start', '2026-10-15 09:00+08', null),
  (pg_temp.u(934), pg_temp.u(102), pg_temp.u(3), pg_temp.u(1), 'DS', 'start', '2026-11-20 11:00+08', null);
insert into public.employee_document_records (id, employee_id, document_type_id, filing_site_id) select pg_temp.u(701), pg_temp.u(122), t.id, pg_temp.u(1) from public.document_types t limit 1;
insert into public.detachment_posts (id, detachment_id, post_code, post_name, display_order) values (pg_temp.u(790), pg_temp.u(1), 'INS-1', 'Inspected post', 5);
insert into public.master_sheet_differences (id, sheet_row_id, detachment_id, kind, field) values
  (pg_temp.u(711), 'row-1', pg_temp.u(1), 'spec', 'name'), (pg_temp.u(712), 'row-1', pg_temp.u(2), 'spec', 'name'),
  (pg_temp.u(713), null, pg_temp.u(1), 'spec', 'area'), (pg_temp.u(714), '', pg_temp.u(2), 'spec', 'area');   -- NULL against '' is one key in the open-key index (R1-B17)
-- SA visits: a twin (same SA, date and times at both sites) and a src-only visit
insert into public.sa_inspections_det (id, sa_id, submitted_by, detachment_id, visit_date, end_date, time_in, time_out) values
  (pg_temp.u(721), pg_temp.u(111), pg_temp.u(1), pg_temp.u(1), '2026-11-02', '2026-11-02', '08:00', '09:00'), (pg_temp.u(722), pg_temp.u(111), pg_temp.u(1), pg_temp.u(2), '2026-11-02', '2026-11-02', '08:00', '09:00'),
  (pg_temp.u(723), pg_temp.u(111), pg_temp.u(1), pg_temp.u(1), '2026-11-03', '2026-11-03', '08:00', '09:00');
-- the live duplicate rules (det index per table; SP indexes + cross-form trigger across both SP tables): other-form rows with the same key are NOT twins, an SP pair on the two forms IS
insert into public.sa_inspections_planet_sports_det (id, sa_id, submitted_by, detachment_id, visit_date, end_date, time_in, time_out) values
  (pg_temp.u(724), pg_temp.u(111), pg_temp.u(1), pg_temp.u(1), '2026-11-02', '2026-11-02', '08:00', '09:00');   -- same key as the kept site's McDo det visit 722, other det form
insert into public.sa_inspections_sp (id, sa_id, submitted_by, store_id, visit_date, end_date, start_time, end_time) values
  (pg_temp.u(726), pg_temp.u(111), pg_temp.u(1), pg_temp.u(1), '2026-11-04', '2026-11-04', '10:00', '11:00'),   -- twin of the kept site's planet-sports SP visit 727
  (pg_temp.u(728), pg_temp.u(111), pg_temp.u(1), pg_temp.u(1), '2026-11-05', '2026-11-05', '10:00', '11:00');   -- same key as the kept site's det visit 731, not a twin
insert into public.sa_inspections_planet_sports_sp (id, sa_id, submitted_by, store_id, visit_date, end_date, start_time, end_time) values
  (pg_temp.u(727), pg_temp.u(111), pg_temp.u(1), pg_temp.u(2), '2026-11-04', '2026-11-04', '10:00', '11:00');
insert into public.sa_inspections_det (id, sa_id, submitted_by, detachment_id, visit_date, end_date, time_in, time_out) values
  (pg_temp.u(731), pg_temp.u(111), pg_temp.u(1), pg_temp.u(2), '2026-11-05', '2026-11-05', '10:00', '11:00');
-- territory proposals: draft, applied, discarded, each with a row at src (the draft's also has one at dst)
insert into public.sa_territory_proposals (id, client_id, name, created_by, status, applied_at, applied_by) values
  (pg_temp.u(731), pg_temp.u(901), 'draft', pg_temp.u(111), 'draft', null, null), (pg_temp.u(732), pg_temp.u(902), 'applied', pg_temp.u(111), 'applied', now(), pg_temp.u(111)),
  (pg_temp.u(733), pg_temp.u(903), 'discarded', pg_temp.u(111), 'discarded', null, null);
insert into public.sa_territory_proposal_rows (proposal_id, detachment_id, proposed_sa_label) values
  (pg_temp.u(731), pg_temp.u(1), 'SA'), (pg_temp.u(731), pg_temp.u(2), 'SA'), (pg_temp.u(732), pg_temp.u(1), 'SA'), (pg_temp.u(733), pg_temp.u(1), 'SA'), (pg_temp.u(732), pg_temp.u(51), 'SA');
-- post proposals (owner 12-05: refuse while src has an open proposal): the source u1 holds only history (a rejected one and a named template), the kept site u2 an open draft
insert into public.detachment_post_proposals (id, detachment_id, status, proposed_by, reject_reason, template_name) values
  (pg_temp.u(741), pg_temp.u(1), 'rejected', pg_temp.u(1), 'history', null), (pg_temp.u(742), pg_temp.u(2), 'draft', pg_temp.u(1), null, null),
  (pg_temp.u(7411), pg_temp.u(1), 'draft', pg_temp.u(1), null, 'Src template');
-- an approved proposal at u69 whose items captured two posts' stamps; the first post still has it, the second was edited since (R1-B13); merging 69 into 70 moves it as history, stamps untouched
insert into public.detachment_posts (id, detachment_id, post_code, post_name, display_order, updated_at) values
  (pg_temp.u(791), pg_temp.u(69), 'PX-1', 'Stamp matched', 3, '2026-11-01 00:00+00'), (pg_temp.u(792), pg_temp.u(69), 'PX-2', 'Stamp stale', 4, '2026-11-02 00:00+00');
insert into public.detachment_post_proposals (id, detachment_id, status, proposed_by) values (pg_temp.u(743), pg_temp.u(69), 'approved', pg_temp.u(1));
insert into public.detachment_post_proposal_items (id, proposal_id, op, post_id, expected_updated_at, post_name) values
  (pg_temp.u(795), pg_temp.u(743), 'update', pg_temp.u(791), '2026-11-01 00:00+00', 'renamed'), (pg_temp.u(796), pg_temp.u(743), 'update', pg_temp.u(792), '2026-10-30 00:00+00', 'renamed');
-- inspection template at both sites: src published v1 (+ question, + a submission) and a draft (+ question); dst published v1 and a draft
insert into public.inspection_templates (id, detachment_id, name, current_version_id) values (pg_temp.u(751), pg_temp.u(1), 'Src tpl', pg_temp.u(761)), (pg_temp.u(752), pg_temp.u(2), 'Dst tpl', pg_temp.u(763));
insert into public.inspection_template_versions (id, template_id, version_no, published_at) values
  (pg_temp.u(761), pg_temp.u(751), 1, now()), (pg_temp.u(762), pg_temp.u(751), 2, null), (pg_temp.u(763), pg_temp.u(752), 1, now()), (pg_temp.u(764), pg_temp.u(752), 2, null);
insert into public.inspection_questions (id, version_id, label, type) values (pg_temp.u(771), pg_temp.u(761), 'Gate locked?', 'yes_no'), (pg_temp.u(772), pg_temp.u(762), 'Draft question', 'yes_no');
insert into public.inspection_submissions (id, detachment_id, post_id, shift, inspection_date, template_version_id, submitted_by) values
  (pg_temp.u(781), pg_temp.u(1), pg_temp.u(790), 'DS', '2026-11-02', pg_temp.u(761), pg_temp.u(1));

-- McDo marks: (a) dst linked + src roving; (b) both roving; (c) src non_store vs dst roving; (C4) dst linked + src franchise
insert into public.mcdo_stores (id, store_code, store_name, detachment_id) values
  (pg_temp.u(801), 'PGT-801', 'pgTAP store L', pg_temp.u(22)), (pg_temp.u(802), 'PGT-802', 'pgTAP store R1', null), (pg_temp.u(803), 'PGT-803', 'pgTAP store R2', null),
  (pg_temp.u(804), 'PGT-804', 'pgTAP store R3', null), (pg_temp.u(805), 'PGT-805', 'pgTAP store L2', pg_temp.u(15));
insert into public.mcdo_detachment_recon (detachment_id, classification) values
  (pg_temp.u(67), 'franchise'), (pg_temp.u(21), 'roving'), (pg_temp.u(23), 'roving'), (pg_temp.u(24), 'roving'), (pg_temp.u(25), 'non_store'), (pg_temp.u(26), 'roving'), (pg_temp.u(14), 'franchise');
insert into public.mcdo_roving_stores (detachment_id, mcdo_store_id) values
  (pg_temp.u(21), pg_temp.u(802)), (pg_temp.u(23), pg_temp.u(802)), (pg_temp.u(23), pg_temp.u(803)), (pg_temp.u(24), pg_temp.u(803)), (pg_temp.u(24), pg_temp.u(804)), (pg_temp.u(26), pg_temp.u(804));

-- R2-B6: a guard-day the office first awarded to the attempt site u71 ("count at the attempt site", never filed), then decided again for a third site: the first row is history, the newest decides
insert into public.dar_claim_clashes (guard_id, work_date, holder_entry_id, holder_detachment_id, holder_post_id, holder_shift, attempt_detachment_id, attempted_via, resolved_at, resolution) values
  (pg_temp.u(101), '2026-11-04', pg_temp.u(0), pg_temp.u(12), pg_temp.u(0), 'DS', pg_temp.u(71), 'submit', '2026-11-04 10:00+00', 'count_at_attempt'),
  (pg_temp.u(101), '2026-11-04', pg_temp.u(0), pg_temp.u(12), pg_temp.u(0), 'DS', pg_temp.u(73), 'submit', '2026-11-04 11:00+00', 'count_at_attempt');
-- R2-B3: both sites have a post P1 holding the dc role and the destination has a P9; the source's submitted proposal edits P1 (its captured code and role are the live ones) and creates a P9
insert into public.detachment_posts (id, detachment_id, post_code, post_name, display_order, command_role, post_type, shift_filter, updated_at) values
  (pg_temp.u(851), pg_temp.u(74), 'P1', 'Src P1', 0, 'dc', 'permanent', 'DS', '2026-11-01 00:00+00'), (pg_temp.u(852), pg_temp.u(75), 'P1', 'Dst P1', 10, 'dc', 'permanent', 'DS', '2026-11-01 00:00+00'),
  (pg_temp.u(853), pg_temp.u(75), 'P9', 'Dst P9', 20, null, 'permanent', 'DS', '2026-11-01 00:00+00');
insert into public.detachment_post_proposals (id, detachment_id, status, proposed_by, reject_reason) values (pg_temp.u(744), pg_temp.u(74), 'rejected', pg_temp.u(1), 'history');
insert into public.detachment_post_proposal_items (id, proposal_id, op, post_id, expected_updated_at, post_code, post_name, command_role, shift_filter, post_type, days_active) values
  (pg_temp.u(797), pg_temp.u(744), 'update', pg_temp.u(851), '2026-11-01 00:00+00', 'P1', 'Renamed', 'dc', null, null, null),
  (pg_temp.u(798), pg_temp.u(744), 'create', null, null, 'P9', 'New P9', null, 'DS', 'permanent', array['monday']);
-- R3-B1: a date both sites have a snapshot on: the source's row is the pool MAIN (it holds the pool figures), the kept site's row a sub-site of that pool (no figures of its own)
insert into public.demand_snapshots (detachment_id, snapshot_date, pool_detachment_id, pool_on_duty, pool_incoming, pool_reg_ds, pool_reg_ns, pool_week_peak_ds, pool_k, pool_member_count) values
  (pg_temp.u(42), '2026-11-03', pg_temp.u(42), 4, 1, 3, 2, 3, 2, 2);
insert into public.demand_snapshots (detachment_id, snapshot_date, pool_detachment_id) values (pg_temp.u(43), '2026-11-03', pg_temp.u(42));
-- R3-B2 / R3-B3: the kept site u45 holds the dc role (P9) and the adc role (P8); the source's submitted proposal creates P9 as dc, P9-M1, and P5 as adc (free code, role held)
insert into public.detachment_posts (id, detachment_id, post_code, post_name, display_order, command_role, post_type, shift_filter, updated_at) values
  (pg_temp.u(854), pg_temp.u(45), 'P9', 'Dst P9', 10, 'dc', 'permanent', 'DS', '2026-11-01 00:00+00'), (pg_temp.u(855), pg_temp.u(45), 'P8', 'Dst P8', 20, 'adc', 'permanent', 'NS', '2026-11-01 00:00+00');
insert into public.detachment_post_proposals (id, detachment_id, status, proposed_by, reject_reason) values (pg_temp.u(745), pg_temp.u(44), 'rejected', pg_temp.u(1), 'history');
insert into public.detachment_post_proposal_items (id, proposal_id, op, sort_order, post_code, post_name, command_role, shift_filter, post_type, days_active) values
  (pg_temp.u(799), pg_temp.u(745), 'create', 1, 'P9', 'New P9', 'dc', 'DS', 'permanent', array['monday']),
  (pg_temp.u(809), pg_temp.u(745), 'create', 2, 'P9-M1', 'New P9-M1', null, 'DS', 'permanent', array['monday']),
  (pg_temp.u(810), pg_temp.u(745), 'create', 3, 'P5', 'New P5', 'adc', 'NS', 'permanent', array['monday']);
-- R4-B3: the kept site u79 has no command post. The source's submitted proposal moves the commander role: item 1 clears dc on its post R1, item 2 creates the replacement R2 as dc
insert into public.detachment_posts (id, detachment_id, post_code, post_name, display_order, command_role, post_type, shift_filter, updated_at) values
  (pg_temp.u(861), pg_temp.u(78), 'R1', 'Src R1', 0, 'dc', 'permanent', 'DS', '2026-11-01 00:00+00'), (pg_temp.u(862), pg_temp.u(79), 'D1', 'Dst D1', 10, null, 'permanent', 'DS', '2026-11-01 00:00+00');
insert into public.detachment_post_proposals (id, detachment_id, status, proposed_by, reject_reason) values (pg_temp.u(746), pg_temp.u(78), 'rejected', pg_temp.u(1), 'history');
insert into public.detachment_post_proposal_items (id, proposal_id, op, post_id, expected_updated_at, sort_order, post_code, post_name, command_role, shift_filter, post_type, days_active) values
  (pg_temp.u(811), pg_temp.u(746), 'update', pg_temp.u(861), '2026-11-01 00:00+00', 1, 'R1', 'Src R1', null, 'DS', 'permanent', array['monday']),
  (pg_temp.u(812), pg_temp.u(746), 'create', null, null, 2, 'R2', 'New R2', 'dc', 'DS', 'permanent', array['monday']);
-- R4-B4: the kept site u81 holds P9; the source's proposal renames its post P2 to P9-M1 (update item) and creates P9
insert into public.detachment_posts (id, detachment_id, post_code, post_name, display_order, post_type, shift_filter, updated_at) values
  (pg_temp.u(863), pg_temp.u(81), 'P9', 'Dst P9', 10, 'permanent', 'DS', '2026-11-01 00:00+00'), (pg_temp.u(864), pg_temp.u(80), 'P2', 'Src P2', 0, 'permanent', 'DS', '2026-11-01 00:00+00');
insert into public.detachment_post_proposals (id, detachment_id, status, proposed_by, reject_reason) values (pg_temp.u(748), pg_temp.u(80), 'rejected', pg_temp.u(1), 'history');
insert into public.detachment_post_proposal_items (id, proposal_id, op, post_id, expected_updated_at, sort_order, post_code, post_name, shift_filter, post_type, days_active) values
  (pg_temp.u(815), pg_temp.u(748), 'update', pg_temp.u(864), '2026-11-01 00:00+00', 1, 'P9-M1', 'Renamed P2', 'DS', 'permanent', array['monday']),
  (pg_temp.u(816), pg_temp.u(748), 'create', null, null, 2, 'P9', 'New P9', 'DS', 'permanent', array['monday']);
-- R4-B5: codes differ by case only. The kept site u83 holds P9 and Q1; the source u82 has a post q1 and a proposal creating p9 and P9-m1
insert into public.detachment_posts (id, detachment_id, post_code, post_name, display_order, post_type, shift_filter, updated_at) values
  (pg_temp.u(865), pg_temp.u(83), 'P9', 'Dst P9', 10, 'permanent', 'DS', '2026-11-01 00:00+00'), (pg_temp.u(869), pg_temp.u(83), 'Q1', 'Dst Q1', 20, 'permanent', 'DS', '2026-11-01 00:00+00'),
  (pg_temp.u(870), pg_temp.u(82), 'q1', 'Src q1', 0, 'permanent', 'DS', '2026-11-01 00:00+00');
insert into public.detachment_post_proposals (id, detachment_id, status, proposed_by, reject_reason) values (pg_temp.u(749), pg_temp.u(82), 'rejected', pg_temp.u(1), 'history');
insert into public.detachment_post_proposal_items (id, proposal_id, op, sort_order, post_code, post_name, shift_filter, post_type, days_active) values
  (pg_temp.u(817), pg_temp.u(749), 'create', 1, 'p9', 'New p9', 'DS', 'permanent', array['monday']),
  (pg_temp.u(818), pg_temp.u(749), 'create', 2, 'P9-m1', 'New P9-m1', 'DS', 'permanent', array['monday']);
-- R4-F1: the kept site u85 holds dc (D1). The source's proposal clears dc on its post R1 (item 1) and gives its role-less post Q1 the dc role (item 2)
insert into public.detachment_posts (id, detachment_id, post_code, post_name, display_order, command_role, post_type, shift_filter, updated_at) values
  (pg_temp.u(866), pg_temp.u(85), 'D1', 'Dst D1', 10, 'dc', 'permanent', 'DS', '2026-11-01 00:00+00'),
  (pg_temp.u(867), pg_temp.u(84), 'R1', 'Src R1', 0, 'dc', 'permanent', 'DS', '2026-11-01 00:00+00'), (pg_temp.u(868), pg_temp.u(84), 'Q1', 'Src Q1', 10, null, 'permanent', 'DS', '2026-11-01 00:00+00');
insert into public.detachment_post_proposals (id, detachment_id, status, proposed_by, reject_reason) values (pg_temp.u(747), pg_temp.u(84), 'rejected', pg_temp.u(1), 'history');
insert into public.detachment_post_proposal_items (id, proposal_id, op, post_id, expected_updated_at, sort_order, post_code, post_name, command_role, shift_filter, post_type, days_active) values
  (pg_temp.u(813), pg_temp.u(747), 'update', pg_temp.u(867), '2026-11-01 00:00+00', 1, 'R1', 'Src R1', null, 'DS', 'permanent', array['monday']),
  (pg_temp.u(814), pg_temp.u(747), 'update', pg_temp.u(868), '2026-11-01 00:00+00', 2, 'Q1', 'Src Q1', 'dc', 'DS', 'permanent', array['monday']);
-- owner 12-05 (refuse while src has an open proposal): u86's DRAFT proposal, the kept site u87 has none; and u94's SUBMITTED proposal, merged into u95 (refused too)
insert into public.detachment_post_proposals (id, detachment_id, status, proposed_by) values (pg_temp.u(750), pg_temp.u(86), 'draft', pg_temp.u(1));
insert into public.detachment_post_proposal_items (id, proposal_id, op, sort_order, post_code, post_name, shift_filter, post_type, days_active) values
  (pg_temp.u(819), pg_temp.u(750), 'create', 1, 'Z1', 'New Z1', 'DS', 'permanent', array['monday']);
insert into public.detachment_post_proposals (id, detachment_id, status, proposed_by) values (pg_temp.u(1754), pg_temp.u(94), 'submitted', pg_temp.u(1));
-- R5-B2: the kept site u89 holds Q1 and its submitted proposal creates Q1-M1; the source u88 has a live q1
insert into public.detachment_posts (id, detachment_id, post_code, post_name, display_order, post_type, shift_filter, updated_at) values
  (pg_temp.u(871), pg_temp.u(88), 'q1', 'Src q1', 0, 'permanent', 'DS', '2026-11-01 00:00+00'), (pg_temp.u(872), pg_temp.u(89), 'Q1', 'Dst Q1', 10, 'permanent', 'DS', '2026-11-01 00:00+00');
insert into public.detachment_post_proposals (id, detachment_id, status, proposed_by) values (pg_temp.u(1751), pg_temp.u(89), 'submitted', pg_temp.u(1));
insert into public.detachment_post_proposal_items (id, proposal_id, op, sort_order, post_code, post_name, shift_filter, post_type, days_active) values
  (pg_temp.u(820), pg_temp.u(1751), 'create', 1, 'Q1-M1', 'New Q1-M1', 'DS', 'permanent', array['monday']);
-- R5-F1 case 1: the kept site u91 has no P5 but its submitted proposal creates it; the source u90 has a live P5
insert into public.detachment_posts (id, detachment_id, post_code, post_name, display_order, post_type, shift_filter, updated_at) values
  (pg_temp.u(873), pg_temp.u(90), 'P5', 'Src P5', 0, 'permanent', 'DS', '2026-11-01 00:00+00'), (pg_temp.u(874), pg_temp.u(91), 'D1', 'Dst D1', 10, 'permanent', 'DS', '2026-11-01 00:00+00');
insert into public.detachment_post_proposals (id, detachment_id, status, proposed_by) values (pg_temp.u(1752), pg_temp.u(91), 'submitted', pg_temp.u(1));
insert into public.detachment_post_proposal_items (id, proposal_id, op, sort_order, post_code, post_name, shift_filter, post_type, days_active) values
  (pg_temp.u(821), pg_temp.u(1752), 'create', 1, 'P5', 'New P5', 'DS', 'permanent', array['monday']);
-- R5-F1 case 2: the kept site u93 has no commander post but its submitted proposal gives its post D1 the dc role; the source u92 has a dc post
insert into public.detachment_posts (id, detachment_id, post_code, post_name, display_order, command_role, post_type, shift_filter, updated_at) values
  (pg_temp.u(875), pg_temp.u(92), 'R1', 'Src R1', 0, 'dc', 'permanent', 'DS', '2026-11-01 00:00+00'), (pg_temp.u(876), pg_temp.u(93), 'D1', 'Dst D1', 10, null, 'permanent', 'DS', '2026-11-01 00:00+00');
insert into public.detachment_post_proposals (id, detachment_id, status, proposed_by) values (pg_temp.u(1753), pg_temp.u(93), 'submitted', pg_temp.u(1));
insert into public.detachment_post_proposal_items (id, proposal_id, op, post_id, expected_updated_at, sort_order, post_code, post_name, command_role, shift_filter, post_type, days_active) values
  (pg_temp.u(822), pg_temp.u(1753), 'update', pg_temp.u(876), '2026-11-01 00:00+00', 1, 'D1', 'Dst D1', 'dc', 'DS', 'permanent', array['monday']);
-- R2-B5: both sites roving; the source's list adds store 807 to the kept site's (806). Two reports at the kept site, held ai_failed: one picked 806 (its pick is unchanged), one picked 807 (it appears)
insert into public.mcdo_stores (id, store_code, store_name, detachment_id) values (pg_temp.u(806), 'PGT-806', 'pgTAP store U1', null), (pg_temp.u(807), 'PGT-807', 'pgTAP store U2', null);
insert into public.mcdo_detachment_recon (detachment_id, classification) values (pg_temp.u(76), 'roving'), (pg_temp.u(77), 'roving');
insert into public.mcdo_roving_stores (detachment_id, mcdo_store_id) values (pg_temp.u(76), pg_temp.u(806)), (pg_temp.u(76), pg_temp.u(807)), (pg_temp.u(77), pg_temp.u(806));
insert into public.guard_uirs (id, guard_id, submitted_by, incident_date, detachment_id, mcdo_store_id) values
  (pg_temp.u(861), pg_temp.u(101), pg_temp.u(1), now(), pg_temp.u(77), pg_temp.u(806)), (pg_temp.u(862), pg_temp.u(101), pg_temp.u(1), now(), pg_temp.u(77), pg_temp.u(807));
insert into public.uir_mcdo_sends (uir_id, lane, state, incident_day, filed_at, hold_reasons) values
  (pg_temp.u(861), 'new', 'held', '2026-11-01', now(), array['ai_failed']), (pg_temp.u(862), 'new', 'held', '2026-11-01', now(), array['ai_failed']);

-- refusal fixtures: DAR lines in four forms, a live licence operation, a held McDo report; and an allowed pair (a terminal send only)
insert into public.dar_handover_notes (detachment_id, work_date, shift, notes) values (pg_temp.u(6), '2026-11-01', 'DS', 'note');
insert into public.dtr_entries (guard_id, work_date, detachment_id, source) values (pg_temp.u(101), '2026-11-01', pg_temp.u(8), 'dar');
insert into public.dar_payroll_claims (dar_entry_id, guard_id, work_date, detachment_id, post_id, shift) values (pg_temp.u(0), pg_temp.u(101), '2026-11-01', pg_temp.u(10), pg_temp.u(0), 'DS');
insert into public.dar_claim_clashes (guard_id, work_date, holder_entry_id, holder_detachment_id, holder_post_id, holder_shift, attempt_detachment_id, attempted_via) values
  (pg_temp.u(101), '2026-11-01', pg_temp.u(0), pg_temp.u(12), pg_temp.u(0), 'DS', pg_temp.u(2), 'submit');
insert into public.licence_applied_ops (employee_id, request_id, applied_status, applied_txid) values (pg_temp.u(121), pg_temp.u(0), 'active', 1);
-- a live operation whose own ledger names the source while the guard now stands at a third site (R1-B4), by its prior and by its applied site
insert into public.licence_applied_ops (employee_id, request_id, applied_status, applied_txid, prior_detachment_id) values (pg_temp.u(123), pg_temp.u(0), 'active', 2, pg_temp.u(59));
insert into public.licence_applied_ops (employee_id, request_id, applied_status, applied_txid, applied_detachment_id) values (pg_temp.u(124), pg_temp.u(0), 'active', 3, pg_temp.u(62));
-- a decided "count at the attempt site" that still waits for the attempt site's filing: resolved, not moved (R1-B2)
insert into public.dar_claim_clashes (guard_id, work_date, holder_entry_id, holder_detachment_id, holder_post_id, holder_shift, attempt_detachment_id, attempted_via, resolved_at, resolution) values
  (pg_temp.u(101), '2026-11-03', pg_temp.u(0), pg_temp.u(12), pg_temp.u(0), 'DS', pg_temp.u(57), 'submit', now(), 'count_at_attempt');
insert into public.guard_uirs (id, guard_id, submitted_by, incident_date, detachment_id) values
  (pg_temp.u(901 + 0), pg_temp.u(101), pg_temp.u(1), now(), pg_temp.u(18)), (pg_temp.u(902 + 0), pg_temp.u(101), pg_temp.u(1), now(), pg_temp.u(27));
insert into public.uir_mcdo_sends (uir_id, lane, state, incident_day, filed_at) values
  (pg_temp.u(901), 'new', 'held', '2026-11-01', now()), (pg_temp.u(902), 'new', 'sent', '2026-11-01', now());
insert into public.guard_uirs (id, guard_id, submitted_by, incident_date, detachment_id) values (pg_temp.u(903), pg_temp.u(101), pg_temp.u(1), now(), pg_temp.u(68));
insert into public.uir_mcdo_sends (uir_id, lane, state, incident_day, filed_at) values (pg_temp.u(903), 'new', 'held', '2026-11-01', now());
-- PR 2 fixtures (#2924 live processes). Sites 31..39, 46..50, 130..138; employees u1301..u1342.
insert into public.detachments (id, name, area, city) select pg_temp.u(n), 'pgTAP merge site ' || n, 'NCR', 'Pgtap City'
  from unnest(array[31, 32, 33, 34, 35, 36, 37, 38, 39, 46, 47, 48, 49, 50, 130, 131, 132, 133, 134, 135, 136, 137, 138]) n;
insert into public.employees (id, employee_type, full_name, guard_code, detachment_id, status, license_expiry_date) values
  (pg_temp.u(1301), 'guard', 'MG R subject at src', 'MG-1301', pg_temp.u(31), 'for_interview', null), (pg_temp.u(1302), 'guard', 'MG R subject at dst', 'MG-1302', pg_temp.u(34), 'for_interview', null),
  (pg_temp.u(1303), 'guard', 'MG R subject at a third site', 'MG-1303', pg_temp.u(37), 'for_interview', null), (pg_temp.u(1304), 'guard', 'MG R subject with no site', 'MG-1304', null, 'for_interview', null),
  (pg_temp.u(1305), 'guard', 'MG voter 1', 'MG-1305', pg_temp.u(31), 'for_interview', null), (pg_temp.u(1306), 'guard', 'MG voter 2', 'MG-1306', pg_temp.u(31), 'for_interview', null),
  (pg_temp.u(1307), 'guard', 'MG voter 3', 'MG-1307', pg_temp.u(31), 'for_interview', null), (pg_temp.u(1308), 'guard', 'MG voter 4', 'MG-1308', pg_temp.u(31), 'for_interview', null),
  (pg_temp.u(1309), 'guard', 'MG voter who transferred away', 'MG-1309', pg_temp.u(37), 'for_interview', null), (pg_temp.u(1310), 'guard', 'MG co-guard at dst', 'MG-1310', pg_temp.u(32), 'for_interview', null),
  (pg_temp.u(1315), 'guard', 'MG transfer subject', 'MG-1315', pg_temp.u(46), 'for_interview', null),
  (pg_temp.u(1321), 'guard', 'MG expired on duty at src', 'MG-1321', pg_temp.u(130), 'on_duty', '2020-01-01'), (pg_temp.u(1322), 'guard', 'MG expired on duty elsewhere', 'MG-1322', pg_temp.u(132), 'on_duty', '2020-01-01'),
  (pg_temp.u(1341), 'guard', 'MG forged subject', 'MG-1341', pg_temp.u(47), 'for_interview', null), (pg_temp.u(1342), 'guard', 'MG forged voter', 'MG-1342', pg_temp.u(47), 'for_interview', null);
insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, date_submitted, admin_assigned_detachment_id) values
  (pg_temp.u(1311), 'swap_day_off', 'pending', pg_temp.u(1301), pg_temp.u(1), pg_temp.u(31), '2027-02-01', '2027-01-20', null),
  (pg_temp.u(1312), 'swap_day_off', 'pending', pg_temp.u(1302), pg_temp.u(1), pg_temp.u(33), '2027-02-01', '2027-01-20', null),
  (pg_temp.u(1313), 'swap_day_off', 'pending', pg_temp.u(1303), pg_temp.u(1), pg_temp.u(35), '2027-02-01', '2027-01-20', null),
  (pg_temp.u(1314), 'swap_day_off', 'pending', pg_temp.u(1304), pg_temp.u(1), pg_temp.u(38), '2027-02-01', '2027-01-20', null),
  (pg_temp.u(1315), 'transfer', 'approved', pg_temp.u(1315), pg_temp.u(1), pg_temp.u(46), '2027-02-01', '2027-01-20', pg_temp.u(33)),
  (pg_temp.u(1316), 'swap_day_off', 'pending', pg_temp.u(1341), pg_temp.u(1), pg_temp.u(46), '2027-02-01', '2027-01-20', null);
insert into public.guard_request_licence_overrides (request_id, employee_id, target_detachment_id, reason, actor_id) values (pg_temp.u(1315), pg_temp.u(1315), pg_temp.u(33), 'pgTAP', pg_temp.u(1));
insert into public.guard_request_coguard_votes (request_id, coguard_id, vote, voted_at) values
  (pg_temp.u(1311), pg_temp.u(1305), 'agree', now()), (pg_temp.u(1311), pg_temp.u(1306), 'agree', now()), (pg_temp.u(1311), pg_temp.u(1307), 'agree', now()),
  (pg_temp.u(1311), pg_temp.u(1308), 'disagree', now()), (pg_temp.u(1311), pg_temp.u(1309), 'agree', now()), (pg_temp.u(1316), pg_temp.u(1342), 'agree', now());
insert into public.licence_applied_ops (employee_id, request_id, applied_status, applied_txid, prior_detachment_id, applied_detachment_id) values (pg_temp.u(1321), pg_temp.u(0), 'on_duty', 9, pg_temp.u(130), pg_temp.u(130));
insert into public.licence_status_changes (employee_id, change_id, prior_detachment_id, new_detachment_id, writer, source_kind, changed_txid, changed_on) values (pg_temp.u(1321), 777001, pg_temp.u(130), pg_temp.u(130), 'system', 'unnoted', 1, current_date);
insert into public.guard_uirs (id, guard_id, submitted_by, incident_date, detachment_id) values (pg_temp.u(1331), pg_temp.u(101), pg_temp.u(1), now(), pg_temp.u(133)), (pg_temp.u(1332), pg_temp.u(101), pg_temp.u(1), now(), pg_temp.u(133));
insert into public.uir_mcdo_sends (uir_id, lane, state, incident_day, filed_at, hold_reasons) values (pg_temp.u(1331), 'new', 'held', '2026-11-01', now(), array['ai_failed']), (pg_temp.u(1332), 'new', 'sent', '2026-11-01', now(), '{}');
insert into public.doc201_licence_notice_outbox (stage, recipient_role, recipient_user_id, detachment_id, channel, batch_key, batch_day, state, claim_token, claimed_at) values
  ('expired', 'supervisor', pg_temp.u(3), pg_temp.u(135), 'in_app', 'cron:2026-12-01:' || pg_temp.u(9001), '2026-12-01', 'pending', null, null),
  ('expired', 'supervisor', pg_temp.u(3), pg_temp.u(137), 'in_app', 'cron:2026-12-01:' || pg_temp.u(9002), '2026-12-01', 'sending', pg_temp.u(9003), now());
-- PR 2 fixtures, part 2 (#2924: McDo carry-over, stale client, forged bindings, outbox cases, the removed voter). Sites 140..167, reports u1401..u1544, McDo stores u1801..u1806, supervisors u1360..u1371.
insert into public.detachments (id, name, area, city, client_id) select pg_temp.u(n), 'pgTAP merge site ' || n, 'NCR', 'Pgtap City', case when n in (140, 141) then pg_temp.u(901) end from generate_series(140, 167) n;
insert into public.mcdo_type_mappings (our_colour, our_type, ongoing, active) values ('blue', 'PgTAP Ongoing', true, true);
insert into public.mcdo_stores (id, store_code, store_name, detachment_id) values
  (pg_temp.u(1801), 'PGT-1801', 'pgTAP store Ma', null), (pg_temp.u(1802), 'PGT-1802', 'pgTAP store L (kept site linked)', pg_temp.u(143)), (pg_temp.u(1803), 'PGT-1803', 'pgTAP store Mb', null),
  (pg_temp.u(1804), 'PGT-1804', 'pgTAP store Ma2', null), (pg_temp.u(1805), 'PGT-1805', 'pgTAP store forged recon (b)', null), (pg_temp.u(1806), 'PGT-1806', 'pgTAP store forged recon (a)', null);
insert into public.mcdo_detachment_recon (detachment_id, classification) values (pg_temp.u(142), 'roving'), (pg_temp.u(144), 'roving'), (pg_temp.u(145), 'roving'), (pg_temp.u(150), 'roving');
insert into public.mcdo_roving_stores (detachment_id, mcdo_store_id) values (pg_temp.u(142), pg_temp.u(1801)), (pg_temp.u(144), pg_temp.u(1803)), (pg_temp.u(145), pg_temp.u(1804)), (pg_temp.u(150), pg_temp.u(1805));
-- stale client: u1401's stored client is B while its site's client is A (the client-id trigger corrects it in the merge's UPDATE); u1402 is consistent
insert into public.guard_uirs (id, guard_id, submitted_by, incident_date, detachment_id, client_id) values
  (pg_temp.u(1401), pg_temp.u(101), pg_temp.u(1), now(), pg_temp.u(140), pg_temp.u(902)), (pg_temp.u(1402), pg_temp.u(101), pg_temp.u(1), now(), pg_temp.u(140), pg_temp.u(901));
insert into public.uir_mcdo_sends (uir_id, lane, state, incident_day, filed_at, hold_reasons) values
  (pg_temp.u(1401), 'new', 'held', '2026-11-01', now(), array['ai_failed']), (pg_temp.u(1402), 'new', 'held', '2026-11-01', now(), array['ai_failed']);
-- chain re-key: roving -> linked (u142 roving with Ma on its list, u143 linked): a held, a sent, a dispatching and an unlocked received report, all picking Ma. Combined lists (u144 {Mb} + u145 {Ma2}): a held report at u144 picking Ma2
-- (its pick becomes effective: det form -> store form) and a sent one picking Mb (its key does not change)
insert into public.guard_uirs (id, guard_id, submitted_by, incident_date, detachment_id, mcdo_store_id, risk_category, incident_type) values
  (pg_temp.u(1421), pg_temp.u(101), pg_temp.u(1), now(), pg_temp.u(142), pg_temp.u(1801), 'blue', 'PgTAP Ongoing'), (pg_temp.u(1422), pg_temp.u(101), pg_temp.u(1), now(), pg_temp.u(142), pg_temp.u(1801), 'blue', 'PgTAP Ongoing'),
  (pg_temp.u(1423), pg_temp.u(101), pg_temp.u(1), now(), pg_temp.u(142), pg_temp.u(1801), 'blue', 'PgTAP Ongoing'), (pg_temp.u(1424), pg_temp.u(101), pg_temp.u(1), now(), pg_temp.u(142), pg_temp.u(1801), 'blue', 'PgTAP Ongoing'),
  (pg_temp.u(1441), pg_temp.u(101), pg_temp.u(1), now(), pg_temp.u(144), pg_temp.u(1804), 'blue', 'PgTAP Ongoing'), (pg_temp.u(1442), pg_temp.u(101), pg_temp.u(1), now(), pg_temp.u(144), pg_temp.u(1803), 'blue', 'PgTAP Ongoing');
insert into public.uir_mcdo_sends (uir_id, lane, state, incident_day, filed_at, hold_reasons, sent_at, sent_attempt_id, response_id, claim_id, claimed_at) values
  (pg_temp.u(1421), 'new', 'held', '2026-11-01', now(), array['ai_failed'], null, null, null, null, null),
  (pg_temp.u(1422), 'new', 'sent', '2026-11-01', now(), '{}', now(), pg_temp.u(9101), 'pgtap-r1', null, null),
  (pg_temp.u(1423), 'new', 'sending', '2026-11-01', now(), '{}', null, null, null, pg_temp.u(9102), now()),
  (pg_temp.u(1424), 'new', 'received', '2026-11-01', now(), '{}', null, null, null, null, null),
  (pg_temp.u(1441), 'new', 'held', '2026-11-01', now(), array['ai_failed'], null, null, null, null, null),
  (pg_temp.u(1442), 'new', 'sent', '2026-11-01', now(), '{}', now(), pg_temp.u(9103), 'pgtap-r2', null, null);
update public.uir_mcdo_sends s set chain_group = public.mcdo_chain_group(g.detachment_id, g.risk_category, g.incident_type, public.mcdo_effective_pick(g.detachment_id, g.store_id, g.mcdo_store_id))
  from public.guard_uirs g where g.id = s.uir_id and s.uir_id in (select pg_temp.u(n) from unnest(array[1421, 1422, 1423, 1424, 1441, 1442]) n);
-- forged bindings: (b) a same-owner definer function with NO merge record for its pair (u146>u147 guard_uirs, u148>u149 stores, u150>u151 recon); (a) a session role with the pair's merge record present (u154>u155, merged for real below, the site re-created)
insert into public.guard_uirs (id, guard_id, submitted_by, incident_date, detachment_id) values (pg_temp.u(1461), pg_temp.u(101), pg_temp.u(1), now(), pg_temp.u(146));
insert into public.stores (id, name, area, detachment_id) values (pg_temp.u(1481), 'pgTAP forged store (b)', 'NCR', pg_temp.u(148));
insert into public.guard_uirs (id, guard_id, submitted_by, incident_date, store_id) values (pg_temp.u(1482), pg_temp.u(101), pg_temp.u(1), now(), pg_temp.u(1481));
insert into public.guard_uirs (id, guard_id, submitted_by, incident_date, detachment_id, mcdo_store_id) values (pg_temp.u(1501), pg_temp.u(101), pg_temp.u(1), now(), pg_temp.u(150), pg_temp.u(1805));
insert into public.uir_mcdo_sends (uir_id, lane, state, incident_day, filed_at, hold_reasons) select pg_temp.u(n), 'new', 'held', '2026-11-01', now(), array['ai_failed'] from unnest(array[1461, 1482, 1501]) n;
-- the removed voter and a kept voter can sign in
update public.employees set user_id = pg_temp.u(1351) where id = pg_temp.u(1309);
update public.employees set user_id = pg_temp.u(1352) where id = pg_temp.u(1305);
-- outbox cases. Supervisors: u1360 (user u1353) at the kept site u161; u1361 (an SA, user u1354) at the source u162 and u1362 (an SA, user u1355) at the kept site u163; u1371 (user u1356) at the kept site u167
insert into public.employees (id, employee_type, full_name, guard_code, detachment_id, user_id) values
  (pg_temp.u(1360), 'guard', 'MG supervisor kept 161', 'MG-1360', null, pg_temp.u(1353)), (pg_temp.u(1361), 'sa', 'MG SA at src 162', 'MG-1361', null, pg_temp.u(1354)),
  (pg_temp.u(1362), 'sa', 'MG SA at dst 163', 'MG-1362', null, pg_temp.u(1355)), (pg_temp.u(1371), 'guard', 'MG supervisor kept 167', 'MG-1371', null, pg_temp.u(1356));
insert into public.employees (id, employee_type, full_name, guard_code, detachment_id, status, license_expiry_date) values (pg_temp.u(1370), 'guard', 'MG expired guard at 166', 'MG-1370', pg_temp.u(166), 'on_duty', '2020-01-01');
insert into public.detachment_supervisors (detachment_id, employee_id) values (pg_temp.u(161), pg_temp.u(1360)), (pg_temp.u(162), pg_temp.u(1361)), (pg_temp.u(163), pg_temp.u(1362)), (pg_temp.u(167), pg_temp.u(1371));
insert into public.doc201_licence_notice_outbox (stage, recipient_role, recipient_user_id, detachment_id, channel, batch_key, batch_day, state, claim_token, claimed_at, email_payload, sent_at) values
  -- colliding live lease (C5) at 156 -> 157: the kept site already has the same key
  ('expired', 'supervisor', pg_temp.u(3), pg_temp.u(156), 'in_app', 'cron:2026-12-02:' || pg_temp.u(9011), '2026-12-02', 'sending', pg_temp.u(9012), now(), null, null),
  ('expired', 'supervisor', pg_temp.u(3), pg_temp.u(157), 'in_app', 'cron:2026-12-02:' || pg_temp.u(9011), '2026-12-02', 'sent', null, null, null, now()),
  -- colliding EXPIRED lease at 158 -> 159: suppressed, merge ok
  ('expired', 'supervisor', pg_temp.u(3), pg_temp.u(158), 'in_app', 'cron:2026-12-02:' || pg_temp.u(9013), '2026-12-02', 'sending', pg_temp.u(9014), now() - interval '20 minutes', null, null),
  ('expired', 'supervisor', pg_temp.u(3), pg_temp.u(159), 'in_app', 'cron:2026-12-02:' || pg_temp.u(9013), '2026-12-02', 'sent', null, null, null, now()),
  -- a frozen pending row whose supervisor stays at the kept site (160 -> 161)
  ('expired', 'supervisor', pg_temp.u(1353), pg_temp.u(160), 'email', 'cron:2026-12-02:' || pg_temp.u(9015), '2026-12-02', 'pending', null, null, '{"to":"sup@pgtap.invalid"}', null),
  -- a frozen pending row whose supervisor (an SA) is removed by Q3 (162 -> 163)
  ('expired', 'supervisor', pg_temp.u(1354), pg_temp.u(162), 'email', 'cron:2026-12-02:' || pg_temp.u(9016), '2026-12-02', 'pending', null, null, '{"to":"sa@pgtap.invalid"}', null),
  -- terminal rows with the same key at both sites (164 -> 165): both are kept
  ('expired', 'supervisor', pg_temp.u(3), pg_temp.u(164), 'in_app', 'cron:2026-12-02:' || pg_temp.u(9017), '2026-12-02', 'sent', null, null, null, now()),
  ('expired', 'supervisor', pg_temp.u(3), pg_temp.u(165), 'in_app', 'cron:2026-12-02:' || pg_temp.u(9017), '2026-12-02', 'sent', null, null, null, now()),
  -- a pending never-frozen row at 166 (the next enqueue re-creates it for the kept site 167's supervisor)
  ('expired', 'supervisor', pg_temp.u(1356), pg_temp.u(166), 'in_app', 'cron:2026-12-02:' || pg_temp.u(9018), '2026-12-02', 'pending', null, null, null, null);
-- round 1 fixtures (R1-B1 .. R1-B10): sites 170..175, a transfer request u1317 for guard u1318, McDo stores u1807..u1810, reports u1901..u1908
insert into public.detachments (id, name, area, city) select pg_temp.u(n), 'pgTAP merge site ' || n, 'NCR', 'Pgtap City' from generate_series(170, 175) n;
-- R1-B1: a guard who left the source (u130) for the kept site (u131) in ONE write: its ledger row and status change name both sites
insert into public.licence_applied_ops (employee_id, request_id, applied_status, applied_txid, prior_detachment_id, applied_detachment_id, superseded_at) values (pg_temp.u(1322), pg_temp.u(0), 'swap_day_off', 9, pg_temp.u(130), pg_temp.u(131), now());
insert into public.licence_status_changes (employee_id, change_id, prior_detachment_id, new_detachment_id, writer, source_kind, changed_txid, changed_on) values (pg_temp.u(1322), 777002, pg_temp.u(130), pg_temp.u(131), 'system', 'unnoted', 1, current_date);
-- R2-B4: a guard borrowed from the kept site (u131) and posted at the source (u130): its live ledger row and status change record the loan
insert into public.employees (id, employee_type, full_name, guard_code, detachment_id, status, license_expiry_date) values (pg_temp.u(1323), 'guard', 'MG expired borrowed at src', 'MG-1323', pg_temp.u(130), 'borrowed', '2020-01-01');
insert into public.licence_applied_ops (employee_id, request_id, prior_status, prior_detachment_id, applied_status, applied_detachment_id, applied_txid) values (pg_temp.u(1323), pg_temp.u(0), 'on_duty', pg_temp.u(131), 'borrowed', pg_temp.u(130), 9);
insert into public.licence_status_changes (employee_id, change_id, prior_status, prior_detachment_id, new_status, new_detachment_id, writer, source_kind, changed_txid, changed_on) values (pg_temp.u(1323), 777003, 'on_duty', pg_temp.u(131), 'borrowed', pg_temp.u(130), 'system', 'unnoted', 1, current_date);
-- R2-B2: an approved transfer request re-targeted to the source (u33) while its unused override still names the kept site (u34)
insert into public.employees (id, employee_type, full_name, guard_code, detachment_id, status, license_expiry_date) values (pg_temp.u(1319), 'guard', 'MG transfer subject re-targeted to src', 'MG-1319', pg_temp.u(46), 'for_interview', null);
insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, date_submitted, admin_assigned_detachment_id) values
  (pg_temp.u(1319), 'transfer', 'approved', pg_temp.u(1319), pg_temp.u(1), pg_temp.u(46), '2027-02-01', '2027-01-20', pg_temp.u(33));
insert into public.guard_request_licence_overrides (request_id, employee_id, target_detachment_id, reason, actor_id) values (pg_temp.u(1319), pg_temp.u(1319), pg_temp.u(34), 'pgTAP stale mirror', pg_temp.u(1));
-- R1-B2: an approved transfer request already targeting the kept site (u34), with an override left over for the old target (u33)
insert into public.employees (id, employee_type, full_name, guard_code, detachment_id, status, license_expiry_date) values (pg_temp.u(1318), 'guard', 'MG retargeted transfer subject', 'MG-1318', pg_temp.u(46), 'for_interview', null);
insert into public.guard_requests (id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id, start_date, date_submitted, admin_assigned_detachment_id) values
  (pg_temp.u(1317), 'transfer', 'approved', pg_temp.u(1318), pg_temp.u(1), pg_temp.u(46), '2027-02-01', '2027-01-20', pg_temp.u(34));
insert into public.guard_request_licence_overrides (request_id, employee_id, target_detachment_id, reason, actor_id) values (pg_temp.u(1317), pg_temp.u(1318), pg_temp.u(33), 'pgTAP stale', pg_temp.u(1));
-- R1-B4 (170 -> 171): a roving source with a held, ai_failed report picking its listed store, the kept site unclassified. R1-B5 (172 -> 173): an unlinked franchise source with a skipped_franchise report, a roving kept site.
-- R1-B3 / R1-B6 (174 -> 175): a roving source (list M3), the kept site linked to store L3; u1903 reaches its post through its store (no site of its own), u1904 through its own site, both picking M3 with a store hash;
-- u1905 has no pick (its hash stays), u1906 is already sent (its hash stays)
insert into public.mcdo_stores (id, store_code, store_name, detachment_id) values
  (pg_temp.u(1807), 'PGT-1807', 'pgTAP store M1', null), (pg_temp.u(1808), 'PGT-1808', 'pgTAP store M2', null), (pg_temp.u(1809), 'PGT-1809', 'pgTAP store M3', null), (pg_temp.u(1810), 'PGT-1810', 'pgTAP store L3 (kept site linked)', pg_temp.u(175));
insert into public.mcdo_detachment_recon (detachment_id, classification) values (pg_temp.u(170), 'roving'), (pg_temp.u(172), 'franchise'), (pg_temp.u(173), 'roving'), (pg_temp.u(174), 'roving');
insert into public.mcdo_roving_stores (detachment_id, mcdo_store_id) values (pg_temp.u(170), pg_temp.u(1807)), (pg_temp.u(173), pg_temp.u(1808)), (pg_temp.u(174), pg_temp.u(1809));
insert into public.stores (id, name, area, detachment_id) values (pg_temp.u(1911), 'pgTAP round 1 store at 174', 'NCR', pg_temp.u(174));
insert into public.guard_uirs (id, guard_id, submitted_by, incident_date, detachment_id, store_id, mcdo_store_id, risk_category, incident_type) values
  (pg_temp.u(1901), pg_temp.u(101), pg_temp.u(1), now(), pg_temp.u(170), null, pg_temp.u(1807), null, null),
  (pg_temp.u(1902), pg_temp.u(101), pg_temp.u(1), now(), pg_temp.u(172), null, null, null, null),
  (pg_temp.u(1903), pg_temp.u(101), pg_temp.u(1), now(), null, pg_temp.u(1911), pg_temp.u(1809), 'blue', 'PgTAP Ongoing'),
  (pg_temp.u(1904), pg_temp.u(101), pg_temp.u(1), now(), pg_temp.u(174), null, pg_temp.u(1809), 'blue', 'PgTAP Ongoing'),
  (pg_temp.u(1905), pg_temp.u(101), pg_temp.u(1), now(), pg_temp.u(174), null, null, null, null),
  (pg_temp.u(1906), pg_temp.u(101), pg_temp.u(1), now(), pg_temp.u(174), null, pg_temp.u(1809), null, null);
insert into public.uir_mcdo_sends (uir_id, lane, state, incident_day, filed_at, hold_reasons, ai_failures, store_hash, sent_at, sent_attempt_id, response_id) values
  (pg_temp.u(1901), 'new', 'held', '2026-11-01', now(), array['ai_failed'], 2, null, null, null, null),
  (pg_temp.u(1902), 'new', 'skipped_franchise', '2026-11-01', now(), '{}', 0, null, null, null, null),
  (pg_temp.u(1903), 'new', 'received', '2026-11-01', now(), '{}', 0, 'hash-before', null, null, null),
  (pg_temp.u(1904), 'new', 'sending', '2026-11-01', now(), '{}', 0, 'hash-before', null, null, null),   -- (R2-B1) a claimed send is 'sending' before begin_attempt: the worker already holds a hash for the former store
  (pg_temp.u(1905), 'new', 'received', '2026-11-01', now(), '{}', 0, 'hash-before', null, null, null),
  (pg_temp.u(1906), 'new', 'sent', '2026-11-01', now(), '{}', 0, 'hash-before', now(), pg_temp.u(9104), 'pgtap-r3');
update public.uir_mcdo_sends s set chain_group = public.mcdo_chain_group(g.detachment_id, g.risk_category, g.incident_type, public.mcdo_effective_pick(coalesce(g.detachment_id, (select st.detachment_id from public.stores st where st.id = g.store_id)), g.store_id, g.mcdo_store_id))
  from public.guard_uirs g where g.id = s.uir_id and s.uir_id in (select pg_temp.u(n) from unnest(array[1903, 1904]) n);
-- R1-B10: the superseded notice of the source keeps one member an earlier sweep already dropped and one live member
insert into public.doc201_licence_notice_members (outbox_id, employee_id, stage, licence_expiry_date, audience, dropped_reason)
  select o.id, pg_temp.u(1370), 'expired', date '2020-01-01', 'oversight', 'routing' from public.doc201_licence_notice_outbox o where o.batch_key = 'cron:2026-12-01:' || pg_temp.u(9001)
  union all select o.id, pg_temp.u(1321), 'expired', date '2020-01-01', 'oversight', null::text from public.doc201_licence_notice_outbox o where o.batch_key = 'cron:2026-12-01:' || pg_temp.u(9001);

-- ===== PR 3 fixtures (#2924 unblock). Sites 200..260, guard u2001, McDo stores u2061.. u2431 ===========================================================================
create function pg_temp.seed(p_tbl text, p_ov jsonb) returns void language plpgsql as $$
declare c record; cols text[] := '{}'; vals text[] := '{}'; v text; k text;
begin
  for c in select a.attname::text as col, t.typname::text as typ from pg_attribute a join pg_type t on t.oid = a.atttypid
            where a.attrelid = ('public.' || p_tbl)::regclass and a.attnum > 0 and not a.attisdropped and a.attnotnull and not a.atthasdef and a.attgenerated = '' and a.attidentity = '' order by a.attnum loop
    if p_ov ? c.col then continue; end if;
    v := (select (regexp_match(pg_get_constraintdef(o.oid), '\(' || c.col || ' = ANY \(ARRAY\[''([^'']+)'''))[1] from pg_constraint o
           where o.conrelid = ('public.' || p_tbl)::regclass and o.contype = 'c' and pg_get_constraintdef(o.oid) ~ ('\(' || c.col || ' = ANY') limit 1);
    if v is not null then v := quote_literal(v);
    else v := case c.typ when 'uuid' then 'gen_random_uuid()' when 'text' then '''x''' when 'date' then 'current_date' when 'timestamptz' then 'now()' when 'bool' then 'false' when 'jsonb' then '''{}''::jsonb'
                         when '_int8' then '''{}''::bigint[]' when '_date' then 'array[current_date]' when '_text' then '''{}''::text[]' when '_uuid' then '''{}''::uuid[]' else '1' end; end if;
    cols := cols || quote_ident(c.col); vals := vals || v;
  end loop;
  for k in select jsonb_object_keys(p_ov) loop
    cols := cols || quote_ident(k); vals := vals || quote_literal(p_ov ->> k);
  end loop;
  execute format('insert into public.%I (%s) values (%s)', p_tbl, array_to_string(cols, ','), array_to_string(vals, ','));
end $$;
create function pg_temp.cnt(p_tbl text, p_col text, p_site uuid) returns int language plpgsql as $$ declare n int; begin execute format('select count(*)::int from public.%I where %I = $1', p_tbl, p_col) into n using p_site; return n; end $$;
insert into public.detachments (id, name, area, city, client_id, parent_detachment_id, is_main_office, status, end_date)
select pg_temp.u(n), 'pgTAP merge site ' || n, case when n = 214 then 'Visayas' else 'NCR' end, 'Pgtap City', case when n in (202, 203, 204, 205) then pg_temp.u(901) end, null, n = 221, case when n = 224 then 'terminated' else 'operational' end, case when n = 224 then date '2020-01-01' end
  from generate_series(200, 261) n;
update public.detachments set parent_detachment_id = pg_temp.u(212) where id = pg_temp.u(213);
update public.detachments set parent_detachment_id = pg_temp.u(215) where id = pg_temp.u(216);
update public.detachments set parent_detachment_id = pg_temp.u(218) where id = pg_temp.u(217);
update public.detachments set parent_detachment_id = pg_temp.u(219) where id = pg_temp.u(220);
update public.detachments set parent_detachment_id = pg_temp.u(222) where id = pg_temp.u(223);
update public.detachments set parent_detachment_id = pg_temp.u(225) where id in (pg_temp.u(226), pg_temp.u(227));
update public.detachments set parent_detachment_id = pg_temp.u(228) where id = pg_temp.u(229);
insert into public.employees (id, employee_type, full_name, guard_code, detachment_id) values (pg_temp.u(2001), 'guard', 'MG PR3 guard', 'MG-2001', pg_temp.u(200));
-- one row that used to block the merge, at the source u200 (finished states where the table has them: a closed AWOL case)
select pg_temp.seed('arrival_discipline_escalations', jsonb_build_object('guard_id', pg_temp.u(2001), 'detachment_id', pg_temp.u(200), 'filed_by', pg_temp.u(1)));
select pg_temp.seed('awol_cases', jsonb_build_object('employee_id', pg_temp.u(2001), 'detachment_id', pg_temp.u(200), 'closed_at', now(), 'outcome', 'returned'));
select pg_temp.seed('guard_movement_reports', jsonb_build_object('id', pg_temp.u(2020), 'guard_id', pg_temp.u(2001), 'submitted_by', pg_temp.u(1), 'detachment_id', pg_temp.u(201), 'borrowed_to_detachment_id', pg_temp.u(200)));
select pg_temp.seed('deployment_soundoffs', jsonb_build_object('guard_id', pg_temp.u(2001), 'detachment_id', pg_temp.u(200), 'recorded_by', pg_temp.u(1), 'movement_id', pg_temp.u(2020)));
select pg_temp.seed('employee_offenses', jsonb_build_object('employee_id', pg_temp.u(2001), 'detachment_id', pg_temp.u(200)));
select pg_temp.seed('ias_records', jsonb_build_object('guard_id', pg_temp.u(2001), 'detachment_id', pg_temp.u(200), 'filed_by', pg_temp.u(1)));
select pg_temp.seed('manhour_documents', jsonb_build_object('detachment_id', pg_temp.u(200), 'uploaded_by', pg_temp.u(1)));
select pg_temp.seed('single_post_recon_escalations', jsonb_build_object('guard_id', pg_temp.u(2001), 'detachment_id', pg_temp.u(200), 'filed_by', pg_temp.u(1)));
select pg_temp.seed('biometric_import_batches', jsonb_build_object('id', pg_temp.u(2010), 'detachment_id', pg_temp.u(200), 'uploaded_by', pg_temp.u(1), 'status', 'ready'));
select pg_temp.seed('biometric_scans', jsonb_build_object('import_batch_id', pg_temp.u(2010), 'detachment_id', pg_temp.u(200)));
select pg_temp.seed('biometric_scan_events', jsonb_build_object('import_batch_id', pg_temp.u(2010), 'detachment_id', pg_temp.u(200), 'guard_id', pg_temp.u(2001)));
select pg_temp.seed('dar_entries', jsonb_build_object('id', pg_temp.u(2030), 'detachment_id', pg_temp.u(201)));
select pg_temp.seed('dar_relief_coverage', jsonb_build_object('dar_entry_id', pg_temp.u(2030), 'relief_guard_id', pg_temp.u(2001), 'source_detachment_id', pg_temp.u(200)));
-- C6: both sites have a live DMC for the same period (202 -> 203); allow: the kept site's is voided (204 -> 205)
select pg_temp.seed('dmc_documents', jsonb_build_object('detachment_id', pg_temp.u(202), 'client_id', pg_temp.u(901), 'period_code', 'P1', 'period_type', 'payroll'));
select pg_temp.seed('dmc_documents', jsonb_build_object('detachment_id', pg_temp.u(203), 'client_id', pg_temp.u(901), 'period_code', 'P1', 'period_type', 'payroll'));
select pg_temp.seed('dmc_documents', jsonb_build_object('detachment_id', pg_temp.u(204), 'client_id', pg_temp.u(901), 'period_code', 'P1', 'period_type', 'payroll'));
select pg_temp.seed('dmc_documents', jsonb_build_object('detachment_id', pg_temp.u(205), 'client_id', pg_temp.u(901), 'period_code', 'P1', 'period_type', 'payroll', 'voided_at', now()));
-- C7: both linked (206 -> 207); src linked + dst unmarked (208 -> 209); src linked + dst roving with a held, a sent and a received report (210 -> 211); forged-setting cases 240 -> 241 (definer), 242 -> 243 (session role)
insert into public.mcdo_stores (id, store_code, store_name, detachment_id) values
  (pg_temp.u(2061), 'PGT-2061', 'pgTAP C7 a', pg_temp.u(206)), (pg_temp.u(2071), 'PGT-2071', 'pgTAP C7 b', pg_temp.u(207)), (pg_temp.u(2081), 'PGT-2081', 'pgTAP link moves', pg_temp.u(208)),
  (pg_temp.u(2101), 'PGT-2101', 'pgTAP linked src', pg_temp.u(210)), (pg_temp.u(2111), 'PGT-2111', 'pgTAP roving list store', null), (pg_temp.u(2401), 'PGT-2401', 'pgTAP forged list (b)', null),
  (pg_temp.u(2411), 'PGT-2411', 'pgTAP forged src link (b)', pg_temp.u(240)), (pg_temp.u(2421), 'PGT-2421', 'pgTAP forged list (a)', null), (pg_temp.u(2431), 'PGT-2431', 'pgTAP forged src link (a)', pg_temp.u(242));
insert into public.mcdo_detachment_recon (detachment_id, classification) values (pg_temp.u(211), 'roving'), (pg_temp.u(241), 'roving'), (pg_temp.u(243), 'roving');
insert into public.mcdo_roving_stores (detachment_id, mcdo_store_id) values (pg_temp.u(211), pg_temp.u(2111)), (pg_temp.u(241), pg_temp.u(2401)), (pg_temp.u(243), pg_temp.u(2421));
insert into public.guard_uirs (id, guard_id, submitted_by, incident_date, detachment_id, mcdo_store_id, risk_category, incident_type) values
  (pg_temp.u(2112), pg_temp.u(101), pg_temp.u(1), now(), pg_temp.u(211), pg_temp.u(2111), 'blue', 'PgTAP Ongoing'), (pg_temp.u(2113), pg_temp.u(101), pg_temp.u(1), now(), pg_temp.u(211), pg_temp.u(2111), 'blue', 'PgTAP Ongoing'),
  (pg_temp.u(2114), pg_temp.u(101), pg_temp.u(1), now(), pg_temp.u(211), pg_temp.u(2111), 'blue', 'PgTAP Ongoing'),
  (pg_temp.u(2411), pg_temp.u(101), pg_temp.u(1), now(), pg_temp.u(241), pg_temp.u(2401), null, null), (pg_temp.u(2431), pg_temp.u(101), pg_temp.u(1), now(), pg_temp.u(243), pg_temp.u(2421), null, null);
insert into public.uir_mcdo_sends (uir_id, lane, state, incident_day, filed_at, hold_reasons, sent_at, sent_attempt_id, response_id, store_hash) values
  (pg_temp.u(2112), 'new', 'held', '2026-11-01', now(), array['ai_failed'], null, null, null, null),
  (pg_temp.u(2113), 'new', 'sent', '2026-11-01', now(), '{}', now(), pg_temp.u(9111), 'pgtap-pr3', null),
  (pg_temp.u(2114), 'new', 'received', '2026-11-01', now(), '{}', null, null, null, 'hash-before'),
  (pg_temp.u(2411), 'new', 'held', '2026-11-01', now(), array['ai_failed'], null, null, null, null), (pg_temp.u(2431), 'new', 'held', '2026-11-01', now(), array['ai_failed'], null, null, null, null);
update public.uir_mcdo_sends s set chain_group = public.mcdo_chain_group(g.detachment_id, g.risk_category, g.incident_type, public.mcdo_effective_pick(g.detachment_id, g.store_id, g.mcdo_store_id))
  from public.guard_uirs g where g.id = s.uir_id and s.uir_id in (select pg_temp.u(n) from unnest(array[2112, 2113, 2114]) n);
-- C8: a child (213) of 212 whose area differs from the kept site 214; the kept site 217 is itself a sub of 218 (child 216 of 215); the kept site 221 is the main office (child 220 of 219); a live child 223 under a past-dated kept site 224 (parent 222)
-- allow: the kept site 226 is one of 225's children and 227 the other (-> 226 main, 227 under it); 229 is the only child of 228 and the kept site
-- D2: same sheet row (230 -> 231), different rows (232 -> 233), kept site unlinked (234 -> 235)
insert into public.master_sheet_links (sheet_row_id, detachment_id) values ('pgtap-d2-a', pg_temp.u(230)), ('pgtap-d2-a', pg_temp.u(231)), ('pgtap-d2-b', pg_temp.u(232)), ('pgtap-d2-c', pg_temp.u(233)), ('pgtap-d2-d', pg_temp.u(234));
-- biometric collision (236 -> 237): the same guard, day, shift and type is live at both; a second source row does not collide
select pg_temp.seed('biometric_import_batches', jsonb_build_object('id', pg_temp.u(2360), 'detachment_id', pg_temp.u(236), 'uploaded_by', pg_temp.u(1), 'status', 'ready'));
select pg_temp.seed('biometric_violations', jsonb_build_object('id', pg_temp.u(2361), 'import_batch_id', pg_temp.u(2360), 'detachment_id', pg_temp.u(236), 'guard_id', pg_temp.u(2001), 'work_date', '2026-11-01', 'shift', 'DS', 'violation_type', 'no_time_in'));
select pg_temp.seed('biometric_violations', jsonb_build_object('id', pg_temp.u(2362), 'import_batch_id', pg_temp.u(2360), 'detachment_id', pg_temp.u(237), 'guard_id', pg_temp.u(2001), 'work_date', '2026-11-01', 'shift', 'DS', 'violation_type', 'no_time_in'));
select pg_temp.seed('biometric_violations', jsonb_build_object('id', pg_temp.u(2363), 'import_batch_id', pg_temp.u(2360), 'detachment_id', pg_temp.u(236), 'guard_id', pg_temp.u(2001), 'work_date', '2026-11-02', 'shift', 'DS', 'violation_type', 'no_time_in'));
-- R1 fixes. B1: a live DMC with a saved file at the source (246 -> 247) is refused; B3: a decided source violation meets a pending kept one (250 -> 251); B6: a linked source into an unlinked kept site that still holds
-- a legacy store code (252 -> 253); B2: a recent 'ingesting' biometric batch at the source (254 -> 255) is refused, a stale one (256 -> 257) is not
select pg_temp.seed('dmc_documents', jsonb_build_object('detachment_id', pg_temp.u(246), 'client_id', pg_temp.u(901), 'period_code', 'P1', 'period_type', 'payroll', 'pdf_path', pg_temp.u(246)::text || '/P1/payroll/unsigned-1.pdf'));
select pg_temp.seed('biometric_import_batches', jsonb_build_object('id', pg_temp.u(2500), 'detachment_id', pg_temp.u(250), 'uploaded_by', pg_temp.u(1), 'status', 'ready'));
select pg_temp.seed('biometric_violations', jsonb_build_object('id', pg_temp.u(2501), 'import_batch_id', pg_temp.u(2500), 'detachment_id', pg_temp.u(250), 'guard_id', pg_temp.u(2001), 'work_date', '2026-11-03', 'shift', 'DS', 'violation_type', 'no_time_in', 'status', 'escalated'));
select pg_temp.seed('biometric_violations', jsonb_build_object('id', pg_temp.u(2502), 'import_batch_id', pg_temp.u(2500), 'detachment_id', pg_temp.u(251), 'guard_id', pg_temp.u(2001), 'work_date', '2026-11-03', 'shift', 'DS', 'violation_type', 'no_time_in', 'status', 'pending'));
insert into public.mcdo_stores (id, store_code, store_name, detachment_id) values (pg_temp.u(2520), 'PGT-2520', 'pgTAP legacy code store', pg_temp.u(252));
update public.detachments set store_code = 'LEGACY-253' where id = pg_temp.u(253);
select pg_temp.seed('biometric_import_batches', jsonb_build_object('id', pg_temp.u(2540), 'detachment_id', pg_temp.u(254), 'uploaded_by', pg_temp.u(1), 'status', 'ingesting', 'uploaded_at', (now() - interval '5 minutes')::text));
select pg_temp.seed('biometric_import_batches', jsonb_build_object('id', pg_temp.u(2560), 'detachment_id', pg_temp.u(256), 'uploaded_by', pg_temp.u(1), 'status', 'ingesting', 'uploaded_at', (now() - interval '3 hours')::text));
-- R2-B1: the row holding an IAS case wins its pair whatever the other row's status: an escalated source row with a case (258 -> 259) meets an acknowledged kept one; both rows with a case (260 -> 261) refuses
select pg_temp.seed('ias_records', jsonb_build_object('id', pg_temp.u(2580), 'guard_id', pg_temp.u(2001), 'detachment_id', pg_temp.u(258), 'filed_by', pg_temp.u(1)));
select pg_temp.seed('ias_records', jsonb_build_object('id', pg_temp.u(2600), 'guard_id', pg_temp.u(2001), 'detachment_id', pg_temp.u(260), 'filed_by', pg_temp.u(1)));
select pg_temp.seed('ias_records', jsonb_build_object('id', pg_temp.u(2610), 'guard_id', pg_temp.u(2001), 'detachment_id', pg_temp.u(261), 'filed_by', pg_temp.u(1)));
select pg_temp.seed('biometric_import_batches', jsonb_build_object('id', pg_temp.u(2581), 'detachment_id', pg_temp.u(258), 'uploaded_by', pg_temp.u(1), 'status', 'ready'));
select pg_temp.seed('biometric_violations', jsonb_build_object('id', pg_temp.u(2582), 'import_batch_id', pg_temp.u(2581), 'detachment_id', pg_temp.u(258), 'guard_id', pg_temp.u(2001), 'work_date', '2026-11-04', 'shift', 'DS', 'violation_type', 'no_time_in', 'status', 'escalated', 'ias_id', pg_temp.u(2580)));
select pg_temp.seed('biometric_violations', jsonb_build_object('id', pg_temp.u(2583), 'import_batch_id', pg_temp.u(2581), 'detachment_id', pg_temp.u(259), 'guard_id', pg_temp.u(2001), 'work_date', '2026-11-04', 'shift', 'DS', 'violation_type', 'no_time_in', 'status', 'acknowledged'));
select pg_temp.seed('biometric_import_batches', jsonb_build_object('id', pg_temp.u(2601), 'detachment_id', pg_temp.u(260), 'uploaded_by', pg_temp.u(1), 'status', 'ready'));
select pg_temp.seed('biometric_violations', jsonb_build_object('id', pg_temp.u(2602), 'import_batch_id', pg_temp.u(2601), 'detachment_id', pg_temp.u(260), 'guard_id', pg_temp.u(2001), 'work_date', '2026-11-05', 'shift', 'DS', 'violation_type', 'no_time_in', 'status', 'escalated', 'ias_id', pg_temp.u(2600)));
select pg_temp.seed('biometric_violations', jsonb_build_object('id', pg_temp.u(2603), 'import_batch_id', pg_temp.u(2601), 'detachment_id', pg_temp.u(261), 'guard_id', pg_temp.u(2001), 'work_date', '2026-11-05', 'shift', 'DS', 'violation_type', 'no_time_in', 'status', 'escalated', 'ias_id', pg_temp.u(2610)));
set local session_replication_role = origin;


-- saved pre-merge images for the recovery tests
create temp table pre_dar as select pg_temp.u(2) as dst, d.d, public.dar_owns_hours(pg_temp.u(2), d.d) as dst_owned, public.dar_owns_hours(pg_temp.u(1), d.d) as src_owned
  from (values ('2026-10-15'::date), ('2026-11-20'), ('2026-12-01')) d(d);
create temp table pre_roster as select * from public.detachment_roster_snapshots where detachment_id = pg_temp.u(1) and snapshot_date = '2026-11-01';
create temp table pre_mh_src as select * from public.manhour_period_totals where detachment_id = pg_temp.u(1) and period_start = '2026-11-01';
create temp table pre_mh_dst as select * from public.manhour_period_totals where detachment_id = pg_temp.u(2) and period_start = '2026-11-01';
create temp table pre_draft_q as select * from public.inspection_questions where id = pg_temp.u(772);
-- the send rows of the reports the McDo carry-over cases move (state, flags and counters must not change)
create temp table pre3_sends as select * from public.uir_mcdo_sends where uir_id in (select pg_temp.u(n) from unnest(array[2112, 2113, 2114]) n);
create temp table pre_sends as select * from public.uir_mcdo_sends where uir_id in (select pg_temp.u(n) from unnest(array[1402, 1421, 1422, 1423, 1424, 1441, 1442]) n);

-- ===== sentinel: nothing is written before the checks end ===========================================================================================================
create function public.pgtap_merge_sentinel() returns trigger language plpgsql as $$ begin raise exception 'SENTINEL %', tg_table_name; end $$;
do $$
declare t text;
begin
  for t in select distinct tbl from cat where tag not in ('pr2', 'pr3') union select unnest(array['employee_document_records', 'dar_payroll_claims', 'detachment_merges', 'detachment_merge_rows', 'licence_posting_grants', 'licence_applied_ops', 'licence_status_changes', 'doc201_licence_notice_outbox', 'doc201_licence_notice_members', 'guard_request_coguard_votes', 'guard_request_licence_overrides'])
  loop
    execute format('create trigger zz_pgtap_sentinel before insert or update or delete on public.%I for each statement execute function public.pgtap_merge_sentinel()', t);
  end loop;
end $$;

-- catches: a merge that moves rows before it has finished refusing; each refusal names the admin's next step and never the sentinel
select is(pg_temp.merr(pg_temp.u(999), pg_temp.u(2)), 'Detachment ' || pg_temp.u(999) || ' was not found — check the ID.', 'C1 refusal: a missing source site');
select is(pg_temp.merr(pg_temp.u(2), pg_temp.u(998)), 'Detachment ' || pg_temp.u(998) || ' was not found — check the ID.', 'C1 refusal: a missing kept site');
select is(pg_temp.merr(pg_temp.u(5), pg_temp.u(2)), 'Detachment ' || pg_temp.u(5) || ' was not found — check the ID.', 'C1 refusal: a source id that exists nowhere');
select is(pg_temp.merr(pg_temp.u(3), pg_temp.u(4)), 'These sites belong to different clients — they are not duplicates, so they can''t be merged.', 'C2 refusal: different clients');
select is(pg_temp.merr(pg_temp.u(6), pg_temp.u(7)), 'This site has DAR lines — merging it needs a payroll review; not supported.', 'C3 refusal: a DAR handover note');
select is(pg_temp.merr(pg_temp.u(8), pg_temp.u(9)), 'This site has DAR lines — merging it needs a payroll review; not supported.', 'C3 refusal: a DTR cell sourced from DAR');
select is(pg_temp.merr(pg_temp.u(10), pg_temp.u(11)), 'This site has DAR lines — merging it needs a payroll review; not supported.', 'C3 refusal: a DAR payroll claim');
select is(pg_temp.merr(pg_temp.u(12), pg_temp.u(13)), 'This site has DAR lines — merging it needs a payroll review; not supported.', 'C3 refusal: an unresolved DAR claim clash');
select is(pg_temp.merr(pg_temp.u(57), pg_temp.u(58)), 'This site has DAR lines — merging it needs a payroll review; not supported.', 'C3 deny: a decided count-at-attempt clash still waiting for its filing');
select is(pg_temp.merr(pg_temp.u(14), pg_temp.u(15)), 'One site is linked to a McDo store and the other is marked franchise — fix it on the McDo page first.', 'C4 refusal: franchise vs linked');
select is(pg_temp.merr(pg_temp.u(15), pg_temp.u(14)), 'One site is linked to a McDo store and the other is marked franchise — fix it on the McDo page first.', 'C4 refusal: linked vs franchise, the other way round');
-- catches (C5, deny): a source whose supervisor notice is being sent right now (live lease) being merged: its frozen email would go out under the kept site
select is(pg_temp.merr(pg_temp.u(137), pg_temp.u(138)), 'A licence notice for this site is being sent right now — run the merge again in a few minutes.', 'C5 refusal: a supervisor notice in sending with a live lease');
-- catches (C9, deny): an open day-off request left naming a store its guard is not at (a third site, or no site at all)
-- catches (C5, deny): the same with a colliding key at the kept site: the old rule moved or suppressed it; a live lease is refused whether or not it collides
select is(pg_temp.merr(pg_temp.u(156), pg_temp.u(157)), 'A licence notice for this site is being sent right now — run the merge again in a few minutes.', 'C5 refusal: a live lease whose key collides at the kept site');
select is(pg_temp.merr(pg_temp.u(35), pg_temp.u(36)), 'An open day-off request at this site is for a guard who is not at the kept site — decide or cancel it first.', 'C9 refusal: the request subject is at a third site');
select is(pg_temp.merr(pg_temp.u(38), pg_temp.u(39)), 'An open day-off request at this site is for a guard who is not at the kept site — decide or cancel it first.', 'C9 refusal: the request subject has no site');
select is(pg_temp.merr(pg_temp.u(1), pg_temp.u(1)), 'src and dst are equal', 'the same site twice is refused');
select is(pg_temp.sqlstate_of('select public.merge_detachment(null, null)'), 'P0001', 'a null id is refused');
-- catches (PR 3, deny): each new refusal says what to do first and writes nothing (the sentinel is still attached to every table the merge writes)
select is(pg_temp.merr(pg_temp.u(202), pg_temp.u(203)), 'Both sites have a DMC for the same period — void one first.', 'C6 refusal: a live DMC for the same period at both sites');
select is(pg_temp.merr(pg_temp.u(206), pg_temp.u(207)), 'Both sites are linked to a McDo store — unlink one on the McDo page first.', 'C7 refusal: both sites linked to a McDo store');
select is(pg_temp.merr(pg_temp.u(212), pg_temp.u(214)), 'The old site has sub-detachments that can''t move under the kept site (a sub-detachment has a different company or area than the kept site) — move or unlink them first.', 'C8 refusal: a child whose area differs from the kept site');
select is(pg_temp.merr(pg_temp.u(215), pg_temp.u(217)), 'The old site has sub-detachments that can''t move under the kept site (the kept site is itself a sub-detachment) — move or unlink them first.', 'C8 refusal: the kept site has a parent other than the source');
select is(pg_temp.merr(pg_temp.u(219), pg_temp.u(221)), 'The old site has sub-detachments that can''t move under the kept site (the kept site is the Eaglewatch main office) — move or unlink them first.', 'C8 refusal: the kept site is the main office');
select is(pg_temp.merr(pg_temp.u(222), pg_temp.u(224)), 'The old site has sub-detachments that can''t move under the kept site (a live sub-detachment needs a live kept site) — move or unlink them first.', 'C8 refusal: a live child under a kept site whose end date has passed (Manila date)');
drop trigger zz_pgtap_sentinel on public.sa_territory_proposal_rows;
do $$
declare t text;
begin
  for t in select distinct tbl from cat where tag not in ('pr2', 'pr3') and tbl <> 'sa_territory_proposal_rows' union select unnest(array['employee_document_records', 'dar_payroll_claims', 'detachment_merges', 'detachment_merge_rows', 'licence_posting_grants', 'licence_applied_ops', 'licence_status_changes', 'doc201_licence_notice_outbox', 'doc201_licence_notice_members', 'guard_request_coguard_votes', 'guard_request_licence_overrides'])
  loop
    execute format('drop trigger zz_pgtap_sentinel on public.%I', t);
  end loop;
end $$;
drop function public.pgtap_merge_sentinel();

-- ===== the merge: src (u1) into dst (u2), both without a client =====================================================================================================
select lives_ok($$select public.merge_detachment(pg_temp.u(1), pg_temp.u(2))$$, 'a merge of two sites with history completes');
-- catches: the source's history cascading away with the site
select is((select count(*)::int from public.detachments where id = pg_temp.u(1)), 0, 'the source site is gone');
select is((select count(*)::int from public.detachment_roster_snapshots where detachment_id = pg_temp.u(2)), 2, 'roster snapshots: the date only the source had moved, the shared date kept the kept site''s row');
select is((select regular_count from public.detachment_roster_snapshots where detachment_id = pg_temp.u(2) and snapshot_date = '2026-11-01'), 9, 'roster snapshot: the kept site''s own row wins a shared date');
select is((select count(*)::int from public.employees where detachment_id = pg_temp.u(2) and id in (pg_temp.u(101), pg_temp.u(102))), 2, 'the source guards now belong to the kept site');
select is((select filing_site_id from public.employee_document_records where id = pg_temp.u(701)), pg_temp.u(2), 'a letter filed at the source follows the merge (#2948)');
-- catches: the manhour totals of a period both sites worked being lost with the source row
select is((select billed_hours || '/' || actual_hours || '/' || coalesce(temporary_hours::text, 'null') from public.manhour_period_totals where detachment_id = pg_temp.u(2) and period_start = '2026-11-01'), '15/12/null', 'manhour hours of a shared period are added; a temporary-hours total one side never computed stays "not computed" (R1-B8)');
select is((select billed_hours || '/' || actual_hours || '/' || coalesce(temporary_hours::text, 'null') from public.manhour_period_totals where detachment_id = pg_temp.u(2) and period_start = '2026-11-16'), '7/7/1', 'manhour: when both sides computed temporary hours they are added');
select is((select count(*)::int from public.manhour_period_totals where detachment_id = pg_temp.u(2)), 2, 'a manhour period only the source had moved over');
-- catches: today's 23505 on a review both sites have, and a decided review being replaced by a pending one
select is((select review_status from public.unmanned_post_reviews where detachment_id = pg_temp.u(2) and work_date = '2026-11-01'), 'approved', 'unmanned review: the decided source review beats the pending kept one');
select is((select review_status from public.unmanned_post_reviews where detachment_id = pg_temp.u(2) and work_date = '2026-11-02'), 'approved', 'unmanned review: otherwise the kept site''s review wins');
select is((select shift || claimed_at::date::text from public.dq_notify_claims where detachment_id = pg_temp.u(2)), 'day2026-11-02', 'the later notify claim is kept');
select is((select count(*)::int from public.branch_guard_slots where detachment_id = pg_temp.u(2)), 2, 'branch slots: slot 1 kept, slot 2 moved');
-- supervisors: Q3 and the same-person rule
select is((select array_agg(employee_id order by employee_id) from public.detachment_supervisors where detachment_id = pg_temp.u(2)), array[pg_temp.u(112), pg_temp.u(113), pg_temp.u(114)], 'supervisors: the kept site keeps its Security Assistant, the source one is removed, a person at both stays once');
-- allowance: survivor wins
select is((select effective_from::text || '..' || effective_to::text from public.detachment_supervisor_allowance where detachment_id = pg_temp.u(2) and employee_id = pg_temp.u(113) and effective_to is not null), '2026-09-01..2026-09-30', 'allowance: the source range before the kept range moves, closed the day before it');
select is((select count(*)::int from public.detachment_supervisor_allowance where detachment_id = pg_temp.u(2) and employee_id = pg_temp.u(113) and effective_to is null and effective_from = '2026-10-01'), 1, 'allowance: the kept site''s open row is unchanged');
select is((select count(*)::int from public.detachment_supervisor_allowance where employee_id = pg_temp.u(114)), 1, 'allowance: a source range fully covered by the kept site''s is not moved');
-- posts
select is((select post_code from public.detachment_posts where detachment_id = pg_temp.u(2) and post_name = 'Src main gate'), 'DS-01-M1', 'post: a clashing code becomes DS-01-M1');
select is((select display_order from public.detachment_posts where detachment_id = pg_temp.u(2) and post_name = 'Src main gate'), 60, 'post: display order goes after the kept site''s last');
select is((select command_role from public.detachment_posts where detachment_id = pg_temp.u(2) and post_name = 'Src main gate'), null, 'post: the command role the kept site already holds is dropped');
select is((select name from public.dar_templates where detachment_id = pg_temp.u(2) and name like 'Std (from Src Site) _'), 'Std (from Src Site) 2', 'dar template: a name taken twice gets the number');
select is((select count(*)::int from public.detachment_duplicate_dismissals), 3, 'duplicate dismissals: the self pair and the duplicate are gone, the other pair is re-pointed');
select is((select count(*)::int from public.detachment_duplicate_dismissals where detachment_a_id = pg_temp.u(2) and detachment_b_id = pg_temp.u(41)), 1, 'duplicate dismissal: re-sorted onto the kept site');
select is((select count(*)::int from public.detachment_grouping_dismissals), 1, 'grouping dismissals: the self pair is dropped, the other re-pointed');
-- twin SA visit
select is((select deleted_at is not null from public.sa_inspections_det where id = pg_temp.u(721)), true, 'the source SA visit with a twin at the kept site is trashed');
select is((select detachment_id from public.sa_inspections_det where id = pg_temp.u(723)), pg_temp.u(2), 'the other SA visit moved over');
-- catches: a visit trashed that no live guard calls a duplicate (other form), and a cross-form SP twin left to fail the move on the guard
select is((select deleted_at is null and detachment_id = pg_temp.u(2) from public.sa_inspections_planet_sports_det where id = pg_temp.u(724)), true, 'the same key on the OTHER det form is not a twin: the visit moves live');
select is((select deleted_at is null and store_id = pg_temp.u(2) from public.sa_inspections_sp where id = pg_temp.u(728)), true, 'a det visit with the same key is not a twin of an SP visit: it moves live');
select is((select deleted_at is not null from public.sa_inspections_sp where id = pg_temp.u(726)), true, 'an SP visit whose twin is on the other SP form at the kept site is trashed');
select is((select count(*)::int from public.detachment_merge_rows r join public.detachment_merges m on m.id = r.merge_id where m.src_id = pg_temp.u(1) and r.action = 'trashed' and r.table_name like 'sa_inspections%'), 2, 'only the two real twins are recorded as trashed');
-- territory rows under the exemption
select is((select count(*)::int from public.sa_territory_proposal_rows where detachment_id = pg_temp.u(2)), 3, 'territory rows of draft, applied and discarded proposals moved; the duplicate in the draft was dropped');
-- post proposals
-- catches (allow, owner 12-05): history the merge closes, re-stamps or renames: a rejected proposal and a named template at the source move to the kept site exactly as they were, and the kept site's open draft is left alone
select is((select string_agg(id::text || '/' || detachment_id::text || '/' || status || '/' || coalesce(reject_reason, '') || '/' || coalesce(template_name, ''), ' ' order by id) from public.detachment_post_proposals where id in (pg_temp.u(741), pg_temp.u(742), pg_temp.u(7411))),
  pg_temp.u(741)::text || '/' || pg_temp.u(2)::text || '/rejected/history/ ' || pg_temp.u(742)::text || '/' || pg_temp.u(2)::text || '/draft// ' || pg_temp.u(7411)::text || '/' || pg_temp.u(2)::text || '/draft//Src template',
  'history moves unchanged: a rejected proposal and a template follow the merge, the kept site''s open draft stays');
select is((select count(*)::int from public.detachment_merge_rows r where r.table_name = 'detachment_post_proposals' and r.row_id in (pg_temp.u(741)::text, pg_temp.u(742)::text, pg_temp.u(7411)::text)), 0, 'nothing is recorded as rewritten for them: the merge changed none of those rows but the site');
-- inspection template
select is((select count(*)::int from public.inspection_templates where detachment_id = pg_temp.u(2)), 1, 'one inspection template survives');
select is((select template_id from public.inspection_template_versions where id = pg_temp.u(761)), pg_temp.u(752), 'the source published version now belongs to the kept template');
select is((select version_no from public.inspection_template_versions where id = pg_temp.u(761)), 3, 'its version number is above the kept site''s highest');
select is((select current_version_id from public.inspection_templates where id = pg_temp.u(752)), pg_temp.u(763), 'the kept template keeps its current version');
select is((select count(*)::int from public.inspection_template_versions where id = pg_temp.u(762)), 0, 'the source draft is dropped when the kept site has one');
select is((select version_id from public.inspection_questions where id = pg_temp.u(771)), pg_temp.u(761), 'a published question keeps its id and version');
select is((select template_version_id from public.inspection_submissions where id = pg_temp.u(781)), pg_temp.u(761), 'a submission still points at the version it was filed against');
select is((select detachment_id from public.inspection_submissions where id = pg_temp.u(781)), pg_temp.u(2), 'a submission moved to the kept site');
-- master sheet difference
select is((select resolved_at is not null from public.master_sheet_differences where id = pg_temp.u(711)), true, 'a source difference already open at the kept site is resolved');
select is((select detachment_id from public.master_sheet_differences where id = pg_temp.u(711)), pg_temp.u(2), '... and moved');
-- catches: a NULL sheet row id at the source and an empty one at the kept site (one key in the open-key index) failing the move with a unique violation (R1-B17)
select is((select resolved_at is not null from public.master_sheet_differences where id = pg_temp.u(713)), true, 'a source difference with a NULL sheet row id is resolved against the kept site''s empty one');
-- catches: a moved main snapshot of the source losing its figures because its pool still names the deleted site (readSnapshotAtom reads that as a sub-site) (R1-B7)
select is((select detachment_id::text || '/' || pool_detachment_id::text from public.demand_snapshots where snapshot_date = '2026-11-02' and detachment_id = pg_temp.u(2)), pg_temp.u(2)::text || '/' || pg_temp.u(2)::text, 'a source-only demand snapshot is still its own pool main after the move');
-- catches: the other members of the source's pool still naming the deleted site as their pool, so the pooled total of a past day reads as unavailable (R2-B4): on the date the source's row moved and on the one it was dropped
select is((select string_agg(pool_detachment_id::text, ',' order by snapshot_date) from public.demand_snapshots where detachment_id = pg_temp.u(41)), pg_temp.u(2)::text || ',' || pg_temp.u(2)::text, 'demand snapshots: the other pool members follow the pool main to the kept site on every date');
-- catches: a moved post whose display order was overwritten with no record (R1-B12)
select is((select r.row ->> 'display_order' from public.detachment_merge_rows r join public.detachment_merges m on m.id = r.merge_id where m.src_id = pg_temp.u(1) and r.table_name = 'detachment_posts' and r.row_id = pg_temp.u(790)::text), '5', 'recovery: a post whose only change was its display order is recorded with the original one');
-- catches: the source template recorded after its current version was cleared, and re-parented versions with no pre-image (R1-B11)
select is((select r.row ->> 'current_version_id' from public.detachment_merge_rows r where r.table_name = 'inspection_templates' and r.action = 'deleted' and r.row_id = pg_temp.u(751)::text), pg_temp.u(761)::text, 'recovery: the source template is recorded with its current version');
select is((select (r.row ->> 'template_id') || '/' || (r.row ->> 'version_no') from public.detachment_merge_rows r where r.table_name = 'inspection_template_versions' and r.action = 'before_update' and r.row_id = pg_temp.u(761)::text), pg_temp.u(751)::text || '/1', 'recovery: a re-parented version is recorded with its original template and number');

-- the merge record
select is((select count(*)::int from public.detachment_merges where src_id = pg_temp.u(1) and dst_id = pg_temp.u(2) and merge_txid = txid_current()), 1, 'merge record: one row for this transaction');
select is((select src_name || '|' || (src_snapshot ->> 'name') from public.detachment_merges where src_id = pg_temp.u(1)), 'Src Site|Src Site', 'merge record: the source site''s name and snapshot');
select is((select count(*)::int from public.detachment_merge_rows r join public.detachment_merges m on m.id = r.merge_id where m.src_id = pg_temp.u(1) and r.table_name = 'detachment_dar_hours_history'), 1, 'archived: the source''s DAR hours history is recorded');
select is((select count(*)::int from public.detachment_dar_hours_history where detachment_id = pg_temp.u(2)), 0, 'DAR ownership of the kept site is unchanged (no history rows added)');
-- catches: the merge handing src's DAR ownership to the kept site (its sound-offs would stop counting there) or dropping a moved sound-off's DTR hours
select is((select string_agg(src_owned::text, ',' order by d) from pre_dar), 'true,true,true', 'before: the source owns 10-15 (closed period), 11-20 and 12-01 (open period)');
select is((select string_agg(dst_owned::text, ',' order by d) from pre_dar), 'false,false,false', 'before: the kept site owns none of those dates');
select is((select string_agg(public.dar_owns_hours(p.dst, p.d)::text, ',' order by p.d) from pre_dar p), (select string_agg(dst_owned::text, ',' order by d) from pre_dar), 'DAR ownership of the kept site is the same after the merge for every date the source owned');
select is((select string_agg(h.detachment_id::text, ',') from public.detachment_dar_hours_history h where h.detachment_id in (pg_temp.u(1), pg_temp.u(2))), null, 'no DAR history row is left for either site');
select is((select string_agg(detachment_id::text || '/' || source || '/' || status || '/' || hours_worked::text, ',' order by work_date) from public.dtr_entries where guard_id = pg_temp.u(102) and work_date in ('2026-10-15', '2026-11-20')), pg_temp.u(2)::text || '/soundoff/present/8.00,' || pg_temp.u(2)::text || '/soundoff/present/6.00', 'the moved sound-offs re-derive into DTR cells at the kept site with their hours');
-- recovery: rows rebuilt from the record alone equal the pre-merge rows
select is((select r.row from public.detachment_merge_rows r where r.table_name = 'detachment_roster_snapshots'), (select to_jsonb(p) from pre_roster p), 'recovery: the deleted source roster snapshot is rebuilt from the record');
select is((select r.row from public.detachment_merge_rows r where r.table_name = 'manhour_period_totals' and r.action = 'deleted' and r.row_id = '2026-11-01'), (select to_jsonb(p) from pre_mh_src p), 'recovery: the source manhour row of the summed pair');
select is((select r.row from public.detachment_merge_rows r where r.table_name = 'manhour_period_totals' and r.action = 'before_update' and r.row_id = '2026-11-01'), (select to_jsonb(p) from pre_mh_dst p), 'recovery: the kept site''s manhour row before the sum');
select is((select r.row from public.detachment_merge_rows r where r.table_name = 'inspection_questions'), (select to_jsonb(p) from pre_draft_q p), 'recovery: the dropped draft''s question');
select is((select count(*)::int from public.detachment_merge_rows r where r.table_name = 'inspection_template_versions' and r.row_id = pg_temp.u(762)::text), 1, 'recovery: the dropped draft version');
select is((select summary -> 'recorded' ->> 'detachment_supervisors' from public.detachment_merges where src_id = pg_temp.u(1)), '2', 'merge record summary: counts per table (the Security Assistant and the person already at the kept site)');

-- McDo marks
select lives_ok($$select public.merge_detachment(pg_temp.u(21), pg_temp.u(22))$$, 'McDo (a): a kept site linked to a store, the source roving');
select is((select count(*)::int from public.mcdo_detachment_recon where detachment_id in (pg_temp.u(21), pg_temp.u(22))) + (select count(*)::int from public.mcdo_roving_stores where detachment_id in (pg_temp.u(21), pg_temp.u(22))), 0, 'McDo (a): the roving mark and its list are gone (a store link wins)');
select is((select count(*)::int from public.detachment_merge_rows r join public.detachment_merges m on m.id = r.merge_id where m.src_id = pg_temp.u(21) and r.table_name in ('mcdo_detachment_recon', 'mcdo_roving_stores')), 2, 'McDo (a): the dropped mark and list are in the merge record');
select lives_ok($$select public.merge_detachment(pg_temp.u(23), pg_temp.u(24))$$, 'McDo (b): both roving');
select is((select array_agg(mcdo_store_id order by mcdo_store_id) from public.mcdo_roving_stores where detachment_id = pg_temp.u(24)), array[pg_temp.u(802), pg_temp.u(803), pg_temp.u(804)], 'McDo (b): the lists are combined');
select lives_ok($$select public.merge_detachment(pg_temp.u(25), pg_temp.u(26))$$, 'McDo (c): different marks');
select is((select classification from public.mcdo_detachment_recon where detachment_id = pg_temp.u(26)), 'roving', 'McDo (c): the kept site''s mark wins');
select is((select count(*)::int from public.detachment_merge_rows r join public.detachment_merges m on m.id = r.merge_id where m.src_id = pg_temp.u(25) and r.table_name = 'mcdo_detachment_recon'), 1, 'McDo (c): the dropped mark is recorded');
-- C2 allowed with both clients null (merge above) and C10 allow: only a terminal send
select lives_ok($$select public.merge_detachment(pg_temp.u(27), pg_temp.u(28))$$, 'C10 allow: a report whose send is already sent does not block the merge');
select is((select detachment_id from public.guard_uirs where id = pg_temp.u(902)), pg_temp.u(28), 'a report at the source moved to the kept site (it is no longer nulled)');

-- catches: a Security Assistant by position (or by type) arriving at a kept site that already has one, by the other test (R1-B1)
select lives_ok($$select public.merge_detachment(pg_temp.u(53), pg_temp.u(54))$$, 'SA (a): src SA by type, kept site SA by position');
select is((select array_agg(employee_id) from public.detachment_supervisors where detachment_id = pg_temp.u(54)), array[pg_temp.u(116)], 'SA (a): the source SA is not added beside the kept site''s position-only SA');
select lives_ok($$select public.merge_detachment(pg_temp.u(55), pg_temp.u(56))$$, 'SA (b): src SA by position, kept site SA by type');
select is((select array_agg(employee_id) from public.detachment_supervisors where detachment_id = pg_temp.u(56)), array[pg_temp.u(118)], 'SA (b): the source position-only SA is not added beside the kept site''s SA');

-- catches (allow, owner 12-05): an approved proposal at the source that the merge rewrites on its way: its items keep the stamps they captured (the merge's own post update moves the post's updated_at; a rewrite of the item is gone with the re-stamp rule)
select lives_ok($$select public.merge_detachment(pg_temp.u(69), pg_temp.u(70))$$, 'post proposal: a merge with an approved proposal at the source editing existing posts');
select is((select detachment_id::text || '/' || status from public.detachment_post_proposals where id = pg_temp.u(743)), pg_temp.u(70)::text || '/approved', 'an approved source proposal moves to the kept site as it was');
select is((select array_agg(i.expected_updated_at order by i.id) from public.detachment_post_proposal_items i where i.proposal_id = pg_temp.u(743)), array['2026-11-01 00:00+00', '2026-10-30 00:00+00']::timestamptz[], 'its items keep the stamps they captured, also the one that matched its post');
select is((select count(*)::int from public.detachment_merge_rows r where r.table_name = 'detachment_post_proposal_items'), 0, 'no proposal item is recorded as rewritten by any merge');
-- catches: a source site refused for ever because an office decision for a guard-day it no longer holds was superseded by a newer one (R2-B6; the pending case itself is refused above, u57)
select lives_ok($$select public.merge_detachment(pg_temp.u(71), pg_temp.u(72))$$, 'C3 allow: a count-at-attempt decision that a newer decision for the same guard-day superseded is history');
-- catches: approving a moved proposal restoring a post code or command role the merge changed, which fails the kept site's unique indexes (R2-B3); apply writes COALESCE(item.post_code, post_code) and item.command_role
select lives_ok($$select public.merge_detachment(pg_temp.u(74), pg_temp.u(75))$$, 'post proposal: a merge where a captured code and role collide at the kept site');
select is((select p.post_code || '/' || coalesce(p.command_role, 'none') from public.detachment_posts p where p.id = pg_temp.u(851)), 'P1-M1/none', 'the moved post got the free code and lost the role the kept site holds');
select is(pg_temp.pst(pg_temp.u(744)), 'rejected|history', 'a source rejected proposal moves to the kept site with its status and reason as they were (proposal 744)');
select is((select string_agg(i.post_code || '/' || coalesce(i.command_role, 'none'), ' ' order by i.id) from public.detachment_post_proposal_items i where i.proposal_id = pg_temp.u(744)), 'P1/dc P9/none', 'the closed proposal''s items keep their own codes and roles');
-- catches: a renamed create item landing on a sibling item's own code (R3-B2), and a create item keeping a command role the kept site already holds, which fails detachment_posts_one_dc_per_det / one_adc_per_det on approval (R3-B3, #3052)
select lives_ok($$select public.merge_detachment(pg_temp.u(44), pg_temp.u(45))$$,'post proposal: a merge where create items collide by code and by command role');
select is(pg_temp.pst(pg_temp.u(745)), 'rejected|history', 'a source rejected proposal moves to the kept site with its status and reason as they were (proposal 745)');
select is((select string_agg(i.post_code || '/' || coalesce(i.command_role, 'none'), ' ' order by i.sort_order) from public.detachment_post_proposal_items i where i.proposal_id = pg_temp.u(745)), 'P9/dc P9-M1/none P5/adc', 'the closed proposal''s create items keep their codes and roles');
-- catches: a valid "move the commander" proposal (item 1 clears dc on the old post, item 2 creates the new dc) ending with the replacement stripped of dc, so approval leaves the site without a commander (R4-B3)
select lives_ok($$select public.merge_detachment(pg_temp.u(78), pg_temp.u(79))$$, 'command role transfer: a merge where the kept site has no commander');
select is((select string_agg(coalesce(i.command_role, 'none'), ' ' order by i.sort_order) from public.detachment_post_proposal_items i where i.proposal_id = pg_temp.u(746)), 'none dc', 'the create item keeps dc: the item before it releases the role the moved post held');
select is(pg_temp.pst(pg_temp.u(746)), 'rejected|history', 'a source rejected proposal moves to the kept site with its status and reason as they were (proposal 746)');
-- catches: an update item that gives a role-less post the dc role the kept site holds, which approval refuses (R4-F1); the item before it clears the moved commander post
select lives_ok($$select public.merge_detachment(pg_temp.u(84), pg_temp.u(85))$$, 'command role: a merge where an update item takes the role the kept site holds');
select is(pg_temp.pst(pg_temp.u(747)), 'rejected|history', 'a source rejected proposal moves to the kept site with its status and reason as they were (proposal 747)');
select is((select string_agg(coalesce(i.command_role, 'none'), ' ' order by i.sort_order) from public.detachment_post_proposal_items i where i.proposal_id = pg_temp.u(747)), 'none dc', 'its update item keeps the role it asked for');
-- catches: a create item renamed onto the code a sibling UPDATE item writes back (R4-B4): two proposed posts with one code, refused by validateProposal and the unique index
select lives_ok($$select public.merge_detachment(pg_temp.u(80), pg_temp.u(81))$$, 'post proposal: a merge where a create item clashes and a sibling update item carries the next free code');
select is(pg_temp.pst(pg_temp.u(748)), 'rejected|history', 'a source rejected proposal moves to the kept site with its status and reason as they were (proposal 748)');
select is((select string_agg(i.post_code, ' ' order by i.sort_order) from public.detachment_post_proposal_items i where i.proposal_id = pg_temp.u(748)), 'P9-M1 P9', 'its items keep the codes they ask for');
-- catches: codes that differ by case only (R4-B5): validateProposal compares trim + lower case, so a p9 beside P9, or a generated P9-M1 beside a sibling p9-m1, makes the moved proposal impossible to approve
select lives_ok($$select public.merge_detachment(pg_temp.u(82), pg_temp.u(83))$$, 'post proposal: a merge where codes clash by case only');
select is((select post_code from public.detachment_posts where id = pg_temp.u(870)), 'q1-M1', 'a moved post whose code differs from the kept site''s only by case gets the free code');
select is(pg_temp.pst(pg_temp.u(749)), 'rejected|history', 'a source rejected proposal moves to the kept site with its status and reason as they were (proposal 749)');
select is((select string_agg(i.post_code, ' ' order by i.sort_order) from public.detachment_post_proposal_items i where i.proposal_id = pg_temp.u(749)), 'p9 P9-m1', 'its items keep the codes they ask for');
-- catches (deny, owner 12-05): an open proposal carried to the kept site (two sites' plans cannot both survive) or closed behind the admin's back: a source DRAFT proposal refuses the merge with the way forward, and nothing changes
select is(pg_temp.merr(pg_temp.u(86), pg_temp.u(87)), 'pgTAP merge site 86 has an open post proposal. Approve or reject it (submit a draft first) before merging.', 'a source draft proposal refuses the merge, the kept site having none');
select is((select count(*)::int from public.detachments where id in (pg_temp.u(86), pg_temp.u(87))), 2, 'refused: both sites are still there');
select is((select detachment_id::text || '/' || status || '/' || coalesce(reject_reason, 'none') from public.detachment_post_proposals where id = pg_temp.u(750)), pg_temp.u(86)::text || '/draft/none', 'refused: the draft stays an untouched draft at the source');
select is((select count(*)::int from public.detachment_merges where src_id = pg_temp.u(86)), 0, 'refused: no merge record is left behind');
-- catches (deny): the same for a SUBMITTED proposal (the open set is draft and submitted)
select is(pg_temp.merr(pg_temp.u(94), pg_temp.u(95)), 'pgTAP merge site 94 has an open post proposal. Approve or reject it (submit a draft first) before merging.', 'a source submitted proposal refuses the merge');
select is((select count(*)::int from public.detachments where id in (pg_temp.u(94), pg_temp.u(95))) || '/' || (select status from public.detachment_post_proposals where id = pg_temp.u(1754)) || '/' || (select count(*)::int from public.detachment_merges where src_id = pg_temp.u(94)), '2/submitted/0', 'refused: both sites, the submitted proposal and an empty merge record');
-- catches (allow, R8-B1): a site staff cleared staying unmergeable, or its proposal being rewritten by the merge. The way staff really clear a draft is submit, then reject (withdrawing only goes back to draft, which stays open), through the real RPC
update public.detachment_post_proposals set status = 'submitted' where id = pg_temp.u(750);
select is(pg_temp.merr(pg_temp.u(86), pg_temp.u(87)), 'pgTAP merge site 86 has an open post proposal. Approve or reject it (submit a draft first) before merging.', 'a source proposal that was submitted is still open: the merge stays refused until it is decided');
select lives_ok($$select public.reject_post_proposal(pg_temp.u(750), pg_temp.u(1), 'rejected by staff')$$, 'the source proposal is rejected through the real RPC');
select lives_ok($$select public.merge_detachment(pg_temp.u(86), pg_temp.u(87))$$, 'post proposal: a merge once the source proposal is no longer open');
select is(pg_temp.pst(pg_temp.u(750)) || '/' || (select detachment_id::text from public.detachment_post_proposals where id = pg_temp.u(750)), 'rejected|rejected by staff/' || pg_temp.u(87)::text, 'the cleared proposal moved to the kept site as history, reason untouched');
select is((select post_code from public.detachment_post_proposal_items where id = pg_temp.u(819)), 'Z1', 'its item is unchanged');
-- catches: a live post renamed onto a code the kept site's own proposal creates (R5-B2): validateProposal refuses the duplicate and the kept site's plan can no longer be approved
select lives_ok($$select public.merge_detachment(pg_temp.u(88), pg_temp.u(89))$$, 'kept site proposal: a merge where the next free code is one its proposal creates');
select is((select post_code from public.detachment_posts where id = pg_temp.u(871)), 'q1-M2', 'the moved post skips Q1-M1, which the kept site''s proposal creates');
select is((select status || '|' || (select post_code from public.detachment_post_proposal_items where id = pg_temp.u(820)) from public.detachment_post_proposals where id = pg_temp.u(1751)), 'submitted|Q1-M1', 'the kept site''s own proposal is left as it was');
-- catches: a moved post keeping a code the kept site's proposal creates (R5-F1 case 1): the kept site then has two posts with one code on approval
select lives_ok($$select public.merge_detachment(pg_temp.u(90), pg_temp.u(91))$$, 'kept site proposal: a merge where a moved post has a code its proposal creates');
select is((select post_code from public.detachment_posts where id = pg_temp.u(873)), 'P5-M1', 'the moved P5 is renamed because the kept site''s proposal creates P5');
select is((select (r.row ->> 'post_code') from public.detachment_merge_rows r where r.table_name = 'detachment_posts' and r.action = 'before_update' and r.row_id = pg_temp.u(873)::text), 'P5', 'recovery: the renamed post is recorded with its old code');
-- catches: a moved commander post keeping dc while the kept site's proposal assigns dc (R5-F1 case 2): approval fails 'More than one Detachment Commander post'
select lives_ok($$select public.merge_detachment(pg_temp.u(92), pg_temp.u(93))$$, 'kept site proposal: a merge where a moved post holds a role its proposal assigns');
select is((select coalesce(command_role, 'none') from public.detachment_posts where id = pg_temp.u(875)), 'none', 'the moved commander post loses dc because the kept site''s proposal assigns it');
select is((select r.row ->> 'command_role' from public.detachment_merge_rows r where r.table_name = 'detachment_posts' and r.action = 'before_update' and r.row_id = pg_temp.u(875)::text), 'dc', 'recovery: the post is recorded with its role');
-- catches: a past day's pool figures turning into zeros when the pool main's row is dropped for a sub-site's row on the same date (R3-B1)
select lives_ok($$select public.merge_detachment(pg_temp.u(42), pg_temp.u(43))$$,'demand snapshots: a merge of a pool main into its sub-site that both have a snapshot for');
select is((select detachment_id::text || '/' || pool_detachment_id::text || '/' || pool_on_duty || '/' || pool_incoming || '/' || pool_reg_ds || '/' || pool_reg_ns || '/' || pool_week_peak_ds || '/' || pool_k || '/' || pool_member_count from public.demand_snapshots where snapshot_date = '2026-11-03'), pg_temp.u(43)::text || '/' || pg_temp.u(43)::text || '/4/1/3/2/3/2/2', 'the kept row is its own pool main and carries the dropped main''s pool figures');
select is((select (r.row ->> 'pool_detachment_id') || '/' || coalesce(r.row ->> 'pool_on_duty', 'null') from public.detachment_merge_rows r join public.detachment_merges m on m.id = r.merge_id where m.src_id = pg_temp.u(42) and r.table_name = 'demand_snapshots' and r.action = 'before_update' and r.row ->> 'detachment_id' = pg_temp.u(43)::text), pg_temp.u(42)::text || '/null', 'recovery: the kept row is recorded as it was, a sub-site with no figures');
select is((select pool_split_unknown from public.demand_snapshots where snapshot_date = '2026-11-03' and detachment_id = pg_temp.u(43)), true, 'R7-B1: the dropped legacy main was flagged and the kept row carries the flag (no list: the merge never vouches for it)');
-- catches: a union of identical roving lists re-deciding every report of the kept site, which resets an ai_failed hold (the #2722 regression) (R2-B5)
select lives_ok($$select public.merge_detachment(pg_temp.u(76), pg_temp.u(77))$$, 'McDo (e): both roving, the source list adds one store');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.u(861)), 'held', 'McDo (e): a report whose pick was on the kept site''s list already keeps its ai_failed hold');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.u(862)), 'not_eligible', 'McDo (e): a report whose pick the union put on the list is re-decided (the fixture report is not eligible)');
-- catches: a flipped dismissed pair whose names stay on the wrong ids (the pair reopens in the duplicate-stores list) (R1-B16)
select lives_ok($$select public.merge_detachment(pg_temp.u(64), pg_temp.u(66))$$, 'dismissed pair: a merge that flips the order of the pair');
select is((select detachment_a_id::text || '/' || detachment_b_id::text || '/' || name_a || '/' || name_b from public.detachment_duplicate_dismissals where detachment_a_id = pg_temp.u(65)), pg_temp.u(65)::text || '/' || pg_temp.u(66)::text || '/name of 65/name of 64', 'the name snapshots swapped with their ids');
-- catches: a franchise mark moved onto a kept site whose report in progress keeps its old send decision (R1-B5)
select lives_ok($$select public.merge_detachment(pg_temp.u(67), pg_temp.u(68))$$, 'McDo (d): a franchise mark moves onto a kept site with a report in progress');
select isnt((select state from public.uir_mcdo_sends where uir_id = pg_temp.u(903)), 'held', 'McDo (d): the kept site''s send was re-decided under the new mark (the fixture report is not eligible, so it ends not_eligible)');

-- ===== #3078: the employee repoint of a merge is tagged, so the roster import does not read it as an app transfer =====================================================
-- catches: a merge's repoint recorded as an untagged employees_detachment_audit row, so the next roster import with an older sheet ignores the sheet for every guard of the merged store
select is((select count(*)::int from public.employees_detachment_audit a join public.detachment_merges m on m.id = a.merge_id
            where a.employee_id in (pg_temp.u(101), pg_temp.u(102)) and a.old_detachment_id = pg_temp.u(1) and a.new_detachment_id = pg_temp.u(2) and m.src_id = pg_temp.u(1) and m.dst_id = pg_temp.u(2)), 2,
          'the audit row of each guard the merge repointed carries that merge''s id');
select is((select count(*)::int from public.employees_detachment_audit a where a.employee_id in (pg_temp.u(101), pg_temp.u(102))), 2, 'the repoint wrote exactly one audit row per guard');
-- catches (deny): a person's transfer being tagged because a merge ran earlier in the same transaction (merge rows exist here, none for the pair u61 -> u62): the import would ignore a real app transfer
-- (u125, not u123: the transfer runs licence_posting_guard, which would supersede u123's live ledger row that the C10 relabel assertions below need live)
update public.employees set detachment_id = pg_temp.u(62) where id = pg_temp.u(125);
select is((select array[count(*)::text, count(a.merge_id)::text] from public.employees_detachment_audit a where a.employee_id = pg_temp.u(125)), array['1', '0'],
          'deny: a plain transfer in a transaction whose merge rows are for other site pairs has no merge id');

-- ===== PR 2: live processes ==========================================================================================================================================
-- catches (allow, today 23503): a merge of a site that has an open swap request with cast votes; the votes of everyone still in the projected electorate survive and the co-guards of the kept site are added
select lives_ok($$select public.merge_detachment(pg_temp.u(31), pg_temp.u(32))$$, 'requests: a merge with an open swap request whose subject is at the source (allow)');
select is((select detachment_id from public.guard_requests where id = pg_temp.u(1311)), pg_temp.u(32), 'the request follows the merge');
select is((select array_agg(vote order by coguard_id) from public.guard_request_coguard_votes where request_id = pg_temp.u(1311)), array['agree', 'agree', 'agree', 'disagree', 'no_response'], 'votes kept: 3 agree + 1 disagree from guards still at the site survive, the kept site''s co-guard is added with no response');
-- catches (deny): a voter who transferred away before the merge keeping a vote on a request of a store they no longer belong to
select is((select count(*)::int from public.guard_request_coguard_votes where request_id = pg_temp.u(1311) and coguard_id = pg_temp.u(1309)), 0, 'a source voter who is at a third site loses the vote row');
select is((select count(*)::int from public.detachment_merge_rows r join public.detachment_merges m on m.id = r.merge_id where m.src_id = pg_temp.u(31) and r.table_name = 'guard_request_coguard_votes' and r.row_id is not null), 1, 'recovery: the removed vote is in the merge record');
select is((select reason from public.guard_request_audit where request_id = pg_temp.u(1311) and reason like 'votes kept%'), 'votes kept: store merged (4 kept, 1 removed)', 'the vote audit row says what was kept and removed');
-- catches (deny): a voter who transferred away before the merge (u1309, a user who can sign in) casting or changing a vote on a request of a store they no longer belong to. The merge removed the row, so the vote
-- policy has nothing to match, and no session role may seed a row for them; (allow) a voter who stayed in the electorate (u1305) can still change her vote
create function pg_temp.vote_upd(p_req uuid, p_voter uuid, p_vote text) returns int language sql as
  $$ with u as (update public.guard_request_coguard_votes set vote = p_vote, voted_at = now() where request_id = p_req and coguard_id = p_voter returning 1) select count(*)::int from u $$;
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(1351), 'role', 'authenticated')::text, true);
select is(pg_temp.vote_upd(pg_temp.u(1311), pg_temp.u(1309), 'disagree'), 0, 'the removed voter''s vote update changes nothing');
select is(pg_temp.sqlstate_of(format('insert into public.guard_request_coguard_votes (request_id, coguard_id, vote) values (%L, %L, %L)', pg_temp.u(1311), pg_temp.u(1309), 'agree')), '42501', 'the removed voter cannot seed a vote row either');
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(1352), 'role', 'authenticated')::text, true);
select is(pg_temp.vote_upd(pg_temp.u(1311), pg_temp.u(1305), 'disagree'), 1, 'allow: a voter still in the electorate can change her vote');
reset role;
select set_config('request.jwt.claims', '', true);
select is((select count(*)::int from public.guard_request_coguard_votes where request_id = pg_temp.u(1311) and coguard_id = pg_temp.u(1309)), 0, 'the removed voter still has no vote row');
select lives_ok($$select public.merge_detachment(pg_temp.u(33), pg_temp.u(34))$$, 'requests: C9 allow, the subject is already at the kept site');
select is((select target_detachment_id from public.guard_request_licence_overrides where request_id = pg_temp.u(1315)), pg_temp.u(34), 'an unused licence override follows its transfer request''s target');
-- catches (R1-B2): a stale override of a request that was re-targeted to the kept site being rewritten to the kept site, so materialization would honour it again
select is((select target_detachment_id from public.guard_request_licence_overrides where request_id = pg_temp.u(1317)), pg_temp.u(33), 'a stale override of a request that already targets the kept site is not rewritten');
-- catches (R2-B2): an unused override for the kept site behind a request re-targeted to the source matching again once the request moves to the kept site, so materialization would honour what it refused before the merge
select is((select count(*)::int from public.guard_request_licence_overrides where request_id = pg_temp.u(1319)), 0, 'an unused override for the kept site behind a request that targeted the source is revoked, not re-pointed at the source under the old approver');
select is((select r.row ->> 'target_detachment_id' || '/' || (r.row ->> 'actor_id') from public.detachment_merge_rows r where r.table_name = 'guard_request_licence_overrides' and r.action = 'deleted' and r.row_id = pg_temp.u(1319)::text), pg_temp.u(34)::text || '/' || pg_temp.u(1)::text, 'the revoked override''s pre-image (kept-site target, original approver) is in the merge record');
select is((select (r.row ? 'reason')::text from public.detachment_merge_rows r where r.table_name = 'guard_request_licence_overrides' and r.action = 'deleted' and r.row_id = pg_temp.u(1319)::text), 'false', 'the revoked override''s pre-image drops the editor''s free-text reason (the override table is closed to service_role, the merge record is not)');
select is((select admin_assigned_detachment_id from public.guard_requests where id = pg_temp.u(1315)), pg_temp.u(34), 'the transfer column of a request moves');
-- catches (deny): a forged ew.merge_relabel setting (this session is the owner) with no merge record for the pair resetting nothing it should keep: today's behaviour, every cast vote discarded
select set_config('ew.merge_relabel', pg_temp.u(46)::text || '>' || pg_temp.u(47)::text, true);
update public.guard_requests set detachment_id = pg_temp.u(47) where id = pg_temp.u(1316);
select set_config('ew.merge_relabel', '', true);
select is((select vote from public.guard_request_coguard_votes where request_id = pg_temp.u(1316) and coguard_id = pg_temp.u(1342)), 'no_response', 'forged setting with no merge row: today''s reset of the votes');
-- McDo: a held and a sent report move without a send re-decision (a re-decision would send the held one to not_eligible, as in McDo (d) above)
select lives_ok($$select public.merge_detachment(pg_temp.u(133), pg_temp.u(134))$$, 'McDo: a merge of a site whose reports are held and sent');
select is((select string_agg(s.state || '/' || g.detachment_id::text, ',' order by s.uir_id) from public.uir_mcdo_sends s join public.guard_uirs g on g.id = s.uir_id where s.uir_id in (pg_temp.u(1331), pg_temp.u(1332))), 'held/' || pg_temp.u(134)::text || ',sent/' || pg_temp.u(134)::text, 'the held and the sent report keep their send state and are at the kept site');
-- outbox: a pending never-frozen supervisor notice of the source is superseded (the next sweep re-creates it for the kept site's supervisors)
select lives_ok($$select public.merge_detachment(pg_temp.u(135), pg_temp.u(136))$$, 'outbox: a merge with a pending supervisor notice');
select is((select state || '/' || suppressed_reason from public.doc201_licence_notice_outbox where batch_key = 'cron:2026-12-01:' || pg_temp.u(9001)), 'suppressed/superseded', 'the pending source notice is superseded');
-- catches (R1-B10): the merge record losing which members the merge superseded (a member an earlier sweep dropped is not recorded, the live one is)
select is((select count(*)::int from public.detachment_merge_rows r join public.detachment_merges m on m.id = r.merge_id where m.src_id = pg_temp.u(135) and r.table_name = 'doc201_licence_notice_members' and r.action = 'before_update' and r.row ->> 'dropped_reason' is null), 1, 'recovery: the member the merge superseded is in the merge record');
select is((select count(*)::int from public.detachment_merge_rows r join public.detachment_merges m on m.id = r.merge_id where m.src_id = pg_temp.u(135) and r.table_name = 'doc201_licence_notice_members'), 1, 'recovery: only the changed member is recorded');
-- C10 is gone: the former deny fixtures merge, and the ledger names the kept site
select lives_ok($$select public.merge_detachment(pg_temp.u(16), pg_temp.u(17))$$, 'C10 gone: a live licence operation of a guard at the source no longer blocks');
select lives_ok($$select public.merge_detachment(pg_temp.u(59), pg_temp.u(60))$$, 'C10 gone: a live operation whose prior site is the source (the guard stands elsewhere)');
select is((select prior_detachment_id from public.licence_applied_ops where employee_id = pg_temp.u(123) and superseded_at is null), pg_temp.u(60), 'the ledger''s prior site follows the merge (the live row)');
select lives_ok($$select public.merge_detachment(pg_temp.u(62), pg_temp.u(60))$$, 'C10 gone: a live operation whose applied site is the source');
select is((select applied_detachment_id from public.licence_applied_ops where employee_id = pg_temp.u(124)), pg_temp.u(60), 'the ledger''s applied site follows the merge');
select lives_ok($$select public.merge_detachment(pg_temp.u(18), pg_temp.u(19))$$, 'C10 gone: a held McDo report no longer blocks');
-- licence, enforce mode: an expired on-duty guard moves with the merge (a merge is not a posting); the ledger row and the last status change are repointed in place, the status change record is not renewed
update public.licence_posting_settings set mode = 'enforce';
select lives_ok($$select public.merge_detachment(pg_temp.u(130), pg_temp.u(131))$$, 'licence: a merge in enforce mode moves an expired on-duty guard');
select is((select detachment_id from public.employees where id = pg_temp.u(1321)), pg_temp.u(131), 'the expired guard is at the kept site');
select is((select applied_detachment_id::text || '/' || id::text from public.licence_applied_ops where employee_id = pg_temp.u(1321) and superseded_at is null), pg_temp.u(131)::text || '/' || (select min(id)::text from public.licence_applied_ops where employee_id = pg_temp.u(1321)), 'the live ledger row is repointed in place, not superseded');
select is((select change_id::text || '/' || new_detachment_id::text from public.licence_status_changes where employee_id = pg_temp.u(1321)), '777001/' || pg_temp.u(131)::text, 'the last status change keeps its change id and names the kept site');
select is((select count(*)::int from public.licence_posting_grants where kind = 'relabel'), 0, 'no relabel grant outlives the merge');
-- catches (R1-B1): relabelling both sides of a status change / ledger row that names the source and the kept site, making the two stores equal and so turning a held day-off return (a simultaneous
-- status-and-store change) into an authorised one
select is((select prior_detachment_id::text || '/' || new_detachment_id::text from public.licence_status_changes where employee_id = pg_temp.u(1322)), pg_temp.u(130)::text || '/' || pg_temp.u(131)::text, 'a status change between the source and the kept site keeps its two stores');
select is((select prior_detachment_id::text || '/' || applied_detachment_id::text from public.licence_applied_ops where employee_id = pg_temp.u(1322)), pg_temp.u(130)::text || '/' || pg_temp.u(131)::text, 'a ledger row between the source and the kept site keeps its two stores');
-- catches (R2-B4): a loan (borrowed at the source from the kept site) keeping the source as its applied site, so the guard now at the kept site drops into licence_posting_gap and its return grant is refused
select is((select prior_detachment_id::text || '/' || applied_detachment_id::text from public.licence_applied_ops where employee_id = pg_temp.u(1323)), pg_temp.u(131)::text || '/' || pg_temp.u(131)::text, 'a loan ledger row follows the merge on both sides (applied site = the guard''s site)');
select is((select prior_detachment_id::text || '/' || new_detachment_id::text from public.licence_status_changes where employee_id = pg_temp.u(1323)), pg_temp.u(131)::text || '/' || pg_temp.u(131)::text, 'a loan status change follows the merge on both sides');
-- catches (deny): the relabel exemption leaking to an unrelated expired on-duty guard moved later in the same transaction, even with a forged relabel row
select is(pg_temp.sqlstate_of(format('update public.employees set detachment_id = %L where id = %L', pg_temp.u(131), pg_temp.u(1322))), 'EWL01', 'an unrelated expired guard moved after the merge in the same transaction is still refused');
insert into public.licence_posting_grants (kind, employee_id, new_detachment_id, relabel_from, path) values ('relabel', pg_temp.u(1322), pg_temp.u(131), pg_temp.u(132), 'pgtap forged');
select is(pg_temp.sqlstate_of(format('update public.employees set detachment_id = %L where id = %L', pg_temp.u(131), pg_temp.u(1322))), 'EWL01', 'a relabel row with no matching merge record is never consumed as an ordinary grant');
delete from public.licence_posting_grants where kind = 'relabel';
update public.licence_posting_settings set mode = 'report';

-- ===== McDo: a stale-client report is not exempted, and the carry-over of live reports ================================================================================
-- catches (Fable F8): a report whose stored client differs from its site's client being exempted from the send re-decision. The client-id trigger corrects the client inside the merge's UPDATE (a real change),
-- the send logic re-decides the report as today, and the merge record lists it; a consistent report of the same site is untouched
select lives_ok($$select public.merge_detachment(pg_temp.u(140), pg_temp.u(141))$$, 'McDo stale client: a merge of a site that has a report carrying another client');
select is((select client_id from public.guard_uirs where id = pg_temp.u(1401)), pg_temp.u(901), 'the stale report''s client was corrected by the client-id trigger');
select isnt((select state from public.uir_mcdo_sends where uir_id = pg_temp.u(1401)), 'held', 'the stale-client report is re-decided as today (the fixture report is not eligible)');
select is((select state from public.uir_mcdo_sends where uir_id = pg_temp.u(1402)), 'held', 'a consistent report of the same site keeps its hold');
select is((select string_agg(r.row_id || '/' || r.action || '/' || (r.row ->> 'client_id'), ',' order by r.row_id) from public.detachment_merge_rows r join public.detachment_merges m on m.id = r.merge_id
            where m.src_id = pg_temp.u(140) and r.table_name = 'guard_uirs'), pg_temp.u(1401)::text || '/before_update/' || pg_temp.u(902)::text, 'the merge record lists exactly the stale-client report, with its old client');
-- catches (Codex recheck P1-5): a roving -> linked merge and a combined-lists merge leaving a send under a chain key that the classifier no longer computes (two sends of one chain could then go out in parallel), a held / sent /
-- dispatching / unlocked report being reset by the move, a double send, or a trigger error row from the skipped re-decision
select lives_ok($$select public.merge_detachment(pg_temp.u(142), pg_temp.u(143))$$, 'McDo chain: roving source into a linked kept site, with held, sent, dispatching and received reports');
select lives_ok($$select public.merge_detachment(pg_temp.u(144), pg_temp.u(145))$$, 'McDo chain: both roving, the combined list makes a pick effective');
select is((select count(*)::int from pre_sends p join public.uir_mcdo_sends s using (uir_id)
            where (p.state, p.edited_after_send, p.input_rev, p.prepared_input_rev, p.sent_attempt_id, p.sent_at, p.response_id, p.ineligible_after_send, p.ai_failures, p.hold_reasons, p.claim_id, p.claimed_at, p.next_attempt_at, p.is_update, p.force_send)
                  is distinct from (s.state, s.edited_after_send, s.input_rev, s.prepared_input_rev, s.sent_attempt_id, s.sent_at, s.response_id, s.ineligible_after_send, s.ai_failures, s.hold_reasons, s.claim_id, s.claimed_at, s.next_attempt_at, s.is_update, s.force_send)),
          0, 'the held, sent, dispatching and received sends keep their state, edited_after_send, input_rev, attempts and claim');
select is((select string_agg(s.state, ',' order by s.uir_id) from public.uir_mcdo_sends s where s.uir_id in (select pg_temp.u(n) from unnest(array[1421, 1422, 1423, 1424, 1441, 1442]) n)), 'held,sent,sending,received,held,sent', 'the states are as before the merge: nothing was queued for a second send');
select is((select count(*)::int from public.uir_mcdo_sends where uir_id in (select pg_temp.u(n) from unnest(array[1402, 1421, 1422, 1423, 1424, 1441, 1442]) n)), 7, 'no send row was added or dropped');
select is((select count(*)::int from public.mcdo_trigger_errors where uir_id in (select pg_temp.u(n) from unnest(array[1401, 1402, 1421, 1422, 1423, 1424, 1441, 1442]) n)), 0, 'the carry-over left no trigger error row');
select is((select count(*)::int from public.uir_mcdo_sends s join public.guard_uirs g on g.id = s.uir_id
            where s.uir_id in (select pg_temp.u(n) from unnest(array[1421, 1422, 1423, 1424, 1441, 1442]) n)
              and s.chain_group is distinct from public.mcdo_chain_group(g.detachment_id, g.risk_category, g.incident_type, public.mcdo_effective_pick(g.detachment_id, g.store_id, g.mcdo_store_id))), 0, 'every carried send holds the chain key mcdo_chain_group computes now');
select is((select s.chain_group from public.uir_mcdo_sends s where s.uir_id = pg_temp.u(1421)), pg_temp.u(143)::text || '|blue|PgTAP Ongoing', 'roving -> linked: the store-form key became the kept site''s key');
select is((select s.chain_group from public.uir_mcdo_sends s where s.uir_id = pg_temp.u(1441)), 'store:' || pg_temp.u(1804)::text || '|blue|PgTAP Ongoing', 'combined lists: the pick that became effective turned the key into the store form');
select is((select count(*)::int from public.mcdo_chain_dirty d where d.chain_group in ('store:' || pg_temp.u(1801)::text || '|blue|PgTAP Ongoing', pg_temp.u(143)::text || '|blue|PgTAP Ongoing',
                                                                                     pg_temp.u(144)::text || '|blue|PgTAP Ongoing', 'store:' || pg_temp.u(1804)::text || '|blue|PgTAP Ongoing')), 4, 'the old and the new group of every changed key are dirty');
select is((select count(*)::int from public.mcdo_chain_dirty d where d.chain_group = 'store:' || pg_temp.u(1803)::text || '|blue|PgTAP Ongoing'), 0, 'a group whose key did not change is not dirtied');
-- catches (R1-B4): a roving source moved under an unclassified kept site resetting the held ai_failed report of the source whose class and list did not change
select lives_ok($$select public.merge_detachment(pg_temp.u(170), pg_temp.u(171))$$, 'R1-B4: a roving source into an unclassified kept site');
select is((select state || '/' || ai_failures::text from public.uir_mcdo_sends where uir_id = pg_temp.u(1901)), 'held/2', 'R1-B4: the moved source report keeps its ai_failed hold and failure count');
-- catches (R1-B5): a report staying skipped_franchise under a kept site that is not franchise
select lives_ok($$select public.merge_detachment(pg_temp.u(172), pg_temp.u(173))$$, 'R1-B5: a franchise source into a roving kept site');
select isnt((select state from public.uir_mcdo_sends where uir_id = pg_temp.u(1902)), 'skipped_franchise', 'R1-B5: the moved report is no longer skipped as franchise');
-- catches (R1-B6, R1-B3): a store-derived report whose key goes from a store key to none keeping the stale key, and a claim built for the former store keeping the hash begin_attempt compares
select lives_ok($$select public.merge_detachment(pg_temp.u(174), pg_temp.u(175))$$, 'R1-B3 / R1-B6: a roving source into a kept site linked to a store');
select is((select chain_group from public.uir_mcdo_sends where uir_id = pg_temp.u(1903)), null, 'R1-B6: the key of a report reaching its post through its store went from the store key to none');
select is((select count(*)::int from public.mcdo_chain_dirty d where d.chain_group = 'store:' || pg_temp.u(1809)::text || '|blue|PgTAP Ongoing'), 1, 'R1-B6: the group it left is dirty');
select is((select chain_group from public.uir_mcdo_sends where uir_id = pg_temp.u(1904)), pg_temp.u(175)::text || '|blue|PgTAP Ongoing', 'R1-B6: the report with its own site took the kept site''s key');
select is((select string_agg(coalesce(store_hash, 'none'), ',' order by uir_id) from public.uir_mcdo_sends where uir_id in (pg_temp.u(1903), pg_temp.u(1904))), 'none,none', 'R1-B3 / R2-B1: a received row and a claimed (sending, no attempt yet) one whose effective store changed lost their store hash (begin_attempt refuses them)');
select is((select string_agg(coalesce(store_hash, 'none'), ',' order by uir_id) from public.uir_mcdo_sends where uir_id in (pg_temp.u(1905), pg_temp.u(1906))), 'hash-before,hash-before', 'R1-B3: a report whose store did not change, and a sent one, keep their hash');

-- ===== forged exemption bindings: the old behaviour (Fable F8) ======================================================================================================
-- (b) a SECURITY DEFINER function of the same owner as merge_detachment, forging the setting for a pair this transaction has no merge record for
create function pg_temp.forge(p_pair text, p_sql text) returns text language plpgsql as $$
begin perform set_config('ew.merge_relabel', p_pair, true); execute p_sql; perform set_config('ew.merge_relabel', '', true); perform set_config('ew.merge_mark', '', true); return 'ok';
exception when others then return sqlstate || ':' || sqlerrm; end $$;
create function public.pgtap_forge_definer(p_pair text, p_sql text) returns text language plpgsql security definer set search_path = public, pg_temp as $$
begin perform set_config('ew.merge_relabel', p_pair, true); execute p_sql; perform set_config('ew.merge_relabel', '', true); perform set_config('ew.merge_mark', '', true); return 'ok'; end $$;
select is((select p.proowner from pg_proc p where p.oid = 'public.pgtap_forge_definer(text,text)'::regprocedure), (select p.proowner from pg_proc p where p.oid = 'public.merge_detachment(uuid,uuid)'::regprocedure), 'precondition: the forging function has the owner of merge_detachment');
-- catches: a same-owner function relabelling reports with a forged setting and no merge record skipping the send re-decision (an ordinary site change must reset sends as today)
select is(public.pgtap_forge_definer(pg_temp.u(146)::text || '>' || pg_temp.u(147)::text, format('update public.guard_uirs set detachment_id = %L where id = %L', pg_temp.u(147), pg_temp.u(1461))), 'ok', 'the forged guard_uirs relabel ran');
select isnt((select state from public.uir_mcdo_sends where uir_id = pg_temp.u(1461)), 'held', 'forged setting, same-owner function, no merge record: the report is re-decided as today (guard_uirs exemption)');
-- catches: the same for a store moved between posts (the reports that name it with no site of their own must be re-decided)
select is(public.pgtap_forge_definer(pg_temp.u(148)::text || '>' || pg_temp.u(149)::text, format('update public.stores set detachment_id = %L where id = %L', pg_temp.u(149), pg_temp.u(1481))), 'ok', 'the forged stores relabel ran');
select isnt((select state from public.uir_mcdo_sends where uir_id = pg_temp.u(1482)), 'held', 'forged setting, same-owner function, no merge record: the store''s reports are re-decided as today (stores exemption)');
-- catches: the same for the recon delete (a dropped roving mark must reset the sends of its site)
select is(public.pgtap_forge_definer(pg_temp.u(150)::text || '>' || pg_temp.u(151)::text, format('delete from public.mcdo_detachment_recon where detachment_id = %L', pg_temp.u(150))), 'ok', 'the forged recon delete ran');
select isnt((select state from public.uir_mcdo_sends where uir_id = pg_temp.u(1501)), 'held', 'forged setting, same-owner function, no merge record: the site''s sends are reset as today (recon exemption)');
-- (a) a session role (service_role: it may write these tables) with the setting forged for a pair whose merge record IS present in this transaction: the INVOKER mark sees a role that is not the owner
select lives_ok($$select public.merge_detachment(pg_temp.u(154), pg_temp.u(155))$$, 'forged-binding fixture: a real merge of u154 into u155 leaves its merge record in this transaction');
set local session_replication_role = replica;
insert into public.detachments (id, name, area, city) values (pg_temp.u(154), 'pgTAP re-created 154', 'NCR', 'Pgtap City');
insert into public.stores (id, name, area, detachment_id) values (pg_temp.u(1541), 'pgTAP forged store (a)', 'NCR', pg_temp.u(154));
insert into public.mcdo_detachment_recon (detachment_id, classification) values (pg_temp.u(154), 'roving');
insert into public.mcdo_roving_stores (detachment_id, mcdo_store_id) values (pg_temp.u(154), pg_temp.u(1806));
insert into public.guard_uirs (id, guard_id, submitted_by, incident_date, detachment_id, mcdo_store_id) values (pg_temp.u(1542), pg_temp.u(101), pg_temp.u(1), now(), pg_temp.u(154), null), (pg_temp.u(1544), pg_temp.u(101), pg_temp.u(1), now(), pg_temp.u(154), pg_temp.u(1806));
insert into public.guard_uirs (id, guard_id, submitted_by, incident_date, store_id) values (pg_temp.u(1543), pg_temp.u(101), pg_temp.u(1), now(), pg_temp.u(1541));
insert into public.uir_mcdo_sends (uir_id, lane, state, incident_day, filed_at, hold_reasons) select pg_temp.u(n), 'new', 'held', '2026-11-01', now(), array['ai_failed'] from unnest(array[1542, 1543, 1544]) n;
set local session_replication_role = origin;
set local role service_role;
select is(pg_temp.forge(pg_temp.u(154)::text || '>' || pg_temp.u(155)::text, format('update public.guard_uirs set detachment_id = %L where id = %L', pg_temp.u(155), pg_temp.u(1542))), 'ok', 'the session-role guard_uirs relabel ran');
select is(pg_temp.forge(pg_temp.u(154)::text || '>' || pg_temp.u(155)::text, format('update public.stores set detachment_id = %L where id = %L', pg_temp.u(155), pg_temp.u(1541))), 'ok', 'the session-role stores relabel ran');
select is(pg_temp.forge(pg_temp.u(154)::text || '>' || pg_temp.u(155)::text, format('delete from public.mcdo_detachment_recon where detachment_id = %L', pg_temp.u(154))), 'ok', 'the session-role recon delete ran');
reset role;
select isnt((select state from public.uir_mcdo_sends where uir_id = pg_temp.u(1542)), 'held', 'forged setting from a session role, merge record present: the report is re-decided as today (guard_uirs exemption)');
select isnt((select state from public.uir_mcdo_sends where uir_id = pg_temp.u(1543)), 'held', 'forged setting from a session role, merge record present: the store''s reports are re-decided as today (stores exemption)');
select isnt((select state from public.uir_mcdo_sends where uir_id = pg_temp.u(1544)), 'held', 'forged setting from a session role, merge record present: the site''s sends are reset as today (recon exemption)');

-- ===== the notice outbox ============================================================================================================================================
-- catches: a notice whose lease expired (its worker is gone) blocking the merge, or moving onto a key the kept site already has (a unique violation that rolls the merge back)
select lives_ok($$select public.merge_detachment(pg_temp.u(158), pg_temp.u(159))$$, 'outbox: a merge with a colliding row whose lease has expired');
select is((select state || '/' || suppressed_reason || '/' || coalesce(claim_token::text, 'none') from public.doc201_licence_notice_outbox where batch_key = 'cron:2026-12-02:' || pg_temp.u(9013) and detachment_id = pg_temp.u(158)), 'suppressed/superseded/none', 'the expired-lease row is suppressed (its key already exists at the kept site)');
select is((select count(*)::int from public.doc201_licence_notice_outbox where batch_key = 'cron:2026-12-02:' || pg_temp.u(9013)), 2, 'the kept site''s own row of that key is untouched');
select is((select count(*)::int from public.detachment_merge_rows r join public.detachment_merges m on m.id = r.merge_id where m.src_id = pg_temp.u(158) and r.table_name = 'doc201_licence_notice_outbox' and r.action = 'before_update'), 1, 'recovery: the suppressed notice is in the merge record');
-- catches: a frozen email (its addressee is fixed) being superseded for no reason, or sent under a supervisor who no longer supervises the kept site
select lives_ok($$select public.merge_detachment(pg_temp.u(160), pg_temp.u(161))$$, 'outbox: a merge with a frozen pending notice whose supervisor stays');
select is((select detachment_id::text || '/' || state from public.doc201_licence_notice_outbox where batch_key = 'cron:2026-12-02:' || pg_temp.u(9015)), pg_temp.u(161)::text || '/pending', 'the frozen notice moved to the kept site, still pending');
select lives_ok($$select public.merge_detachment(pg_temp.u(162), pg_temp.u(163))$$, 'outbox: a merge with a frozen pending notice whose supervisor is removed by the one-SA rule');
select is((select state || '/' || suppressed_reason || '/' || detachment_id::text from public.doc201_licence_notice_outbox where batch_key = 'cron:2026-12-02:' || pg_temp.u(9016)), 'suppressed/superseded/' || pg_temp.u(162)::text, 'the frozen notice of the removed supervisor is suppressed');
select is((select count(*)::int from public.detachment_merge_rows r join public.detachment_merges m on m.id = r.merge_id where m.src_id = pg_temp.u(162) and r.table_name = 'doc201_licence_notice_outbox'), 1, 'recovery: the suppressed frozen notice is in the merge record');
-- catches: terminal rows with one key at both sites colliding on the unique key (or one of them being dropped)
select lives_ok($$select public.merge_detachment(pg_temp.u(164), pg_temp.u(165))$$, 'outbox: a merge with sent rows that share a key at both sites');
select is((select string_agg(detachment_id::text || '/' || state, ',' order by detachment_id) from public.doc201_licence_notice_outbox where batch_key = 'cron:2026-12-02:' || pg_temp.u(9017)), pg_temp.u(164)::text || '/sent,' || pg_temp.u(165)::text || '/sent', 'both terminal rows are kept; the source one keeps its old id');
-- catches (R1-B8): an unfrozen pending notice whose addressee supervises the kept site being superseded, losing a channel whose key a delivered twin already consumed (the sweep would never re-create it)
select lives_ok($$select public.merge_detachment(pg_temp.u(166), pg_temp.u(167))$$, 'outbox: a merge with a pending never-frozen notice');
select is((select detachment_id::text || '/' || state from public.doc201_licence_notice_outbox where batch_key = 'cron:2026-12-02:' || pg_temp.u(9018)), pg_temp.u(167)::text || '/pending', 'the pending never-frozen notice moved to the kept site, still pending');
select lives_ok($$select public.doc201_licence_notice_enqueue((now() at time zone 'Asia/Manila')::date,
  '{"guard":{"expiring":[],"expired":[]},"supervisor":{"expiring":[],"expired":["in_app"]},"hr":{"expiring":[],"expired":[]}}'::jsonb)$$, 'the next enqueue sweep runs');
select is((select count(*)::int from public.doc201_licence_notice_outbox o where o.recipient_user_id = pg_temp.u(1356) and o.detachment_id = pg_temp.u(167) and o.state = 'pending' and o.recipient_role = 'supervisor' and o.stage = 'expired'), 1, 'the sweep re-created the notice for the kept site''s supervisor');

-- ===== exemption binding ============================================================================================================================================
-- catches: a forged ew.merge_relabel setting letting a same-owner session move rows of an applied proposal (this session IS the owner of merge_detachment); the merge rows above are for u1>u2, not u51>u52
select set_config('ew.merge_relabel', pg_temp.u(51)::text || '>' || pg_temp.u(52)::text, true);
select is(pg_temp.sqlstate_of(format('update public.sa_territory_proposal_rows set detachment_id = %L where proposal_id = %L and detachment_id = %L', pg_temp.u(52), pg_temp.u(732), pg_temp.u(51))), '42501', 'forged setting after a genuine merge in the same transaction: still refused');
select is(pg_temp.sqlstate_of(format('delete from public.sa_territory_proposal_rows where proposal_id = %L and detachment_id = %L', pg_temp.u(732), pg_temp.u(51))), '42501', 'forged setting: a delete in an applied proposal is still refused');
select set_config('ew.merge_relabel', '', true);
select is(pg_temp.sqlstate_of(format('update public.sa_territory_proposal_rows set detachment_id = %L where proposal_id = %L and detachment_id = %L', pg_temp.u(52), pg_temp.u(732), pg_temp.u(51))), '42501', 'no setting: an applied proposal''s rows stay read-only');

-- ===== R8-B3: an item write advances its draft proposal's version (submitProposal compares updated_at) ===============================================================
-- An assigned supervisor can write a draft's items directly (post_proposal_items_supervisor_write) and the item touch trigger only touches the item row, so submitProposal's version
-- check missed the edit and a proposal whose items changed after validation (a duplicate live post code) was filed unvalidated. Fixture: u742 (draft, kept site u2), u747 (rejected).
create function pg_temp.pver(p uuid) returns timestamptz language sql as $$ select updated_at from public.detachment_post_proposals where id = p $$;
set local session_replication_role = replica; update public.detachment_post_proposals set updated_at = '2026-01-01 00:00+00' where id = pg_temp.u(742); set local session_replication_role = origin;
select is(pg_temp.pver(pg_temp.u(742)), '2026-01-01 00:00+00'::timestamptz, 'precondition: the fixture draft carries an old version');
-- catches (allow): an item INSERT on a draft that leaves the parent's version where submit read it
insert into public.detachment_post_proposal_items (id, proposal_id, op, sort_order, post_code, post_name, shift_filter, post_type, days_active)
  values (pg_temp.u(8190), pg_temp.u(742), 'create', 1, 'Y1', 'New Y1', 'DS', 'permanent', array['monday']);
select is(pg_temp.pver(pg_temp.u(742)), now(), 'an item insert on a draft advances the proposal version');
-- catches (allow): the same for an item UPDATE (the direct edit onto a live post code)
set local session_replication_role = replica; update public.detachment_post_proposals set updated_at = '2026-01-01 00:00+00' where id = pg_temp.u(742); set local session_replication_role = origin;
update public.detachment_post_proposal_items set post_code = 'Y2' where id = pg_temp.u(8190);
select is(pg_temp.pver(pg_temp.u(742)), now(), 'an item update on a draft advances the proposal version');
-- catches (allow): the same for an item DELETE
set local session_replication_role = replica; update public.detachment_post_proposals set updated_at = '2026-01-01 00:00+00' where id = pg_temp.u(742); set local session_replication_role = origin;
delete from public.detachment_post_proposal_items where id = pg_temp.u(8190);
select is(pg_temp.pver(pg_temp.u(742)), now(), 'an item delete on a draft advances the proposal version');
-- catches (deny): a rejected / moved proposal's items being rewritten by anything, history being touched when an item changes (the merge's history moves unchanged)
set local session_replication_role = replica; update public.detachment_post_proposals set updated_at = '2026-01-01 00:00+00' where id = pg_temp.u(747); set local session_replication_role = origin;
update public.detachment_post_proposal_items set note = 'edited' where id = pg_temp.u(813);
select is(pg_temp.pver(pg_temp.u(747)), '2026-01-01 00:00+00'::timestamptz, 'an item write on a rejected proposal leaves its version alone');
-- catches (allow): the draft save (parent claimed first, items then replaced, all in one transaction) still working and not rewriting the parent once per item
set local session_replication_role = replica; update public.detachment_post_proposals set updated_at = '2026-01-01 00:00+00' where id = pg_temp.u(742); set local session_replication_role = origin;
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(1), 'role', 'authenticated')::text, true);
select lives_ok($$select * from public.save_post_proposal_draft(pg_temp.u(2), pg_temp.u(742), '2026-01-01 00:00+00',
  '[{"op":"create","sort_order":1,"post_code":"Y3","post_name":"New Y3","shift_filter":"DS","post_type":"permanent","days_active":["monday"]},{"op":"create","sort_order":2,"post_code":"Y4","post_name":"New Y4","shift_filter":"DS","post_type":"permanent","days_active":["monday"]}]'::jsonb)$$,
  'save_post_proposal_draft still replaces a draft''s items with the version trigger on');
select is((select count(*)::int from public.detachment_post_proposal_items where proposal_id = pg_temp.u(742)), 2, 'the saved items are all there');
select is(pg_temp.pver(pg_temp.u(742)), now(), 'the saved proposal carries this transaction''s version (the one the save returned)');
reset role;
select set_config('request.jwt.claims', '', true);

-- ===== R9-B1: an item write on a proposal that is no longer a draft is refused for a signed-in non-admin session ================================================================
-- The supervisor policy reads the parent's status without a lock, so a direct item write can pass it just before a submit commits and then reach the trigger on a submitted proposal; the
-- trigger, not the policy, must refuse it. The policy cannot be passed on a non-draft proposal in one transaction, so these run as the table owner with the signed-in claims set (the trigger is
-- SECURITY DEFINER and reads the JWT): they prove the trigger's decision by caller class, not the race. The race itself (the write waiting for an uncommitted submit) is the itemrace arms in
-- scripts/sql-arms/20270119100200-merge-detachment-locks.mjs. u2 is an ordinary account, u1 an admin; u747 is a rejected proposal, u742 the draft.
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(2), 'role', 'authenticated')::text, true);
-- catches (deny): an unvalidated edit landing on a proposal that was filed or decided
select is(pg_temp.sqlstate_of('update public.detachment_post_proposal_items set note = ''late edit'' where id = ''' || pg_temp.u(813) || ''''), 'EWT01', 'a signed-in non-admin item write on a non-draft proposal is refused');
select is((select note from public.detachment_post_proposal_items where id = pg_temp.u(813)), 'edited', 'the refused write changed nothing');
-- (R10-B2) the trigger also re-checks the writer's coverage at the locked parent's current site (the policy's own predicate, is_inspection_supervisor); u2 gets an assignment at the draft's site u2 as u126
set local session_replication_role = replica;
insert into public.employees (id, employee_type, full_name, guard_code, detachment_id, user_id) values (pg_temp.u(126), 'sa', 'MG SA covering u2', 'MG-126', null, pg_temp.u(2));
insert into public.detachment_supervisors (detachment_id, employee_id) values (pg_temp.u(2), pg_temp.u(126));
set local session_replication_role = origin;
-- catches (allow): the refusal reaching a plain draft edit by a writer who covers the proposal's site
set local session_replication_role = replica; update public.detachment_post_proposals set updated_at = '2026-01-01 00:00+00' where id = pg_temp.u(742); set local session_replication_role = origin;
select is(pg_temp.sqlstate_of('update public.detachment_post_proposal_items set note = ''ok'' where proposal_id = ''' || pg_temp.u(742) || ''' and post_code = ''Y3'''), 'no error', 'a signed-in non-admin item write on a draft at a site the writer covers still works');
select is(pg_temp.pver(pg_temp.u(742)), now(), 'and advances the draft version');
-- catches (deny, R10-B2): a signed-in non-admin writer who no longer covers the draft's site (the merge moved the template and dropped the assignment) editing its items; policy-passed writes that were queued behind the merge land here
set local session_replication_role = replica; delete from public.detachment_supervisors where employee_id = pg_temp.u(126); set local session_replication_role = origin;
select is(pg_temp.sqlstate_of('update public.detachment_post_proposal_items set note = ''uncovered'' where proposal_id = ''' || pg_temp.u(742) || ''' and post_code = ''Y3'''), 'EWT01', 'a signed-in non-admin item write on a draft at a site the writer does not cover is refused');
select isnt((select note from public.detachment_post_proposal_items where proposal_id = pg_temp.u(742) and post_code = 'Y3'), 'uncovered', 'the refused write changed nothing');
-- catches (allow): the admin tier losing its right to correct any proposal's items
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(1), 'role', 'authenticated')::text, true);
select is(pg_temp.sqlstate_of('update public.detachment_post_proposal_items set note = ''admin fix'' where id = ''' || pg_temp.u(813) || ''''), 'no error', 'an admin-tier item write on a non-draft proposal is not refused');
select set_config('request.jwt.claims', '', true);

-- ===== access to the merge record ===================================================================================================================================
select is((select count(*)::int from public.detachment_merges), 44, 'the owner sees the merge summaries');
set local role authenticated;
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(1), 'role', 'authenticated')::text, true);
select cmp_ok((select count(*)::int from public.detachment_merges), '>=', 1, 'allow: an admin reads the merge summary');
select is(pg_temp.sqlstate_of('select count(*) from public.detachment_merge_rows'), '42501', 'deny: an admin gets permission denied on the raw merge rows');
select is(pg_temp.sqlstate_of('insert into public.detachment_merges (src_id, src_snapshot, dst_id) values (gen_random_uuid(), ''{}'', gen_random_uuid())'), '42501', 'deny: no session insert into the merge summary');
select set_config('request.jwt.claims', json_build_object('sub', pg_temp.u(2), 'role', 'authenticated')::text, true);
select is((select count(*)::int from public.detachment_merges), 0, 'deny: an ordinary guard reads no merge summary');
reset role;
select set_config('request.jwt.claims', '', true);
set local role service_role;
select cmp_ok((select count(*)::int from public.detachment_merge_rows), '>', 0, 'allow: service_role reads the raw merge rows');
select is(pg_temp.sqlstate_of('delete from public.detachment_merge_rows'), '42501', 'deny: service_role cannot delete merge rows');
select is(pg_temp.sqlstate_of('insert into public.detachment_merges (src_id, src_snapshot, dst_id) values (gen_random_uuid(), ''{}'', gen_random_uuid())'), '42501', 'deny: service_role cannot insert a merge summary');
reset role;

-- ===== PR 3: unblock + #2696 ========================================================================================================================================
-- catches (today 23503): a site with one finished row in each of these tables could not be merged at all; the rows must be at the kept site, none left at the source
select lives_ok($$select public.merge_detachment(pg_temp.u(200), pg_temp.u(201))$$, 'unblock: a merge of a site with one blocking row in each table (allow)');
select is(pg_temp.cnt(v.t, v.c, pg_temp.u(201)), 1, 'unblock: the row moved to the kept site: ' || v.t || '.' || v.c)
  from (values ('arrival_discipline_escalations', 'detachment_id'), ('awol_cases', 'detachment_id'), ('deployment_soundoffs', 'detachment_id'), ('employee_offenses', 'detachment_id'), ('ias_records', 'detachment_id'),
               ('manhour_documents', 'detachment_id'), ('single_post_recon_escalations', 'detachment_id'), ('biometric_import_batches', 'detachment_id'), ('biometric_scans', 'detachment_id'),
               ('biometric_scan_events', 'detachment_id'), ('dar_relief_coverage', 'source_detachment_id'), ('guard_movement_reports', 'borrowed_to_detachment_id')) v(t, c);
select is((select closed_at is not null and outcome = 'returned' from public.awol_cases where detachment_id = pg_temp.u(201)), true, 'unblock: a closed AWOL case stays closed and keeps its outcome');
-- C6 allow + the document moves
select lives_ok($$select public.merge_detachment(pg_temp.u(204), pg_temp.u(205))$$, 'C6 allow: the kept site''s document for the period is voided');
select is(pg_temp.cnt('dmc_documents', 'detachment_id', pg_temp.u(205)), 2, 'C6 allow: the source document moved beside the voided one');
-- C7 allow: src linked + dst unmarked: the link moves, the kept site gets the store''s code
select lives_ok($$select public.merge_detachment(pg_temp.u(208), pg_temp.u(209))$$, 'C7 allow: the source is linked, the kept site is not');
select is((select detachment_id from public.mcdo_stores where id = pg_temp.u(2081)), pg_temp.u(209), 'the store link now names the kept site');
select is((select store_code from public.detachments where id = pg_temp.u(209)), 'PGT-2081', 'the kept site carries the linked store''s code');
select is((select summary ->> 'mcdo_mark' from public.detachment_merges where src_id = pg_temp.u(208)), 'src link moved', 'merge record summary: the link moved');
-- McDo: source linked, kept site roving with a held, a sent and a received report: the link wins, the kept site's mark and list are recorded, its reports keep their state
select lives_ok($$select public.merge_detachment(pg_temp.u(210), pg_temp.u(211))$$, 'McDo: a linked source into a roving kept site');
select is((select detachment_id from public.mcdo_stores where id = pg_temp.u(2101)), pg_temp.u(211), 'McDo: the link is at the kept site');
select is((select count(*)::int from public.mcdo_detachment_recon where detachment_id = pg_temp.u(211)) + (select count(*)::int from public.mcdo_roving_stores where detachment_id = pg_temp.u(211)), 0, 'McDo: the kept site''s roving mark and list are gone');
select is((select count(*)::int from public.detachment_merge_rows r join public.detachment_merges m on m.id = r.merge_id where m.src_id = pg_temp.u(210) and r.table_name in ('mcdo_detachment_recon', 'mcdo_roving_stores')), 2, 'recovery: the kept site''s dropped mark and list are in the merge record');
select is((select summary ->> 'mcdo_mark' from public.detachment_merges where src_id = pg_temp.u(210)), 'dst mark dropped (src linked to a store)', 'merge record summary: the kept site''s mark dropped');
-- catches: the recon delete running the franchise reset and re-deciding the kept site's held report (today's behaviour for any other delete)
select is((select string_agg(s.state || '/' || s.edited_after_send::text || '/' || s.input_rev::text || '/' || s.ai_failures::text, ',' order by s.uir_id) from public.uir_mcdo_sends s where s.uir_id in (pg_temp.u(2112), pg_temp.u(2113), pg_temp.u(2114))),
          (select string_agg(s.state || '/' || s.edited_after_send::text || '/' || s.input_rev::text || '/' || s.ai_failures::text, ',' order by s.uir_id) from pre3_sends s), 'McDo: the kept site''s held, sent and received reports keep state, edited_after_send, input_rev and failures');
select is((select count(*)::int from public.uir_mcdo_sends s join public.guard_uirs g on g.id = s.uir_id
            where s.uir_id in (pg_temp.u(2112), pg_temp.u(2113), pg_temp.u(2114)) and s.chain_group is distinct from public.mcdo_chain_group(g.detachment_id, g.risk_category, g.incident_type, public.mcdo_effective_pick(g.detachment_id, g.store_id, g.mcdo_store_id))), 0,
          'McDo: the chain keys of the kept site''s reports are the fresh values for the final link and list');
select is((select store_hash from public.uir_mcdo_sends where uir_id = pg_temp.u(2114)), null, 'McDo: a claim of the kept site whose effective store changed has its store hash cleared');
select is((select store_hash from public.uir_mcdo_sends where uir_id = pg_temp.u(2113)), null, 'McDo: (sent report: no hash was ever set) unchanged');
create function pg_temp.trigger_errors() returns bigint language plpgsql as $$ declare n bigint; begin if to_regclass('public.mcdo_trigger_errors') is null then return 0; end if; execute 'select count(*) from public.mcdo_trigger_errors' into n; return n; end $$;
select is(pg_temp.trigger_errors(), 0::bigint, 'McDo: no trigger error rows from the carry-over');
-- catches (deny): a forged ew.merge_relabel setting dropping the kept site's mark without being a merge: today's reset of its sends. (b) same-owner definer, no merge record for the pair
select is(public.pgtap_forge_definer(pg_temp.u(240)::text || '>' || pg_temp.u(241)::text, format('delete from public.mcdo_detachment_recon where detachment_id = %L', pg_temp.u(241))), 'ok', 'the forged dst-side recon delete ran');
select isnt((select state from public.uir_mcdo_sends where uir_id = pg_temp.u(2411)), 'held', 'forged setting, same-owner function, no merge record: the kept site''s sends are reset as today (dst exemption)');
-- (a) a session role with the pair's merge record present in this transaction
select lives_ok($$select public.merge_detachment(pg_temp.u(242), pg_temp.u(244))$$, 'forged-binding fixture: a real merge of u242 into u244 leaves its merge record');
set local session_replication_role = replica;
insert into public.detachments (id, name, area, city) values (pg_temp.u(242), 'pgTAP re-created 242', 'NCR', 'Pgtap City');
set local session_replication_role = origin;
update public.mcdo_detachment_recon set detachment_id = pg_temp.u(244) where detachment_id = pg_temp.u(243);
update public.mcdo_roving_stores set detachment_id = pg_temp.u(244) where detachment_id = pg_temp.u(243);
update public.guard_uirs set detachment_id = pg_temp.u(244) where id = pg_temp.u(2431);
set local role service_role;
select is(pg_temp.forge(pg_temp.u(242)::text || '>' || pg_temp.u(244)::text, format('delete from public.mcdo_detachment_recon where detachment_id = %L', pg_temp.u(244))), 'ok', 'the session-role dst-side recon delete ran');
reset role;
select isnt((select state from public.uir_mcdo_sends where uir_id = pg_temp.u(2431)), 'held', 'forged setting from a session role, merge record present: the kept site''s sends are reset as today (dst exemption)');
-- C8 allow: promotion. The kept site (226) is one of the source's children: it becomes a main (pre-image recorded), the other child moves under it
select lives_ok($$select public.merge_detachment(pg_temp.u(225), pg_temp.u(226))$$, 'C8 allow: the kept site is a child of the source and the source has another child');
select is((select parent_detachment_id from public.detachments where id = pg_temp.u(226)), null, 'promotion: the kept site is a main now');
select is((select parent_detachment_id from public.detachments where id = pg_temp.u(227)), pg_temp.u(226), 'promotion: the source''s other child is now under the kept site');
select is((select r.row ->> 'parent_detachment_id' from public.detachment_merge_rows r join public.detachment_merges m on m.id = r.merge_id where m.src_id = pg_temp.u(225) and r.table_name = 'detachments' and r.action = 'before_update' and r.row_id = pg_temp.u(226)::text), pg_temp.u(225)::text, 'recovery: the kept site''s parent before the merge is recorded');
select lives_ok($$select public.merge_detachment(pg_temp.u(228), pg_temp.u(229))$$, 'C8 allow: the kept site is the source''s only child');
select is((select parent_detachment_id from public.detachments where id = pg_temp.u(229)), null, 'promotion: an only child kept as the survivor becomes a main');
-- D2: sheet links
select lives_ok($$select public.merge_detachment(pg_temp.u(230), pg_temp.u(231))$$, 'D2: both sites on the same sheet row');
select is((select string_agg(detachment_id::text, ',') from public.master_sheet_links where sheet_row_id = 'pgtap-d2-a'), pg_temp.u(231)::text, 'D2: the sheet row keeps only the kept site''s link');
select is((select count(*)::int from public.detachment_merge_rows r join public.detachment_merges m on m.id = r.merge_id where m.src_id = pg_temp.u(230) and r.table_name = 'master_sheet_links' and r.action = 'deleted' and r.row ->> 'detachment_id' = pg_temp.u(230)::text), 1, 'recovery: the deleted source link is in the merge record');
select lives_ok($$select public.merge_detachment(pg_temp.u(232), pg_temp.u(233))$$, 'D2: the sites are on different sheet rows');
select is((select count(*)::int from public.master_sheet_links where sheet_row_id = 'pgtap-d2-b'), 0, 'D2: the source''s sheet row has no link left (it returns to "to pair")');
select is((select detachment_id from public.master_sheet_links where sheet_row_id = 'pgtap-d2-c'), pg_temp.u(233), 'D2: the kept site keeps its own row');
select lives_ok($$select public.merge_detachment(pg_temp.u(234), pg_temp.u(235))$$, 'D2: the kept site is unlinked');
select is((select detachment_id from public.master_sheet_links where sheet_row_id = 'pgtap-d2-d'), pg_temp.u(235), 'D2: the source''s link moved to the kept site');
-- biometric collision
select lives_ok($$select public.merge_detachment(pg_temp.u(236), pg_temp.u(237))$$, 'biometric: a merge where a live violation collides with one at the kept site');
select is((select string_agg(id::text || '/' || status || '/' || detachment_id::text, ',' order by id) from public.biometric_violations where import_batch_id = pg_temp.u(2360)),
          pg_temp.u(2361)::text || '/auto_resolved/' || pg_temp.u(237)::text || ',' || pg_temp.u(2362)::text || '/pending/' || pg_temp.u(237)::text || ',' || pg_temp.u(2363)::text || '/pending/' || pg_temp.u(237)::text,
          'biometric: the colliding source row is auto-resolved and moved, the kept row and the other source row stay pending at the kept site');
select is((select r.row ->> 'status' from public.detachment_merge_rows r where r.table_name = 'biometric_violations' and r.action = 'before_update' and r.row_id = pg_temp.u(2361)::text), 'pending', 'recovery: the auto-resolved row is recorded as it was');
-- R1-B1: the saved files stay under the source's folder, which the Security Assistant's reprint and signed-scan checks refuse after a move: the merge refuses while the source has a live saved DMC
select is(pg_temp.merr(pg_temp.u(246), pg_temp.u(247)), 'The old site has a saved DMC (its files stay under the old site) — void it first, then merge.', 'R1-B1: a live DMC with a saved file at the source refuses the merge');
-- R1-B3: a decided source violation beats a pending kept one (as unmanned_post_reviews does), so an IAS case on the decided row is never stranded behind an auto-resolved copy
select lives_ok($$select public.merge_detachment(pg_temp.u(250), pg_temp.u(251))$$, 'R1-B3: an escalated source violation meets a pending one at the kept site');
select is((select string_agg(id::text || '/' || status, ',' order by id) from public.biometric_violations where import_batch_id = pg_temp.u(2500)),
          pg_temp.u(2501)::text || '/escalated,' || pg_temp.u(2502)::text || '/auto_resolved', 'R1-B3: the escalated row stays live, the pending kept row is auto-resolved');
select is((select r.row ->> 'status' from public.detachment_merge_rows r where r.table_name = 'biometric_violations' and r.action = 'before_update' and r.row_id = pg_temp.u(2502)::text), 'pending', 'R1-B3: the auto-resolved kept row is recorded as it was');
-- R1-B6: the kept site's legacy store code is overwritten by the link's code (trigger), so its pre-image is in the merge record
select lives_ok($$select public.merge_detachment(pg_temp.u(252), pg_temp.u(253))$$, 'R1-B6: a linked source into an unlinked kept site with a legacy code');
select is((select store_code from public.detachments where id = pg_temp.u(253)), 'PGT-2520', 'R1-B6: the kept site now carries the store''s code');
select is((select r.row ->> 'store_code' from public.detachment_merge_rows r join public.detachment_merges m on m.id = r.merge_id where m.src_id = pg_temp.u(252) and r.table_name = 'detachments' and r.action = 'before_update' and r.row_id = pg_temp.u(253)::text), 'LEGACY-253', 'R1-B6: the overwritten legacy code is in the merge record');
-- R1-B2: a biometric upload inserts its scans in separate requests under the original site id: a merge between them would fail the next chunk, so a recent ingesting batch refuses; a crashed upload (stale) does not
select is(pg_temp.merr(pg_temp.u(254), pg_temp.u(255)), 'A biometric upload for this site is still running; try again once it finishes.', 'R1-B2: a batch ingesting for under 30 minutes refuses the merge');
select lives_ok($$select public.merge_detachment(pg_temp.u(256), pg_temp.u(257))$$, 'R1-B2: a batch stuck ingesting for hours does not block the merge');
-- R2-B1: the source row with an IAS case beats an acknowledged kept row (the case's link would otherwise sit on an auto-resolved row, and voiding the case could not reopen it)
select lives_ok($$select public.merge_detachment(pg_temp.u(258), pg_temp.u(259))$$, 'R2-B1: an escalated source violation with an IAS case meets an acknowledged one at the kept site');
select is((select string_agg(id::text || '/' || status || '/' || coalesce(ias_id::text, '-'), ',' order by id) from public.biometric_violations where import_batch_id = pg_temp.u(2581)),
          pg_temp.u(2582)::text || '/escalated/' || pg_temp.u(2580)::text || ',' || pg_temp.u(2583)::text || '/auto_resolved/-', 'R2-B1: the row with the IAS case stays live, the acknowledged kept row is auto-resolved');
-- R2-B1: two live cases on one violation cannot both stay live: refused, nothing moves
select is(pg_temp.merr(pg_temp.u(260), pg_temp.u(261)), 'Both sites have a violation for the same guard, day and shift, and each has its own IAS case — void one case first, then merge.', 'R2-B1: both rows of a pair hold an IAS case: the merge refuses');
-- #2696: the wrapper and the timeout are on the function
select is((select p.proconfig @> array['lock_timeout=15s'] from pg_proc p where p.oid = 'public.merge_detachment(uuid,uuid)'::regprocedure), true, 'merge_detachment carries lock_timeout = 15s');
select ok((select p.prosrc like '%when deadlock_detected%' and p.prosrc like '%when lock_not_available%' from pg_proc p where p.oid = 'public.merge_detachment(uuid,uuid)'::regprocedure), 'the body answers a lost deadlock and a lock timeout in its own words');
select ok(not has_function_privilege('service_role', 'public.detachment_merge_exempt_dst(uuid)', 'EXECUTE') and not has_function_privilege('authenticated', 'public.detachment_merge_exempt_dst(uuid)', 'EXECUTE'), 'the dst exemption helper is executable by no session role');

-- ===== R4-B4..B6: public.publish_biometric_batch publishes in one transaction ==================================================================================================
-- Site 3000: ready batch 30001 (period 11-01..11-15) with a pending violation in the period (30011), an escalated one (30012), a pending one outside the period (30013); site 3001 holds a pending one in the
-- period (30021) that is not this site's; batch 30002 is still ingesting; batch 30003 is already published.
set local session_replication_role = replica;
insert into public.detachments (id, name, area, city) select pg_temp.u(n), 'pgTAP publish site ' || n, 'NCR', 'Pgtap City' from generate_series(3000, 3001) n;
insert into public.biometric_import_batches (id, detachment_id, uploaded_by, period_start, period_end, file_path, original_filename, status) values
  (pg_temp.u(30001), pg_temp.u(3000), pg_temp.u(1), '2026-11-01', '2026-11-15', 'p/1.csv', '1.csv', 'ready'),
  (pg_temp.u(30002), pg_temp.u(3001), pg_temp.u(1), '2026-11-01', '2026-11-15', 'p/2.csv', '2.csv', 'ingesting'),
  (pg_temp.u(30003), pg_temp.u(3000), pg_temp.u(1), '2026-11-16', '2026-11-30', 'p/3.csv', '3.csv', 'published');
insert into public.biometric_violations (id, import_batch_id, detachment_id, guard_id, work_date, shift, violation_type, status) values
  (pg_temp.u(30011), pg_temp.u(30001), pg_temp.u(3000), pg_temp.u(101), '2026-11-03', 'DS', 'no_time_in', 'pending'),
  (pg_temp.u(30012), pg_temp.u(30001), pg_temp.u(3000), pg_temp.u(101), '2026-11-04', 'DS', 'no_time_in', 'escalated'),
  (pg_temp.u(30013), pg_temp.u(30001), pg_temp.u(3000), pg_temp.u(101), '2026-11-20', 'DS', 'no_time_in', 'pending'),
  (pg_temp.u(30021), pg_temp.u(30002), pg_temp.u(3001), pg_temp.u(101), '2026-11-03', 'DS', 'no_time_in', 'pending');
set local session_replication_role = origin;
-- R5-B1: the publish needs the Manhour EDIT permission the server action checks (requireSectionEdit('manhour')): u3001 is an admin with a classification that may edit it, u3002 an admin whose only classification is read-only there,
-- u1 an admin with no classification at all
insert into auth.users (id, email, aud, role) select pg_temp.u(n), 'pgtap-mg-' || n || '@pgtap.invalid', 'authenticated', 'authenticated' from generate_series(3001, 3002) n;
delete from public.admin_section_restrictions where section_key = 'manhour';
insert into public.admin_section_restrictions (classification, section_key, restricted_action) values ('hr', 'manhour', 'write');
update public.profiles set roles = array['admin'], admin_classifications = array['manhour'], status = 'active' where id = pg_temp.u(3001);
update public.profiles set roles = array['admin'], admin_classifications = array['hr'], status = 'active' where id = pg_temp.u(3002);
create function pg_temp.perr(b uuid, a uuid) returns text language plpgsql as $$ begin perform public.publish_biometric_batch(b, a, '{"actor_role":"admin","ip":null,"user_agent":null}'::jsonb); return 'ok'; exception when others then return sqlstate || ' ' || sqlerrm; end $$;
create function pg_temp.vst(v uuid) returns text language sql as $$ select status from public.biometric_violations where id = v $$;
create function pg_temp.bst(b uuid) returns text language sql as $$ select status from public.biometric_import_batches where id = b $$;

-- catches (deny): a guard session (or anon) running the publish: no row it cannot read or write may change
select ok(not has_function_privilege('anon', 'public.publish_biometric_batch(uuid, uuid, jsonb)', 'EXECUTE') and not has_function_privilege('authenticated', 'public.publish_biometric_batch(uuid, uuid, jsonb)', 'EXECUTE') and has_function_privilege('service_role', 'public.publish_biometric_batch(uuid, uuid, jsonb)', 'EXECUTE'), 'publish_biometric_batch: service_role only (R2-B5: no session role can pick the ip, user agent or actor)');
select ok((select not p.prosecdef and p.proconfig = array['search_path=""'] from pg_proc p where p.oid = 'public.publish_biometric_batch(uuid, uuid, jsonb)'::regprocedure), 'publish_biometric_batch is SECURITY INVOKER with an empty search_path, so RLS applies as the action''s own writes');
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);  -- actor u(2) is passed as p_actor
select is(pg_temp.perr(pg_temp.u(30001), pg_temp.u(2)), '42501 You may not publish biometric batches.', 'deny: a guard session is refused before any batch is read');
select set_config('request.jwt.claims', '{"role":"service_role"}', true);  -- actor u(3002) is passed as p_actor
select is(pg_temp.perr(pg_temp.u(30001), pg_temp.u(3002)), '42501 You may not publish biometric batches.', 'R5-B1 deny: an admin whose classification is read-only on Manhour cannot publish by calling the function directly');
select set_config('request.jwt.claims', '{"role":"service_role"}', true);  -- actor u(1) is passed as p_actor
select is(pg_temp.perr(pg_temp.u(30001), pg_temp.u(1)), '42501 You may not publish biometric batches.', 'R5-B1 deny: an admin with no classification cannot publish either');
reset role;
select set_config('request.jwt.claims', '', true);
select is(pg_temp.bst(pg_temp.u(30001)) || '/' || pg_temp.vst(pg_temp.u(30011)), 'ready/pending', 'deny: the refused attempts changed nothing');

-- catches (allow): an admin who may edit Manhour publishing a ready batch: the batch flips and the site''s pending violations of the period resolve, escalated and out-of-period / other-site rows untouched
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);  -- actor u(3001) is passed as p_actor
select is(pg_temp.perr(pg_temp.u(30002), pg_temp.u(3001)), 'P0001 This batch is not ready to publish (it may still be uploading or already published).', 'an ingesting batch is refused');
select is(pg_temp.perr(pg_temp.u(30001), pg_temp.u(3001)), 'ok', 'allow: an admin publishes a ready batch');
reset role;
select set_config('request.jwt.claims', '', true);
select is(pg_temp.bst(pg_temp.u(30001)), 'published', 'the batch is published');
select is(pg_temp.vst(pg_temp.u(30011)) || '/' || pg_temp.vst(pg_temp.u(30012)) || '/' || pg_temp.vst(pg_temp.u(30013)) || '/' || pg_temp.vst(pg_temp.u(30021)), 'resolved/escalated/pending/pending',
          'the period''s pending violation of the site resolved; the escalated one, the out-of-period one and the other site''s one did not');
select is(pg_temp.bst(pg_temp.u(30002)) || '/' || pg_temp.vst(pg_temp.u(30021)), 'ingesting/pending', 'the refused ingesting batch changed nothing');

-- catches (R4-B4): replaying a finished publish resolving a violation created after it
set local session_replication_role = replica;
insert into public.biometric_violations (id, import_batch_id, detachment_id, guard_id, work_date, shift, violation_type, status)
  values (pg_temp.u(30014), pg_temp.u(30001), pg_temp.u(3000), pg_temp.u(101), '2026-11-05', 'NS', 'no_time_out', 'pending');
set local session_replication_role = origin;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);  -- actor u(3001) is passed as p_actor
select is(pg_temp.perr(pg_temp.u(30001), pg_temp.u(3001)), 'P0001 This batch is not ready to publish (it may still be uploading or already published).', 'R4-B4: a second publish of a published batch is refused');
select is(pg_temp.perr(pg_temp.u(30003), pg_temp.u(3001)), 'P0001 This batch is not ready to publish (it may still be uploading or already published).', 'R4-B4: an already published batch is refused');
reset role;
select set_config('request.jwt.claims', '', true);
select is(pg_temp.vst(pg_temp.u(30014)), 'pending', 'R4-B4: the violation that appeared after the publish stays pending');

-- ===== #3054 + #3418: the stamped member list of a pool (demand_snapshots.pool_member_ids) follows the merge ========================================================
-- Each shape: both sites have a row on the date and share one pool. catches: the list still naming the deleted source, pool_member_count still counting two sites that became one, and the kept site's row
-- missing the source's regular posts (lib/demand/totals.ts poolSplitFor then reads rows that do not equal the list and drops the per-site breakdown of the day, or shows a split that does not add up).
create function pg_temp.srt(a uuid[]) returns uuid[] language sql immutable as $$ select array_agg(x order by x) from unnest(a) x $$;
create function pg_temp.pre_images(src_site uuid) returns text language sql as $$
  select count(*) || '/' || count(distinct r.row_id) from public.detachment_merge_rows r join public.detachment_merges m on m.id = r.merge_id
   where m.src_id = src_site and r.table_name = 'demand_snapshots' and r.action = 'before_update' $$;
create function pg_temp.pool_row(site uuid, d date) returns text language sql as $$
  select concat_ws('/', coalesce(pool_member_count::text, '-'), regular_ds_count, regular_ns_count, coalesce(pool_reg_ds::text, '-'), coalesce(pool_reg_ns::text, '-'), (pool_detachment_id = detachment_id)::text)
    from public.demand_snapshots where detachment_id = site and snapshot_date = d $$;
create function pg_temp.stamped(main uuid, d date) returns uuid[] language sql as $$
  select pg_temp.srt(array_agg(detachment_id)) from public.demand_snapshots where pool_detachment_id = main and snapshot_date = d $$;
create function pg_temp.pool_ids(main uuid, d date) returns uuid[] language sql as $$
  select pool_member_ids from public.demand_snapshots where detachment_id = main and snapshot_date = d $$;
create function pg_temp.unknown_flag(main uuid, d date) returns boolean language sql as $$
  select pool_split_unknown from public.demand_snapshots where detachment_id = main and snapshot_date = d $$;
set local session_replication_role = replica;
-- A 40001 main with subs 40002 (kept) and 40003; B 40011 main with subs 40012 (merged away) and 40013; C 40021 main with subs 40022 (merged away), 40023 (kept), 40024; D 40031 / 40034 two mains, subs 40032 + 40033 and 40035
insert into public.detachments (id, name, area, city, parent_detachment_id)
select pg_temp.u(n), 'pgTAP pool site ' || n, 'NCR', 'Pgtap City', case when p = 0 then null else pg_temp.u(p) end
  from (values (40001, 0), (40002, 40001), (40003, 40001), (40011, 0), (40012, 40011), (40013, 40011), (40021, 0), (40022, 40021), (40023, 40021), (40024, 40021),
               (40031, 0), (40032, 40031), (40033, 40031), (40034, 0), (40035, 40034),
               (40041, 0), (40042, 40041), (40043, 40041), (40051, 0), (40052, 40051), (40053, 40051), (40061, 0), (40062, 40061), (40063, 40061),
               (40071, 0), (40072, 40071), (40073, 40071), (40081, 0), (40082, 40081), (40091, 0), (40092, 40091), (40093, 0),
               (40101, 0), (40102, 40101), (40103, 40101), (40104, 0), (40105, 40104), (40131, 0), (40132, 40131), (40133, 40131), (40134, 0), (40135, 40134),
               (40121, 0), (40122, 40121), (40123, 40121), (40124, 0), (40125, 40124),
               (40141, 0), (40142, 40141), (40143, 40141), (40144, 0), (40145, 40144), (40146, 40144), (40151, 0), (40152, 40151), (40153, 0),
               (40161, 0), (40162, 40161), (40163, 0), (40164, 40163), (40171, 0), (40172, 40171), (40173, 0), (40174, 40173),
               (40181, 0), (40182, 40181), (40183, 0), (40184, 0), (40191, 0), (40192, 40191), (40193, 0), (40194, 0)) v(n, p);
insert into public.demand_snapshots (detachment_id, snapshot_date, pool_detachment_id, pool_member_count, pool_member_ids, regular_ds_count, regular_ns_count, pool_reg_ds, pool_reg_ns, pool_on_duty) values
  -- A (promotion): 12-02 the pool main 40001 lists itself, 40002 and 40003 (count 3 = the list); 12-03 the kept site 40002 has no row
  (pg_temp.u(40001), '2026-12-02', pg_temp.u(40001), 3, pg_temp.srt(array[pg_temp.u(40001), pg_temp.u(40002), pg_temp.u(40003)]), 2, 1, 7, 3, 9),
  (pg_temp.u(40002), '2026-12-02', pg_temp.u(40001), null, null, 3, 1, null, null, null),
  (pg_temp.u(40003), '2026-12-02', pg_temp.u(40001), null, null, 2, 1, null, null, null),
  (pg_temp.u(40001), '2026-12-03', pg_temp.u(40001), 2, pg_temp.srt(array[pg_temp.u(40001), pg_temp.u(40003)]), 2, 1, 4, 2, 5),
  (pg_temp.u(40003), '2026-12-03', pg_temp.u(40001), null, null, 2, 1, null, null, null),
  -- B (a sub-site merged into its own main)
  (pg_temp.u(40011), '2026-12-02', pg_temp.u(40011), 3, pg_temp.srt(array[pg_temp.u(40011), pg_temp.u(40012), pg_temp.u(40013)]), 2, 1, 6, 3, 8),
  (pg_temp.u(40012), '2026-12-02', pg_temp.u(40011), null, null, 3, 1, null, null, null),
  (pg_temp.u(40013), '2026-12-02', pg_temp.u(40011), null, null, 1, 1, null, null, null),
  -- C (two subs of a third main)
  (pg_temp.u(40021), '2026-12-02', pg_temp.u(40021), 4, pg_temp.srt(array[pg_temp.u(40021), pg_temp.u(40022), pg_temp.u(40023), pg_temp.u(40024)]), 1, 1, 8, 4, 12),
  (pg_temp.u(40022), '2026-12-02', pg_temp.u(40021), null, null, 3, 1, null, null, null),
  (pg_temp.u(40023), '2026-12-02', pg_temp.u(40021), null, null, 2, 1, null, null, null),
  (pg_temp.u(40024), '2026-12-02', pg_temp.u(40021), null, null, 2, 1, null, null, null),
  -- D (cross-pool: the merged-away sub 40032 is in the pool of 40031, the kept site 40035 in the pool of 40034)
  (pg_temp.u(40031), '2026-12-02', pg_temp.u(40031), 3, pg_temp.srt(array[pg_temp.u(40031), pg_temp.u(40032), pg_temp.u(40033)]), 1, 0, 5, 1, 6),
  (pg_temp.u(40032), '2026-12-02', pg_temp.u(40031), null, null, 2, 1, null, null, null),
  (pg_temp.u(40033), '2026-12-02', pg_temp.u(40031), null, null, 2, 0, null, null, null),
  (pg_temp.u(40034), '2026-12-02', pg_temp.u(40034), 2, pg_temp.srt(array[pg_temp.u(40034), pg_temp.u(40035)]), 3, 1, 5, 2, 7),
  (pg_temp.u(40035), '2026-12-02', pg_temp.u(40034), null, null, 2, 1, null, null, null),
  -- E (a chain of cross-pool merges): main P 40041 with subs A 40042 (1 DS post) and B 40043 (3); main Q 40051 with subs X 40052 (3) and Y 40053 (1); both pools total 4 regular DS posts
  (pg_temp.u(40041), '2026-12-02', pg_temp.u(40041), 3, pg_temp.srt(array[pg_temp.u(40041), pg_temp.u(40042), pg_temp.u(40043)]), 0, 0, 4, 0, 4),
  (pg_temp.u(40042), '2026-12-02', pg_temp.u(40041), null, null, 1, 0, null, null, null),
  (pg_temp.u(40043), '2026-12-02', pg_temp.u(40041), null, null, 3, 0, null, null, null),
  (pg_temp.u(40051), '2026-12-02', pg_temp.u(40051), 3, pg_temp.srt(array[pg_temp.u(40051), pg_temp.u(40052), pg_temp.u(40053)]), 0, 0, 4, 0, 4),
  (pg_temp.u(40052), '2026-12-02', pg_temp.u(40051), null, null, 3, 0, null, null, null),
  (pg_temp.u(40053), '2026-12-02', pg_temp.u(40051), null, null, 1, 0, null, null, null),
  -- F (an empty live sub is the kept site): main 40061 lists itself, the staffed sub 40062 and the empty live sub 40063 (count 3, no row for 40063)
  (pg_temp.u(40061), '2026-12-02', pg_temp.u(40061), 3, pg_temp.srt(array[pg_temp.u(40061), pg_temp.u(40062), pg_temp.u(40063)]), 2, 1, 5, 2, 6),
  (pg_temp.u(40062), '2026-12-02', pg_temp.u(40061), null, null, 3, 1, null, null, null),
  -- G (R2-B2): main P2 40071 lists itself, the staffed sub A2 40072 (3 DS posts) and the empty sub E2 40073 (no row); main Q2 40081 lists itself and X2 40082 (3 DS posts)
  (pg_temp.u(40071), '2026-12-02', pg_temp.u(40071), 3, pg_temp.srt(array[pg_temp.u(40071), pg_temp.u(40072), pg_temp.u(40073)]), 0, 0, 3, 0, 3),
  (pg_temp.u(40072), '2026-12-02', pg_temp.u(40071), null, null, 3, 0, null, null, null),
  (pg_temp.u(40081), '2026-12-02', pg_temp.u(40081), 2, pg_temp.srt(array[pg_temp.u(40081), pg_temp.u(40082)]), 0, 0, 3, 0, 3),
  (pg_temp.u(40082), '2026-12-02', pg_temp.u(40081), null, null, 3, 0, null, null, null),
  -- H (R2-B3): main 40091 lists itself and the empty sub 40092 (no row); 40093 is a site with no snapshot row at all
  (pg_temp.u(40091), '2026-12-02', pg_temp.u(40091), 2, pg_temp.srt(array[pg_temp.u(40091), pg_temp.u(40092)]), 2, 1, 2, 1, 3),
  -- I (R5-B1 sequence a): main M 40101 lists itself and the staffed subs A 40102 and B 40103 (count 3); main Q 40104 lists itself and the staffed sub X 40105 (count 2). Q is merged into M (cross-pool), then A into B
  (pg_temp.u(40101), '2026-12-02', pg_temp.u(40101), 3, pg_temp.srt(array[pg_temp.u(40101), pg_temp.u(40102), pg_temp.u(40103)]), 1, 1, 6, 3, 6),
  (pg_temp.u(40102), '2026-12-02', pg_temp.u(40101), null, null, 3, 1, null, null, null),
  (pg_temp.u(40103), '2026-12-02', pg_temp.u(40101), null, null, 2, 1, null, null, null),
  (pg_temp.u(40104), '2026-12-02', pg_temp.u(40104), 2, pg_temp.srt(array[pg_temp.u(40104), pg_temp.u(40105)]), 1, 0, 4, 1, 4),
  (pg_temp.u(40105), '2026-12-02', pg_temp.u(40104), null, null, 3, 1, null, null, null),
  -- K (R5-B1 sequence b): the same shape with B 40123 listed and rowless: main M 40121 (A 40122, B 40123), main Q 40124 (X 40125). Q is merged into M, then X into A
  (pg_temp.u(40121), '2026-12-02', pg_temp.u(40121), 3, pg_temp.srt(array[pg_temp.u(40121), pg_temp.u(40122), pg_temp.u(40123)]), 1, 1, 6, 3, 6),
  (pg_temp.u(40122), '2026-12-02', pg_temp.u(40121), null, null, 3, 1, null, null, null),
  (pg_temp.u(40124), '2026-12-02', pg_temp.u(40124), 2, pg_temp.srt(array[pg_temp.u(40124), pg_temp.u(40125)]), 1, 0, 4, 1, 4),
  (pg_temp.u(40125), '2026-12-02', pg_temp.u(40124), null, null, 3, 1, null, null, null),
  -- L (R6-F1): fixture I again with its own ids: Q 40134 into M 40131, then A 40132 into the foreign sub X 40135
  (pg_temp.u(40131), '2026-12-02', pg_temp.u(40131), 3, pg_temp.srt(array[pg_temp.u(40131), pg_temp.u(40132), pg_temp.u(40133)]), 1, 1, 6, 3, 6),
  (pg_temp.u(40132), '2026-12-02', pg_temp.u(40131), null, null, 3, 1, null, null, null),
  (pg_temp.u(40133), '2026-12-02', pg_temp.u(40131), null, null, 2, 1, null, null, null),
  (pg_temp.u(40134), '2026-12-02', pg_temp.u(40134), 2, pg_temp.srt(array[pg_temp.u(40134), pg_temp.u(40135)]), 1, 0, 4, 1, 4),
  (pg_temp.u(40135), '2026-12-02', pg_temp.u(40134), null, null, 3, 1, null, null, null),
  -- N (R7-B1, Codex's sequence): a day written BEFORE the list column (every pool_member_ids NULL). M 40141 (count 3, 6 DS: its own 1, A 40142 has 2, B 40143 has 3), Q 40144 (count 3, subs X 40145 with 1 and Y 40146 with 2)
  (pg_temp.u(40141), '2026-12-02', pg_temp.u(40141), 3, null, 1, 0, 6, 0, 6),
  (pg_temp.u(40142), '2026-12-02', pg_temp.u(40141), null, null, 2, 0, null, null, null),
  (pg_temp.u(40143), '2026-12-02', pg_temp.u(40141), null, null, 3, 0, null, null, null),
  (pg_temp.u(40144), '2026-12-02', pg_temp.u(40144), 3, null, 0, 0, 3, 0, 3),
  (pg_temp.u(40145), '2026-12-02', pg_temp.u(40144), null, null, 1, 0, null, null, null),
  (pg_temp.u(40146), '2026-12-02', pg_temp.u(40144), null, null, 2, 0, null, null, null),
  -- O (R8-B1): a historical legacy day: main M 40151 (count 2, 4 DS) and its sub S 40152 (1 DS; M holds 3). A later duplicate D 40153 has no row on that day
  (pg_temp.u(40151), '2026-12-02', pg_temp.u(40151), 2, null, 3, 0, 4, 0, 4),
  (pg_temp.u(40152), '2026-12-02', pg_temp.u(40151), null, null, 1, 0, null, null, null),
  -- P (R9-B1, Codex's sequence): a day written BEFORE the list column. Kept main M 40161 (count 2, 4 DS) whose only sub E 40162 was empty (no row); source main Q 40163 (count 2) with a staffed sub X 40164 whose row carries 0 posts
  (pg_temp.u(40161), '2026-12-02', pg_temp.u(40161), 2, null, 4, 0, 4, 0, 4),
  (pg_temp.u(40163), '2026-12-02', pg_temp.u(40163), 2, null, 0, 0, 0, 0, 0),
  (pg_temp.u(40164), '2026-12-02', pg_temp.u(40163), null, null, 0, 0, null, null, null),
  -- R (R9-B1, the source has no row): the same shape, but the source main 40173 has no row that day; its sub X 40174 does
  (pg_temp.u(40171), '2026-12-02', pg_temp.u(40171), 2, null, 4, 0, 4, 0, 4),
  (pg_temp.u(40174), '2026-12-02', pg_temp.u(40173), null, null, 0, 0, null, null, null),
  -- S (R9-B1, the kept site is a sub): kept site S 40182 is a sub of the legacy main M 40181 (count 2, 4 DS); source main Q 40183 with X 40184 stamped into it that day (X is not its child: a main with children cannot be merged into a sub)
  (pg_temp.u(40181), '2026-12-02', pg_temp.u(40181), 2, null, 3, 0, 4, 0, 4),
  (pg_temp.u(40182), '2026-12-02', pg_temp.u(40181), null, null, 1, 0, null, null, null),
  (pg_temp.u(40183), '2026-12-02', pg_temp.u(40183), 2, null, 0, 0, 0, 0, 0),
  (pg_temp.u(40184), '2026-12-02', pg_temp.u(40183), null, null, 0, 0, null, null, null),
  -- T (R9-B1, the kept pool has a list): main M 40191 lists itself and the rowless sub E 40192 (count 2, 4 DS); source main Q 40193 is a legacy pool (no list) with X 40194 stamped into it
  (pg_temp.u(40191), '2026-12-02', pg_temp.u(40191), 2, pg_temp.srt(array[pg_temp.u(40191), pg_temp.u(40192)]), 4, 0, 4, 0, 4),
  (pg_temp.u(40193), '2026-12-02', pg_temp.u(40193), 2, null, 0, 0, 0, 0, 0),
  (pg_temp.u(40194), '2026-12-02', pg_temp.u(40193), null, null, 0, 0, null, null, null);
set local session_replication_role = origin;

-- A: the pool main merged into its own sub-site (promotion)
select lives_ok($$select public.merge_detachment(pg_temp.u(40001), pg_temp.u(40002))$$, 'pool member list: a pool main merged into one of its sub-sites that both have a snapshot for');
select is(pg_temp.pool_row(pg_temp.u(40002), '2026-12-02'), '2/5/2/7/3/true', 'promotion: the kept site is the pool main with ONE site fewer (2), the two sites'' regular posts in its row (3+2 DS, 1+1 NS) and the pool figures');
select is(pg_temp.pool_ids(pg_temp.u(40002), '2026-12-02'), pg_temp.srt(array[pg_temp.u(40002), pg_temp.u(40003)]), 'promotion: the list names the kept site once and no longer the source');
select is(pg_temp.stamped(pg_temp.u(40002), '2026-12-02'), pg_temp.srt(array[pg_temp.u(40002), pg_temp.u(40003)]), 'promotion: the rows stamped into the pool are exactly the sites its list names (the split stays visible)');
select is((select concat_ws('/', pool_member_count, (pool_member_ids = pg_temp.srt(array[pg_temp.u(40002), pg_temp.u(40003)]))::text, (pool_detachment_id = detachment_id)::text) from public.demand_snapshots where detachment_id = pg_temp.u(40002) and snapshot_date = '2026-12-03'), '2/true/true', 'promotion: a date the kept site had no row on: the source''s row moves with its list pointing at the kept site, the count unchanged');
select is(pg_temp.pre_images(pg_temp.u(40001)), '3/3', 'promotion: one pre-image per changed row (the main of 12-02, the kept row of 12-02, the main of 12-03), none twice though two steps change the kept row');
select is((select (r.row ->> 'regular_ds_count') || '/' || coalesce(r.row ->> 'pool_member_ids', 'null') from public.detachment_merge_rows r join public.detachment_merges m on m.id = r.merge_id
            where m.src_id = pg_temp.u(40001) and r.table_name = 'demand_snapshots' and r.action = 'before_update' and r.row_id = (select id::text from public.demand_snapshots where detachment_id = pg_temp.u(40002) and snapshot_date = '2026-12-02')),
          '3/null', 'promotion: the kept row is recorded as it was (its own 3 DS, no list), not after the first of the two steps');

-- B: a sub-site merged into its own main
select lives_ok($$select public.merge_detachment(pg_temp.u(40012), pg_temp.u(40011))$$, 'pool member list: a sub-site merged into its own pool main');
select is(pg_temp.pool_row(pg_temp.u(40011), '2026-12-02'), '2/5/2/6/3/true', 'sub into its main: one site fewer (2), the main''s row holds both sites'' regular posts (2+3 DS, 1+1 NS), the pool total is unchanged');
select is(pg_temp.pool_ids(pg_temp.u(40011), '2026-12-02'), pg_temp.srt(array[pg_temp.u(40011), pg_temp.u(40013)]), 'sub into its main: the list is the main and the other sub');
select is(pg_temp.stamped(pg_temp.u(40011), '2026-12-02'), pg_temp.pool_ids(pg_temp.u(40011), '2026-12-02'), 'sub into its main: the rows stamped into the pool equal the list');
select is(pg_temp.pre_images(pg_temp.u(40012)), '1/1', 'sub into its main: the main''s row is recorded once (the dropped sub row is recorded by the collision step, not here)');
select is((select jsonb_array_length(r.row -> 'pool_member_ids') from public.detachment_merge_rows r join public.detachment_merges m on m.id = r.merge_id where m.src_id = pg_temp.u(40012) and r.table_name = 'demand_snapshots' and r.action = 'before_update'), 3, 'sub into its main: the pre-image still names all three sites');

-- C: two subs of a third main
select lives_ok($$select public.merge_detachment(pg_temp.u(40022), pg_temp.u(40023))$$, 'pool member list: two subs of the same main merged');
select is(pg_temp.pool_row(pg_temp.u(40021), '2026-12-02'), '3/1/1/8/4/true', 'two subs: the third main''s count drops by one and its own regular posts and pool figures stay');
select is(pg_temp.pool_row(pg_temp.u(40023), '2026-12-02'), '-/5/2/-/-/false', 'two subs: the kept sub''s row takes the source''s regular posts (2+3 DS, 1+1 NS)');
select is(pg_temp.pool_ids(pg_temp.u(40021), '2026-12-02'), pg_temp.srt(array[pg_temp.u(40021), pg_temp.u(40023), pg_temp.u(40024)]), 'two subs: the main''s list is itself, the kept sub and the other sub');
select is(pg_temp.stamped(pg_temp.u(40021), '2026-12-02'), pg_temp.pool_ids(pg_temp.u(40021), '2026-12-02'), 'two subs: the rows stamped into the pool equal the list');
select is(pg_temp.pre_images(pg_temp.u(40022)), '2/2', 'two subs: the third main''s row and the kept sub''s row are each recorded once');

-- D: the two sites are in different pools that day
select lives_ok($$select public.merge_detachment(pg_temp.u(40032), pg_temp.u(40035))$$, 'pool member list: a merge of two subs of different mains');
select is(pg_temp.unknown_flag(pg_temp.u(40031), '2026-12-02') and pg_temp.unknown_flag(pg_temp.u(40034), '2026-12-02'), true, 'cross-pool: the source''s row was dropped with nothing folded: both pools are FLAGGED split-unknown (the split of that day stays hidden for good)');
select is(pg_temp.pool_ids(pg_temp.u(40031), '2026-12-02'), pg_temp.srt(array[pg_temp.u(40031), pg_temp.u(40033), pg_temp.u(40035)]), 'cross-pool: the source''s pool list is kept, the source renamed to the kept site (the list is not thrown away)');
select is(pg_temp.pool_ids(pg_temp.u(40034), '2026-12-02'), pg_temp.srt(array[pg_temp.u(40034), pg_temp.u(40035)]), 'cross-pool: the kept site''s pool list does not name the source and stays as it was');
select isnt(pg_temp.stamped(pg_temp.u(40031), '2026-12-02'), pg_temp.pool_ids(pg_temp.u(40031), '2026-12-02'), 'cross-pool: the rows stamped into that pool no longer equal its list (the kept site''s row sits in another pool)');
select is(pg_temp.pool_row(pg_temp.u(40035), '2026-12-02') || '/' || (select pool_detachment_id::text from public.demand_snapshots where detachment_id = pg_temp.u(40035) and snapshot_date = '2026-12-02'), '-/2/1/-/-/false/' || pg_temp.u(40034)::text, 'cross-pool: the kept site''s row keeps its own pool and regular posts (nothing is folded across pools)');
select is(pg_temp.pool_row(pg_temp.u(40031), '2026-12-02') || '/' || pg_temp.pool_row(pg_temp.u(40034), '2026-12-02'), '3/1/0/5/1/true/2/3/1/5/2/true', 'cross-pool: the source''s pool count is unchanged (the kept site was not in its list) and the kept site''s pool is untouched');

-- E: a chain of cross-pool merges. catches: each collision dropping a row unfolded while writing the kept site into the list, so the last merge (Q into P) stamps X and Y into P and the list matches them again:
-- the chart would show X with 3 and Y with 1 posts against P's total, the figures of the two sites that were replaced (1 and 3), the same sum
select lives_ok($$select public.merge_detachment(pg_temp.u(40042), pg_temp.u(40052))$$, 'pool member list chain: A into X (X is in the other pool)');
select lives_ok($$select public.merge_detachment(pg_temp.u(40043), pg_temp.u(40053))$$, 'pool member list chain: B into Y (Y is in the other pool)');
select lives_ok($$select public.merge_detachment(pg_temp.u(40051), pg_temp.u(40041))$$, 'pool member list chain: Q into P');
select is(pg_temp.unknown_flag(pg_temp.u(40041), '2026-12-02'), true, 'chain: P is flagged by the first collision and no later merge turns the flag off');
select is(pg_temp.pool_ids(pg_temp.u(40041), '2026-12-02'), pg_temp.srt(array[pg_temp.u(40041), pg_temp.u(40052), pg_temp.u(40053)]), 'chain: P''s list follows each rename (A and B became X and Y) and is the list of the sites the count of 3 stood for');
select is((select cardinality(pool_member_ids) = pool_member_count from public.demand_snapshots where detachment_id = pg_temp.u(40041) and snapshot_date = '2026-12-02'), true, 'chain: the count is the list''s length');

-- F: a staffed sub merged into the empty live sub of the same main. catches: pool_member_count staying 3 for two sites (the "+N subs" labels show one sub too many) and the list still naming the source
select lives_ok($$select public.merge_detachment(pg_temp.u(40062), pg_temp.u(40063))$$, 'pool member list: a staffed sub merged into the empty live sub (no row) of the same main');
select is(pg_temp.pool_row(pg_temp.u(40061), '2026-12-02'), '2/2/1/5/2/true', 'empty kept sub: the main''s count drops from 3 to 2 and its own posts and pool figures stay');
select is(pg_temp.pool_ids(pg_temp.u(40061), '2026-12-02'), pg_temp.srt(array[pg_temp.u(40061), pg_temp.u(40063)]), 'empty kept sub: the list names the kept site once and no longer the source');
select is(pg_temp.pool_row(pg_temp.u(40063), '2026-12-02') || '/' || (select pool_detachment_id::text from public.demand_snapshots where detachment_id = pg_temp.u(40063) and snapshot_date = '2026-12-02'), '-/3/1/-/-/false/' || pg_temp.u(40061)::text, 'empty kept sub: the source''s row moved to the kept site with its posts, still in the main''s pool');
select is(pg_temp.stamped(pg_temp.u(40061), '2026-12-02'), pg_temp.pool_ids(pg_temp.u(40061), '2026-12-02'), 'empty kept sub: the rows stamped into the pool equal the list');

-- G (R2-B2): A2 (staffed, P2) into X2 (staffed, Q2), X2 into the empty E2 of P2, then Q2 into P2. catches: E2 inheriting X2's row and being restamped into P2, so P2's list [P2, A2, E2] covers every surviving row
-- and the 3 posts of Q2's site pass the sum check against the 3 posts of A2 (the chart would show E2 supplying the posts that belonged to A2)
select lives_ok($$select public.merge_detachment(pg_temp.u(40072), pg_temp.u(40082))$$, 'pool member list R2-B2: staffed A2 into the staffed X2 of another pool');
select lives_ok($$select public.merge_detachment(pg_temp.u(40082), pg_temp.u(40073))$$, 'pool member list R2-B2: X2 into the empty E2 of A2''s pool');
select lives_ok($$select public.merge_detachment(pg_temp.u(40081), pg_temp.u(40071))$$, 'pool member list R2-B2: Q2 into P2');
select is(pg_temp.unknown_flag(pg_temp.u(40071), '2026-12-02'), true, 'R2-B2: P2 is flagged split-unknown, so no split shows although E2 now holds 3 posts');
select is((select cardinality(pool_member_ids) = pool_member_count from public.demand_snapshots where detachment_id = pg_temp.u(40071) and snapshot_date = '2026-12-02'), true, 'R2-B2: P2''s count is its list''s length');

-- H (R2-B3): the empty listed sub E3 into a site with no row (ABSENT KEPT SITE: renamed in the list), then that site into the main (SAME POOL: dedupe). catches: the rename skipped because the source has no row, so the second
-- merge never finds the kept site in the list and the main's count stays at 2 for one site (the "+N subs" label shows a phantom sub)
select lives_ok($$select public.merge_detachment(pg_temp.u(40092), pg_temp.u(40093))$$, 'pool member list R2-B3: the empty listed sub into a site with no snapshot row');
select is(pg_temp.pool_ids(pg_temp.u(40091), '2026-12-02'), pg_temp.srt(array[pg_temp.u(40091), pg_temp.u(40093)]), 'absent kept site: the list names the kept site in the empty source''s place (no row to move, nothing to lose)');
select is(pg_temp.pool_row(pg_temp.u(40091), '2026-12-02'), '2/2/1/2/1/true', 'absent kept site: the count is unchanged (still two sites)');
select lives_ok($$select public.merge_detachment(pg_temp.u(40093), pg_temp.u(40091))$$, 'pool member list R2-B3: that site into the main');
select is(pg_temp.pool_row(pg_temp.u(40091), '2026-12-02'), '1/2/1/2/1/true', 'same pool: the main''s count drops to 1 and its own posts and pool figures stay');
select is(pg_temp.pool_ids(pg_temp.u(40091), '2026-12-02'), array[pg_temp.u(40091)], 'same pool: the list is the main alone');

-- I (R5-B1 sequence a): main Q (with the staffed sub X) merged into main M (list M, A, B; count 3), then A into B. catches: a cross-pool merge throwing M's list away, so the second merge can only guess: the count stayed 3 (a
-- "+2 subs" label for M and B) because the three rows left stamped into M looked like three counted sites
select lives_ok($$select public.merge_detachment(pg_temp.u(40104), pg_temp.u(40101))$$, 'pool member list R5-B1 (a): a pool main merged into another pool main');
select is(pg_temp.unknown_flag(pg_temp.u(40101), '2026-12-02'), true, 'R5-B1 (a): M is flagged split-unknown by the cross-pool merge');
select is(pg_temp.pool_ids(pg_temp.u(40101), '2026-12-02'), pg_temp.srt(array[pg_temp.u(40101), pg_temp.u(40102), pg_temp.u(40103)]), 'R5-B1 (a): M''s list is kept: the sites its count of 3 stood for');
select is(pg_temp.pool_row(pg_temp.u(40101), '2026-12-02'), '3/1/1/6/3/true', 'R5-B1 (a): M''s count is unchanged');
select is(pg_temp.stamped(pg_temp.u(40101), '2026-12-02'), pg_temp.srt(array[pg_temp.u(40101), pg_temp.u(40102), pg_temp.u(40103), pg_temp.u(40105)]), 'R5-B1 (a): the foreign sub X is now stamped into M (four rows, three counted sites)');
select lives_ok($$select public.merge_detachment(pg_temp.u(40102), pg_temp.u(40103))$$, 'pool member list R5-B1 (a): two counted subs of M merged');
select is(pg_temp.pool_row(pg_temp.u(40101), '2026-12-02'), '2/1/1/6/3/true', 'R5-B1 (a): M''s count drops from 3 to 2 although three rows are still stamped into it');
select is(pg_temp.pool_ids(pg_temp.u(40101), '2026-12-02'), pg_temp.srt(array[pg_temp.u(40101), pg_temp.u(40103)]), 'R5-B1 (a): the list is M and B');
select is(pg_temp.unknown_flag(pg_temp.u(40101), '2026-12-02'), true, 'R5-B1 (a): the flag is still set (a merge never clears it)');
select is(pg_temp.pool_row(pg_temp.u(40103), '2026-12-02'), '-/5/2/-/-/false', 'R5-B1 (a): the kept sub''s row takes the source''s regular posts (2+3 DS, 1+1 NS)');

-- K (R5-B1 sequence b): the same setup with B rowless, X (foreign, restamped into M) merged into A. catches: the count falling to 2 because only two rows are stamped into M after X's row is gone, though M, A and B,
-- all three counted sites, are intact (the label would hide a sub)
select lives_ok($$select public.merge_detachment(pg_temp.u(40124), pg_temp.u(40121))$$, 'pool member list R5-B1 (b): a pool main merged into another pool main (B has no row)');
select lives_ok($$select public.merge_detachment(pg_temp.u(40125), pg_temp.u(40122))$$, 'pool member list R5-B1 (b): the restamped foreign sub merged into a counted sub');
select is(pg_temp.pool_row(pg_temp.u(40121), '2026-12-02'), '3/1/1/6/3/true', 'R5-B1 (b): M''s count stays 3 (all three counted sites are intact)');
select is(pg_temp.pool_ids(pg_temp.u(40121), '2026-12-02'), pg_temp.srt(array[pg_temp.u(40121), pg_temp.u(40122), pg_temp.u(40123)]), 'R5-B1 (b): M''s list is unchanged');
select is(pg_temp.unknown_flag(pg_temp.u(40121), '2026-12-02'), true, 'R5-B1 (b): M stays flagged');
select is(pg_temp.pool_row(pg_temp.u(40122), '2026-12-02'), '-/6/2/-/-/false', 'R6-B1: no list names the merged restamped sub, yet the kept sub takes its posts (3+3 DS, 1+1 NS) exactly once');

-- L (R6-F1): Q into M, then the counted sub A into the foreign sub X (kept site in no list, stamped into M). catches: the date classed as a cross-pool case with no fold, A's row dropped with its 3 DS / 1 NS
select lives_ok($$select public.merge_detachment(pg_temp.u(40134), pg_temp.u(40131))$$, 'pool member list R6-F1: a pool main merged into another pool main');
select lives_ok($$select public.merge_detachment(pg_temp.u(40132), pg_temp.u(40135))$$, 'pool member list R6-F1: a counted sub merged into the restamped foreign sub');
select is(pg_temp.pool_row(pg_temp.u(40135), '2026-12-02'), '-/6/2/-/-/false', 'R6-F1: the kept foreign sub holds both subs'' posts (3+3 DS, 1+1 NS)');
select is(pg_temp.pool_ids(pg_temp.u(40131), '2026-12-02'), pg_temp.srt(array[pg_temp.u(40131), pg_temp.u(40133), pg_temp.u(40135)]), 'R6-F1: M''s list renames A to X');
select is(pg_temp.pool_row(pg_temp.u(40131), '2026-12-02'), '3/1/1/6/3/true', 'R6-F1: M''s count is its list''s length and its own posts are unchanged');

-- N (R7-B1): B into Q, then Q into M (X and Y restamped into M), then A into M (the posts fold adds A's 2 DS to M: M 3 DS, X 1, Y 2, count 3: the rows add up to the 6 stamped posts). A merge never vouches for a legacy
-- row: catches the legacy main left unflagged, so lib/demand/totals.ts accepts count + sum and shows X and Y as the sites supplying B's 3 posts
select lives_ok($$select public.merge_detachment(pg_temp.u(40143), pg_temp.u(40144))$$, 'pool member list R7-B1: a legacy pool''s sub merged into another legacy pool''s main');
select lives_ok($$select public.merge_detachment(pg_temp.u(40144), pg_temp.u(40141))$$, 'pool member list R7-B1: the other legacy pool''s main merged into the first main');
select lives_ok($$select public.merge_detachment(pg_temp.u(40142), pg_temp.u(40141))$$, 'pool member list R7-B1: a legacy sub merged into its own main');
select is(pg_temp.pool_row(pg_temp.u(40141), '2026-12-02'), '3/3/0/6/0/true', 'R7-B1: the fold still keeps M''s posts (1 + A''s 2), count 3 unchanged');
select is(pg_temp.stamped(pg_temp.u(40141), '2026-12-02'), pg_temp.srt(array[pg_temp.u(40141), pg_temp.u(40145), pg_temp.u(40146)]), 'R7-B1: X and Y are stamped into M');
select is(pg_temp.unknown_flag(pg_temp.u(40141), '2026-12-02'), true, 'R7-B1: the legacy main M is flagged split-unknown (the chart shows no split)');
select is(pg_temp.pool_ids(pg_temp.u(40141), '2026-12-02'), null, 'R7-B1: a legacy row stays without a list (the flag is the whole change)');

-- O (R8-B1): a new duplicate with no row on a historical legacy day merged into a pool sub. catches: the merge flagging the kept site's pool on a day it changes nothing on, which hides a split that still reconciles for good
select lives_ok($$select public.merge_detachment(pg_temp.u(40153), pg_temp.u(40152))$$, 'pool member list R8-B1: a duplicate with no snapshot rows merged into a pool sub');
select is(pg_temp.unknown_flag(pg_temp.u(40151), '2026-12-02'), false, 'R8-B1: the legacy main is NOT flagged on a day the source has no row on');
select is(pg_temp.pool_row(pg_temp.u(40151), '2026-12-02'), '2/3/0/4/0/true', 'R8-B1: the day is untouched');

-- P (R9-B1): the source main Q (a legacy pool) merged into the kept legacy main M; Q's row is dropped and its sub X restamped into M. catches: M left unflagged, so its count 2 and its 4 posts are met by M + X and the chart names X
-- as a site of M's historical pool, though E was the sub
select lives_ok($$select public.merge_detachment(pg_temp.u(40163), pg_temp.u(40161))$$, 'pool member list R9-B1: a legacy pool main merged into another legacy pool main');
select is(pg_temp.stamped(pg_temp.u(40161), '2026-12-02'), pg_temp.srt(array[pg_temp.u(40161), pg_temp.u(40164)]), 'R9-B1: X is restamped into M');
select is(pg_temp.unknown_flag(pg_temp.u(40161), '2026-12-02'), true, 'R9-B1: the kept legacy main M is flagged split-unknown (a foreign sub was restamped into it)');
select is(pg_temp.pool_ids(pg_temp.u(40161), '2026-12-02'), null, 'R9-B1: the legacy row stays without a list');
-- R (R9-B1): the same with no row of the source's own on the day (X's stamp still moves to M)
select lives_ok($$select public.merge_detachment(pg_temp.u(40173), pg_temp.u(40171))$$, 'pool member list R9-B1: a pool main with no row that day merged into a legacy pool main');
select is(pg_temp.stamped(pg_temp.u(40171), '2026-12-02'), pg_temp.srt(array[pg_temp.u(40171), pg_temp.u(40174)]), 'R9-B1 (no source row): X is restamped into M');
select is(pg_temp.unknown_flag(pg_temp.u(40171), '2026-12-02'), true, 'R9-B1 (no source row): the kept legacy main is flagged split-unknown');
-- S (R9-B1, R10-B1): the kept site is a sub of a legacy main. The restamp moves X 40184 to the kept site 40182 itself, not to its main 40181, so 40181's pool stays {40181, 40182} and its split is still valid.
-- catches: the merge flagging the kept site's pool main split-unknown, which hides a breakdown that still reconciles
select lives_ok($$select public.merge_detachment(pg_temp.u(40183), pg_temp.u(40182))$$, 'pool member list R9-B1: a legacy pool main merged into a sub of another legacy pool');
select is(pg_temp.stamped(pg_temp.u(40182), '2026-12-02'), pg_temp.srt(array[pg_temp.u(40184)]), 'R10-B1 (kept site a sub): X is restamped into the kept site itself');
select is(pg_temp.unknown_flag(pg_temp.u(40181), '2026-12-02'), false, 'R10-B1 (kept site a sub): the legacy main of the kept site''s pool is NOT flagged (its pool is unchanged)');
-- T (R9-B1): the kept main has a list that does not name the source; the source's legacy pool is restamped into it. catches: M left unflagged although a sub its list never named is now stamped into it
select lives_ok($$select public.merge_detachment(pg_temp.u(40193), pg_temp.u(40191))$$, 'pool member list R9-B1: a legacy pool main merged into a listed pool main');
select is(pg_temp.unknown_flag(pg_temp.u(40191), '2026-12-02'), true, 'R9-B1 (kept pool listed): the kept main is flagged split-unknown');
select is(pg_temp.pool_ids(pg_temp.u(40191), '2026-12-02'), pg_temp.srt(array[pg_temp.u(40191), pg_temp.u(40192)]), 'R9-B1 (kept pool listed): its list and count are left as they were');

-- R2-B4: both writers of demand_snapshots take the one advisory key FIRST (before any read), so a refresh and a merge never interleave. catches: either function losing the call, or reading before it
select ok((select regexp_replace(p.prosrc, '--[^\n]*', '', 'g') ~* 'begin\s+perform\s+pg_advisory_xact_lock\(hashtextextended\(''demand_snapshot_vs_merge_detachment'', 0\)\)' from pg_proc p where p.oid = 'public.merge_detachment(uuid,uuid)'::regprocedure), 'R2-B4: merge_detachment takes the demand snapshot advisory key as its first statement');
select ok((select regexp_replace(p.prosrc, '--[^\n]*', '', 'g') ~* 'begin\s+perform\s+pg_advisory_xact_lock\(hashtextextended\(''demand_snapshot_vs_merge_detachment'', 0\)\)' from pg_proc p where p.oid = 'public.compute_demand_snapshot(date)'::regprocedure), 'R2-B4: compute_demand_snapshot takes the same key as its first statement');
select ok(exists (select 1 from pg_locks l where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.granted and ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended('demand_snapshot_vs_merge_detachment', 0)), 'R2-B4: the merges above hold the key until their transaction ends');

-- Promotion orders (supabase/migrations/20270416100300_merge_detachment_promotion_orders.sql): two stores that shared one order, a second order of the old store
-- alone, and reasons for "no new order" of which one is held by both stores (same order, same difference)
set local session_replication_role = replica;
insert into public.detachments (id, name, area, city) values (pg_temp.u(9501), 'MG Old Store', 'NCR', 'Pgtap City'), (pg_temp.u(9502), 'MG Kept Store', 'NCR', 'Pgtap City');
insert into public.promotion_orders (id, kind, order_number, order_date, request_key, created_by) values
  (pg_temp.u(9511), 'app', 'PO-2999-9001', date '2999-01-01', pg_temp.u(9521), pg_temp.u(1)),
  (pg_temp.u(9512), 'app', 'PO-2999-9002', date '2999-01-02', pg_temp.u(9522), pg_temp.u(1));
insert into public.promotion_order_sites (order_id, site_no, detachment_id, detachment_name) values
  (pg_temp.u(9511), 1, pg_temp.u(9501), 'MG Old Store'), (pg_temp.u(9511), 2, pg_temp.u(9502), 'MG Kept Store'), (pg_temp.u(9512), 1, pg_temp.u(9501), 'MG Old Store');
insert into public.promotion_order_waivers (detachment_id, order_id, fingerprint, reason, created_by) values
  (pg_temp.u(9501), pg_temp.u(9511), 'difference-a', 'old store, held by both', pg_temp.u(1)),
  (pg_temp.u(9502), pg_temp.u(9511), 'difference-a', 'kept store, held by both', pg_temp.u(1)),
  (pg_temp.u(9501), pg_temp.u(9511), 'difference-b', 'old store, another difference', pg_temp.u(1)),
  (pg_temp.u(9501), pg_temp.u(9512), 'difference-a', 'old store, another order', pg_temp.u(1));
set local session_replication_role = origin;

-- catches: a merge refused because both stores hold the same reason (the unique key)
select lives_ok($$select public.merge_detachment(pg_temp.u(9501), pg_temp.u(9502))$$, 'two stores that shared a promotion order are merged');
-- catches: a printed site row lost or left without a store, or its printed name rewritten
select is((select string_agg(right(o.order_number, 4) || ' ' || s.site_no || ' ' || (s.detachment_id is not distinct from pg_temp.u(9502)) || ' ' || s.detachment_name, ', '
                            order by o.order_number, s.site_no)
             from public.promotion_order_sites s join public.promotion_orders o on o.id = s.order_id where o.id in (pg_temp.u(9511), pg_temp.u(9512))),
          '9001 1 true MG Old Store, 9001 2 true MG Kept Store, 9002 1 true MG Old Store', 'every printed site row is there, names the kept store and keeps its printed name');
-- catches: reasons cascaded away with the old store, or a duplicate test that also drops another difference or another order, or drops the kept store's own
select is((select string_agg((w.detachment_id = pg_temp.u(9502))::text || ' ' || w.reason, ', ' order by w.reason) from public.promotion_order_waivers w
            where w.order_id in (pg_temp.u(9511), pg_temp.u(9512))),
          'true kept store, held by both, true old store, another difference, true old store, another order', 'only the old store''s copy of the shared reason is dropped');
-- catches: a row deleted by the merge with no copy left for a repair
select is((select string_agg(r.row ->> 'reason', ', ') from public.detachment_merge_rows r where r.table_name = 'promotion_order_waivers' and r.action = 'deleted'),
          'old store, held by both', 'the dropped reason is recorded with the merge');

select * from finish();
rollback;
