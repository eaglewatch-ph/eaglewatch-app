-- 20260606210000_seed_system_actor.sql
-- A non-login "system" actor for cron-filed movements (the AWOL auto-flip).
-- Fixed UUID so apply_awol_unverified() + the trigger-owned audit can reference
-- it durably. guard_movement_reports.submitted_by/reviewer_id are FKs to
-- auth.users and the auto-flip has no human to attribute, unlike the materialize
-- cron (which borrows the requesting supervisor).
--
-- The auth.users INSERT fires public.handle_new_user(), which auto-creates the
-- matching public.profiles row (status defaults to 'pending'); system@... matches
-- no employee so it is NOT marked active. The profiles upsert below then makes the
-- identity + status deterministic and idempotent. status='inactive' (the only
-- allowed non-'active' terminal value per profiles_status_check {pending,active,
-- inactive}) keeps the actor out of every "active user" surface and unable to log
-- in (the login gate requires status='active'); roles=[] denies any admin bit.
-- The token/change columns MUST be '' (empty string), not NULL: GoTrue's
-- auth.admin.listUsers() scans them into non-nullable Go strings, so a NULL here
-- breaks "Database error finding users" for the WHOLE project (it bit the e2e
-- seed step, which calls listUsers). Several of these columns default to NULL in
-- auth.users, so set them explicitly.
INSERT INTO auth.users (id, instance_id, aud, role, email, encrypted_password,
                        email_confirmed_at, created_at, updated_at,
                        raw_app_meta_data, raw_user_meta_data, is_sso_user, is_anonymous,
                        confirmation_token, recovery_token, email_change,
                        email_change_token_new, email_change_token_current,
                        phone_change, phone_change_token, reauthentication_token)
VALUES ('00000000-0000-0000-0000-0000000005a5'::uuid,
        '00000000-0000-0000-0000-000000000000'::uuid,
        'authenticated', 'authenticated', 'system@eaglewatch.internal',
        '', now(), now(), now(),
        '{"provider":"system","providers":["system"]}'::jsonb,
        '{"full_name":"Eaglewatch System"}'::jsonb, false, false,
        '', '', '', '', '', '', '', '')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.profiles (id, email, first_name, last_name, full_name, roles, status)
VALUES ('00000000-0000-0000-0000-0000000005a5'::uuid, 'system@eaglewatch.internal',
        'Eaglewatch', 'System', 'Eaglewatch System', ARRAY[]::text[], 'inactive')
ON CONFLICT (id) DO UPDATE
  SET first_name = 'Eaglewatch', last_name = 'System',
      full_name  = 'Eaglewatch System', status = 'inactive';
