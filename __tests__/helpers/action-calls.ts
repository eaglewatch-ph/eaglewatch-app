// The analyzer lives in scripts/lib/action-calls.mjs so node scripts (scripts/check-push-revalidate.mjs) can use it
// too; this module keeps the import path the single-render tests have always used.
export { analyzeFile, analyzeModule } from '../../scripts/lib/action-calls.mjs'

// A call site, or a bare-identifier REFERENCE to a function; see scripts/lib/action-calls.mjs.
export type CallSite = {
  callee: string
  receiver: string
  revalidateFalse: boolean
  revalidateArg: 'true' | 'false' | 'other' | 'forwarded' | null
  viaProperty: boolean
  byReference: boolean
  guards: string[]
}
