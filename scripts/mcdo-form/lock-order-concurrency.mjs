#!/usr/bin/env node
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// scripts/mcdo-form/lock-order-concurrency.mjs — two-session proof of the McDo lock order
// (plan docs/superpowers/plans/2026-11-15-mcdo-lock-order.md §6.1; PR B, issues #2007 #2016 #2029 #2008 #2050 #2065).
//
//   npm run test:mcdo-lock-order                      GREEN run (after the migration): every scenario must PASS; last line "lock-order: ALL PASS"
//   npm run test:mcdo-lock-order -- --red             RED proof (unmigrated schema): controls PASS, every cycle scenario RED; last line
//                                                     "lock-order: RED-PROOF OK"
//   npm run test:mcdo-lock-order -- --only=T1,T9      run just those scenarios
//   npm run test:mcdo-lock-order -- --mutate-t11      red proof of T11 by mutation (migrated schema): the post-lock re-read of mcdo_reconcile is removed for the
//                                                     run, ub input_rev must come out +2 (3); the real function is restored afterwards
//
// A manual proof like test:mcdo-claim-races (NOT wired into verify --only db; owner decision 3): paste its output into the PR body.
//
// Technique: a prefix lock reproduces the exact first lock of a real writer, then BOTH sides run the real RPCs (or the real guard_uirs
// UPDATE), the second one only after the first is observed blocked on the named holder (pg_blocking_pids mapped to application_name).
// Sessions are `docker exec psql` processes named lo-H / lo-P / lo-Q / lo-R, with deadlock_timeout 200ms and lock_timeout 20s.
//
// Verdicts. A cycle scenario is RED only on a deadlock-specific signal: SQLSTATE 40P01 on a session, OR a new mcdo_trigger_errors row
// with sqlstate 40P01 (the approval trigger swallows errors, so a victim trigger reports success on stderr), OR a rise of
// pg_stat_database.deadlocks (every session ends with pg_stat_force_next_flush(), PG15+, so the counter is current). A lock_timeout
// error, a hung call, a scenario whose blocking edge never appeared, or a wrong end state is INCONCLUSIVE, never RED.
// Target is the dedicated pipeline DB only; it holds the machine lock "db-eaglewatch" like verify; it never stops or resets the stack.
// Everything it creates carries fresh random UUIDs and is removed per scenario (superuser, session_replication_role = replica).
import { randomUUID } from 'node:crypto'
import { withLock } from '../pipeline/lib/locks.mjs'
import {
  CONTAINER, Session, assertPipelineContainer, blockedBy, isWaitingOnLock, must, q1, run, sleep, terminateSessions, waitInfo,
} from './lib/psql-sessions.mjs'

assertPipelineContainer()
const argv = process.argv.slice(2)
const RED = argv.includes('--red')
const MUTATE_T11 = argv.includes('--mutate-t11')
const ONLY = (argv.find((a) => a.startsWith('--only=')) ?? '').slice('--only='.length).split(',').filter(Boolean)

const u = () => randomUUID()
const W = { client: u(), client2: u(), det: u(), det2: u(), det3: u(), store: u(), saUser: u(), guardUser: u(), saEmp: u(), guardEmp: u(), owner: u() }
W.tag = W.client.slice(0, 8)
const L = (xs) => xs.map((x) => `'${x}'`).join(',')
const ids = (n) => Array.from({ length: n }, u).sort()

// ---- fixture --------------------------------------------------------------------------------------------------------------------
let saved = null
const SETTINGS_RESET = `update public.mcdo_form_settings set mcdo_client_id = '${W.client}', new_enabled_at = null, new_enabled = true, backlog_enabled = true,
  backlog_paused = false, send_paused_at = null, send_paused_reason = null, ai_paused_at = null, backoff_until = null,
  consecutive_failures = 0, consecutive_uncertain = 0, consecutive_presend = 0, lease_owner = '${W.owner}', lease_expires_at = now() + interval '1 hour';`

const MV_RESET = `do $mv$ begin if to_regclass('public.mcdo_mapping_state') is not null then update public.mcdo_mapping_state set mapping_version = 1; end if; end $mv$;`

function setup() {
  const n = Number(q1(`select count(*) from public.clients where name = 'McDonalds'`))
  if (n !== 0) throw new Error(`this DB already has ${n} client(s) named McDonalds: mcdo_reconcile() would re-point the settings at it; use a freshly reset pipeline DB`)
  const j = must(`select 'S|' || to_jsonb(s)::text from public.mcdo_form_settings s;
                  select 'T|' || coalesce(approved_hash, '') from public.mcdo_form_targets where target = 'mcdo';`)
  saved = {
    settings: JSON.parse(j.split('\n').find((l) => l.startsWith('S|')).slice(2)),
    hash: j.split('\n').find((l) => l.startsWith('T|')).slice(2),
  }
  // The fixture client is named McDonalds, so mcdo_reconcile()'s by-name resolution finds exactly it and never re-points the settings.
  must(`
    insert into auth.users (id, email, aud, role) values
      ('${W.saUser}', 'lo-${W.tag}-sa@lock.invalid', 'authenticated', 'authenticated'),
      ('${W.guardUser}', 'lo-${W.tag}-guard@lock.invalid', 'authenticated', 'authenticated');
    update public.profiles set roles = array['sa', 'admin'], status = 'active' where id = '${W.saUser}';   -- admin tier: the reassign statement's WITH CHECK needs scope of the NEW detachment
    update public.profiles set roles = array['guard'], status = 'active' where id = '${W.guardUser}';
    insert into public.clients (id, name) values ('${W.client}', 'McDonalds'), ('${W.client2}', 'lo-${W.tag}-other');
    insert into public.detachments (id, name, area, city, client_id, start_date) values
      ('${W.det}', 'lo ${W.tag} D1', 'NCR', 'Lock City', '${W.client}', '2025-01-01'),
      ('${W.det2}', 'lo ${W.tag} D2', 'NCR', 'Lock City', '${W.client}', '2025-01-01'),
      ('${W.det3}', 'lo ${W.tag} D3', 'NCR', 'Lock City', '${W.client}', '2025-01-01');
    insert into public.stores (id, name, area, client_id, detachment_id) values ('${W.store}', 'lo ${W.tag} S1', 'NCR', '${W.client}', '${W.det}');
    insert into public.employees (id, employee_type, user_id) values ('${W.saEmp}', 'sa', '${W.saUser}'), ('${W.guardEmp}', 'guard', '${W.guardUser}');
    insert into public.sa_store_assignments (sa_id, store_id) values ('${W.saEmp}', '${W.store}');
    ${SETTINGS_RESET}
    update public.mcdo_form_targets set approved_hash = 'dh1' where target = 'mcdo';
  `)
}

