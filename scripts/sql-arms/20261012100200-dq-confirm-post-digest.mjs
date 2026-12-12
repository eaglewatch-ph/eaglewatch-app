// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// Arms for the Ask-SAs digest RPC (store-shift follow-ups 4, Task 3): send_dq_confirm_post_digest, migration
// 20261012100200_dq_confirm_post_digest.sql, on top of the claim table + guard trigger + single RPC of 20261010090100.
// Plan: docs/superpowers/plans/2026-10-12-store-shifts-followups-4.md
//
// What the replayed-schema pgTAP file (supabase/tests/dq_confirm_post_digest.test.sql) cannot prove and this does:
//   * claims are taken in (detachment_id, shift) order whatever the caller's order (deadlock avoidance)
//   * partial already_sent, a row left with no claimed pair is skipped
//   * a stale login (not in auth.users) drops its row BEFORE any claim; a pair left without a valid row is unclaimed
//   * the two safety belts raise and roll every claim back (and each has a control that disables it)
//   * two overlapping digests, and a digest racing the single send_dq_confirm_post on one pair, never double-send
// Real two-session concurrency, exactly like the 20261010090100 arm: s1 delivers inside an OPEN transaction and commits
// only once s2 is seen BLOCKED on s1's claim row.
import fs from 'node:fs'

const M1 = fs.readFileSync('supabase/migrations/20261010090100_dq_notify_claims.sql', 'utf8')
const M2 = fs.readFileSync('supabase/migrations/20261012100200_dq_confirm_post_digest.sql', 'utf8')
const payload = `${M1}\n${M2}`
/** Payload with a mutated copy of the DIGEST migration only (the single RPC stays real). */
const withM2 = (m2) => `${M1}\n${m2}`

/** Replace once; throw when the anchor is gone, so no control can silently become the real migration (a vacuous control). */
function mutate(src, find, replacement, what) {
  const hit = typeof find === 'string' ? src.includes(find) : find.test(src)
  if (!hit) throw new Error(`mutate: anchor not found (${what}) - the control would be vacuous`)
  return typeof find === 'string' ? src.split(find).join(replacement) : src.replace(find, () => replacement)
}

// Store ids sort A < B < C < Z as uuids, so "reverse order" below really is reverse of the claim order.
const A = '00000000-0000-0000-0000-0000000000a1'
const B = '00000000-0000-0000-0000-0000000000b1'
const C = '00000000-0000-0000-0000-0000000000c1'
const Z = '00000000-0000-0000-0000-0000000000f1'
const X = '00000000-0000-0000-0000-0000000000e1'
const Y = '00000000-0000-0000-0000-0000000000e2'
const W = '00000000-0000-0000-0000-0000000000e3'
const STALE = '00000000-0000-0000-0000-0000000000ee' // a well-formed login that is NOT in auth.users (a deleted account)
const KIND = 'store_shifts.dq_confirm_post'

const fixture = `
CREATE SCHEMA IF NOT EXISTS auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
INSERT INTO auth.users (id) VALUES ('${X}'), ('${Y}'), ('${W}');
CREATE TABLE public.detachments (id uuid PRIMARY KEY);
CREATE TABLE public.notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  recipient_id uuid NOT NULL REFERENCES auth.users(id),
  kind text NOT NULL,
  related_guard_id uuid,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.race_results (session text, result jsonb);
INSERT INTO public.detachments (id) VALUES ('${A}'), ('${B}'), ('${C}'), ('${Z}');
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
`
const assert = (cond, msg) => `DO $t$ BEGIN IF NOT (${cond}) THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`

