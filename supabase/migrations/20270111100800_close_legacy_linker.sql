-- pipeline: apply-after-deploy
-- link_profile_via_guard_code trusts the code and name it is handed, so authenticated may no longer call it directly; the definer entry
-- points link_profile_for_setup (20270108100000) and link_profile_via_training_invite (20270111100700) are the way in. Applied only AFTER
-- the deploy, because the code live before it still calls this function as authenticated (the invite consumer).
revoke execute on function public.link_profile_via_guard_code(text, text) from authenticated;
