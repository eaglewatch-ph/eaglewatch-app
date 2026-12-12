-- pipeline: apply-after-deploy
-- supabase/migrations/20270120130100_dmc_sign_tokens_write_grants.sql
--
-- WHY (#3032, follow-up of #2938 / PR #3030 item R1-F2): 20270118130100 narrowed SELECT on public.dmc_sign_tokens but left authenticated
-- with table-wide INSERT / UPDATE / DELETE (the policy dmc_sign_tokens_admin_all only gates WHO). SET needs no SELECT on a column, so an admin
-- who may edit 'manhour-dmc' could call PostgREST with UPDATE ... SET token = 'chosen', expires_at = '2099-01-01', revoked_at = null on a
-- client's row: the client's emailed link dies, the editor holds a working one, and no dmc.token_issued event or email is produced. DELETE
-- removed the row that records who issued a link and when it was last opened, and an INSERT could name any token, expiry, client or created_by
-- (also for a paper-only client or one with no portal email, which only sendForDigitalSigning checks).
--
-- WHAT: REVOKE INSERT, UPDATE, DELETE ON public.dmc_sign_tokens FROM authenticated. No signed-in account writes the table at all any more:
-- "permission denied for table dmc_sign_tokens". The column SELECT grants (20270118130100) are untouched; service_role keeps ALL; anon stays
-- revoked. The policy dmc_sign_tokens_admin_all keeps its shape (its write half is simply unreachable without the privilege; its USING side
-- still gates the SELECT of the status columns).
--
-- WHO WRITES NOW: sendForDigitalSigning (app/dashboard/admin/manhour/dmc/actions.ts), the only session-client writer before this change, now
-- calls public.dmc_issue_sign_token(actor, client, period) (20270120130050, SECURITY DEFINER, service_role only) through the service client after
-- its app gates: the function re-checks the actor's manhour-dmc edit + view right, the client's digital opt-in and portal email, generates the token and expiry
-- itself, and revokes the other live tokens + inserts the new one in one transaction under a per-client-period lock. The client-portal page
-- and actions and the e2e seed already use the service role. There is no session-side "cancel link" action (the detail page only reads the
-- status columns).
--
-- ORDER: the function migration is a normal one (the function exists before the new build serves its first request); THIS file is marked
-- apply-after-deploy on line 1 (as 20270118130100 is): applied before the new build is live, the REVOKE would make every send from the old
-- build fail with a raw permission error.
--
-- OLD-BUILD TABS (Vercel Skew Protection keeps a pre-deploy tab on the old build): the old action does a session UPDATE revoked_at, then a
-- session INSERT. Both are now refused, the old action returns the insert error, and the client's live link stays untouched (the revoke
-- matched no row because it is denied before running). That is why UPDATE is revoked as well and not only INSERT: a session that may still
-- revoke but no longer issue would kill a link it cannot replace.
--
-- ROLLBACK: GRANT INSERT, UPDATE, DELETE ON public.dmc_sign_tokens TO authenticated.

set local lock_timeout = '5s';

REVOKE INSERT, UPDATE, DELETE ON public.dmc_sign_tokens FROM authenticated;