const P = (det, shift = 'day', store = `Store ${det.slice(-2)}`) => `{"detachment_id":"${det}","shift":"${shift}","store":"${store}"}`
const PAIRS = (...ps) => `'[${ps.join(',')}]'::jsonb`
const ROW = (rid, ixs) => `{"recipient_id":"${rid}","related_guard_id":null,"payload":{"source":"admin","sent_by":"admin-1"},"pairs":[${ixs.join(',')}]}`
const ROWS = (...rs) => `'[${rs.join(',')}]'::jsonb`
const DIGEST = (pairs, rows, since = "now() - interval '7 days'") => `public.send_dq_confirm_post_digest(${pairs}, ${since}, null, ${rows})`
const SINGLE = (det, rid, shift = 'day') =>
  `public.send_dq_confirm_post('${det}', '${shift}', now() - interval '7 days', null, '[{"recipient_id":"${rid}","related_guard_id":null,"payload":{"store":"S"}}]'::jsonb)`

const notifCount = (where = 'true') => `(SELECT count(*) FROM public.notifications WHERE kind = '${KIND}' AND ${where})`
/** how many cards list this (det, shift) in payload.stores, and how many single cards stamp it */
const cardsFor = (det, shift = 'day') => `(
  (SELECT count(*) FROM public.notifications n, jsonb_array_elements(coalesce(n.payload->'stores', '[]'::jsonb)) s
    WHERE n.kind = '${KIND}' AND s->>'detachment_id' = '${det}' AND s->>'shift' = '${shift}')
  + (SELECT count(*) FROM public.notifications n
      WHERE n.kind = '${KIND}' AND n.payload->>'detachment_id' = '${det}' AND n.payload->>'shift' = '${shift}'))`

/** An RPC call that must raise `sqlstate` (and leave no claim): run as service_role. */
const mustRaise = (sqlstate, call, what) => `
DO $t$ BEGIN
  PERFORM ${call};
  RAISE EXCEPTION 'expected ${sqlstate} but no error: ${what}';
EXCEPTION WHEN SQLSTATE '${sqlstate}' THEN NULL;
END $t$;`

// ---- shared race plumbing (same shape as the 20261010090100 arm) --------------------------------------------------------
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
const race = (call1, call2) => ({
  s1: `BEGIN; SET ROLE service_role; INSERT INTO public.race_results SELECT 's1', ${call1}; ${WAIT_FOR_S2_BLOCKED} COMMIT;`,
  s2: `${WAIT_FOR_S1_CLAIM} SET ROLE service_role; INSERT INTO public.race_results SELECT 's2', ${call2};`,
})
const resultOf = (session) => `(SELECT result FROM public.race_results WHERE session = '${session}')`
const pairStatus = (session, ix) => `${resultOf(session)}->'pairs'->${ix}->>'status'`

// ---- arm: ordered claims ------------------------------------------------------------------------------------------------
// The caller lists C, A, B (+ a night pair for B). Claims must be inserted in (detachment_id, shift) order: the table is
// fresh, so the heap (ctid) order is the insert order.
const orderedCall = DIGEST(
  PAIRS(P(C), P(B, 'night'), P(A), P(B)),
  ROWS(ROW(X, [0, 1, 2, 3])),
)
const orderedCheck = `SET ROLE service_role;
SELECT ${orderedCall};
RESET ROLE;
${assert(`(SELECT count(*) FROM public.dq_notify_claims) = 4`, 'ordered: expected 4 claims')}
${assert(`(SELECT string_agg(detachment_id::text || ':' || shift, ',' ORDER BY ctid) FROM public.dq_notify_claims)
          = '${A}:day,${B}:day,${B}:night,${C}:day'`, 'ordered: claims were not inserted in (detachment_id, shift) order')}
${assert(`${notifCount()} = 1`, 'ordered: one digest card for the one recipient')}
${assert(`(SELECT jsonb_array_length(payload->'stores') FROM public.notifications WHERE kind = '${KIND}') = 4`, 'ordered: the card lists all 4 stores')}
${assert(`(SELECT (payload->'stores'->0->>'detachment_id') || ':' || (payload->'stores'->1->>'shift') FROM public.notifications WHERE kind = '${KIND}')
          = '${C}:night'`, 'ordered: the card keeps the caller row order, not the claim order')}`