function teardown() {
  const r = run(`
    set session_replication_role = replica;
    delete from public.sa_store_assignments where sa_id = '${W.saEmp}';
    delete from public.employees where id in ('${W.saEmp}', '${W.guardEmp}');
    delete from public.stores where id = '${W.store}';
    delete from public.detachments where id in ('${W.det}', '${W.det2}', '${W.det3}');
    ${saved === null ? '' : `
    update public.mcdo_form_settings s set
      mcdo_client_id = o.mcdo_client_id, new_enabled_at = o.new_enabled_at, new_enabled = o.new_enabled, backlog_enabled = o.backlog_enabled,
      backlog_paused = o.backlog_paused, send_paused_at = o.send_paused_at, ai_paused_at = o.ai_paused_at, backoff_until = o.backoff_until,
      lease_owner = o.lease_owner, lease_expires_at = o.lease_expires_at,
      consecutive_failures = o.consecutive_failures, consecutive_uncertain = o.consecutive_uncertain, consecutive_presend = o.consecutive_presend,
      send_paused_reason = o.send_paused_reason
      from jsonb_populate_record(null::public.mcdo_form_settings, '${JSON.stringify(saved.settings).replace(/'/g, "''")}'::jsonb) o;
    update public.mcdo_form_targets set approved_hash = nullif('${saved.hash.replace(/'/g, "''")}', '') where target = 'mcdo';`}
    delete from public.clients where id in ('${W.client}', '${W.client2}');
    delete from public.profiles where id in ('${W.saUser}', '${W.guardUser}');
    delete from auth.users where id in ('${W.saUser}', '${W.guardUser}');
  `)
  return r.code === 0 ? null : r.err.trim()
}

// ---- scenario context ----------------------------------------------------------------------------------------------------------
class Ctx {
  constructor(id) { this.id = id; this.sessions = []; this.uirs = []; this.imports = []; this.storeImports = []; this.rcpts = []; this.notes = [] }
  sess(name, opts) { const s = new Session(name, opts); this.sessions.push(s); return s }
  uids(n) { const x = ids(n); this.uirs.push(...x); return x }
  /** A mapping row for a synthetic type; returns {t, id, group(det)}. */
  type(suffix, ongoing) {
    const t = `lo-${this.id}-${suffix}-${W.tag}`
    const id = q1(`insert into public.mcdo_type_mappings (our_colour, our_type, mcdo_type, ongoing, active) values ('blue', '${t}', 'M ${t}', ${ongoing}, true) returning id`).split('\n')[0]
    return { t, id, group: (det = W.det) => `${det}|blue|${t}` }
  }
  /** SQL inserting an approved (or other-status) UIR; the sync trigger creates its send row. */
  uir(id, o) {
    return `insert into public.guard_uirs (id, guard_id, submitted_by, store_id, detachment_id, review_status, incident_date, incident_type, risk_category, what_text)
      values ('${id}', '${W.guardEmp}', '${W.guardUser}', ${o.store === null ? 'null' : `'${o.store ?? W.store}'`}, ${o.det === null ? 'null' : `'${o.det ?? W.det}'`}, '${o.status ?? 'approved'}',
              '2026-11-01 02:00+00', '${o.type}', 'blue', 'synthetic ${id}');`
  }
  queued(xs, n0 = 0) {
    return `update public.uir_mcdo_sends s set lane = 'new', state = 'queued', ready_at = now() - interval '1 minute', next_attempt_at = null, mapping_version = 1,
      input_rev = 1, store_hash = 'sh1', claim_id = null, incident_day = date '2026-01-01' + (select i from unnest(array[${L(xs)}]::uuid[]) with ordinality t(x, i) where x = s.uir_id)::int + ${n0}
      where s.uir_id in (${L(xs)});`
  }
  sending(xs) {
    return `update public.uir_mcdo_sends set lane = 'new', state = 'sending', claim_id = '${u()}', claimed_at = now(), mapping_version = 1, input_rev = 1, store_hash = 'sh1',
      ready_at = now() - interval '1 minute', next_attempt_at = null where uir_id in (${L(xs)});`
  }
  attempt(id, uir, { stale = false, response = null } = {}) {
    return `insert into public.uir_mcdo_attempts (id, uir_id, target, claim_id, lease_owner, input_rev, payload, payload_hash, definition_hash, mapping_version, phase, response_id, http_status, started_at)
      values ('${id}', '${uir}', 'mcdo', null, '${W.owner}', 1, '{}'::jsonb, 'ph', 'dh1', 1, 'dispatching', ${response === null ? 'null' : `'${response}'`}, ${response === null ? 'null' : 200},
              ${stale ? "now() - interval '10 minutes'" : 'now()'});`
  }
  marker(group, gen) {
    return `insert into public.mcdo_chain_dirty (chain_group, generation) values ('${group}', ${gen}) on conflict (chain_group) do update set generation = ${gen};`
  }
  rid() { const r = String(Math.floor(1e9 + Math.random() * 8e9)); this.rcpts.push(r); return r }
  /** The named edge MUST appear, in the GREEN run too (H0): a session blocked on the wrong holder, or not blocked at all, throws Inconclusive and the scenario cannot pass. */
  async blocked(s, holder, ms = 8000) {
    if (!(await s.blockedBy(holder, ms))) throw new Inconclusive(`${s.name} never became blocked by ${holder} (waits: ${waitInfo(s.name).join(', ') || 'none'})`)
    this.notes.push(`${s.name} blocked by ${holder}`)
    return true
  }
  /** An edge that exists only BEFORE the fix (the migrated schema removes it, which is what the scenario proves): asserted in the RED run, just settled in GREEN. */
  async blockedIfRed(s, holder, ms = 8000) {
    if (RED) return this.blocked(s, holder, ms)
    await s.settle()
    return true
  }
  async cleanup() {
    const l = this.uirs.length ? L(this.uirs) : `'${u()}'`
    const r = run(`
      set session_replication_role = replica;
      delete from public.uir_mcdo_attempts where uir_id in (${l});
      delete from public.uir_mcdo_send_events where uir_id in (${l});
      delete from public.mcdo_receipts where uir_id in (${l})${this.rcpts.length ? ` or response_id in (${L(this.rcpts)})` : ''};
      delete from public.mcdo_form_import_rows where import_id in (${this.imports.length ? L(this.imports) : `'${u()}'`});
      delete from public.mcdo_form_imports where id in (${this.imports.length ? L(this.imports) : `'${u()}'`});
      delete from public.mcdo_store_imports where id in (${this.storeImports.length ? L(this.storeImports) : `'${u()}'`});
      delete from public.uir_mcdo_sends where uir_id in (${l});
      delete from public.mcdo_trigger_errors where uir_id in (${l});
      delete from public.guard_uirs where id in (${l});
      delete from public.mcdo_chain_dirty where chain_group like '%|blue|lo-${this.id}-%';
      delete from public.mcdo_type_mappings where our_type like 'lo-${this.id}-%';
      update public.detachments set client_id = '${W.client}' where id = '${W.det3}';
      do $roving$ begin
        if to_regclass('public.mcdo_roving_stores') is not null then
          delete from public.mcdo_roving_stores where mcdo_store_id in (select id from public.mcdo_stores where store_code like 'lo-R%-${W.tag}');
        end if;
      end $roving$;
      delete from public.mcdo_detachment_recon where detachment_id in ('${W.det}', '${W.det2}', '${W.det3}');
      update public.detachments set store_code = null where id in ('${W.det}', '${W.det2}', '${W.det3}') and store_code is not null;
      delete from public.stores where name like 'lo R% site ${W.tag}';
      delete from public.mcdo_stores where store_code like 'lo-R%-${W.tag}';
      ${SETTINGS_RESET}
      ${MV_RESET}
    `)
    return r.code === 0 ? null : r.err.trim()
  }
}
class Inconclusive extends Error {}

// ---- scenarios -----------------------------------------------------------------------------------------------------------------
const SAVE = (m, mcdoType = 'M2', ongoing = true) => `select public.mcdo_save_type_mapping(${m.id}, 'blue', '${m.t}', '${mcdoType} ${m.t}', ${ongoing}, true, '${W.saUser}');`
const GLOCK = (x) => `begin; select 1 from public.guard_uirs where id = '${x}' for update;`
const SLOCK = (x) => `select 1 from public.uir_mcdo_sends where uir_id = '${x}' for update;`
const TEXTUPD = (x) => `update public.guard_uirs set what_text = what_text || ' ' where id = '${x}';`
const DECIDE = (g, gen, x, expected = 'queued') =>
  `select public.mcdo_apply_chain_decisions('${g}', ${gen}, '[{"uir_id":"${x}","expected_state":"${expected}","expected_input_rev":1,"to_state":"held","patch":{"hold_reasons":["held_type"]}}]'::jsonb);`
const settle = (ms = 1500) => sleep(ms)
// user-facing writers run as the SA through RLS (role authenticated), like the app does
const AS_SA = () => `set local role authenticated; select set_config('request.jwt.claims', '{"sub":"${W.saUser}","role":"authenticated"}', true);`
const state = (x) => q1(`select state from public.uir_mcdo_sends where uir_id = '${x}'`)
const rev = (x) => q1(`select input_rev from public.uir_mcdo_sends where uir_id = '${x}'`)
// the query is chosen here, not in a SQL CASE: Postgres resolves the columns of both branches, and mcdo_form_settings.mapping_version is dropped
const mv = () => q1(q1(`select to_regclass('public.mcdo_mapping_state') is not null`) === 't' ? `select mapping_version from public.mcdo_mapping_state` : `select mapping_version from public.mcdo_form_settings`)
const markerCount = (g) => q1(`select count(*) from public.mcdo_chain_dirty where chain_group = '${g}'`)
const grp = (c, suffix, det = W.det) => `${det}|blue|lo-${c.id}-${suffix}-${W.tag}`
// end-state check: pairs of [label, actual, expected]; ok only when every pair matches
const chk = (...pairs) => ({ ok: pairs.every(([, a, e]) => String(a) === String(e)), detail: pairs.map(([l, a, e]) => (String(a) === String(e) ? `${l}=${a}` : `${l}=${a} (expected ${e})`)).join(', ') })

const scenarios = []
const sc = (id, kind, title, fn, verify) => scenarios.push({ id, kind, title, fn, verify })

// T0 / T0b: the harness itself detects a deadlock, plain and swallowed.
sc('T0', 'control', 'control: two crossing locks report 40P01 on stderr', async (c) => {
  const P = c.sess('lo-P'); const Q = c.sess('lo-Q')
  P.send('begin; select pg_advisory_xact_lock(9101);'); Q.send('begin; select pg_advisory_xact_lock(9102);')
  await P.settle(); await Q.settle()
  P.send('select pg_advisory_xact_lock(9102);')
  await P.blockedBy('lo-Q', 5000)
  Q.send('select pg_advisory_xact_lock(9101);')
  await settle(2500)
  P.send('commit;'); Q.send('commit;')
})
sc('T0b', 'control', 'control: a swallowed 40P01 (stderr clean) is still flagged via the error row and the counter', async (c) => {
  const P = c.sess('lo-P', { deadlockTimeout: '20s' }); const Q = c.sess('lo-Q')   // Q's timer fires first: Q is the victim
  P.send('begin; select pg_advisory_xact_lock(9201);'); Q.send('begin; select pg_advisory_xact_lock(9202);')
  await P.settle(); await Q.settle()
  P.send('select pg_advisory_xact_lock(9202);')
  await P.blockedBy('lo-Q', 5000)
  Q.send(`do $$ begin perform pg_advisory_xact_lock(9201); exception when others then
            insert into public.mcdo_trigger_errors (uir_id, sqlstate) values (null, sqlstate); end $$;`)
  await settle(2500)
  Q.send('commit;'); P.send('commit;')
})

sc('T1', 'cycle', 'C1 saver vs approval trigger (ST share upgrade vs C(g))', async (c) => {
  const A = c.type('A', true); const B = c.type('B', false)
  const [u1, u2, u3] = c.uids(3)
  must(`${c.uir(u1, { type: A.t })} ${c.uir(u2, { type: A.t, status: 'pending' })} ${c.uir(u3, { type: B.t })} ${c.queued([u1, u3])}`)
  const H = c.sess('lo-H'); const P = c.sess('lo-P'); const Q = c.sess('lo-Q')
  H.send(`begin; ${SLOCK(u3)}`); await H.settle()
  P.send(`begin; ${SAVE(A)}`)
  await c.blocked(P, 'lo-H')
  Q.send(`begin; ${AS_SA()} update public.guard_uirs set review_status = 'approved' where id = '${u2}';`)
  await c.blockedIfRed(Q, 'lo-P')
  H.release()
  await settle(2500)
  P.send('commit;'); Q.send('commit;')
})

sc('T2', 'cycle', 'C2 finish vs saver (ST UPDATE vs multi-row ST share + S)', async (c) => {
  const A = c.type('A', true); const B = c.type('B', false)
  const [u1, u3] = c.uids(2); const a3 = u()
  must(`${c.uir(u1, { type: A.t })} ${c.uir(u3, { type: B.t })} ${c.queued([u1])} ${c.sending([u3])} ${c.attempt(a3, u3)}`)
  const P = c.sess('lo-P'); const Q = c.sess('lo-Q')
  Q.send(`begin; ${SLOCK(u3)}`); await Q.settle()
  P.send(`begin; ${SAVE(A)}`)
  await c.blocked(P, 'lo-Q')
  Q.send(`select public.mcdo_send_finish_attempt('${a3}', 'sent', 200, '${c.rid()}');`)
  await settle(2500)
  P.send('commit;'); Q.send('commit;')
})

sc('T3', 'cycle', 'C3 grammar apply (G FOR UPDATE, then S) vs transition (S, then event G key-share)', async (c) => {
  const [u4] = c.uids(1)
  must(`${c.uir(u4, { type: 'plain' })} ${c.queued([u4])}`)
  const P = c.sess('lo-P'); const Q = c.sess('lo-Q')
  P.send(`begin; ${SLOCK(u4)}`); await P.settle()
  Q.send(`begin; select * from public.ai_grammar_apply_system('${u4}', '${u()}', '${W.saUser}', 1, '[{"check_id":"${u()}","final_text":"x"}]'::jsonb, 'fp');`)
  await c.blocked(Q, 'lo-P')
  P.send(`select public.mcdo_transition('${u4}', array['queued'], null, 'held', '{"hold_reasons":["held_type"]}'::jsonb, '${W.saUser}', 'sa', 'lo-test');`)
  await settle(2500)
  P.send('commit;'); Q.send('commit;')
})

sc('T4', 'cycle', 'C4 saver (C(x) held, wants S) vs decisions (S held, wants C(x) delete)', async (c) => {
  const A = c.type('A', true)
  const [u1, u2] = c.uids(2); const g = A.group()
  must(`${c.uir(u1, { type: A.t })} ${c.uir(u2, { type: A.t })} ${c.queued([u1, u2])} ${c.marker(g, 7)}`)
  const P = c.sess('lo-P'); const Q = c.sess('lo-Q')
  Q.send(`begin; ${SLOCK(u2)}`); await Q.settle()
  P.send(`begin; ${SAVE(A)}`)
  await c.blocked(P, 'lo-Q')
  Q.send(DECIDE(g, 7, u2))
  await c.blocked(Q, 'lo-P', 4000).catch(() => {})
  await settle(2500)
  P.send('commit;'); Q.send('commit;')
})

sc('T5', 'cycle', 'C7 reconcile (G FOR UPDATE, then S) vs claim (S, then event G key-share)', async (c) => {
  const [u5] = c.uids(1)
  must(`${c.uir(u5, { type: 'plain' })} ${c.queued([u5])}
        set session_replication_role = replica; update public.guard_uirs set review_status = 'pending' where id = '${u5}';`)
  const P = c.sess('lo-P'); const Q = c.sess('lo-Q')
  Q.send(`begin; ${SLOCK(u5)}`); await Q.settle()
  P.send('begin; select public.mcdo_reconcile();')
  await c.blocked(P, 'lo-Q')
  Q.send(`select uir_id from public.mcdo_send_claim('new', '${W.owner}', '${u()}');`)
  await settle(2500)
  P.send('commit;'); Q.send('commit;')
})

sc('T6', 'cycle', 'C5 chain-dirty marks of two moves taken in opposite order', async (c) => {
  const X = c.type('a', true); const Y = c.type('b', true)
  const [uX, uY] = c.uids(2)
  must(`${c.uir(uX, { type: X.t })} ${c.uir(uY, { type: Y.t })} ${c.queued([uX, uY])} ${c.marker(X.group(), 5)} ${c.marker(Y.group(), 6)}`)
  const P = c.sess('lo-P'); const Q = c.sess('lo-Q')
  Q.send(`begin; update public.mcdo_chain_dirty set dirtied_at = now() where chain_group = '${X.group()}';`); await Q.settle()
  P.send(`begin; update public.guard_uirs set incident_type = '${X.t}' where id = '${uY}';`)
  await c.blocked(P, 'lo-Q')
  Q.send(`update public.guard_uirs set incident_type = '${Y.t}' where id = '${uX}';`)
  await settle(2500)
  P.send('commit;'); Q.send('commit;')
})

sc('T7', 'cycle', 'C6 saver (S(u2) then S(u1)) vs ascending full invalidation (S(u1) then S(u2))', async (c) => {
  const A = c.type('A', true); const B = c.type('B', false)
  const [u1, u2] = c.uids(2)
  must(`${c.uir(u1, { type: B.t })} ${c.uir(u2, { type: A.t })} ${c.queued([u1, u2])}`)
  const P = c.sess('lo-P'); const Q = c.sess('lo-Q')
  Q.send(`begin; select 1 from public.guard_uirs where id = '${u1}' for share; ${SLOCK(u1)}`); await Q.settle()
  P.send(`begin; ${SAVE(A)}`)
  await c.blocked(P, 'lo-Q')
  Q.send(`select public.invalidate_mcdo_sends(null, null, null, 'sweep');`)
  await settle(2500)
  P.send('commit;'); Q.send('commit;')
})

sc('T8', 'cycle', 'C9 recover (ST held, then receipt R wait) vs finish (receipt R held, then ST)', async (c) => {
  const [ua, ub, uc] = c.uids(3); const [a1, a2, a3] = [u(), u(), u()]; const R0 = c.rid(); const R = c.rid()
  must(`${c.uir(ua, { type: 'plain' })} ${c.uir(ub, { type: 'plain' })} ${c.uir(uc, { type: 'plain' })} ${c.sending([ua, ub, uc])}
        ${c.attempt(a1, ua, { stale: true, response: R0 })}
        ${c.attempt(a2, ub, { stale: true, response: R })} ${c.attempt(a3, uc)}`)
  const H = c.sess('lo-H'); const P = c.sess('lo-P'); const Q = c.sess('lo-Q')
  H.send(`begin; select 1 from public.uir_mcdo_attempts where id = '${a2}' for update;`); await H.settle()
  P.send('begin; select public.mcdo_send_recover(60);')
  await c.blocked(P, 'lo-H')
  Q.send(`begin; select public.mcdo_send_finish_attempt('${a3}', 'sent', 200, '${R}');`)
  await c.blockedIfRed(Q, 'lo-P')   // the ST edge: Q waits for the settings row held by P (pre-fix); post-fix Q returns
  H.release()
  await settle(2500)
  P.send('commit;'); Q.send('commit;')
})

sc('T9', 'cycle', 'C10 claim (S, then event G key-share) vs user-path grammar apply (G FOR UPDATE, then trigger S) after a failed reopen', async (c) => {
  const [u6] = c.uids(1)
  must(`${c.uir(u6, { type: 'plain' })} ${c.queued([u6])}
        set session_replication_role = replica; update public.guard_uirs set review_status = 'pending' where id = '${u6}';`)
  const H = c.sess('lo-H'); const P = c.sess('lo-P')
  H.send(GLOCK(u6)); await H.settle()
  P.send(`begin; select uir_id from public.mcdo_send_claim('new', '${W.owner}', '${u()}');`)
  await c.blockedIfRed(P, 'lo-H')
  c.obs = { pBlocked: isWaitingOnLock('lo-P') }
  H.send(TEXTUPD(u6))
  await settle(2500)
  c.obs.hBlocked = isWaitingOnLock('lo-H')
  H.send('commit;'); P.send('commit;')
})

sc('T10', 'cycle', 'C8 reconcile pass 2 then pass 3 vs ascending decisions', async (c) => {
  const [u1, u2] = c.uids(2); const g = `lo-T10-${W.tag}`
  must(`${c.uir(u1, { type: 'plain' })} ${c.uir(u2, { type: 'plain' })} ${c.queued([u2])}
        update public.uir_mcdo_sends set state = 'not_eligible' where uir_id = '${u1}';
        set session_replication_role = replica; update public.guard_uirs set review_status = 'pending' where id = '${u2}';`)
  const P = c.sess('lo-P'); const Q = c.sess('lo-Q')
  Q.send(`begin; ${SLOCK(u1)}`); await Q.settle()
  P.send('begin; select public.mcdo_reconcile();')
  await c.blocked(P, 'lo-Q')
  // the u1 decision is a no-op (expected_state does not match), the u2 decision is real
  Q.send(`select public.mcdo_apply_chain_decisions('${g}', 5, '[{"uir_id":"${u1}","expected_state":"queued","expected_input_rev":1,"to_state":"held"},{"uir_id":"${u2}","expected_state":"queued","expected_input_rev":1,"to_state":"held","patch":{"hold_reasons":["held_type"]}}]'::jsonb);`)
  await settle(2500)
  P.send('commit;'); Q.send('commit;')
})

sc('T11', 'behaviour', 'P3 overlapping reconciles repair each unrepaired error row once (input_rev +1, not +2)', async (c) => {
  const has = q1(`select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'mcdo_trigger_errors' and column_name = 'repaired_at'`)
  if (has === '0') return { label: 'RED', detail: 'mcdo_trigger_errors.repaired_at does not exist yet: the #2008 repair is not built (red by construction; red proof by mutation after the migration)' }
  const [ua, ub] = c.uids(2)
  must(`${c.uir(ua, { type: 'plain' })} ${c.uir(ub, { type: 'plain' })} ${c.queued([ua, ub])}
        insert into public.mcdo_trigger_errors (uir_id, sqlstate) values ('${ua}', 'XX000'), ('${ub}', 'XX000');`)
  const H = c.sess('lo-H'); const R = c.sess('lo-R'); const R2 = c.sess('lo-Q')
  H.send(`begin; ${SLOCK(ua)}`); await H.settle()
  R.send('begin; select public.mcdo_reconcile();')
  await c.blocked(R, 'lo-H')
  R2.send('begin; select public.mcdo_reconcile();')   // skips ua (its G is held by R), repairs ub
  const r2 = await R2.settle()
  R2.send('commit;'); await R2.settle()
  H.release(); await settle(1500)
  R.send('commit;'); await R.settle()
  if (r2 !== 'done') return { endOk: false, detail: `the second reconcile did not finish ub (${r2})` }
  const revs = must(`select input_rev from public.uir_mcdo_sends where uir_id = '${ub}'`).trim()
  const stamped = q1(`select count(*) from public.mcdo_trigger_errors where uir_id in ('${ua}', '${ub}') and repaired_at is not null`)
  return { endOk: revs === '2' && stamped === '2', detail: `ub input_rev ${revs} (expected 2), error rows stamped ${stamped}/2` }
})

const T12 = (kind) => async (c) => {
  const [uA, uB] = c.uids(2); const aA = u(); const R = c.rid()
  let extra = ''
  if (kind === 'import') {
    const imp = u(); c.imports.push(imp)
    extra = `insert into public.mcdo_form_imports (id, filename) values ('${imp}', 'lo.xlsx');
             insert into public.mcdo_form_import_rows (import_id, response_id, store_number, agency) values ('${imp}', '${R}', '1', 'EWI');`
    c.importId = imp
  }
  must(`${c.uir(uA, { type: 'plain' })} ${c.uir(uB, { type: 'plain' })} ${c.sending([uA])} ${c.attempt(aA, uA)}
        update public.uir_mcdo_sends set state = 'uncertain', claim_id = null, lane = 'new', input_rev = 1, mapping_version = 1 where uir_id = '${uB}'; ${extra}`)
  const H = c.sess('lo-H'); const P = c.sess('lo-P'); const Q = c.sess('lo-Q')
  H.send('begin; select 1 from public.mcdo_form_settings where id for update;'); await H.settle()
  P.send(`begin; select public.mcdo_send_finish_attempt('${aA}', 'sent', 200, '${R}');`)
  await c.blocked(P, 'lo-H')
  Q.send(kind === 'import'
    ? `begin; select public.mcdo_import_apply_match('${uB}', 'uncertain', 1, '${R}', '${c.importId}', '${W.saUser}', 'import');`
    : `begin; select public.mcdo_resolve_uncertain_sent('${uB}', null, '${R}', '${W.saUser}', 'manual');`)
  await c.blocked(Q, 'lo-P')   // Q waits on P's uncommitted receipt R (transactionid)
  H.release()
  await settle(2500)
  P.send('commit;'); Q.send('commit;')
  await settle(500)
  c.q = Q
  c.endState = () => ({
    a: q1(`select state from public.uir_mcdo_sends where uir_id = '${uA}'`), b: q1(`select state from public.uir_mcdo_sends where uir_id = '${uB}'`),
    rcptB: q1(`select count(*) from public.mcdo_receipts where uir_id = '${uB}'`),
    evB: q1(`select count(*) from public.uir_mcdo_send_events where uir_id = '${uB}' and to_state = 'sent'`),
    refused: c.q.out.includes('response_in_use'),
  })
}
const T12verify = (c) => { const e = c.endState(); return { ok: e.a === 'sent' && e.b === 'uncertain' && e.rcptB === '0' && e.evB === '0' && e.refused, detail: `A ${e.a}, B ${e.b}, receipts for B ${e.rcptB}, events for B ${e.evB}, Q refused with response_in_use: ${e.refused}` } }
sc('T12', 'cycle', 'C11 finish vs manual resolution on the same response id (receipt vs S.response_id order)', T12('manual'), T12verify)
sc('T12b', 'cycle', 'C11 finish vs workbook import on the same response id', T12('import'), T12verify)

sc('T13', 'behaviour', 'claim batching: 26 locked leading rows / grammar txn on G+S / G-only / everything locked', async (c) => {
  const xs = c.uids(30)
  must(`${xs.map((x) => c.uir(x, { type: 'plain' })).join('\n')} ${c.queued(xs)}`)
  const CLAIM = `select 'C|' || count(*) || '|' || coalesce(min(uir_id::text), '') from public.mcdo_send_claim('new', '${W.owner}', '${u()}');`
  const out = []
  let bad = []
  for (const [sub, prefix] of [
    ['a', `begin; select 1 from public.uir_mcdo_sends where uir_id in (${L(xs.slice(0, 26))}) for update;`],
    ['b', `begin; select 1 from public.guard_uirs where id = '${xs[0]}' for update; ${SLOCK(xs[0])}`],
    ['c', GLOCK(xs[0])],
    ['d', `begin; select 1 from public.uir_mcdo_sends where uir_id in (${L(xs)}) for update;`],
  ]) {
    must(c.queued(xs))
    const H = c.sess(`lo-H`); const P = c.sess('lo-P')
    H.send(prefix); await H.settle()
    P.send(CLAIM)
    const s = await P.settle()
    if (sub === 'c' && RED) {
      const edge = await P.blockedBy('lo-H', 4000)
      out.push(`c: ${edge ? 'RED by observed edge: claim blocked by the G-only lock holder (the old claim S-locked the row, then waited on the event G key-share)' : 'claim was NOT blocked'}`)
      if (!edge) bad.push('c: no edge')
    } else if (sub === 'c') {
      out.push(`c: claim ${s}`); if (s === 'blocked') bad.push('c: blocked')
    }
    H.release(); await P.settle(); await settle(300)
    const got = P.lines('C')[0] ?? null
    const [cnt, got1] = (got ?? '').split('|')   // got = "<count>|<uir_id>"
    if (sub === 'a') { out.push(`a: ${got}`); if (cnt !== '1' || got1 !== xs[26]) bad.push('a: not row 27') }
    if (sub === 'b') { out.push(`b: ${got}`); if (cnt !== '1' || got1 !== xs[1]) bad.push('b: not the next row') }
    if (sub === 'd') { out.push(`d: ${got}`); if (cnt !== '0') bad.push('d: expected nothing') }
    await H.end(); await P.end()
  }
  c.sessions.length = 0
  return { endOk: bad.length === 0, detail: out.join(' ; ') + (bad.length ? ` ; BAD: ${bad.join(', ')}` : ''), label: bad.length === 0 && RED ? 'RED' : undefined }
})

const G_FIRST = (title, id, fn) => sc(id, 'cycle', title, async (c) => {
  const [u0] = c.uids(1); const att = u()
  must(`${c.uir(u0, { type: 'plain' })} ${c.queued([u0])}`)
  if (id === 'T15' || id === 'T17') must(`${c.sending([u0])} ${c.attempt(att, u0, { stale: id === 'T17' })}`)
  const H = c.sess('lo-H'); const P = c.sess('lo-P')
  c.att = att
  H.send(GLOCK(u0)); await H.settle()
  P.send(`begin; ${fn(u0, att)}`)
  await c.blocked(P, 'lo-H', 8000).catch((e) => { if (id === 'T17' && !RED) return; throw e })
  c.obs = { pBlocked: isWaitingOnLock('lo-P') }
  H.send(TEXTUPD(u0))
  await settle(2500)
  c.obs.hBlocked = isWaitingOnLock('lo-H')
  H.send('commit;'); P.send('commit;')
})
G_FIRST('C3 via R-e: transition takes S before G', 'T14', (x) => `select public.mcdo_transition('${x}', array['queued'], null, 'held', '{"hold_reasons":["held_type"]}'::jsonb, '${W.saUser}', 'sa', 'lo-test');`)
G_FIRST('C3 via R-e: finish takes S before G', 'T15', (x, a) => `select public.mcdo_send_finish_attempt('${a}', 'form_closed', 200, null);`)
G_FIRST('C3 via R-e: decisions takes S before G', 'T16', (x) => DECIDE(`lo-x-${W.tag}`, 5, x))
G_FIRST('C3 via R-e: recover takes S before G', 'T17', () => 'select public.mcdo_send_recover(60);')

sc('T18', 'cycle', 'C12 multi-row guard_uirs statement (row trigger, C held while the next S is wanted) vs decisions', async (c) => {
  const A = c.type('A', true); const g = A.group()
  const [ua, ub] = c.uids(2)
  must(`${c.uir(ua, { type: A.t })} ${c.uir(ub, { type: A.t })} ${c.queued([ua, ub])} ${c.marker(g, 7)}`)
  const P = c.sess('lo-P'); const Q = c.sess('lo-Q')
  Q.send(`begin; ${SLOCK(ub)}`); await Q.settle()
  P.send(`begin; ${AS_SA()} update public.guard_uirs set detachment_id = '${W.det2}' where id in ('${ua}', '${ub}');`)
  await c.blocked(P, 'lo-Q')
  Q.send(DECIDE(g, 7, ub))
  await settle(2500)
  P.send('commit;'); Q.send('commit;')
})

const C13 = (shape) => async (c) => {
  const A = c.type('A', true)
  const [u1, u2] = c.uids(2)
  const det = shape === 'resync' ? W.det3 : W.det
  // u2 is inserted first, so a heap scan reaches it before u1 (checked below)
  must(`${c.uir(u2, { type: A.t, det, store: shape === 'resync' ? null : undefined })} ${c.uir(u1, { type: A.t, det, store: shape === 'resync' ? null : undefined })} ${c.queued([u1, u2])}`)
  const scan = must(`set enable_indexscan = off; set enable_bitmapscan = off; select id from public.guard_uirs where id in ('${u1}', '${u2}');`).trim().split('\n')
  if (scan[0] !== u2) throw new Inconclusive(`SETUP: heap scan order is ${scan.join(',')}, expected u2 first`)
  const P = c.sess('lo-P'); const Q = c.sess('lo-Q')
  Q.send(`begin; select 1 from public.guard_uirs where id = '${u1}' for share;`); await Q.settle()
  if (shape === 'bulk' && !RED) {   // GREEN shape: the app's new sequence, one id per statement, ascending
    P.send(`begin; ${AS_SA()} update public.guard_uirs set detachment_id = '${W.det2}' where id = '${u1}';`)
    await P.settle()
    Q.send(SAVE(A)); Q.send('commit;'); await Q.settle()
    P.send(`update public.guard_uirs set detachment_id = '${W.det2}' where id = '${u2}'; commit;`); await P.settle()
    return
  }
  P.send(shape === 'resync'
    ? `begin; update public.detachments set client_id = '${W.client2}' where id = '${W.det3}';`
    : `begin; ${AS_SA()} update public.guard_uirs set detachment_id = '${W.det2}' where id in ('${u1}', '${u2}');`)
  await c.blocked(P, 'lo-Q')
  Q.send(SAVE(A))
  await settle(2500)
  P.send('commit;'); Q.send('commit;')
}
sc('T19a', 'cycle', 'C13 bulk statement (scan-order G locks) vs saver (ascending G share): old bulk shape', C13('bulk'))
sc('T19b', 'cycle', 'C13 detachment client_id resync trigger vs saver', C13('resync'))


// ---- PR B1 roving stores (20261228100200): C1 store row before post row, C2 the pick RPC owns the rows before it decides -----------------------------
// Each scenario has a GREEN flow (the real RPCs, the second one started only once the first is observed holding its locks) and a --red control: the same
// pair in the order the plan REJECTED (post row first, store row after), reproduced with plain statements, which must deadlock.
const ROVING_FIXTURE = (c) => {
  const S = u()
  must(`insert into public.mcdo_stores (id, store_code, store_name) values ('${S}', 'lo-R${c.id}-${W.tag}', 'lo store ${c.id}');
        insert into public.mcdo_detachment_recon (detachment_id, classification) values ('${W.det2}', 'roving')
          on conflict (detachment_id) do update set classification = 'roving';`)
  return S
}
const LINK = (S) => `select public.mcdo_link_store('${W.det2}', '${W.client}', '${S}', false);`
const SAVE_LINK = (S) => `select public.mcdo_save_store('${S}', '${W.client}', '{}', 'link', '${W.det2}', null);`
const ADD = (S) => `select public.mcdo_edit_roving_store('${W.det2}', '${W.client}', '${S}', true, null);`
// the rejected order: the post row first, then the store row; H is the writer that locks the store row first (link / save)
async function redInverted(c, S, postFirst) {
  const H = c.sess('lo-H'); const P = c.sess('lo-P')
  H.send(`begin; select 1 from public.mcdo_stores where id = '${S}' for update;`); await H.settle()
  P.send(`begin; ${postFirst} select 1 from public.mcdo_stores where id = '${S}' for share;`)
  await c.blocked(P, 'lo-H')
  H.send(`update public.detachments set store_code = 'x-${W.tag}' where id = '${W.det2}';`)
  await settle(2500)
  H.send('commit;'); P.send('commit;')
}
const NOKEY_POST = `select 1 from public.detachments where id = '${W.det2}' for no key update;`
const SHARE_POST = `select 1 from public.detachments where id = '${W.det2}' for share;`
const rovingPair = (id, title, writer, second, red, orderAddFirst) => sc(id, 'cycle', title, async (c) => {
  const S = ROVING_FIXTURE(c)
  if (RED) return redInverted(c, S, red)
  const P = c.sess('lo-P'); const Q = c.sess('lo-Q')
  const [first, later] = orderAddFirst ? [second(S), writer(S)] : [writer(S), second(S)]
  P.send(`begin; ${first}`); await P.settle()
  Q.send(`begin; ${later}`)
  await c.blocked(Q, 'lo-P')
  P.send('commit;'); await settle(1500)
  Q.send('commit;'); await settle(1000)
  c.endOut = Q.out
})
rovingPair('R1', 'C1 list add (first) vs Reconcile link of the same store and post', LINK, ADD, NOKEY_POST, true)
rovingPair('R1b', 'C1 Reconcile link (first) vs list add of the same store and post', LINK, ADD, NOKEY_POST, false)
rovingPair('R2', 'C1 list add (first) vs Stores-page save-link of the same store and post', SAVE_LINK, ADD, NOKEY_POST, true)
rovingPair('R2b', 'C1 Stores-page save-link (first) vs list add of the same store and post', SAVE_LINK, ADD, NOKEY_POST, false)
const PICK = (S, u1) => `select public.mcdo_set_uir_store('${u1}', null, '${S}', null);`
const pickScenario = (id, title, pickFirst) => sc(id, 'cycle', title, async (c) => {
  const S = ROVING_FIXTURE(c)
  const [u1] = c.uids(1)
  must(`insert into public.mcdo_roving_stores (detachment_id, mcdo_store_id) values ('${W.det2}', '${S}');
        ${c.uir(u1, { type: 'plain', det: W.det2, store: null })} ${c.queued([u1])}`)
  c.pickStore = S
  if (RED) return redInverted(c, S, SHARE_POST)
  const P = c.sess('lo-P'); const Q = c.sess('lo-Q')
  const [first, later] = pickFirst ? [PICK(S, u1), LINK(S)] : [LINK(S), PICK(S, u1)]
  P.send(`begin; ${first}`); await P.settle()
  Q.send(`begin; ${later}`)
  await c.blocked(Q, 'lo-P')
  P.send('commit;'); await settle(1500)
  Q.send('commit;'); await settle(1000)
})
pickScenario('R3', 'C2 pick RPC (first) vs Reconcile link of the same store and post', true)
pickScenario('R3b', 'C2 Reconcile link (first) vs pick RPC of the same store and post', false)

// C2: the pick RPC vs the dispatcher (begin_attempt: G share, then S FOR UPDATE). Red = the rejected order, the send row before the report row.
const BEGIN = (u1, claim) => `select public.mcdo_send_begin_attempt('${u1}', '${W.owner}', '${claim}', 1, '{}'::jsonb, 'ph', 'dh1', 1, 'sh1');`
const attempts = (x) => q1(`select count(*) from public.uir_mcdo_attempts where uir_id = '${x}' and phase = 'dispatching'`)
async function redSendFirst(c, u1, dispatcher) {
  const H = c.sess('lo-H'); const P = c.sess('lo-P')
  H.send(`begin; ${SLOCK(u1)}`); await H.settle()
  P.send(`begin; ${dispatcher}`)
  await c.blocked(P, 'lo-H')
  H.send(`select 1 from public.guard_uirs where id = '${u1}' for no key update;`)
  await settle(2500)
  H.send('commit;'); P.send('commit;')
}
const dispatcherScenario = (id, title, pickFirst) => sc(id, 'cycle', title, async (c) => {
  const S = ROVING_FIXTURE(c)
  const [u1] = c.uids(1)
  must(`insert into public.mcdo_roving_stores (detachment_id, mcdo_store_id) values ('${W.det2}', '${S}');
        ${c.uir(u1, { type: 'plain', det: W.det2, store: null })} ${c.queued([u1])} ${c.sending([u1])}`)
  const claim = q1(`select claim_id from public.uir_mcdo_sends where uir_id = '${u1}'`)
  c.pickStore = S
  if (RED) return redSendFirst(c, u1, BEGIN(u1, claim))
  const P = c.sess('lo-P'); const Q = c.sess('lo-Q')
  const [first, later] = pickFirst ? [PICK(S, u1), BEGIN(u1, claim)] : [BEGIN(u1, claim), PICK(S, u1)]
  P.send(`begin; ${first}`); await P.settle()
  Q.send(`begin; ${later}`)
  await c.blocked(Q, 'lo-P')
  P.send('commit;'); await settle(1500)
  Q.send('commit;'); await settle(1000)
  c.endOut = Q.out
})
dispatcherScenario('R4', 'C2 pick RPC (first) vs dispatcher begin_attempt on the same report', true)
dispatcherScenario('R4b', 'C2 dispatcher begin_attempt (first) vs pick RPC on the same report', false)

// C3: an approval racing a list add. The add waits out the in-flight approval (G FOR SHARE on every report of the post) so its invalidate re-decides the
// approved row with the new list. Red = the rejected order: the chain mark taken first, the report row after.
const approvalScenario = (id, title, approveFirst) => sc(id, 'cycle', title, async (c) => {
  const S = ROVING_FIXTURE(c)
  const A = c.type('A', true)
  const [u1] = c.uids(1)
  must(`${c.uir(u1, { type: A.t, det: W.det2, store: null, status: 'pending' })}
        set session_replication_role = replica; update public.guard_uirs set mcdo_store_id = '${S}' where id = '${u1}';`)
  c.grp = `store:${S}|blue|${A.t}`
  const APPROVE = `${AS_SA()} update public.guard_uirs set review_status = 'approved' where id = '${u1}';`
  if (RED) {
    must(c.marker(`${W.det2}|blue|${A.t}`, 5))
    const H = c.sess('lo-H'); const P = c.sess('lo-P')
    H.send(`begin; select 1 from public.mcdo_chain_dirty where chain_group = '${W.det2}|blue|${A.t}' for update;`); await H.settle()
    P.send(`begin; ${APPROVE}`)
    await c.blocked(P, 'lo-H')
    H.send(`select 1 from public.guard_uirs where id = '${u1}' for share;`)
    await settle(2500)
    H.send('commit;'); P.send('commit;')
    return
  }
  const P = c.sess('lo-P'); const Q = c.sess('lo-Q')
  const [first, later] = approveFirst ? [`begin; ${APPROVE}`, `begin; ${ADD(S)}`] : [`begin; ${ADD(S)}`, `begin; ${APPROVE}`]
  P.send(first); await P.settle()
  Q.send(later)
  await c.blocked(Q, 'lo-P')
  P.send('commit;'); await settle(1500)
  Q.send('commit;'); await settle(1000)
})
approvalScenario('R5', 'C3 approval (first) vs list add of the report\'s pick', true)
approvalScenario('R5b', 'C3 list add (first) vs approval of the report with that pick', false)

// F2 / F3 fixtures: a site (stores row) of the roving post det2 with reports that follow it (detachment_id null).
const siteFixture = (c, S) => {
  const X = u()
  must(`insert into public.stores (id, name, area, client_id, detachment_id) values ('${X}', 'lo R${c.id} site ${W.tag}', 'NCR', '${W.client}', '${W.det2}');`)
  c.site = X
  return X
}
// F2: the edit's G pre-lock covers EVERY report of the post, ascending (a picked-only pre-lock breaks ascending G order against the store client resync).
// Green: the edit's first G lock (u1) is held by the prefix, the resync waits on it, then the real RPC runs. Red = the picked-only order: u2 first, u1 after.
sc('R6', 'cycle', 'F2 list edit (G pre-lock of every report, ascending) vs the store client resync', async (c) => {
  const S = ROVING_FIXTURE(c)
  const X = siteFixture(c, S)
  const S2 = u()
  const A = c.type('A', true)
  const [u1, u2] = c.uids(2)
  must(`insert into public.mcdo_stores (id, store_code, store_name) values ('${S2}', 'lo-R${c.id}b-${W.tag}', 'lo store b');
        insert into public.mcdo_roving_stores (detachment_id, mcdo_store_id) values ('${W.det2}', '${S}');
        ${c.uir(u1, { type: A.t, det: null, store: X })} ${c.uir(u2, { type: A.t, det: null, store: X })} ${c.queued([u1, u2])}
        set session_replication_role = replica; update public.guard_uirs set mcdo_store_id = '${S}' where id = '${u2}';`)
  const RESYNC = `update public.stores set client_id = '${W.client2}' where id = '${X}';`
  const Q = c.sess('lo-Q'); const P = c.sess('lo-P')
  Q.send(`begin; select 1 from public.guard_uirs where id = '${RED ? u2 : u1}' for share;`); await Q.settle()
  P.send(`begin; ${RESYNC}`)
  await c.blocked(P, 'lo-Q')
  Q.send(RED ? `select 1 from public.guard_uirs where id = '${u1}' for share;` : `select public.mcdo_edit_roving_store('${W.det2}', '${W.client}', '${S2}', true, null);`)
  await settle(2500)
  Q.send('commit;'); await settle(1000)
  P.send('commit;')
})

// F3: a site moving between posts (stores_mcdo_post_move: G share on the site's reports, then the re-decision) vs the dispatcher on one of them.
const moveScenario = (id, title, dispatcherFirst) => sc(id, 'cycle', title, async (c) => {
  const S = ROVING_FIXTURE(c)
  const X = siteFixture(c, S)
  const [u1] = c.uids(1)
  must(`${c.uir(u1, { type: 'plain', det: null, store: X })} ${c.queued([u1])} ${c.sending([u1])}`)
  const claim = q1(`select claim_id from public.uir_mcdo_sends where uir_id = '${u1}'`)
  const MOVE = `update public.stores set detachment_id = '${W.det3}' where id = '${X}';`
  if (RED) return redSendFirst(c, u1, BEGIN(u1, claim))
  const P = c.sess('lo-P'); const Q = c.sess('lo-Q')
  const [first, later] = dispatcherFirst ? [BEGIN(u1, claim), MOVE] : [MOVE, BEGIN(u1, claim)]
  P.send(`begin; ${first}`); await P.settle()
  Q.send(`begin; ${later}`)
  await c.blocked(Q, 'lo-P')
  P.send('commit;'); await settle(1500)
  Q.send('commit;'); await settle(1000)
})
moveScenario('R7', 'F3 dispatcher begin_attempt (first) vs a site move of the report\'s site', true)
moveScenario('R7b', 'F3 site move (first) vs dispatcher begin_attempt on a report of that site', false)

// R8 (R4-B1): a Stores-page save that MOVES a store from post A to the roving post B vs a mapping save. Both posts have a report of the mapped type, and A's
// report id sorts first. The recon delete's trigger re-decides B (S of B) while the save's own invalidation covers A and B (S of A, S of B): taken one after
// the other that is S(B) then S(A), against the mapping save's S(A) then S(B). The save must take every S lock in one ascending pass BEFORE the delete.
// The prefix lock H holds S(B) so the save queues on it first (pre-fix after taking nothing, post-fix after S(A)); the mapping save then queues behind it.
// Red = the same pair with the pre-fix order spelled out in plain statements: S(B) first, then S(A).
sc('R8', 'cycle', 'C1 Stores-page save moving a store onto a roving post (S in ascending order) vs a mapping save', async (c) => {
  const A = c.type('A', true)
  const [u1, u2] = c.uids(2)   // ascending: u1 is the report of post A (det), u2 of the roving post B (det2)
  if (RED) {
    must(`${c.uir(u1, { type: A.t })} ${c.uir(u2, { type: A.t })} ${c.queued([u1, u2])}`)
    const P = c.sess('lo-P'); const Q = c.sess('lo-Q')
    Q.send(`begin; ${SLOCK(u2)}`); await Q.settle()
    P.send(`begin; ${SAVE(A)}`)
    await c.blocked(P, 'lo-Q')
    Q.send(SLOCK(u1))
    await settle(2500)
    P.send('commit;'); Q.send('commit;')
    return
  }
  const S = ROVING_FIXTURE(c)
  must(`update public.mcdo_stores set detachment_id = '${W.det}' where id = '${S}';
        ${c.uir(u1, { type: A.t, det: W.det, store: null })} ${c.uir(u2, { type: A.t, det: W.det2, store: null })} ${c.queued([u1, u2])}`)
  const H = c.sess('lo-H'); const P = c.sess('lo-P'); const Q = c.sess('lo-Q')
  H.send(`begin; ${SLOCK(u2)}`); await H.settle()
  Q.send(`begin; ${SAVE_LINK(S)}`)
  await c.blocked(Q, 'lo-H')
  P.send(`begin; ${SAVE(A)}`)
  await c.blocked(P, 'lo-Q')   // R8 tightened: the mapping save is named-blocked on the store save's LOWER send row BEFORE H is released (a helper that takes no S lock leaves it blocked on lo-H or not at all)
  H.release()
  await settle(2500)
  Q.send('commit;'); await settle(1500)
  P.send('commit;'); await settle(1000)
})

// ---- R9-R14: the store RPC lock order (20270116100200; #2529 #2549 #2550 #2551 #2552) --------------------------------------------
// Fixture helpers. Stores carry codes `lo-R<scenario><suffix>-<tag>` (the cleanup removes them). A post is one of W.det / W.det2 / W.det3 (the McDo client's).
const mkStore = (c, id, sfx, det = null) => {
  must(`insert into public.mcdo_stores (id, store_code, store_name, detachment_id) values ('${id}', 'lo-R${c.id}${sfx}-${W.tag}', 'lo store ${c.id}${sfx}', ${det ? `'${det}'` : 'null'});
        ${det ? `update public.detachments set store_code = 'lo-R${c.id}${sfx}-${W.tag}' where id = '${det}';` : ''}`)
  return `lo-R${c.id}${sfx}-${W.tag}`
}
const jsonOf = (sql) => JSON.parse(q1(sql))
const UNLINK_TOKEN = (det, S, token, prior) => `select public.mcdo_unlink_store('${det}', '${W.client}', '${S}', '${token}'::timestamptz, '${JSON.stringify(prior)}'::jsonb);`
const ctid = (S) => q1(`select ctid::text from public.mcdo_stores where id = '${S}'`)
// ctid '(page,tuple)' as a sortable number
const ctidNo = (S) => { const m = /\((\d+),(\d+)\)/.exec(ctid(S)); return Number(m[1]) * 100000 + Number(m[2]) }
// Inserts two stores so that the first is physically BEFORE the second in the heap (the page choice is up to the free-space map: retry until it holds).
const mkPairInOrder = (c, [id1, sfx1, det1], [id2, sfx2, det2]) => {
  for (let i = 0; i < 40; i++) {
    mkStore(c, id1, sfx1, det1); mkStore(c, id2, sfx2, det2)
    if (ctidNo(id1) < ctidNo(id2)) return
    must(`set session_replication_role = replica; delete from public.mcdo_stores where id in ('${id1}', '${id2}');`)
  }
  throw new Inconclusive('could not place the two stores in heap order')
}
const NOSCAN = `set enable_indexscan = off; set enable_bitmapscan = off;`   // forces the old DELETE's heap scan order (R13 / R14)

// R9 (#2529): post P lists B, post Q lists A. Link A onto P and B onto Q (the real tokens and prior_recon), then run BOTH compensating unlinks. The union loop locks
// {own store, listed stores} in ONE ascending order, so both queue on the lowest store (held by H) and then take turns: both answer ok, no 40P01.
// Red = the pre-fix order spelled out in plain statements: each unlink holds its own store FOR UPDATE, then key-shares the other's.
sc('R9', 'cycle', '#2529 two compensating unlinks of crossed pairs (own store, then the listed stores) in one ascending order', async (c) => {
  const [sa, sb] = ids(2)   // sa < sb
  const P = c.sess('lo-P'); const Q = c.sess('lo-Q')
  if (RED) {
    mkStore(c, sa, 'a'); mkStore(c, sb, 'b')
    P.send(`begin; select 1 from public.mcdo_stores where id = '${sa}' for update;`); Q.send(`begin; select 1 from public.mcdo_stores where id = '${sb}' for update;`)
    await P.settle(); await Q.settle()
    P.send(`select 1 from public.mcdo_stores where id = '${sb}' for key share;`)
    await c.blocked(P, 'lo-Q')
    Q.send(`select 1 from public.mcdo_stores where id = '${sa}' for key share;`)
    await settle(2500)
    P.send('commit;'); Q.send('commit;')
    return
  }
  mkStore(c, sa, 'a'); mkStore(c, sb, 'b')
  must(`insert into public.mcdo_detachment_recon (detachment_id, classification) values ('${W.det}', 'roving'), ('${W.det2}', 'roving') on conflict (detachment_id) do update set classification = 'roving';
        insert into public.mcdo_roving_stores (detachment_id, mcdo_store_id) values ('${W.det}', '${sb}'), ('${W.det2}', '${sa}');`)
  const lkA = jsonOf(`select public.mcdo_link_store('${W.det}', '${W.client}', '${sa}', false)::text`)
  const lkB = jsonOf(`select public.mcdo_link_store('${W.det2}', '${W.client}', '${sb}', false)::text`)
  if (lkA.status !== 'ok' || lkB.status !== 'ok') throw new Inconclusive(`fixture links failed: ${JSON.stringify([lkA.status, lkB.status])}`)
  c.x = { sa, sb }
  const H = c.sess('lo-H')
  H.send(`begin; select 1 from public.mcdo_stores where id = '${sa}' for update;`); await H.settle()
  // P asks first: it queues on H's lock of the lowest store (named-blocked on lo-H). Q then queues behind P's pending request for the same row (named-blocked on lo-P, itself waiting on lo-H).
  P.send(`begin; ${UNLINK_TOKEN(W.det, sa, lkA.link_token, lkA.prior_recon)}`)
  await c.blocked(P, 'lo-H')
  Q.send(`begin; ${UNLINK_TOKEN(W.det2, sb, lkB.link_token, lkB.prior_recon)}`)
  await c.blocked(Q, 'lo-P')
  H.release()
  await settle(1500)
  P.send('commit;'); Q.send('commit;')
  await settle(1500)
})

// R10 (#2552): posts B < P. Store S is on P. H holds D(P). The save (S onto B) locks D(B) and waits for D(P) (named-blocked on H, holding D(B)); the link (S2 onto B) is
// named-blocked on the save's D(B). Released: the save answers ok, the link answers detachment_taken naming S. Unmigrated: the link's store UPDATE put an index entry for B
// before it asked for D(B), the save's UPDATE then waits on that entry while the link waits on the save's D(B): 40P01.
sc('R10', 'cycle', '#2552 store save (S onto B) vs link (S2 onto B) while the save waits for its second post', async (c) => {
  const [pB, pP] = [W.det, W.det2].sort()
  const [S, S2] = ids(2)
  const codeS = mkStore(c, S, 's', pP); mkStore(c, S2, 't')
  c.x = { S, S2, pB, pP, codeS }
  const H = c.sess('lo-H'); const Q = c.sess('lo-Q'); const P = c.sess('lo-P')
  H.send(`begin; select 1 from public.detachments where id = '${pP}' for no key update;`); await H.settle()
  Q.send(`begin; select public.mcdo_save_store('${S}', '${W.client}', '{}', 'link', '${pB}', null);`)
  await c.blocked(Q, 'lo-H')
  P.send(`begin; select public.mcdo_link_store('${pB}', '${W.client}', '${S2}', false);`)
  await c.blocked(P, 'lo-Q')
  H.release()
  await settle(2000)
  Q.send('commit;'); await settle(1500)
  P.send('commit;'); await settle(1500)
})

// R11 (F3, save): the target B is FREE (an occupied target answers detachment_taken before the post re-check). H reassigns B to another client (uncommitted); the save (link to B)
// is named-blocked on H at the post lock; H commits: the save answers not_mcdo and writes nothing. Unmigrated: it links the store (wrong end state = RED).
sc('R11', 'behaviour', '#2552 F3 save: the target post was reassigned to another client while the save waited', async (c) => {
  const S = u()
  mkStore(c, S, 's')
  must(`insert into public.mcdo_detachment_recon (detachment_id, classification) values ('${W.det3}', 'non_store') on conflict (detachment_id) do update set classification = 'non_store';`)
  if (q1(`select count(*) from public.mcdo_stores where detachment_id = '${W.det3}'`) !== '0') throw new Inconclusive('precondition: the target post is not free')
  const H = c.sess('lo-H'); const Q = c.sess('lo-Q')
  H.send(`begin; update public.detachments set client_id = '${W.client2}' where id = '${W.det3}';`); await H.settle()
  Q.send(`begin; select public.mcdo_save_store('${S}', '${W.client}', '{}', 'link', '${W.det3}', null);`)
  await c.blocked(Q, 'lo-H')
  H.release()
  await settle(2000)
  Q.send('commit;'); await settle(1500)
  const e = chk(['answer not_mcdo', Q.out.includes('"status": "not_mcdo"'), 'true'], ['store linked', q1(`select detachment_id is not null from public.mcdo_stores where id = '${S}'`), 'f'],
    ['post code', q1(`select coalesce(store_code, '-') from public.detachments where id = '${W.det3}'`), '-'], ['recon rows', q1(`select count(*) from public.mcdo_detachment_recon where detachment_id = '${W.det3}'`), '1'])
  return { endOk: e.ok, detail: e.detail, label: RED && !e.ok ? 'RED' : undefined }
})

// R12 (F3, unlink): the same reassignment held by H; the token-mode unlink (with p_restore_recon) of the pair is named-blocked on H; H commits: not_mcdo, the link, the
// post's code and the recon state untouched. Unmigrated: it unlinks and restores the recon row (wrong end state = RED).
sc('R12', 'behaviour', '#2552 F3 unlink: the post was reassigned to another client while the undo waited', async (c) => {
  const S = u()
  mkStore(c, S, 's')
  must(`insert into public.mcdo_detachment_recon (detachment_id, classification) values ('${W.det3}', 'non_store') on conflict (detachment_id) do update set classification = 'non_store';`)
  const lk = jsonOf(`select public.mcdo_link_store('${W.det3}', '${W.client}', '${S}', false)::text`)
  if (lk.status !== 'ok' || lk.prior_recon === null) throw new Inconclusive(`fixture link failed: ${JSON.stringify(lk)}`)
  const H = c.sess('lo-H'); const Q = c.sess('lo-Q')
  H.send(`begin; update public.detachments set client_id = '${W.client2}' where id = '${W.det3}';`); await H.settle()
  Q.send(`begin; ${UNLINK_TOKEN(W.det3, S, lk.link_token, lk.prior_recon)}`)
  await c.blocked(Q, 'lo-H')
  H.release()
  await settle(2000)
  Q.send('commit;'); await settle(1500)
  const e = chk(['answer not_mcdo', Q.out.includes('"status": "not_mcdo"'), 'true'], ['still linked', q1(`select detachment_id = '${W.det3}' from public.mcdo_stores where id = '${S}'`), 't'],
    ['post code', q1(`select coalesce(store_code, '-') from public.detachments where id = '${W.det3}'`), `lo-R${c.id}s-${W.tag}`], ['recon rows', q1(`select count(*) from public.mcdo_detachment_recon where detachment_id = '${W.det3}'`), '0'])
  return { endOk: e.ok, detail: e.detail, label: RED && !e.ok ? 'RED' : undefined }
})

// R13 (F4): A < B, B is physically BEFORE A in the heap and the delete session scans with no index, so the unmigrated DELETE locks B first. H holds A FOR UPDATE; mcdo_delete_stores
// (array[A, B]) is named-blocked on H; then an AUTOCOMMIT probe (own statement, its lock gone at once) `select ... where id = B for update nowait` must succeed: migrated, the delete holds
// nothing while it waits for A (ascending). Unmigrated it holds B: 55P03 = RED. Released: the delete returns 2.
sc('R13', 'behaviour', '#2552 F4 import undo: mcdo_delete_stores locks its stores in ascending id order', async (c) => {
  const [A, B] = ids(2)
  mkPairInOrder(c, [B, 'b', null], [A, 'a', null])   // B first: its heap position precedes A's
  const H = c.sess('lo-H'); const Q = c.sess('lo-Q')
  H.send(`begin; select 1 from public.mcdo_stores where id = '${A}' for update;`); await H.settle()
  Q.send(`${NOSCAN} select 'DEL|' || public.mcdo_delete_stores(array['${A}', '${B}']::uuid[]);`)
  await c.blocked(Q, 'lo-H')
  const probe = run(`select 1 from public.mcdo_stores where id = '${B}' for update nowait;`)
  H.release()
  await settle(2500)
  const left = q1(`select count(*) from public.mcdo_stores where id in ('${A}', '${B}')`)
  const e = chk(['probe on B (autocommit, nowait)', probe.code === 0 ? 'ok' : `failed: ${probe.err.trim().split('\n')[0]}`, 'ok'], ['delete returned', Q.lines('DEL').join(','), '2'], ['stores left', left, '0'])
  return { endOk: e.ok, detail: e.detail, label: RED && !e.ok ? 'RED' : undefined }
})

// R14 (P1): stores X < Y; X is on post Q, Y on post P with Q > P (store order and post order disagree). H takes runbook step (c)'s post lock shape (ascending) and holds P.
// mcdo_delete_stores(array[X, Y]) is named-blocked on H. THEN, while it waits, H asks for D(Q): migrated, the delete pre-locked its posts ascending and holds no Q while it waits
// for P, so H gets Q at once; H commits and the delete returns 2 with both codes cleared. Unmigrated (scan order forced): X's delete trigger already took Q, the delete waits on
// P, and H's request closes the cycle: 40P01. Without H's D(Q) request there is no cycle, so that step is the point of the scenario.
sc('R14', 'cycle', '#2552 P1 import undo: the delete trigger takes the linked posts in scan order, not id order', async (c) => {
  const [X, Y] = ids(2)
  const [pLo, pHi] = [W.det, W.det2].sort()   // P = pLo, Q = pHi
  mkPairInOrder(c, [X, 'x', pHi], [Y, 'y', pLo])   // X first in the heap
  c.x = { X, Y, pLo, pHi }
  const H = c.sess('lo-H'); const Q = c.sess('lo-Q')
  H.send(`begin; select 1 from public.detachments where id = '${pLo}' for no key update;`); await H.settle()
  Q.send(`${NOSCAN} select 'DEL|' || public.mcdo_delete_stores(array['${X}', '${Y}']::uuid[]);`)
  await c.blocked(Q, 'lo-H')
  H.send(`select 'GOT-Q' from public.detachments where id = '${pHi}' for no key update;`)
  const hq = await H.settle(4000)
  if (!RED && (hq !== 'done' || !H.out.includes('GOT-Q'))) throw new Inconclusive(`H's request for D(Q) did not return at once (${hq}): the delete holds Q while it waits for P`)
  H.release()
  await settle(2500)
})

