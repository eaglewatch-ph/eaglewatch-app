// lib/ai-grammar/signed-out.ts
// The one sentence for "the session ended" in the AI grammar review path. Shared
// by the gate (ai-grammar-actions.ts) and the review route so a signed-out reply
// reads the same whichever of the two noticed it. No server-only imports: tests
// and the route use it without pulling in the gate.
export const SIGNED_OUT = 'Your session has expired. Reload the page to sign in again.'