const unordered = mutate(M2, /ORDER BY lower\(e\.p->>'detachment_id'\)::uuid, e\.p->>'shift'\n  LOOP/, 'ORDER BY e.ord\n  LOOP', 'claim ORDER BY')

// ---- arm: partial already_sent + row with no claimed pair + payload shape -------------------------------------------------
// B(day) is pre-claimed by a single send. Digest over A, B, C: rows X=[A,B], Y=[B] (only B: skipped), Z=[C].
const PARTIAL = DIGEST(
  PAIRS(P(A), P(B), P(C)),
  ROWS(ROW(X, [0, 1]), ROW(Y, [1]), ROW(W, [2])),
)
const partialCheck = `SET ROLE service_role;
${assert(`(${SINGLE(B, Y)})->>'status' = 'sent'`, 'partial setup: single send of B must be sent')}
CREATE TEMP TABLE r AS SELECT ${PARTIAL} AS j;
RESET ROLE;
${assert(`(SELECT j->'pairs'->0->>'status' FROM r) = 'sent' AND (SELECT j->'pairs'->1->>'status' FROM r) = 'already_sent' AND (SELECT j->'pairs'->2->>'status' FROM r) = 'sent'`,
  'partial: statuses must be sent / already_sent / sent in p_pairs order')}
${assert(`(SELECT (j->'pairs'->1->>'sent_at')::timestamptz FROM r) = (SELECT claimed_at FROM public.dq_notify_claims WHERE detachment_id = '${B}' AND shift = 'day')`,
  'partial: already_sent carries the claim time')}
${assert(`(SELECT jsonb_array_length(j->'recipients') FROM r) = 2`, 'partial: recipients lists only the 2 inserted cards (Y had no claimed pair)')}
${assert(`(SELECT j->'recipients'->0->>'recipient_id' FROM r) = '${X}' AND (SELECT jsonb_array_length(j->'recipients'->0->'stores') FROM r) = 1`,
  'partial: X keeps only its claimed pair (A), not B')}
${assert(`${notifCount(`recipient_id = '${Y}' AND payload ? 'digest'`)} = 0`, 'partial: Y got no digest card')}
${assert(`${notifCount(`recipient_id = '${X}' AND payload->>'digest' = 'true' AND payload->>'source' = 'admin' AND jsonb_array_length(payload->'stores') = 1
        AND payload->'stores'->0 = '{"detachment_id":"${A}","shift":"day","store":"Store a1"}'::jsonb AND NOT payload ? 'detachment_id' AND NOT payload ? 'shift'`)} = 1`,
  'partial: X card = the caller payload plus digest:true and stores:[A], with no top-level detachment_id / shift')}
${assert(`${notifCount()} = 3`, 'partial: the single card for B + two digest cards (X, third) = 3 rows')}
${assert(`(SELECT count(*) FROM public.dq_notify_claims) = 3`, 'partial: 3 claims')}
-- all pairs already sent: nothing inserted, nothing raised
SET ROLE service_role;
CREATE TEMP TABLE r2 AS SELECT ${PARTIAL} AS j;
RESET ROLE;
${assert(`(SELECT j->'recipients' FROM r2) = '[]'::jsonb AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements((SELECT j->'pairs' FROM r2)) e WHERE e->>'status' <> 'already_sent')`,
  'partial: a repeat call is all already_sent with no recipients')}
${assert(`${notifCount()} = 3`, 'partial: the repeat inserted nothing')}`

