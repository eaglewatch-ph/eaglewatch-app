// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// Arms for the atomic Ask-SA dedupe migration (store-shift follow-ups 3, Task 9, spec section 6).
// Plan: docs/superpowers/plans/2026-10-09-store-shifts-followups-3.md
//
// What pgTAP (supabase/tests/dq_notify_claims.test.sql) cannot prove and this does:
//   * backfill      - needs the PRE-migration state: >1,000 historical notifications already in the table
//   * race          - two overlapping send_dq_confirm_post() calls on one target (real two-session concurrency)
//   * cutover       - a LEGACY direct insert racing the claim backfill must never leave a sent message without a claim
//
// The migration is applied through psql autocommit (the runner has no transaction), exactly like `supabase db reset`
// applies a file statement by statement: the cutover DO block must be atomic by itself, with no help from the runner.
import fs from 'node:fs'

const MIGRATION = fs.readFileSync('supabase/migrations/20261010090100_dq_notify_claims.sql', 'utf8')
const payload = MIGRATION

/** Replace once; throw when the anchor is gone, so no control can silently become the real migration (a vacuous control). */
function mutate(src, find, replacement, what) {
  const hit = typeof find === 'string' ? src.includes(find) : find.test(src)
  if (!hit) throw new Error(`mutate: anchor not found (${what}) - the control would be vacuous`)
  return typeof find === 'string' ? src.split(find).join(replacement) : src.replace(find, () => replacement)
}

const D = '00000000-0000-0000-0000-0000000000d1'
const R1 = '00000000-0000-0000-0000-0000000000a1'
const S1 = '00000000-0000-0000-0000-0000000000f1'
const S2 = '00000000-0000-0000-0000-0000000000f2'
const S3 = '00000000-0000-0000-0000-0000000000f3'
const GHOST = '00000000-0000-0000-0000-0000000000ff' // a well-formed id that is NOT a detachment

const fixture = `
CREATE TABLE public.detachments (id uuid PRIMARY KEY);
CREATE TABLE public.notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  recipient_id uuid NOT NULL,
  kind text NOT NULL,
  related_guard_id uuid,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.race_results (session text, result jsonb);
INSERT INTO public.detachments (id) VALUES ('${D}'), ('${S1}'), ('${S2}'), ('${S3}');
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
`
const assert = (cond, msg) => `DO $t$ BEGIN IF NOT (${cond}) THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
const ROW = (rid) => `'[{"recipient_id":"${rid}","related_guard_id":null,"payload":{"store":"S"}}]'::jsonb`
const SEND = (rid = R1) =>
  `public.send_dq_confirm_post('${D}', 'day', now() - interval '7 days', null, ${ROW(rid)})`
const KIND = 'store_shifts.dq_confirm_post'

// ---- arm 1: backfill ------------------------------------------------------------------------------------------------------
// 1,197 well-formed historical sends + 3 malformed ones = 1,200 rows (past the PostgREST 1,000 cap that broke the old read).
//   S3: ONLY the four earliest rows (i = 1..4: night at +1h/+3h, day at +2h/+4h) - a 1,000-row read that missed the tail
//       would still see it, one that missed the head would not.
//   S1, S2: spread over both shifts for i = 5..1196, timestamp = 2026-01-01 + i hours (latest = highest i of the group).
//   plus ONE row inserted LAST but with an OLD timestamp (S1 day) - the latest SEND is not the last INSERTED row.
//   Malformed rows carry a 2027 timestamp, so including any of them would be visible: 'not-a-uuid' detachment, shift
//   'evening', and a well-formed id that is no detachment.
const backfillSetup = `
INSERT INTO public.notifications (recipient_id, kind, payload, created_at)
SELECT '${R1}', '${KIND}',
  jsonb_build_object('detachment_id',
    CASE WHEN i <= 4 THEN '${S3}' WHEN i % 2 = 0 THEN '${S1}' ELSE '${S2}' END,
    'shift', CASE WHEN i <= 4 THEN CASE WHEN i % 2 = 0 THEN 'day' ELSE 'night' END
                  WHEN (i / 2) % 2 = 0 THEN 'day' ELSE 'night' END),
  timestamptz '2026-01-01 00:00:00+00' + i * interval '1 hour'
