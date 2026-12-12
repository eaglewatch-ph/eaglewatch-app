// scripts/render-fixtures/ts-resolve-hook.mjs
//
// Node resolve hook for the render-fixture script: the repo's `@/` alias (scripts/alias-hook.mjs) PLUS extensionless
// relative imports between .ts files (lib/datetime/pht.ts imports './pht-datetime'), which plain node refuses. Only used
// to load the app's own pure helpers, so the fixtures follow the source instead of a hand-copied duplicate.
import { resolve as aliasResolve } from '../alias-hook.mjs'

export async function resolve(specifier, context, next) {
  try {
    return await aliasResolve(specifier, context, next)
  } catch (e) {
    const relative = specifier.startsWith('./') || specifier.startsWith('../')
    if (e?.code === 'ERR_MODULE_NOT_FOUND' && relative && !/\.[a-z]+$/i.test(specifier)) return next(`${specifier}.ts`, context)
    throw e
  }
}
