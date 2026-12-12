// components/admin/queue-page/page-size-memory.ts
//
// Storage-key helper for QueuePageShell's opt-in "remember rows-per-page"
// feature (config.rememberPageSize). The restore/persist mechanics + the
// clamp-to-allowlist check live in the shared `useRememberedPageSize` hook
// (lib/ui/use-remembered-page-size.ts) — this file only owns the naming
// convention so it's consistent (and independently testable) alongside
// QueuePageShell's other localStorage keys (`queue-cols:`, `queue-view:`,
// `queue-card-cols:`).

/** Same scoping convention as `queue-cols:`/`queue-view:`/`queue-card-cols:`
 *  in QueuePageShell.tsx — namespaced by `config.storageKey ?? config.title`. */
export function pageSizeStorageKey(storageKeyOrTitle: string): string {
  return `queue-per-page:${storageKeyOrTitle}`
}