FROM generate_series(1, 1196) AS i;
INSERT INTO public.notifications (recipient_id, kind, payload, created_at) VALUES
  ('${R1}', '${KIND}', '{"detachment_id":"${S1}","shift":"day"}', timestamptz '2025-06-01 00:00:00+00'),
  ('${R1}', '${KIND}', '{"detachment_id":"not-a-uuid","shift":"day"}', timestamptz '2027-01-01 00:00:00+00'),
  ('${R1}', '${KIND}', '{"detachment_id":"${S1}","shift":"evening"}', timestamptz '2027-01-01 00:00:00+00'),
  ('${R1}', '${KIND}', '{"detachment_id":"${GHOST}","shift":"day"}', timestamptz '2027-01-01 00:00:00+00'),
  ('${R1}', 'some.other.kind', '{"detachment_id":"${S2}","shift":"day"}', timestamptz '2028-01-01 00:00:00+00');
`
const backfillCheck = `
${assert(`(SELECT count(*) FROM public.notifications WHERE kind = '${KIND}') = 1200`, 'backfill fixture: expected 1200 historical rows')}
${assert(`(SELECT count(*) FROM public.dq_notify_claims) = 6`, 'backfill: expected exactly 6 claims (3 stores x 2 shifts)')}
${assert(`(SELECT count(*) FROM (
    SELECT DISTINCT ON (n.payload->>'detachment_id', n.payload->>'shift')
           (n.payload->>'detachment_id')::uuid AS det, n.payload->>'shift' AS shift, n.created_at
    FROM public.notifications n
    WHERE n.kind = '${KIND}' AND n.payload->>'detachment_id' IN ('${S1}', '${S2}', '${S3}') AND n.payload->>'shift' IN ('day', 'night')
    ORDER BY n.payload->>'detachment_id', n.payload->>'shift', n.created_at DESC) e
  JOIN public.dq_notify_claims c ON c.detachment_id = e.det AND c.shift = e.shift AND c.claimed_at = e.created_at) = 6`,
  'backfill: every claim must be the latest send of its (store, shift)')}
${assert(`(SELECT claimed_at FROM public.dq_notify_claims WHERE detachment_id = '${S3}' AND shift = 'day') = timestamptz '2026-01-01 04:00:00+00'`,
  'backfill: S3 day (only among the earliest rows) must keep its latest timestamp')}
${assert(`(SELECT claimed_at FROM public.dq_notify_claims WHERE detachment_id = '${S3}' AND shift = 'night') = timestamptz '2026-01-01 03:00:00+00'`,
  'backfill: S3 night (only among the earliest rows) must keep its latest timestamp')}
${assert(`(SELECT claimed_at FROM public.dq_notify_claims WHERE detachment_id = '${S1}' AND shift = 'day') > timestamptz '2025-07-01'`,
  'backfill: the latest SEND wins, not the last inserted row')}
${assert(`NOT EXISTS (SELECT 1 FROM public.dq_notify_claims WHERE claimed_at >= timestamptz '2027-01-01')`, 'backfill: a malformed row leaked into a claim')}
${assert(`EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_notifications_guard_dq_confirm_post' AND NOT tgisinternal)`, 'trigger missing after the migration')}`
const backfillMin = mutate(payload, 'max(p.created_at)', 'min(p.created_at)', 'backfill max()')

// ---- arm 2: race (two overlapping sends) -----------------------------------------------------------------------------------
// s1 claims and delivers inside an OPEN transaction, then waits until s2 is seen BLOCKED behind its uncommitted claim row
// (wait_event_type = 'Lock'), and only then commits. s2 first waits until s1 really holds its claim (a RowExclusiveLock
// on dq_notify_claims), so a slow s1 connect can never let s2 win the claim and fake the ordering.
const WAIT_FOR_S2_BLOCKED = `
RESET ROLE;
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..200 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND a.wait_event_type = 'Lock') THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 never blocked on s1';
END $w$;`
const WAIT_FOR_S1_CLAIM = `
DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..200 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
               WHERE a.application_name = 'race_s1' AND l.locktype = 'relation'
                 AND l.relation = 'public.dq_notify_claims'::regclass AND l.mode = 'RowExclusiveLock' AND l.granted) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never took its claim';