// ---- arm: validation (22023) leaves no claim -----------------------------------------------------------------------------
const okRows = ROWS(ROW(X, [0]))
const bad = [
  ['empty pairs', DIGEST("'[]'::jsonb", okRows)],
  ['null since', DIGEST(PAIRS(P(A)), okRows, 'null')],
  ['empty rows', DIGEST(PAIRS(P(A)), "'[]'::jsonb")],
  ['bad shift', DIGEST(PAIRS(P(A, 'noon')), okRows)],
  ['bad uuid', DIGEST(PAIRS(P('not-a-uuid')), okRows)],
  ['duplicate pair', DIGEST(PAIRS(P(A), P(A)), ROWS(ROW(X, [0, 1])))],
  ['index out of range', DIGEST(PAIRS(P(A)), ROWS(ROW(X, [0, 1])))],
  ['duplicate index in a row', DIGEST(PAIRS(P(A)), ROWS(ROW(X, [0, 0])))],
  ['duplicate recipient', DIGEST(PAIRS(P(A), P(B)), ROWS(ROW(X, [0]), ROW(X, [1])))],
  ['pair no row lists', DIGEST(PAIRS(P(A), P(B)), ROWS(ROW(X, [0])))],
  ['row with no pairs', DIGEST(PAIRS(P(A)), ROWS(ROW(X, [0]), ROW(Y, [])))],
  ['pair is not an object', DIGEST("'[5]'::jsonb", okRows)],
  ['store is not a string', DIGEST(`'[{"detachment_id":"${A}","shift":"day","store":7}]'::jsonb`, okRows)],
  ['bad recipient uuid', DIGEST(PAIRS(P(A)), ROWS('{"recipient_id":"zzz","payload":{},"pairs":[0]}'))],
  ['recipient not a string', DIGEST(PAIRS(P(A)), ROWS('{"recipient_id":5,"payload":{},"pairs":[0]}'))],
  ['bad related_guard_id', DIGEST(PAIRS(P(A)), ROWS(`{"recipient_id":"${X}","related_guard_id":"nope","payload":{},"pairs":[0]}`))],
  ['fractional index', DIGEST(PAIRS(P(A)), ROWS(`{"recipient_id":"${X}","payload":{},"pairs":[1.5]}`))],
  ['negative index', DIGEST(PAIRS(P(A)), ROWS(`{"recipient_id":"${X}","payload":{},"pairs":[-1]}`))],
  ['non-numeric index', DIGEST(PAIRS(P(A)), ROWS(`{"recipient_id":"${X}","payload":{},"pairs":["abc"]}`))],
  ['pairs not an array', DIGEST(PAIRS(P(A)), ROWS(`{"recipient_id":"${X}","payload":{},"pairs":3}`))],
]
const validationCheck = `SET ROLE service_role;
${bad.map(([what, call]) => mustRaise('22023', call, what)).join('\n')}
RESET ROLE;
${assert(`(SELECT count(*) FROM public.dq_notify_claims) = 0 AND ${notifCount()} = 0`, 'validation: a refused call must claim and insert nothing')}`

// ---- arm: stale logins -------------------------------------------------------------------------------------------------
// STALE is no auth.users row. Pairs A, B, C; rows: X=[A,C], STALE=[A,B], Y=[C]. B's only login is stale: B is NOT claimed
// ('no_recipient'); A and C are still sent (to X / X+Y) and STALE gets nothing. Without the filter the FK sinks the batch.
const staleCall = DIGEST(PAIRS(P(A), P(B), P(C)), ROWS(ROW(X, [0, 2]), ROW(STALE, [0, 1]), ROW(Y, [2])))
const staleCheck = `SET ROLE service_role;
CREATE TEMP TABLE r AS SELECT ${staleCall} AS j;
RESET ROLE;
${assert(`(SELECT j->'pairs'->0->>'status' FROM r) = 'sent' AND (SELECT j->'pairs'->1->>'status' FROM r) = 'no_recipient' AND (SELECT j->'pairs'->2->>'status' FROM r) = 'sent'`,
  'stale: statuses must be sent / no_recipient / sent')}
${assert(`(SELECT j->'pairs'->1->'sent_at' FROM r) = 'null'::jsonb`, 'stale: a no_recipient pair has no sent_at')}
${assert(`(SELECT count(*) FROM public.dq_notify_claims) = 2 AND NOT EXISTS (SELECT 1 FROM public.dq_notify_claims WHERE detachment_id = '${B}')`, 'stale: B must stay unclaimed')}
${assert(`${notifCount()} = 2 AND ${notifCount(`recipient_id = '${X}' AND jsonb_array_length(payload->'stores') = 2`)} = 1 AND ${notifCount(`recipient_id = '${Y}' AND jsonb_array_length(payload->'stores') = 1`)} = 1`,
  'stale: X gets A and C, Y gets C, STALE nothing')}
${assert(`(SELECT jsonb_array_length(j->'recipients') FROM r) = 2`, 'stale: only the two valid cards are reported')}`
const staleOnlyCheck = `SET ROLE service_role;
CREATE TEMP TABLE r AS SELECT ${DIGEST(PAIRS(P(A)), ROWS(ROW(STALE, [0])))} AS j;
RESET ROLE;
${assert(`(SELECT j->'pairs'->0->>'status' FROM r) = 'no_recipient' AND (SELECT j->'recipients' FROM r) = '[]'::jsonb`, 'stale-only: the pair is no_recipient and nothing is reported')}
${assert(`(SELECT count(*) FROM public.dq_notify_claims) = 0 AND ${notifCount()} = 0`, 'stale-only: nothing claimed, nothing inserted')}`
const noUserFilter = mutate(M2, "EXISTS (SELECT 1 FROM auth.users u WHERE u.id = lower(e.r->>'recipient_id')::uuid)", 'true', 'auth.users filter')

