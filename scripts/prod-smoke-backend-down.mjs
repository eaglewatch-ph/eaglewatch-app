#!/usr/bin/env node
// "Production reported Supabase down on N scheduled runs in a row" (issues 2178 / 2180): the entry of the
// `backend-down-streak` job of .github/workflows/prod-smoke.yml. It is scripts/prod-smoke-blind.mjs with the backend-down marker
// job and wording (STREAKS['backend-down'] in scripts/lib/prod-smoke-blind.mjs); the rule, the I/O and the exit contract
// (ALWAYS 0, a failed count outputs alert=false) are the same.
import { realpathSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { STREAKS } from './lib/prod-smoke-blind.mjs';
import { main as countStreak } from './prod-smoke-blind.mjs';

export const main = (opts = {}) => countStreak({ ...opts, streak: STREAKS['backend-down'] });

function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (isMain()) {
  main().then((code) => { process.exitCode = code; });
}