END $g$;`
const race = {
  s1: `BEGIN; SET ROLE service_role; INSERT INTO public.race_results SELECT 's1', ${SEND()}; ${WAIT_FOR_S2_BLOCKED} COMMIT;`,
  s2: `${WAIT_FOR_S1_CLAIM} SET ROLE service_role; INSERT INTO public.race_results SELECT 's2', ${SEND()};`,
}
const raceCheck = `
${assert(`(SELECT count(*) FROM public.notifications WHERE kind = '${KIND}') = 1`, 'race: exactly one notification row')}
${assert(`(SELECT count(*) FROM public.dq_notify_claims WHERE detachment_id = '${D}' AND shift = 'day') = 1`, 'race: exactly one claim')}
${assert(`(SELECT result->>'status' FROM public.race_results WHERE session = 's1') = 'sent'`, 'race: s1 must have sent')}
${assert(`(SELECT result->>'status' FROM public.race_results WHERE session = 's2') = 'already_sent'`, 'race: s2 must be already_sent')}`
// Controls: break the claim check, and the race arm must fail.
const noWhere = mutate(payload, /\n    WHERE c\.claimed_at < p_since\n/, '\n', 'claim WHERE clause')
const noConflict = mutate(
  payload,
  /ON CONFLICT \(detachment_id, shift\) DO UPDATE SET claimed_at = now\(\), claimed_by = EXCLUDED\.claimed_by\n    WHERE c\.claimed_at < p_since\n/,
  '\n',
  'claim ON CONFLICT',
)

// ---- arm 4: cutover (a LEGACY direct insert racing the backfill) -------------------------------------------------------------
// The runner applies `fixture -> setup -> payload -> inject` in a `pre` session BEFORE s1/s2, so these arms set
// `payload: ''` (an empty string - `??` would fall back to the migration) and run the migration INSIDE s1.
//   s1 = the migration with a wait injected into the cutover DO block right after the backfill: it takes advisory key
//        CUTOVER_KEY ("the backfill has run"), then waits until EITHER s2 is blocked on a lock OR s2's legacy row is
//        committed and visible, and only then goes on to create the trigger.
//   s2 = waits for that advisory key, then does the legacy direct insert (an old server still sending).
// With the lock: s2 blocks, s1 sees it, creates the trigger, ends; s2's insert resumes and is refused 42501 - no message
// without a claim. Without the lock (control): s2 commits straight away AFTER the backfill read, s1 sees the row and
// carries on, and the check finds a sent message with no claim.
const CUTOVER_KEY = 90001
const CUTOVER_WAIT = `
  DECLARE i int; seen boolean := false;
  BEGIN
    PERFORM pg_advisory_xact_lock(${CUTOVER_KEY});
    FOR i IN 1..200 LOOP
      PERFORM pg_stat_clear_snapshot();
      IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND a.wait_event_type = 'Lock')
         OR EXISTS (SELECT 1 FROM public.notifications n WHERE n.payload->>'marker' = 'legacy') THEN seen := true; EXIT; END IF;
      PERFORM pg_sleep(0.1);
    END LOOP;
    IF NOT seen THEN RAISE EXCEPTION 'race did not happen: s2 neither blocked nor committed'; END IF;
  END;
