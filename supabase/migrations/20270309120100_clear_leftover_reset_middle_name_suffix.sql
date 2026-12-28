-- pipeline: apply-after-deploy
-- Clears the middle name and suffix left on accounts that the old reset_profile_setup had already reset (#401; the function fix is 20270309120000).
--
-- Why a separate file: the new function must be committed first, so that any reset starting afterwards runs the new body.
-- A reset already running on the old body can still commit later and keep both fragments. The row locks below close that gap, not elapsed time
-- (the two files may apply back to back): the old body locks the admin's and the account's profile rows one at a time, in id order, and holds them
-- until it commits. Every profile row is locked here, not only those with a fragment, because a running reset may so far hold or wait on only the
-- admin's own row, which need not have one; the clean-up queues behind it there. A call that has started but not yet reached its first lock is not
-- waited for (a window of microseconds); what it left behind would be overwritten when the person re-submits.
-- Why status is not in the predicate: an admin can link a reset account before the person re-submits, so it is no longer pending but still carries
-- the fragment. The blank stamp and answers identify a reset account by themselves. It touches zero rows where there is nothing to clean.
DO $cleanup$
BEGIN
  -- above the 8 s API cut-off, so a running reset ends before this gives up
  PERFORM set_config('lock_timeout', '15s', true);

  -- wait for running resets: the lock mode and id order reset_profile_setup uses, on every profile row (one may hold or wait on only the admin's)
  PERFORM 1 FROM public.profiles ORDER BY id FOR NO KEY UPDATE;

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
