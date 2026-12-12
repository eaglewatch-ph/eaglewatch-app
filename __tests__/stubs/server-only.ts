// Vitest stub for Next.js's `server-only` package.
//
// `server-only` is Next's build-time guard that throws during client
// bundling — at runtime it's an empty module. Vitest doesn't ship with
// it (it isn't in package.json), so tests that pull in any code that
// imports it (e.g. lib/notifications/email.ts via
// lib/guard-requests/notifications.ts) blow up on import-resolve.
// This stub gives Vitest something to resolve to.
export {}
