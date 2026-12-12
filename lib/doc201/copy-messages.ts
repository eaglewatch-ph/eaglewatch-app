// lib/doc201/copy-messages.ts
// Fixed user-facing sentences of the hard / soft copy actions. Plain module (the action files are 'use server' and may export only
// async functions), shared by lib/employees/documents.ts and lib/doc201/copy-actions.ts.

/** A compare-and-swap on the document version (generation) missed: the document changed since the caller loaded it. */
export const STALE_DOCUMENT_ERROR = 'This document changed since you opened it — refreshed'

/** Loose uuid shape check for ids that arrive from the client before they reach a uuid column or a CAS key. */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
