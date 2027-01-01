import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  buildCandidatesSql, parseReferencedPairs, parseInventory, compareInventory, censusProblems, countArms,
  encodedObjectFindings, NAME_PATTERN, CANDIDATE_FLOOR, REFERENCED_FLOOR, REQUIRED_REFS,
  parseReferencedArms, registryFindings, registryCensusProblems, REGISTRY_FLOOR, BARRIER_TRIGGER, APP_LINK_BRANCH, APP_LINK_UNION,
} from '../lib/orphan-photo-ref-invariant.mjs'

const p = (rel: string) => fileURLToPath(new URL(rel, import.meta.url))
// The real body, as the NEWEST migration that restates it wrote it (pg_get_functiondef returns the same text).
const MIGRATIONS = p('../../supabase/migrations/')
const FN_DEF = (() => {
  const head = 'CREATE OR REPLACE FUNCTION public.get_orphan_storage_paths'
  const newest = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort().reverse()
    .map((f) => readFileSync(MIGRATIONS + f, 'utf8')).find((sql) => sql.includes(head))!
  const start = newest.indexOf(head)
  return newest.slice(start, newest.indexOf('$function$;', start))
})()

const INV = { reasonCodes: { 'other-bucket': 'x' }, skipped: [{ table: 'b', column: 'logo_url', reason: 'other-bucket' }] }
const inv = (o: Partial<typeof INV> = {}) => parseInventory(JSON.stringify({ ...INV, ...o }))
const cols = (...pairs: string[]) => pairs.map((s) => { const [table, column] = s.split('.'); return { table, column } })

describe('parseReferencedPairs', () => {
  const pairs = parseReferencedPairs(FN_DEF)
  const has = (t: string, c: string) => pairs.some((x: { table: string; column: string }) => x.table === t && x.column === c)
  it('reads every arm of the real function body (46 arms, 46 distinct columns)', () => {
    expect(pairs).toHaveLength(46)
    expect(new Set(pairs.map((x: { table: string; column: string }) => `${x.table}.${x.column}`)).size).toBe(46)
  })
  it('reads the three columns whose absence deleted photos on 2026-10-09', () => {
    expect(has('deployment_soundoffs', 'photo_url')).toBe(true)
    expect(has('inspection_answers', 'photo_url')).toBe(true)
    expect(has('dar_entries', 'photo_urls')).toBe(true)
  })
  it('reads the first arm (SELECT <col> AS ref FROM), the later scalar arms and every unnest arm', () => {
    expect(has('guard_soundoffs', 'photo_url')).toBe(true)
    expect(has('guard_movement_reports', 'ml_birth_cert_url')).toBe(true)
    expect(has('guard_movement_reports', 'scr_called_attachment_url')).toBe(true)
    expect(has('sa_critical_incidents', 'video_urls')).toBe(true)
    expect(has('guard_uirs', 'photo_urls')).toBe(true)
  })
  it('does not mistake the outer regexp_replace(u, ...) of an unnest arm for a column named u', () => {
    expect(pairs.some((x: { column: string }) => x.column === 'u')).toBe(false)
  })
  it('ignores storage.objects (the FROM that is not an arm)', () => {
    expect(pairs.some((x: { table: string }) => x.table === 'objects')).toBe(false)
  })
  it('tolerates extra whitespace, newlines and the optional alias', () => {
    const body = `
      SELECT   regexp_replace(  a_url ,
          '^x',  ''  )   AS   path
        FROM    public.t1  WHERE a_url IS NOT NULL
      UNION SELECT regexp_replace(b_url, '^x')  FROM public.t2
      UNION ALL SELECT   d_url   AS
        ref FROM    public.t4  WHERE d_url IS NOT NULL
      UNION SELECT regexp_replace(u, '^x', '') FROM (SELECT   unnest( c_urls )   AS   u
        FROM   public.t3 WHERE c_urls IS NOT NULL) t WHERE u IS NOT NULL`
    expect(parseReferencedPairs(body)).toEqual(cols('t1.a_url', 't2.b_url', 't4.d_url', 't3.c_urls'))
  })
  it('a pattern containing a doubled quote does not end the string early', () => {
    expect(parseReferencedPairs(`SELECT regexp_replace(a_url, 'it''s ''x''', '') FROM public.t1`)).toEqual(cols('t1.a_url'))
  })
  it('an arm of an unread shape is visible to the census, not silently dropped', () => {
    const body = `${FN_DEF}\n UNION SELECT photo_url FROM public.some_new_table`
    const { seen, parsed } = countArms(body)
    expect(seen).toBeGreaterThan(parsed)
    expect(censusProblems(cols(...Array.from({ length: CANDIDATE_FLOOR }, (_, i) => `t${i}.photo_url`)), parseReferencedPairs(body), body).join())
      .toMatch(/arms but only/)
  })
  it('the real body has no unread arm', () => {
    const { seen, parsed } = countArms(FN_DEF)
    expect(seen).toBe(parsed)
  })
})

