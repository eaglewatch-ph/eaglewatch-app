-- pipeline: apply-after-deploy
-- supabase/migrations/20270118130100_dmc_sign_tokens_hide_token.sql
--
-- WHY (#2938, follow-up of #2922 item R2-F1): public.dmc_sign_tokens.token is the whole credential of the client signing page
-- (/client-portal/dmc/<token> -> signDmc stamps the DMC as client-signed with the service role once the token is usable and matches the
-- document's client and period). dmc_sign_tokens_admin_all was FOR ALL to any active profile holding the 'admin' literal (every admin-tier
-- account holds it) and authenticated holds SELECT / INSERT / UPDATE / DELETE, so an admin who is VIEW-ONLY on 'manhour-dmc' (a classification
-- restricted 'all' or 'write') could POST a token row of their own choosing, or SELECT a live token, open the portal link and sign a DMC as the
-- client: the very account sendForDigitalSigning refuses.
--
-- WHAT:
--   1. Column-level SELECT: authenticated loses table-wide SELECT and gets SELECT on every column EXCEPT token. Nobody signed in, whatever
--      their role, can read a token back; a select that names token (or select *) fails with "permission denied for column token". The
--      detail page only needs the status columns (revoked_at / expires_at / last_seen_at) and the order/filter columns (created_at, client_id,
--      period_code), all still granted. INSERT / UPDATE / DELETE stay granted (the RLS policy decides who), service_role keeps ALL, anon stays
--      revoked (20260623120002). Same pattern as GRANT SELECT (license_generation) ON public.employees (20261109150000).
--   2. dmc_sign_tokens_admin_all (FOR ALL) is rewritten in place with ALTER POLICY: USING + WITH CHECK are now what sendForDigitalSigning
--      requires (requireAdminSectionEdit = canEditSection, plus canViewSection): an active account in the admin tier that may EDIT and VIEW
--      'manhour-dmc' (an active super admin / department manager always; any other admin needs one classification with no 'all' or 'write'
--      restriction AND one with no 'all' or 'read' restriction on the section). FOR ALL also covers SELECT and is OR'ed with the select
--      policy below, so it must not admit a 'read'-restricted admin to the rows either.
--   3. dmc_sign_tokens_staff_select (new, FOR SELECT) lets an active admin-tier account that may VIEW 'manhour-dmc' read the status columns
--      (an active super admin / department manager always; any other admin needs one classification with no 'all' or 'read' restriction on
--      the section, as canViewSection in lib/admin-rbac/access.ts). A view-only admin (write-restricted) keeps the signing status; an admin
--      whose only classification is 'all'-restricted on the section no longer sees client ids, periods or signing activity, like the page.
--      A SELECT policy only exposes the granted columns, so it never exposes token.
--   4. Every usable token is revoked at cutover (UPDATE ... SET revoked_at = now() WHERE revoked_at IS NULL AND expires_at > now(); an expired
--      row keeps showing 'expired', it cannot be used anyway): before this migration any admin
--      could read a live token (the old detail page even put it in the client component's props) or plant one with a caller-chosen expiry,
--      and the portal only checks revoked_at / expires_at, so such a link would outlive the fix. Production holds no live token at apply time
--      (one row, expired), so no client is disrupted; a client who is mid-signing at apply time needs a resend (sendForDigitalSigning).
--
--   5. The audit event of an issued link never carries the token: a BEFORE INSERT trigger on public.audit_log (only for action
--      'dmc.token_issued' on resource_type 'dmc_sign_tokens') rewrites resource_id to metadata client_id || ':' || period_code, the value the
--      new sendForDigitalSigning logs itself (a new row passes through unchanged; a row without those two metadata keys loses its resource_id
--      rather than keep a token). Why: the audit log is readable by a super admin, and Vercel Skew Protection keeps a tab opened before the
--      deploy on the OLD build, whose sendForDigitalSigning logs the raw token as resource_id AFTER the cutover revoke of step 4 has run
--      (R3-B1); the one-time revoke cannot cover that link, so the leak is closed where the row is written. The rows the old app already
--      wrote are redacted the same way once (audit_log has no immutability guard).
--
-- WHO STILL WRITES (checked before narrowing): sendForDigitalSigning (app/dashboard/admin/manhour/dmc/actions.ts) is the only session-client
-- writer: behind requireAdminSectionEdit('manhour-dmc') and canViewSection it revokes live tokens (UPDATE revoked_at, filtered by client_id / period_code /
-- revoked_at, no returning columns) and INSERTs the new token (no returning columns). Everything else (the client-portal page and actions, the
-- e2e seed) uses the service-role client, which these grants and policies do not touch.
--
-- ORDER: applied AFTER the deploy (marker on line 1), so the cutover revoke in step 4 runs after the last token the OLD app could issue
-- (an old-app sendForDigitalSigning still inserts tokens, and the old detail page still reads them, until the deploy lands). The new app
-- also works before the migration, so nothing breaks in the gap: it never selects token and only writes behind the same section gates.
-- ROLLBACK: DROP TRIGGER audit_log_dmc_token_issued_redact ON public.audit_log, then DROP FUNCTION public.audit_log_dmc_token_issued_redact() (redacted
-- resource_ids are not restorable, and need not be); GRANT SELECT ON public.dmc_sign_tokens TO authenticated; ALTER POLICY dmc_sign_tokens_admin_all back to the admin literal gate plus
-- is_active_user(), exactly as the previous docs/rls/policies.snapshot.json holds it; DROP POLICY dmc_sign_tokens_staff_select (it is then
-- redundant); restore the admin-tier baseline entry for dmc_sign_tokens_admin_all. Revoked tokens cannot be un-revoked: resend the link.

set local lock_timeout = '5s';

-- 1. nobody signed in reads the token value back
REVOKE SELECT ON public.dmc_sign_tokens FROM authenticated;
GRANT SELECT (client_id, period_code, expires_at, revoked_at, last_seen_at, created_at, created_by) ON public.dmc_sign_tokens TO authenticated;

-- 2. writes (and the section-edit readers) need the manhour-dmc edit right; rewritten in place, no DROP
ALTER POLICY dmc_sign_tokens_admin_all ON public.dmc_sign_tokens TO authenticated
  USING (
    (SELECT public.is_active_user())
    AND (SELECT EXISTS (
      SELECT 1 FROM public.profiles p
       WHERE p.id = (SELECT auth.uid()) AND p.status = 'active'
         AND public.has_admin_tier_role(p.roles)
         AND (
           p.roles && ARRAY['super_admin', 'department_manager']::text[]
           OR (
             EXISTS (
               SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
                WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                   WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'write'))
             )
             AND EXISTS (
               SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
                WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                   WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'read'))
             )
           )
         )
    ))
  )
  WITH CHECK (
    (SELECT public.is_active_user())
    AND (SELECT EXISTS (
      SELECT 1 FROM public.profiles p
       WHERE p.id = (SELECT auth.uid()) AND p.status = 'active'
         AND public.has_admin_tier_role(p.roles)
         AND (
           p.roles && ARRAY['super_admin', 'department_manager']::text[]
           OR (
             EXISTS (
               SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
                WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                   WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'write'))
             )
             AND EXISTS (
               SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
                WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                   WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'read'))
             )
           )
         )
    ))
  );

