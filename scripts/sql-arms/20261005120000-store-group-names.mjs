// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// Arms for Migration A — store group names + gapless numbering.
// Spec: docs/superpowers/specs/2026-10-02-store-group-names-design.md
import fs from 'node:fs'
import { ids as I, id, fixture, seedNames, asUser, asAnon, asPostgres, N0, enable,
  expectGroups, expectNames, expectRelievers, expectLog, expectRuns, expectAdvisoryLock, expectNoAdvisoryLock,
  expectGapless } from '../lib/store-groups-sql-fixture.mjs'

const payload = fs.readFileSync('supabase/migrations/20261005120000_store_group_names_schema.sql', 'utf8')

const arms = [
  // ── Task 1: read side ──────────────────────────────────────────────
  { name: 'sa key: junction beats raw, two sa-type rows → smallest employee_id, raw is trimmed + lowercased, else unassigned',
    setup: `INSERT INTO public.detachment_supervisors (detachment_id, employee_id, position) VALUES
              ('${I.P2}', '${I.SA2}', 'Security Assistant'), ('${I.P11}', '${I.SA2}', 'Supervisor');
            UPDATE public.detachments SET sa_name_raw = 'Someone Else' WHERE id = '${I.P1}';`,
    check: `DO $t$ BEGIN
      IF public.store_group_sa_key('${I.P1}') <> '${I.SA1}' THEN RAISE EXCEPTION 'P1 junction must beat raw'; END IF;
      IF public.store_group_sa_key('${I.P2}') <> '${I.SA1}' THEN RAISE EXCEPTION 'P2 tie between two sa-type rows: smallest employee_id must win'; END IF;
      IF public.store_group_sa_key('${I.P8}') <> 'raw:dee lim' THEN RAISE EXCEPTION 'P8 raw key wrong'; END IF;
      IF public.store_group_sa_key('${I.P12}') <> 'raw:dee lim' THEN RAISE EXCEPTION 'P12 raw key must trim+lower'; END IF;
      IF public.store_group_sa_key('${I.P11}') <> 'unassigned' THEN RAISE EXCEPTION 'P11 non-SA position must be ignored'; END IF;
    END $t$;`, expect: 'pass' },
  { name: 'migration A is inert: no client enabled, no data changed',
    check: `DO $t$ BEGIN
      IF EXISTS (SELECT 1 FROM public.clients WHERE gapless_store_groups) THEN RAISE EXCEPTION 'a client is enabled'; END IF;
    END $t$;` + expectGroups({ P1: 3, P4: 5, P7: 8, P8: 12, P9: 4, P11: 14, M1: 2, O1: 7 }), expect: 'pass' },
  { name: 'load_store_groups: one snapshot of branches (with sa_key) and names, readable by an active SA',
    check: seedNames + asUser(I.SA1_USER) + `DO $t$ DECLARE r jsonb; BEGIN
      r := public.load_store_groups('${I.PS}');
      IF jsonb_array_length(r->'branches') <> 13 THEN RAISE EXCEPTION 'branches: %', jsonb_array_length(r->'branches'); END IF;
      IF jsonb_array_length(r->'names') <> 3 THEN RAISE EXCEPTION 'names: %', jsonb_array_length(r->'names'); END IF;
      IF NOT (r->'branches') @> '[{"id":"${I.P8}","store_group":12,"sa_key":"raw:dee lim","sa_name_raw":"Dee Lim"}]'::jsonb
        THEN RAISE EXCEPTION 'P8 row wrong: %', r->'branches'; END IF;
    END $t$;`, expect: 'pass' },
  { name: 'load_store_groups: anon cannot execute',
    check: asAnon + `SELECT public.load_store_groups('${I.PS}');`, expectError: 'permission denied for function load_store_groups' },
  { name: 'sa key (D6): a real sa-type SA beats a smaller-id supervisor listed as Security Assistant; a lone non-sa junction row still beats raw',
    setup: `INSERT INTO public.detachment_supervisors (detachment_id, employee_id, position) VALUES
              ('${I.P1}', '${I.SV1}', 'Security Assistant'), ('${I.P12}', '${I.SV1}', 'Security Assistant');`,
    check: `DO $t$ BEGIN
      IF public.store_group_sa_key('${I.P1}') <> '${I.SA1}' THEN RAISE EXCEPTION 'P1: sa-type SA1 must beat smaller-id SV1'; END IF;
      IF public.store_group_sa_key('${I.P12}') <> '${I.SV1}' THEN RAISE EXCEPTION 'P12: lone junction row must beat raw'; END IF;
    END $t$;`, expect: 'pass' },
  { name: 'store_group_label_for: number + name from one statement; unnamed, ungrouped and unknown branches',
    check: seedNames + asUser(I.SA1_USER) + `DO $t$ BEGIN
      IF public.store_group_label_for('${I.P1}') <> '{"store_group":3,"name":"Iloilo"}'::jsonb THEN RAISE EXCEPTION 'P1: %', public.store_group_label_for('${I.P1}'); END IF;
      IF public.store_group_label_for('${I.P4}') <> '{"store_group":5,"name":null}'::jsonb THEN RAISE EXCEPTION 'P4: %', public.store_group_label_for('${I.P4}'); END IF;
      IF public.store_group_label_for('${I.P10}') <> '{"store_group":null,"name":null}'::jsonb THEN RAISE EXCEPTION 'P10: %', public.store_group_label_for('${I.P10}'); END IF;
      IF public.store_group_label_for('${id(999)}') IS NOT NULL THEN RAISE EXCEPTION 'unknown branch must be NULL'; END IF;
    END $t$;`, expect: 'pass' },
  { name: 'store_group_label_for: anon cannot execute',
    check: asAnon + `SELECT public.store_group_label_for('${I.P1}');`, expectError: 'permission denied for function store_group_label_for' },
  { name: 'names: an active user reads them',
    check: seedNames + asUser(I.SA1_USER) + `DO $t$ BEGIN
      IF (SELECT count(*) FROM public.store_group_names) <> 3 THEN RAISE EXCEPTION 'SA should read 3 names'; END IF; END $t$;`,
    expect: 'pass' },
  { name: 'names: an inactive user reads nothing',
    check: seedNames + asUser(I.INACTIVE) + `DO $t$ BEGIN
      IF (SELECT count(*) FROM public.store_group_names) <> 0 THEN RAISE EXCEPTION 'inactive user read names'; END IF; END $t$;`,
    expect: 'pass' },
  { name: 'names: authenticated cannot write directly',
    check: asUser(I.ADMIN) + `INSERT INTO public.store_group_names (client_id, store_group, name) VALUES ('${I.PS}', 1, 'x');`,
    expectError: 'permission denied for table store_group_names' },
  { name: 'relievers: authenticated cannot write directly',
    check: asUser(I.ADMIN) + `INSERT INTO public.store_group_relievers (client_id, store_group, detachment_id) VALUES ('${I.PS}', 1, '${I.P1}');`,
    expectError: 'permission denied for table store_group_relievers' },
  { name: 'log: authenticated cannot write directly',
    check: asUser(I.ADMIN) + `INSERT INTO public.store_group_renumber_log (run_id, client_id, kind, trigger_source) VALUES (gen_random_uuid(), '${I.PS}', 'branch', 'x');`,
    expectError: 'permission denied for table store_group_renumber_log' },
  { name: 'names: blank and over-long names are rejected by the table itself',
    check: `DO $t$ DECLARE c text; BEGIN
      BEGIN
        INSERT INTO public.store_group_names (client_id, store_group, name) VALUES ('${I.PS}', 1, '   ');
        RAISE EXCEPTION 'blank name accepted';
      EXCEPTION WHEN check_violation THEN
        GET STACKED DIAGNOSTICS c = CONSTRAINT_NAME;
        IF c <> 'store_group_names_name_check' THEN RAISE EXCEPTION 'blank: wrong constraint %', c; END IF;
      END;
      BEGIN
        INSERT INTO public.store_group_names (client_id, store_group, name) VALUES ('${I.PS}', 1, repeat('x', 41));
        RAISE EXCEPTION '41-character name accepted';
      EXCEPTION WHEN check_violation THEN
        GET STACKED DIAGNOSTICS c = CONSTRAINT_NAME;
        IF c <> 'store_group_names_name_check' THEN RAISE EXCEPTION '41 chars: wrong constraint %', c; END IF;
      END;
      INSERT INTO public.store_group_names (client_id, store_group, name) VALUES ('${I.PS}', 2, repeat('x', 40));
      IF NOT EXISTS (SELECT 1 FROM public.store_group_names WHERE client_id = '${I.PS}' AND store_group = 2 AND char_length(name) = 40)
        THEN RAISE EXCEPTION '40-character name was not stored'; END IF;
    END $t$;`, expect: 'pass' },
  { name: 'log: a non-admin active user reads nothing',
    check: `INSERT INTO public.store_group_renumber_log (run_id, client_id, kind, trigger_source) VALUES (gen_random_uuid(), '${I.PS}', 'branch', 'seed');`
      + asUser(I.ADMIN) + `DO $t$ BEGIN
      IF (SELECT count(*) FROM public.store_group_renumber_log) <> 1 THEN RAISE EXCEPTION 'admin should read the log row'; END IF; END $t$;`
      + asUser(I.SA1_USER) + `DO $t$ BEGIN
      IF (SELECT count(*) FROM public.store_group_renumber_log) <> 0 THEN RAISE EXCEPTION 'non-admin SA read the log'; END IF; END $t$;`,
    expect: 'pass' },
  { name: 'relievers: an active user reads them',
    check: `INSERT INTO public.store_group_relievers (client_id, store_group, detachment_id) VALUES ('${I.PS}', 3, '${I.P1}');`
      + asUser(I.SA1_USER) + `DO $t$ BEGIN
      IF (SELECT count(*) FROM public.store_group_relievers) <> 1 THEN RAISE EXCEPTION 'SA should read 1 reliever'; END IF; END $t$;`,
    expect: 'pass' },
  { name: 'store_group_sa_key: anon cannot execute',
    check: asAnon + `SELECT public.store_group_sa_key('${I.P1}');`, expectError: 'permission denied for function store_group_sa_key' },

  // ── Task 2: renumber_store_groups ──────────────────────────────────
  { name: 'renumber: gaps closed, shared number split (majority keeps place, stray to end of own SA block), terminated cleared',
    check: N0 + expectGroups({ P1: 1, P2: 1, P3: 1, P4: 2, P7: 3, P5: 4, P6: 4, P8: 5, P12: 5, P11: 6, P9: null, P10: null, P13: null, M1: 1 })
      + expectGapless('PS') + expectGapless('MC'), expect: 'pass' },
  { name: 'renumber: names follow their group, a split copies the name, an orphan name is dropped and logged',
    check: N0 + expectNames('PS', { 1: 'Iloilo', 3: 'Cebu', 4: 'Cebu' })
      + expectLog(`kind = 'name_dropped' AND old_name = 'Ghost' AND old_group = 20`, 1)
      + expectLog(`kind = 'name' AND trigger_source = 'seed'`, 3), expect: 'pass' },
  { name: 'renumber: every changed row logged once under one run; terminated clear logged',
    check: N0 + expectLog(`client_id = '${I.PS}' AND kind = 'branch'`, 10)
      + expectLog(`client_id = '${I.PS}' AND kind = 'terminated_cleared' AND detachment_id = '${I.P9}' AND old_group = 4`, 1)
      + `DO $t$ BEGIN IF (SELECT count(DISTINCT run_id) FROM public.store_group_renumber_log WHERE client_id = '${I.PS}') <> 1
         THEN RAISE EXCEPTION 'one run expected'; END IF; END $t$;`, expect: 'pass' },
  { name: 'renumber: idempotent — second call writes and logs nothing',
    check: N0 + `DO $t$ DECLARE n int; c0 int; BEGIN
      SELECT count(*) INTO c0 FROM public.store_group_renumber_log;
      n := public.renumber_store_groups('${I.PS}', 'again');
      IF n <> 0 THEN RAISE EXCEPTION 'second run wrote % rows', n; END IF;
      IF (SELECT count(*) FROM public.store_group_renumber_log) <> c0 THEN RAISE EXCEPTION 'second run logged'; END IF;
    END $t$;`, expect: 'pass' },
  { name: 'renumber: a non-enabled client is never touched',
    check: N0 + `DO $t$ BEGIN
      IF public.renumber_store_groups('${I.OT}', 'test') <> 0 THEN RAISE EXCEPTION 'OT renumbered'; END IF; END $t$;`
      + expectGroups({ O1: 7, O2: 9 }) + expectLog(`client_id = '${I.OT}'`, 0), expect: 'pass' },
  { name: 'renumber: restores the renumbering flag afterwards (checked inside the SAME transaction: the GUC is transaction-local, so a check in a later statement could never fail)',
    check: N0 + `BEGIN; SELECT public.renumber_store_groups('${I.PS}', 'flag');
      DO $t$ BEGIN IF coalesce(current_setting('app.store_groups_renumbering', true), '') = 'on'
        THEN RAISE EXCEPTION 'flag left on'; END IF; END $t$; COMMIT;`,
    expect: 'pass' },
  { name: "renumber: restores a flag that was already 'on' (same transaction: the GUC is transaction-local)",
    check: N0 + `BEGIN; SELECT set_config('app.store_groups_renumbering', 'on', true); SELECT public.renumber_store_groups('${I.PS}', 'flag');
      DO $t$ BEGIN IF coalesce(current_setting('app.store_groups_renumbering', true), '') <> 'on'
        THEN RAISE EXCEPTION 'flag was already on and was not restored'; END IF; END $t$; COMMIT;`,
    expect: 'pass' },
  { name: 'renumber: authenticated cannot execute it',
    check: asUser(I.ADMIN) + `SELECT public.renumber_store_groups('${I.PS}', 'x');`,
    expectError: 'permission denied for function renumber_store_groups' },
  { name: 'plan: authenticated cannot execute it',
    check: asUser(I.ADMIN) + `SELECT * FROM public.store_group_plan('${I.PS}');`,
    expectError: 'permission denied for function store_group_plan' },
  { name: 'reliever pointer follows its branch through a split (only the half holding the branch keeps it)',
    check: `INSERT INTO public.store_group_relievers (client_id, store_group, detachment_id) VALUES ('${I.PS}', 8, '${I.P7}');`
      + N0 + expectRelievers('PS', { 3: 'P7' })
      + expectLog(`kind = 'reliever' AND old_group = 8 AND new_group = 3 AND detachment_id = '${I.P7}'`, 1), expect: 'pass' },
  { name: 'reliever pointer is dropped (and logged) when its branch is not in M on that number',
    check: `INSERT INTO public.store_group_relievers (client_id, store_group, detachment_id) VALUES ('${I.PS}', 4, '${I.P9}');`
      + N0 + expectRelievers('PS', {})
      + expectLog(`kind = 'reliever_dropped' AND old_group = 4 AND old_detachment_id = '${I.P9}'`, 1), expect: 'pass' },
  { name: 'reliever pointers keep the renumber idempotent',
    check: `INSERT INTO public.store_group_relievers (client_id, store_group, detachment_id) VALUES ('${I.PS}', 3, '${I.P2}');`
      + N0 + expectRelievers('PS', { 1: 'P2' }) + `DO $t$ BEGIN
      IF public.renumber_store_groups('${I.PS}', 'again') <> 0 THEN RAISE EXCEPTION 'second run wrote rows'; END IF; END $t$;`,
    expect: 'pass' },
  { name: 'renumber: the MAJORITY SA keeps a shared number (flipping the owner rule reorders its block)',
    // SA2 holds 1, 8 (two branches) and 15; SA1 holds 3, 5 and a single branch on 8. The owner of 8 decides
    // whether SA2's block reads 1,8,15 (8 before 15) or 1,15,8, so P5/P6 and P13 swap numbers if the rule flips.
    setup: `UPDATE public.detachment_supervisors SET employee_id = '${I.SA2}' WHERE detachment_id IN ('${I.P10}', '${I.P13}');
            UPDATE public.detachments SET store_group = 1 WHERE id = '${I.P10}';
            UPDATE public.detachments SET store_group = 15 WHERE id = '${I.P13}';`,
    check: N0 + expectGroups({ P10: 1, P5: 2, P6: 2, P13: 3, P1: 4, P4: 5, P7: 6, P8: 7, P11: 8 }) + expectGapless('PS'), expect: 'pass' },

  // ── Task 3: triggers ───────────────────────────────────────────────
  { name: 'inert: with no client enabled a group write takes no lock and is just a write',
    check: `BEGIN; UPDATE public.detachments SET store_group = 40 WHERE id = '${I.P4}';` + expectNoAdvisoryLock + `COMMIT;`
      + expectGroups({ P4: 40, P1: 3, P7: 8, P11: 14 }) + expectLog('true', 0), expect: 'pass' },
  { name: 'lock first: once a client is enabled, a group write holds the advisory lock from its first statement',
    check: N0 + `BEGIN; UPDATE public.detachments SET store_group = 1 WHERE id = '${I.P4}';` + expectAdvisoryLock + `COMMIT;`,
    expect: 'pass' },
  { name: 'lock first: a non-group column update takes no lock',
    check: N0 + `BEGIN; UPDATE public.detachments SET city = 'Makati' WHERE id = '${I.P1}';` + expectNoAdvisoryLock + `COMMIT;`,
    expect: 'pass' },
  { name: 'two group writes in one transaction: renumbered once, at COMMIT, from the final state',
    check: N0 + `BEGIN;
      UPDATE public.detachments SET store_group = 1 WHERE id = '${I.P4}';
      UPDATE public.detachments SET store_group = NULL WHERE id = '${I.P11}';
      DO $t$ BEGIN IF (SELECT store_group FROM public.detachments WHERE id = '${I.P7}') <> 3
        THEN RAISE EXCEPTION 'renumbered before COMMIT'; END IF; END $t$;
      COMMIT;`
      + expectGroups({ P1: 1, P4: 1, P7: 2, P5: 3, P6: 3, P8: 4, P12: 4, P11: null })
      + expectNames('PS', { 1: 'Iloilo', 2: 'Cebu', 3: 'Cebu' }) + expectRuns('commit', 1), expect: 'pass' },
  { name: 'unchanged Supervisors save (delete-then-insert of identical rows) changes nothing',
    check: N0 + `SELECT public.sync_detachment_supervisors('${I.P5}', '[{"employee_id":"${I.SA2}","position":"Security Assistant"}]'::jsonb);`
      + expectGroups({ P5: 4, P6: 4, P8: 5, P11: 6 }) + expectLog(`trigger_source = 'commit'`, 0), expect: 'pass' },
  { name: 'CONTROL: the same save with constraints forced IMMEDIATE splits the group (proves the deferral matters)',
    check: N0 + `BEGIN; SET CONSTRAINTS ALL IMMEDIATE;
      SELECT public.sync_detachment_supervisors('${I.P5}', '[{"employee_id":"${I.SA2}","position":"Security Assistant"}]'::jsonb);
      COMMIT;` + expectGroups({ P5: 4, P6: 4 }), expectError: 'groups wrong' },
  { name: 'SA reassignment through Supervisors renumbers once',
    check: N0 + `SELECT public.sync_detachment_supervisors('${I.P4}', '[{"employee_id":"${I.SA2}","position":"Security Assistant"}]'::jsonb);`
      + expectGroups({ P1: 1, P7: 2, P4: 3, P5: 4, P6: 4, P8: 5, P11: 6 })
      + expectNames('PS', { 1: 'Iloilo', 2: 'Cebu', 4: 'Cebu' }) + expectRuns('commit', 1) + expectGapless('PS'), expect: 'pass' },
  { name: 'employee_type change renumbers (D6): demoting the real SA hands a shared store to the other listed person',
    check: N0 + `INSERT INTO public.detachment_supervisors (detachment_id, employee_id, position) VALUES ('${I.P4}', '${I.SV1}', 'Security Assistant');`
      + expectRuns('commit', 0)
      + `UPDATE public.employees SET employee_type = 'supervisor' WHERE id = '${I.SA1}';`
      + `DO $t$ BEGIN IF public.store_group_sa_key('${I.P4}') <> '${I.SV1}' THEN RAISE EXCEPTION 'P4 key should now be SV1'; END IF; END $t$;`
      + expectRuns('commit', 1) + expectGapless('PS'), expect: 'pass' },
  { name: 'sa_name_raw change renumbers (raw-key split: stray to the end of its own block)',
    check: N0 + `UPDATE public.detachments SET sa_name_raw = 'Eve Tan' WHERE id = '${I.P12}';`
      + expectGroups({ P8: 5, P12: 6, P11: 7 }) + expectGapless('PS'), expect: 'pass' },
  { name: 'client_id change renumbers both clients',
    check: N0 + `UPDATE public.detachments SET client_id = '${I.MC}' WHERE id = '${I.P4}';`
      + expectGroups({ P7: 2, P5: 3, P8: 4, P11: 5, M1: 1, P4: 2 }) + expectGapless('PS') + expectGapless('MC'), expect: 'pass' },
  { name: 'detachment DELETE with cascaded junction rows does not raise, and renumbers',
    check: N0 + `DELETE FROM public.detachments WHERE id = '${I.P4}';`
      + expectGroups({ P1: 1, P7: 2, P5: 3, P8: 4, P11: 5 }) + expectNames('PS', { 1: 'Iloilo', 2: 'Cebu', 3: 'Cebu' }), expect: 'pass' },
  { name: 'status → terminated clears the group at COMMIT and renumbers',
    check: N0 + `UPDATE public.detachments SET status = 'terminated' WHERE id = '${I.P4}';`
      + expectGroups({ P4: null, P7: 2, P5: 3, P11: 5 })
      + expectLog(`kind = 'terminated_cleared' AND detachment_id = '${I.P4}' AND trigger_source = 'commit'`, 1), expect: 'pass' },
  { name: 'third client: writes to a non-enabled client are never renumbered',
    check: N0 + `UPDATE public.detachments SET store_group = 99 WHERE id = '${I.O1}';`
      + expectGroups({ O1: 99, O2: 9 }) + expectLog(`client_id = '${I.OT}'`, 0), expect: 'pass' },
  { name: 'a client switched off mid-transaction is not renumbered and the flush cannot loop',
    check: N0 + `BEGIN;
      UPDATE public.detachments SET store_group = 1 WHERE id = '${I.P4}';
      UPDATE public.clients SET gapless_store_groups = false WHERE id = '${I.PS}';
      COMMIT;` + expectGroups({ P4: 1, P7: 3 }), expect: 'pass' },
  { name: 'dirty: a detachment INSERT into a group renumbers at COMMIT',
    // Covers store_groups_dirty_ins + store_groups_zz_commit_ins: a new active PS branch arrives with a stray number (50)
    // that leaves a gap; after COMMIT it must sit at the end of its SA block, gapless.
    check: N0 + `INSERT INTO public.detachments (id, name, status, client_id, store_group) VALUES ('${id(900)}', 'PS New', 'operational', '${I.PS}', 50);`
      + `${asPostgres} DO $t$ DECLARE g int; BEGIN
      SELECT store_group INTO g FROM public.detachments WHERE id = '${id(900)}';
      IF g IS DISTINCT FROM 7 THEN RAISE EXCEPTION 'new branch expected 7 got %', coalesce(g::text, 'null'); END IF; END $t$;`
      + expectGroups({ P11: 6 }) + expectGapless('PS') + expectRuns('commit', 1), expect: 'pass' },
  { name: 'lock first: an employee_type update holds the advisory lock once a client is enabled',
    check: N0 + `BEGIN; UPDATE public.employees SET employee_type = 'supervisor' WHERE id = '${I.SA3}';` + expectAdvisoryLock + `COMMIT;`,
    expect: 'pass' },

  // ── Task 4: RPCs + authorization ───────────────────────────────────
  ...(() => {
    const calls = {
      move_store_group_branch: `SELECT public.move_store_group_branch('${I.P3}', 'remove', NULL, NULL);`,
      set_store_group_name: `SELECT public.set_store_group_name('${I.P1}', ARRAY['${I.P1}','${I.P2}','${I.P3}']::uuid[], 'Iloilo North');`,
      reassign_store_group_branch: `SELECT public.reassign_store_group_branch('${I.P4}', '${I.P13}');`,
      set_store_group_reliever: `SELECT public.set_store_group_reliever('${I.P5}', ARRAY['${I.P5}','${I.P6}']::uuid[], '${I.P6}');`,
    }
    const allowed = { ADMIN: 'admin', SA1_USER: 'active SA of the client', SA2_LINKED: 'SA via linked_user_ids' }
    const refused = {
      GUARD_LINKED: 'guard-only account linked to an assigned SA employee',
      SA_OTHER: 'SA of another client', INACTIVE: 'inactive admin', SUPERVISOR: 'supervisor',
    }
    return Object.entries(calls).flatMap(([fn, call]) => [
      ...Object.entries(allowed).map(([who, d]) => ({ name: `auth: ${fn} — ${d} allowed`, check: N0 + asUser(I[who]) + call, expect: 'pass' })),
      ...Object.entries(refused).map(([who, d]) => ({ name: `auth: ${fn} — ${d} refused`, check: N0 + asUser(I[who]) + call,
        expectError: 'Not authorized to edit store groups' })),
      { name: `auth: ${fn} — anon cannot execute`, check: N0 + asAnon + call, expectError: `permission denied for function ${fn}` },
    ])
  })(),
  { name: 'move join: same SA joins and gets the final label back',
    check: N0 + asUser(I.SA1_USER) + `DO $t$ DECLARE r jsonb; BEGIN
      r := public.move_store_group_branch('${I.P10}', 'join', '${I.P1}', ARRAY['${I.P3}','${I.P1}','${I.P2}']::uuid[]);
      IF r <> '{"store_group":1,"name":"Iloilo","prev_store_group":null,"prev_name":null}'::jsonb THEN RAISE EXCEPTION 'returned %', r; END IF; END $t$;`
      + expectGroups({ P10: 1 }), expect: 'pass' },
  { name: 'move join: another SA\'s group is refused',
    check: N0 + asUser(I.ADMIN) + `SELECT public.move_store_group_branch('${I.P10}', 'join', '${I.P5}', ARRAY['${I.P5}','${I.P6}']::uuid[]);`,
    expectError: 'That group belongs to another SA' },
  { name: 'move join: a stale page (anchor\'s group lost a member since render) is refused',
    check: N0 + asUser(I.ADMIN) + `SELECT public.move_store_group_branch('${I.P3}', 'join', '${I.P4}', ARRAY['${I.P4}']::uuid[]);
      SELECT public.move_store_group_branch('${I.P10}', 'join', '${I.P1}', ARRAY['${I.P1}','${I.P2}','${I.P3}']::uuid[]);`,
    expectError: 'This group changed' },
  { name: 'rename: a stale page whose anchor moved into another group is refused',
    check: N0 + asUser(I.ADMIN) + `SELECT public.move_store_group_branch('${I.P3}', 'join', '${I.P4}', ARRAY['${I.P4}']::uuid[]);
      SELECT public.set_store_group_name('${I.P3}', ARRAY['${I.P1}','${I.P2}','${I.P3}']::uuid[], 'Wrong');`,
    expectError: 'This group changed' },
  { name: 'rename: a stale page after a pure renumber still succeeds (members unchanged, number moved)',
    check: N0 + asUser(I.ADMIN) + `SELECT public.move_store_group_branch('${I.P4}', 'remove', NULL, NULL);
      SELECT public.set_store_group_name('${I.P5}', ARRAY['${I.P6}','${I.P5}']::uuid[], 'Mactan');`
      + expectGroups({ P5: 3 }) + expectNames('PS', { 1: 'Iloilo', 2: 'Cebu', 3: 'Mactan' }), expect: 'pass' },
  { name: "move new: returns the FINAL number after the renumber, not max+1",
    check: N0 + asUser(I.ADMIN) + `DO $t$ DECLARE r jsonb; BEGIN
      r := public.move_store_group_branch('${I.P10}', 'new', NULL, NULL);
      IF (r->>'store_group')::int <> 4 THEN RAISE EXCEPTION 'returned %', r; END IF; END $t$;`
      + expectGroups({ P10: 4, P5: 5, P8: 6, P11: 7 }), expect: 'pass' },
  { name: "move new twice from two branches: two distinct new groups, still gapless",
    check: N0 + asUser(I.ADMIN) + `SELECT public.move_store_group_branch('${I.P1}', 'new', NULL, NULL);
      SELECT public.move_store_group_branch('${I.P2}', 'new', NULL, NULL);` + asPostgres + `DO $t$ DECLARE a int; b int; c int; BEGIN
      SELECT store_group INTO a FROM public.detachments WHERE id = '${I.P1}';
      SELECT store_group INTO b FROM public.detachments WHERE id = '${I.P2}';
      SELECT store_group INTO c FROM public.detachments WHERE id = '${I.P3}';
      IF a = b OR a = c OR b = c THEN RAISE EXCEPTION 'not distinct: % % %', a, b, c; END IF; END $t$;` + expectGapless('PS'),
    expect: 'pass' },
  { name: 'move remove: ungroups the branch',
    check: N0 + asUser(I.ADMIN) + `SELECT public.move_store_group_branch('${I.P3}', 'remove', NULL, NULL);` + expectGroups({ P3: null, P1: 1 }),
    expect: 'pass' },
  { name: 'move: never writes area (a concurrent area edit survives)',
    check: N0 + `UPDATE public.detachments SET area = 'Visayas' WHERE id = '${I.P10}';` + asUser(I.ADMIN)
      + `SELECT public.move_store_group_branch('${I.P10}', 'join', '${I.P1}', ARRAY['${I.P1}','${I.P2}','${I.P3}']::uuid[]);` + asPostgres
      + `DO $t$ BEGIN IF (SELECT area FROM public.detachments WHERE id = '${I.P10}') <> 'Visayas' THEN RAISE EXCEPTION 'area reverted'; END IF; END $t$;`,
    expect: 'pass' },
  { name: 'move: an inactive branch cannot join or start a group',
    check: N0 + asUser(I.ADMIN) + `SELECT public.move_store_group_branch('${I.P9}', 'new', NULL, NULL);`, expectError: 'This branch is not active' },
  { name: 'move: unknown mode refused',
    check: N0 + asUser(I.ADMIN) + `SELECT public.move_store_group_branch('${I.P10}', 'jump', NULL, NULL);`, expectError: 'Unknown move' },
  { name: 'reassign: a singleton group keeps its number and its name on the replacement',
    check: N0 + asUser(I.ADMIN) + `SELECT public.set_store_group_name('${I.P4}', ARRAY['${I.P4}']::uuid[], 'Bacolod');
      SELECT public.reassign_store_group_branch('${I.P4}', '${I.P13}');`
      + expectGroups({ P13: 2, P4: null, P7: 3 }) + expectNames('PS', { 1: 'Iloilo', 2: 'Bacolod', 3: 'Cebu', 4: 'Cebu' }), expect: 'pass' },
  { name: 'reassign: refused when the replacement has a different SA',
    check: N0 + asUser(I.ADMIN) + `SELECT public.reassign_store_group_branch('${I.P4}', '${I.P5}');`, expectError: 'Assign the SA to the new branch first' },
  { name: 'reassign: refused for the same id twice',
    check: N0 + asUser(I.ADMIN) + `SELECT public.reassign_store_group_branch('${I.P4}', '${I.P4}');`, expectError: 'Pick a different branch' },
  { name: 'reassign: refused for a missing row',
    check: N0 + asUser(I.ADMIN) + `SELECT public.reassign_store_group_branch('${I.P4}', '${id(999)}');`, expectError: 'Branch not found' },
  { name: 'reassign: refused across two clients',
    check: N0 + asUser(I.ADMIN) + `SELECT public.reassign_store_group_branch('${I.P4}', '${I.M1}');`, expectError: 'Both branches must belong to the same client' },
  { name: 'reassign: refused when the old branch is not in a group',
    check: N0 + asUser(I.ADMIN) + `SELECT public.reassign_store_group_branch('${I.P10}', '${I.P13}');`, expectError: 'This branch is not in an active group' },
  { name: 'reassign: refused when the replacement is not active',
    check: N0 + asUser(I.ADMIN) + `SELECT public.reassign_store_group_branch('${I.P4}', '${I.P9}');`, expectError: 'The replacement branch is not active' },
  { name: 'RPC then a second group write in the same transaction: still normalised at COMMIT',
    check: N0 + `BEGIN;` + asUser(I.ADMIN) + `
      SELECT public.move_store_group_branch('${I.P4}', 'remove', NULL, NULL);
      UPDATE public.detachments SET store_group = NULL WHERE id = '${I.P7}';
      COMMIT;` + expectGroups({ P1: 1, P5: 2, P8: 3, P11: 4 }) + expectGapless('PS'), expect: 'pass' },
  { name: "CONTROL: rev 2's done-set (skip a client already renumbered in this transaction) leaves the gap",
    inject: `CREATE OR REPLACE FUNCTION public.store_groups_mark_dirty(p_client_id uuid) RETURNS void
      LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
      DECLARE v text := coalesce(current_setting('app.store_groups_dirty', true), '');
      BEGIN
        IF p_client_id IS NULL OR coalesce(current_setting('app.store_groups_renumbering', true), '') = 'on' THEN RETURN; END IF;
        IF EXISTS (SELECT 1 FROM public.store_group_renumber_log l WHERE l.client_id = p_client_id
                    AND l.created_at = now() AND l.trigger_source LIKE 'rpc:%') THEN RETURN; END IF;
        IF strpos(v, p_client_id::text || ',') > 0 THEN RETURN; END IF;
        IF NOT coalesce((SELECT gapless_store_groups FROM public.clients WHERE id = p_client_id), false) THEN RETURN; END IF;
        PERFORM set_config('app.store_groups_dirty', v || p_client_id::text || ',', true);
      END $$;`,
    check: N0 + `BEGIN;` + asUser(I.ADMIN) + `
      SELECT public.move_store_group_branch('${I.P4}', 'remove', NULL, NULL);
      UPDATE public.detachments SET store_group = NULL WHERE id = '${I.P7}';
      COMMIT;` + expectGroups({ P5: 2 }), expectError: 'groups wrong' },
  { name: 'non-enabled client: RPCs do the plain write, no renumber',
    check: N0 + asUser(I.ADMIN) + `DO $t$ DECLARE r jsonb; BEGIN
      r := public.move_store_group_branch('${I.O1}', 'new', NULL, NULL);
      IF (r->>'store_group')::int <> 10 THEN RAISE EXCEPTION 'returned %', r; END IF; END $t$;
      SELECT public.set_store_group_name('${I.O2}', ARRAY['${I.O2}']::uuid[], 'Davao');`
      + expectGroups({ O1: 10, O2: 9 }) + expectNames('OT', { 9: 'Davao' })
      + expectLog(`client_id = '${I.OT}' AND kind = 'branch' AND trigger_source = 'rpc:move'`, 1), expect: 'pass' },
  { name: 'name: trimmed on save; rename logged with old and new text',
    check: N0 + asUser(I.ADMIN) + `SELECT public.set_store_group_name('${I.P1}', ARRAY['${I.P1}','${I.P2}','${I.P3}']::uuid[], '  Iloilo City  ');`
      + expectNames('PS', { 1: 'Iloilo City', 3: 'Cebu', 4: 'Cebu' })
      + expectLog(`kind = 'name' AND trigger_source = 'rpc:rename' AND old_name = 'Iloilo' AND new_name = 'Iloilo City'`, 1), expect: 'pass' },
  { name: 'name: exactly 40 characters is accepted',
    check: N0 + asUser(I.ADMIN) + `SELECT public.set_store_group_name('${I.P1}', ARRAY['${I.P1}','${I.P2}','${I.P3}']::uuid[], repeat('x', 40));`
      + expectNames('PS', { 1: 'x'.repeat(40), 3: 'Cebu', 4: 'Cebu' }), expect: 'pass' },
  { name: 'name: 41 characters is refused with a clear message',
    check: N0 + asUser(I.ADMIN) + `SELECT public.set_store_group_name('${I.P1}', ARRAY['${I.P1}','${I.P2}','${I.P3}']::uuid[], repeat('x', 41));`,
    expectError: 'Group names can be at most 40 characters' },
  { name: 'name: blank clears the name (and logs it)',
    check: N0 + asUser(I.ADMIN) + `SELECT public.set_store_group_name('${I.P1}', ARRAY['${I.P1}','${I.P2}','${I.P3}']::uuid[], '   ');`
      + expectNames('PS', { 3: 'Cebu', 4: 'Cebu' })
      + expectLog(`kind = 'name' AND trigger_source = 'rpc:rename' AND old_name = 'Iloilo' AND new_name IS NULL`, 1), expect: 'pass' },
  { name: 'rename: a tab/newline-only name deletes the name, and surrounding tabs are trimmed',
    check: N0 + asUser(I.ADMIN) + `SELECT public.set_store_group_name('${I.P1}', ARRAY['${I.P1}','${I.P2}','${I.P3}']::uuid[], chr(9) || 'Iloilo City' || chr(10));`
      + expectNames('PS', { 1: 'Iloilo City', 3: 'Cebu', 4: 'Cebu' })
      + asUser(I.ADMIN) + `SELECT public.set_store_group_name('${I.P1}', ARRAY['${I.P1}','${I.P2}','${I.P3}']::uuid[], chr(9) || chr(10) || chr(13) || ' ');`
      + expectNames('PS', { 3: 'Cebu', 4: 'Cebu' })
      + expectLog(`kind = 'name' AND trigger_source = 'rpc:rename' AND old_name = 'Iloilo City' AND new_name IS NULL`, 1), expect: 'pass' },
  { name: 'rename: a name of only non-breaking spaces (U+00A0) deletes the name, and surrounding ones are trimmed',
    check: N0 + asUser(I.ADMIN) + `SELECT public.set_store_group_name('${I.P1}', ARRAY['${I.P1}','${I.P2}','${I.P3}']::uuid[], chr(160) || 'Iloilo City' || chr(160) || ' ');`
      + expectNames('PS', { 1: 'Iloilo City', 3: 'Cebu', 4: 'Cebu' })
      + asUser(I.ADMIN) + `SELECT public.set_store_group_name('${I.P1}', ARRAY['${I.P1}','${I.P2}','${I.P3}']::uuid[], chr(160) || chr(160) || ' ' || chr(160));`
      + expectNames('PS', { 3: 'Cebu', 4: 'Cebu' })
      + expectLog(`kind = 'name' AND trigger_source = 'rpc:rename' AND old_name = 'Iloilo City' AND new_name IS NULL`, 1), expect: 'pass' },
  { name: 'log: an SA reads no log rows, an admin does',
    check: N0 + asUser(I.SA1_USER) + `DO $t$ BEGIN IF (SELECT count(*) FROM public.store_group_renumber_log) <> 0 THEN RAISE EXCEPTION 'SA read the log'; END IF; END $t$;`
      + asUser(I.ADMIN) + `DO $t$ BEGIN IF (SELECT count(*) FROM public.store_group_renumber_log) = 0 THEN RAISE EXCEPTION 'admin read nothing'; END IF; END $t$;`,
    expect: 'pass' },
  { name: 'reliever: set on a group, returned with the previous one, logged',
    check: N0 + asUser(I.ADMIN) + `DO $t$ DECLARE r jsonb; BEGIN
      r := public.set_store_group_reliever('${I.P5}', ARRAY['${I.P5}','${I.P6}']::uuid[], '${I.P6}');
      IF r <> '{"store_group":4,"reliever_id":"${I.P6}","prev_reliever_id":null}'::jsonb THEN RAISE EXCEPTION 'returned %', r; END IF; END $t$;`
      + expectRelievers('PS', { 4: 'P6' })
      + expectLog(`kind = 'reliever' AND trigger_source = 'rpc:reliever' AND detachment_id = '${I.P6}' AND old_detachment_id IS NULL`, 1),
    expect: 'pass' },
  { name: 'reliever: a branch outside the group is refused',
    check: N0 + asUser(I.ADMIN) + `SELECT public.set_store_group_reliever('${I.P5}', ARRAY['${I.P5}','${I.P6}']::uuid[], '${I.P1}');`,
    expectError: 'Pick a branch from this group' },
  { name: 'reliever: follows its group through a later renumber',
    check: N0 + asUser(I.ADMIN) + `SELECT public.set_store_group_reliever('${I.P5}', ARRAY['${I.P5}','${I.P6}']::uuid[], '${I.P6}');
      SELECT public.move_store_group_branch('${I.P4}', 'remove', NULL, NULL);` + expectRelievers('PS', { 3: 'P6' }), expect: 'pass' },
  { name: 'reliever: dropped (and logged) when its branch leaves the group',
    check: N0 + asUser(I.ADMIN) + `SELECT public.set_store_group_reliever('${I.P5}', ARRAY['${I.P5}','${I.P6}']::uuid[], '${I.P6}');
      SELECT public.move_store_group_branch('${I.P6}', 'remove', NULL, NULL);` + expectRelievers('PS', {})
      + expectLog(`kind = 'reliever_dropped' AND old_detachment_id = '${I.P6}' AND trigger_source = 'rpc:move'`, 1), expect: 'pass' },
  { name: 'reliever: NULL clears it',
    check: N0 + asUser(I.ADMIN) + `SELECT public.set_store_group_reliever('${I.P5}', ARRAY['${I.P5}','${I.P6}']::uuid[], '${I.P6}');
      SELECT public.set_store_group_reliever('${I.P5}', ARRAY['${I.P5}','${I.P6}']::uuid[], NULL);` + expectRelievers('PS', {}), expect: 'pass' },
  { name: 'move: returns the label the user saw before (prev_*) for the audit trail',
    check: N0 + asUser(I.ADMIN) + `DO $t$ DECLARE r jsonb; BEGIN
      r := public.move_store_group_branch('${I.P7}', 'join', '${I.P1}', ARRAY['${I.P1}','${I.P2}','${I.P3}']::uuid[]);
      IF r <> '{"store_group":1,"name":"Iloilo","prev_store_group":3,"prev_name":"Cebu"}'::jsonb THEN RAISE EXCEPTION 'returned %', r; END IF; END $t$;`,
    expect: 'pass' },
  // ── Pre-flight additions: authorize-first (no existence oracle), internal grants, deploy-window moves ──
  ...(() => {
    const ghost = id(999)   // no such branch
    const calls = {
      move_store_group_branch: [`SELECT public.move_store_group_branch('${ghost}', 'remove', NULL, NULL);`, 'Branch not found'],
      set_store_group_name: [`SELECT public.set_store_group_name('${ghost}', ARRAY['${ghost}']::uuid[], 'x');`, 'This group changed'],
      reassign_store_group_branch: [`SELECT public.reassign_store_group_branch('${ghost}', '${I.P4}');`, 'Branch not found'],
      set_store_group_reliever: [`SELECT public.set_store_group_reliever('${ghost}', ARRAY['${ghost}']::uuid[], NULL);`, 'This group changed'],
    }
    return Object.entries(calls).flatMap(([fn, [call, adminAnswer]]) => [
      ...['GUARD_LINKED', 'SA_OTHER'].map((who) => ({
        name: `auth first: ${fn} on a nonexistent branch — ${who} gets 42501, never a not-found answer`,
        check: N0 + asUser(I[who]) + call, expectError: 'Not authorized to edit store groups' })),
      { name: `auth first: ${fn} on a nonexistent branch — an admin still gets the real answer`,
        check: N0 + asUser(I.ADMIN) + call, expectError: adminAnswer },
    ])
  })(),
  { name: 'auth first: reassign cannot probe another client — an SA of PS pointing at a McDonalds branch gets 42501, not the same-client message',
    check: N0 + asUser(I.SA2_LINKED) + `SELECT public.reassign_store_group_branch('${I.P4}', '${I.M1}');`,
    expectError: 'Not authorized to edit store groups' },
  { name: 'internal functions are not executable by authenticated or anon (helpers, trigger functions, renumber, plan)',
    check: `${asPostgres} DO $t$ DECLARE n int; bad text; BEGIN
      SELECT count(*), string_agg(p.proname, ',') FILTER (WHERE has_function_privilege('authenticated', p.oid, 'EXECUTE')
                                                          OR has_function_privilege('anon', p.oid, 'EXECUTE'))
        INTO n, bad
        FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace AND ns.nspname = 'public'
       WHERE p.proname IN ('store_groups_undirty','store_group_plan','renumber_store_groups','store_groups_mark_dirty',
         'store_groups_lock_first','store_groups_dirty_detachment','store_groups_dirty_supervisor','store_groups_dirty_employee',
         'store_groups_flush_dirty','store_groups_require_edit','store_group_members','store_groups_check_identity','store_groups_open_group',
         'store_groups_raise_stale');
      IF n <> 14 THEN RAISE EXCEPTION 'expected 14 internal functions, found %', n; END IF;
      IF bad IS NOT NULL THEN RAISE EXCEPTION 'executable by a session role: %', bad; END IF;
    END $t$;`, expect: 'pass' },
  { name: 'a trigger function cannot be called by a session at all',
    check: asUser(I.ADMIN) + `SELECT public.store_groups_flush_dirty();`, expectError: 'permission denied for function store_groups_flush_dirty' },
  { name: 'deploy window (client not enabled): joining a number shared by two SAs works from the mover\'s OWN SA anchor and the FULL membership; nothing renumbers',
    // PS number 8 is held by SA2 (P5, P6) and SA1 (P7) before activation. The page anchors each SA's pill on a member of THAT SA.
    check: asUser(I.ADMIN) + `SELECT public.move_store_group_branch('${I.P10}', 'join', '${I.P7}', ARRAY['${I.P5}','${I.P6}','${I.P7}']::uuid[]);`
      + expectGroups({ P10: 8, P7: 8, P5: 8, P1: 3 }) + expectLog(`client_id = '${I.PS}' AND trigger_source = 'commit'`, 0), expect: 'pass' },
  { name: 'move: a NULL mode is refused as unknown',
    check: N0 + asUser(I.ADMIN) + `SELECT public.move_store_group_branch('${I.P10}', NULL, '${I.P1}', ARRAY['${I.P1}','${I.P2}','${I.P3}']::uuid[]);`, expectError: 'Unknown move' },
  { name: 'reassign: the replacement inherits the reliever pointer (enabled client)',
    check: N0 + asUser(I.ADMIN) + `SELECT public.set_store_group_reliever('${I.P4}', ARRAY['${I.P4}']::uuid[], '${I.P4}');
      SELECT public.reassign_store_group_branch('${I.P4}', '${I.P13}');`
      + expectGroups({ P13: 2, P4: null }) + expectRelievers('PS', { 2: 'P13' })
      + expectLog(`kind = 'reliever' AND trigger_source = 'rpc:reassign' AND detachment_id = '${I.P13}' AND old_detachment_id = '${I.P4}' AND old_group = 2 AND new_group = 2`, 1)
      + expectLog(`kind = 'reliever_dropped'`, 0), expect: 'pass' },
  { name: 'reassign: the replacement inherits the reliever pointer (non-enabled client: plain write, no renumber)',
    check: asUser(I.ADMIN) + `SELECT public.set_store_group_reliever('${I.O1}', ARRAY['${I.O1}']::uuid[], '${I.O1}');
      SELECT public.reassign_store_group_branch('${I.O1}', '${I.O2}');`
      + expectGroups({ O2: 7, O1: null }) + expectRelievers('OT', { 7: 'O2' })
      + expectLog(`client_id = '${I.OT}' AND kind = 'reliever' AND trigger_source = 'rpc:reassign' AND detachment_id = '${I.O2}' AND old_detachment_id = '${I.O1}'`, 1), expect: 'pass' },
  { name: 'reassign: a reliever pointer on another branch of the group is left alone',
    check: N0 + asUser(I.ADMIN) + `SELECT public.set_store_group_reliever('${I.P1}', ARRAY['${I.P1}','${I.P2}','${I.P3}']::uuid[], '${I.P2}');
      SELECT public.reassign_store_group_branch('${I.P3}', '${I.P13}');`
      + expectGroups({ P13: 1, P3: null }) + expectRelievers('PS', { 1: 'P2' })
      + expectLog(`kind = 'reliever' AND trigger_source = 'rpc:reassign'`, 0), expect: 'pass' },
  // An inactive account that holds ONLY the sa role (SA1's own login, deactivated): is_active_user() is the only thing that refuses it.
  ...(() => {
    const calls = {
      move_store_group_branch: `SELECT public.move_store_group_branch('${I.P3}', 'remove', NULL, NULL);`,
      set_store_group_name: `SELECT public.set_store_group_name('${I.P1}', ARRAY['${I.P1}','${I.P2}','${I.P3}']::uuid[], 'Iloilo North');`,
      reassign_store_group_branch: `SELECT public.reassign_store_group_branch('${I.P4}', '${I.P13}');`,
      set_store_group_reliever: `SELECT public.set_store_group_reliever('${I.P5}', ARRAY['${I.P5}','${I.P6}']::uuid[], '${I.P6}');`,
    }
    return Object.entries(calls).map(([fn, call]) => ({
      name: `auth: ${fn} — an inactive account holding only the sa role is refused`,
      check: N0 + `UPDATE public.profiles SET status = 'inactive' WHERE id = '${I.SA1_USER}';` + asUser(I.SA1_USER) + call,
      expectError: 'Not authorized to edit store groups' }))
  })(),
]

export default { fixture, payload, arms }
