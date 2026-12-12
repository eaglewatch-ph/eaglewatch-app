#!/usr/bin/env node
// scripts/perf/attribute-chunk.mjs
//
// Attribute a built chunk's bytes back to source packages via its sourcemap —
// the PR11 shared-chunk decomposition methodology, made permanent.
//
// USAGE:
//   1. In next.config.ts set `productionBrowserSourceMaps: true` (TEMPORARY —
//      revert before committing; maps bloat the deploy).
//   2. npm run build
//   3. node scripts/perf/attribute-chunk.mjs .next/static/chunks/<hash>.js
//
// Output: top-40 sources by mapped bytes, bucketed by npm package (or app path).

import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { SourceMapConsumer } from 'source-map'

const chunkPath = process.argv[2]
if (!chunkPath) {
  console.error('usage: node scripts/perf/attribute-chunk.mjs <chunk.js>')
  process.exit(1)
}
const code = readFileSync(chunkPath, 'utf8')
// Resolve the sourcemap via the chunk's trailing `//# sourceMappingURL=` comment
// rather than assuming a sibling `<chunk>.js.map`: under `next build --turbopack`
// with Sentry, maps are content-hashed INDEPENDENTLY of their chunk (the comment
// is the only link — e.g. 9c13c45….js → 259d848….js.map). Fall back to the
// sibling name for plain builds that do co-name them.
function resolveMapPath(chunkFile, source) {
  // Take the LAST sourceMappingURL comment: a bundled dependency (e.g. the
  // Sentry SDK) can embed one inside a string literal, but the chunk's own
  // canonical comment is always the final line.
  const all = [...source.matchAll(/\/\/#\s*sourceMappingURL=(\S+)[^\S\n]*$/gm)]
  const last = all[all.length - 1]
  if (last && !last[1].startsWith('data:')) return resolve(dirname(chunkFile), last[1])
  return chunkFile + '.map'
}
const mapPath = resolveMapPath(chunkPath, code)
let map
try {
  map = JSON.parse(readFileSync(mapPath, 'utf8'))
} catch (err) {
  console.error(
    `Could not read sourcemap "${mapPath}": ${err.message}\n` +
      'Set `productionBrowserSourceMaps: true` in next.config.ts and rebuild.'
  )
  process.exit(1)
}
const lines = code.split('\n')

const bySource = new Map()
function add(source, bytes) {
  if (!source || bytes <= 0) return
  const m = source.match(/node_modules\/((@[^/]+\/)?[^/]+)/)
  const key = m ? m[1] : source.replace(/^.*?\.\//, '')
  bySource.set(key, (bySource.get(key) ?? 0) + bytes)
}

// Walk mappings in generated order, attributing the byte-span between each
// mapping and the next (same line) — or to end-of-line — to the prior source.
function attribute(consumer) {
  let prev = null
  consumer.eachMapping(
    (m) => {
      if (prev && prev.generatedLine === m.generatedLine) {
        add(prev.source, m.generatedColumn - prev.generatedColumn)
      } else if (prev) {
        const lineLen = lines[prev.generatedLine - 1]?.length ?? 0
        add(prev.source, Math.max(0, lineLen - prev.generatedColumn))
      }
      prev = m
    },
    null,
    SourceMapConsumer.GENERATED_ORDER
  )
  if (prev) {
    const lineLen = lines[prev.generatedLine - 1]?.length ?? 0
    add(prev.source, Math.max(0, lineLen - prev.generatedColumn))
  }
}

// Version-agnostic consumer handling: source-map 0.7.x is async/WASM with a
// `SourceMapConsumer.with(map, null, fn)` helper that also disposes the WASM;
// 0.6.x (what this repo resolves transitively) has a SYNCHRONOUS constructor
// and no `.with` / `.destroy`. Support whichever is installed so the tool isn't
// pinned to one version.
if (typeof SourceMapConsumer.with === 'function') {
  await SourceMapConsumer.with(map, null, (consumer) => attribute(consumer))
} else {
  const consumer = new SourceMapConsumer(map)
  attribute(consumer)
  consumer.destroy?.()
}

const total = [...bySource.values()].reduce((a, b) => a + b, 0)
const top = [...bySource.entries()].sort((a, b) => b[1] - a[1]).slice(0, 40)
for (const [src, bytes] of top) {
  console.log(
    `${String(bytes).padStart(9)}  ${(((bytes / total) * 100) || 0).toFixed(1).padStart(5)}%  ${src}`
  )
}
console.log(`${String(total).padStart(9)}  total mapped bytes (raw, pre-gzip)`)
