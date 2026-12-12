// lib/uir-stats/queue-link.ts
// "Open in queue" from the Statistics explorer.
//
// Two things were wrong with the one-line href this replaces. The queue is
// per client and `/dashboard/reports/securityassistant/uir` IS the McDonald's
// one (lib/uir/sections.ts keeps it at the bare path because every existing UIR
// deep link points there), so a drill into a Planet Sports site opened
// McDonald's — hard-scoped, so the site you clicked was not even in it. And the
// link carried only `from`/`to`, dropping the store and SA the queue does read
// (parseUirQueueParams, lib/uir/queue-filters.ts).
//
// Pure, and it takes `clients` structurally rather than importing
// lib/uir-stats/options.ts, which is `server-only`.
import { UIR_SECTIONS, type UirSectionDef } from '@/lib/uir/sections'
import type { UirStatsParams } from './params'

export type QueueLink = { key: string; label: string; href: string }

/** The section whose hard client scope matches this client name; the catch-all otherwise. */
export function uirSectionForClientName(name: string): UirSectionDef {
  const want = name.trim().toLowerCase()
  return (
    Object.values(UIR_SECTIONS).find((s) => s.clientName !== null && s.clientName.toLowerCase() === want)
    ?? UIR_SECTIONS.other
  )
}

/**
 * Only what the queue actually parses. `guard` is deliberately dropped: the
 * queue's `guard` is a free-text name search, the stats one is an employee id,
 * so passing it through would filter the queue to nothing.
 */
function queueQuery(p: UirStatsParams): string {
  const sp = new URLSearchParams({ from: p.from, to: p.to })
  if (p.store) sp.set('store', p.store)
  if (p.sa) sp.set('sa', p.sa)
  return sp.toString()
}

/**
 * One link when the view names a client, one per section when it does not —
 * Statistics is a cross-client explorer, so "all clients" genuinely has no
 * single queue, and silently picking one is how this bug started.
 */
export function uirQueueLinks(p: UirStatsParams, opts: { clients: { id: string; name: string }[] }): QueueLink[] {
  const q = queueQuery(p)
  const name = p.client ? opts.clients.find((c) => c.id === p.client)?.name ?? null : null
  if (name !== null) {
    const s = uirSectionForClientName(name)
    return [{ key: s.key, label: 'Open in queue', href: `${s.basePath}?${q}` }]
  }
  return Object.values(UIR_SECTIONS).map((s) => ({ key: s.key, label: s.label, href: `${s.basePath}?${q}` }))
}
