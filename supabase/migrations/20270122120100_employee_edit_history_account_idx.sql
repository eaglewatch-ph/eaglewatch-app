-- #3136: the Manage Users sheet lists the edits one ACCOUNT made ("Edits made by this account"): rows where actor_id OR impersonator_id is the account,
-- not bookkeeping, newest first, keyset-paged on (changed_at DESC, id DESC). These two partial indexes match employee_edit_history_employee_visible_idx
-- (same ordering, same WHERE NOT bookkeeping) so each side of that OR is an ordered index scan. Partial on the id being non-null: most rows carry no
-- impersonator, and an actor-less (system) row is never listed under an account. The table is new and small: plain CREATE INDEX under a short lock_timeout.
SET LOCAL lock_timeout = '5s';

CREATE INDEX IF NOT EXISTS employee_edit_history_actor_visible_idx
  ON public.employee_edit_history (actor_id, changed_at DESC, id DESC)
  WHERE NOT bookkeeping AND actor_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS employee_edit_history_impersonator_visible_idx
  ON public.employee_edit_history (impersonator_id, changed_at DESC, id DESC)
  WHERE NOT bookkeeping AND impersonator_id IS NOT NULL;
