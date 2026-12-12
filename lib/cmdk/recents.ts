// lib/cmdk/recents.ts
//
// Cmd-K recents, one list per USER (cmdk:recents:<userId>) — the palette now
// serves every role, and one device is often shared. The old device-wide key
// is deleted on first read, never migrated: it may hold another person's
// history. Entries are REFERENCES ({kind, id, timestamp}); labels, hrefs and
// command actions are looked up fresh from the current registry at read time
// (a stored command lost its action in JSON, so a recent "Keyboard shortcuts"
// used to do nothing). People/site hits keep their label/href (admins only).
import type { PaletteCommand, PaletteItem, PalettePage, RecentItem, RecentRef } from './types'
import { readStorageJson, writeStorageJson, removeStorage } from '@/lib/safe-storage'
import { pageMeta } from './match'

export const LEGACY_RECENTS_KEY = 'cmdk:recents'
export const MAX_RECENTS = 8
const keyFor = (userId: string) => `${LEGACY_RECENTS_KEY}:${userId}`
const ENTITY_KINDS = new Set(['employee', 'detachment', 'client'])

function parseRef(r: unknown): RecentRef | null {
  if (!r || typeof r !== 'object') return null
  const o = r as Record<string, unknown>
  if (typeof o.id !== 'string' || typeof o.timestamp !== 'number') return null
  if (o.kind === 'page' || o.kind === 'command') return { kind: o.kind, id: o.id, timestamp: o.timestamp }
  if (typeof o.kind === 'string' && ENTITY_KINDS.has(o.kind) && typeof o.label === 'string' && typeof o.href === 'string') {
    return {
      kind: o.kind as 'employee' | 'detachment' | 'client', id: o.id, label: o.label, href: o.href, timestamp: o.timestamp,
      ...(typeof o.meta === 'string' ? { meta: o.meta } : {}),
    }
  }
  return null
}

export function readRecentRefs(userId: string): RecentRef[] {
  removeStorage(LEGACY_RECENTS_KEY)
  const parsed = readStorageJson<unknown>(keyFor(userId), null)
  if (!Array.isArray(parsed)) return []
  return parsed.map(parseRef).filter((r): r is RecentRef => r !== null)
}

export function toRecentRef(item: PaletteItem, timestamp: number): RecentRef {
  if (item.kind === 'page' || item.kind === 'command') return { kind: item.kind, id: item.id, timestamp }
  return { kind: item.kind, id: item.id, label: item.label, href: item.href ?? '', timestamp, ...(item.meta ? { meta: item.meta } : {}) }
}

export function writeRecent(userId: string, ref: RecentRef): void {
  const same = (r: RecentRef) => r.kind === ref.kind && r.id === ref.id
  const next = [ref, ...readRecentRefs(userId).filter((r) => !same(r))].slice(0, MAX_RECENTS)
  // Quota / disabled / denied — silently dropped. Cmd-K still works without recents.
  writeStorageJson(keyFor(userId), next)
}

export function resolveRecents(
  refs: RecentRef[],
  ctx: { pages: ReadonlyArray<PalettePage>; commands: ReadonlyArray<PaletteCommand>; entities: boolean },
): RecentItem[] {
  const out: RecentItem[] = []
  for (const r of refs) {
    if (r.kind === 'page' || r.kind === 'command') {
      if (r.kind === 'page') {
        const p = ctx.pages.find((x) => x.href === r.id)
        if (p) out.push({ id: p.href, label: p.label, meta: pageMeta(p), kind: 'page', href: p.href, timestamp: r.timestamp })
      } else {
        const c = ctx.commands.find((x) => x.id === r.id)
        if (c) out.push({ id: c.id, label: c.label, kind: 'command', href: c.href, timestamp: r.timestamp })
      }
    } else if (ctx.entities && 'href' in r && r.href) {
      out.push({ id: r.id, label: r.label, meta: r.meta, kind: r.kind, href: r.href, timestamp: r.timestamp })
    }
  }
  return out
}

export function clearRecents(userId: string): void {
  removeStorage(keyFor(userId))
}