// ---- I1-I5: the import commit function and its Undo (20270120110000; #2866; plan 2026-12-04-mcdo-import-split, PR B1) -------------------------------
// mcdo_import_commit takes ONE advisory lock first, then the import row, then the written stores ascending (FOR NO KEY UPDATE), then their posts ascending. The calls below read the
// whole store list and the newest committed import in the SAME statement that calls the function (so a call blocked on the advisory lock carries the list it read BEFORE the holder
// committed, which is exactly how the app's stale plan arrives). Fixture stores are `lo-R<id>…-<tag>` (the cleanup removes them); the import rows are removed by id.
const SNAP_KEYS = ['id', 'store_code', 'store_name', 'region', 'pc', 'om_name', 'om_phone', 'om_email', 'oc_name', 'oc_phone', 'oc_email', 'rgm_name', 'rgm_contact', 'rgm_email',
  'manually_edited', 'closed_at', 'source_quarter', 'last_imported_at', 'updated_at', 'detachment_id', 'edited_at']
const SNAP = `(select coalesce(jsonb_agg((select jsonb_object_agg(e.k, e.v) from jsonb_each(to_jsonb(s)) e(k, v) where e.k = any(array[${SNAP_KEYS.map((k) => `'${k}'`).join(',')}])) order by s.id), '[]'::jsonb) from public.mcdo_stores s)`
const NEWEST = `(select id from public.mcdo_store_imports where status = 'committed' order by committed_at desc nulls last, id desc limit 1)`
const mkImport = (c) => {
  const id = u(); c.storeImports.push(id)
  must(`insert into public.mcdo_store_imports (id, source_quarter, status, parsed_payload) values ('${id}', '2026Q4', 'preview', '[]'::jsonb);`)
  return id
}
const insEl = (id, code, name) => ({ id, store_code: code, store_name: name, region: 'NCR', pc: 'PC1', om_name: 'OM', om_phone: null, om_email: null, oc_name: null, oc_phone: null, oc_email: null,
  rgm_name: null, rgm_contact: null, rgm_email: null, source_quarter: '2026Q4', last_imported_at: '2026-12-04T01:02:03.123456+00:00' })
