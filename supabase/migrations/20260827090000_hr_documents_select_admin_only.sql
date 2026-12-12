-- Narrow hr_documents_select to admins.
--
-- WHY THIS IS A MIGRATION AND NOT JUST AN ACTION CHANGE
-- ------------------------------------------------------------------
-- `getHrDocumentSignedUrl` uses the ANON-key server client, so storage RLS —
-- not the server action — is the real perimeter. Anyone holding a session that
-- this policy admits can call
--     supabase.storage.from('hr-documents').createSignedUrl(...)
-- straight from the browser and never touch the action at all. Tightening the
-- action alone would have been cosmetic.
--
-- The policy being replaced granted SELECT to admin / supervisor / accounting,
-- bucket-wide, with no per-employee scoping. Both extra roles were wrong:
--
--   * `supervisor` — 92 active accounts, none of whom can open the page:
--     app/dashboard/admin/human-resources/layout.tsx calls
--     requireAdminSection('human-resources'). They were reachable only because
--     a server action is its own POST endpoint.
--   * `accounting` — a phantom role. It is not in the `UserRole` union
--     (types/auth.ts) and is held by ZERO active profiles. The comment
--     defending the grant ("so accounting can view attachments for payroll
--     auditing") defended a grant nobody has.
--
-- Admin-only also matches this bucket's own INSERT policy (hr_documents_insert,
-- roles && ARRAY['admin']), so read and write finally agree. A scoped
-- supervisor grant can be added later if a real need appears.
--
-- Owner decision, 2026-08-26 (docs/brainstorms/2026-08-26-action-authz-design.md).
--
-- NOTE: `accounting` also names a live admin CLASSIFICATION, which is a
-- different thing and is NOT touched here. Eight other RLS policies still key
-- on the accounting ROLE; each grants to a different mix of supervisor/sa that
-- IS real, so each needs its own judgement. That is a separate PR, not a
-- grep-and-delete.
--
-- is_active_user() is preserved verbatim — it is what keeps a deactivated
-- account from reading anything, independent of role.

drop policy if exists hr_documents_select on storage.objects;

create policy hr_documents_select on storage.objects for select to authenticated
  using (
    (select is_active_user())
    and bucket_id = 'hr-documents'
    and exists (
      select 1 from public.profiles p
      where p.id = (select auth.uid())
        and p.roles && array['admin'::text]
    )
  );