// ---- arm: caller payload keys that describe ONE store are stripped ----------------------------------------------------
const stripCheck = `SET ROLE service_role;
SELECT ${DIGEST(PAIRS(P(A), P(B)), ROWS(`{"recipient_id":"${X}","payload":{"source":"admin","detachment_id":"${C}","shift":"night","note":"old note","sent_by":"admin-1"},"pairs":[0,1]}`))};
RESET ROLE;
${assert(`(SELECT payload FROM public.notifications WHERE kind = '${KIND}') ? 'source' AND (SELECT payload FROM public.notifications WHERE kind = '${KIND}') ? 'sent_by'`, 'strip: other payload keys survive')}
${assert(`NOT ((SELECT payload FROM public.notifications WHERE kind = '${KIND}') ?| array['detachment_id', 'shift', 'note'])`, 'strip: detachment_id / shift / note must not survive into a digest payload')}`
const noStrip = mutate(M2, "        - 'detachment_id' - 'shift' - 'note')", ')', 'payload strip')

// ---- arm: safety belts -------------------------------------------------------------------------------------------------
// A BEFORE INSERT trigger drops one recipient's card (the "future trigger returning NULL" case of the single RPC's belt).
const dropTrigger = `
CREATE FUNCTION public.zz_drop_row() RETURNS trigger LANGUAGE plpgsql AS $f$
BEGIN
  IF NEW.kind = '${KIND}' AND NEW.recipient_id = '${Y}' THEN RETURN NULL; END IF;
  RETURN NEW;
END $f$;
CREATE TRIGGER zz_probe_drop BEFORE INSERT ON public.notifications FOR EACH ROW EXECUTE FUNCTION public.zz_drop_row();`
const beltCall = DIGEST(PAIRS(P(A), P(B)), ROWS(ROW(X, [0]), ROW(Y, [1])))
const beltCheck = `SET ROLE service_role;
SELECT ${beltCall};`
const noBeltsFollowup = `${assert(`(SELECT count(*) FROM public.dq_notify_claims) = 0`, 'belts: a failed call must leave no claim')}`
const belt1Off = mutate(M2, 'IF v_inserted <> v_expected THEN', 'IF false THEN', 'belt 1')
const bothBeltsOff = mutate(
  belt1Off,
  /IF EXISTS \(\n    SELECT 1 FROM generate_series\(1, v_np\) g\(i\) WHERE v_status\[g\.i\] = 'sent' AND NOT \(g\.i - 1\) = ANY \(v_covered\)\n  \) THEN/,
  'IF false THEN', 'belt 2')

