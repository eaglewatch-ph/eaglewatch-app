-- One stored form for photo and video links: the CCTV form date follows the file, not the way its link is written.
--
-- ci_stamp_cctv_steps restamped cctv_form_uploaded_at when the link TEXT changed. It now compares the object the two links name
-- (media_link_canonical; a value it does not read is compared as text). Nothing else in the body changes. It stays SECURITY INVOKER, so it
-- runs media_link_canonical as the caller.
--
-- ONE transaction (SET LOCAL lock_timeout = '2s'). Section 0 raises, changing nothing, unless the function is the body of 20260904100000
-- (as that file writes it, or without its one comment line) or the body this file writes (a re-run).
-- Proof: scripts/sql-arms/20270401100200-cctv-form-date-follows-file.mjs.
SET LOCAL lock_timeout = '2s';

-- ---- 0. predecessor guard ---------------------------------------------------------------------------------------------------------
DO $guard_cctv_form_date$
DECLARE
  v_md5 text;
BEGIN
  IF (SELECT count(*) FROM pg_proc WHERE proname = 'ci_stamp_cctv_steps' AND pronamespace = 'public'::regnamespace) <> 1 THEN
    RAISE EXCEPTION 'guard_cctv_form_date: ci_stamp_cctv_steps is missing or overloaded (nothing changed)';
  END IF;
  SELECT md5(prosrc) INTO v_md5 FROM pg_proc WHERE proname = 'ci_stamp_cctv_steps' AND pronamespace = 'public'::regnamespace;
  IF v_md5 NOT IN ('47a9e6565fc61f5a558e6cb8e44c3951', '61988cf1cd87947a11a068677f7bdede', 'c6274df205d88b4f279030894e5c07cb') THEN
    RAISE EXCEPTION 'guard_cctv_form_date: ci_stamp_cctv_steps is not the body of its predecessor or of this file (md5 %), nothing was touched', v_md5;
  END IF;
END
$guard_cctv_form_date$;

-- ---- 1. ci_stamp_cctv_steps -------------------------------------------------------------------------------------------------------
create or replace function public.ci_stamp_cctv_steps()
returns trigger
language plpgsql
set search_path = public
as $function$
begin
  if tg_op = 'INSERT' then
    if new.cctv_requested is true then
      new.cctv_requested_at := coalesce(new.cctv_requested_at, now());
    else
      new.cctv_requested_at := null;
    end if;
    if new.cctv_form_url is not null then
      new.cctv_form_uploaded_at := coalesce(new.cctv_form_uploaded_at, now());
    else
      new.cctv_form_uploaded_at := null;
    end if;
    if new.cctv_given_to_police is true then
      new.cctv_given_at := coalesce(new.cctv_given_at, now());
    else
      new.cctv_given_at := null;
    end if;
    return new;
  end if;

  -- UPDATE
  if new.cctv_requested is true and old.cctv_requested is not true then
    new.cctv_requested_at := coalesce(new.cctv_requested_at, now());
  elsif new.cctv_requested is not true then
    new.cctv_requested_at := null;
  end if;

  if new.cctv_form_url is null then
    new.cctv_form_uploaded_at := null;
  elsif coalesce(public.media_link_canonical(new.cctv_form_url, 'photos'), new.cctv_form_url)
        is distinct from coalesce(public.media_link_canonical(old.cctv_form_url, 'photos'), old.cctv_form_url) then
    -- another file appeared (the same object written another way is not one): restamp unless the user typed a date in this save
    if new.cctv_form_uploaded_at is not distinct from old.cctv_form_uploaded_at then
      new.cctv_form_uploaded_at := now();
    end if;
  end if;

  if new.cctv_given_to_police is true and old.cctv_given_to_police is not true then
    new.cctv_given_at := coalesce(new.cctv_given_at, now());
  elsif new.cctv_given_to_police is not true then
    new.cctv_given_at := null;
  end if;

  return new;
end;
$function$;

-- ---- 2. postcondition -------------------------------------------------------------------------------------------------------------
DO $verify_cctv_form_date$
DECLARE
  v_fn oid := 'public.ci_stamp_cctv_steps()'::regprocedure;
  problems text[] := ARRAY[]::text[];
BEGIN
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = v_fn) <> 'c6274df205d88b4f279030894e5c07cb' THEN
    problems := problems || 'ci_stamp_cctv_steps prosrc md5 is not the one this file writes'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_fn AND NOT p.prosecdef AND p.proconfig = ARRAY['search_path=public']) THEN
    problems := problems || 'ci_stamp_cctv_steps is not SECURITY INVOKER with search_path=public'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgfoid = v_fn AND t.tgname = 'trg_ci_stamp_cctv_steps' AND t.tgenabled = 'O'
                    AND t.tgrelid = 'public.sa_critical_incidents'::regclass) THEN
    problems := problems || 'trg_ci_stamp_cctv_steps is missing or disabled'::text;
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.media_link_canonical(text, text)', 'EXECUTE') THEN
    problems := problems || 'authenticated cannot execute media_link_canonical, which this trigger runs as the caller'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION '% cctv_form_date problem(s): %', cardinality(problems), array_to_string(problems, '; ');
  END IF;
END
$verify_cctv_form_date$;
