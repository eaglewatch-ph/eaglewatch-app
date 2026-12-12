#!/usr/bin/env node
// `scripts/verify.mjs` e2e step: seeds the synthetic E2E fixtures (e2e/fixtures/seed-db.mjs) into the pipeline's DEDICATED
// Supabase, and refuses to run against anything else. e2e/fixtures/test-env.sh points at the developer's SHARED stack
// (supabase/config.toml's own ports, project id "e2e-ci") which verify must never seed; verify overrides every Supabase
// variable with the dedicated instance, and this script proves it BEFORE seeding: the URL must be loopback AND on exactly
// the dedicated stack's API port (config.toml's port + the offset supabase-local.mjs derives from the project name).
//   node scripts/verify-e2e-seed.mjs --project eaglewatch
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { portOffsetFor } from './pipeline/supabase-local.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const die = (msg) => {
  console.error(`verify-e2e-seed: ${msg}`);
  process.exit(2);
};

const { values } = parseArgs({ options: { project: { type: 'string' } }, strict: true });
if (!values.project) die('missing --project');

const config = readFileSync(join(ROOT, 'supabase', 'config.toml'), 'utf8');
const apiSection = /^\[api\]\s*$([\s\S]*?)(?=^\[)/m.exec(config);
const basePort = apiSection && Number(/^\s*port\s*=\s*(\d+)/m.exec(apiSection[1])?.[1]);
if (!basePort) die('could not read [api] port from supabase/config.toml');
const dedicatedPort = basePort + portOffsetFor(values.project);

const raw = process.env.NEXT_PUBLIC_SUPABASE_URL ?? '';
let url;
try {
  url = new URL(raw);
} catch {
  die(`NEXT_PUBLIC_SUPABASE_URL is not a URL: ${JSON.stringify(raw)}`);
}
console.log(`[verify-e2e-seed] seeding ${url.origin} (dedicated stack API port ${dedicatedPort}; shared stack port ${basePort} is never used)`);
if (!['127.0.0.1', 'localhost'].includes(url.hostname)) die(`${url.origin} is not loopback`);
if (Number(url.port) !== dedicatedPort) die(`${url.origin} is not the dedicated ${values.project}-pipeline stack (expected port ${dedicatedPort})`);

await import(pathToFileURL(join(ROOT, 'e2e', 'fixtures', 'seed-db.mjs')).href);