describe('parseInventory', () => {
  it('accepts the real inventory file', () => {
    const real = parseInventory(readFileSync(p('../../lib/storage/orphan-photo-ref-inventory.json'), 'utf8'))
    expect(real.skipped.length).toBeGreaterThan(30)
  })
  it('refuses an unsafe identifier', () => {
    expect(() => inv({ skipped: [{ table: 'a; drop', column: 'x', reason: 'other-bucket' }] })).toThrow(/unsafe identifier/)
  })
  it('refuses a reason that is not a reasonCode', () => {
    expect(() => inv({ skipped: [{ table: 'b', column: 'x', reason: 'because' }] })).toThrow(/unknown reason/)
  })
  it('refuses a file without the expected shape', () => {
    expect(() => parseInventory('{"skipped": []}')).toThrow(/expected/)
  })
})

describe('compareInventory', () => {
  const cand = cols('a.photo_url', 'b.logo_url')
  const ref = cols('a.photo_url')
  it('clean when every candidate is read or skipped and every read column exists', () => {
    expect(compareInventory(cand, ref, inv())).toEqual([])
  })
  it('a candidate that is neither read nor skipped is unreferenced', () => {
    expect(compareInventory([...cand, ...cols('c.proof_url')], ref, inv()))
      .toEqual([{ kind: 'unreferenced', table: 'c', column: 'proof_url' }])
  })
  it('a skipped column that no longer exists is stale-skipped', () => {
    expect(compareInventory(cols('a.photo_url'), ref, inv())).toEqual([{ kind: 'stale-skipped', table: 'b', column: 'logo_url' }])
  })
  it('a skipped column the function also reads is reported as both', () => {
    expect(compareInventory(cand, [...ref, ...cols('b.logo_url')], inv())).toEqual([{ kind: 'both', table: 'b', column: 'logo_url' }])
  })
  it('a skipped column listed twice is a duplicate', () => {
    const dup = inv({ skipped: [...INV.skipped, ...INV.skipped] })
    expect(compareInventory(cand, ref, dup)).toEqual([{ kind: 'duplicate', table: 'b', column: 'logo_url' }])
  })
  it('a column the function reads that is in no catalog row is a dangling-reference', () => {
    expect(compareInventory(cand, [...ref, ...cols('a.gone_url')], inv(), [...cand, ...cols('a.id')]))
      .toEqual([{ kind: 'dangling-reference', table: 'a', column: 'gone_url' }])
  })
  it('a column the function reads that exists but is not a candidate is NOT dangling', () => {
    expect(compareInventory(cand, [...ref, ...cols('a.some_uuid')], inv(), [...cand, ...cols('a.some_uuid')])).toEqual([])
  })
  it('a rename shows as the new name unreferenced AND the old name dangling', () => {
    expect(compareInventory(cols('a.zz_photo_url', 'b.logo_url'), ref, inv())).toEqual([
      { kind: 'unreferenced', table: 'a', column: 'zz_photo_url' },
      { kind: 'dangling-reference', table: 'a', column: 'photo_url' },
    ])
  })
  it('reports in the order duplicate, both, unreferenced, stale-skipped, dangling-reference', () => {
    const kinds = compareInventory(cols('x.proof_url'), cols('y.gone_url'), inv({ skipped: [...INV.skipped, ...cols('y.gone_url').map((e) => ({ ...e, reason: 'other-bucket' }))] }))
      .map((f: { kind: string }) => f.kind)
    expect(kinds).toEqual(['both', 'unreferenced', 'stale-skipped', 'stale-skipped', 'dangling-reference'])
  })
  it('the real inventory has no entry that the real function also reads', () => {
    const real = parseInventory(readFileSync(p('../../lib/storage/orphan-photo-ref-inventory.json'), 'utf8'))
    const read = new Set(parseReferencedPairs(FN_DEF).map((x: { table: string; column: string }) => `${x.table}.${x.column}`))
    expect(real.skipped.filter((e: { table: string; column: string }) => read.has(`${e.table}.${e.column}`))).toEqual([])
  })
})

