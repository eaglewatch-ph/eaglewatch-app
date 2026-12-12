// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// Arms for Migration B (activate PS + McDo) and the rehearsed rollback (spec section 8 steps 3-4, section 9).
import fs from 'node:fs'
import { ids as I, fixture, seedNames, asUser, asPostgres, expectGroups, expectNames, expectRelievers, expectLog, expectGapless }
  from '../lib/store-groups-sql-fixture.mjs'

const A = fs.readFileSync('supabase/migrations/20261005120000_store_group_names_schema.sql', 'utf8')
const B = fs.readFileSync('supabase/migrations/20261006170100_store_group_names_activate.sql', 'utf8')
const rollback = fs.readFileSync('docs/superpowers/specs/2026-10-02-store-group-names-rollback.sql', 'utf8')

const flags = (ps, mc, ot) => `${asPostgres} DO $t$ BEGIN
  IF (SELECT gapless_store_groups FROM public.clients WHERE id = '${I.PS}') IS DISTINCT FROM ${ps}
  OR (SELECT gapless_store_groups FROM public.clients WHERE id = '${I.MC}') IS DISTINCT FROM ${mc}
  OR (SELECT gapless_store_groups FROM public.clients WHERE id = '${I.OT}') IS DISTINCT FROM ${ot}
  THEN RAISE EXCEPTION 'flags wrong'; END IF; END $t$;`
const PRE = { P1: 3, P4: 5, P7: 8, P5: 8, P8: 12, P12: 12, P9: 4, P11: 14, P10: null, M1: 2, O1: 7, O2: 9 }

// Everything before B: A, names, and deploy-window pointers (plain writes) on BOTH clients.
const PRE_B = A + seedNames + `INSERT INTO public.store_group_relievers (client_id, store_group, detachment_id) VALUES ('${I.PS}', 8, '${I.P7}');`
  // McDonalds gets a deploy-window rename and reliever pointer too: the rollback must hand each client back ONLY its own rows.
  + `INSERT INTO public.store_group_names (client_id, store_group, name) VALUES ('${I.MC}', 2, 'McName');
       INSERT INTO public.store_group_relievers (client_id, store_group, detachment_id) VALUES ('${I.MC}', 2, '${I.M1}');`

// The read-only inventory SELECT the operator runs after applying B: taken verbatim from B's header comment.
const inventory = B.split(/\r?\n/).filter((l) => l.startsWith('-- '))
  .map((l) => l.slice(3)).join('\n').split('INVENTORY-SELECT-START')[1].split('INVENTORY-SELECT-END')[0].trim()

