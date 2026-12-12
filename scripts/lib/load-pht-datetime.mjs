// Load lib/datetime/pht-datetime.ts WITHOUT relying on Node's type-stripping (works on any Node major):
// transpile it to a classic script that assigns its exports to globalThis[GLOBAL_NAME].
// The same script is injected into WebKit/Chromium by scripts/webkit-datetime-parity.mjs.
// It only works because the helper has ZERO imports (a `require` would be undefined in a
// browser) — lib/datetime/__tests__/pht-datetime.test.ts enforces that.
import ts from 'typescript'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
export const HELPER_PATH = join(ROOT, 'lib/datetime/pht-datetime.ts')
export const GLOBAL_NAME = '__phtDateTime'

export function helperClassicScript(path = HELPER_PATH) {
  const src = readFileSync(path, 'utf8')
  const out = ts.transpileModule(src, {
    fileName: path,
    reportDiagnostics: true,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  })
  if (out.diagnostics?.length) {
    throw new Error(`load-pht-datetime: transpile failed: ${out.diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, ' ')).join('; ')}`)
  }
  return `(function(){var exports={};var module={exports:exports};\n${out.outputText}\n;globalThis[${JSON.stringify(GLOBAL_NAME)}]=module.exports;})();`
}

/** The helper's exports, evaluated in THIS realm (Node's Date/Intl). */
export function loadHelperInNode(path = HELPER_PATH) {
  new Function(helperClassicScript(path))()
  const mod = globalThis[GLOBAL_NAME]
  delete globalThis[GLOBAL_NAME]
  if (!mod || typeof mod.formatPhtDateTime !== 'function') throw new Error('load-pht-datetime: formatPhtDateTime not exported')
  return mod
}
