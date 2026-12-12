// scripts/lib/typecheck-compiler.mjs
//
// Which TypeScript compiler runs the repo's type-check, and with what arguments. ONE answer for every caller:
// `npm run typecheck` (CI's `tsc --noEmit` step too), scripts/verify.mjs (full and quick) and the heavy-check benchmark all
// ask scripts/run-heavy.mjs --typecheck, which asks this module (#2992).
//
// WHY TWO COMPILERS. The type-check is the ONLY type gate (next.config.ts sets ignoreBuildErrors). TS 5.9 on this program
// needs ~6 GB of heap and ~2.5 CI minutes and has crept to 96% of its limit; the native TS 7 compiler does the same
// program in ~15-20 s at ~5.2 GB RSS (measured on a Mac, cold, `--checkers 1`). TS 7 is installed as the alias
// `typescript7` (package.json) NEXT TO the root `typescript` (stays 5.9: 32 repo guards use its compiler API, which TS 7's
// package does not export). The 5.9 compiler remains the SHORT-LIVED rollback (`npm run typecheck:ts5` or
// TYPECHECK_COMPILER=ts5): it already sits near its heap limit, so the lever after it is splitting the program, not
// raising its heap again. Both are always called by explicit path, never by the `.bin/tsc` name: an incremental
// `npm install` of the alias re-points `.bin/tsc` at TS 7 (a clean `npm ci` does not), so that name is not trustworthy.
//
// CACHE POLICY. TS 7 always runs `--incremental false` (a cold run costs seconds; tsconfig.json has `incremental: true`, whose
// default would drop a tsconfig.tsbuildinfo that TS 5.9 and TS 7 would keep overwriting with incompatible formats). Only the
// TS 5.9 quick plan keeps its `.verify/tsbuildinfo` cache.

import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

/** @typedef {'ts5' | 'ts7'} Compiler */

export const COMPILERS = /** @type {const} */ (['ts5', 'ts7'])
export const DEFAULT_COMPILER = /** @type {Compiler} */ ('ts7')

/**
 * Checker threads for TS 7. One constant for CI, verify, local runs and the benchmark. Cold, full project, measured on a Mac
 * (plan #2992): 1 checker = 5.2 GB RSS / 2.0 cores / 17.6 s; 2 checkers = 5.9 GB / 3.6 cores / 11.0 s. One checker is the
 * default because the 8 GB CI runner and a shared Mac both pay for memory first. The runner trial (2026-12-11) chose it: 2 checkers
 * missed the 1,500 MB headroom bar 3 of 3 times on the runner; 1 checker leaves about 1.9 GB.
 */
export const TS7_CHECKERS = 1

/** Exit code when the selected compiler is not installed (EX_UNAVAILABLE): distinct from a type error (2) and a busy queue (75). */
export const EXIT_COMPILER_MISSING = 69

/**
 * The compiler the environment asks for: TYPECHECK_COMPILER=ts5|ts7, else the default. An unknown value throws (a typo must
 * not silently run the other compiler on the only type gate).
 * @param {Record<string, string | undefined>} env
 * @returns {Compiler}
 */
export function selectedCompiler(env) {
  const raw = (env.TYPECHECK_COMPILER ?? '').trim()
  if (raw === '') return DEFAULT_COMPILER
  if (raw === 'ts5' || raw === 'ts7') return raw
  throw new Error(`TYPECHECK_COMPILER must be ts5 or ts7, got "${raw}"`)
}

/** Where each compiler's launcher lives, relative to the repo root (explicit paths, never `.bin/tsc`). */
export const COMPILER_ENTRY = /** @type {const} */ ({
  ts5: ['node_modules', 'typescript', 'bin', 'tsc'],
  ts7: ['node_modules', 'typescript7', 'bin', 'tsc'],
})

