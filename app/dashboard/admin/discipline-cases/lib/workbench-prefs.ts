// localStorage persistence for the Discipline workbench filters, so the page
// reopens where the admin left off. The CaseExplorer orchestrates the "URL wins"
// rule (it only hydrates from storage when the initial URL carried no workbench
// param); these are the thin, SSR-safe read/write/sanitize helpers it calls from
// effects. Modeled on lib/use-table-view.ts (load after mount, swallow failures).

export type StoredWorkbenchPrefs = {
  tab: 'deviation' | 'rbtd'
  q: string
  status: string
  source: string
  det: string
  sup: string
  /** Sort serialized as `key:dir` ('' = default). */
  sort: string
}

const STR_KEYS = ['q', 'status', 'source', 'det', 'sup', 'sort'] as const

function asString(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

/** Coerce an arbitrary parsed value into valid prefs, or null if it isn't an
 *  object at all (corrupt / legacy storage). Defensive: localStorage is untrusted. */
export function sanitizeWorkbenchPrefs(raw: unknown): StoredWorkbenchPrefs | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  const out = {
    tab: o.tab === 'rbtd' ? 'rbtd' : 'deviation',
  } as StoredWorkbenchPrefs
  for (const k of STR_KEYS) out[k] = asString(o[k])
  return out
}

export function readWorkbenchPrefs(storageKey: string): StoredWorkbenchPrefs | null {
  try {
    const raw = localStorage.getItem(storageKey)
    if (!raw) return null
    return sanitizeWorkbenchPrefs(JSON.parse(raw))
  } catch {
    return null
  }
}

export function writeWorkbenchPrefs(storageKey: string, prefs: StoredWorkbenchPrefs): void {
  try {
    localStorage.setItem(storageKey, JSON.stringify(prefs))
  } catch {
    /* ignore persistence failures (private mode, quota) */
  }
}