describe('censusProblems', () => {
  it('the newest body reads the app link form; a restatement that drops it is reported', () => {
    const candidates = Array.from({ length: CANDIDATE_FLOOR }, (_, i) => ({ table: 't', column: `photo_${i}` }))
    for (const piece of [APP_LINK_BRANCH, APP_LINK_UNION]) {
      expect(FN_DEF).toContain(piece)
      const without = FN_DEF.split(piece).join('')
      expect(censusProblems(candidates, parseReferencedPairs(without), without)).toEqual([expect.stringContaining('/media/photos/')])
    }
  })
  const manyCands = cols(...Array.from({ length: CANDIDATE_FLOOR }, (_, i) => `t${i}.photo_url`))
  const manyRefs = [...cols(...Array.from({ length: REFERENCED_FLOOR }, (_, i) => `r${i}.photo_url`)), ...REQUIRED_REFS.map(([table, column]) => ({ table, column }))]
  it('passes at the floors with the required references present', () => {
    expect(censusProblems(manyCands, manyRefs)).toEqual([])
  })
  it('fails below the candidate floor', () => {
    expect(censusProblems(manyCands.slice(1), manyRefs).join()).toMatch(/candidate photo columns, below the floor/)
  })
  it('fails below the referenced floor', () => {
    expect(censusProblems(manyCands, manyRefs.slice(3)).join()).toMatch(/below the floor 40/)
  })
  it('fails when a required reference is missing', () => {
    expect(censusProblems(manyCands, manyRefs.filter((r) => r.table !== 'deployment_soundoffs')).join()).toMatch(/deployment_soundoffs\.photo_url/)
  })
  it('passes the real function body', () => {
    expect(censusProblems(manyCands, parseReferencedPairs(FN_DEF), FN_DEF)).toEqual([])
  })
})