/**
 * The native TS 7 executable (same resolution as typescript7/lib/getExePath.js: the platform package `@typescript/typescript-<os>-<cpu>`
 * next to or under the alias); null when it is not installed. The queue must launch THIS file, never the node launcher: on Node >= 22.15
 * the launcher process.execve()s the native binary, and that exec drops the queue's inherited flock, so the 6000 MB reservation would
 * vanish while the compiler still runs (#2992 R1-B1).
 * @param {string} root repo root ('' = the current directory)
 * @returns {string | null}
 */
export function resolveTs7Exe(root) {
  try {
    const aliasPkg = path.join(path.resolve(root || '.'), 'node_modules', 'typescript7', 'package.json')
    const platformPkg = createRequire(aliasPkg).resolve(`@typescript/typescript-${process.platform}-${process.arch}/package.json`)
    const exe = path.join(path.dirname(platformPkg), 'lib', process.platform === 'win32' ? 'tsc.exe' : 'tsc')
    return fs.existsSync(exe) ? exe : null
  } catch {
    return null
  }
}

/**
 * The heavy-check kind, the command and the arguments for one type-check run (extra caller args are appended by the caller).
 * TS 7 runs as the native executable itself (see resolveTs7Exe); it falls back to the node launcher only when the executable is
 * missing, a state run-heavy.mjs stops on (exit 69) before it ever launches.
 * @param {{ compiler: Compiler, quick?: boolean, root?: string }} o `root`: prefix for the launcher path ('' = relative)
 * @returns {{ kind: 'tsc' | 'tsc7', command: string, args: string[] }}
 */
export function typecheckPlan({ compiler, quick = false, root = '' }) {
  const entry = path.join(root, ...COMPILER_ENTRY[compiler])
  if (compiler === 'ts7') {
    const flags = ['--noEmit', '--incremental', 'false', '--checkers', String(TS7_CHECKERS)]
    const exe = resolveTs7Exe(root)
    return exe ? { kind: 'tsc7', command: exe, args: flags } : { kind: 'tsc7', command: 'node', args: [entry, ...flags] }
  }
  const args = [entry, '--noEmit']
  if (quick) args.push('--incremental', '--tsBuildInfoFile', '.verify/tsbuildinfo')
  return { kind: 'tsc', command: 'node', args }
}

/**
 * Parse the arguments after `--typecheck` in `run-heavy.mjs --typecheck [--quick] [--compiler ts5|ts7] [--] [tsc args...]`.
 * Leading flags are ours; everything from the first other argument on goes to tsc untouched.
 * @param {string[]} argv
 * @returns {{ quick: boolean, compiler: Compiler | null, extra: string[] }}
 */
export function parseTypecheckArgs(argv) {
  let quick = false
  /** @type {Compiler | null} */
  let compiler = null
  let i = 0
  for (; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--quick') quick = true
    else if (a === '--compiler') {
      const v = argv[++i]
      if (v !== 'ts5' && v !== 'ts7') throw new Error(`--compiler must be ts5 or ts7, got "${v ?? ''}"`)
      compiler = v
    } else break
  }
  if (argv[i] === '--') i++
  return { quick, compiler, extra: argv.slice(i) }
}

/**
 * The not-installed message when the compiler's launcher file (TS 7: also its platform executable) is missing; null when it is there.
 * @param {Compiler} compiler
 * @param {string} root repo root
 * @returns {string | null}
 */
export function missingCompilerMessage(compiler, root) {
  if (!fs.existsSync(path.join(root, ...COMPILER_ENTRY[compiler]))) {
    const pkg = compiler === 'ts7' ? 'typescript7' : 'typescript'
    return `${pkg} missing: run npm ci (expected ${COMPILER_ENTRY[compiler].join('/')})`
  }
  if (compiler === 'ts7' && resolveTs7Exe(root) === null) {
    return `@typescript/typescript-${process.platform}-${process.arch} (the native TS 7 compiler) missing: run npm ci`
  }
  return null
}
