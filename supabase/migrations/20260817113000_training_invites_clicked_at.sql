-- Guard invite drive: track first engagement separately from consumption so
-- the dashboard can show a sent → clicked → linked funnel. Stamped by the
-- mint-on-click landing route (/auth/training-invite) and the fresh-code
-- request on the training-code page; consume (= linked) remains consumed_at.
alter table public.training_invites
  add column if not exists clicked_at timestamptz;

comment on column public.training_invites.clicked_at is
  'First guard engagement with the invite (landing-route click or code request). NULL = never engaged. consumed_at = fully linked.';
