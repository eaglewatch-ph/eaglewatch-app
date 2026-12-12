#!/usr/bin/env node
// replay-ok: Disposable SQL rehearsal with synthetic rows on the dedicated pipeline DB, not a migration generator.
// scripts/mcdo-form/migration-rehearsal.mjs — rehearsals R1-R5 of the McDo lock-order migration and its rollback (plan
// docs/superpowers/plans/2026-11-15-mcdo-lock-order.md section 6.4, tasks 11-12). ALWAYS in the production call shape (the whole file as ONE
// simple-protocol Query, 20261207090000 probe on prod proved it); a bare `psql -f` is used only by R4 to prove that a split run aborts.
//
//   node scripts/mcdo-form/migration-rehearsal.mjs --only=R1,R4,R2red      (leaves the PRE schema or applies+rolls back; R2red commits a gate-less variant)
//   node scripts/mcdo-form/migration-rehearsal.mjs --only=R2,R3            (leaves the MIGRATED schema)
//   node scripts/mcdo-form/migration-rehearsal.mjs --only=R5               (needs the migrated schema; applies the rollback, diffs the function definitions)
//   node scripts/mcdo-form/migration-rehearsal.mjs --unmigrate             (rollback runbook + drop the remnants: back to the pre-migration schema)
//
// NOTE: manual only (nothing in CI or verify runs it) and it predates 20261216110000 (8-argument mcdo_save_type_mapping): run it on a stack that is
// BEFORE that migration, or the rollback runbook refuses to run (its 8-argument precondition) and the R5c diff differs by that saver.
// Pre-migration state for R1/R4/R2red is reached with the rollback runbook plus dropping what it deliberately leaves (new table, helper functions,
// statement triggers, the two gates, repaired_at): `unmigrate()`. Dedicated pipeline DB only, machine lock db-eaglewatch, synthetic UUIDs only.
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withLock } from '../pipeline/lib/locks.mjs'
import { Session, applyBarePsqlF, applyLikeApplyMigration, assertPipelineContainer, must, q1, run, sleep, terminateSessions } from './lib/psql-sessions.mjs'

assertPipelineContainer()
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const MIG = join(ROOT, 'supabase', 'migrations', '20261210100000_mcdo_lock_order.sql')
const RB = join(ROOT, 'docs', 'runbooks', '2026-12-10-mcdo-lock-order-rollback.sql')
const OUTDIR = join(ROOT, '.verify', 'lock-order')
const argv = process.argv.slice(2)
const ONLY = (argv.find((a) => a.startsWith('--only=')) ?? '').slice('--only='.length).split(',').filter(Boolean)
const u = () => randomUUID()

const isPost = () => q1(`select to_regclass('public.mcdo_mapping_state') is not null`) === 't'
const ver = () => Number(q1(isPost()
  ? 'select mapping_version from public.mcdo_mapping_state'
  : 'select mapping_version from public.mcdo_form_settings'))
const settingsVer = () => Number(q1('select mapping_version from public.mcdo_form_settings'))
const mvVer = () => Number(q1('select mapping_version from public.mcdo_mapping_state'))

const EXTRAS = `
  drop trigger if exists trg_mcdo_send_sync_ins on public.guard_uirs;
  drop trigger if exists trg_mcdo_send_sync_upd on public.guard_uirs;
  drop trigger if exists mcdo_settings_mapping_version_frozen on public.mcdo_form_settings;
  drop table if exists public.mcdo_mapping_state;
  drop function if exists public.mcdo_settings_mapping_version_frozen();
  drop function if exists public.mcdo_mapping_state_frozen();
  drop function if exists public.guard_uirs_mcdo_send_sync_ins();
  drop function if exists public.guard_uirs_mcdo_send_sync_upd();
  drop function if exists public.mcdo_sync_guard_rows(jsonb);
  drop function if exists public.mcdo_chain_dirty_queue(text[]);
  drop function if exists public.mcdo_chain_dirty_flush();
  drop index if exists public.mcdo_trigger_errors_unrepaired_idx;
  alter table public.mcdo_trigger_errors drop column if exists repaired_at;`