describe('buildCandidatesSql', () => {
  const sql = buildCandidatesSql()
  it('reads public base tables and partitioned tables only, skipping throwaway _snap_ copies', () => {
    expect(sql).toMatch(/relkind IN \('r', 'p'\)/)
    expect(sql).toMatch(/nspname = 'public'/)
    expect(sql).toMatch(/\^_snap_/)
  })
  it('covers text, text[], varchar and jsonb columns', () => {
    for (const t of ["'text'::regtype", "'_text'::regtype", "'varchar'::regtype", "'jsonb'::regtype"]) expect(sql).toContain(t)
  })
  it('carries the name pattern and returns the function body from the same query', () => {
    expect(sql).toContain(NAME_PATTERN)
    expect(sql).toMatch(/pg_get_functiondef\('public\.get_orphan_storage_paths\(integer\)'::regprocedure\)/)
  })
  it('returns every column of the tables the function reads, so a dangling reference is provable', () => {
    expect(sql).toMatch(/regexp_matches\(/)
    expect(sql).toMatch(/'column'/)
  })
})

describe('NAME_PATTERN', () => {
  const re = new RegExp(NAME_PATTERN)
  it.each(['photo_url', 'photo_urls', 'video_urls', 'attachment_url', 'ml_birth_cert_url', 'pdf_path', 'evidence', 'signature_text', 'google_form_name', 'proof_ticket_url', 'cctv_form_url'])('matches %s', (c) => {
    expect(re.test(c)).toBe(true)
  })
  it.each(['id', 'full_name', 'photographer', 'status', 'created_at', 'transform'])('does not match %s', (c) => {
    expect(re.test(c)).toBe(false)
  })
})

describe('encoded_photo_object_names() pattern (the names getPublicUrl leaves un-encoded)', () => {
  // The pattern lives in the SQL function only, so it is read out of the newest migration that defines it.
  const head = 'CREATE OR REPLACE FUNCTION public.encoded_photo_object_names()'
  const newest = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort().reverse()
    .map((f) => readFileSync(MIGRATIONS + f, 'utf8')).find((s) => s.includes(head))!
  const body = newest.slice(newest.indexOf(head), newest.indexOf('$function$;', newest.indexOf(head)))
  const pattern = body.match(/o\.bucket_id = 'photos' AND o\.name !~ '((?:[^']|'')*)'/)?.[1].replace(/''/g, "'")
  const re = new RegExp(pattern ?? '(?!)')
  it.each(['guard-soundoffs/2026/10/abc-123.jpg', "a/b_c.d~e!f*g'h(i)j;k,l?m:n@o&p=q+r$s#t", 'x/1.JPEG'])('treats %s as clean', (n) => {
    expect(re.test(n)).toBe(true)
  })
  it.each(['guard-soundoffs/selftest/1.my photo', 'guard/ñandú.jpg', 'guard/100%.jpg', 'a/b\\c.jpg', 'a/b"c.jpg', 'a/b<c>.jpg', 'a/b|c.jpg', 'a/b^c.jpg', 'a/b[c].jpg', 'a/b{c}.jpg', 'a/b`c.jpg'])('treats %s as one encodeURI escapes', (n) => {
    expect(re.test(n)).toBe(false)
    // and it really is a name encodeURI would change, so the regex and the browser agree
    expect(encodeURI(n)).not.toBe(n)
  })
  it('agrees with encodeURI on every printable ASCII character', () => {
    for (let c = 0x20; c < 0x7f; c++) {
      const ch = String.fromCharCode(c)
      expect(re.test(`a/${ch}`), `char ${JSON.stringify(ch)}`).toBe(encodeURI(ch) === ch)
    }
  })
  it('is what the catalog query reads: the function, never storage.objects itself (the weekly login cannot)', () => {
    const sql = buildCandidatesSql()
    expect(sql).toContain('FROM public.encoded_photo_object_names()')
    expect(sql).not.toContain('storage.objects')
  })
})

describe('encodedObjectFindings', () => {
  const row = (count: string, names: string[] = []) => ({ kind: 'encoded-object', table: 'objects', column: count, def: JSON.stringify(names) })
  it('is silent when the count is zero', () => {
    expect(encodedObjectFindings([row('0')])).toEqual([])
  })
  it('reports the count and the examples', () => {
    expect(encodedObjectFindings([row('2', ['a/b c', 'a/ñ.jpg'])]))
      .toEqual([{ kind: 'encoded-object-name', table: 'storage.objects', column: 'photos', count: 2, examples: ['a/b c', 'a/ñ.jpg'] }])
  })
  it('throws when the row is missing (a blind query must not read as "none")', () => {
    expect(() => encodedObjectFindings([{ kind: 'candidate', table: 't', column: 'photo_url' }])).toThrow(/blind/)
  })
  it('throws on an unreadable count', () => {
    expect(() => encodedObjectFindings([row('lots')])).toThrow(/unreadable/)
  })
})