`
const TRIGGER_STMT = '  CREATE OR REPLACE TRIGGER trg_notifications_guard_dq_confirm_post'
const withWait = (sql) => mutate(sql, TRIGGER_STMT, `${CUTOVER_WAIT}\n${TRIGGER_STMT}`, 'cutover wait anchor')

// ---- arm 4b: reads are NOT blocked during the cutover ---------------------------------------------------------------------
// The wait is injected AFTER the trigger statement, so s1 parks holding exactly the locks the whole block holds at its end
// (backfill + CREATE OR REPLACE TRIGGER). s2 waits for that, then runs a plain SELECT on notifications (the bell's unread
// counts) and records that it finished; s1 only goes on once it sees that record. A DROP TRIGGER (ACCESS EXCLUSIVE) in the
// block would park s2's SELECT forever -> s1 raises 'race did not happen: a concurrent read never completed'.
const READ_WAIT = `
  DECLARE i int; seen boolean := false;
  BEGIN
    PERFORM pg_advisory_xact_lock(${CUTOVER_KEY});
    FOR i IN 1..100 LOOP
      PERFORM pg_stat_clear_snapshot();
      IF EXISTS (SELECT 1 FROM public.race_results WHERE session = 's2_read_done') THEN seen := true; EXIT; END IF;
      PERFORM pg_sleep(0.1);
    END LOOP;
    IF NOT seen THEN RAISE EXCEPTION 'race did not happen: a concurrent read never completed'; END IF;
  END;
`
const withReadWait = (sql) => mutate(sql, '\nEND\n$cutover$;', `\n${READ_WAIT}END\n$cutover$;`, 'cutover end anchor')
const dropCreateTrigger = mutate(payload, TRIGGER_STMT,
  '  DROP TRIGGER IF EXISTS trg_notifications_guard_dq_confirm_post ON public.notifications;\n  CREATE TRIGGER trg_notifications_guard_dq_confirm_post', 'trigger statement')
const readS2 = `
DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..200 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid()
               AND classid = 0 AND objid = ${CUTOVER_KEY} AND objsubid = 1) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never reached the end of the cutover block';
END $g$;
SELECT count(*) FROM public.notifications;
INSERT INTO public.race_results VALUES ('s2_read_done', NULL);`
// The trigger already exists (a re-apply, or a stale copy): that is the case where DROP TRIGGER takes ACCESS EXCLUSIVE.
const existingTrigger = `CREATE FUNCTION public.noop_guard() RETURNS trigger LANGUAGE plpgsql AS $g$ BEGIN RETURN NEW; END $g$;
CREATE TRIGGER trg_notifications_guard_dq_confirm_post BEFORE INSERT ON public.notifications FOR EACH ROW EXECUTE FUNCTION public.noop_guard();`
const readCheck = assert("EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_notifications_guard_dq_confirm_post' AND NOT tgisinternal)", 'cutover: trigger missing')

const noCutoverLock = mutate(payload, '  LOCK TABLE public.notifications IN SHARE ROW EXCLUSIVE MODE;', '  -- lock removed for the control arm', 'cutover LOCK')
const cutoverS2 = `
DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..200 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid()
               AND classid = 0 AND objid = ${CUTOVER_KEY} AND objsubid = 1) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never finished the backfill';
END $g$;
INSERT INTO public.notifications (recipient_id, kind, payload)
VALUES ('${R1}', '${KIND}', '{"detachment_id":"${D}","shift":"day","marker":"legacy"}');`
const cutoverCheck = `
DO $c$ BEGIN
  IF EXISTS (SELECT 1 FROM public.notifications n WHERE n.kind = '${KIND}'
             AND NOT EXISTS (SELECT 1 FROM public.dq_notify_claims c
                             WHERE c.detachment_id = (n.payload->>'detachment_id')::uuid AND c.shift = n.payload->>'shift'
                               AND c.claimed_at >= n.created_at)) THEN
    RAISE EXCEPTION 'unclaimed legacy notification';
  END IF;