function unmigrate() {
  if (!isPost()) return
  const r = applyLikeApplyMigration(RB)
  if (r.code !== 0) throw new Error(`rollback runbook failed: ${r.err.trim()}`)
  must(EXTRAS)
}
const ensurePre = () => { unmigrate(); if (isPost()) throw new Error('could not reach the pre-migration schema') }

// ---- fixture ---------------------------------------------------------------------------------------------------------------------
async function fixture() {
  const f = { tag: u().slice(0, 8), user: u(), emp: u(), client: u(), det: u(), store: u(), uir: u() }
  f.type = `lo-rh-${f.tag}-A`
  const j = JSON.parse(q1(`select to_jsonb(s) from (select mcdo_client_id, mapping_version from public.mcdo_form_settings) s`))
  f.saved = { client: j.mcdo_client_id, settings: j.mapping_version, mv: isPost() ? mvVer() : null }
  must(`
    insert into auth.users (id, email, aud, role) values ('${f.user}', 'rh-${f.tag}@rehearsal.invalid', 'authenticated', 'authenticated');
    update public.profiles set roles = array['admin'], status = 'active' where id = '${f.user}';
    insert into public.clients (id, name) values ('${f.client}', 'rh-${f.tag}');
    insert into public.detachments (id, name, area, city, client_id, start_date) values ('${f.det}', 'rh ${f.tag}', 'NCR', 'Rehearsal City', '${f.client}', '2025-01-01');
    insert into public.stores (id, name, area, client_id, detachment_id) values ('${f.store}', 'rh ${f.tag}', 'NCR', '${f.client}', '${f.det}');
    insert into public.employees (id, employee_type, user_id) values ('${f.emp}', 'guard', '${f.user}');
    update public.mcdo_form_settings set mcdo_client_id = '${f.client}';`)
  f.mapId = q1(`insert into public.mcdo_type_mappings (our_colour, our_type, mcdo_type, ongoing, active) values ('blue', '${f.type}', 'M ${f.tag}', true, true) returning id`).split('\n')[0]
  must(`
    insert into public.guard_uirs (id, guard_id, submitted_by, store_id, detachment_id, review_status, incident_date, incident_type, risk_category, what_text)
    values ('${f.uir}', '${f.emp}', '${f.user}', '${f.store}', '${f.det}', 'approved', '2026-11-01 02:00+00', '${f.type}', 'blue', 'synthetic');
    update public.uir_mcdo_sends set lane = 'new', state = 'queued', ready_at = now() - interval '1 minute', mapping_version = ${ver()}, input_rev = 1, store_hash = 'sh1'
     where uir_id = '${f.uir}';`)
  f.v0 = ver()
  f.save = (type = f.type, id = null) => `select 'SAVED|' || public.mcdo_save_type_mapping(${id ?? f.mapId}, 'blue', '${type}', 'M2 ${f.tag}', true, true, '${f.user}');`
  f.saveNew = (suffix) => `select 'SAVED|' || public.mcdo_save_type_mapping(null, 'blue', 'lo-rh-${f.tag}-${suffix}', 'M3 ${f.tag}', true, true, '${f.user}');`
  f.newTypeRows = (suffix) => Number(q1(`select count(*) from public.mcdo_type_mappings where our_type = 'lo-rh-${f.tag}-${suffix}'`))
  return f
}
function cleanup(f) {
  const post = isPost()
  const r = run(`
    set session_replication_role = replica;
    delete from public.uir_mcdo_send_events where uir_id = '${f.uir}';
    delete from public.uir_mcdo_sends where uir_id = '${f.uir}';
    delete from public.mcdo_trigger_errors where uir_id = '${f.uir}';
    delete from public.guard_uirs where id = '${f.uir}';
    delete from public.mcdo_chain_dirty where chain_group like '${f.det}|%';
    delete from public.mcdo_type_mappings where our_type like 'lo-rh-${f.tag}-%';
    delete from public.employees where id = '${f.emp}';
    delete from public.stores where id = '${f.store}';
    delete from public.detachments where id = '${f.det}';
    update public.mcdo_form_settings set mcdo_client_id = ${f.saved.client ? `'${f.saved.client}'` : 'null'}, mapping_version = ${f.saved.settings};
    ${post && f.saved.mv !== null ? `update public.mcdo_mapping_state set mapping_version = ${f.saved.mv};` : ''}
    delete from public.clients where id = '${f.client}';
    delete from public.profiles where id = '${f.user}';
    delete from auth.users where id = '${f.user}';`)
  return r.code === 0 ? null : r.err.trim()
}

