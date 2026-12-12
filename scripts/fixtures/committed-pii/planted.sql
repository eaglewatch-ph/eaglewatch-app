-- Planted fixture for scripts/check-committed-pii.mjs. Every value is INVENTED.
-- The self-test demands the exact counts in FIXTURE_EXPECTED (scripts/lib/committed-pii-matchers.mjs).

-- pii-ok: invented control value, line above
insert into t values ('0917 000 0142');

insert into t values ('0917 000 0142'); -- pii-ok: invented control value, same line

/* pii-ok: invented control value, block comment */ insert into t values ('0917 000 0142');

/* outer /* inner */ pii-ok: nested block comments end at the OUTER close */
insert into t values ('0917 000 0142');

do $$ begin
  -- pii-ok: a comment inside a dollar-quoted body is a real comment
  insert into t values ('0917 000 0142');
end $$;

select '-- pii-ok: inside a string is not a comment', '0917 000 0142';

insert into t values ('0998 000 0142');
