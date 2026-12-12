// scripts/check-postgrest-embeds.mjs and scripts/lib/postgrest-embeds.mjs: the extractor, the probe classifier, the
// verdict (baseline / stale / zero probes), and the CLI's refusal modes. The live probe against a replayed stack is run
// by CI (embed-probe.yml) and locally by verify's db-grants step; nothing here needs a network or a database.
import { describe, it, expect, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import {
  classifyProbe,
  collectProbes,
  extractSelects,
  formatCounts,
  isViewName,
  judge,
  probeKey,
  probeOne,
  probeUrl,
  waitForReady,
  wireSelect,
} from '../lib/postgrest-embeds.mjs'

const ex = (src: string) => extractSelects(src, 'x.ts')

describe('extractSelects', () => {
  it('reads a plain literal select', () => {
    const r = ex(`await supabase.from('employees').select('id, full_name').eq('id', 1)`)
    expect(r.found).toMatchObject([{ table: 'employees', select: 'id, full_name', line: 1 }])
    expect(r.unresolved).toEqual([])
  })

  it('reads a no-substitution template literal and a double-quoted one', () => {
    const r = ex('sb.from("a").select("x,y")\nsb.from(`b`).select(`z`)')
    expect(r.found.map((f) => [f.table, f.select])).toEqual([
      ['a', 'x,y'],
      ['b', 'z'],
    ])
  })

  it('reads a multi-line select and collapses its whitespace', () => {
    const r = ex(`sb
      .from('detachments')
      .select(\`
        id,
        name,
        clients ( name )
      \`)
      .order('name')`)
    expect(r.found).toMatchObject([{ table: 'detachments', select: 'id, name, clients ( name )' }])
  })

  it('keeps alias:table!hint(...) and nested embeds as written', () => {
    const sel = 'id, tagger:profiles!tagged_by(full_name), employee:employees!inner(id, detachments!detachment_id(name, clients(name)))'
    const r = ex(`sb.from('non_conforming_tags').select('${sel}')`)
    expect(r.found).toMatchObject([{ table: 'non_conforming_tags', select: sel }])
  })

  it('folds a concatenated select and a same-file const (also inside a template substitution)', () => {
    const r = ex(`
      const COLS = 'id, name'
      sb.from('a').select('id,' + ' name')
      sb.from('b').select(COLS)
      sb.from('c').select(\`\${COLS}, detachments(name)\`)
    `)
    expect(r.found.map((f) => [f.table, f.select])).toEqual([
      ['a', 'id, name'],
      ['b', 'id, name'],
      ['c', 'id, name, detachments(name)'],
    ])
    expect(r.unresolved).toEqual([])
  })

  it('lists a dynamic select as unresolved and does not probe it', () => {
    const r = ex(`
      function f(cols: string) { return sb.from('employees').select(cols) }
      sb.from('a').select(\`id, \${other}\`)
    `)
    expect(r.found).toEqual([])
    expect(r.unresolved).toMatchObject([
      { table: 'employees', reason: 'select is not a literal' },
      { table: 'a', reason: 'select is not a literal' },
    ])
  })

  it('does not trust a const that is redeclared or shadowed by a parameter', () => {
    const r = ex(`
      const COLS = 'id'
      function f() { const COLS = 'other'; return sb.from('a').select(COLS) }
      function g(COLS: string) { return sb.from('b').select(COLS) }
    `)
    expect(r.found).toEqual([])
    expect(r.unresolved).toHaveLength(2)
  })

  it('lists a dynamic table as unresolved', () => {
    const r = ex(`sb.from(tableName).select('id')`)
    expect(r.found).toEqual([])
    expect(r.unresolved).toMatchObject([{ table: null, reason: 'table name is not a literal' }])
  })

  it('skips .rpc( chains and .schema( chains', () => {
    const r = ex(`
      sb.rpc('my_fn', { a: 1 }).select('id, detachments(name)')
      sb.schema('private').from('t').select('id')
    `)
    expect(r.found).toEqual([])
    expect(r.skipped.map((s) => s.why)).toEqual(['rpc', 'schema'])
  })

  it('probes the select after insert/update/upsert/delete too, and through filters and awaits', () => {
    const r = ex(`
      await sb.from('a').insert({ x: 1 }).select('id, detachments(name)').single()
      await (sb as any).from('b').update({ x: 1 }).eq('id', 1).select('id')
    `)
    expect(r.found.map((f) => f.table)).toEqual(['a', 'b'])
  })

  it('ignores a select with no argument, and a select that is not on a .from chain', () => {
    const r = ex(`
      sb.from('a').insert({}).select()
      someQuery.select('id')
      const rows = list.filter(Boolean).select('x')
    `)
    expect(r.found).toEqual([])
    expect(r.unresolved).toEqual([])
  })

  it('is not fooled by comments or strings that look like a query', () => {
    const r = ex(`// sb.from('a').select('x')\nconst s = "sb.from('b').select('y')"`)
    expect(r.found).toEqual([])
  })

  it('parses TSX', () => {
    const r = extractSelects(`export default async function P(){ const {data}=await sb.from('t').select('id'); return <div>{data}</div> }`, 'p.tsx')
    expect(r.found).toHaveLength(1)
  })
})

describe('collectProbes', () => {
  it('dedupes by table + whitespace-collapsed select and keeps every location; views are counted, not probed', () => {
    const a = extractSelects("sb.from('t').select(`a,\n  b`)\nsb.from('v_x').select('id')", 'a.ts')
    const b = extractSelects(`sb.from('t').select('a, b')`, 'b.ts')
    const c = collectProbes([a, b])
    // 'a,\n b' and 'a, b' collapse to the same text
    expect(c.probes).toHaveLength(1)
    expect(c.probes[0].locations).toEqual(['a.ts:1', 'b.ts:1'])
    expect(c.views).toHaveLength(1)
    expect(c.foundCount).toBe(3)
  })

  it('treats v_ names and the two named exceptions as views', () => {
    expect(isViewName('v_overdue_movements')).toBe(true)
    expect(isViewName('detachment_areas')).toBe(true)
    expect(isViewName('employees')).toBe(false)
    expect(isViewName('rev_something')).toBe(false)
  })
})

describe('classifyProbe', () => {
  const json = (status: number, code: string, message = 'm') => ({ status, body: JSON.stringify({ code, message }) })

  it.each([200, 206])('HTTP %i passes', (status) => {
    expect(classifyProbe({ status, body: '[]' })).toEqual({ ok: true })
  })

  it.each([
    [400, 'PGRST100'],
    [400, 'PGRST200'],
    [400, 'PGRST201'],
    [404, 'PGRST205'],
    [400, '42703'],
    [404, '42P01'],
  ])('HTTP %i %s is a schema failure', (status, code) => {
    expect(classifyProbe(json(status, code))).toMatchObject({ ok: false, class: 'schema', code })
  })

  it('401 and 403 are infrastructure failures even with a schema-looking code', () => {
    expect(classifyProbe(json(401, 'PGRST301'))).toMatchObject({ ok: false, class: 'infrastructure', code: 'http-401' })
    expect(classifyProbe(json(403, '42501'))).toMatchObject({ ok: false, class: 'infrastructure', code: 'http-403' })
    expect(classifyProbe(json(403, 'PGRST200'))).toMatchObject({ class: 'infrastructure' })
  })

  it('5xx is an infrastructure failure, even carrying a schema code', () => {
    expect(classifyProbe(json(500, 'XX000'))).toMatchObject({ class: 'infrastructure', code: 'http-500' })
    expect(classifyProbe(json(503, '42703'))).toMatchObject({ class: 'infrastructure' })
  })

  it('a timeout or transport error is an infrastructure failure', () => {
    expect(classifyProbe({ error: 'timeout' })).toMatchObject({ ok: false, class: 'infrastructure', code: 'timeout' })
    expect(classifyProbe({ error: 'transport' })).toMatchObject({ ok: false, class: 'infrastructure', code: 'transport' })
  })

  it('a non-JSON error body is an infrastructure failure', () => {
    expect(classifyProbe({ status: 400, body: '<html>bad gateway</html>' })).toMatchObject({ class: 'infrastructure', code: 'non-json' })
    expect(classifyProbe({ status: 400, body: '' })).toMatchObject({ class: 'infrastructure', code: 'non-json' })
  })

  it('an unknown or missing error code is an infrastructure failure, never a schema one', () => {
    expect(classifyProbe(json(400, 'PGRST999'))).toMatchObject({ class: 'infrastructure', code: 'PGRST999' })
    expect(classifyProbe(json(400, '22P02'))).toMatchObject({ class: 'infrastructure' })
    expect(classifyProbe({ status: 400, body: '{"message":"x"}' })).toMatchObject({ class: 'infrastructure', code: 'no-code' })
    expect(classifyProbe({ status: 400, body: '[]' })).toMatchObject({ class: 'infrastructure', code: 'no-code' })
  })

  it('a redirect or informational status is not a pass', () => {
    expect(classifyProbe({ status: 301, body: '' })).toMatchObject({ ok: false })
    expect(classifyProbe({ status: 100, body: '' })).toMatchObject({ ok: false, class: 'infrastructure' })
  })
})

describe('probe request', () => {
  it('sends the whitespace-stripped select, limit=0, and the key as apikey + bearer', async () => {
    expect(wireSelect('employees ( id,\n full_name ),\n "a b"')).toBe('employees(id,full_name),"a b"')
    const url = probeUrl('http://127.0.0.1:54321/', 'detachments', 'id, clients ( name )')
    expect(url).toBe('http://127.0.0.1:54321/rest/v1/detachments?select=id%2Cclients(name)&limit=0')
    const fetchImpl = vi.fn(async () => new Response('[]', { status: 200 }))
    const r = await probeOne({ base: 'http://127.0.0.1:54321', key: 'K', table: 't', select: 'id', fetchImpl: fetchImpl as unknown as typeof fetch })
    expect(r).toEqual({ status: 200, body: '[]' })
    const [calledUrl, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(calledUrl).toContain('/rest/v1/t?select=id&limit=0')
    expect(init.headers).toMatchObject({ apikey: 'K', Authorization: 'Bearer K' })
  })

  it('maps an abort to timeout and any other throw to transport; never throws', async () => {
    const abort = vi.fn(async () => {
      throw Object.assign(new Error('x'), { name: 'AbortError' })
    })
    const down = vi.fn(async () => {
      throw new TypeError('fetch failed')
    })
    const args = { base: 'http://127.0.0.1:1', key: 'K', table: 't', select: 'id' }
    expect(await probeOne({ ...args, fetchImpl: abort as unknown as typeof fetch })).toEqual({ error: 'timeout' })
    expect(await probeOne({ ...args, fetchImpl: down as unknown as typeof fetch })).toEqual({ error: 'transport' })
  })

  it('waitForReady retries a known-good probe and gives up after the budget', async () => {
    const sleep = vi.fn(async () => {})
    let n = 0
    const flaky = async () => (++n < 3 ? { error: 'transport' } : { status: 200, body: '[]' })
    expect(await waitForReady({ probe: flaky, tries: 10, delayMs: 5, sleep })).toBe(true)
    expect(n).toBe(3)
    expect(sleep).toHaveBeenCalledTimes(2)

    const never = vi.fn(async () => ({ status: 503, body: '' }))
    const sleep2 = vi.fn(async () => {})
    expect(await waitForReady({ probe: never, tries: 10, delayMs: 5, sleep: sleep2 })).toBe(false)
    expect(never).toHaveBeenCalledTimes(10)
    expect(sleep2).toHaveBeenCalledTimes(9)
  })
})

describe('judge', () => {
  const P = (table: string, select: string) => ({ table, select, locations: [`app/${table}.ts:1`] })
  const pass = { ok: true }
  const schema = (code = 'PGRST200') => ({ ok: false, class: 'schema', code, detail: 'd' })
  const infra = { ok: false, class: 'infrastructure', code: 'http-500', detail: 'HTTP 500' }
  const run = (probes: ReturnType<typeof P>[], results: Record<string, unknown>, baseline: unknown[] = []) =>
    judge({
      probes,
      outcomes: new Map(probes.map((p) => [probeKey(p.table, p.select), results[p.table] ?? pass])) as never,
      baseline: baseline as never,
    })

  it('is clean when everything passes', () => {
    const v = run([P('a', 'id'), P('b', 'id')], {})
    expect(v.ok).toBe(true)
    expect(v.counts).toMatchObject({ probed: 2, passed: 2, baselined: 0, failed: 0 })
    expect(formatCounts(v.counts)).toBe('extracted 2 / probed 2 / passed 2 / baselined 0 / unresolved 0 / failed 0')
  })

  it('fails a new schema failure', () => {
    const v = run([P('a', 'id'), P('b', 'x(y)')], { b: schema() })
    expect(v.ok).toBe(false)
    expect(v.newSchema).toHaveLength(1)
    expect(v.counts.failed).toBe(1)
  })

  it('passes a schema failure that is baselined (whitespace-insensitive), and counts it', () => {
    const v = run([P('a', 'id'), P('b', 'x,  y')], { b: schema('42703') }, [{ table: 'b', select: 'x, y', reason: 'no column' }])
    expect(v.ok).toBe(true)
    expect(v.counts).toMatchObject({ passed: 1, baselined: 1, failed: 0 })
  })

  it('an infrastructure failure is never excused by the baseline', () => {
    const v = run([P('a', 'id'), P('b', 'y')], { b: infra }, [{ table: 'b', select: 'y', reason: 'because' }])
    expect(v.ok).toBe(false)
    expect(v.infra).toHaveLength(1)
    expect(v.baselined).toHaveLength(0)
  })

  it('a baselined entry that now passes is stale and fails', () => {
    const v = run([P('a', 'id')], {}, [{ table: 'a', select: 'id', reason: 'was broken' }])
    expect(v.ok).toBe(false)
    expect(v.stale).toMatchObject([{ table: 'a', why: 'now passes' }])
  })

  it('a baselined entry whose select is gone from the code is stale and fails', () => {
    const v = run([P('a', 'id')], {}, [{ table: 'gone', select: 'x', reason: 'r' }])
    expect(v.ok).toBe(false)
    expect(v.stale).toMatchObject([{ table: 'gone', why: 'no longer appears in app/ or lib/' }])
  })

  it('a baseline entry with no reason (or no select) fails', () => {
    expect(run([P('a', 'id'), P('b', 'y')], { b: schema() }, [{ table: 'b', select: 'y', reason: '  ' }]).ok).toBe(false)
    expect(run([P('a', 'id')], {}, [{ table: 'b' }]).problems).toHaveLength(1)
  })

  it('zero probes, or zero successful probes, fails', () => {
    expect(run([], {}).ok).toBe(false)
    expect(run([], {}).noSuccess).toBe(true)
    const v = run([P('b', 'y')], { b: schema() }, [{ table: 'b', select: 'y', reason: 'r' }])
    expect(v.noSuccess).toBe(true)
    expect(v.ok).toBe(false)
  })

  it('a probe with no recorded outcome fails as infrastructure', () => {
    const v = judge({ probes: [P('a', 'id'), P('b', 'y')], outcomes: new Map([[probeKey('a', 'id'), pass]]) as never, baseline: [] })
    expect(v.ok).toBe(false)
    expect(v.infra[0]).toMatchObject({ table: 'b', code: 'not-probed' })
  })

  it('unresolved selects are counted in extracted/unresolved but never fail the run', () => {
    const v = judge({
      probes: [P('a', 'id')],
      outcomes: new Map([[probeKey('a', 'id'), pass]]) as never,
      baseline: [],
      unresolved: [{ file: 'f.ts', line: 1, table: 'a', reason: 'select is not a literal' }] as never,
      foundCount: 3,
    })
    expect(v.ok).toBe(true)
    expect(v.counts).toMatchObject({ extracted: 4, probed: 1, unresolved: 1 })
  })
})

describe('check-postgrest-embeds.mjs CLI', () => {
  const run = (env: Record<string, string>) =>
    spawnSync('node', ['scripts/check-postgrest-embeds.mjs'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env } as unknown as NodeJS.ProcessEnv,
    })

  it('exits 2 without a stack URL and key', () => {
    const r = run({})
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('SUPABASE_SERVICE_ROLE_KEY')
  }, 60_000)

  it('refuses a non-loopback URL before sending anything', () => {
    const r = run({ SUPABASE_URL: 'https://example.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'k' })
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('not a loopback address')
  }, 60_000)

  it('--extract-only finds the real tree (census floor) with no network', () => {
    // Start reading only after the script has written everything: the listing is far past the
    // 64 KB pipe buffer, so an exit before stdout drains cuts it off (CI got ~64 KB with
    // process.exit). The reader's delay must outlast the extraction for that to show.
    const r = spawnSync('bash', ['-c', 'set -o pipefail; node scripts/check-postgrest-embeds.mjs --extract-only | (sleep 8; cat)'], { cwd: process.cwd(), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout.length).toBeGreaterThan(70 * 1024)
    expect(r.stdout).toMatch(/scanned \d+ files in app, lib: \d+ literal selects/)
    // the Stores master list's temp_out_guards -> detachments embed (#1553) is among the probes
    expect(r.stdout).toMatch(/^temp_out_guards\t.*detachments/m)
  }, 60_000)
})