// the actor (an active admin-tier fixture profile) and a well-formed, empty ImportNoticesV1 the 12-argument function (20270122110200) requires
const COMMIT_AUDIT = `'{"actor_email":"lo@lock.invalid","actor_role":"admin"}'::jsonb`
const COMMIT_NOTICES = `'{"v":1,"quarter":"2026Q4","contact":[],"closed":[],"droppedColumns":[],"layoutSuspect":[]}'::jsonb`
const jq = (x) => `'${JSON.stringify(x).replace(/'/g, "''")}'::jsonb`
const COMMIT = (imp, ins = [], writes = []) =>
  `select public.mcdo_import_commit('${imp}', '${u()}', 0, ${NEWEST}, ${SNAP}, ${jq(ins)}, ${jq(writes)}, '{}'::jsonb, '{}'::jsonb, '${W.saUser}', ${COMMIT_AUDIT}, ${COMMIT_NOTICES});`
const importStatus = (out) => (/"status": "([a-z_]+)"/.exec(out) ?? [])[1] ?? 'none'
const storeCount = (...xs) => q1(`select count(*) from public.mcdo_stores where id in (${L(xs)})`)

// I1 (a): double confirm of ONE import. Session 1 commits and stays open; session 2 (another attempt, same import) waits on the advisory lock, then answers not_preview.
if (!RED) sc('I1', 'behaviour', 'import commit (a): a second confirm of the same import waits for the first, then answers not_preview', async (c) => {
  const imp = mkImport(c); const n1 = u()
  const P = c.sess('lo-P'); const Q = c.sess('lo-Q')
  P.send(`begin; ${COMMIT(imp, [insEl(n1, `lo-RI1n-${W.tag}`, 'lo store I1n')])}`); await P.settle()
  Q.send(COMMIT(imp, [insEl(u(), `lo-RI1m-${W.tag}`, 'lo store I1m')]))
  await c.blocked(Q, 'lo-P')
  P.release(); await settle(2500)
  const e = chk(['first', importStatus(P.out), 'committed'], ['second', importStatus(Q.out), 'not_preview'], ['first insert', storeCount(n1), '1'],
    ['rows named I1', q1(`select count(*) from public.mcdo_stores where store_code like 'lo-RI1_-${W.tag}'`), '1'])
  return { endOk: e.ok, detail: e.detail }
})

