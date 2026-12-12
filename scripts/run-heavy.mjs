#!/usr/bin/env node
// scripts/run-heavy.mjs - run a heavy check through the machine-wide queue.
//
//   node scripts/run-heavy.mjs [--kind tsc|tsc7|eslint|build] <command> [args...]
//   node scripts/run-heavy.mjs --typecheck [--quick] [--compiler ts5|ts7] [--] [tsc args...]
//
// `--typecheck` is the repo's ONE type-check entry point: it asks scripts/lib/typecheck-compiler.mjs which compiler (TS 7
// by default; TYPECHECK_COMPILER=ts5 or --compiler ts5 = the TS 5.9 rollback) and which arguments, then queues and runs that
// exactly like any other command. Extra arguments (`--diagnostics`, `--version`) go to the compiler untouched. A missing
// compiler install exits 69 with "run npm ci", never a stack trace.
//
// `npm run typecheck`, `lint:hooks` and `build` go through here, as do the
// direct tsc / next build launches in scripts/verify.mjs and
// scripts/smoke-cold-start.mjs. The command waits until its reserved memory and
// cores fit next to the checks already running in ANY worktree of this repo,
// then runs. See scripts/lib/heavy-slots.mjs (design) and heavy-admit.pl (lock).
//
// Outside verify the wait is unbounded and noisy-but-polite (what it waits on,
// then a reminder every 60 s). EW_HEAVY_MAX_WAIT_MS bounds it: on expiry the
// command is NOT run and the exit code is 75 ("queue busy"), distinct from a
// failed check. CI / Vercel / EW_HEAVY_QUEUE=0 / EW_HEAVY_SLOTS=0 skip the queue.
//
// The command is spawned without a shell, stdio inherited, so output, colours,
// extra args and NODE_OPTIONS pass through (see below for the one addition). node_modules/.bin is put on
// PATH so `tsc`, `eslint` and `next` resolve outside npm too. The exit code is
// the command's (a signal becomes 128 + n).
//
// NODE_OPTIONS is untouched except for `tsc` (TS 5.9): it gets --max-old-space-size=6144 unless the caller already set a
// heap size (an explicit value always wins), so `npm run typecheck` no longer runs out of memory on node's default
// heap. It is only a limit, so it applies with the queue bypassed (CI, EW_HEAVY_QUEUE=0) too.

import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import {
  REPO_ROOT, admitArgv, bypassedByEnv, budgetFor, costFor, findPerl, goMaxProcsFor, heapNodeOptions, inferKind, maxWaitMs,
  resolveQueueDir, warnNoPerl,
} from './lib/heavy-slots.mjs'
import {
  EXIT_COMPILER_MISSING, missingCompilerMessage, parseTypecheckArgs, selectedCompiler, typecheckPlan,
} from './lib/typecheck-compiler.mjs'

const argv = process.argv.slice(2)
let kind = null
/** @type {string | null} */
let label = null
if (argv[0] === '--typecheck') {
  try {
    const parsed = parseTypecheckArgs(argv.slice(1))
    const compiler = parsed.compiler ?? selectedCompiler(process.env)
    const missing = missingCompilerMessage(compiler, REPO_ROOT)
    if (missing) {
      process.stderr.write(`run-heavy: ${missing}\n`)
      process.exit(EXIT_COMPILER_MISSING)
    }
    const plan = typecheckPlan({ compiler, quick: parsed.quick, root: REPO_ROOT })
    kind = plan.kind
    label = `typecheck (${compiler === 'ts7' ? 'TS 7' : 'TS 5.9'})`
    argv.splice(0, argv.length, plan.command, ...plan.args, ...parsed.extra)
  } catch (e) {
    process.stderr.write(`run-heavy: ${e instanceof Error ? e.message : e}\n`)
    process.exit(2)
  }
} else if (argv[0] === '--kind') {
  kind = argv[1] ?? null
  argv.splice(0, 2)
}
const [command, ...args] = argv
if (!command) {
  process.stderr.write('usage: node scripts/run-heavy.mjs [--kind tsc|tsc7|eslint|build] <command> [args...] | --typecheck [--quick] [--compiler ts5|ts7] [tsc args...]\n')
  process.exit(2)
}
kind ??= inferKind(command, args)
if (!kind || !['tsc', 'tsc7', 'eslint', 'build'].includes(kind)) {
  process.stderr.write(`run-heavy: cannot tell what kind of check "${command}" is; pass --kind tsc|tsc7|eslint|build\n`)
  process.exit(2)
}

const bin = path.join(REPO_ROOT, 'node_modules', '.bin')
const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}` }
const nodeOptions = heapNodeOptions(kind, process.env.NODE_OPTIONS)
if (nodeOptions !== undefined) env.NODE_OPTIONS = nodeOptions
const goMaxProcs = goMaxProcsFor(/** @type {'tsc' | 'tsc7' | 'eslint' | 'build'} */ (kind), process.env.GOMAXPROCS)
if (goMaxProcs !== undefined) env.GOMAXPROCS = goMaxProcs

// Bypass first: CI must never touch fs, git or perl.
let spawnArgs = [command, args]
if (!bypassedByEnv(process.env)) {
  const perl = findPerl(env)
  const dir = perl ? resolveQueueDir(env, process.cwd()) : null
  if (!perl) warnNoPerl()
  if (perl && dir) {
    spawnArgs = [perl, admitArgv({
      mode: 'exec',
      dir,
      kind,
      label: label ?? [command, args[0]].filter(Boolean).join(' '),
      cost: costFor(/** @type {'tsc' | 'tsc7' | 'eslint' | 'build'} */ (kind)),
      budget: budgetFor(process.env),
      maxWaitMs: maxWaitMs(process.env),
      parentPid: process.pid, // perl stops waiting if this wrapper is killed before admission
      rest: [command, ...args],
    })]
  }
}

const child = spawn(spawnArgs[0], spawnArgs[1], { stdio: 'inherit', env })
for (const sig of /** @type {NodeJS.Signals[]} */ (['SIGINT', 'SIGTERM', 'SIGHUP'])) {
  // The child (perl, which becomes the workload) gets the signal; its exit ends us.
  process.on(sig, () => child.kill(sig))
}
child.on('error', (e) => {
  process.stderr.write(`[heavy-check] cannot run ${command}: ${e.message}\n`)
  process.exit(127)
})
child.on('exit', (code, signal) => {
  process.exit(signal ? 128 + (os.constants.signals[signal] ?? 0) : (code ?? 1))
})