// ---- arms: concurrency -------------------------------------------------------------------------------------------------
// digest vs digest on IDENTICAL pairs (+ the same recipient): exactly one card, s2 all already_sent.
const sameCall = DIGEST(PAIRS(P(A), P(B)), ROWS(ROW(X, [0, 1])))
const raceDigestCheck = `
${assert(`${notifCount()} = 1`, 'race: exactly one card')}
${assert(`${cardsFor(A)} = 1 AND ${cardsFor(B)} = 1`, 'race: each store listed exactly once')}
${assert(`(SELECT count(*) FROM public.dq_notify_claims) = 2`, 'race: exactly two claims')}
${assert(`${pairStatus('s1', 0)} = 'sent' AND ${pairStatus('s1', 1)} = 'sent'`, 'race: s1 must have sent both')}
${assert(`${pairStatus('s2', 0)} = 'already_sent' AND ${pairStatus('s2', 1)} = 'already_sent'`, 'race: s2 must be already_sent for both')}`
// overlapping: s1 = [A,B] to X, s2 = [B,C] to Y. B is delivered once (to X); Y's card lists only C.
const overlapCall1 = DIGEST(PAIRS(P(A), P(B)), ROWS(ROW(X, [0, 1])))
const overlapCall2 = DIGEST(PAIRS(P(B), P(C)), ROWS(ROW(Y, [0, 1])))
const overlapCheck = `
${assert(`${cardsFor(B)} = 1`, 'overlap: B delivered exactly once')}
${assert(`${cardsFor(A)} = 1 AND ${cardsFor(C)} = 1`, 'overlap: A and C each delivered once')}
${assert(`${notifCount(`recipient_id = '${Y}' AND jsonb_array_length(payload->'stores') = 1 AND payload->'stores'->0->>'detachment_id' = '${C}'`)} = 1`,
  'overlap: Y card lists only C')}
${assert(`${pairStatus('s2', 0)} = 'already_sent' AND ${pairStatus('s2', 1)} = 'sent'`, 'overlap: s2 sees B as already_sent and C as sent')}
${assert(`(SELECT count(*) FROM public.dq_notify_claims) = 3`, 'overlap: three claims')}`
// digest vs the single RPC on one pair, both orders
const singleVsDigestCheck = (first) => `
${assert(`${cardsFor(A)} = 1`, `single vs digest (${first} first): A delivered exactly once`)}
${assert(`(SELECT count(*) FROM public.dq_notify_claims WHERE detachment_id = '${A}') = 1`, 'single vs digest: one claim')}`
const noWhereDigest = mutate(M2, /\n      WHERE c\.claimed_at < p_since/, '', 'digest claim WHERE')
const noConflictDigest = mutate(
  M2,
  /ON CONFLICT \(detachment_id, shift\) DO UPDATE SET claimed_at = now\(\), claimed_by = EXCLUDED\.claimed_by\n      WHERE c\.claimed_at < p_since\n/,
  '\n', 'digest ON CONFLICT')

