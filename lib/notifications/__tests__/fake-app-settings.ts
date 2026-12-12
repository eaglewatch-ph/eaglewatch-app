// In-memory stand-in for the `app_settings` table (key/value text) with failure injection, shared by the emailed-notice tests and the
// cron route tests that exercise the cursor + marker pair over several runs. Supports exactly what the call sites use:
// select('value').eq('key', k).maybeSingle(), select('key, value').in('key', ks), upsert(row | rows, { onConflict }) and the conditional
// update({ value }).eq('key', k).eq('value', expected).select('key') (matches a row only while it still holds `expected`).
export type UpsertRow = { key: string; value: string }

export function fakeAppSettings(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial))
  const state = {
    store,
    /** every upsert call, as the array of rows it carried */
    upserts: [] as UpsertRow[][],
    failRead: false,
    /** fail a single-row read for just these keys (the cursor read keeps working) */
    failReadWhen: (_key: string) => false,
    throwRead: false,
    /** return an error for an upsert when this says so (default: never) */
    failUpsert: (_rows: UpsertRow[]) => false,
    /** make the conditional update fail (a database error) */
    failUpdate: false,
  }
  const table = {
    select: () => {
      let keys: string[] = []
      const q = {
        eq: (_c: string, k: string) => { keys = [k]; return q },
        in: (_c: string, ks: string[]) => { keys = ks; return q },
        maybeSingle: async () => {
          if (state.throwRead) throw new Error('boom')
          if (state.failRead || state.failReadWhen(keys[0])) return { data: null, error: { code: 'XX000' } }
          return { data: store.has(keys[0]) ? { value: store.get(keys[0]) } : null, error: null }
        },
        then: (res: (v: unknown) => unknown) => {
          if (state.failRead || keys.some((k) => state.failReadWhen(k))) return res({ data: null, error: { code: 'XX000' } })
          return res({ data: keys.filter((k) => store.has(k)).map((k) => ({ key: k, value: store.get(k) })), error: null })
        },
      }
      return q
    },
    update: (patch: { value: string }) => {
      const f: Record<string, string> = {}
      const u = {
        eq: (c: string, v: string) => { f[c] = v; return u },
        select: async () => {
          if (state.failUpdate) return { data: null, error: { code: '57014', message: 'secret detail' } }
          if (!store.has(f.key) || store.get(f.key) !== f.value) return { data: [], error: null }
          store.set(f.key, patch.value)
          return { data: [{ key: f.key }], error: null }
        },
      }
      return u
    },
    upsert: async (rows: UpsertRow | UpsertRow[], opts?: { ignoreDuplicates?: boolean }) => {
      const list = Array.isArray(rows) ? rows : [rows]
      state.upserts.push(list)
      if (state.failUpsert(list)) return { error: { code: '57014', message: 'secret detail' } }
      for (const r of list) if (!(opts?.ignoreDuplicates && store.has(r.key))) store.set(r.key, r.value)
      return { error: null }
    },
  }
  // state IS the returned object, so tests can flip failRead / failUpsert on it directly.
  return Object.assign(state, { table, get: (k: string) => store.get(k), from: (t: string) => { if (t !== 'app_settings') throw new Error(`unexpected table ${t}`); return table } })
}
