// lib/ddo/generation-error.ts
//
// An error whose message is ALWAYS fixed, user-facing copy (a gate refusal, "Detachment not found.", or a raw DB error already
// redacted through userFacingDbError). createDetachmentDdo throws it; the single-detachment action and the bulk runner show its
// message, and replace any other exception's text with a fixed fallback. Lives here, not in the 'use server' actions file, which
// may export only async functions.
export class DdoGenerationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DdoGenerationError'
  }
}