// ---- sessions --------------------------------------------------------------------------------------------------------------------
let sessions = []
const S = (name) => { const s = new Session(name); sessions.push(s); return s }
async function endAll() { await Promise.all(sessions.map((s) => s.end().catch(() => {}))); sessions = []; terminateSessions() }
async function finished(s, tries = 8) { for (let i = 0; i < tries; i++) { if ((await s.settle(5000)) === 'done') return true } return false }

const results = []
const report = (id, ok, detail) => { results.push({ id, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}  ${detail}`) }

async function scenario(id, fn, { needPre = false } = {}) {
  if (ONLY.length && !ONLY.includes(id)) return
  let f = null
  try {
    if (needPre) ensurePre()
    f = await fixture()
    await fn(f)
  } catch (e) {
    report(id, false, `error: ${e instanceof Error ? e.message : String(e)}`)
  } finally {
    await endAll()
    if (f) { const bad = cleanup(f); if (bad) console.log(`note: cleanup of ${id} failed: ${bad}`) }
  }
}

// R1: an OLD saver is in flight (held at its restamp) when the migration starts; the migration waits for it, then seeds from its result.
await withLockedRun(async () => {
  await scenario('R1', async (f) => {
    const H = S('lo-H'); const A = S('lo-A'); const B = S('lo-B')
    H.send(`begin; select 1 from public.uir_mcdo_sends where uir_id = '${f.uir}' for update;`); await H.settle()
    A.send(`begin; ${f.save()}`)
    const aWaits = await A.blockedBy('lo-H')
    B.applyMigration(MIG, { hold: true })
    const bWaits = await B.blockedBy('lo-A')
    H.release(); A.send('commit;')
    const done = await finished(B)
    B.send(`select 'R1|' || (select mapping_version from public.mcdo_mapping_state) || '|' || (select mapping_version from public.mcdo_form_settings);`)
    await B.settle()
    const [mv, st] = (B.lines('R1')[0] ?? '|').split('|').map(Number)
    B.send('rollback;'); await B.settle()
    const back = !isPost()
    report('R1', aWaits && bWaits && done && mv === st && st === f.v0 + 1 && B.errors().length === 0 && back,
      `old saver blocked by H: ${aWaits}; migration blocked by the saver: ${bWaits}; after commit MV ${mv} = settings ${st} = v+1 (${f.v0 + 1}); migration errors ${B.errors().length}; rolled back to pre: ${back}`)
  }, { needPre: true })

  // R4: a split run (bare psql -f) aborts at the held-lock assertion BEFORE any DDL.
  await scenario('R4', async () => {
    const r = applyBarePsqlF(MIG)
    const refused = r.code !== 0 && /not held/.test(r.err)
    const untouched = !isPost() && q1(`select count(*) from pg_proc where proname = 'mcdo_settings_mapping_version_frozen'`) === '0'
      && q1(`select count(*) from information_schema.columns where table_name = 'mcdo_trigger_errors' and column_name = 'repaired_at'`) === '0'
    report('R4', refused && untouched, `bare psql -f exit ${r.code}, refused at the held-lock assertion: ${refused}; schema untouched: ${untouched} (${r.err.trim().split('\n')[0]?.slice(0, 140)})`)
  }, { needPre: true })

  // R2: a saver queued BEHIND the migration. `withGate` false = control run against a migration WITHOUT the gate (what Codex described).
  const queuedBehind = (withGate) => async (f) => {
    let file = MIG
    if (!withGate) {
      let t = readFileSync(MIG, 'utf8')
      const a = t.indexOf('create trigger mcdo_settings_mapping_version_frozen')
      const b = t.indexOf('execute function public.mcdo_settings_mapping_version_frozen();', a)
      if (a < 0 || b < 0) throw new Error('gate trigger text not found')
      t = t.slice(0, a) + t.slice(b + 'execute function public.mcdo_settings_mapping_version_frozen();'.length)
      t = t.replace("v_problems := v_problems || 'the mapping_version freeze trigger is missing or disabled'::text;", 'null;')
      file = join(mkdtempSync(join(tmpdir(), 'lo-nogate-')), 'migration-without-gate.sql')
      writeFileSync(file, t)
    }
    const B = S('lo-B'); const C = S('lo-C')
    B.applyMigration(file, { hold: true })
    const bHeld = await finished(B)
    C.send(`begin; ${f.saveNew('C')}`)
    const cWaits = await C.blockedBy('lo-B')
    B.send('commit;'); await B.settle()
    await finished(C)
    const cErr = C.errors().join(' ')
    C.send(withGate ? 'rollback;' : 'commit;'); await C.settle()   // the control's save is meant to commit
    const rowsC = f.newTypeRows('C')
    if (withGate) {
      const failed = /frozen since 20261210100000/.test(cErr)
      report('R2', bHeld && cWaits && failed && rowsC === 0 && mvVer() === f.v0 && settingsVer() === f.v0,
        `migration held the lock: ${bHeld}; old-body saver queued behind it: ${cWaits}; it failed on the freeze trigger: ${failed}; its mapping row rolled back (${rowsC} rows); MV ${mvVer()} and settings ${settingsVer()} both unchanged (${f.v0})`)
      const D = S('lo-D')
      D.send(f.saveNew('D')); await D.settle()
      const okNew = D.lines('SAVED')[0] === String(f.v0 + 1)
      report('R2b', okNew && mvVer() === f.v0 + 1 && settingsVer() === f.v0, `a NEW-body save after the commit succeeds (returned ${D.lines('SAVED')[0]}): MV ${mvVer()} = v+1, settings still ${settingsVer()}`)
    } else {
      report('R2red', bHeld && cWaits && cErr === '' && rowsC === 1 && mvVer() === f.v0 && settingsVer() === f.v0 + 1,
        `control WITHOUT the gate: the queued old-body saver committed (mapping rows ${rowsC}, errors "${cErr}"); MV ${mvVer()} stayed behind settings ${settingsVer()} (the divergence the gate prevents)`)
    }
  }
  await scenario('R2red', queuedBehind(false), { needPre: true })
  await scenario('R2', queuedBehind(true), { needPre: true })

  // R3: a save started AFTER the commit never writes the frozen column (the freeze trigger never fires).
  await scenario('R3', async (f) => {
    const E = S('lo-E')
    E.send(f.save()); await E.settle()
    E.send(f.save()); await E.settle()
    report('R3', E.errors().length === 0 && settingsVer() === f.saved.settings && mvVer() === f.v0 + 2,
      `two saves after the commit: errors ${E.errors().length}, settings ${settingsVer()} untouched, MV ${mvVer()} = v+2 (${f.v0 + 2})`)
  })

  // R5: the rollback runbook, with a NEW-body saver queued behind it; then the old saver works; then every function equals the pre-migration dump.
  await scenario('R5', async (f) => {
    if (!isPost()) throw new Error('R5 needs the migrated schema (run R2,R3 first)')
    const B = S('lo-B'); const Q = S('lo-Q'); const N = S('lo-N')
    // R5n: a txn holding the settings row FOR SHARE (as ai_grammar_apply_system does) makes the rollback fail AT ONCE on its NOWAIT settings lock
    // (55P03), never wait while it holds the guard_uirs table lock; nothing is applied, and the runbook is re-runnable
    N.send('begin;'); N.send('select 1 from public.mcdo_form_settings for share;'); await N.settle()
    B.applyMigration(RB, { hold: true })
    const t0 = Date.now()
    while (!/could not obtain lock/.test(B.err) && Date.now() - t0 < 2500) await sleep(50)   // the 3 s lock_timeout would take longer: NOWAIT fails at once
    const nFailed = /could not obtain lock on row in relation "mcdo_form_settings"/.test(B.err)
    B.send('rollback;'); await B.settle()
    N.send('rollback;'); await N.settle()
    report('R5n', nFailed && q1("select count(*) from pg_trigger where tgname = 'mcdo_mapping_state_frozen'") === '0',
      `rollback with the settings row share-locked: failed fast (not waiting): ${nFailed}; the MV freeze trigger was not left behind`)
    B.applyMigration(RB, { hold: true })
    const bHeld = await finished(B)
    Q.send(`begin; ${f.saveNew('Q')}`)
    const qWaits = await Q.blockedBy('lo-B')
    B.send('commit;'); await B.settle()
    await finished(Q)
    const qErr = Q.errors().join(' ')
    Q.send('rollback;'); await Q.settle()
    const failed = /frozen by the lock-order rollback/.test(qErr)
    const ok1 = bHeld && qWaits && failed && f.newTypeRows('Q') === 0 && settingsVer() === mvVer()
    report('R5', ok1, `rollback held the lock: ${bHeld}; a new-body saver queued behind it: ${qWaits}; it failed on the MV freeze: ${failed}; its mapping row rolled back; settings ${settingsVer()} = MV ${mvVer()}`)
    const v1 = settingsVer()
    const O = S('lo-O')
    O.send(f.saveNew('O')); await O.settle()
    report('R5b', O.lines('SAVED')[0] === String(v1 + 1) && settingsVer() === v1 + 1 && O.errors().length === 0,
      `the OLD saver works after the rollback: returned ${O.lines('SAVED')[0]}, settings ${settingsVer()} (v+1), MV ${mvVer()} untouched, errors ${O.errors().length}`)
    // every replaced function equals the pre-migration dump
    const post = join(OUTDIR, 'post-rollback-defs.txt')
    const d = spawnSync('node', [join(ROOT, 'scripts', 'mcdo-form', 'dump-mcdo-functions.mjs'), post], { encoding: 'utf8' })
    if (d.status !== 0) throw new Error(`dump failed: ${d.stderr}`)
    const fn = (p) => readFileSync(p, 'utf8').split('\n--- trigger')[0].split('\n').slice(1).join('\n')
    writeFileSync(join(OUTDIR, 'pre-fn.tmp'), fn(join(OUTDIR, 'pre-migration-defs.txt')))
    writeFileSync(join(OUTDIR, 'post-fn.tmp'), fn(post))
    const df = spawnSync('diff', ['-u', join(OUTDIR, 'pre-fn.tmp'), join(OUTDIR, 'post-fn.tmp')], { encoding: 'utf8' })
    const identical = df.status === 0
    writeFileSync(join(OUTDIR, 'rollback-diff.txt'), identical
      ? 'pg_get_functiondef + proconfig + proacl of the 16 replaced functions after the rollback runbook: IDENTICAL to the pre-migration dump (.verify/lock-order/pre-migration-defs.txt)\n'
      : `DIFFERENT:\n${df.stdout}`)
    report('R5c', identical, identical ? 'all 16 replaced functions (definition, proconfig, proacl) equal the pre-migration dump' : `functiondef diff:\n${df.stdout.slice(0, 1500)}`)
  })

  if (argv.includes('--unmigrate')) { unmigrate(); console.log(`unmigrated: schema is ${isPost() ? 'STILL post' : 'pre-migration'}`) }
})

async function withLockedRun(fn) {
  await withLock('db-eaglewatch', fn, { waitMs: 30 * 60_000, pollMs: 1000 })
}
const bad = results.filter((r) => !r.ok)
console.log(`rehearsal: ${results.length ? (bad.length ? `FAILED (${bad.map((r) => r.id).join(', ')})` : 'ALL PASS') : 'nothing ran'}`)
await sleep(0)
process.exit(bad.length || !results.length ? 1 : 0)