// I2 (a2): two DIFFERENT imports with disjoint writes. Session 2 waits for session 1, then its list (read before session 1 committed) is stale.
if (!RED) sc('I2', 'behaviour', 'import commit (a2): a second import planned before the first committed answers stale, nothing of it written', async (c) => {
  const x = mkImport(c); const y = mkImport(c); const n1 = u(); const n2 = u()
  const P = c.sess('lo-P'); const Q = c.sess('lo-Q')
  P.send(`begin; ${COMMIT(x, [insEl(n1, `lo-RI2a-${W.tag}`, 'lo store I2a')])}`); await P.settle()
  Q.send(COMMIT(y, [insEl(n2, `lo-RI2b-${W.tag}`, 'lo store I2b')]))
  await c.blocked(Q, 'lo-P')
  P.release(); await settle(2500)
  const e = chk(['first', importStatus(P.out), 'committed'], ['second', importStatus(Q.out), 'stale'], ['first insert', storeCount(n1), '1'], ['second insert', storeCount(n2), '0'],
    ['second import', q1(`select status from public.mcdo_store_imports where id = '${y}'`), 'preview'])
  return { endOk: e.ok, detail: e.detail }
})

// I3 (b): ascending store order (R13 setup). A < B, B physically BEFORE A, the committing session scans with no index. H holds A FOR UPDATE; the commit is named-blocked on H; an
// AUTOCOMMIT probe `for update nowait` on B must succeed: the commit holds nothing while it waits for A. Red = the old unordered `update … where id = any(…)` holds B (55P03).
sc('I3', 'behaviour', 'import commit (b): the written stores are locked in ascending id order (the commit holds no higher store while it waits for a lower one)', async (c) => {
  const [A, B] = ids(2)
  mkPairInOrder(c, [B, 'b', null], [A, 'a', null])
  const imp = mkImport(c)
  const H = c.sess('lo-H'); const Q = c.sess('lo-Q')
  H.send(`begin; select 1 from public.mcdo_stores where id = '${A}' for update;`); await H.settle()
  Q.send(RED
    ? `${NOSCAN} update public.mcdo_stores set om_name = 'I3' where id = any(array['${A}', '${B}']::uuid[]);`
    : `${NOSCAN} ${COMMIT(imp, [], [{ id: A, set: { om_name: 'I3' } }, { id: B, set: { om_name: 'I3' } }])}`)
  await c.blocked(Q, 'lo-H')
  const probe = run(`select 1 from public.mcdo_stores where id = '${B}' for update nowait;`)
  H.release(); await settle(2500)
  const e = chk(['probe on B (autocommit, nowait)', probe.code === 0 ? 'ok' : `failed: ${probe.err.trim().split('\n')[0]}`, 'ok'],
    ['both written', q1(`select count(*) from public.mcdo_stores where id in ('${A}', '${B}') and om_name = 'I3'`), '2'],
    ...(RED ? [] : [['commit answer', importStatus(Q.out), 'committed']]))
  return { endOk: e.ok, detail: e.detail, label: RED && !e.ok ? 'RED' : undefined }
})