// ---- the retirement registry (20261019121900, part R of #1533) -------------------------------------------------------------------
const RETIRE_MIG = readFileSync(p('../../supabase/migrations/20261019121900_storage_retirements.sql'), 'utf8')
type Arm = { table: string; column: string; kind: string }
const registryRowsOfMigration = () => {
  const body = RETIRE_MIG.slice(RETIRE_MIG.indexOf('FROM (VALUES') - 400, RETIRE_MIG.indexOf(') AS r(tbl, col, kind, bucket)'))
  return [...body.matchAll(/\('([a-z0-9_]+)', '([a-z0-9_]+)', '(scalar|array)', '([a-z-]+)'\)/g)].map((m) => ({ table: m[1], column: m[2], kind: m[3], bucket: m[4] }))
}

describe('parseReferencedArms', () => {
  const arms: Arm[] = parseReferencedArms(FN_DEF)
  it('reads 46 arms: 7 unnest (array) and 39 scalar', () => {
    expect(arms).toHaveLength(46)
    expect(arms.filter((a) => a.kind === 'array').map((a) => `${a.table}.${a.column}`).sort()).toEqual([
      'augmentation_reports.photo_urls', 'dar_entries.photo_urls', 'guard_movement_reports.photo_urls', 'guard_uirs.photo_urls',
      'idof_entries.photo_urls', 'sa_critical_incidents.photo_urls', 'sa_critical_incidents.video_urls',
    ])
  })
})

