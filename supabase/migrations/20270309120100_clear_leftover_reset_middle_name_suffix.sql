-- pipeline: apply-after-deploy
-- Clears the middle name and suffix left on accounts that the old reset_profile_setup had already reset (#401; the function fix is 20270309120000).
--
-- Why a separate file: the new function must be committed first, so that any reset starting afterwards runs the new body.
-- A reset already running on the old body can still commit later and keep both fragments. The row locks below close that gap, not elapsed time
-- (the two files may apply back to back): the old body holds its profile row lock from its first step until it commits and never changes these
-- two columns, so an account it is resetting still shows its fragment here, is locked here and is waited for.
-- Why status is not in the predicate: an admin can link a reset account before the person re-submits, so it is no longer pending but still carries
-- the fragment. The blank stamp and answers identify a reset account by themselves. It touches zero rows where there is nothing to clean.
DO $cleanup$
BEGIN
  -- above the 8 s API cut-off, so a running reset ends before this gives up
  PERFORM set_config('lock_timeout', '15s', true);

  -- wait for running resets: the same row lock, in the same id order, that reset_profile_setup takes
  PERFORM 1 FROM public.profiles WHERE middle_name IS NOT NULL OR suffix IS NOT NULL ORDER BY id FOR NO KEY UPDATE;

  -- a separate, later statement: under READ COMMITTED it sees what those resets committed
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
END
$cleanup$;