// I4 (c) #2866: a link save and an import commit over the same two stores, started in opposite orders. B holds post D, A is free; H holds B. The save (edit A, link to D: locks A then B in
// one ascending loop) takes A and waits for B; the commit (writes A and B) is named-blocked on the save. H releases: the save answers detachment_taken, the commit then finishes. No 40P01.
if (!RED) sc('I4', 'behaviour', 'import commit (c) #2866: a store link save and a commit over the same two stores both finish, no deadlock', async (c) => {
  const [A, B] = ids(2)
  mkStore(c, A, 'a', null); mkStore(c, B, 'b', W.det)
  const imp = mkImport(c)
  const H = c.sess('lo-H'); const P = c.sess('lo-P'); const Q = c.sess('lo-Q')
  H.send(`begin; select 1 from public.mcdo_stores where id = '${B}' for update;`); await H.settle()
  P.send(`begin; select public.mcdo_save_store('${A}', '${W.client}', '{}'::jsonb, 'link', '${W.det}', '${W.saUser}');`)
  await c.blocked(P, 'lo-H')
  Q.send(COMMIT(imp, [], [{ id: A, set: { om_name: 'I4' } }, { id: B, set: { om_name: 'I4' } }]))
  await c.blocked(Q, 'lo-P')
  H.release(); await settle(1500)
  P.send('commit;'); await settle(2500)
  const e = chk(['save', (/"status": "([a-z_]+)"/.exec(P.out) ?? [])[1], 'detachment_taken'], ['commit', importStatus(Q.out), 'committed'],
    ['both written', q1(`select count(*) from public.mcdo_stores where id in ('${A}', '${B}') and om_name = 'I4'`), '2'])
  return { endOk: e.ok, detail: e.detail }
})