describe('the registry in the migration equals the arms of get_orphan_storage_paths', () => {
  const reg = registryRowsOfMigration()
  const arms: Arm[] = parseReferencedArms(FN_DEF)
  it('holds exactly the 46 arms, with the same kind', () => {
    const k = (a: Arm) => `${a.table}.${a.column}.${a.kind}`
    expect(reg.map(k).sort()).toEqual(arms.map(k).sort())
  })
  it('is photos everywhere except the video_urls arm (videos)', () => {
    expect(reg.filter((r) => r.bucket !== 'photos').map((r) => `${r.table}.${r.column}:${r.bucket}`)).toEqual(['sa_critical_incidents.video_urls:videos'])
  })
  it('attaches the barrier from the registry (one trigger per table, named to sort first) and is VOLATILE', () => {
    expect(RETIRE_MIG).toContain('FROM public.storage_reference_arms() a')
    expect(RETIRE_MIG).toContain(`CREATE TRIGGER ${BARRIER_TRIGGER} BEFORE INSERT OR UPDATE OF`)
    expect(RETIRE_MIG).toMatch(/enforce_storage_ref_not_retired\(\)[\s\S]{0,120}VOLATILE SECURITY DEFINER/)
    expect(RETIRE_MIG).toMatch(/storage_retire_claim\(p_bucket text[\s\S]{0,160}VOLATILE SECURITY DEFINER/)
  })
})

describe('registryFindings', () => {
  const reg = (...rows: string[]) => rows.map((r) => { const [table, column, kind, bucket = 'photos'] = r.split('.'); return { table, column, def: `${kind}|${bucket}` } })
  const arm = (...rows: string[]) => rows.map((r) => { const [table, column, kind] = r.split('.'); return { table, column, kind } })
  const trg = (table: string, over: Record<string, unknown> = {}) => ({
    table,
    def: JSON.stringify({ args: 'photo_url\\000scalar\\000photos\\000', type: 1 | 2 | 4 | 16, enabled: 'O', cols: ['photo_url'], ...over }),
  })
  const arms = arm('a.photo_url.scalar')
  const registry = reg('a.photo_url.scalar')
  it('is clean when registry, function arms and trigger agree', () => {
    expect(registryFindings(arms, registry, [trg('a')])).toEqual([])
  })
  it('registry-missing / registry-extra / registry-kind', () => {
    expect(registryFindings(arm('a.photo_url.scalar', 'b.x_url.scalar'), registry, [trg('a')])).toContainEqual({ kind: 'registry-missing', table: 'b', column: 'x_url' })
    expect(registryFindings(arms, reg('a.photo_url.scalar', 'c.y_url.scalar'), [trg('a'), trg('c', { cols: ['y_url'], args: 'y_url\\000scalar\\000photos\\000' })]))
      .toEqual([{ kind: 'registry-extra', table: 'c', column: 'y_url' }])
    expect(registryFindings(arm('a.photo_url.array'), registry, [trg('a')])).toEqual([{ kind: 'registry-kind', table: 'a', column: 'photo_url' }])
  })
  it('trigger-missing when a registry table has no barrier, trigger-extra when the barrier sits on an unregistered table', () => {
    expect(registryFindings(arms, registry, [])).toEqual([{ kind: 'trigger-missing', table: 'a', column: '-' }])
    expect(registryFindings(arms, registry, [trg('a'), trg('z')])).toEqual([{ kind: 'trigger-extra', table: 'z', column: '-' }])
  })
  it('trigger-type for a disabled, AFTER or DELETE trigger', () => {
    for (const over of [{ enabled: 'D' }, { type: 1 | 4 | 16 }, { type: 1 | 2 | 4 | 16 | 8 }, { type: 2 | 4 | 16 }]) {
      expect(registryFindings(arms, registry, [trg('a', over)])).toEqual([{ kind: 'trigger-type', table: 'a', column: '-' }])
    }
  })
  it('trigger-columns / trigger-args when the trigger watches or carries other columns', () => {
    const two = reg('a.photo_url.scalar', 'a.photo_urls.array')
    const twoArms = arm('a.photo_url.scalar', 'a.photo_urls.array')
    const narrow = registryFindings(twoArms, two, [trg('a')])
    expect(narrow).toContainEqual({ kind: 'trigger-columns', table: 'a', column: 'photo_urls' })
    expect(narrow).toContainEqual({ kind: 'trigger-args', table: 'a', column: 'photo_urls' })
    expect(registryFindings(arms, registry, [trg('a', { cols: ['zz_photo_url'] })])).toEqual([
      { kind: 'trigger-columns', table: 'a', column: 'photo_url' }, { kind: 'trigger-columns', table: 'a', column: 'zz_photo_url' },
    ])
    expect(registryFindings(arms, registry, [trg('a', { args: 'photo_url\\000array\\000photos\\000' })])).toEqual([{ kind: 'trigger-args', table: 'a', column: 'photo_url' }])
    expect(registryFindings(arms, registry, [trg('a', { args: 'photo_url\\000scalar\\000videos\\000' })])).toEqual([{ kind: 'trigger-args', table: 'a', column: 'photo_url' }])
  })
  it('a malformed argument list (not column/kind/bucket triples) is reported', () => {
    expect(registryFindings(arms, registry, [trg('a', { args: 'photo_url\\000scalar\\000' })]).map((f: { kind: string }) => f.kind)).toContain('trigger-args')
  })
})

describe('registryCensusProblems', () => {
  const many = Array.from({ length: REGISTRY_FLOOR }, (_, i) => ({ table: `r${i}`, column: 'photo_url' }))
  const withRequired = [...many, ...REQUIRED_REFS.map(([table, column]) => ({ table, column }))]
  it('passes at the floor with the required references and a trigger', () => {
    expect(registryCensusProblems(withRequired, [{ table: 'a' }])).toEqual([])
  })
  it('fails below the floor, without a required reference, and without any trigger', () => {
    expect(registryCensusProblems(withRequired.slice(0, 5), [{ table: 'a' }]).join()).toMatch(/below the floor/)
    expect(registryCensusProblems(many, [{ table: 'a' }]).join()).toMatch(/required reference guard_soundoffs\.photo_url/)
    expect(registryCensusProblems(withRequired, []).join()).toMatch(/no a_storage_ref_not_retired trigger/)
  })
})

describe('buildCandidatesSql (retirement rows)', () => {
  const sql = buildCandidatesSql()
  it('reads the registry function and every barrier trigger with its arguments and UPDATE OF columns', () => {
    expect(sql).toContain('public.storage_reference_arms()')
    expect(sql).toContain("t.tgname = 'a_storage_ref_not_retired'")
    expect(sql).toMatch(/encode\(t\.tgargs, 'escape'\)/)
    expect(sql).toMatch(/t\.tgattr::int2\[\]/)
  })
})
