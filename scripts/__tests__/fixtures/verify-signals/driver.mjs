// Test driver for scripts/__tests__/verify-signals.test.ts: does what scripts/verify.mjs does at
// its CLI entry point (install the signal forwarding, then run a step through runShellAsync, which
// spawns it detached) without the rest of verify. argv: <step command> <graceMs>.
import { installSignalForwarding } from '../../../lib/verify-signals.mjs'
import { runShellAsync } from '../../../pipeline/lib/proc.mjs'

const [command, graceMs] = process.argv.slice(2)
installSignalForwarding({ graceMs: Number(graceMs) })
console.log('ready')
const r = await runShellAsync(command)
console.log(`step finished with code ${r.code}`)