export default {
  fixture,
  payload,
  arms: [
    { name: 'ordered claims: caller order C,B-night,A,B -> claims inserted in (detachment_id, shift) order; card keeps the caller\'s order',
      check: orderedCheck, expect: 'pass' },
    { name: 'ordered claims CONTROL: claim loop ordered by caller index -> the order check fails',
      payload: withM2(unordered), check: orderedCheck, expectError: 'ordered: claims were not inserted in' },
    { name: 'partial already_sent: statuses per pair, a row with no claimed pair is skipped, payload carries digest + stores, repeat is a no-op',
      check: partialCheck, expect: 'pass' },
    { name: 'validation: every malformed input raises 22023 and claims / inserts nothing',
      check: validationCheck, expect: 'pass' },
    { name: 'STALE LOGIN: one bad login among good ones -> the others are still sent; a pair whose only login is bad is NOT claimed (no_recipient)',
      check: staleCheck, expect: 'pass' },
    { name: 'STALE LOGIN: a pair whose only login is bad -> unclaimed, nothing inserted, no recipients',
      check: staleOnlyCheck, expect: 'pass' },
    { name: 'STALE LOGIN CONTROL: without the auth.users filter the FK sinks the whole batch',
      payload: withM2(noUserFilter), check: staleCheck, expectError: 'notifications_recipient_id_fkey' },
    { name: 'payload strip: detachment_id / shift / note in the caller payload never reach a digest card',
      check: stripCheck, expect: 'pass' },
    { name: 'payload strip CONTROL: without the strip the stray keys survive',
      payload: withM2(noStrip), check: stripCheck, expectError: 'strip: detachment_id / shift / note must not survive' },
    { name: 'BELT 1: a dropped card raises "inserted 1 of 2" and rolls every claim back',
      setup: dropTrigger, check: beltCheck, expectError: 'send_dq_confirm_post_digest inserted 1 of 2 notifications' },
    { name: 'BELT 1 rollback: after the raise no claim remains (separate session)',
      setup: dropTrigger,
      check: `SET ROLE service_role;
        DO $t$ BEGIN PERFORM ${beltCall}; EXCEPTION WHEN SQLSTATE 'P0001' THEN NULL; END $t$;
        RESET ROLE;
        ${noBeltsFollowup}
        ${assert(`${notifCount()} = 0`, 'belts: the surviving card rolled back too')}`,
      expect: 'pass' },
    { name: 'BELT 2: with belt 1 disabled, a claimed pair no inserted card lists still raises',
      setup: dropTrigger, payload: withM2(belt1Off), check: beltCheck, expectError: 'claimed a store shift that no inserted notification lists' },
    { name: 'BELT CONTROL: both belts disabled -> the call "succeeds" and leaves a claim without a delivery (the rollback check fails)',
      setup: dropTrigger, payload: withM2(bothBeltsOff),
      check: `${beltCheck}
        RESET ROLE;
        ${assert(`(SELECT count(*) FROM public.dq_notify_claims WHERE detachment_id = '${B}') = 0`, 'belts: a claim without a delivery was left behind')}`,
      expectError: 'belts: a claim without a delivery was left behind' },
    { name: 'RACE digest vs digest (same pairs, same recipient): one card; s2 is already_sent for both',
      race: race(sameCall, sameCall), check: raceDigestCheck, expect: 'pass' },
    { name: 'RACE CONTROL: claim WHERE clause removed from the digest -> s2 re-claims and double-sends',
      payload: withM2(noWhereDigest), race: race(sameCall, sameCall), check: raceDigestCheck, expectError: 'race: exactly one card' },
    { name: 'RACE CONTROL (pre-fix): no ON CONFLICT handling -> s2 fails on the claim key',
      payload: withM2(noConflictDigest), race: race(sameCall, sameCall), check: raceDigestCheck, expectError: 'dq_notify_claims_pkey', alsoExpect: 'race:' },
    { name: 'RACE overlapping digests ([A,B] vs [B,C]): B is delivered once; the second card lists only C',
      race: race(overlapCall1, overlapCall2), check: overlapCheck, expect: 'pass' },
    { name: 'RACE single send (s1) vs digest (s2) on one pair: delivered exactly once',
      race: race(SINGLE(A, X), DIGEST(PAIRS(P(A)), ROWS(ROW(Y, [0])))), check: singleVsDigestCheck('single'), expect: 'pass' },
    { name: 'RACE digest (s1) vs single send (s2) on one pair: delivered exactly once',
      race: race(DIGEST(PAIRS(P(A)), ROWS(ROW(Y, [0]))), SINGLE(A, X)), check: singleVsDigestCheck('digest'), expect: 'pass' },
    { name: 'RACE CONTROL: digest without the claim WHERE vs a single send -> double delivery',
      payload: withM2(noWhereDigest), race: race(SINGLE(A, X), DIGEST(PAIRS(P(A)), ROWS(ROW(Y, [0])))),
      check: singleVsDigestCheck('single'), expectError: 'delivered exactly once' },
  ],
}