-- 3. admins that may VIEW the section read the status columns (the same view gate as the page)
CREATE POLICY dmc_sign_tokens_staff_select ON public.dmc_sign_tokens FOR SELECT TO authenticated
  USING (
    (SELECT public.is_active_user())
    AND (SELECT EXISTS (
      SELECT 1 FROM public.profiles p
       WHERE p.id = (SELECT auth.uid()) AND p.status = 'active'
         AND public.has_admin_tier_role(p.roles)
         AND (
           p.roles && ARRAY['super_admin', 'department_manager']::text[]
           OR EXISTS (
             SELECT 1 FROM unnest(p.admin_classifications) AS cls(c)
              WHERE NOT EXISTS (SELECT 1 FROM public.admin_section_restrictions r
                                 WHERE r.classification = cls.c AND r.section_key = 'manhour-dmc' AND r.restricted_action IN ('all', 'read'))
           )
         )
    ))
  );

-- 4. revoke every live token: any of them may have been read or planted before the column was hidden
UPDATE public.dmc_sign_tokens SET revoked_at = now() WHERE revoked_at IS NULL AND expires_at > now();

-- 5a. the audit event of an issued link names client:period, never the token (an old build still logs it raw, see 5 above)
CREATE OR REPLACE FUNCTION public.audit_log_dmc_token_issued_redact()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  NEW.resource_id := CASE WHEN (NEW.metadata->>'client_id') IS NOT NULL AND (NEW.metadata->>'period_code') IS NOT NULL
                          THEN (NEW.metadata->>'client_id') || ':' || (NEW.metadata->>'period_code') END;
  RETURN NEW;
END
$function$;
REVOKE ALL ON FUNCTION public.audit_log_dmc_token_issued_redact() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION public.audit_log_dmc_token_issued_redact() IS 'BEFORE INSERT on audit_log for dmc.token_issued events (#2938 R3-B1): resource_id is client_id:period_code from the metadata, never the signing token an older build logs.';
CREATE OR REPLACE TRIGGER audit_log_dmc_token_issued_redact
  BEFORE INSERT ON public.audit_log
  FOR EACH ROW WHEN (NEW.action = 'dmc.token_issued' AND NEW.resource_type = 'dmc_sign_tokens')
  EXECUTE FUNCTION public.audit_log_dmc_token_issued_redact();

-- 5b. redact the events the old app already wrote (a token as resource_id)
UPDATE public.audit_log
   SET resource_id = CASE WHEN (metadata->>'client_id') IS NOT NULL AND (metadata->>'period_code') IS NOT NULL
                          THEN (metadata->>'client_id') || ':' || (metadata->>'period_code') END
 WHERE action = 'dmc.token_issued' AND resource_type = 'dmc_sign_tokens'
   AND resource_id IS DISTINCT FROM CASE WHEN (metadata->>'client_id') IS NOT NULL AND (metadata->>'period_code') IS NOT NULL
                                         THEN (metadata->>'client_id') || ':' || (metadata->>'period_code') END;
