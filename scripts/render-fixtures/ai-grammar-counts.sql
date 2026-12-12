-- scripts/render-fixtures/ai-grammar-counts.sql
--
-- One row per cleanup-inventory table: how many rows belong to the render fixtures (fixed id prefix e3d00000-0000-4000-8000-).
-- After `ai-grammar-seed.mjs --clean` every count is 0. Includes rows made while the fixtures were in use (history with a
-- null check, apply ops, share tokens, the audit rows of status changes and share links), plus the 3d-2 store, sound-offs and
-- critical incidents, the Other Clients store, the three fixture guard employees and the CI detachment. Read-only.
--
--   docker exec -i supabase_db_ew-ai3d psql -U postgres -d postgres -f - < scripts/render-fixtures/ai-grammar-counts.sql
select 'guard_uirs' as tbl, count(*) as fixture_rows from public.guard_uirs where id::text like 'e3d00000-0000-4000-8000-%'
union all select 'ai_grammar_runs', count(*) from public.ai_grammar_runs where id::text like 'e3d00000-0000-4000-8000-%' or report_id::text like 'e3d00000-0000-4000-8000-%'
union all select 'ai_grammar_checks', count(*) from public.ai_grammar_checks where id::text like 'e3d00000-0000-4000-8000-%' or report_id::text like 'e3d00000-0000-4000-8000-%'
union all select 'ai_grammar_filing_tokens', count(*) from public.ai_grammar_filing_tokens where token::text like 'e3d00000-0000-4000-8000-%' or report_id::text like 'e3d00000-0000-4000-8000-%'
union all select 'ai_grammar_filing_decisions', count(*) from public.ai_grammar_filing_decisions where check_id::text like 'e3d00000-0000-4000-8000-%' or filing_token::text like 'e3d00000-0000-4000-8000-%'
union all select 'ai_grammar_rejections', count(*) from public.ai_grammar_rejections r where r.check_id::text like 'e3d00000-0000-4000-8000-%' or exists (select 1 from public.ai_grammar_checks c where c.id = r.check_id and c.report_id::text like 'e3d00000-0000-4000-8000-%')
union all select 'report_text_history', count(*) from public.report_text_history where report_id::text like 'e3d00000-0000-4000-8000-%' or check_id::text like 'e3d00000-0000-4000-8000-%'
union all select 'ai_grammar_apply_ops', count(*) from public.ai_grammar_apply_ops where report_id::text like 'e3d00000-0000-4000-8000-%'
union all select 'uir_share_tokens', count(*) from public.uir_share_tokens where uir_id::text like 'e3d00000-0000-4000-8000-%'
union all select 'ci_share_tokens', count(*) from public.ci_share_tokens where critical_incident_id::text like 'e3d00000-0000-4000-8000-%'
union all select 'audit_log', count(*) from public.audit_log where resource_id like 'e3d00000-0000-4000-8000-%' or metadata ->> 'uir_id' like 'e3d00000-0000-4000-8000-%' or metadata ->> 'critical_incident_id' like 'e3d00000-0000-4000-8000-%'
union all select 'sa_critical_incidents', count(*) from public.sa_critical_incidents where id::text like 'e3d00000-0000-4000-8000-%'
union all select 'guard_soundoffs', count(*) from public.guard_soundoffs where id::text like 'e3d00000-0000-4000-8000-%'
union all select 'stores', count(*) from public.stores where id::text like 'e3d00000-0000-4000-8000-%'
union all select 'employees', count(*) from public.employees where id::text like 'e3d00000-0000-4000-8000-%'
union all select 'detachments', count(*) from public.detachments where id::text like 'e3d00000-0000-4000-8000-%'
-- side effect of a fixture sound-off (trg_upsert_dtr): must be 0 after the sound-offs are deleted (trg_rederive_dtr_after_delete)
union all select 'dtr_entries (fixture store or guard)', count(*) from public.dtr_entries where store_id::text like 'e3d00000-0000-4000-8000-%' or guard_id::text like 'e3d00000-0000-4000-8000-%'
order by 1;