// I5 #3076 (20270120130000): the Undo of the PREVIOUS import takes the same advisory lock as the commit. Import X is committed (autocommit); session P commits Y and stays open; session Q's
// mcdo_import_revert(X) is named-blocked on P; P commits, Q then answers newer (Y is committed after X), and nothing of X was deleted or restored. Without the shared lock Q would read "X is the
// newest" before P committed and undo X underneath Y.
if (!RED) sc('I5', 'behaviour', 'import undo (#3076): an Undo of the previous import waits for an open commit, then answers newer', async (c) => {
  const x = mkImport(c); const y = mkImport(c); const n1 = u(); const n2 = u()
  must(COMMIT(x, [insEl(n1, `lo-RI5x-${W.tag}`, 'lo store I5x')]))
  const P = c.sess('lo-P'); const Q = c.sess('lo-Q')
  P.send(`begin; ${COMMIT(y, [insEl(n2, `lo-RI5y-${W.tag}`, 'lo store I5y')])}`); await P.settle()
  Q.send(`select public.mcdo_import_revert('${x}', null, gen_random_uuid(), '{}'::jsonb);`)
  await c.blocked(Q, 'lo-P')
  P.release(); await settle(2500)
  const e = chk(['commit', importStatus(P.out), 'committed'], ['undo', importStatus(Q.out), 'newer'], ['X still committed', q1(`select status from public.mcdo_store_imports where id = '${x}'`), 'committed'],
    ['X insert kept', storeCount(n1), '1'], ['Y insert', storeCount(n2), '1'])
  return { endOk: e.ok, detail: e.detail }
})

// ---- green end states (a scenario without a deadlock must also END where the plan says) ---------------------------------------------
const noErr = (c) => ['trigger errors', q1(`select count(*) from public.mcdo_trigger_errors where uir_id in (${c.uirs.length ? L(c.uirs) : `'${u()}'`})`), '0']
const VERIFY = {
  T1: (c) => { const [u1, u2, u3] = c.uirs; return chk(['u1', state(u1), 'received'], ['u2', state(u2), 'received'], ['u3', state(u3), 'queued'],
    ['u3 stamp', q1(`select mapping_version from public.uir_mcdo_sends where uir_id = '${u3}'`), '2'], ['MV', mv(), '2'], noErr(c)) },
  T2: (c) => { const [u1, u3] = c.uirs; return chk(['u1', state(u1), 'received'], ['u3', state(u3), 'sent'], ['MV', mv(), '2'], noErr(c)) },
  T3: (c) => chk(['u4', state(c.uirs[0]), 'held'], noErr(c)),
  T4: (c) => { const [u1, u2] = c.uirs; return chk(['u1', state(u1), 'received'], ['u2', state(u2), 'received'], ['marker', markerCount(grp(c, 'A')), '1'], ['MV', mv(), '2'], noErr(c)) },
  T5: (c) => chk(['u5', state(c.uirs[0]), 'not_eligible'], noErr(c)),
  T6: (c) => { const [uX, uY] = c.uirs; return chk(['uX', state(uX), 'received'], ['uY', state(uY), 'received'],
    ['uX type', q1(`select incident_type from public.guard_uirs where id = '${uX}'`), `lo-T6-b-${W.tag}`], ['uY type', q1(`select incident_type from public.guard_uirs where id = '${uY}'`), `lo-T6-a-${W.tag}`]) },
  T7: (c) => { const [u1, u2] = c.uirs; return chk(['u1', state(u1), 'received'], ['u2', state(u2), 'received'], ['MV', mv(), '2'], noErr(c)) },
  T8: (c) => { const [ua, ub, uc] = c.uirs; return chk(['ua', state(ua), 'sent'], ['ub', state(ub), 'uncertain'], ['uc', state(uc), 'sent'],
    ['ub code', q1(`select last_error_code from public.uir_mcdo_sends where uir_id = '${ub}'`), 'response_id_conflict'],
    ['counters', q1('select consecutive_failures || \'/\' || consecutive_uncertain || \'/\' || consecutive_presend from public.mcdo_form_settings'), '0/0/0']) },
  T9: (c) => { const P = c.sessions.find((x) => x.name === 'lo-P'); return chk(['u6', state(c.uirs[0]), 'not_eligible'], ['claim blocked', c.obs?.pBlocked, 'false'],
    ['H blocked', c.obs?.hBlocked, 'false'], ['claim returned nothing', !P.out.includes(c.uirs[0]), 'true']) },
  T10: (c) => { const [u1, u2] = c.uirs; return chk(['u1', state(u1), 'received'], ['u2', state(u2), 'not_eligible'], noErr(c)) },
  // H's text UPDATE lands first and re-classifies the queued row to received; P's transition (expected state queued) then finds it changed and returns false, with no event
  T14: (c) => chk(['u', state(c.uirs[0]), 'received'], ['P waited on G', c.obs?.pBlocked, 'true'], ['H blocked', c.obs?.hBlocked, 'false'], noErr(c)),
  T15: (c) => chk(['attempt', q1(`select phase from public.uir_mcdo_attempts where id = '${c.att}'`), 'replied'], ['u', state(c.uirs[0]), 'queued'],
    ['P waited on G', c.obs?.pBlocked, 'true'], ['H blocked', c.obs?.hBlocked, 'false'], noErr(c)),
  T16: (c) => chk(['u', state(c.uirs[0]), 'received'], ['event', q1(`select count(*) from public.uir_mcdo_send_events where uir_id = '${c.uirs[0]}' and source = 'classifier' and to_state = 'held'`), '0'],
    ['P waited on G', c.obs?.pBlocked, 'true'], ['H blocked', c.obs?.hBlocked, 'false'], noErr(c)),
  T17: (c) => chk(['attempt', q1(`select phase from public.uir_mcdo_attempts where id = '${c.att}'`), 'dispatching'], ['u', state(c.uirs[0]), 'sending'],
    ['recover blocked', c.obs?.pBlocked, 'false'], ['H blocked', c.obs?.hBlocked, 'false']),
  T18: (c) => { const [ua, ub] = c.uirs; return chk(['ua', state(ua), 'received'], ['ub', state(ub), 'received'], ['ua rev', rev(ua), '2'], ['ub rev', rev(ub), '2'],
    ['marker', markerCount(grp(c, 'A')), '1'], noErr(c)) },
  T19a: (c) => { if (RED) return { ok: true, detail: '' }; const [u1, u2] = c.uirs
    return chk(['u1 detachment', q1(`select detachment_id from public.guard_uirs where id = '${u1}'`), W.det2], ['u2 detachment', q1(`select detachment_id from public.guard_uirs where id = '${u2}'`), W.det2], ['MV', mv(), '2'], noErr(c)) },
  T19b: (c) => { const [u1, u2] = c.uirs; return chk(['u1', state(u1), 'not_eligible'], ['u2', state(u2), 'not_eligible'],
    ['u1 client', q1(`select client_id from public.guard_uirs where id = '${u1}'`), W.client2], ['MV', mv(), '2'], noErr(c)) },
}