export default {
  fixture,
  payload: PRE_B + B,
  arms: [
    { name: 'activation: PS + McDo renumbered (N0), postconditions hold, third client untouched',
      check: flags(true, true, false)
        + expectGroups({ P1: 1, P4: 2, P7: 3, P5: 4, P8: 5, P11: 6, P9: null, M1: 1, O1: 7, O2: 9 })
        + expectNames('PS', { 1: 'Iloilo', 3: 'Cebu', 4: 'Cebu' }) + expectRelievers('PS', { 3: 'P7' })
        + expectNames('MC', { 1: 'McName' }) + expectRelievers('MC', { 1: 'M1' })
        + expectGapless('PS') + expectGapless('MC'), expect: 'pass' },
    { name: 'activation: backup holds every pre-activation number, status and name',
      check: expectLog(`kind = 'backup' AND client_id = '${I.PS}' AND detachment_id IS NOT NULL`, 13)
        + expectLog(`kind = 'backup' AND client_id = '${I.PS}' AND detachment_id = '${I.P9}' AND old_group = 4 AND old_status = 'terminated'`, 1)
        + expectLog(`kind = 'backup' AND client_id = '${I.PS}' AND detachment_id IS NULL`, 3)
        + expectLog(`kind = 'backup_reliever' AND client_id = '${I.PS}' AND old_group = 8 AND old_detachment_id = '${I.P7}'`, 1)
        + expectLog(`kind = 'backup' AND client_id = '${I.OT}'`, 0), expect: 'pass' },
    { name: 'activation: replay from zero (no Planet Sports / McDonalds) is a no-op',
      setup: `UPDATE public.clients SET name = name || ' (dev)';`,
      check: flags(false, false, false) + expectGroups(PRE), expect: 'pass' },
    { name: 'activation: a duplicate client name refuses before changing anything',
      setup: `INSERT INTO public.clients (name) VALUES ('McDonalds');`,
      expectError: 'expected exactly 2 clients' },
    { name: 'CONTROL: activation postconditions bite (sabotaged renumber) and report through a typed text[]',
      setup: `CREATE FUNCTION public.sabotage() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
                IF current_setting('app.store_groups_renumbering', true) = 'on' AND NEW.store_group IS NOT NULL
                THEN NEW.store_group := NEW.store_group + 100; END IF; RETURN NEW; END $$;
              CREATE TRIGGER zz_sabotage BEFORE UPDATE ON public.detachments FOR EACH ROW EXECUTE FUNCTION public.sabotage();`,
      expectError: 'store_group_names_activate postconditions failed' },
    { name: 'rollback: an untouched window restores numbers, names and flags exactly',
      check: rollback + flags(false, false, false) + expectGroups(PRE)
        + expectNames('PS', { 3: 'Iloilo', 8: 'Cebu', 20: 'Ghost' }) + expectRelievers('PS', { 8: 'P7' }), expect: 'pass' },
    { name: 'rollback: with names and a reliever on BOTH clients, each client gets back only its own rows',
      check: rollback + flags(false, false, false)
        + expectNames('PS', { 3: 'Iloilo', 8: 'Cebu', 20: 'Ghost' }) + expectRelievers('PS', { 8: 'P7' })
        + expectNames('MC', { 2: 'McName' }) + expectRelievers('MC', { 2: 'M1' }), expect: 'pass' },
    { name: 'rollback: after a reliever change it refuses',
      check: asUser(I.ADMIN) + `SELECT public.set_store_group_reliever('${I.P5}', ARRAY['${I.P5}','${I.P6}']::uuid[], '${I.P6}');`
        + asPostgres + rollback, expectError: 'store-group rollback refused' },
    { name: 'rollback: after one join it refuses and reports instead of restoring',
      check: asUser(I.ADMIN) + `SELECT public.move_store_group_branch('${I.P10}', 'join', '${I.P1}', ARRAY['${I.P1}','${I.P2}','${I.P3}']::uuid[]);`
        + asPostgres + rollback, expectError: 'store-group rollback refused' },
    { name: 'rollback: after a rename it refuses',
      check: asUser(I.ADMIN) + `SELECT public.set_store_group_name('${I.P1}', ARRAY['${I.P1}','${I.P2}','${I.P3}']::uuid[], 'New');`
        + asPostgres + rollback, expectError: 'store-group rollback refused' },
    { name: 'rollback: after a Supervisors change that renumbered, it refuses',
      check: `SELECT public.sync_detachment_supervisors('${I.P4}', '[{"employee_id":"${I.SA2}","position":"Security Assistant"}]'::jsonb);`
        + rollback, expectError: 'store-group rollback refused' },
    { name: 'rollback: after an app audit event it refuses',
      check: `INSERT INTO public.audit_log (action) VALUES ('store_group.move');` + rollback, expectError: 'store-group rollback refused' },
    // --- fix round 1 ---
    { name: 'activation: applying B twice is an idempotent retry - one backup run, numbers unchanged',
      payload: PRE_B + B + B,
      check: flags(true, true, false)
        + expectLog(`kind = 'backup' AND client_id = '${I.PS}' AND detachment_id IS NOT NULL`, 13)
        + expectLog(`kind = 'backup' AND client_id = '${I.MC}' AND detachment_id IS NOT NULL`, 1)
        + expectGroups({ P1: 1, P4: 2, P7: 3, P5: 4, P8: 5, P11: 6, P9: null, M1: 1, O1: 7, O2: 9 })
        + expectGapless('PS') + expectGapless('MC'), expect: 'pass' },
    { name: 'activation: exactly one client already active refuses (half-state needs a human)',
      payload: PRE_B + `UPDATE public.clients SET gapless_store_groups = true WHERE id = '${I.PS}';` + B,
      expectError: 'half-activated state' },
    { name: 'activation: the operator inventory SELECT from the header of B reads the backup run',
      check: asPostgres + `DO $t$ DECLARE got text; BEGIN
        SELECT string_agg(q.client || '=' || q.branches || '/' || q.names || '/' || q.reliever_pointers, ',' ORDER BY q.client) INTO got
          FROM (${inventory}) q;
        IF got IS DISTINCT FROM 'McDonalds=1/1/1,Planet Sports=13/3/1' THEN RAISE EXCEPTION 'inventory wrong: %', got; END IF;
        IF (SELECT count(DISTINCT q.run_id) FROM (${inventory}) q) <> 1 THEN RAISE EXCEPTION 'expected one run'; END IF;
      END $t$;`, expect: 'pass' },
    { name: 'rollback: a log row written after activation refuses even when its created_at is backdated before activation',
      check: `INSERT INTO public.store_group_renumber_log (run_id, client_id, detachment_id, kind, old_group, new_group, trigger_source, created_at)
              VALUES (gen_random_uuid(), '${I.PS}', '${I.P1}', 'branch', 1, 1, 'rpc:move', now() - interval '1 day');` + rollback,
      expectError: 'store-group rollback refused' },
    { name: 'rollback: the refusal message itself carries the change and reconcile lines (no NOTICE needed)',
      check: asUser(I.ADMIN) + `SELECT public.move_store_group_branch('${I.P10}', 'join', '${I.P1}', ARRAY['${I.P1}','${I.P2}','${I.P3}']::uuid[]);`
        + asPostgres + rollback, expectError: 'reconcile: PS Juliet' },
    { name: 'rollback: the change line travels in the refusal too',
      check: asUser(I.ADMIN) + `SELECT public.set_store_group_name('${I.P1}', ARRAY['${I.P1}','${I.P2}','${I.P3}']::uuid[], 'New');`
        + asPostgres + rollback, expectError: 'change: name via rpc:rename' },
  ],
}
