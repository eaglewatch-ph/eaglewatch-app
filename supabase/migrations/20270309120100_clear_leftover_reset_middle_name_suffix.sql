-- pipeline: apply-after-deploy
-- Clears the middle name and suffix left on accounts that the old reset_profile_setup had already reset (#401; the function fix is 20270309120000).
--
-- Why a separate, later file: a reset already running on the old function while 20270309120000 is applied can commit afterwards and keep both
-- fragments. This runs minutes after the new function is live, and API calls are cut off at 8 s, so no old-body call is still running by then.
-- Why status is not in the predicate: an admin can link a reset account before the person re-submits, so it is no longer pending but still carries
-- the fragment. The blank stamp and answers identify a reset account by themselves. It touches zero rows where there is nothing to clean.

-- profiles.full_name is not a sign-up answer and is left alone
UPDATE public.profiles
   SET middle_name = NULL,
       suffix      = NULL
 WHERE profile_form_submitted_at IS NULL
   AND first_name IS NULL
   AND last_name IS NULL
   AND contact_number IS NULL
   AND guard_code_input IS NULL
   AND (middle_name IS NOT NULL OR suffix IS NOT NULL);