const noRovingRows = () => q1(`select count(*) from public.mcdo_roving_stores where detachment_id = '${W.det2}'`)
const reconRows = () => q1(`select count(*) from public.mcdo_detachment_recon where detachment_id = '${W.det2}'`)
const linked = () => q1(`select count(*) from public.mcdo_stores where detachment_id = '${W.det2}'`)
for (const id of ['R1', 'R2']) VERIFY[id] = (c) => chk(['linked', linked(), '1'], ['recon rows', reconRows(), '0'], ['list rows', noRovingRows(), '0'], noErr(c))
for (const id of ['R1b', 'R2b']) VERIFY[id] = (c) => chk(['linked', linked(), '1'], ['list rows', noRovingRows(), '0'], ['add answered not_roving', String(c.endOut ?? '').includes('not_roving'), 'true'], noErr(c))
for (const id of ['R3', 'R3b']) VERIFY[id] = (c) => chk(['linked', linked(), '1'], ['recon rows', reconRows(), '0'], ['list rows', noRovingRows(), '0'], noErr(c))
const pickOf = (x) => q1(`select coalesce(mcdo_store_id::text, 'none') from public.guard_uirs where id = '${x}'`)
VERIFY.R4 = (c) => { const [u1] = c.uirs; return chk(['pick', pickOf(u1), c.pickStore], ['state', state(u1), 'received'], ['input_rev', rev(u1), '2'], ['attempts', attempts(u1), '0'], noErr(c)) }
VERIFY.R4b = (c) => { const [u1] = c.uirs; return chk(['pick', pickOf(u1), 'none'], ['state', state(u1), 'sending'], ['attempts', attempts(u1), '1'],
  ['pick answered locked', String(c.endOut ?? '').includes('locked'), 'true'], noErr(c)) }
for (const id of ['R5', 'R5b']) VERIFY[id] = (c) => { const [u1] = c.uirs
  return chk(['state', state(u1), 'received'], ['chain', q1(`select chain_group from public.uir_mcdo_sends where uir_id = '${u1}'`), c.grp], ['list rows', noRovingRows(), '1'], noErr(c)) }
VERIFY.R8 = (c) => { if (RED) return { ok: true, detail: '' }; const [u1, u2] = c.uirs
  return chk(['linked', linked(), '1'], ['recon rows', reconRows(), '0'], ['u1', state(u1), 'received'], ['u2', state(u2), 'received'], ['MV', mv(), '2'], noErr(c)) }
VERIFY.R9 = (c) => { if (RED) return { ok: true, detail: '' }; const { sa, sb } = c.x; const P = c.sessions.find((x) => x.name === 'lo-P'); const Q = c.sessions.find((x) => x.name === 'lo-Q')
  return chk(['P unlink ok', P.out.includes('"status": "ok"'), 'true'], ['Q unlink ok', Q.out.includes('"status": "ok"'), 'true'],
    ['A unlinked', q1(`select detachment_id is null from public.mcdo_stores where id = '${sa}'`), 't'], ['B unlinked', q1(`select detachment_id is null from public.mcdo_stores where id = '${sb}'`), 't'],
    ['P roving with [B]', q1(`select (select classification from public.mcdo_detachment_recon where detachment_id = '${W.det}') || '/' || (select string_agg(mcdo_store_id::text, ',') from public.mcdo_roving_stores where detachment_id = '${W.det}')`), `roving/${sb}`],
    ['Q roving with [A]', q1(`select (select classification from public.mcdo_detachment_recon where detachment_id = '${W.det2}') || '/' || (select string_agg(mcdo_store_id::text, ',') from public.mcdo_roving_stores where detachment_id = '${W.det2}')`), `roving/${sa}`], noErr(c)) }
VERIFY.R10 = (c) => { if (RED) return { ok: true, detail: '' }; const { S, S2, pB, codeS } = c.x; const P = c.sessions.find((x) => x.name === 'lo-P'); const Q = c.sessions.find((x) => x.name === 'lo-Q')
  return chk(['save ok', Q.out.includes('"status": "ok"'), 'true'], ['link detachment_taken', P.out.includes('"status": "detachment_taken"'), 'true'], ['link names S', P.out.includes(`"taken_by_code": "${codeS}"`), 'true'],
    ['S on B', q1(`select detachment_id = '${pB}' from public.mcdo_stores where id = '${S}'`), 't'], ['S2 unlinked', q1(`select detachment_id is null from public.mcdo_stores where id = '${S2}'`), 't'],
    ['B code', q1(`select store_code from public.detachments where id = '${pB}'`), codeS], noErr(c)) }
VERIFY.R14 = (c) => { if (RED) return { ok: true, detail: '' }; const { pLo, pHi } = c.x; const Q = c.sessions.find((x) => x.name === 'lo-Q')
  return chk(['delete returned 2', Q.lines('DEL').join(','), '2'], ['P code cleared', q1(`select store_code is null from public.detachments where id = '${pLo}'`), 't'], ['Q code cleared', q1(`select store_code is null from public.detachments where id = '${pHi}'`), 't']) }
VERIFY.R6 = (c) => { const [u1, u2] = c.uirs
  return chk(['u1', state(u1), 'not_eligible'], ['u2', state(u2), 'not_eligible'], ['list rows', noRovingRows(), '2'], noErr(c)) }
VERIFY.R7 = (c) => { const [u1] = c.uirs
  return chk(['state', state(u1), 'sending'], ['attempts', attempts(u1), '1'], ['site post', q1(`select coalesce(detachment_id::text, 'null') from public.stores where id = '${c.site}'`), W.det3], noErr(c)) }
VERIFY.R7b = (c) => { const [u1] = c.uirs
  return chk(['state', state(u1), 'received'], ['attempts', attempts(u1), '0'], ['site post', q1(`select coalesce(detachment_id::text, 'null') from public.stores where id = '${c.site}'`), W.det3], noErr(c)) }

async function mutateT11() {
  const orig = `${must("select pg_get_functiondef('public.mcdo_reconcile()'::regprocedure)").trim()};`
  if (!orig.includes('if v_ids is null then')) throw new Error('mcdo_reconcile has no post-lock re-read to remove')
  must(orig.replace('if v_ids is null then', 'if false then'))
  try { await runScenario(scenarios.find((d) => d.id === 'T11')) } finally { must(orig) }
}

// ---- runner --------------------------------------------------------------------------------------------------------------------
const deadlocks = () => Number(q1(`select deadlocks from pg_stat_database where datname = current_database()`))
const results = []

async function runScenario(def) {
  const c = new Ctx(def.id)
  const errBase = Number(q1('select coalesce(max(id), 0) from public.mcdo_trigger_errors'))
  const dl0 = deadlocks()
  let r = {}
  let hung = false
  try {
    r = (await Promise.race([def.fn(c), sleep(120000).then(() => { hung = true; return {} })])) ?? {}
  } catch (e) {
    r = { error: e instanceof Error ? e.message : String(e), inconclusive: e instanceof Inconclusive }
  }
  await Promise.all(c.sessions.map((s) => s.end().catch(() => {})))
  terminateSessions()
  await sleep(2000)
  const stderr = c.sessions.flatMap((s) => s.errors().map((l) => `${s.name}: ${l}`))
  const err40 = stderr.filter((l) => /40P01|deadlock detected/i.test(l))
  const swallowed = Number(q1(`select count(*) from public.mcdo_trigger_errors where id > ${errBase} and sqlstate = '40P01'`))
  const newErrs = Number(q1(`select count(*) from public.mcdo_trigger_errors where id > ${errBase}`))
  const delta = deadlocks() - dl0
  const other = stderr.filter((l) => !/40P01|deadlock detected|current transaction is aborted/i.test(l))
  let ver = { ok: true, detail: '' }
  try { const vf = def.verify ?? VERIFY[def.id]; if (vf && !r.error) ver = vf(c) } catch (e) { ver = { ok: false, detail: `verify failed: ${e.message}` } }
  const cleanupErr = await c.cleanup()
  const deadlock = err40.length > 0 || swallowed > 0 || delta > 0
  const sig = `stderr40P01=${err40.length} swallowed40P01=${swallowed} deadlocksDelta=${delta} otherErrors=${other.length} newTriggerErrors=${newErrs}`
  let verdict; let detail = ''
  if (def.kind === 'control') {
    const want = def.id === 'T0' ? err40.length > 0 : (err40.length === 0 && swallowed > 0 && delta > 0)
    verdict = want ? 'PASS' : 'FAIL'
    detail = def.id === 'T0' ? 'stderr 40P01 expected' : 'stderr clean, error-row 40P01 and deadlock counter expected'
  } else if (def.kind === 'behaviour') {
    verdict = r.error ? 'INCONCLUSIVE' : (r.label ?? (r.endOk ? 'PASS' : 'FAIL')); detail = r.detail ?? ''
  } else if (hung) { verdict = 'INCONCLUSIVE'; detail = 'harness timeout (120 s)' }
  else if (r.error) { verdict = deadlock ? 'RED' : 'INCONCLUSIVE'; detail = `${r.error}${other.length ? ` [stderr: ${other.slice(0, 2).join(' | ')}]` : ''}` }
  else if (deadlock) { verdict = 'RED'; detail = err40[0] ?? (swallowed ? 'swallowed 40P01 in mcdo_trigger_errors' : 'pg_stat_database.deadlocks rose') }
  else if (other.length) { verdict = 'INCONCLUSIVE'; detail = other[0] }
  else if (!ver.ok) { verdict = 'INCONCLUSIVE'; detail = `wrong end state: ${ver.detail}` }
  else { verdict = 'PASS'; detail = ver.detail }
  if (c.notes.length && verdict !== 'PASS') detail += ` [edges: ${c.notes.join('; ')}]`
  if (cleanupErr) detail += ` [cleanup failed: ${cleanupErr}]`
  console.log(`${verdict.padEnd(12)} ${def.id.padEnd(5)} ${def.title}`)
  console.log(`             ${sig}${detail ? `\n             ${detail}` : ''}`)
  results.push({ id: def.id, kind: def.kind, verdict, detail })
}

let exitCode = 1
let cleanupDone = false
const finish = () => { if (cleanupDone) return null; cleanupDone = true; terminateSessions(); return teardown() }
for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 143]]) process.on(sig, () => { finish(); process.exit(code) })
try {
  await withLock('db-eaglewatch', async () => {
    const ping = run(`select to_regclass('public.uir_mcdo_sends') is not null;`)
    if (ping.code !== 0 || ping.out.trim() !== 't') throw new Error(`the test DB in ${CONTAINER} is not reachable or lacks the McDo migration (run: node scripts/verify.mjs --only db). ${ping.err.trim()}`)
    console.log(`lock-order: ${RED ? 'RED proof' : 'GREEN run'} on ${CONTAINER}, ${q1('select version()').split(',')[0]}`)
    try {
      setup()
      if (MUTATE_T11) await mutateT11()
      else for (const def of scenarios) if (ONLY.length === 0 || ONLY.includes(def.id)) await runScenario(def)
    } finally {
      const bad = finish()
      if (bad !== null) console.log(`note: teardown of synthetic rows failed (disposable DB; the next verify reset removes them): ${bad}`)
    }
  }, { waitMs: 30 * 60_000, pollMs: 1000 })
  const cyc = results.filter((x) => x.kind === 'cycle')
  console.log(`\nsummary: ${results.map((x) => `${x.id}=${x.verdict}`).join(' ')}`)
  const mutOk = MUTATE_T11 && results.length === 1 && results[0].verdict === 'FAIL' && /input_rev 3 /.test(results[0].detail)
  exitCode = MUTATE_T11 ? (mutOk ? 0 : 1) : results.length > 0 && (RED
    ? results.every((x) => (x.kind === 'control' ? x.verdict === 'PASS' : x.verdict === 'RED' || (x.id === 'T13' && x.verdict === 'RED')))
    : results.every((x) => x.verdict === 'PASS')) ? 0 : 1
  if (RED && cyc.some((x) => x.verdict === 'INCONCLUSIVE')) console.log('INCONCLUSIVE scenarios fail the run (never counted as red).')
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e))
}
console.log(MUTATE_T11 ? (exitCode === 0 ? 'lock-order: T11 MUTATION OK (input_rev +2 without the re-read)' : 'lock-order: T11 MUTATION FAILED') : RED ? (exitCode === 0 ? 'lock-order: RED-PROOF OK' : 'lock-order: RED-PROOF FAILED') : (exitCode === 0 ? 'lock-order: ALL PASS' : 'lock-order: FAIL'))
process.exit(exitCode)