END $c$;
${assert(`EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_notifications_guard_dq_confirm_post' AND NOT tgisinternal)`, 'cutover: trigger missing')}`

// ---- arm 5: the flag handshake -----------------------------------------------------------------------------------------------
// The guard trigger rewritten to look for a DIFFERENT flag name: the RPC (which sets the real one) must now be refused,
// proving the RPC's set_config is what lets its own inserts through.
const wrongFlagGuard = `
CREATE OR REPLACE FUNCTION public.notifications_guard_dq_confirm_post()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.kind = '${KIND}' AND coalesce(current_setting('eaglewatch.some_other_flag', true), '') <> 'on' THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = '${KIND} is sent only through send_dq_confirm_post().';
  END IF;
  RETURN NEW;
END
$$;`

export default {
  fixture,
  payload,
  arms: [
    { name: 'backfill: 1,200 historical sends -> one claim per (store, shift) at the LATEST send; malformed rows skipped without error',
      setup: backfillSetup, check: backfillCheck, expect: 'pass' },
    { name: 'backfill CONTROL: min() instead of max() must fail the latest-timestamp check',
      setup: backfillSetup, payload: backfillMin, check: backfillCheck, expectError: 'backfill: every claim must be the latest send' },
    { name: 'a send, then a second send inside the window: already_sent, one row',
      check: `SET ROLE service_role;
        ${assert(`(${SEND()})->>'status' = 'sent'`, 'first send must be sent')}
        ${assert(`(${SEND()})->>'status' = 'already_sent'`, 'second send must be already_sent')}
        RESET ROLE;
        ${assert(`(SELECT count(*) FROM public.notifications WHERE kind = '${KIND}') = 1`, 'exactly one row after two sends')}`,
      expect: 'pass' },
    { name: 'RACE: two overlapping sends on one target -> exactly one inserts; s2 is already_sent',
      race, check: raceCheck, expect: 'pass' },
    { name: 'RACE CONTROL: claim WHERE clause removed -> s2 re-claims and double-sends; the race check fails',
      payload: noWhere, race, check: raceCheck, expectError: 'race: exactly one notification row' },
    { name: 'RACE CONTROL (pre-fix): no ON CONFLICT handling -> s2 fails on the claim key, never already_sent',
      payload: noConflict, race, check: raceCheck, expectError: 'dq_notify_claims_pkey', alsoExpect: 'race:' },
    { name: 'CUTOVER: a legacy insert racing the backfill blocks on the lock, then is refused by the new trigger (no unclaimed message)',
      payload: '', race: { s1: withWait(MIGRATION), s2: cutoverS2 }, check: cutoverCheck,
      expectError: 'sent only through send_dq_confirm_post' },
    { name: 'CUTOVER CONTROL: without the LOCK the legacy insert lands after the backfill read -> sent message with no claim',
      payload: '', race: { s1: withWait(noCutoverLock), s2: cutoverS2 }, check: cutoverCheck,
      expectError: 'unclaimed legacy notification' },
    { name: 'CUTOVER READS: a plain SELECT on notifications is not blocked while the cutover holds its locks',
      setup: existingTrigger, payload: '', race: { s1: withReadWait(MIGRATION), s2: readS2 }, check: readCheck, expect: 'pass' },
    { name: 'CUTOVER READS CONTROL: DROP TRIGGER + CREATE TRIGGER (ACCESS EXCLUSIVE) blocks the concurrent read',
      setup: existingTrigger, payload: '', race: { s1: withReadWait(dropCreateTrigger), s2: readS2 }, check: readCheck,
      expectError: 'a concurrent read never completed' },
    { name: 'no-flag CONTROL: a guard that wants another flag name refuses the RPC itself (the handshake is load-bearing)',
      inject: wrongFlagGuard,
      check: `SET ROLE service_role; SELECT ${SEND()};`,
      expectError: 'sent only through send_dq_confirm_post' },
  ],
}
